import { deflateSync, inflateSync } from 'zlib';
import axios from 'axios';

const encoder = new TextDecoder();

export class CompressibleSession {
  constructor(db, sessionId) {
    this.db = db;
    this.sessionId = sessionId;
    this.summary = '';
    this.logs = [];
    this.created_at = 0;
    this.updated_at = 0;
  }

  load() {
    const row = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(this.sessionId);
    if (!row) return null;
    this.summary = row.summary || '';
    this.created_at = row.created_at;
    this.updated_at = row.updated_at;
    try {
      const compressed = Buffer.from(row.logs, 'base64');
      if (compressed.length > 0 && compressed[0] === 0x78) {
        this.logs = JSON.parse(inflateSync(compressed).toString('utf-8'));
      } else {
        this.logs = JSON.parse(compressed.toString('utf-8'));
      }
    } catch {
      try { this.logs = JSON.parse(row.logs); } catch { this.logs = []; }
    }
    return { id: row.id, summary: this.summary, logs: this.logs, created_at: this.created_at };
  }

  save() {
    const logsStr = JSON.stringify(this.logs);
    const compressed = deflateSync(logsStr, { level: 6 });
    this.db.prepare(`
      INSERT INTO sessions (id, summary, logs, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        summary = excluded.summary,
        logs = excluded.logs,
        updated_at = excluded.updated_at
    `).run(
      this.sessionId,
      this.summary,
      compressed.toString('base64'),
      this.created_at || Date.now(),
      Date.now()
    );
  }

  async append(role, content) {
    if (!this.created_at) this.created_at = Date.now();
    this.logs.push({ role, content });
    this.updated_at = Date.now();
    if (this.logs.length >= 6) {
      await this.compress();
    }
    this.save();
  }

  async compress() {
    const toCompress = this.logs.slice(0, -2);
    const recent = this.logs.slice(-2);
    const transcript = toCompress.map(l => `${l.role}: ${l.content}`).join('\n');

    try {
      const resp = await axios.post('http://127.0.0.1:3210/v1/chat/completions', {
        model: 'all',
        messages: [
          { role: 'system', content: 'Summarize the following conversation concisely, preserving key decisions, code changes, and intent.' },
          { role: 'user', content: transcript }
        ],
        stream: false,
      }, { timeout: 15000 });

      const summary = resp.data?.choices?.[0]?.message?.content || '';
      this.summary = this.summary
        ? `${this.summary}\n${summary}`
        : summary;
      this.logs = recent;
    } catch {
      this.summary = this.summary || 'Compression failed, preserving logs.';
    }
  }

  destroy() {
    this.db.prepare('DELETE FROM sessions WHERE id = ?').run(this.sessionId);
  }

  getOptimizedPayload() {
    const recent = this.logs.slice(-2).map(l => `${l.role}: ${l.content}`).join('\n');
    return [this.summary, recent].filter(Boolean).join('\n');
  }
}
