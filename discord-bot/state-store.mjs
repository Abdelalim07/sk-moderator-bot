import { createHash } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const STATE_SCHEMA_VERSION = 1;
const SNAPSHOT_RETENTION = 8;
const MAX_SNAPSHOT_BYTES = 10 * 1024 * 1024;

function checksum(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function isPlainState(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

export async function openStateSnapshotStore(dataRoot) {
  await mkdir(dataRoot, { recursive: true });
  const dbPath = path.join(dataRoot, 'sk-moderator.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 10000;');
  db.exec(
    'CREATE TABLE IF NOT EXISTS app_state_snapshots (' +
      'revision INTEGER PRIMARY KEY, schema_version INTEGER NOT NULL, payload_json TEXT NOT NULL, ' +
      'checksum TEXT NOT NULL, created_at TEXT NOT NULL);' +
    'CREATE INDEX IF NOT EXISTS app_state_snapshots_created ON app_state_snapshots(created_at DESC);'
  );

  const listSnapshots = db.prepare('SELECT revision, schema_version, payload_json, checksum FROM app_state_snapshots ORDER BY revision DESC LIMIT ?');
  const insertSnapshot = db.prepare(
    'INSERT INTO app_state_snapshots(revision, schema_version, payload_json, checksum, created_at) VALUES (?, ?, ?, ?, ?)'
  );

  return {
    path: dbPath,
    load() {
      const rows = listSnapshots.all(SNAPSHOT_RETENTION);
      for (let index = 0; index < rows.length; index += 1) {
        const row = rows[index];
        if (Number(row.schema_version) > STATE_SCHEMA_VERSION) {
          throw new Error('The application state database was written by a newer version; refusing a downgrade overwrite.');
        }
        if (Number(row.schema_version) !== STATE_SCHEMA_VERSION ||
            checksum(String(row.payload_json)) !== String(row.checksum)) continue;
        try {
          const state = JSON.parse(row.payload_json);
          if (!isPlainState(state)) continue;
          return {
            state,
            revision: Number(row.revision),
            recoveredFromHistory: index > 0
          };
        } catch {}
      }
      return { state: null, revision: 0, recoveredFromHistory: false, hasCorruptSnapshots: rows.length > 0 };
    },
    save(state) {
      if (!isPlainState(state)) throw new TypeError('Only a plain application state object can be persisted.');
      const payload = JSON.stringify(state);
      if (Buffer.byteLength(payload, 'utf8') > MAX_SNAPSHOT_BYTES) {
        throw new Error('Application state snapshot exceeds the 10 MiB safety limit.');
      }
      const digest = checksum(payload);
      db.exec('BEGIN IMMEDIATE');
      try {
        const revision = Number(db.prepare('SELECT COALESCE(MAX(revision), 0) AS revision FROM app_state_snapshots').get().revision) + 1;
        insertSnapshot.run(revision, STATE_SCHEMA_VERSION, payload, digest, new Date().toISOString());
        db.prepare(
          'DELETE FROM app_state_snapshots WHERE revision NOT IN ' +
          '(SELECT revision FROM app_state_snapshots ORDER BY revision DESC LIMIT ?)'
        ).run(SNAPSHOT_RETENTION);
        db.exec('COMMIT');
        return { revision, checksum: digest };
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch {}
        throw error;
      }
    },
    integrityCheck() {
      const rows = db.prepare('PRAGMA integrity_check').all();
      return rows.length > 0 && rows.every(row => Object.values(row).some(value => value === 'ok'));
    },
    close() {
      db.close();
    }
  };
}
