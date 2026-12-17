// Transitional configuration boundary. New deployments use CODAS_*; existing
// launchers can keep their legacy names without silently changing identities.
export function codasEnv(env, suffix) {
  if (!/^[A-Z][A-Z0-9_]*$/.test(suffix)) throw new Error('Invalid Codas environment key');
  const canonical=env[`CODAS_${suffix}`];
  const legacy=env[`CODASSOL_${suffix}`];
  if(canonical!==undefined && legacy!==undefined && canonical!==legacy) {
    throw new Error(`Conflicting Codas environment settings: CODAS_${suffix}`);
  }
  return canonical ?? legacy;
}
