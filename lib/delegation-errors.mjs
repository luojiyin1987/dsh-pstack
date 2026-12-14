// Only known native input errors are correctable without changing a route.
// Unknown errors remain routing failures; never infer permission from prose.
const inputCodes = new Set(['DUPLICATE_AGENT_NAME', 'INVALID_AGENT_NAME', 'INVALID_ARGS'])
export const isDelegationInputError = failure => inputCodes.has(failure?.info?.code)

// The outer tool pipeline wraps plain Errors and can drop native info fields.
// Preserve the native code in the model-visible error text as well.
export function delegationErrorMessage(failure) {
  const message = failure?.message ?? 'Native delegation returned no result'
  const code = failure?.info?.code
  return typeof code === 'string' && !message.startsWith(`[${code}]`) ? `[${code}] ${message}` : message
}
