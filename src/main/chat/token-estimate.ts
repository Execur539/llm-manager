/**
 * Estimating what a request costs when the server cannot be asked.
 *
 * Quick compact counts every number it shows with the loaded model (see runtime/request-count).
 * This is only the answer for when that fails, and for structural choices (where the most recent
 * messages begin) that need a size before anything has been counted. It is a guess and says so.
 *
 * chars / 4 was the guess before, and it is only about right for English prose. Measured on
 * Qwen3.5 against the server's own count, a source file as read_file prints it comes to 2.7
 * characters a token, pretty-printed JSON 2.5, test output full of colour codes 2.0, Chinese 1.7,
 * and the template's own framing costs a dozen tokens a message that chars / 4 never sees. So the
 * characters are weighed by kind (digits one token each, punctuation dear, words cheap), and each
 * message and tool call is given the framing it was measured to cost.
 *
 * Pure: no Electron, no database, so it is checked from a script.
 */

import type { ChatMessage, ContentPart } from '../runtime/llama'
import type { ToolDefinition } from '@shared/types'

/** What a picture is taken to cost when the projector has not said: the figure the app always used. */
export const IMAGE_TOKENS = 1200

/** Tokens per character, by kind, measured on Qwen3.5 (digits are split one to a token). */
const WORD = 0.24
const DIGIT = 0.9
const PUNCT = 0.6
const SPACE = 0.1
const LINE = 0.3
const CJK = 0.55
const OTHER = 0.3
const ASTRAL = 0.8

/** A text's size in tokens, near enough to choose by and to say "about" over. */
export function estimateText(text: string | undefined | null): number {
  if (!text) return 0
  let n = 0
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if (c <= 0x7f) {
      if ((c >= 0x61 && c <= 0x7a) || (c >= 0x41 && c <= 0x5a) || c === 0x5f) n += WORD
      else if (c >= 0x30 && c <= 0x39) n += DIGIT
      else if (c === 0x20) n += SPACE
      else if (c === 0x0a || c === 0x0d || c === 0x09) n += LINE
      else n += PUNCT
    } else if (c >= 0xd800 && c <= 0xdfff) n += ASTRAL
    else if ((c >= 0x3000 && c <= 0x9fff) || (c >= 0xac00 && c <= 0xd7af) || (c >= 0xff00 && c <= 0xffef)) n += CJK
    else n += OTHER
  }
  return Math.ceil(n)
}

/**
 * What the chat template adds around a message, beyond what is in it, measured on Qwen3.5: a
 * message's start and end markers, and for a call the call's own wrapper. One call and its result
 * come to about 31 together; a user message to 6; an assistant reply to 12.
 */
export const FRAME: Record<string, number> = { system: 6, user: 6, assistant: 12, tool: 12 }
export const PER_CALL = 19
/** The opening of the assistant's turn that the server asks the model to continue. */
const GENERATION_PROMPT = 5

/** Tool definitions as the template is given them: measured at about 4.6 characters a token. */
export function estimateTools(tools: Pick<ToolDefinition, 'name' | 'description' | 'parameters'>[] | undefined): number {
  if (!tools?.length) return 0
  const body = tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }))
  return Math.ceil(JSON.stringify(body).length / 4.6) + 80
}

function partsOf(content: string | ContentPart[]): { text: number; media: number } {
  if (typeof content === 'string') return { text: estimateText(content), media: 0 }
  let text = 0
  let media = 0
  for (const p of content) {
    if (p.type === 'text') text += estimateText(p.text)
    else media++
  }
  return { text, media }
}

/** A request's size as the loaded model would count it, guessed. */
export function estimateRequest(messages: ChatMessage[], tools?: Pick<ToolDefinition, 'name' | 'description' | 'parameters'>[]): number {
  let n = estimateTools(tools) + GENERATION_PROMPT
  for (const m of messages) {
    const { text, media } = partsOf(m.content)
    n += (FRAME[m.role] ?? 6) + text + media * IMAGE_TOKENS + estimateText(m.reasoning_content)
    for (const c of m.tool_calls ?? []) n += PER_CALL + estimateText(c.function.name) + estimateText(c.function.arguments)
  }
  return n
}
