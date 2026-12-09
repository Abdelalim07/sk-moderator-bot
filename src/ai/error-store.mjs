import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const REPEAT_THRESHOLD = 3;
const NOTIFY_COOLDOWN_MS = 6 * 60 * 60 * 1000;

export function redactRuntimeText(value, maxLength = 6000) {
  return String(value ?? '')
    .replace(/(\b[\w-]*(?:token|secret|api[_-]?key|password|private[_-]?key)[\w-]*\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/giu, '$1[REDACTED]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/giu, 'Bearer [REDACTED]')
    .replace(/\b(?:gh[pousr]_|github_pat_|glpat-|xox[baprs]-|mfa\.)[A-Za-z0-9_-]{12,}/giu, '[REDACTED]')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{20,}|sk_(?:live|test)_[A-Za-z0-9_-]{12,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|ya29\.[0-9A-Za-z_-]{20,})\b/giu, '[REDACTED]')
    .replace(/\b(?:Authorization|Proxy-Authorization)\s*:\s*(?:Bearer|Basic)\s+[^\s]+/giu, '[REDACTED AUTHORIZATION]')
    .replace(/(DISCORD_TOKEN|SK_GITHUB_TOKEN|SK_AI_GITHUB_TOKEN|GROQ_API_KEY|ANTHROPIC_API_KEY|CLOUDFLARE_API_TOKEN)\s*=\s*[^\s,;]+/giu, '$1=[REDACTED]')
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/gu, '[REDACTED PRIVATE KEY]')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, '')
    .slice(0, maxLength);
}

function errorParts(error, source) {
  const name = redactRuntimeText(error?.name || 'Error', 80) || 'Error';
  const message = redactRuntimeText(error?.message || error || 'Unknown runtime error', 1200);
  const stack = redactRuntimeText(error?.stack || '', 6000);
  const signature = stack.split('\n').slice(0, 7)
    .map(line => line.replace(/:\d+:\d+/gu, ':line').replace(/\s+/gu, ' ').trim())
    .join('\n');
  const stableMessage = message.replace(/\b\d{17,22}\b/gu, '<discord-id>').replace(/0x[0-9a-f]{6,}/giu, '<hex>');
  const fingerprint = createHash('sha256')
    .update(name + '\n' + stableMessage + '\n' + signature)
    .digest('hex');
  return {
    fingerprint,
    name,
    message,
    stack,
    source: redactRuntimeText(source || 'runtime', 100),
  };
}

