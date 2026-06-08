/**
 * Proxima IDE — Database Layer
 *
 * Uses sql.js (WASM-based SQLite, zero native compilation) with
 * a compatibility wrapper that mimics the better-sqlite3 API.
 *
 * This way the rest of the codebase (dynamic-memory, remembrance-engine, etc.)
 * continues to work without modification.
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

let _db = null;
let _SQL = null; // holds the sql.js module after init

// ─── better-sqlite3 compatibility wrapper ──────────────────────────────

class StatementWrapper {
  constructor(db, sql) {
    this.db = db;
    this.sql = sql;
    this._stmt = null;
  }

  _ensureStmt() {
    if (!this._stmt) {
      this._stmt = this.db.prepare(this.sql);
    }
    return this._stmt;
  }

  _freeStmt() {
    if (this._stmt) {
      this._stmt.free();
      this._stmt = null;
    }
  }

  get(...params) {
    const stmt = this._ensureStmt();
    stmt.bind(params);
    try {
      if (stmt.step()) {
        return stmt.getAsObject();
      }
      return undefined;
    } finally {
      this._freeStmt();
    }
  }

  all(...params) {
    const stmt = this._ensureStmt();
    stmt.bind(params);
    const results = [];
    try {
      while (stmt.step()) {
        results.push(stmt.getAsObject());
      }
    } finally {
      this._freeStmt();
    }
    return results;
  }

  run(...params) {
    const stmt = this._ensureStmt();
    stmt.bind(params);
    try {
      stmt.step();
      return { changes: this.db.getRowsModified(), lastInsertRowid: 0 };
    } finally {
      this._freeStmt();
    }
  }
}

class DatabaseWrapper {
  constructor(sqlDb, filePath) {
    this._db = sqlDb;
    this._filePath = filePath;
  }

  prepare(sql) {
    return new StatementWrapper(this._db, sql);
  }

  exec(sql) {
    return this._db.exec(sql);
  }

  run(sql, params = []) {
    this._db.run(sql, params);
  }

  close() {
    // Export to disk before closing
    if (this._filePath) {
      const data = this._db.export();
      fs.writeFileSync(this._filePath, Buffer.from(data));
    }
    this._db.close();
  }

  pragma(str) {
    const eqIdx = str.indexOf('=');
    if (eqIdx === -1) {
      this._db.run(`PRAGMA ${str}`);
    } else {
      const key = str.substring(0, eqIdx).trim();
      const val = str.substring(eqIdx + 1).trim();
      this._db.run(`PRAGMA ${key} = ${val}`);
    }
  }

  transaction(fn) {
    return (...args) => {
      this._db.run('BEGIN');
      try {
        const result = fn(...args);
        this._db.run('COMMIT');
        return result;
      } catch (e) {
        this._db.run('ROLLBACK');
        throw e;
      }
    };
  }
}

// ─── Database singleton ────────────────────────────────────────────────

export async function getDatabase(dbPath) {
  if (_db) return _db;

  // Lazy-load sql.js (WASM module)
  if (!_SQL) {
    const initSqlJs = (await import('sql.js')).default;
    _SQL = await initSqlJs();
  }

  const resolvedPath = dbPath || path.resolve(__dirname, '..', '.proxima', 'sessions.db');
  const dir = path.dirname(resolvedPath);

  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  let sqlDb;
  if (fs.existsSync(resolvedPath)) {
    const buffer = fs.readFileSync(resolvedPath);
    sqlDb = new _SQL.Database(buffer);
  } else {
    sqlDb = new _SQL.Database();
  }

  // Auto-save every 5 seconds
  const autoSaveInterval = setInterval(() => {
    if (_db && _db._filePath) {
      try {
        const data = _db._db.export();
        fs.writeFileSync(_db._filePath, Buffer.from(data));
      } catch {
        /* silent */
      }
    }
  }, 5000);
  autoSaveInterval.unref?.();

  _db = new DatabaseWrapper(sqlDb, resolvedPath);

  // Apply pragmas
  _db.pragma('journal_mode = WAL');
  _db.pragma('synchronous = NORMAL');
  _db.pragma('cache_size = -64000');
  _db.pragma('busy_timeout = 5000');
  _db.pragma('foreign_keys = ON');
  _db.pragma('temp_store = MEMORY');

  _initSchema(_db);

  return _db;
}

// For sync usage when db is already initialized
export function getDbSync() {
  return _db;
}

