// Read-only projection of an already-observed role snapshot.
// No credentials, lease acquisition, enrollment, dispatch or production I/O.
// This preview must never be consumed as an authorization decision.
export function projectNetworkRoles({members, lease = null, now} = {}) {
  if (!Array.isArray(members) || !Number.isSafeInteger(now) || now < 0) {
    throw new TypeError('Invalid network snapshot');
  }
  const seen = new Set();
  for (const member of members) {
    if (!member || typeof member.id !== 'string' || !member.id || seen.has(member.id) ||
        typeof member.online !== 'boolean' || typeof member.coreEligible !== 'boolean' ||
        typeof member.platform !== 'string') {
      throw new TypeError('Invalid member snapshot');
    }
    seen.add(member.id);
  }
  if (lease !== null && (!lease || typeof lease.memberId !== 'string' ||
      !Number.isSafeInteger(lease.epoch) || lease.epoch < 1 ||
      !Number.isSafeInteger(lease.expiresAt) || lease.expiresAt < 0)) {
    throw new TypeError('Invalid lease snapshot');
  }
  const eligible = member => member.coreEligible && ['darwin', 'win32', 'linux'].includes(member.platform);
  const current = lease && lease.expiresAt > now
    ? members.find(member => member.id === lease.memberId && member.online && eligible(member))
    : undefined;
  return {
    previewOnly: true,
    productionAuthorization: false,
    observedCore: current?.id ?? null,
    members: members.map(member => ({
      id: member.id,
      role: member.id === current?.id ? 'core' : 'member',
      online: member.online,
      coreEligible: eligible(member)
    }))
  };
}
