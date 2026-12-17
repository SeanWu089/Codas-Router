import { createHash, randomBytes, sign as signJwt, timingSafeEqual } from "node:crypto";

const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const CODE = /^[A-Za-z0-9_-]{43}$/;
const base64 = (input) => Buffer.from(input).toString("base64url");

function deny(message = "Invalid OAuth authorization grant") {
  const error = new Error(message);
  error.code = "invalid_grant";
  return error;
}

function normalizedIssuer(value) {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password ||
      url.pathname !== "/" || url.search || url.hash) {
    throw new TypeError("OAuth issuer must be a bare HTTPS origin");
  }
  return url.origin;
}

function challengeFor(verifier) {
  return createHash("sha256").update(verifier).digest("base64url");
}

/**
 * OAuth 2.1 authorization-code + mandatory S256 PKCE building block.
 * This deliberately has no unauthenticated HTTP endpoint or approval UI.
 * The caller MUST authenticate the owner and obtain affirmative consent.
 *
 * One-time codes reside only in memory; switching leader while the code is
 * being redeemed requires a new approval. Long-term refresh continuity
 * needs separate, durable and safely replicated grant/revocation state.
 */
export class PublicOAuthPkceGrants {
  #codes = new Map();
  #clients;

  constructor({
    issuer, keyId, privateKey, registeredClients,
    clock = () => Date.now(), codeTtlMs = 90_000,
    accessTtlSeconds = 600, refreshRotation = null,
    dynamicClientRegistry = null, codeAuthority = null, accessAuthority = null
  } = {}) {
    this.issuer = normalizedIssuer(issuer);
    if (typeof keyId !== "string" || !/^[a-zA-Z0-9:_-]{8,160}$/.test(keyId) ||
        privateKey?.type !== "private" || privateKey.asymmetricKeyType !== "ed25519" ||
        !(registeredClients instanceof Map) ||
        ![...registeredClients.keys()].every((id) =>
          typeof id === "string" && id.length >= 8 && id.length <= 256) ||
        ![...registeredClients.values()].every((uris) =>
          Array.isArray(uris) && uris.length > 0 && uris.every((uri) => {
            try {
              const url = new URL(uri);
              return !url.username && !url.password && !url.hash &&
                (url.protocol === "https:" ||
                 (url.protocol === "http:" &&
                  ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)));
            } catch { return false; }
          })) ||
        !Number.isInteger(codeTtlMs) || codeTtlMs < 1000 || codeTtlMs > 300000 ||
        !Number.isInteger(accessTtlSeconds) || accessTtlSeconds < 60 ||
        accessTtlSeconds > 3600) {
      throw new TypeError("Invalid pinned OAuth issuer, signing key or client registry");
    }
    this.keyId = keyId;
    this.privateKey = privateKey;
    this.#clients = new Map([...registeredClients].map(
      ([id, uris]) => [id, [...uris]]
    ));
    this.dynamicClientRegistry = dynamicClientRegistry;
    this.staticClients = new Map(this.#clients);
    this.clock = clock;
    this.codeTtlMs = codeTtlMs;
    this.accessTtlSeconds = accessTtlSeconds;
    if (refreshRotation &&
        (typeof refreshRotation.issue !== "function" ||
         typeof refreshRotation.rotate !== "function")) {
      throw new TypeError("Refresh rotation authority is not valid");
    }
    this.refreshRotation = refreshRotation;
    if (codeAuthority && typeof codeAuthority.transact !== "function" ||
        accessAuthority && (typeof accessAuthority.transact !== "function" || !refreshRotation)) throw new TypeError("Durable OAuth stores required");
    this.codeAuthority = codeAuthority;
    this.accessAuthority = accessAuthority;
  }

  #checkClient(clientId, redirectUri) {
    if (typeof clientId !== "string" ||
        !this.#clients.get(clientId)?.includes(redirectUri)) throw deny();
  }

  async refreshRegisteredClients() {
    if (!this.dynamicClientRegistry) return;
    // Never assume a previously known dynamic client is still authorized
    // if the backing registry becomes unreachable or changes.
    const clients = await this.dynamicClientRegistry.snapshot();
    const trusted = new Map(this.staticClients);
    for (const item of clients) {
      if (trusted.has(item.clientId)) throw new Error("OAuth client ID collision");
      trusted.set(item.clientId, item.redirectUris);
    }
    this.#clients = trusted;
  }

  async registerDynamicClient(metadata) {
    if (!this.dynamicClientRegistry) throw new Error("DCR not enabled");
    const client = await this.dynamicClientRegistry.register(metadata);
    await this.refreshRegisteredClients();
    return client;
  }

  validateAuthorizationRequest({
    clientId, redirectUri, codeChallenge, codeChallengeMethod, resource,
    responseType = "code", scope = "mcp:invoke"
  } = {}) {
    this.#checkClient(clientId, redirectUri);
    if (!CHALLENGE.test(codeChallenge || "") ||
        codeChallengeMethod !== "S256" ||
        resource !== this.issuer + "/mcp" ||
        responseType !== "code" || scope !== "mcp:invoke") throw deny();
    return { clientId, redirectUri, codeChallenge, codeChallengeMethod, resource };
  }

  issueCode({
    ownerApproved, subject, clientId, redirectUri,
    codeChallenge, codeChallengeMethod, resource
  } = {}) {
    if (this.codeAuthority) throw new Error("Use durable authorization code issuance");
    if (ownerApproved !== true) throw deny("Owner approval required");
    this.validateAuthorizationRequest({
      clientId, redirectUri, codeChallenge, codeChallengeMethod, resource
    });
    if (typeof subject !== "string" || !subject.trim() ||
        subject.length > 256) throw deny();
    // Limit the number of outstanding short-lived grants per service.
    const now = this.clock();
    for (const [hash, grant] of this.#codes) {
      if (grant.expiresAt <= now) this.#codes.delete(hash);
    }
    if (this.#codes.size >= 256) throw deny("Authorization grant capacity reached");
    const code = base64(randomBytes(32));
    this.#codes.set(createHash("sha256").update(code).digest("hex"), {
      subject, clientId, redirectUri, codeChallenge, resource,
      expiresAt: now + this.codeTtlMs
    });
    return code;
  }

  redeemCode({
    code, clientId, redirectUri, codeVerifier, resource
  } = {}) {
    if (this.codeAuthority) throw new Error("Use durable authorization code redemption");
    this.#checkClient(clientId, redirectUri);
    if (typeof code !== "string" || !CODE.test(code) ||
        typeof codeVerifier !== "string" || !VERIFIER.test(codeVerifier)) {
      throw deny();
    }
    const digest = createHash("sha256").update(code).digest("hex");
    const grant = this.#codes.get(digest);
    this.#codes.delete(digest);
    if (!grant || grant.expiresAt <= this.clock() ||
        grant.clientId !== clientId || grant.redirectUri !== redirectUri ||
        grant.resource !== resource) throw deny();
    const candidate = Buffer.from(challengeFor(codeVerifier));
    const expected = Buffer.from(grant.codeChallenge);
    if (candidate.length !== expected.length ||
        !timingSafeEqual(candidate, expected)) throw deny();
    return this.#issueAccess(grant.subject, grant.resource);
  }

  async issueDurableCode({ownerApproved,subject,...request} = {}) {
    if (!this.codeAuthority || ownerApproved !== true || typeof subject !== "string" || !subject.trim() || subject.length > 256) throw deny();
    const grant = this.validateAuthorizationRequest(request), code = base64(randomBytes(32)), now = this.clock();
    await this.codeAuthority.transact(state => {
      for (const [key, value] of Object.entries(state.records)) if (value.expiresAt <= now) delete state.records[key];
      if (Object.keys(state.records).length >= 256) throw Error("Grant capacity reached");
      state.records[createHash("sha256").update(code).digest("hex")] = {...grant,subject,expiresAt:now+this.codeTtlMs};
    });
    return code;
  }

  async redeemDurableCode({code,clientId,redirectUri,codeVerifier,resource} = {}) {
    this.#checkClient(clientId,redirectUri);
    if (!this.codeAuthority || !CODE.test(code || "") || !VERIFIER.test(codeVerifier || "")) throw deny();
    const grant=await this.codeAuthority.transact(state=>{
      const digest=createHash("sha256").update(code).digest("hex"), grant=state.records[digest];
      delete state.records[digest];
      return grant ?? null;
    });
    if (!grant || grant.expiresAt <= this.clock() || grant.clientId !== clientId || grant.redirectUri !== redirectUri || grant.resource !== resource || grant.codeChallenge !== challengeFor(codeVerifier)) throw deny();
    return this.#issueAccess(grant.subject,grant.resource);
  }

  async #trackAccess(access, familyId) {
    if (!this.accessAuthority) return;
    const claims=JSON.parse(Buffer.from(access.access_token.split(".")[1],"base64url").toString("utf8"));
    if (typeof familyId !== "string") throw Error("Refresh family missing");
    await this.accessAuthority.transact(state=>{
      for (const [id,value] of Object.entries(state.records)) if(value.exp <= Math.floor(this.clock()/1000)) delete state.records[id];
      if(Object.keys(state.records).length>=10000) throw Error("Access grant capacity reached");
      state.records[claims.jti]={familyId,subject:claims.sub,exp:claims.exp};
    });
  }

  async isAccessActive(claims) {
    return Boolean(await this.activeAccessFamily(claims));
  }

  async activeAccessFamily({tokenId,subject}={}) {
    if (!this.accessAuthority || !this.refreshRotation) throw Error("Online authorization unavailable");
    if(typeof tokenId!=="string"||!/^[A-Za-z0-9_-]{24}$/.test(tokenId))return false;
    const record=await this.accessAuthority.transact(state=>state.records[tokenId]??null);
    return !!record&&record.subject===subject&&record.exp>Math.floor(this.clock()/1000)&&await this.refreshRotation.isFamilyActive(record.familyId,subject) && record.familyId;
  }

  #issueAccess(subject, resource) {
    const issuedAt = Math.floor(this.clock() / 1000);
    const header = base64(JSON.stringify({
      alg: "EdDSA", typ: "at+jwt", kid: this.keyId
    }));
    const payload = base64(JSON.stringify({
      iss: this.issuer, aud: resource, sub: subject,
      scope: "mcp:invoke", iat: issuedAt, nbf: issuedAt,
      exp: issuedAt + this.accessTtlSeconds,
      jti: base64(randomBytes(18))
    }));
    const message = header + "." + payload;
    return {
      access_token: message + "." + base64(signJwt(null,
        Buffer.from(message), this.privateKey)),
      token_type: "Bearer",
      expires_in: this.accessTtlSeconds,
      scope: "mcp:invoke"
      // No refresh_token until a durable cross-node replay-resistant store
      // and a revocation synchronization protocol are implemented.
    };
  }

  async redeemCodeWithRefresh(params) {
    if (!this.refreshRotation) {
      throw new Error("Refresh-token authority is not configured");
    }
    const access = this.codeAuthority ? await this.redeemDurableCode(params) : this.redeemCode(params);
    // Access claims were just signed by this issuer; no untrusted token
    // parsing is involved in this internal transition.
    const claims = JSON.parse(
      Buffer.from(access.access_token.split(".")[1], "base64url").toString("utf8")
    );
    const refresh = await this.refreshRotation.issue({
      subject: claims.sub,
      clientId: params.clientId,
      resource: params.resource
    });
    await this.#trackAccess(access,refresh.familyId);
    return { ...access, refresh_token: refresh.refresh_token };
  }

  async exchangeRefreshToken({ refreshToken, clientId, resource } = {}) {
    if (!this.refreshRotation || resource !== this.issuer + "/mcp") {
      throw deny();
    }
    if (typeof clientId !== "string" || !this.#clients.has(clientId)) {
      throw deny();
    }
    const refresh = await this.refreshRotation.rotate({
      refreshToken, clientId, resource
    });
    const access=this.#issueAccess(refresh.subject,resource);
    await this.#trackAccess(access,refresh.familyId);
    return {
      ...access,
      refresh_token: refresh.refresh_token
    };
  }
}
