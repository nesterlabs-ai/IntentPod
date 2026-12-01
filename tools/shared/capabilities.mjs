export const CAPABILITIES = ['meetings', 'knowledge', 'development']
export function capabilitiesFor(env = {}) {
  const selected = env.NESTERAI_CAPABILITIES === undefined
    ? ['knowledge', 'development', ...(env.MEMBER_MEETING_CAPTURE_ENABLED === 'true' ? ['meetings'] : [])]
    : env.NESTERAI_CAPABILITIES.split(',').filter(Boolean)
  if (!selected.length || selected.some(value => !CAPABILITIES.includes(value))) throw new Error('Choose at least one supported capability.')
  return CAPABILITIES.filter(value => selected.includes(value))
}
export function hasCapability(env, capability) { return capabilitiesFor(env).includes(capability) }
