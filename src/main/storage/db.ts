/**
 * SQLite persistence.
 *
 * Uses Node's built-in `node:sqlite` (Electron 38 ships Node 22), so there is no native module
 * to rebuild and nothing to go wrong at install time on a user's machine.
 *
 * Schema covers chats, agent sessions, the model index, downloads, RAG documents, the API
 * request log, and daily stats. Migrations are forward-only and idempotent.
 */

import { DatabaseSync, type StatementSync } from 'node:sqlite'
import fs from 'node:fs'
import { APPDATA_DIR, DB_FILE } from './paths'

let db: DatabaseSync | null = null

export const MIGRATIONS: { id: number; sql: string }[] = [
  {
    id: 1,
    sql: `
    CREATE TABLE IF NOT EXISTS chats (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      model_id TEXT,
      preset_id TEXT,
      system_prompt TEXT,
      kind TEXT NOT NULL DEFAULT 'chat',   -- 'chat' | 'agent'
      cwd TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      parent_id TEXT,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      tool_calls TEXT,
      tool_result TEXT,
      tokens INTEGER,
      timings TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_messages_chat ON messages(chat_id, created_at);

    CREATE TABLE IF NOT EXISTS attachments (
      id TEXT PRIMARY KEY,
      message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      path TEXT NOT NULL,
      meta TEXT,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS presets (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      temperature REAL,
      top_p REAL,
      top_k INTEGER,
      min_p REAL,
      repeat_penalty REAL,
      system_prompt TEXT,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS model_meta (
      model_id TEXT PRIMARY KEY,
      repo TEXT,
      favourite INTEGER NOT NULL DEFAULT 0,
      tags TEXT,
      last_used_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS model_configs (
      model_id TEXT PRIMARY KEY,
      plan TEXT NOT NULL,
      predicted_vram TEXT,
      actual_vram TEXT,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS downloads (
      id TEXT PRIMARY KEY,
      repo TEXT,
      filename TEXT NOT NULL,
      url TEXT NOT NULL,
      dest TEXT NOT NULL,
      bytes_total INTEGER NOT NULL DEFAULT 0,
      bytes_done INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL,
      error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS collections (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS documents (
      id TEXT PRIMARY KEY,
      collection_id TEXT REFERENCES collections(id) ON DELETE CASCADE,
      chat_id TEXT,
      filename TEXT NOT NULL,
      path TEXT NOT NULL,
      mime TEXT,
      bytes INTEGER,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS chunks (
      id TEXT PRIMARY KEY,
      document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      ord INTEGER NOT NULL,
      text TEXT NOT NULL,
      tokens INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_chunks_doc ON chunks(document_id, ord);

    CREATE TABLE IF NOT EXISTS embeddings (
      chunk_id TEXT PRIMARY KEY REFERENCES chunks(id) ON DELETE CASCADE,
      dim INTEGER NOT NULL,
      vector BLOB NOT NULL,
      embed_model TEXT
    );

    CREATE TABLE IF NOT EXISTS requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      endpoint TEXT NOT NULL,
      model_id TEXT,
      tokens_in INTEGER,
      tokens_out INTEGER,
      ms INTEGER,
      client TEXT,
      ip TEXT,
      status INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_requests_ts ON requests(ts);

    CREATE TABLE IF NOT EXISTS stats_daily (
      date TEXT NOT NULL,
      model_id TEXT NOT NULL,
      tokens_in INTEGER NOT NULL DEFAULT 0,
      tokens_out INTEGER NOT NULL DEFAULT 0,
      active_seconds INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (date, model_id)
    );

    CREATE TABLE IF NOT EXISTS permission_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tool TEXT NOT NULL,
      exact TEXT,
      scope TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS agent_memory (
      id TEXT PRIMARY KEY,
      text TEXT NOT NULL,
      source TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      chat_id TEXT NOT NULL,
      text TEXT NOT NULL,
      done INTEGER NOT NULL DEFAULT 0,
      ord INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS mcp_servers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      transport TEXT NOT NULL,       -- 'stdio' | 'http'
      command TEXT,
      args TEXT,
      url TEXT,
      env TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL
    );
    `
  },
  {
    id: 2,
    sql: `
    CREATE TABLE IF NOT EXISTS scheduled_tasks (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      prompt TEXT NOT NULL,
      cron TEXT NOT NULL,
      cwd TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      last_run INTEGER,
      next_run INTEGER,
      created_at INTEGER NOT NULL
    );
    `
  },
  {
    id: 3,
    sql: `
    -- Reasoning models return their chain of thought separately from the answer. Stored so it
    -- survives a reload rather than existing only for the life of the stream.
    ALTER TABLE messages ADD COLUMN reasoning TEXT;
    `
  },
  {
    id: 4,
    sql: `
    -- tasks.chat_id was declared without a foreign key, so deleting a chat left its task list
    -- behind forever — every sibling table cascades. SQLite cannot add a constraint in place,
    -- so the table is rebuilt. Rows whose chat is already gone are dropped on the way across,
    -- which is the cleanup the missing cascade should have been doing all along.
    CREATE TABLE tasks_new (
      id TEXT PRIMARY KEY,
      chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      text TEXT NOT NULL,
      done INTEGER NOT NULL DEFAULT 0,
      ord INTEGER NOT NULL DEFAULT 0
    );

    INSERT INTO tasks_new (id, chat_id, text, done, ord)
      SELECT t.id, t.chat_id, t.text, t.done, t.ord
      FROM tasks t
      WHERE EXISTS (SELECT 1 FROM chats c WHERE c.id = t.chat_id);

    DROP TABLE tasks;
    ALTER TABLE tasks_new RENAME TO tasks;
    CREATE INDEX IF NOT EXISTS idx_tasks_chat ON tasks(chat_id, ord);
    `
  },
  {
    id: 5,
    sql: `
    -- Ultra chooses a plan before an agent turn acts on it. It used to reach the transcript by
    -- being appended to the prompt, which put it inside the user's own message; stored properly,
    -- it belongs to the turn without pretending to be something the user typed.
    ALTER TABLE messages ADD COLUMN plan TEXT;
    `
  },
  {
    id: 6,
    sql: `
    -- HuggingFace publishes a SHA-256 for every LFS file and nothing checked it, so a download
    -- corrupted in transit was indistinguishable from a good one until a model failed to load.
    ALTER TABLE downloads ADD COLUMN sha256 TEXT;
    `
  },
  {
    id: 7,
    sql: `
    -- How much context a conversation was last measured to occupy, as reported by the server.
    --
    -- Held so the reading survives a restart. Without it, reopening the app showed nothing at
    -- all against a conversation until the next turn had begun — the number was known, and
    -- thrown away every time the process ended.
    --
    -- The tokens are the previous model's count. A conversation reopened under a different
    -- model is approximate until its next turn reports afresh, which is a better answer than
    -- a blank.
    ALTER TABLE chats ADD COLUMN context_used INTEGER;
    `
  },
  {
    id: 8,
    sql: `
    -- A compacted session's summary, and the message it summarises up to.
    --
    -- Compaction rewrote the agent's in-memory history and nothing else, while every turn
    -- rebuilt that history from this table -- so the next message undid it completely and the
    -- context never actually shrank. Recording it here is what makes it survive.
    --
    -- The transcript itself is left alone. What is summarised is what the *model* is sent; the
    -- messages stay in the database and on screen, because a user compacting to reclaim room
    -- has not asked to lose their own history.
    ALTER TABLE chats ADD COLUMN summary TEXT;
    ALTER TABLE chats ADD COLUMN summary_upto TEXT;
    `
  },
  {
    id: 9,
    sql: `
    -- What a message sent the model, when that was more than the text stored in messages.
    --
    -- The transcript keeps what the user typed. The model was often sent more: attached documents'
    -- text, images, audio, a sampled video and its stills, an Ultra plan in the prompt, a screenshot
    -- a tool returned. Rebuilding a history from the transcript alone dropped all of it. The parts
    -- are stored as JSON here, with media as references to kept files rather than inline bytes.
    --
    -- Keyed to the conversation rather than the message on purpose: a tool result's record is
    -- written mid-turn, before the turn stores the message it belongs to. Rows for messages that
    -- are later deleted are cleared at startup.
    CREATE TABLE IF NOT EXISTS message_content (
      message_id TEXT PRIMARY KEY,
      chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      content TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_message_content_chat ON message_content(chat_id);
    `
  },
  {
    id: 10,
    sql: `
    -- Logins the agent keeps between conversations.
    --
    -- The password is in "secret", encrypted by the operating system's key store where it has one,
    -- because this file is readable by every read-tier tool and gets copied by backups. Names are
    -- compared without case so "GitHub" and "github" cannot both exist.
    CREATE TABLE IF NOT EXISTS credentials (
      name TEXT PRIMARY KEY COLLATE NOCASE,
      username TEXT,
      secret TEXT NOT NULL,
      url TEXT,
      notes TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    `
  },
  {
    id: 11,
    sql: `
    -- What a conversation must send unchanged for the server to reuse what it has read.
    --
    -- prompt_state holds the system prompt and tool list an agent conversation first sent, and
    -- which message told the model what about the session. Rebuilding those every turn put the
    -- date and the tool list of the moment at the start of the prompt, and any change there
    -- made the whole conversation be read again.
    --
    -- follow_up is an instruction the loop sent straight after a reply. It was sent and never
    -- stored, so the next turn's prompt differed from this one's from that point on.
    ALTER TABLE chats ADD COLUMN prompt_state TEXT;
    ALTER TABLE messages ADD COLUMN follow_up TEXT;
    `
  },
  {
    id: 12,
    sql: `
    -- Whether the user named the conversation themselves. The model names conversations and
    -- renames them as the task becomes clearer, but never over a name the user typed.
    --
    -- Existing conversations count as named by the user unless their title is still a placeholder
    -- or the start of their first message, which is all the app used to give them.
    ALTER TABLE chats ADD COLUMN title_by_user INTEGER NOT NULL DEFAULT 0;
    UPDATE chats SET title_by_user = 1
      WHERE title NOT IN ('New chat', 'New session')
        AND title <> COALESCE(
          (SELECT substr(trim(replace(replace(replace(replace(replace(replace(m.content, char(13), ' '), char(10), ' '), char(9), ' '), '    ', ' '), '  ', ' '), '  ', ' ')), 1, 60) FROM messages m
             WHERE m.chat_id = chats.id AND m.role = 'user' ORDER BY m.created_at, m.rowid LIMIT 1),
          '');
    `
  },
  {
    id: 13,
    sql: `
    -- What a model's loads cost outside llama.cpp's own buffers, per card: the CUDA runtime, the
    -- vision projector, a separate MTP head. Measured from each load against llama.cpp's dry run,
    -- so the next plan uses the real figure instead of a guess or a blanket margin.
    ALTER TABLE model_configs ADD COLUMN extras TEXT;

    -- Decode speed the server reported at the end of each reply, with the plan's shape, so the
    -- speed a plan is expected to reach comes from this machine rather than a formula.
    CREATE TABLE IF NOT EXISTS plan_speeds (
      model_id TEXT NOT NULL,
      gpu_layers INTEGER NOT NULL,
      cpu_moe_layers INTEGER NOT NULL,
      cache_slots INTEGER NOT NULL,
      draft INTEGER NOT NULL,
      context_length INTEGER NOT NULL,
      tokens_per_second REAL NOT NULL,
      tokens INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_plan_speeds_model ON plan_speeds(model_id, created_at);
    `
  },
  {
    id: 14,
    sql: `
    -- Conversations and collections the user protected: how their key is wrapped (by the Windows
    -- account, or by a password and a recovery key), as JSON. Null for everything else. What they
    -- hold is stored encrypted under that key; see protect/.
    ALTER TABLE chats ADD COLUMN protection TEXT;
    ALTER TABLE collections ADD COLUMN protection TEXT;
    `
  },
  {
    id: 15,
    sql: `
    -- A quick compact: where the compacted part of a conversation ends and how hard it was squeezed,
    -- as JSON. Only how the older messages are sent changes; the messages themselves are untouched.
    ALTER TABLE chats ADD COLUMN quick_compact TEXT;
    `
  },
  {
    id: 16,
    sql: `
    -- Image editing sessions (the image toolkit): which file a session opened and the steps applied to
    -- it, so a session survives a restart by replaying them. Steps are encrypted for protected chats.
    CREATE TABLE IF NOT EXISTS image_sessions (
      id TEXT PRIMARY KEY,
      chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      path TEXT NOT NULL,
      source TEXT,
      steps TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_image_sessions_chat ON image_sessions(chat_id);
    -- Recipes: a session's steps saved by name, to apply to other images (app-wide).
    CREATE TABLE IF NOT EXISTS image_recipes (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      steps TEXT NOT NULL,
      note TEXT,
      created_at INTEGER NOT NULL
    );
    `
  },
  {
    id: 17, // 16 is reserved for the image toolkit's tables
    sql: `
    -- The statistics view counts requests per model; without this that is a scan of the whole log.
    CREATE INDEX IF NOT EXISTS idx_requests_model ON requests(model_id);
    `
  }
]

