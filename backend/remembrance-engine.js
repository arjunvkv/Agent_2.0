export class RemembranceEngine {
  constructor(db) {
    this.db = db;
  }

  commit(sessionId, actionSummary, impactedFiles = [], intentExplanation = '') {
    const stmt = this.db.prepare(`
      INSERT INTO remembrance (session_id, action, files, intent, timestamp)
      VALUES (?, ?, ?, ?, ?)
    `);
    stmt.run(sessionId, actionSummary, JSON.stringify(impactedFiles), intentExplanation, Date.now());
  }

  getContext(sessionId) {
    const rows = this.db.prepare(`
      SELECT action, files, intent, timestamp
      FROM remembrance
      WHERE session_id = ?
      ORDER BY timestamp DESC
      LIMIT 10
    `).all(sessionId);

    return rows.reverse().map((r, i) => {
      const files = JSON.parse(r.files);
      return `[${i + 1}] ${r.action}${files.length ? ` (files: ${files.join(', ')})` : ''}${r.intent ? ` — ${r.intent}` : ''}`;
    }).join('\n');
  }

  getHistory(sessionId) {
    return this.db.prepare(`
      SELECT * FROM remembrance
      WHERE session_id = ?
      ORDER BY timestamp ASC
    `).all(sessionId);
  }
}
