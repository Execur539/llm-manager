/**
 * Exporting a conversation to Markdown or JSON.
 *
 * Read through the repository, so a protected conversation exports as what it says (and only
 * while it is unlocked) rather than as the encrypted text it is stored as. The file written is
 * not encrypted; the window says so before a protected conversation is exported.
 */

import fs from 'node:fs'
import path from 'node:path'
import { exportFilename, uniquePath } from '../storage/filenames'
import { chatHeader, loadMessages } from './repo'
import { closeFences, fenced } from './fence'

export function exportChat(chatId: string, format: 'md' | 'json'): string {
  const chat = chatHeader(chatId)
  if (!chat) throw new Error(`No chat ${chatId}`)

  // In the shape the export always had: the stored row's names, tool calls and results as JSON text.
  const messages = loadMessages(chatId).map((m) => ({
    role: m.role,
    content: m.content,
    created_at: m.createdAt,
    reasoning: m.reasoning ?? null,
    tool_calls: m.toolCalls ? JSON.stringify(m.toolCalls) : null,
    tool_result: m.toolResult ? JSON.stringify(m.toolResult) : null
  }))

  if (format === 'json') {
    return JSON.stringify({ chat, messages }, null, 2)
  }

  const lines = [`# ${chat.title}`, '', `_${new Date(chat.created_at).toISOString()}_`, '']
  for (const m of messages) {
    if (m.role === 'tool' && m.tool_calls) {
      const call = JSON.parse(m.tool_calls)[0] as { name: string; args: Record<string, unknown> }
      lines.push(`### tool: ${call.name}`, '', fenced(JSON.stringify(call.args, null, 2), 'json'), '', fenced(m.content), '')
    } else {
      lines.push(`### ${m.role}`, '')
      // Reasoning is stored alongside the answer; an export that drops it loses the part of a
      // thinking model's transcript the user most often wanted to keep.
      if (m.reasoning) lines.push('<details><summary>Reasoning</summary>', '', closeFences(m.reasoning), '', '</details>', '')
      lines.push(closeFences(m.content), '')
    }
  }
  return lines.join('\n')
}

function isDirectory(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory()
  } catch {
    return false
  }
}

export function writeExport(chatId: string, format: 'md' | 'json', dirOrFile: string): string {
  const content = exportChat(chatId, format)

  /*
   * A folder is something that exists as one; anything else is the file the user named.
   *
   * The extension used to decide, so a save dialog answer of "notes" or "chat.markdown" made a
   * folder of that name and put a generated file inside it. Now a name with no extension gains
   * `.md` or `.json`, and one with its own extension is kept as typed.
   */
  let file: string
  if (isDirectory(dirOrFile)) {
    const base = exportFilename(chatHeader(chatId)?.title ?? '', `chat-${chatId.slice(0, 8)}`)
    file = uniquePath(dirOrFile, base, format, (p) => fs.existsSync(p))
  } else {
    file = path.extname(dirOrFile) ? dirOrFile : `${dirOrFile}.${format}`
  }

  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content, 'utf8')
  return file
}