function _initSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      path TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS scheduled_tasks (
      id TEXT PRIMARY KEY,
      project_id TEXT,
      name TEXT NOT NULL,
      command TEXT NOT NULL,
      cron TEXT NOT NULL,
      last_run INTEGER,
      status TEXT DEFAULT 'idle',
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS background_tasks (
      id TEXT PRIMARY KEY,
      project_id TEXT,
      name TEXT NOT NULL,
      command TEXT NOT NULL,
      status TEXT NOT NULL,
      pid INTEGER,
      logs_path TEXT,
      exit_code INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      summary TEXT NOT NULL DEFAULT 'Fresh session started.',
      logs TEXT NOT NULL DEFAULT '[]',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS remembrance (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      action TEXT NOT NULL,
      files TEXT NOT NULL DEFAULT '[]',
      intent TEXT NOT NULL DEFAULT '',
      timestamp INTEGER NOT NULL,
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_remembrance_session ON remembrance(session_id);

    CREATE TABLE IF NOT EXISTS dependencies (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source_file TEXT NOT NULL,
      target_file TEXT NOT NULL,
      UNIQUE(source_file, target_file)
    );
    CREATE INDEX IF NOT EXISTS idx_dep_source ON dependencies(source_file);
    CREATE INDEX IF NOT EXISTS idx_dep_target ON dependencies(target_file);

    CREATE TABLE IF NOT EXISTS file_cache (
      path TEXT PRIMARY KEY,
      content TEXT NOT NULL,
      size INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    );
  `);

  try {
    db.exec('ALTER TABLE sessions ADD COLUMN project_id TEXT;');
  } catch (e) {
    // Ignore error if column already exists
  }
}

// ─── Session CRUD ──────────────────────────────────────────────────────

export function createSession(db, id, summary = 'Fresh session started.') {
  const stmt = db.prepare(
    'INSERT OR REPLACE INTO sessions (id, summary, logs, created_at, updated_at) VALUES (?, ?, ?, ?, ?)'
  );
  const now = Date.now();
  stmt.run(id, summary, '[]', now, now);
  return { id, summary, logs: [], created_at: now, updated_at: now };
}

export function getSession(db, id) {
  const row = db.prepare('SELECT * FROM sessions WHERE id = ?').get(id);
  if (!row) return null;
  return { ...row, logs: JSON.parse(row.logs || '[]') };
}

export function updateSession(db, id, data) {
  const fields = [];
  const values = [];

  if (data.summary !== undefined) { fields.push('summary = ?'); values.push(data.summary); }
  if (data.logs !== undefined) { fields.push('logs = ?'); values.push(JSON.stringify(data.logs)); }

  fields.push('updated_at = ?');
  values.push(Date.now());
  values.push(id);

  db.prepare(`UPDATE sessions SET ${fields.join(', ')} WHERE id = ?`).run(...values);
}

export function deleteSession(db, id) {
  db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
}

export function listSessions(db) {
  return db.prepare('SELECT id, created_at, updated_at, summary FROM sessions ORDER BY updated_at DESC').all();
}

// ─── Remembrance ───────────────────────────────────────────────────────

export function addRemembrance(db, sessionId, action, files, intent) {
  const stmt = db.prepare(
    'INSERT INTO remembrance (session_id, action, files, intent, timestamp) VALUES (?, ?, ?, ?, ?)'
  );
  stmt.run(sessionId, action, JSON.stringify(files), intent, Date.now());
}

export function getRemembranceContext(db, sessionId, limit = 10) {
  const rows = db.prepare(
    'SELECT * FROM remembrance WHERE session_id = ? ORDER BY timestamp DESC LIMIT ?'
  ).all(sessionId, limit);
  if (rows.length === 0) return 'No past modifications recorded.';

  return rows.reverse().map(r =>
    `[${new Date(r.timestamp).toISOString()}] Action: ${r.action}\n Files: ${r.files}\n Intent: ${r.intent}`
  ).join('\n---\n');
}

export function clearRemembrance(db, sessionId) {
  db.prepare('DELETE FROM remembrance WHERE session_id = ?').run(sessionId);
}

// ─── Dependencies ──────────────────────────────────────────────────────

export function saveDependencies(db, dependencies) {
  const insert = db.prepare('INSERT OR REPLACE INTO dependencies (source_file, target_file) VALUES (?, ?)');
  const clear = db.prepare('DELETE FROM dependencies');

  const transaction = db.transaction(() => {
    clear.run();
    for (const [source, targets] of dependencies) {
      for (const target of targets) {
        insert.run(source, target);
      }
    }
  });

  transaction();
}

export function loadDependencies(db) {
  const rows = db.prepare('SELECT * FROM dependencies').all();
  const graph = new Map();
  for (const row of rows) {
    if (!graph.has(row.source_file)) graph.set(row.source_file, new Set());
    graph.get(row.source_file).add(row.target_file);
  }
  return graph;
}

export function getImpactCone(db, changedFilePath) {
  const basename = path.basename(changedFilePath).split('.')[0];
  const rows = db.prepare('SELECT source_file FROM dependencies WHERE target_file LIKE ?').all(`%${basename}%`);
  return rows.map(r => r.source_file);
}

// ─── File Cache ────────────────────────────────────────────────────────

export function getCachedFile(db, filePath) {
  const row = db.prepare('SELECT content FROM file_cache WHERE path = ?').get(filePath);
  return row ? row.content : null;
}

export function setCachedFile(db, filePath, content) {
  db.prepare(
    'INSERT OR REPLACE INTO file_cache (path, content, size, updated_at) VALUES (?, ?, ?, ?)'
  ).run(filePath, content, Buffer.byteLength(content, 'utf-8'), Date.now());
}

export function invalidateCachedFile(db, filePath) {
  db.prepare('DELETE FROM file_cache WHERE path = ?').run(filePath);
}

export function pruneFileCache(db, maxSize = 50 * 1024 * 1024) {
  const row = db.prepare('SELECT COALESCE(SUM(size), 0) as total FROM file_cache').get();
  const total = row ? row.total : 0;
  if (total <= maxSize) return;

  db.exec(`
    DELETE FROM file_cache WHERE path IN (
      SELECT path FROM file_cache ORDER BY updated_at ASC
      LIMIT (SELECT COUNT(*) - 100 FROM file_cache)
    )
  `);
}

export function closeDatabase() {
  if (_db) {
    _db.close();
    _db = null;
  }
}


// ─── Projects CRUD ─────────────────────────────────────────────────────

export function createProject(db, { id, name, path }) {
  const stmt = db.prepare(
    'INSERT INTO projects (id, name, path, created_at) VALUES (?, ?, ?, ?)'
  );
  const now = Date.now();
  stmt.run(id, name, path, now);
  return { id, name, path, created_at: now };
}

export function listProjects(db) {
  return db.prepare('SELECT * FROM projects ORDER BY created_at DESC').all();
}

export function getProject(db, id) {
  return db.prepare('SELECT * FROM projects WHERE id = ?').get(id);
}

export function deleteProject(db, id) {
  db.prepare('DELETE FROM projects WHERE id = ?').run(id);
}

// ─── Scheduled Tasks CRUD ──────────────────────────────────────────────

export function createScheduledTask(db, { id, project_id, name, command, cron }) {
  const stmt = db.prepare(
    'INSERT INTO scheduled_tasks (id, project_id, name, command, cron, last_run, status) VALUES (?, ?, ?, ?, ?, ?, ?)'
  );
  stmt.run(id, project_id || null, name, command, cron, null, 'idle');
  return { id, project_id, name, command, cron, last_run: null, status: 'idle' };
}

export function listScheduledTasks(db, projectId = null) {
  if (projectId) {
    return db.prepare('SELECT * FROM scheduled_tasks WHERE project_id = ?').all(projectId);
  }
  return db.prepare('SELECT * FROM scheduled_tasks').all();
}

export function updateScheduledTask(db, id, data) {
  const fields = [];
  const values = [];

  const allowedFields = ['project_id', 'name', 'command', 'cron', 'last_run', 'status'];
  for (const key of allowedFields) {
    if (data[key] !== undefined) {
      fields.push(`${key} = ?`);
      values.push(data[key]);
    }
  }

  if (fields.length === 0) return;

  values.push(id);
  db.prepare(`UPDATE scheduled_tasks SET ${fields.join(', ')} WHERE id = ?`).run(...values);
}

export function deleteScheduledTask(db, id) {
  db.prepare('DELETE FROM scheduled_tasks WHERE id = ?').run(id);
}

// ─── Background Tasks CRUD ─────────────────────────────────────────────

export function createBackgroundTask(db, { id, project_id, name, command, status, pid, logs_path }) {
  const stmt = db.prepare(
    'INSERT INTO background_tasks (id, project_id, name, command, status, pid, logs_path, exit_code, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  );
  const now = Date.now();
  stmt.run(
    id,
    project_id || null,
    name,
    command,
    status,
    pid !== undefined ? pid : null,
    logs_path || null,
    null,
    now,
    now
  );
  return {
    id,
    project_id,
    name,
    command,
    status,
    pid: pid !== undefined ? pid : null,
    logs_path: logs_path || null,
    exit_code: null,
    created_at: now,
    updated_at: now
  };
}

export function getBackgroundTask(db, id) {
  return db.prepare('SELECT * FROM background_tasks WHERE id = ?').get(id);
}

export function updateBackgroundTask(db, id, data) {
  const fields = [];
  const values = [];

  const allowedFields = ['status', 'pid', 'exit_code', 'logs_path', 'project_id', 'name', 'command'];
  for (const key of allowedFields) {
    if (data[key] !== undefined) {
      fields.push(`${key} = ?`);
      values.push(data[key]);
    }
  }

  fields.push('updated_at = ?');
  values.push(Date.now());

  values.push(id);
  db.prepare(`UPDATE background_tasks SET ${fields.join(', ')} WHERE id = ?`).run(...values);
}

export function listBackgroundTasks(db, projectId = null) {
  if (projectId) {
    return db.prepare('SELECT * FROM background_tasks WHERE project_id = ? ORDER BY updated_at DESC').all(projectId);
  }
  return db.prepare('SELECT * FROM background_tasks ORDER BY updated_at DESC').all();
}

export function deleteBackgroundTask(db, id) {
  db.prepare('DELETE FROM background_tasks WHERE id = ?').run(id);
}