/**
 * Roll back after a failure, without letting a failing rollback replace the error that caused it.
 * SQLite sometimes has already rolled the transaction back itself (a full disk, an interrupted
 * statement), in which case ROLLBACK throws "no transaction is active" and hides the real reason.
 */
function rollbackQuietly(d: DatabaseSync): void {
  try {
    d.exec('ROLLBACK')
  } catch {
    /* already rolled back */
  }
}

export function getDb(): DatabaseSync {
  if (db) return db
  fs.mkdirSync(APPDATA_DIR, { recursive: true })
  db = new DatabaseSync(DB_FILE)
  // Wait for a lock another connection holds rather than failing at once. Set before anything else
  // so the journal-mode switch itself waits too; the only other holder is a copy still shutting down.
  db.exec('PRAGMA busy_timeout = 5000;')
  db.exec('PRAGMA journal_mode = WAL;')
  db.exec('PRAGMA foreign_keys = ON;')
  db.exec('CREATE TABLE IF NOT EXISTS _migrations (id INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL);')

  const applied = new Set(
    (db.prepare('SELECT id FROM _migrations').all() as { id: number }[]).map((r) => r.id)
  )
  /*
   * Each migration is all-or-nothing, including the row that records it.
   *
   * SQLite makes DDL transactional, and these need it: migration 4 rebuilds a table across four
   * statements, so a failure between the DROP and the RENAME would have left the database with
   * neither `tasks` nor a record of having tried — and the retry on next launch would then fail
   * on `tasks_new` already existing, permanently. Rolling back leaves the schema exactly as it
   * was, so the next launch tries the same migration from the same starting point.
   */
  for (const m of MIGRATIONS) {
    if (applied.has(m.id)) continue
    db.exec('BEGIN')
    try {
      db.exec(m.sql)
      db.prepare('INSERT INTO _migrations (id, applied_at) VALUES (?, ?)').run(m.id, Date.now())
      db.exec('COMMIT')
    } catch (err) {
      rollbackQuietly(db)
      throw err
    }
  }
  return db
}

export function closeDb(): void {
  db?.close()
  db = null
}

/** Convenience wrappers so call sites stay readable. */
export function run(sql: string, ...params: unknown[]): void {
  getDb().prepare(sql).run(...(params as never[]))
}

export function all<T>(sql: string, ...params: unknown[]): T[] {
  return getDb().prepare(sql).all(...(params as never[])) as T[]
}

export function get<T>(sql: string, ...params: unknown[]): T | undefined {
  return getDb().prepare(sql).get(...(params as never[])) as T | undefined
}

export function prepare(sql: string): StatementSync {
  return getDb().prepare(sql)
}

/** Run a set of writes atomically. */
export function transaction<T>(fn: () => T): T {
  const d = getDb()
  d.exec('BEGIN')
  try {
    const result = fn()
    d.exec('COMMIT')
    return result
  } catch (err) {
    rollbackQuietly(d)
    throw err
  }
}
