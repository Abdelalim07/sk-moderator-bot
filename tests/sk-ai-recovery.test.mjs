import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openAIDatabase } from '../src/ai/database.mjs';
import { reconcileUnknownActionRuns } from '../src/ai/verification.mjs';

async function withDatabase(run) {
  const directory = await mkdtemp(path.join(tmpdir(), 'sk-ai-recovery-test-'));
  let db;
  try {
    db = await openAIDatabase(directory, { bootId: 'boot-a' });
    await run(db, directory);
  } finally {
    db?.close();
    await rm(directory, { recursive: true, force: true });
  }
}

test('durable action runs persist per-step idempotency keys and enforce state transitions', async () => {
  await withDatabase(async db => {
    const run = db.createActionRun({
      id: 'run-durable-1',
      guildId: 'guild-1',
      requesterId: 'owner-1',
      steps: [{ action: 'create_text_channel', args: { name: 'private-scrim', parentCategoryId: 'cat-1' } }]
    });
    assert.equal(run.status, 'prepared');
    assert.equal(run.steps.length, 1);
    assert.equal(run.steps[0].status, 'prepared');
    assert.match(run.steps[0].idempotencyKey, /^[a-f0-9]{64}$/u);

    const duplicate = db.createActionRun({
      id: 'run-durable-1',
      guildId: 'guild-1',
      requesterId: 'owner-1',
      steps: [{ action: 'create_text_channel', args: { name: 'private-scrim', parentCategoryId: 'cat-1' } }]
    });
    assert.equal(duplicate.steps[0].idempotencyKey, run.steps[0].idempotencyKey);
    assert.throws(() => db.updateActionStep(run.id, 0, 'succeeded'), /Invalid action-run transition/u);
    assert.equal(db.updateActionStep(run.id, 0, 'executing').status, 'executing');
    const completed = db.updateActionStep(run.id, 0, 'succeeded', { result: { verified: true } });
    assert.equal(completed.status, 'succeeded');
    assert.equal(completed.steps[0].result.verified, true);
  });
});

test('process restart invalidates prepared confirmations and marks executing writes outcome_unknown', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'sk-ai-restart-test-'));
  let db;
  try {
    db = await openAIDatabase(directory, { bootId: 'boot-before-restart' });
    const prepared = db.createActionRun({
      id: 'run-prepared',
      guildId: 'guild-1',
      requesterId: 'owner-1',
      steps: [{ action: 'delete_channel', args: { channelId: '11111111111111111', channelName: 'old-room' } }]
    });
    const executing = db.createActionRun({
      id: 'run-executing',
      guildId: 'guild-1',
      requesterId: 'owner-1',
      steps: [{ action: 'send_channel_message', args: { channelId: '22222222222222222', content: 'announcement' } }]
    });
    db.updateActionStep(executing.id, 0, 'executing');
    db.close();
    db = await openAIDatabase(directory, { bootId: 'boot-after-restart' });

    assert.equal(db.getActionRun(prepared.id).status, 'failed');
    assert.equal(db.getActionRun(prepared.id).steps[0].errorCode, 'CONFIRMATION_INVALIDATED_AFTER_RESTART');
    assert.equal(db.getActionRun(executing.id).status, 'outcome_unknown');
    assert.equal(db.getActionRun(executing.id).steps[0].status, 'outcome_unknown');
    assert.throws(() => db.updateActionStep(executing.id, 0, 'executing'), /Invalid action-run transition/u);

    // An owner/operator may close the uncertainty only after a live verifier has
    // positively reconciled the result. The database never replays the write.
    const reconciled = db.updateActionStep(executing.id, 0, 'succeeded', {
      result: { verifiedBy: 'mock-live-read' },
      reconcile: true
    });
    assert.equal(reconciled.status, 'succeeded');
    assert.equal(reconciled.steps[0].result.verifiedBy, 'mock-live-read');
  } finally {
    db?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('conflicting server memory is recorded without overwriting the current fact', async () => {
  await withDatabase(async db => {
    db.saveGuildMemory('guild-memory', 'scrim_access', 'Only admins may create private scrims.', 'owner-1');
    assert.throws(
      () => db.saveGuildMemory('guild-memory', 'scrim_access', 'Every member may create private scrims.', 'admin-1'),
      error => error?.code === 'ERR_AI_MEMORY_CONFLICT'
    );
    assert.equal(db.listGuildMemory('guild-memory', 'scrim_access')[0].content, 'Only admins may create private scrims.');
    const conflicts = db.listGuildMemoryConflicts('guild-memory');
    assert.equal(conflicts.length, 1);
    assert.equal(conflicts[0].existingContent, 'Only admins may create private scrims.');
    db.resolveGuildMemoryConflict('guild-memory', 'scrim_access', 'Every member may create private scrims.', 'owner-1');
    assert.equal(db.listGuildMemory('guild-memory', 'scrim_access')[0].content, 'Every member may create private scrims.');
    assert.equal(db.listGuildMemoryConflicts('guild-memory').length, 0);
  });
});


test('restart reconciliation closes only positively verified writes and never replays them', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'sk-ai-reconcile-test-'));
  let db;
  try {
    db = await openAIDatabase(directory, { bootId: 'reconcile-before' });
    const run = db.createActionRun({
      id: 'run-reconcile-success',
      guildId: 'guild-reconcile',
      requesterId: 'owner-reconcile',
      steps: [{
        action: 'manage_channel',
        args: { channelId: '12345678901234567', channelName: 'old-name', operation: 'rename', newName: 'new-name' }
      }]
    });
    db.updateActionStep(run.id, 0, 'executing');
    db.close();
    db = await openAIDatabase(directory, { bootId: 'reconcile-after' });

    let writeCalls = 0;
    const liveChannel = { id: '12345678901234567', name: 'new-name' };
    const guild = {
      id: 'guild-reconcile',
      channels: { fetch: async id => String(id) === liveChannel.id ? liveChannel : null }
    };
    const outcome = await reconcileUnknownActionRuns({ guild, db });
    assert.deepEqual(outcome, { checked: 1, reconciled: 1, unresolved: 0 });
    assert.equal(db.getActionRun(run.id).status, 'succeeded');
    assert.equal(db.getActionRun(run.id).steps[0].result.reconciled, true);
    assert.equal(writeCalls, 0);
  } finally {
    db?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('uncertain writes remain outcome_unknown when live state does not prove success', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'sk-ai-reconcile-unknown-test-'));
  let db;
  try {
    db = await openAIDatabase(directory, { bootId: 'unknown-before' });
    const run = db.createActionRun({
      id: 'run-reconcile-unknown',
      guildId: 'guild-reconcile',
      requesterId: 'owner-reconcile',
      steps: [{
        action: 'manage_channel',
        args: { channelId: '12345678901234567', channelName: 'old-name', operation: 'rename', newName: 'new-name' }
      }]
    });
    db.updateActionStep(run.id, 0, 'executing');
    db.close();
    db = await openAIDatabase(directory, { bootId: 'unknown-after' });

    let writes = 0;
    const guild = {
      id: 'guild-reconcile',
      channels: { fetch: async () => ({ name: 'old-name', setName: async () => { writes += 1; } }) }
    };
    const outcome = await reconcileUnknownActionRuns({ guild, db });
    assert.deepEqual(outcome, { checked: 1, reconciled: 0, unresolved: 1 });
    assert.equal(db.getActionRun(run.id).status, 'outcome_unknown');
    assert.equal(writes, 0);
  } finally {
    db?.close();
    await rm(directory, { recursive: true, force: true });
  }
});
