import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, access } from 'node:fs/promises';
import path from 'node:path';

const ACTION_RUN_BOOT_ID = randomUUID();

function redactConversationContent(value) {
  return String(value)
    .replace(/(\b[\w-]*(?:token|secret|api[_-]?key|password|private[_-]?key)[\w-]*\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/giu, '$1[REDACTED]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/giu, 'Bearer [REDACTED]')
    .replace(/\b(?:ghp_|github_pat_|glpat-|xox[baprs]-)[A-Za-z0-9_-]{12,}/giu, '[REDACTED]');
}

async function fileExists(file) {
  try { await access(file); return true; } catch { return false; }
}

async function migrateLegacyTables(db, sourcePath, alias, tables, migrationName) {
  if (!await fileExists(sourcePath)) return { migrated: false, tables: 0 };
  const prior = db.prepare('SELECT name FROM app_data_migrations WHERE name = ?').get(migrationName);
  if (prior) return { migrated: false, tables: 0 };
  const safeAlias = alias === 'legacy_ai' || alias === 'legacy_repair' ? alias : null;
  if (!safeAlias) throw new Error('Invalid legacy SQLite attachment alias.');
  db.prepare('ATTACH DATABASE ? AS ' + safeAlias).run(sourcePath);
  let copied = 0;
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const table of tables) {
        const exists = db.prepare("SELECT 1 AS found FROM " + safeAlias + ".sqlite_master WHERE type = 'table' AND name = ?").get(table);
        if (!exists) continue;
        const result = db.prepare('INSERT OR IGNORE INTO main.' + table + ' SELECT * FROM ' + safeAlias + '.' + table).run();
        copied += Number(result.changes || 0);
      }
      db.prepare('INSERT INTO app_data_migrations(name, applied_at, rows_copied) VALUES (?, ?, ?)')
        .run(migrationName, new Date().toISOString(), copied);
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  } finally {
    db.exec('DETACH DATABASE ' + safeAlias);
  }
  return { migrated: true, tables: copied };
}

