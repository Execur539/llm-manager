/**
 * What a request costs, counted by the model server that would take it.
 *
 * The context meter shows the server's own count of the prompt it read, so any size shown beside
 * it has to be that same count or the two disagree. Guessing from characters was off by 14 to 32
 * percent, by a different amount for each way of shortening a conversation (see chat/token-estimate).
 *
 * Counted the way the server reads a request: the chat template renders the messages and tools
 * into the prompt text (`/apply-template`, the same call the saved-state code makes), and the
 * server's tokenizer counts that text (`/tokenize`). Checked against the `prompt_n` the server
 * reports for a real request: equal, on a 12,719-token and a 51,346-token one. Neither call needs
 * the model's slot or touches its cache, and both are answered on the HTTP thread, so a count
 * takes tens of milliseconds even while a long reply is being written.
 *
 * Pictures, clips and recordings are not sent to be counted. Without a projector the server
 * refuses a request that carries one, and with one the body is megabytes of base64; each is taken
 * out and counted at the flat figure the app has always used. A request with any is therefore
 * counted exactly in everything but those, and says so (`media`).
 */

import type { ChatMessage, ContentPart } from './llama'
import type { ToolDefinition } from '@shared/types'
import { IMAGE_TOKENS } from '../chat/token-estimate'

export interface CountableRequest {
  messages: ChatMessage[]
  tools?: Pick<ToolDefinition, 'name' | 'description' | 'parameters'>[]
  /** As the turn sends it, so a template that writes a different opening for each level is counted as it will be. */
  reasoningEffort?: string
  chatTemplateKwargs?: Record<string, unknown>
}

export interface RequestCount {
  /** The prompt's length in tokens, without the pictures: each stands in as a few tokens of text. Add them with `totalOf`. */
  tokens: number
  /** How many pictures, clips and recordings are in it: counted at a flat figure, not by the server. */
  media: number
}

/** What stands in for a picture while the rest is counted. Its own few tokens are inside the flat figure. */
const MEDIA_STAND_IN = '[picture]'

/** The messages with every non-text part replaced by a stand-in, and how many there were. */
export function withoutMedia(messages: ChatMessage[]): { messages: ChatMessage[]; media: number } {
  let media = 0
  const out = messages.map((m): ChatMessage => {
    if (typeof m.content === 'string') return m
    const parts: ContentPart[] = m.content.map((p) => {
      if (p.type === 'text') return p
      media++
      return { type: 'text', text: MEDIA_STAND_IN }
    })
    return { ...m, content: parts }
  })
  return { messages: out, media }
}

async function post(base: string, url: string, body: unknown, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const res = await fetch(base + url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal
  })
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>
  if (!res.ok || json.error) throw new Error(`HTTP ${res.status}: ${JSON.stringify(json.error ?? json).slice(0, 200)}`)
  return json
}

/** The server's count of a request. Throws when it cannot say; the caller falls back to a guess and says so. */
export async function countRequest(base: string, req: CountableRequest, signal?: AbortSignal): Promise<RequestCount> {
  const { messages, media } = withoutMedia(req.messages)
  const body: Record<string, unknown> = { messages }
  if (req.tools?.length) {
    body.tools = req.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }))
  }
  if (req.reasoningEffort) body.reasoning_effort = req.reasoningEffort
  if (req.chatTemplateKwargs && Object.keys(req.chatTemplateKwargs).length) body.chat_template_kwargs = req.chatTemplateKwargs
  const rendered = await post(base, '/apply-template', body, signal)
  if (typeof rendered.prompt !== 'string') throw new Error('the server did not return a rendered prompt')
  return { tokens: await countText(base, rendered.prompt, signal), media: media }
}

/** The server's count of a text as it would read it: special tokens in it are read as such, as in a rendered prompt. */
export async function countText(base: string, text: string, signal?: AbortSignal): Promise<number> {
  const out = await post(base, '/tokenize', { content: text, add_special: true, parse_special: true }, signal)
  if (!Array.isArray(out.tokens)) throw new Error('the server did not return tokens')
  return out.tokens.length
}

/** What a request comes to once its pictures are added at their flat figure. */
export const totalOf = (c: RequestCount): number => c.tokens + c.media * IMAGE_TOKENS
