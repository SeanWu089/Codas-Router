import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { LocalWorkspacePolicy } from "./local-workspace-policy.js";

const LIMIT = 64;
const TTL = 10 * 60_000;

// Only a locally chosen directory's immediate, visible entry names.
// No remote path input, file contents, recursion, writes, or subprocesses.
// This is a limited preview, not a filesystem or process sandbox.
export class NetworkDirectoryGrant {
  #policy = null;
  #grant = null;
  #lease = null;
  #expiresAt = 0;
  constructor({ stateDir, legacyDir, clock = Date.now } = {}) {
    Object.assign(this, { stateDir, legacyDir, clock });
  }
  clear() {
    this.#policy = null; this.#grant = null; this.#lease = null; this.#expiresAt = 0;
  }
  status() {
    if (this.#grant && this.clock() >= this.#expiresAt) this.clear();
    return this.#grant ? { path: this.#grant.path, expiresAt: this.#expiresAt } : null;
  }
  allow(value) {
    this.clear();
    const home = os.homedir();
    const protectedRoots = [this.stateDir, this.legacyDir,
      path.join(home, ".codassol"), path.join(home, ".ssh"), path.join(home, ".gnupg"),
      path.join(home, ".aws"), path.join(home, ".config")].filter(Boolean);
    if (process.platform === "win32") {
      for (const p of [process.env.SystemRoot, process.env.ProgramFiles, process.env["ProgramFiles(x86)"],
        process.env.ProgramData, process.env.APPDATA, process.env.LOCALAPPDATA]) if (p) protectedRoots.push(p);
      // Local drive paths only, not UNC shares or device namespaces.
      if (typeof value !== "string" || !/^[A-Za-z]:[\\/]/.test(value) || value.slice(2).includes(":")) {
        throw new Error("A dedicated local project directory is required");
      }
    } else protectedRoots.push("/etc", "/usr", "/bin", "/sbin", "/var", "/System", "/Library", path.join(home,"Library"));
    const policy = new LocalWorkspacePolicy({ home, protectedRoots });
    const grant = policy.grantRoot(value);
    // Reject selected aliases/symlinks rather than silently share a target.
    if (path.relative(path.resolve(value), grant.path) !== "") throw new Error("Directory aliases are not supported");
    const lease = policy.openWorkspace(grant.path);
    this.#policy = policy; this.#grant = grant; this.#lease = lease;
    this.#expiresAt = this.clock() + TTL;
    return this.status();
  }
  list() {
    if (!this.status()) return { ok: false, error: "NOT_AUTHORIZED" };
    try {
      const root = this.#policy.checkWorkspace(this.#lease.id);
      const dir = fs.opendirSync(root);
      const entries = [];
      let truncated = false;
      try {
        // Limit total enumeration work as well as response size.
        for (let i = 0; i < 256; i++) {
          const entry = dir.readSync();
          if (!entry) break;
          if (i === 255) truncated = true;
          if (entry.name.startsWith(".") || /[/\\\x00-\x1f\x7f]/.test(entry.name) ||
              entry.name.length > 128 || entry.isSymbolicLink() ||
              !(entry.isFile() || entry.isDirectory())) continue;
          if (entries.length === LIMIT) { truncated = true; break; }
          entries.push({ name: entry.name, type: entry.isDirectory() ? "directory" : "file" });
        }
      } finally { dir.closeSync(); }
      if (!this.status() || this.#policy.checkWorkspace(this.#lease.id) !== root) throw new Error("Changed directory");
      return { ok: true, entries, truncated };
    } catch {
      this.clear();
      return { ok: false, error: "DIRECTORY_UNAVAILABLE" };
    }
  }
}
