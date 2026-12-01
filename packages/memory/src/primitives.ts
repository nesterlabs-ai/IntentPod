export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]])) : item) ?? 'null'
}
export class DeliveryError extends Error {
  constructor(public readonly code: string, message: string, public readonly status = 409) { super(message); this.name = 'DeliveryError' }
}
export function requiredText(value: unknown, field: string, maxLength = 20_000): string {
  if (typeof value !== 'string' || !value.trim() || value.length > maxLength) throw new DeliveryError('invalid_input', `${field} must be nonempty text of at most ${maxLength} characters`, 400)
  return value.trim()
}
