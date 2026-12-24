import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import path from 'node:path'
import os from 'node:os'

export function dataHome() {
  return path.resolve(process.env.DYNAMIC_DEV_HOME ||
    path.join(process.env.T3CODE_HOME || path.join(os.homedir(), '.t3'), 'dynamic-dev'))
}

export function id() {
  return randomUUID()
}

export function text(value, label, limit = 2000) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) {
    throw new Error(`${label}需要非空文本`)
  }
  if (value.length > limit) throw new Error(`${label}最多 ${limit} 个字符`)
  return value.trim()
}

export function list(values, label) {
  if (!Array.isArray(values) || values.length > 80) throw new Error(`${label}需要简短的字符串数组`)
  return [...new Set(values.map(item => text(item, label, 1000)))]
}

// Transactions never span an agent turn, a subprocess or a user decision.
export function write(db, operation) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = operation()
    db.exec('COMMIT')
    return result
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

// Two new connections can both hold a read lock while switching a fresh
// database to WAL. SQLite can report BUSY immediately in this case. Retry
// only that idempotent setup statement, never the caller's transaction.
function enableWal(db) {
  const deadline = performance.now() + 10000
  for (let retry = 0; ; retry++) {
    try {
      db.exec('PRAGMA journal_mode=WAL')
      break
    } catch (error) {
      const delay = Math.min(5 * 2 ** retry, 80)
      if (error.errcode !== 5 || retry >= 8 || deadline - performance.now() <= delay) throw error
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay)
      const remaining = Math.floor(deadline - performance.now())
      if (remaining < 1) throw error
      db.exec('PRAGMA busy_timeout=' + remaining)
    }
  }
}

export function openStore(home = dataHome()) {
  const memory = home === ':memory:'
  if (!memory) mkdirSync(home, { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(memory ? home : path.join(home, 'state.sqlite'), { timeout: 10000 })
  try {
    if (!memory) enableWal(db)
    db.exec('PRAGMA busy_timeout=10000; PRAGMA foreign_keys=ON;')
    write(db, () => {
      const schema = db.prepare('PRAGMA user_version').get().user_version
      if (schema > 4) throw new Error('本机数据由较新版本创建，请使用相应版本的 dynamic-dev')
      // A v4 home is created only by an explicit bot task init/migrate.
      // Ordinary dynamic-dev calls must keep existing homes on version 3.
      if (schema === 4 && !db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='bot_requests'").get()) {
        throw new Error('任务库结构不完整，请检查迁移副本')
      }
      if (schema === 0) db.exec(`
        CREATE TABLE projects (
          tag TEXT PRIMARY KEY, identity TEXT UNIQUE, root TEXT NOT NULL,
          overview TEXT NOT NULL DEFAULT '', created TEXT NOT NULL
        ) STRICT;
        CREATE TABLE locations (
          project TEXT NOT NULL REFERENCES projects(tag),
          folder TEXT NOT NULL, repository TEXT,
          PRIMARY KEY (project, folder)
        ) STRICT;
        CREATE INDEX locations_folder ON locations(folder);
        CREATE INDEX locations_repo ON locations(repository);
        CREATE TABLE requests (
          position INTEGER PRIMARY KEY AUTOINCREMENT,
          id TEXT NOT NULL UNIQUE, project TEXT NOT NULL REFERENCES projects(tag),
          owner TEXT NOT NULL, request_key TEXT, goal TEXT NOT NULL, roots TEXT NOT NULL,
          state TEXT NOT NULL CHECK(state IN ('queued','active','waiting','completed','cancelled')),
          revision INTEGER NOT NULL DEFAULT 1, risk TEXT NOT NULL,
          progress TEXT, hold_reason TEXT, outcome TEXT, created TEXT NOT NULL, updated TEXT NOT NULL,
          UNIQUE (project, request_key)
        ) STRICT;
        CREATE INDEX requests_project_state ON requests(project, state);
        CREATE TABLE transfers (
          request TEXT NOT NULL REFERENCES requests(id),
          revision INTEGER NOT NULL, previous_owner TEXT NOT NULL, new_owner TEXT NOT NULL,
          reason TEXT NOT NULL, created TEXT NOT NULL, PRIMARY KEY (request, revision)
        ) STRICT;
        CREATE TABLE lessons (
          id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects(tag),
          title TEXT NOT NULL, tags TEXT NOT NULL, conditions TEXT NOT NULL, practice TEXT NOT NULL,
          evidence TEXT NOT NULL, source TEXT NOT NULL, portable TEXT,
          state TEXT NOT NULL CHECK(state IN ('candidate','preferred','retired')),
          revision INTEGER NOT NULL DEFAULT 1, created TEXT NOT NULL, updated TEXT NOT NULL
        ) STRICT;
        CREATE INDEX lessons_project_state ON lessons(project, state);
        CREATE TABLE lesson_events (
          lesson TEXT NOT NULL REFERENCES lessons(id), revision INTEGER NOT NULL,
          event TEXT NOT NULL, details TEXT NOT NULL, created TEXT NOT NULL,
          PRIMARY KEY (lesson, revision)
        ) STRICT;
      `)
      if (schema < 2) db.exec(`
        CREATE TABLE activity (
          request TEXT NOT NULL REFERENCES requests(id),
          revision INTEGER NOT NULL, action TEXT NOT NULL,
          label TEXT NOT NULL, detail TEXT NOT NULL, report TEXT, created TEXT NOT NULL,
          PRIMARY KEY (request, revision)
        ) STRICT;
        CREATE INDEX activity_reports ON activity(request,revision) WHERE report IS NOT NULL;
        CREATE INDEX requests_history ON requests(project,updated DESC);
        PRAGMA user_version=2;
      `)
      if (schema < 3) db.exec(`
        CREATE TABLE IF NOT EXISTS managed_trees (
          folder TEXT PRIMARY KEY, root TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS tree_exclusions (
          tree TEXT NOT NULL REFERENCES managed_trees(folder) ON DELETE CASCADE,
          folder TEXT NOT NULL, root TEXT NOT NULL, PRIMARY KEY (tree, folder)
        ) STRICT;
        PRAGMA user_version=3;
      `)
    })
    return db
  } catch (error) {
    db.close()
    throw error
  }
}