export function createSelfRepairStore(dataRoot) {
  mkdirSync(dataRoot, { recursive: true });
  const dbPath = path.join(dataRoot, 'sk-moderator.sqlite');
  const legacyPath = path.join(dataRoot, 'sk-ai-repair.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 10000;');
  db.exec('CREATE TABLE IF NOT EXISTS app_data_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL, rows_copied INTEGER NOT NULL DEFAULT 0);');
  db.exec(
    'CREATE TABLE IF NOT EXISTS ai_runtime_errors (' +
      'fingerprint TEXT PRIMARY KEY, occurrence_count INTEGER NOT NULL, first_seen_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, ' +
      'error_name TEXT NOT NULL, message_redacted TEXT NOT NULL, stack_redacted TEXT NOT NULL, last_source TEXT NOT NULL, status TEXT NOT NULL DEFAULT \'open\');' +
    'CREATE INDEX IF NOT EXISTS ai_runtime_errors_last_seen ON ai_runtime_errors(last_seen_at DESC);' +
    'CREATE TABLE IF NOT EXISTS ai_runtime_error_events (' +
      'id INTEGER PRIMARY KEY AUTOINCREMENT, fingerprint TEXT NOT NULL, guild_id TEXT, source TEXT NOT NULL, occurred_at TEXT NOT NULL);' +
    'CREATE INDEX IF NOT EXISTS ai_runtime_error_events_fingerprint ON ai_runtime_error_events(fingerprint, occurred_at DESC);' +
    'CREATE TABLE IF NOT EXISTS ai_runtime_error_notifications (' +
      'fingerprint TEXT NOT NULL, guild_id TEXT NOT NULL, notified_at TEXT NOT NULL, notified_count INTEGER NOT NULL, ' +
      'PRIMARY KEY (fingerprint, guild_id));' +
    'CREATE TABLE IF NOT EXISTS ai_repair_requests (' +
      'id TEXT PRIMARY KEY, guild_id TEXT NOT NULL, owner_id TEXT NOT NULL, error_fingerprint TEXT, title TEXT NOT NULL, summary TEXT NOT NULL, ' +
      'status TEXT NOT NULL, pr_number INTEGER, pr_url TEXT, head_branch TEXT, head_sha TEXT, ci_status TEXT, merged_sha TEXT, ' +
      'approved_by TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, details_json TEXT NOT NULL DEFAULT \'{}\');' +
    'CREATE INDEX IF NOT EXISTS ai_repair_requests_guild_created ON ai_repair_requests(guild_id, created_at DESC);'
  );
  if (existsSync(legacyPath) && !db.prepare('SELECT 1 FROM app_data_migrations WHERE name = ?').get('legacy-sk-ai-repair-sqlite-v1')) {
    db.prepare('ATTACH DATABASE ? AS legacy_repair').run(legacyPath);
    try {
      db.exec('BEGIN IMMEDIATE');
      try {
        let rowsCopied = 0;
        for (const table of ['ai_runtime_errors', 'ai_runtime_error_events', 'ai_runtime_error_notifications', 'ai_repair_requests']) {
          if (db.prepare("SELECT 1 FROM legacy_repair.sqlite_master WHERE type = 'table' AND name = ?").get(table)) {
            const result = db.prepare('INSERT OR IGNORE INTO main.' + table + ' SELECT * FROM legacy_repair.' + table).run();
            rowsCopied += Number(result.changes || 0);
          }
        }
        db.prepare('INSERT INTO app_data_migrations(name, applied_at, rows_copied) VALUES (?, ?, ?)')
          .run('legacy-sk-ai-repair-sqlite-v1', new Date().toISOString(), rowsCopied);
        db.exec('COMMIT');
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch {}
        throw error;
      }
    } finally {
      db.exec('DETACH DATABASE legacy_repair');
    }
  }

  const getErrorStatement = db.prepare('SELECT * FROM ai_runtime_errors WHERE fingerprint = ?');
  const upsertErrorStatement = db.prepare(
    'INSERT INTO ai_runtime_errors(fingerprint, occurrence_count, first_seen_at, last_seen_at, error_name, message_redacted, stack_redacted, last_source, status) ' +
    'VALUES (?, 1, ?, ?, ?, ?, ?, ?, \'open\') ' +
    'ON CONFLICT(fingerprint) DO UPDATE SET occurrence_count = ai_runtime_errors.occurrence_count + 1, ' +
    'last_seen_at = excluded.last_seen_at, error_name = excluded.error_name, message_redacted = excluded.message_redacted, ' +
    'stack_redacted = CASE WHEN excluded.stack_redacted <> \'\' THEN excluded.stack_redacted ELSE ai_runtime_errors.stack_redacted END, ' +
    'last_source = excluded.last_source'
  );
  const insertErrorEvent = db.prepare('INSERT INTO ai_runtime_error_events(fingerprint, guild_id, source, occurred_at) VALUES (?, ?, ?, ?)');
  const getNotification = db.prepare('SELECT notified_at FROM ai_runtime_error_notifications WHERE fingerprint = ? AND guild_id = ?');
  const upsertNotification = db.prepare(
    'INSERT INTO ai_runtime_error_notifications(fingerprint, guild_id, notified_at, notified_count) VALUES (?, ?, ?, ?) ' +
    'ON CONFLICT(fingerprint, guild_id) DO UPDATE SET notified_at = excluded.notified_at, notified_count = excluded.notified_count'
  );
  const insertRepair = db.prepare(
    'INSERT INTO ai_repair_requests(id, guild_id, owner_id, error_fingerprint, title, summary, status, pr_number, pr_url, head_branch, head_sha, ci_status, merged_sha, approved_by, created_at, updated_at, details_json) ' +
    'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  );
  const getRepairStatement = db.prepare('SELECT * FROM ai_repair_requests WHERE id = ?');
  const updateRepairStatement = db.prepare(
    'UPDATE ai_repair_requests SET status = ?, pr_number = ?, pr_url = ?, head_branch = ?, head_sha = ?, ci_status = ?, merged_sha = ?, approved_by = ?, updated_at = ?, details_json = ? WHERE id = ?'
  );

  return {
    path: dbPath,
    recordError(error, { source = 'runtime', guildId = null, now = Date.now() } = {}) {
      const parts = errorParts(error, source);
      const timestamp = new Date(now).toISOString();
      db.exec('BEGIN IMMEDIATE');
      try {
        upsertErrorStatement.run(parts.fingerprint, timestamp, timestamp, parts.name, parts.message, parts.stack, parts.source);
        insertErrorEvent.run(parts.fingerprint, guildId ? String(guildId) : null, parts.source, timestamp);
        db.exec('DELETE FROM ai_runtime_error_events WHERE id NOT IN (SELECT id FROM ai_runtime_error_events ORDER BY id DESC LIMIT 2000)');
        db.exec('COMMIT');
      } catch (failure) {
        try { db.exec('ROLLBACK'); } catch {}
        throw failure;
      }
      const row = getErrorStatement.get(parts.fingerprint);
      const notification = guildId ? getNotification.get(parts.fingerprint, String(guildId)) : null;
      const notifiedAt = notification ? Date.parse(notification.notified_at) : NaN;
      const shouldNotify = Number(row?.occurrence_count || 0) >= REPEAT_THRESHOLD &&
        (!Number.isFinite(notifiedAt) || now - notifiedAt >= NOTIFY_COOLDOWN_MS);
      return {
        fingerprint: parts.fingerprint,
        occurrenceCount: Number(row?.occurrence_count || 1),
        name: parts.name,
        message: parts.message,
        source: parts.source,
        shouldNotify,
      };
    },
    shouldNotify(fingerprint, guildId, occurrenceCount, now = Date.now()) {
      if (Number(occurrenceCount) < REPEAT_THRESHOLD) return false;
      const notification = getNotification.get(String(fingerprint), String(guildId));
      const notifiedAt = notification ? Date.parse(notification.notified_at) : NaN;
      return !Number.isFinite(notifiedAt) || now - notifiedAt >= NOTIFY_COOLDOWN_MS;
    },
    markNotified(fingerprint, guildId, occurrenceCount, now = Date.now()) {
      upsertNotification.run(String(fingerprint), String(guildId), new Date(now).toISOString(), Number(occurrenceCount) || 0);
      return true;
    },
    getError(fingerprint) {
      const row = getErrorStatement.get(String(fingerprint || ''));
      if (!row) return null;
      return {
        fingerprint: row.fingerprint,
        occurrenceCount: Number(row.occurrence_count),
        firstSeenAt: row.first_seen_at,
        lastSeenAt: row.last_seen_at,
        name: row.error_name,
        message: row.message_redacted,
        stack: row.stack_redacted,
        source: row.last_source,
        status: row.status,
      };
    },
    listRecentErrors(limit = 20) {
      const safeLimit = Math.min(100, Math.max(1, Math.trunc(Number(limit) || 20)));
      return db.prepare('SELECT fingerprint, occurrence_count AS occurrenceCount, first_seen_at AS firstSeenAt, last_seen_at AS lastSeenAt, error_name AS name, message_redacted AS message, last_source AS source, status FROM ai_runtime_errors ORDER BY last_seen_at DESC LIMIT ?').all(safeLimit);
    },
    createRepairRequest(input) {
      const id = String(input.id || randomUUID());
      const now = new Date().toISOString();
      insertRepair.run(
        id, String(input.guildId), String(input.ownerId), input.errorFingerprint ? String(input.errorFingerprint) : null,
        redactRuntimeText(input.title, 120), redactRuntimeText(input.summary, 3000),
        String(input.status || 'creating_pr'), Number.isInteger(input.prNumber) ? input.prNumber : null,
        input.prUrl ? String(input.prUrl).slice(0, 500) : null,
        input.headBranch ? String(input.headBranch).slice(0, 120) : null,
        input.headSha ? String(input.headSha).slice(0, 80) : null,
        input.ciStatus ? String(input.ciStatus).slice(0, 40) : null,
        null, null, now, now, JSON.stringify(input.details || {}).slice(0, 8000)
      );
      return this.getRepairRequest(id);
    },
    getRepairRequest(id) {
      const row = getRepairStatement.get(String(id || ''));
      if (!row) return null;
      let details = {};
      try { details = JSON.parse(row.details_json || '{}'); } catch {}
      return {
        id: row.id, guildId: row.guild_id, ownerId: row.owner_id, errorFingerprint: row.error_fingerprint,
        title: row.title, summary: row.summary, status: row.status, prNumber: row.pr_number,
        prUrl: row.pr_url, headBranch: row.head_branch, headSha: row.head_sha, ciStatus: row.ci_status,
        mergedSha: row.merged_sha, approvedBy: row.approved_by, createdAt: row.created_at,
        updatedAt: row.updated_at, details,
      };
    },
    updateRepairRequest(id, patch = {}) {
      const current = this.getRepairRequest(id);
      if (!current) throw new Error('Repair request not found.');
      updateRepairStatement.run(
        String(patch.status ?? current.status),
        patch.prNumber === undefined ? current.prNumber : patch.prNumber,
        patch.prUrl === undefined ? current.prUrl : patch.prUrl,
        patch.headBranch === undefined ? current.headBranch : patch.headBranch,
        patch.headSha === undefined ? current.headSha : patch.headSha,
        patch.ciStatus === undefined ? current.ciStatus : patch.ciStatus,
        patch.mergedSha === undefined ? current.mergedSha : patch.mergedSha,
        patch.approvedBy === undefined ? current.approvedBy : patch.approvedBy,
        new Date().toISOString(),
        JSON.stringify(patch.details === undefined ? current.details : patch.details).slice(0, 8000),
        String(id)
      );
      return this.getRepairRequest(id);
    },
    close() {
      db.close();
    }
  };
}

export const SELF_REPAIR_REPEAT_THRESHOLD = REPEAT_THRESHOLD;
