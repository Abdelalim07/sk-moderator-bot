import { DatabaseSync } from 'node:sqlite';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';

export async function openAIDatabase(dataRoot) {
  await mkdir(dataRoot, { recursive: true });
  const dbPath = path.join(dataRoot, 'sk-ai.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec(
    'CREATE TABLE IF NOT EXISTS ai_guild_settings (guild_id TEXT PRIMARY KEY, instructions TEXT NOT NULL, updated_by TEXT NOT NULL, updated_at TEXT NOT NULL);' +
    'CREATE TABLE IF NOT EXISTS ai_usage (provider TEXT NOT NULL, metric TEXT NOT NULL, period TEXT NOT NULL, value REAL NOT NULL DEFAULT 0, updated_at TEXT NOT NULL, PRIMARY KEY (provider, metric, period));' +
    'CREATE TABLE IF NOT EXISTS ai_audit (id INTEGER PRIMARY KEY AUTOINCREMENT, guild_id TEXT NOT NULL, actor_id TEXT NOT NULL, action TEXT NOT NULL, status TEXT NOT NULL, details_json TEXT NOT NULL, created_at TEXT NOT NULL);' +
    'CREATE INDEX IF NOT EXISTS ai_audit_guild_created ON ai_audit(guild_id, created_at DESC);'
  );
  db.exec("DELETE FROM ai_audit WHERE created_at < datetime('now', '-30 days');");
  db.exec("DELETE FROM ai_usage WHERE updated_at < datetime('now', '-45 days');");

  const getSettings = db.prepare('SELECT instructions, updated_by, updated_at FROM ai_guild_settings WHERE guild_id = ?');
  const setSettings = db.prepare('INSERT INTO ai_guild_settings(guild_id, instructions, updated_by, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(guild_id) DO UPDATE SET instructions = excluded.instructions, updated_by = excluded.updated_by, updated_at = excluded.updated_at');
  const getUsage = db.prepare('SELECT value FROM ai_usage WHERE provider = ? AND metric = ? AND period = ?');
  const incrementUsage = db.prepare('INSERT INTO ai_usage(provider, metric, period, value, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(provider, metric, period) DO UPDATE SET value = ai_usage.value + excluded.value, updated_at = excluded.updated_at');
  const setUsage = db.prepare('INSERT INTO ai_usage(provider, metric, period, value, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(provider, metric, period) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at');
  const addAudit = db.prepare('INSERT INTO ai_audit(guild_id, actor_id, action, status, details_json, created_at) VALUES (?, ?, ?, ?, ?, ?)');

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
    audit({ guildId, actorId, action, status, details = {} }) {
      addAudit.run(String(guildId), String(actorId), String(action).slice(0, 80), String(status).slice(0, 40), JSON.stringify(details).slice(0, 4000), new Date().toISOString());
    },
    close() {
      db.close();
    }
  };
}