export async function openAIDatabase(dataRoot, { bootId = ACTION_RUN_BOOT_ID } = {}) {
  await mkdir(dataRoot, { recursive: true });
  const dbPath = path.join(dataRoot, 'sk-moderator.sqlite');
  const legacyAiPath = path.join(dataRoot, 'sk-ai.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout = 10000;');
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;');
  db.exec('CREATE TABLE IF NOT EXISTS app_data_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL, rows_copied INTEGER NOT NULL DEFAULT 0);');
  db.exec(
    'CREATE TABLE IF NOT EXISTS ai_guild_settings (guild_id TEXT PRIMARY KEY, instructions TEXT NOT NULL, updated_by TEXT NOT NULL, updated_at TEXT NOT NULL);' +
    'CREATE TABLE IF NOT EXISTS ai_usage (provider TEXT NOT NULL, metric TEXT NOT NULL, period TEXT NOT NULL, value REAL NOT NULL DEFAULT 0, updated_at TEXT NOT NULL, PRIMARY KEY (provider, metric, period));' +
    'CREATE TABLE IF NOT EXISTS ai_audit (id INTEGER PRIMARY KEY AUTOINCREMENT, guild_id TEXT NOT NULL, actor_id TEXT NOT NULL, action TEXT NOT NULL, status TEXT NOT NULL, details_json TEXT NOT NULL, created_at TEXT NOT NULL);' +
    'CREATE TABLE IF NOT EXISTS ai_server_memory (guild_id TEXT NOT NULL, memory_key TEXT NOT NULL, content TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (guild_id, memory_key));' +
    'CREATE TABLE IF NOT EXISTS ai_access_settings (guild_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 1, updated_by TEXT NOT NULL, updated_at TEXT NOT NULL);' +
    'CREATE TABLE IF NOT EXISTS ai_channel_access_settings (guild_id TEXT NOT NULL, channel_id TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, updated_by TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (guild_id, channel_id));' +
    'CREATE TABLE IF NOT EXISTS ai_confirmation_settings (guild_id TEXT PRIMARY KEY, owner_auto_confirm INTEGER NOT NULL DEFAULT 0, updated_by TEXT NOT NULL, updated_at TEXT NOT NULL);' +
    'CREATE TABLE IF NOT EXISTS ai_allowed_senders (guild_id TEXT NOT NULL, user_id TEXT NOT NULL, added_by TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (guild_id, user_id));' +
    'CREATE TABLE IF NOT EXISTS ai_conversations (guild_id TEXT NOT NULL, channel_id TEXT NOT NULL, user_id TEXT NOT NULL, messages_json TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (guild_id, channel_id, user_id));' +
    'CREATE TABLE IF NOT EXISTS ai_dm_campaigns (campaign_key TEXT PRIMARY KEY, scope_key TEXT NOT NULL, guild_id TEXT NOT NULL, actor_id TEXT NOT NULL, role_names_json TEXT NOT NULL, activity_source TEXT NOT NULL, status TEXT NOT NULL, sent_count INTEGER NOT NULL DEFAULT 0, skipped_count INTEGER NOT NULL DEFAULT 0, failed_count INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, completed_at TEXT);' +
    'CREATE TABLE IF NOT EXISTS ai_search_documents (id INTEGER PRIMARY KEY AUTOINCREMENT, guild_id TEXT NOT NULL, source_type TEXT NOT NULL, source_key TEXT NOT NULL, title TEXT NOT NULL, content TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(guild_id, source_type, source_key));' +
    'CREATE INDEX IF NOT EXISTS ai_search_documents_scope ON ai_search_documents(guild_id, source_type, updated_at DESC);' +
    'CREATE INDEX IF NOT EXISTS ai_dm_campaign_scope_created ON ai_dm_campaigns(guild_id, scope_key, created_at DESC);' +
    'CREATE INDEX IF NOT EXISTS ai_audit_guild_created ON ai_audit(guild_id, created_at DESC);' +
    'CREATE INDEX IF NOT EXISTS ai_conversations_updated ON ai_conversations(updated_at DESC);'
  );
  db.exec(
    'CREATE TABLE IF NOT EXISTS ai_quota_reservations (id TEXT PRIMARY KEY, provider TEXT NOT NULL, metric TEXT NOT NULL, amount REAL NOT NULL, created_at_ms INTEGER NOT NULL, expires_at_ms INTEGER NOT NULL);' +
    'CREATE INDEX IF NOT EXISTS ai_quota_reservations_window ON ai_quota_reservations(provider, metric, expires_at_ms);' +
    'CREATE TABLE IF NOT EXISTS ai_provider_health (provider TEXT PRIMARY KEY, snapshot_json TEXT NOT NULL, updated_at TEXT NOT NULL);' +
    'CREATE TABLE IF NOT EXISTS ai_jobs (id TEXT PRIMARY KEY, job_type TEXT NOT NULL, idempotency_key TEXT NOT NULL UNIQUE, payload_json TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN (\'queued\',\'running\',\'retry_wait\',\'completed\',\'dead\')), available_at_ms INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL DEFAULT 8, lease_owner TEXT, lease_expires_at_ms INTEGER, last_error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, completed_at TEXT);' +
    'CREATE INDEX IF NOT EXISTS ai_jobs_ready ON ai_jobs(state, available_at_ms, created_at);' +
    'CREATE INDEX IF NOT EXISTS ai_jobs_lease ON ai_jobs(state, lease_expires_at_ms);' +
    'CREATE TABLE IF NOT EXISTS ai_action_runs (id TEXT PRIMARY KEY, guild_id TEXT NOT NULL, requester_id TEXT NOT NULL, plan_json TEXT NOT NULL, plan_hash TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN (\'prepared\',\'executing\',\'succeeded\',\'failed\',\'outcome_unknown\')), boot_id TEXT NOT NULL, expires_at_ms INTEGER NOT NULL, error_code TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);' +
    'CREATE INDEX IF NOT EXISTS ai_action_runs_guild_status ON ai_action_runs(guild_id, status, updated_at DESC);' +
    'CREATE TABLE IF NOT EXISTS ai_action_steps (id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES ai_action_runs(id) ON DELETE CASCADE, step_index INTEGER NOT NULL, idempotency_key TEXT NOT NULL UNIQUE, action TEXT NOT NULL, args_json TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN (\'prepared\',\'executing\',\'succeeded\',\'failed\',\'outcome_unknown\')), result_json TEXT, error_code TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(run_id, step_index));' +
    'CREATE INDEX IF NOT EXISTS ai_action_steps_run_status ON ai_action_steps(run_id, status, step_index);' +
    'CREATE TABLE IF NOT EXISTS ai_server_memory_conflicts (id INTEGER PRIMARY KEY AUTOINCREMENT, guild_id TEXT NOT NULL, memory_key TEXT NOT NULL, existing_content TEXT NOT NULL, proposed_content TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN (\'open\',\'resolved\',\'rejected\')), created_at TEXT NOT NULL, updated_by TEXT NOT NULL, resolved_at TEXT, resolved_by TEXT);' +
    'CREATE INDEX IF NOT EXISTS ai_memory_conflicts_scope ON ai_server_memory_conflicts(guild_id, memory_key, status, created_at DESC);'
  );
  await migrateLegacyTables(db, legacyAiPath, 'legacy_ai', [
    'ai_guild_settings', 'ai_usage', 'ai_audit', 'ai_server_memory', 'ai_access_settings',
    'ai_channel_access_settings', 'ai_confirmation_settings', 'ai_allowed_senders',
    'ai_conversations', 'ai_dm_campaigns', 'ai_search_documents'
  ], 'legacy-sk-ai-sqlite-v1');
  db.prepare('DELETE FROM ai_quota_reservations WHERE expires_at_ms <= ?').run(Date.now());
  db.exec('BEGIN IMMEDIATE');
  try {
    const staleRuns = db.prepare("SELECT id FROM ai_action_runs WHERE boot_id <> ? AND status IN ('prepared','executing')").all(String(bootId));
    const stamp = new Date().toISOString();
    const staleSteps = db.prepare("UPDATE ai_action_steps SET status = CASE WHEN status = 'executing' THEN 'outcome_unknown' ELSE 'failed' END, error_code = CASE WHEN status = 'executing' THEN 'RECOVERED_AFTER_RESTART' ELSE 'CONFIRMATION_INVALIDATED_AFTER_RESTART' END, updated_at = ? WHERE run_id = ? AND status IN ('prepared','executing')");
    const staleRun = db.prepare("UPDATE ai_action_runs SET status = CASE WHEN EXISTS (SELECT 1 FROM ai_action_steps WHERE run_id = ? AND status = 'outcome_unknown') THEN 'outcome_unknown' ELSE 'failed' END, error_code = 'RECOVERED_AFTER_RESTART', updated_at = ? WHERE id = ?");
    for (const run of staleRuns) { staleSteps.run(stamp, run.id); staleRun.run(run.id, stamp, run.id); }
    db.exec('COMMIT');
  } catch (error) { try { db.exec('ROLLBACK'); } catch {} throw error; }
  db.exec("DELETE FROM ai_audit WHERE created_at < datetime('now', '-30 days');");
  db.exec("DELETE FROM ai_conversations WHERE julianday(updated_at) < julianday('now', '-2 days');");
  db.exec("DELETE FROM ai_usage WHERE updated_at < datetime('now', '-45 days');");
  db.exec("DELETE FROM ai_dm_campaigns WHERE julianday(created_at) < julianday('now', '-30 days');");
  db.exec(
    "CREATE VIRTUAL TABLE IF NOT EXISTS ai_search_documents_fts USING fts5(title, content, content='ai_search_documents', content_rowid='id', tokenize='unicode61 remove_diacritics 2');" +
    "CREATE TRIGGER IF NOT EXISTS ai_search_documents_ai AFTER INSERT ON ai_search_documents BEGIN " +
      "INSERT INTO ai_search_documents_fts(rowid, title, content) VALUES (new.id, new.title, new.content); END;" +
    "CREATE TRIGGER IF NOT EXISTS ai_search_documents_ad AFTER DELETE ON ai_search_documents BEGIN " +
      "INSERT INTO ai_search_documents_fts(ai_search_documents_fts, rowid, title, content) VALUES ('delete', old.id, old.title, old.content); END;" +
    "CREATE TRIGGER IF NOT EXISTS ai_search_documents_au AFTER UPDATE ON ai_search_documents BEGIN " +
      "INSERT INTO ai_search_documents_fts(ai_search_documents_fts, rowid, title, content) VALUES ('delete', old.id, old.title, old.content);" +
      "INSERT INTO ai_search_documents_fts(rowid, title, content) VALUES (new.id, new.title, new.content); END;" +
    "INSERT INTO ai_search_documents_fts(ai_search_documents_fts) VALUES ('rebuild');"
  );

  const getSettings = db.prepare('SELECT instructions, updated_by, updated_at FROM ai_guild_settings WHERE guild_id = ?');
  const setSettings = db.prepare('INSERT INTO ai_guild_settings(guild_id, instructions, updated_by, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(guild_id) DO UPDATE SET instructions = excluded.instructions, updated_by = excluded.updated_by, updated_at = excluded.updated_at');
  const getUsage = db.prepare('SELECT value FROM ai_usage WHERE provider = ? AND metric = ? AND period = ?');
  const incrementUsage = db.prepare('INSERT INTO ai_usage(provider, metric, period, value, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(provider, metric, period) DO UPDATE SET value = ai_usage.value + excluded.value, updated_at = excluded.updated_at');
  const setUsage = db.prepare('INSERT INTO ai_usage(provider, metric, period, value, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(provider, metric, period) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at');
  const addAudit = db.prepare('INSERT INTO ai_audit(guild_id, actor_id, action, status, details_json, created_at) VALUES (?, ?, ?, ?, ?, ?)');
  const getMemory = db.prepare('SELECT memory_key, content, updated_at FROM ai_server_memory WHERE guild_id = ? AND memory_key = ?');
  const listMemory = db.prepare('SELECT memory_key, content, updated_at FROM ai_server_memory WHERE guild_id = ? ORDER BY updated_at DESC LIMIT 100');
  const countMemory = db.prepare('SELECT COUNT(*) AS count FROM ai_server_memory WHERE guild_id = ?');
  const upsertMemory = db.prepare('INSERT INTO ai_server_memory(guild_id, memory_key, content, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(guild_id, memory_key) DO UPDATE SET content = excluded.content, updated_at = excluded.updated_at');
  const deleteMemory = db.prepare('DELETE FROM ai_server_memory WHERE guild_id = ? AND memory_key = ?');
  const upsertSearchDocument = db.prepare('INSERT INTO ai_search_documents(guild_id, source_type, source_key, title, content, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(guild_id, source_type, source_key) DO UPDATE SET title = excluded.title, content = excluded.content, updated_at = excluded.updated_at');
  const deleteSearchDocumentsBySource = db.prepare('DELETE FROM ai_search_documents WHERE guild_id = ? AND source_type = ?');
  const getAccessSettings = db.prepare('SELECT enabled FROM ai_access_settings WHERE guild_id = ?');
  const setAccessSettings = db.prepare('INSERT INTO ai_access_settings(guild_id, enabled, updated_by, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(guild_id) DO UPDATE SET enabled = excluded.enabled, updated_by = excluded.updated_by, updated_at = excluded.updated_at');
  const getConfirmationSettings = db.prepare('SELECT owner_auto_confirm FROM ai_confirmation_settings WHERE guild_id = ?');
  const setConfirmationSettings = db.prepare('INSERT INTO ai_confirmation_settings(guild_id, owner_auto_confirm, updated_by, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(guild_id) DO UPDATE SET owner_auto_confirm = excluded.owner_auto_confirm, updated_by = excluded.updated_by, updated_at = excluded.updated_at');
  const getChannelAccessSettings = db.prepare('SELECT enabled FROM ai_channel_access_settings WHERE guild_id = ? AND channel_id = ?');
  const setChannelAccessSettings = db.prepare('INSERT INTO ai_channel_access_settings(guild_id, channel_id, enabled, updated_by, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(guild_id, channel_id) DO UPDATE SET enabled = excluded.enabled, updated_by = excluded.updated_by, updated_at = excluded.updated_at');
  const listAllowedSenders = db.prepare('SELECT user_id, added_by, created_at FROM ai_allowed_senders WHERE guild_id = ? ORDER BY created_at ASC');
  const addAllowedSender = db.prepare('INSERT INTO ai_allowed_senders(guild_id, user_id, added_by, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(guild_id, user_id) DO NOTHING');
  const removeAllowedSender = db.prepare('DELETE FROM ai_allowed_senders WHERE guild_id = ? AND user_id = ?');
  const getConversation = db.prepare('SELECT messages_json, updated_at FROM ai_conversations WHERE guild_id = ? AND channel_id = ? AND user_id = ?');
  const setConversation = db.prepare('INSERT INTO ai_conversations(guild_id, channel_id, user_id, messages_json, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(guild_id, channel_id, user_id) DO UPDATE SET messages_json = excluded.messages_json, updated_at = excluded.updated_at');
  const deleteConversation = db.prepare('DELETE FROM ai_conversations WHERE guild_id = ? AND channel_id = ? AND user_id = ?');
  const insertActionRun = db.prepare("INSERT OR IGNORE INTO ai_action_runs(id,guild_id,requester_id,plan_json,plan_hash,status,boot_id,expires_at_ms,created_at,updated_at) VALUES (?,?,?,?,?,'prepared',?,?,?,?)");
  const getActionRunStatement = db.prepare('SELECT * FROM ai_action_runs WHERE id = ?');
  const getActionStepsStatement = db.prepare('SELECT * FROM ai_action_steps WHERE run_id = ? ORDER BY step_index ASC');
  const insertActionStep = db.prepare("INSERT OR IGNORE INTO ai_action_steps(id,run_id,step_index,idempotency_key,action,args_json,status,created_at,updated_at) VALUES (?,?,?,?,?,?,'prepared',?,?)");
  const getActionStepStatement = db.prepare('SELECT * FROM ai_action_steps WHERE run_id = ? AND step_index = ?');
  const updateActionStepStatement = db.prepare('UPDATE ai_action_steps SET status = ?, result_json = ?, error_code = ?, updated_at = ? WHERE run_id = ? AND step_index = ?');
  const updateActionRunStatement = db.prepare('UPDATE ai_action_runs SET status = ?, error_code = ?, updated_at = ? WHERE id = ?');
  const insertMemoryConflict = db.prepare("INSERT INTO ai_server_memory_conflicts(guild_id,memory_key,existing_content,proposed_content,status,created_at,updated_by) SELECT ?,?,?,?,'open',?,? WHERE NOT EXISTS (SELECT 1 FROM ai_server_memory_conflicts WHERE guild_id = ? AND memory_key = ? AND proposed_content = ? AND status = 'open')");
  const listMemoryConflicts = db.prepare('SELECT id,memory_key AS key,existing_content AS existingContent,proposed_content AS proposedContent,status,created_at AS createdAt,updated_by AS updatedBy FROM ai_server_memory_conflicts WHERE guild_id = ? AND status = ? ORDER BY created_at DESC LIMIT ?');
  const getDMCampaign = db.prepare('SELECT campaign_key, scope_key, status, sent_count, skipped_count, failed_count, created_at FROM ai_dm_campaigns WHERE campaign_key = ?');
  const getRecentDMCampaign = db.prepare('SELECT campaign_key, status, sent_count, skipped_count, failed_count, created_at FROM ai_dm_campaigns WHERE guild_id = ? AND scope_key = ? AND created_at >= ? ORDER BY created_at DESC LIMIT 1');
  const insertDMCampaign = db.prepare('INSERT INTO ai_dm_campaigns(campaign_key, scope_key, guild_id, actor_id, role_names_json, activity_source, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  const updateDMCampaign = db.prepare('UPDATE ai_dm_campaigns SET status = ?, sent_count = ?, skipped_count = ?, failed_count = ?, completed_at = ? WHERE campaign_key = ? AND status = \'in_progress\'');

  function saveSearchDocument(guildId, sourceType, sourceKey, title, content, updatedAt = new Date().toISOString()) {
    const normalizedGuildId = String(guildId || '').trim();
    const normalizedType = String(sourceType || '').trim();
    const normalizedKey = String(sourceKey || '').trim();
    const normalizedTitle = [...String(title || '')].filter(character => { const code = character.charCodeAt(0); return code >= 32 || character === '\t'; }).join('').trim().slice(0, 180);
    const normalizedContent = String(content || '').split(String.fromCharCode(0)).join('').trim().slice(0, 5000);
    if (!normalizedGuildId || !normalizedType || !normalizedKey || !normalizedTitle || !normalizedContent) return false;
    upsertSearchDocument.run(normalizedGuildId, normalizedType, normalizedKey.slice(0, 128), normalizedTitle, normalizedContent, String(updatedAt || new Date().toISOString()));
    return true;
  }

  function searchGuildKnowledge(guildId, query, { sourceTypes = ['memory'], visibleChannelIds = [], limit = 8 } = {}) {
    const allowedTypes = new Set(['memory', 'rules', 'fleet', 'channel']);
    const types = [...new Set((Array.isArray(sourceTypes) ? sourceTypes : []).map(String).filter(type => allowedTypes.has(type)))];
    let visibleIds = [...new Set((Array.isArray(visibleChannelIds) ? visibleChannelIds : []).map(String).filter(id => id.length >= 17 && id.length <= 22 && [...id].every(character => character >= '0' && character <= '9')))].slice(0, 500);
    if (!types.includes('channel')) visibleIds = [];
    if (!visibleIds.length) {
      const channelIndex = types.indexOf('channel');
      if (channelIndex >= 0) types.splice(channelIndex, 1);
    }
    const terms = String(query || '').normalize('NFKC').split(/\s+/u).map(term => term.replaceAll('"', '').replaceAll("'", '').trim()).filter(term => term.length >= 2 && term.length <= 80);
    const uniqueTerms = [...new Set(terms)].slice(0, 12);
    if (!types.length || !uniqueTerms.length) return [];
    const ftsQuery = uniqueTerms.map(term => '"' + term.replace(/"/gu, '""') + '"').join(' OR ');
    const typePlaceholders = types.map(() => '?').join(', ');
    const channelFilter = visibleIds.length
      ? " AND (documents.source_type <> 'channel' OR documents.source_key IN (" + visibleIds.map(() => '?').join(', ') + '))'
      : '';
    const sql = "SELECT documents.source_type AS sourceType, documents.title, documents.content, documents.updated_at AS updatedAt, bm25(ai_search_documents_fts) AS relevance " +
      "FROM ai_search_documents_fts JOIN ai_search_documents AS documents ON documents.id = ai_search_documents_fts.rowid " +
      "WHERE ai_search_documents_fts MATCH ? AND documents.guild_id = ? AND documents.source_type IN (" + typePlaceholders + ')' +
      channelFilter + ' ORDER BY bm25(ai_search_documents_fts) LIMIT ?';
    const now = Date.now();
    const sourceWeights = { rules: 1.25, memory: 1.15, fleet: 1, channel: 0.85 };
    return db.prepare(sql).all(ftsQuery, String(guildId), ...types, ...visibleIds, Math.min(40, Math.max(1, Number(limit) || 8)))
      .map(row => {
        const timestamp = Date.parse(row.updatedAt);
        const ageDays = Number.isFinite(timestamp) ? Math.max(0, (now - timestamp) / 86_400_000) : 365;
        const freshness = Math.pow(0.5, ageDays / 45);
        const relevance = Number(row.relevance) || 0;
        return { sourceType: row.sourceType, title: row.title, content: row.content, updatedAt: row.updatedAt, relevance, freshness, rankingScore: (-relevance) * (sourceWeights[row.sourceType] || 0.75) * freshness };
      }).sort((a,b) => b.rankingScore - a.rankingScore).slice(0, Math.min(20, Math.max(1, Number(limit) || 8)));
  }

  function upsertSearchDocuments({ guildId, sourceType, documents, replace = false } = {}) {
    const type = String(sourceType || '');
    if (!['channel', 'fleet'].includes(type)) throw new Error('Only channel and Fleet snapshots may be indexed through this method.');
    if (!Array.isArray(documents)) throw new Error('Search documents must be an array.');
    db.exec('BEGIN IMMEDIATE');
    try {
      if (replace) deleteSearchDocumentsBySource.run(String(guildId), type);
      let saved = 0;
      for (const item of documents.slice(0, 500)) {
        if (saveSearchDocument(guildId, type, item?.key, item?.title, item?.content, item?.updatedAt)) saved += 1;
      }
      db.exec('COMMIT');
      return saved;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  // Rebuild the derived FTS index from the compatibility tables on every open.
  for (const row of db.prepare('SELECT guild_id, memory_key, content, updated_at FROM ai_server_memory').all()) {
    saveSearchDocument(row.guild_id, 'memory', row.memory_key, row.memory_key, row.content, row.updated_at);
  }
  for (const row of db.prepare('SELECT guild_id, instructions, updated_at FROM ai_guild_settings').all()) {
    saveSearchDocument(row.guild_id, 'rules', 'guild-rules', 'Server rules and AI instructions', row.instructions, row.updated_at);
  }

  function beginDMCampaignTransaction(input) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const existing = getDMCampaign.get(input.campaignKey);
      if (existing) {
        db.exec('COMMIT');
        return {
          status: 'duplicate', sentCount: Number(existing.sent_count),
          skippedCount: Number(existing.skipped_count), failedCount: Number(existing.failed_count)
        };
      }
      const cutoff = new Date(Date.now() - Math.max(0, Number(input.cooldownMs) || 0)).toISOString();
      const recent = getRecentDMCampaign.get(input.guildId, input.scopeKey, cutoff);
      if (recent) {
        db.exec('COMMIT');
        return {
          status: 'cooldown', sentCount: Number(recent.sent_count),
          skippedCount: Number(recent.skipped_count), failedCount: Number(recent.failed_count)
        };
      }
      insertDMCampaign.run(
        input.campaignKey, input.scopeKey, input.guildId, input.actorId,
        JSON.stringify(input.roleNames).slice(0, 1000), input.activitySource, 'in_progress', new Date().toISOString()
      );
      db.exec('COMMIT');
      return { status: 'created', sentCount: 0, skippedCount: 0, failedCount: 0 };
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  return {
    path: dbPath,
    createActionRun({ id = randomUUID(), guildId, requesterId, steps, ttlMs = 120_000, now = Date.now() } = {}) {
      if (!guildId || !requesterId || !Array.isArray(steps) || !steps.length || steps.length > 3) throw new Error('An action run requires a guild, requester, and 1–3 steps.');
      const runId = String(id);
      const normalized = steps.map((step,index) => {
        if (!step?.action || !step.args || typeof step.args !== 'object' || Array.isArray(step.args)) throw new Error('Invalid action-run step.');
        return { index, action: String(step.action), args: step.args };
      });
      const planJson = JSON.stringify(normalized.map(({action,args})=>({action,args}))), planHash = createHash('sha256').update(planJson).digest('hex');
      const stamp = new Date(now).toISOString();
      db.exec('BEGIN IMMEDIATE');
      try {
        insertActionRun.run(runId, String(guildId), String(requesterId), planJson, planHash, String(bootId), Number(now) + Math.max(1_000, Number(ttlMs) || 120_000), stamp, stamp);
        const prior = getActionRunStatement.get(runId);
        if (!prior || prior.plan_hash !== planHash || prior.guild_id !== String(guildId) || prior.requester_id !== String(requesterId)) throw new Error('Action-run idempotency key was already used for a different request.');
        for (const step of normalized) {
          const key = createHash('sha256').update(`${runId}:${step.index}:${step.action}:${JSON.stringify(step.args)}`).digest('hex');
          insertActionStep.run(randomUUID(), runId, step.index, key, step.action, JSON.stringify(step.args), stamp, stamp);
        }
        db.exec('COMMIT');
        return this.getActionRun(runId);
      } catch (error) { try { db.exec('ROLLBACK'); } catch {} throw error; }
    },
    getActionRun(id) {
      const row = getActionRunStatement.get(String(id || ''));
      if (!row) return null;
      return { id: row.id, guildId: row.guild_id, requesterId: row.requester_id, planHash: row.plan_hash, status: row.status, expiresAt: Number(row.expires_at_ms), errorCode: row.error_code, createdAt: row.created_at, updatedAt: row.updated_at, steps: getActionStepsStatement.all(row.id).map(step=>({ id: step.id, index: Number(step.step_index), idempotencyKey: step.idempotency_key, action: step.action, args: JSON.parse(step.args_json), status: step.status, result: step.result_json ? JSON.parse(step.result_json) : null, errorCode: step.error_code, updatedAt: step.updated_at })) };
    },
    updateActionStep(runId, stepIndex, status, { result = null, errorCode = null, reconcile = false } = {}) {
      const allowed = new Set(['prepared','executing','succeeded','failed','outcome_unknown']);
      if (!allowed.has(String(status))) throw new Error('Invalid action-run status.');
      db.exec('BEGIN IMMEDIATE');
      try {
        const current = getActionStepStatement.get(String(runId), Number(stepIndex));
        if (!current) throw new Error('Action-run step not found.');
        const transitions = { prepared: ['executing','failed'], executing: ['succeeded','failed','outcome_unknown'], outcome_unknown: reconcile ? ['succeeded','failed'] : [], succeeded: [], failed: [] };
        if (!(transitions[current.status] || []).includes(String(status)) && current.status !== String(status)) throw new Error(`Invalid action-run transition ${current.status} -> ${status}.`);
        const resultJson = result === null ? current.result_json : JSON.stringify(result).slice(0, 12_000);
        updateActionStepStatement.run(String(status), resultJson, errorCode === null ? current.error_code : String(errorCode).slice(0,100), new Date().toISOString(), String(runId), Number(stepIndex));
        const stepsNow = getActionStepsStatement.all(String(runId));
        const overall = stepsNow.some(x=>x.status==='outcome_unknown') ? 'outcome_unknown' : stepsNow.some(x=>x.status==='failed') ? 'failed' : stepsNow.every(x=>x.status==='succeeded') ? 'succeeded' : stepsNow.some(x=>x.status==='executing') ? 'executing' : 'prepared';
        updateActionRunStatement.run(overall, errorCode ? String(errorCode).slice(0,100) : null, new Date().toISOString(), String(runId));
        db.exec('COMMIT');
        return this.getActionRun(runId);
      } catch(error) { try { db.exec('ROLLBACK'); } catch {} throw error; }
    },
    listActionRuns({ guildId, status = null, limit = 20 } = {}) {
      const maximum = Math.min(100, Math.max(1, Number(limit) || 20));
      const rows = status
        ? db.prepare('SELECT id FROM ai_action_runs WHERE guild_id = ? AND status = ? ORDER BY updated_at DESC LIMIT ?').all(String(guildId), String(status), maximum)
        : db.prepare('SELECT id FROM ai_action_runs WHERE guild_id = ? ORDER BY updated_at DESC LIMIT ?').all(String(guildId), maximum);
      return rows.map(row=>this.getActionRun(row.id));
    },
    getGuildSettings(guildId) {
      return getSettings.get(String(guildId)) || null;
    },
    setGuildInstructions(guildId, instructions, actorId) {
      const updatedAt = new Date().toISOString();
      setSettings.run(String(guildId), String(instructions), String(actorId), updatedAt);
      saveSearchDocument(guildId, 'rules', 'guild-rules', 'Server rules and AI instructions', instructions, updatedAt);
    },
    searchGuildKnowledge,
    upsertSearchDocuments,
    getUsage(provider, metric, period) {
      return Number(getUsage.get(String(provider), String(metric), String(period))?.value || 0);
    },
    incrementUsage(provider, metric, period, amount = 1) {
      incrementUsage.run(String(provider), String(metric), String(period), Number(amount), new Date().toISOString());
      return this.getUsage(provider, metric, period);
    },
    setUsage(provider, metric, period, value) {
      setUsage.run(String(provider), String(metric), String(period), Number(value), new Date().toISOString());
    },
    hasGuildMemory(guildId, key) {
      return Boolean(getMemory.get(String(guildId), String(key).trim().toLowerCase()));
    },
    listGuildMemory(guildId, query = '', limit = 100) {
      const rows = listMemory.all(String(guildId));
      const needle = String(query || '').trim().toLowerCase();
      const boundedLimit = Math.min(100, Math.max(1, Number(limit) || 100));
      return (needle ? rows.filter(row => (row.memory_key + ' ' + row.content).toLowerCase().includes(needle)) : rows).slice(0, boundedLimit).map(row => ({ key: row.memory_key, content: row.content, updatedAt: row.updated_at }));
    },
    saveGuildMemory(guildId, key, content, actorId = 'unknown') {
      const normalizedKey = String(key).trim().toLowerCase();
      const value = String(content).trim();
      if (!/^[a-z0-9][a-z0-9_-]{1,63}$/u.test(normalizedKey)) throw new Error('Memory key must be 2–64 lowercase letters, numbers, underscores, or hyphens.');
      if (value.length < 5 || value.length > 1000) throw new Error('Server memory content must contain 5–1000 characters.');
      const existing = getMemory.get(String(guildId), normalizedKey);
      if (!existing && Number(countMemory.get(String(guildId))?.count || 0) >= 100) throw new Error('This server has reached its 100-item memory limit.');
      if (existing && existing.content !== value) {
        const stamp = new Date().toISOString();
        insertMemoryConflict.run(String(guildId), normalizedKey, existing.content, value, stamp, String(actorId), String(guildId), normalizedKey, value);
        throw Object.assign(new Error('A different value already exists for this memory key. A conflict was recorded; the current value was not overwritten.'), { code: 'ERR_AI_MEMORY_CONFLICT' });
      }
      if (existing) return { key: normalizedKey, content: existing.content, unchanged: true };
      const updatedAt = new Date().toISOString();
      upsertMemory.run(String(guildId), normalizedKey, value, updatedAt);
      saveSearchDocument(guildId, 'memory', normalizedKey, normalizedKey, value, updatedAt);
      return { key: normalizedKey, content: value };
    },
    updateGuildMemory(guildId, key, content, actorId = 'unknown') {
      const normalizedKey = String(key).trim().toLowerCase();
      const value = String(content).trim();
      if (!/^[a-z0-9][a-z0-9_-]{1,63}$/u.test(normalizedKey)) throw new Error('Memory key must be 2–64 lowercase letters, numbers, underscores, or hyphens.');
      if (value.length < 5 || value.length > 1000) throw new Error('Server memory content must contain 5–1000 characters.');
      if (!getMemory.get(String(guildId), normalizedKey)) throw new Error('No server memory item exists with that key; use memory add to create it.');
      const updatedAt = new Date().toISOString();
      upsertMemory.run(String(guildId), normalizedKey, value, updatedAt);
      saveSearchDocument(guildId, 'memory', normalizedKey, normalizedKey, value, updatedAt);
      return { key: normalizedKey, content: value, updatedBy: String(actorId), updatedAt };
    },
    listGuildMemoryConflicts(guildId, status = 'open', limit = 20) {
      return listMemoryConflicts.all(String(guildId), String(status), Math.min(100, Math.max(1, Number(limit) || 20)));
    },
    resolveGuildMemoryConflict(guildId, key, selectedContent, actorId) {
      const normalizedKey = String(key).trim().toLowerCase(), value = String(selectedContent || '').trim();
      if (value.length < 5 || value.length > 1000) throw new Error('Resolved memory content must contain 5–1000 characters.');
      db.exec('BEGIN IMMEDIATE');
      try {
        const conflict = db.prepare("SELECT id FROM ai_server_memory_conflicts WHERE guild_id = ? AND memory_key = ? AND status = 'open' ORDER BY created_at DESC LIMIT 1").get(String(guildId), normalizedKey);
        if (!conflict) throw new Error('No open conflict exists for this server memory key.');
        const updatedAt = new Date().toISOString();
        upsertMemory.run(String(guildId), normalizedKey, value, updatedAt);
        saveSearchDocument(guildId, 'memory', normalizedKey, normalizedKey, value, updatedAt);
        db.prepare("UPDATE ai_server_memory_conflicts SET status='resolved', resolved_at=?, resolved_by=? WHERE guild_id=? AND memory_key=? AND status='open'").run(updatedAt, String(actorId), String(guildId), normalizedKey);
        db.exec('COMMIT');
        return { key: normalizedKey, content: value, resolved: true };
      } catch (error) { try { db.exec('ROLLBACK'); } catch {} throw error; }
    },
    deleteGuildMemory(guildId, key) {
      const normalizedKey = String(key).trim().toLowerCase();
      const deleted = Number(deleteMemory.run(String(guildId), normalizedKey).changes || 0) > 0;
      db.prepare('DELETE FROM ai_search_documents WHERE guild_id = ? AND source_type = ? AND source_key = ?').run(String(guildId), 'memory', normalizedKey);
      return deleted;
    },
    audit({ guildId, actorId, action, status, details = {} }) {
      addAudit.run(String(guildId), String(actorId), String(action).slice(0, 80), String(status).slice(0, 40), JSON.stringify(details).slice(0, 4000), new Date().toISOString());
    },
    beginDMCampaign(input) {
      return beginDMCampaignTransaction({
        campaignKey: String(input.campaignKey), scopeKey: String(input.scopeKey),
        guildId: String(input.guildId), actorId: String(input.actorId),
        roleNames: Array.isArray(input.roleNames) ? input.roleNames : [],
        activitySource: String(input.activitySource || 'unknown'), cooldownMs: Number(input.cooldownMs) || 0
      });
    },
    completeDMCampaign(input) {
      const result = updateDMCampaign.run(
        String(input.status), Number(input.sent) || 0, Number(input.skipped) || 0,
        Number(input.failed) || 0, new Date().toISOString(), String(input.campaignKey)
      );
      if (!Number(result.changes || 0)) throw new Error('The campaign reservation is missing or was already finalized.');
      return true;
    },
    getDMCampaign(campaignKey) {
      const row = getDMCampaign.get(String(campaignKey));
      if (!row) return null;
      return {
        campaignKey: String(row.campaign_key),
        status: String(row.status),
        sent_count: Number(row.sent_count),
        skipped_count: Number(row.skipped_count),
        failed_count: Number(row.failed_count),
        created_at: String(row.created_at)
      };
    },
    getAIChannelAccess(guildId, channelId, defaultEnabled = false) {
      const row = getChannelAccessSettings.get(String(guildId), String(channelId));
      return row ? Number(row.enabled) === 1 : defaultEnabled === true;
    },
    setAIChannelEnabled(guildId, channelId, enabled, actorId) {
      const id = String(channelId || '').trim();
      if (!/^\d{17,22}$/u.test(id)) throw new Error('A valid Discord channel ID is required.');
      setChannelAccessSettings.run(String(guildId), id, enabled === true ? 1 : 0, String(actorId), new Date().toISOString());
      return enabled === true;
    },
    getGuildAIAccess(guildId) {
      const id = String(guildId);
      return {
        enabled: getAccessSettings.get(id)?.enabled !== 0,
        allowedUserIds: listAllowedSenders.all(id).map(row => String(row.user_id))
      };
    },
    isAISenderAllowed(guildId, userId) {
      return listAllowedSenders.all(String(guildId)).some(row => String(row.user_id) === String(userId));
    },
    setGuildAIEnabled(guildId, enabled, actorId) {
      setAccessSettings.run(String(guildId), enabled ? 1 : 0, String(actorId), new Date().toISOString());
      return enabled === true;
    },
    getOwnerAutoConfirm(guildId) {
      return Number(getConfirmationSettings.get(String(guildId))?.owner_auto_confirm || 0) === 1;
    },
    setOwnerAutoConfirm(guildId, enabled, actorId) {
      const value = enabled === true;
      setConfirmationSettings.run(String(guildId), value ? 1 : 0, String(actorId), new Date().toISOString());
      return value;
    },
    addAISender(guildId, userId, actorId) {
      const id = String(userId);
      if (!/^\d{17,22}$/u.test(id)) throw new Error('Select a valid Discord user.');
      const result = addAllowedSender.run(String(guildId), id, String(actorId), new Date().toISOString());
      return Number(result.changes || 0) > 0;
    },
    removeAISender(guildId, userId) {
      const id = String(userId);
      if (!/^\d{17,22}$/u.test(id)) throw new Error('Select a valid Discord user.');
      return Number(removeAllowedSender.run(String(guildId), id).changes || 0) > 0;
    },
    loadConversation({ guildId, channelId, userId, now = Date.now(), ttlMs = 30 * 60_000 } = {}) {
      const key = [guildId, channelId, userId].map(value => String(value || '').trim());
      if (key.some(value => !value || value.length > 128)) throw new Error('Invalid AI conversation scope.');
      const row = getConversation.get(...key);
      if (!row) return [];
      const updatedAt = Date.parse(row.updated_at);
      if (!Number.isFinite(updatedAt) || now - updatedAt > ttlMs || updatedAt > now + 60_000) {
        deleteConversation.run(...key);
        return [];
      }
      try {
        const messages = JSON.parse(row.messages_json);
        if (!Array.isArray(messages)) throw new Error('Invalid conversation data.');
        return messages.filter(message => message && ['user', 'assistant'].includes(message.role) && typeof message.content === 'string')
          .map(message => ({ role: message.role, content: redactConversationContent(message.content.slice(0, 2500)) })).slice(-8);
      } catch {
        deleteConversation.run(...key);
        return [];
      }
    },
    saveConversation({ guildId, channelId, userId, messages, now = Date.now() } = {}) {
      const key = [guildId, channelId, userId].map(value => String(value || '').trim());
      if (key.some(value => !value || value.length > 128)) throw new Error('Invalid AI conversation scope.');
      if (!Array.isArray(messages)) throw new Error('Conversation messages must be an array.');
      const safeMessages = messages.filter(message => message && ['user', 'assistant'].includes(message.role) && typeof message.content === 'string')
        .slice(-8).map(message => ({ role: message.role, content: redactConversationContent(message.content.slice(0, 2500)) }));
      const serialized = JSON.stringify(safeMessages);
      if (serialized.length > 40_000) throw new Error('Conversation context exceeds the storage limit.');
      setConversation.run(...key, serialized, new Date(now).toISOString());
      return safeMessages.length;
    },
    clearConversation({ guildId, channelId, userId } = {}) {
      const key = [guildId, channelId, userId].map(value => String(value || '').trim());
      if (key.some(value => !value || value.length > 128)) throw new Error('Invalid AI conversation scope.');
      return Number(deleteConversation.run(...key).changes || 0) > 0;
    },
    reserveUsageLimit(provider, metric, period, amount, limit, now = Date.now()) {
      const key = [String(provider), String(metric), String(period)];
      const increment = Math.max(0, Number(amount) || 0);
      const maximum = Math.max(0, Number(limit) || 0);
      if (!increment || !maximum) return { allowed: false, used: this.getUsage(...key), limit: maximum };
      db.exec('BEGIN IMMEDIATE');
      try {
        const used = this.getUsage(...key);
        if (used + increment > maximum) {
          db.exec('ROLLBACK');
          return { allowed: false, used, limit: maximum };
        }
        this.setUsage(...key, used + increment);
        db.exec('COMMIT');
        return { allowed: true, used: used + increment, limit: maximum };
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch {}
        throw error;
      }
    },
    reconcileUsageReservation(provider, metric, period, reservedAmount, actualAmount) {
      const reserved = Math.max(0, Number(reservedAmount) || 0);
      const actual = Math.max(0, Number(actualAmount) || 0);
      const key = [String(provider), String(metric), String(period)];
      db.exec('BEGIN IMMEDIATE');
      try {
        const current = this.getUsage(...key);
        const next = Math.max(0, current - reserved + actual);
        this.setUsage(...key, next);
        db.exec('COMMIT');
        return next;
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch {}
        throw error;
      }
    },
    reserveQuotaWindow({ provider, metric, amount, limit, windowMs, now = Date.now() } = {}) {
      const id = randomUUID();
      const key = [String(provider), String(metric)];
      const increment = Math.max(0, Number(amount) || 0);
      const maximum = Math.max(0, Number(limit) || 0);
      const duration = Math.max(1, Math.trunc(Number(windowMs) || 1));
      if (!increment || !maximum) return { allowed: false, used: 0, limit: maximum, retryAt: now + duration };
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare('DELETE FROM ai_quota_reservations WHERE provider = ? AND metric = ? AND expires_at_ms <= ?').run(...key, now);
        const row = db.prepare('SELECT COALESCE(SUM(amount), 0) AS used, MIN(expires_at_ms) AS earliest_expiry FROM ai_quota_reservations WHERE provider = ? AND metric = ? AND expires_at_ms > ?').get(...key, now);
        const used = Number(row?.used || 0);
        if (used + increment > maximum) {
          db.exec('ROLLBACK');
          return { allowed: false, used, limit: maximum, retryAt: Number(row?.earliest_expiry || now + duration) };
        }
        db.prepare('INSERT INTO ai_quota_reservations(id, provider, metric, amount, created_at_ms, expires_at_ms) VALUES (?, ?, ?, ?, ?, ?)')
          .run(id, key[0], key[1], increment, now, now + duration);
        db.exec('COMMIT');
        return { allowed: true, id, amount: increment, used: used + increment, limit: maximum, expiresAt: now + duration };
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch {}
        throw error;
      }
    },
    reconcileQuotaWindow(reservationId, actualAmount) {
      const amount = Number(actualAmount);
      if (!reservationId || !Number.isFinite(amount) || amount <= 0) return false;
      return Number(db.prepare('UPDATE ai_quota_reservations SET amount = ? WHERE id = ?').run(amount, String(reservationId)).changes || 0) > 0;
    },
    releaseQuotaWindow(reservationId) {
      if (!reservationId) return false;
      return Number(db.prepare('DELETE FROM ai_quota_reservations WHERE id = ?').run(String(reservationId)).changes || 0) > 0;
    },
    getProviderHealthSnapshot() {
      const row = db.prepare("SELECT snapshot_json FROM ai_provider_health WHERE provider = '__snapshot__'").get();
      if (!row) return null;
      try { return JSON.parse(row.snapshot_json); } catch { return null; }
    },
    setProviderHealthSnapshot(snapshot) {
      const serialized = JSON.stringify(snapshot);
      if (serialized.length > 250_000) throw new Error('Provider health snapshot exceeded its storage bound.');
      db.prepare("INSERT INTO ai_provider_health(provider, snapshot_json, updated_at) VALUES ('__snapshot__', ?, ?) ON CONFLICT(provider) DO UPDATE SET snapshot_json = excluded.snapshot_json, updated_at = excluded.updated_at")
        .run(serialized, new Date().toISOString());
      return true;
    },
    enqueueJob({ type, idempotencyKey, payload = {}, availableAt = Date.now(), maxAttempts = 8 } = {}) {
      const jobType = String(type || '').trim();
      const key = String(idempotencyKey || '').trim();
      if (!/^[a-z][a-z0-9_.-]{1,63}$/iu.test(jobType) || !key || key.length > 180) throw new Error('A valid job type and idempotency key are required.');
      const serialized = JSON.stringify(payload);
      if (serialized.length > 20_000) throw new Error('Durable job payload exceeds 20 KB.');
      const attemptsLimit = Math.min(20, Math.max(1, Math.trunc(Number(maxAttempts) || 8)));
      const id = randomUUID();
      const now = Date.now();
      db.prepare("INSERT OR IGNORE INTO ai_jobs(id, job_type, idempotency_key, payload_json, state, available_at_ms, attempts, max_attempts, created_at, updated_at) VALUES (?, ?, ?, ?, 'queued', ?, 0, ?, ?, ?)")
        .run(id, jobType, key, serialized, Math.max(now, Number(availableAt) || now), attemptsLimit, new Date(now).toISOString(), new Date(now).toISOString());
      const row = db.prepare('SELECT * FROM ai_jobs WHERE idempotency_key = ?').get(key);
      return { id: row.id, type: row.job_type, state: row.state, attempts: Number(row.attempts), createdAt: row.created_at, deduplicated: row.id !== id };
    },
    claimJob({ workerId, leaseMs = 30_000, now = Date.now() } = {}) {
      const worker = String(workerId || '').trim();
      if (!worker || worker.length > 100) throw new Error('A bounded job worker identifier is required.');
      const lease = Math.min(300_000, Math.max(1_000, Math.trunc(Number(leaseMs) || 30_000)));
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare("UPDATE ai_jobs SET state = CASE WHEN attempts >= max_attempts THEN 'dead' ELSE 'retry_wait' END, lease_owner = NULL, lease_expires_at_ms = NULL, available_at_ms = ?, updated_at = ? WHERE state = 'running' AND lease_expires_at_ms <= ?")
          .run(now, new Date(now).toISOString(), now);
        const row = db.prepare("SELECT * FROM ai_jobs WHERE state IN ('queued', 'retry_wait') AND available_at_ms <= ? ORDER BY available_at_ms ASC, created_at ASC LIMIT 1").get(now);
        if (!row) {
          db.exec('COMMIT');
          return null;
        }
        const updated = db.prepare("UPDATE ai_jobs SET state = 'running', attempts = attempts + 1, lease_owner = ?, lease_expires_at_ms = ?, updated_at = ? WHERE id = ? AND state IN ('queued', 'retry_wait')")
          .run(worker, now + lease, new Date(now).toISOString(), row.id);
        if (!Number(updated.changes || 0)) throw new Error('The durable job lease was concurrently claimed.');
        db.exec('COMMIT');
        let payload = {};
        try { payload = JSON.parse(row.payload_json); } catch {}
        return { id: row.id, type: row.job_type, idempotencyKey: row.idempotency_key, payload, attempts: Number(row.attempts) + 1, maxAttempts: Number(row.max_attempts), leaseOwner: worker, leaseExpiresAt: now + lease };
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch {}
        throw error;
      }
    },
    heartbeatJob(id, workerId, leaseMs = 30_000, now = Date.now()) {
      const lease = Math.min(300_000, Math.max(1_000, Math.trunc(Number(leaseMs) || 30_000)));
      return Number(db.prepare("UPDATE ai_jobs SET lease_expires_at_ms = ?, updated_at = ? WHERE id = ? AND state = 'running' AND lease_owner = ? AND lease_expires_at_ms > ?")
        .run(now + lease, new Date(now).toISOString(), String(id), String(workerId), now).changes || 0) > 0;
    },
    completeJob(id, workerId, now = Date.now()) {
      const result = db.prepare("UPDATE ai_jobs SET state = 'completed', lease_owner = NULL, lease_expires_at_ms = NULL, completed_at = ?, updated_at = ? WHERE id = ? AND state = 'running' AND lease_owner = ? AND lease_expires_at_ms > ?")
        .run(new Date(now).toISOString(), new Date(now).toISOString(), String(id), String(workerId), now);
      return Number(result.changes || 0) > 0;
    },
    failJob(id, workerId, error, { now = Date.now(), baseDelayMs = 5_000, maxDelayMs = 15 * 60_000, delayMs = null, permanent = false } = {}) {
      const row = db.prepare("SELECT attempts, max_attempts FROM ai_jobs WHERE id = ? AND state = 'running' AND lease_owner = ? AND lease_expires_at_ms > ?").get(String(id), String(workerId), now);
      if (!row) return false;
      const attempts = Number(row.attempts);
      const dead = permanent === true || attempts >= Number(row.max_attempts);
      const requestedDelay = Number(delayMs);
      const delay = Number.isFinite(requestedDelay)
        ? Math.min(maxDelayMs, Math.max(1_000, requestedDelay))
        : Math.min(maxDelayMs, Math.max(1_000, baseDelayMs * (2 ** Math.max(0, attempts - 1))));
      db.prepare('UPDATE ai_jobs SET state = ?, available_at_ms = ?, lease_owner = NULL, lease_expires_at_ms = NULL, last_error = ?, updated_at = ? WHERE id = ?')
        .run(dead ? 'dead' : 'retry_wait', now + delay, String(error || 'job failed').slice(0, 500), new Date(now).toISOString(), String(id));
      return { state: dead ? 'dead' : 'retry_wait', attempts, retryAt: dead ? null : now + delay };
    },
    recoverExpiredJobs(now = Date.now()) {
      const result = db.prepare("UPDATE ai_jobs SET state = CASE WHEN attempts >= max_attempts THEN 'dead' ELSE 'retry_wait' END, available_at_ms = ?, lease_owner = NULL, lease_expires_at_ms = NULL, updated_at = ? WHERE state = 'running' AND lease_expires_at_ms <= ?")
        .run(now, new Date(now).toISOString(), now);
      return Number(result.changes || 0);
    },
    getJobByIdempotencyKey(key) {
      const row = db.prepare('SELECT id FROM ai_jobs WHERE idempotency_key = ?').get(String(key));
      return row ? this.getJob(row.id) : null;
    },
    getJob(id) {
      const row = db.prepare('SELECT * FROM ai_jobs WHERE id = ?').get(String(id));
      if (!row) return null;
      let payload = {};
      try { payload = JSON.parse(row.payload_json); } catch {}
      return { id: row.id, type: row.job_type, idempotencyKey: row.idempotency_key, payload, state: row.state, attempts: Number(row.attempts), maxAttempts: Number(row.max_attempts), availableAt: Number(row.available_at_ms), leaseOwner: row.lease_owner, leaseExpiresAt: row.lease_expires_at_ms, lastError: row.last_error, createdAt: row.created_at, updatedAt: row.updated_at, completedAt: row.completed_at };
    },
    healthCheck() {
      const result = db.prepare('PRAGMA quick_check').get();
      if (String(result?.quick_check || '').toLowerCase() !== 'ok') throw Object.assign(new Error('SQLite quick_check failed.'), { code: 'ERR_SQLITE_QUICK_CHECK' });
      return { ok: true, integrity: 'ok' };
    },
    close() {
      db.close();
    }
  };
}
