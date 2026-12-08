import { DatabaseSync } from 'node:sqlite';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';

function redactConversationContent(value) {
  return String(value)
    .replace(/(\b[\w-]*(?:token|secret|api[_-]?key|password|private[_-]?key)[\w-]*\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/giu, '$1[REDACTED]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/giu, 'Bearer [REDACTED]')
    .replace(/\b(?:ghp_|github_pat_|glpat-|xox[baprs]-)[A-Za-z0-9_-]{12,}/giu, '[REDACTED]');
}

export async function openAIDatabase(dataRoot) {
  await mkdir(dataRoot, { recursive: true });
  const dbPath = path.join(dataRoot, 'sk-ai.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec(
    'CREATE TABLE IF NOT EXISTS ai_guild_settings (guild_id TEXT PRIMARY KEY, instructions TEXT NOT NULL, updated_by TEXT NOT NULL, updated_at TEXT NOT NULL);' +
    'CREATE TABLE IF NOT EXISTS ai_usage (provider TEXT NOT NULL, metric TEXT NOT NULL, period TEXT NOT NULL, value REAL NOT NULL DEFAULT 0, updated_at TEXT NOT NULL, PRIMARY KEY (provider, metric, period));' +
    'CREATE TABLE IF NOT EXISTS ai_audit (id INTEGER PRIMARY KEY AUTOINCREMENT, guild_id TEXT NOT NULL, actor_id TEXT NOT NULL, action TEXT NOT NULL, status TEXT NOT NULL, details_json TEXT NOT NULL, created_at TEXT NOT NULL);' +
    'CREATE TABLE IF NOT EXISTS ai_server_memory (guild_id TEXT NOT NULL, memory_key TEXT NOT NULL, content TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (guild_id, memory_key));' +
    'CREATE TABLE IF NOT EXISTS ai_access_settings (guild_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 1, updated_by TEXT NOT NULL, updated_at TEXT NOT NULL);' +
    'CREATE TABLE IF NOT EXISTS ai_channel_access_settings (guild_id TEXT NOT NULL, channel_id TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, updated_by TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (guild_id, channel_id));' +
    'CREATE TABLE IF NOT EXISTS ai_allowed_senders (guild_id TEXT NOT NULL, user_id TEXT NOT NULL, added_by TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (guild_id, user_id));' +
    'CREATE TABLE IF NOT EXISTS ai_conversations (guild_id TEXT NOT NULL, channel_id TEXT NOT NULL, user_id TEXT NOT NULL, messages_json TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (guild_id, channel_id, user_id));' +
    'CREATE TABLE IF NOT EXISTS ai_dm_campaigns (campaign_key TEXT PRIMARY KEY, scope_key TEXT NOT NULL, guild_id TEXT NOT NULL, actor_id TEXT NOT NULL, role_names_json TEXT NOT NULL, activity_source TEXT NOT NULL, status TEXT NOT NULL, sent_count INTEGER NOT NULL DEFAULT 0, skipped_count INTEGER NOT NULL DEFAULT 0, failed_count INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, completed_at TEXT);' +
    'CREATE INDEX IF NOT EXISTS ai_dm_campaign_scope_created ON ai_dm_campaigns(guild_id, scope_key, created_at DESC);' +
    'CREATE INDEX IF NOT EXISTS ai_audit_guild_created ON ai_audit(guild_id, created_at DESC);' +
    'CREATE INDEX IF NOT EXISTS ai_conversations_updated ON ai_conversations(updated_at DESC);'
  );
  db.exec("DELETE FROM ai_audit WHERE created_at < datetime('now', '-30 days');");
  db.exec("DELETE FROM ai_conversations WHERE julianday(updated_at) < julianday('now', '-2 days');");
  db.exec("DELETE FROM ai_usage WHERE updated_at < datetime('now', '-45 days');");
  db.exec("DELETE FROM ai_dm_campaigns WHERE julianday(created_at) < julianday('now', '-30 days');");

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
  const getAccessSettings = db.prepare('SELECT enabled FROM ai_access_settings WHERE guild_id = ?');
  const setAccessSettings = db.prepare('INSERT INTO ai_access_settings(guild_id, enabled, updated_by, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(guild_id) DO UPDATE SET enabled = excluded.enabled, updated_by = excluded.updated_by, updated_at = excluded.updated_at');
  const getChannelAccessSettings = db.prepare('SELECT enabled FROM ai_channel_access_settings WHERE guild_id = ? AND channel_id = ?');
  const setChannelAccessSettings = db.prepare('INSERT INTO ai_channel_access_settings(guild_id, channel_id, enabled, updated_by, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(guild_id, channel_id) DO UPDATE SET enabled = excluded.enabled, updated_by = excluded.updated_by, updated_at = excluded.updated_at');
  const listAllowedSenders = db.prepare('SELECT user_id, added_by, created_at FROM ai_allowed_senders WHERE guild_id = ? ORDER BY created_at ASC');
  const addAllowedSender = db.prepare('INSERT INTO ai_allowed_senders(guild_id, user_id, added_by, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(guild_id, user_id) DO NOTHING');
  const removeAllowedSender = db.prepare('DELETE FROM ai_allowed_senders WHERE guild_id = ? AND user_id = ?');
  const getConversation = db.prepare('SELECT messages_json, updated_at FROM ai_conversations WHERE guild_id = ? AND channel_id = ? AND user_id = ?');
  const setConversation = db.prepare('INSERT INTO ai_conversations(guild_id, channel_id, user_id, messages_json, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(guild_id, channel_id, user_id) DO UPDATE SET messages_json = excluded.messages_json, updated_at = excluded.updated_at');
  const deleteConversation = db.prepare('DELETE FROM ai_conversations WHERE guild_id = ? AND channel_id = ? AND user_id = ?');
  const getDMCampaign = db.prepare('SELECT campaign_key, scope_key, status, sent_count, skipped_count, failed_count, created_at FROM ai_dm_campaigns WHERE campaign_key = ?');
  const getRecentDMCampaign = db.prepare('SELECT campaign_key, status, sent_count, skipped_count, failed_count, created_at FROM ai_dm_campaigns WHERE guild_id = ? AND scope_key = ? AND created_at >= ? ORDER BY created_at DESC LIMIT 1');
  const insertDMCampaign = db.prepare('INSERT INTO ai_dm_campaigns(campaign_key, scope_key, guild_id, actor_id, role_names_json, activity_source, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  const updateDMCampaign = db.prepare('UPDATE ai_dm_campaigns SET status = ?, sent_count = ?, skipped_count = ?, failed_count = ?, completed_at = ? WHERE campaign_key = ? AND status = \'in_progress\'');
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
    getGuildSettings(guildId) {
      return getSettings.get(String(guildId)) || null;
    },
    setGuildInstructions(guildId, instructions, actorId) {
      setSettings.run(String(guildId), String(instructions), String(actorId), new Date().toISOString());
    },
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
    listGuildMemory(guildId, query = '') {
      const rows = listMemory.all(String(guildId));
      const needle = String(query || '').trim().toLowerCase();
      return (needle ? rows.filter(row => (row.memory_key + ' ' + row.content).toLowerCase().includes(needle)) : rows).slice(0, 5).map(row => ({ key: row.memory_key, content: row.content, updatedAt: row.updated_at }));
    },
    saveGuildMemory(guildId, key, content) {
      const normalizedKey = String(key).trim().toLowerCase();
      const value = String(content).trim();
      if (!/^[a-z0-9][a-z0-9_-]{1,63}$/u.test(normalizedKey)) throw new Error('Memory key must be 2–64 lowercase letters, numbers, underscores, or hyphens.');
      if (value.length < 5 || value.length > 1000) throw new Error('Server memory content must contain 5–1000 characters.');
      const existing = getMemory.get(String(guildId), normalizedKey);
      if (!existing && Number(countMemory.get(String(guildId))?.count || 0) >= 100) throw new Error('This server has reached its 100-item memory limit.');
      upsertMemory.run(String(guildId), normalizedKey, value, new Date().toISOString());
      return { key: normalizedKey, content: value };
    },
    deleteGuildMemory(guildId, key) {
      return Number(deleteMemory.run(String(guildId), String(key).trim().toLowerCase()).changes || 0) > 0;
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
          .map(message => ({ role: message.role, content: redactConversationContent(message.content.slice(0, 2500)) })).slice(-16);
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
        .slice(-16).map(message => ({ role: message.role, content: redactConversationContent(message.content.slice(0, 2500)) }));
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
    close() {
      db.close();
    }
  };
}
