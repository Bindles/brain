/**
 * Provider wording that means "this id exists, but it cannot serve chat".
 *
 * Google lists live/agent models in /models and then answers 400 with
 * "This model only supports Interactions API"; retired ids answer 404 with
 * "no longer available to new users". Both are facts about the model, not
 * about the request body, so they are the only 400s worth retiring on.
 */
const CANNOT_SERVE_CHAT = /(only supports|is not found|no longer available|invalid model|model not found)/i

export function cannotServeChat(text: string): boolean {
  return CANNOT_SERVE_CHAT.test(text)
}

/**
 * A 400 that says the model cannot do a specific optional thing is a fact
 * about that model, not about the client's body. Learn it so the next
 * tool-bearing or JSON turn does not pay for the same refusal. The context
 * answer is returned separately because it needs this request's size.
 */
export type CapabilityLoss = { tools?: false; json?: false; context?: number }

const TOOLS_NO =
  /(tool|function call|function calling)[^.]{0,50}(not support|unsupported|does not support|not available|not enabled)|(not support|unsupported|does not support)[^.]{0,50}(tool|function call)/i
const JSON_NO =
  /(response_format|json mode|json_object|structured output)[^.]{0,50}(not support|unsupported|does not support|invalid|not enabled)|(not support|unsupported|does not support)[^.]{0,50}(response_format|json mode|structured output)/i
const CONTEXT_NO = /(context length|context window|maximum context|too many tokens|prompt is too long|reduce the length|input is too long)/i

export function capabilityFailure(text: string, estimatedTokens = 0): CapabilityLoss | null {
  const loss: CapabilityLoss = {}
  if (TOOLS_NO.test(text)) loss.tools = false
  if (JSON_NO.test(text)) loss.json = false
  if (CONTEXT_NO.test(text) && estimatedTokens > 0) {
    // The provider did not tell us its real window, only that this request did
    // not fit. Remember a ceiling just below it; the retired window expires
    // with the model row's ordinary 400 handling rather than forever.
    loss.context = Math.max(256, Math.floor(estimatedTokens * 0.9))
  }
  return Object.keys(loss).length ? loss : null
}
