import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  createSelfRepair,
  fingerprintSelfRepairError,
  redactSelfRepairContent,
  validateSelfRepairChanges
} from '../src/ai/self-repair.mjs';

async function tempRoot() {
  return mkdtemp(path.join(os.tmpdir(), 'sk-self-repair-'));
}

function fakeClient(guildId = 'guild-1', ownerId = 'owner-1') {
  const client = new EventEmitter();
  client.guilds = { cache: new Map([[guildId, { id: guildId, ownerId }]]) };
  client.users = { fetch: async () => ({ send: async () => true }) };
  return client;
}

function response(value, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
}

test('self-repair redacts secrets, fingerprints repeated errors, and notifies the owner after three occurrences', async () => {
  const root = await tempRoot();
  const sent = [];
  try {
    const client = fakeClient();
    client.users.fetch = async () => ({ send: async payload => sent.push(payload) });
    const repair = await createSelfRepair({ dataRoot: root });
    repair.attachClient(client);
    const error = new Error('provider failed GROQ_API_KEY=top-secret Authorization: Bearer very-secret');
    const expectedFingerprint = fingerprintSelfRepairError(error);
    assert.equal(await repair.recordError(error, { source: 'unit-test' }), expectedFingerprint);
    await repair.recordError(error, { source: 'unit-test' });
    await repair.recordError(error, { source: 'unit-test' });

    const db = new DatabaseSync(path.join(root, 'self-repair.sqlite'));
    const row = db.prepare('SELECT fingerprint,message,stack,count FROM repair_errors').get();
    assert.equal(row.fingerprint, expectedFingerprint);
    assert.equal(row.count, 3);
    assert.doesNotMatch(row.message + row.stack, /top-secret|very-secret/u);
    assert.equal(sent.length, 1);
    assert.match(sent[0].content, /repeated runtime error/u);
    assert.equal(sent[0].components[0].components[0].data.custom_id.startsWith('sk-sr-fix:guild-1:'), true);
    db.close();
    repair.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('self-repair path validation requires a regression test and rejects protected files and credentials', () => {
  assert.equal(redactSelfRepairContent('SK_GITHUB_TOKEN=abc123').includes('abc123'), false);
  assert.equal(fingerprintSelfRepairError(new Error('same error')), fingerprintSelfRepairError(new Error('same error')));
  const valid = validateSelfRepairChanges([
    { path: 'src/ai/config.mjs', content: 'export const answer = 42;' },
    { path: 'tests/repair.test.mjs', content: 'import test from "node:test";' }
  ]);
  assert.equal(valid.length, 2);
  assert.throws(() => validateSelfRepairChanges([
    { path: 'src/ai/self-repair.mjs', content: 'export const unsafe = true;' },
    { path: 'tests/repair.test.mjs', content: 'test("x",()=>{});' }
  ]), /protected or unapproved path/u);
  assert.throws(() => validateSelfRepairChanges([
    { path: 'src/ai/config.mjs', content: 'safe' },
    { path: 'tests/repair.test.mjs', content: 'SK_GITHUB_TOKEN=secret-value' }
  ]), /secret/u);
  assert.throws(() => validateSelfRepairChanges([
    { path: 'src/ai/config.mjs', content: 'safe' },
    { path: 'docs/notes.md', content: 'no regression test' }
  ]), /regression test/u);
});

test('self-repair owner commands ignore non-owners and fail closed when GitHub credentials are missing', async () => {
  const root = await tempRoot();
  try {
    const repair = await createSelfRepair({ dataRoot: root, env: {} });
    const client = fakeClient();
    repair.attachClient(client);
    const replies = [];
    client.emit('messageCreate', {
      guild: { id: 'guild-1', ownerId: 'owner-1' },
      author: { id: 'ordinary-user', bot: false },
      content: '!feature add a feature',
      reply: async value => replies.push(value)
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(replies.length, 0);

    client.emit('messageCreate', {
      guild: { id: 'guild-1', ownerId: 'owner-1' },
      author: { id: 'owner-1', bot: false },
      content: '!feature add a feature request',
      reply: async value => replies.push(value)
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(replies.length, 1);
    assert.match(replies[0], /SK_GITHUB_TOKEN is not configured/u);
    repair.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('owner approval cannot merge while CI is pending or failing', async () => {
  const root = await tempRoot();
  const calls = [];
  try {
    const fetchImpl = async (url, options = {}) => {
      calls.push({ url: String(url), method: options.method || 'GET' });
      if (String(url).endsWith('/pulls/42')) return response({
        state: 'open', base: { ref: 'master' },
        head: { ref: 'fix/self-repair-test', sha: 'a'.repeat(40), repo: { full_name: 'Abdelalim07/sk-moderator-bot' } }
      });
      if (String(url).includes('/check-runs')) return response({ check_runs: [{ status: 'completed', conclusion: 'success' }] });
      if (String(url).endsWith('/status')) return response({ statuses: [{ state: 'success' }] });
      if (String(url).includes('/actions/runs?')) return response({ workflow_runs: [{ status: 'in_progress', conclusion: null }] });
      if (String(url).endsWith('/merge')) return response({ merged: true, sha: 'b'.repeat(40) });
      throw new Error('Unexpected request ' + url);
    };
    const repair = await createSelfRepair({ dataRoot: root, env: { SK_GITHUB_TOKEN: 'mock' }, fetchImpl });
    const db = new DatabaseSync(path.join(root, 'self-repair.sqlite'));
    db.prepare('INSERT INTO repair_proposals(pull_number,branch,guild_id,owner_id,status,created_at) VALUES(42,?,?,?,?,?)')
      .run('fix/self-repair-test', 'guild-1', 'owner-1', 'open', new Date().toISOString());
    db.close();
    const client = fakeClient();
    repair.attachClient(client);
    const replies = [];
    client.emit('interactionCreate', {
      customId: 'sk-sr-approve:guild-1:42',
      user: { id: 'owner-1' },
      reply: async payload => replies.push(payload)
    });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(calls.some(call => call.url.endsWith('/merge')), false);
    assert.match(replies[0].content, /workflow is pending/u);
    repair.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('owner approval merges only after green CI and confirms Railway commit identity', async () => {
  const root = await tempRoot();
  const calls = [];
  const mergedSha = 'b'.repeat(40);
  try {
    const fetchImpl = async (url, options = {}) => {
      calls.push({ url: String(url), method: options.method || 'GET' });
      if (String(url).endsWith('/pulls/43')) return response({
        state: 'open', title: 'Safe repair',
        base: { ref: 'master' },
        head: { ref: 'fix/self-repair-green', sha: 'a'.repeat(40), repo: { full_name: 'Abdelalim07/sk-moderator-bot' } }
      });
      if (String(url).includes('/check-runs')) return response({ check_runs: [{ status: 'completed', conclusion: 'success' }] });
      if (String(url).endsWith('/status')) return response({ statuses: [{ state: 'success' }] });
      if (String(url).includes('/actions/runs?')) return response({ workflow_runs: [{ status: 'completed', conclusion: 'success' }] });
      if (String(url).endsWith('/merge')) return response({ merged: true, sha: mergedSha });
      if (String(url) === 'https://railway.example/health') return response({ RAILWAY_GIT_COMMIT_SHA: mergedSha });
      throw new Error('Unexpected request ' + url);
    };
    const repair = await createSelfRepair({
      dataRoot: root, env: { SK_GITHUB_TOKEN: 'mock', SK_SELF_REPAIR_HEALTH_URL: 'https://railway.example/health' }, fetchImpl
    });
    const db = new DatabaseSync(path.join(root, 'self-repair.sqlite'));
    db.prepare('INSERT INTO repair_proposals(pull_number,branch,guild_id,owner_id,status,created_at) VALUES(43,?,?,?,?,?)')
      .run('fix/self-repair-green', 'guild-1', 'owner-1', 'open', new Date().toISOString());
    db.close();
    const client = fakeClient();
    repair.attachClient(client);
    const replies = [];
    client.emit('interactionCreate', {
      customId: 'sk-sr-approve:guild-1:43',
      user: { id: 'owner-1' },
      reply: async payload => replies.push(payload)
    });
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(calls.some(call => call.url.endsWith('/merge')), true);
    assert.match(replies[0].content, /merged after green CI/u);
    assert.match(replies[0].content, /Railway \/health reports the merged commit/u);
    repair.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});


test('owner feature requests create one fix/* PR targeting master with owner-only review buttons', async () => {
  const root = await tempRoot();
  const calls = [];
  const dms = [];
  try {
    const generated = {
      title: 'Add bounded provider retry diagnostics',
      summary: 'Add a small diagnostic behavior and a regression test for its fallback path.',
      changes: [
        { path: 'src/ai/config.mjs', content: 'export const diagnosticMode = true;' },
        { path: 'tests/provider-diagnostic.test.mjs', content: 'import test from "node:test"; test("diagnostic", () => {});' }
      ]
    };
    const fetchImpl = async (url, options = {}) => {
      const target = String(url);
      const method = options.method || 'GET';
      calls.push({ url: target, method, body: options.body ? JSON.parse(options.body) : null });
      if (target === 'https://api.groq.com/openai/v1/chat/completions') {
        return response({ choices: [{ message: { content: JSON.stringify(generated) } }] });
      }
      if (target.includes('/pulls?state=open')) return response([]);
      if (target.includes('/contents/')) return response({ message: 'Not Found' }, 404);
      if (target.endsWith('/git/ref/heads/master')) return response({ object: { sha: 'a'.repeat(40) } });
      if (target.includes('/git/commits/') && method === 'GET') return response({ tree: { sha: 'b'.repeat(40) } });
      if (target.endsWith('/git/blobs')) return response({ sha: 'c'.repeat(40) }, 201);
      if (target.endsWith('/git/trees')) return response({ sha: 'd'.repeat(40) }, 201);
      if (target.endsWith('/git/commits') && method === 'POST') return response({ sha: 'e'.repeat(40) }, 201);
      if (target.endsWith('/git/refs')) return response({ ref: 'refs/heads/fix/self-repair-test' }, 201);
      if (target.endsWith('/pulls') && method === 'POST') {
        const body = JSON.parse(options.body);
        return response({
          number: 77, html_url: 'https://github.com/Abdelalim07/sk-moderator-bot/pull/77',
          title: body.title,
          base: { ref: body.base },
          head: { ref: body.head, repo: { full_name: 'Abdelalim07/sk-moderator-bot' } }
        }, 201);
      }
      throw new Error('Unexpected mocked request: ' + method + ' ' + target);
    };
    const repair = await createSelfRepair({
      dataRoot: root,
      env: {
        SK_GITHUB_TOKEN: 'repo-scoped-mock',
        SK_AI_GROQ_ZDR_CONFIRMED: 'true',
        GROQ_API_KEY: 'mock-groq-key',
        SK_AI_GROQ_MODEL: 'openai/gpt-oss-120b'
      },
      fetchImpl
    });
    const client = fakeClient();
    client.users.fetch = async () => ({ send: async payload => dms.push(payload) });
    repair.attachClient(client);
    const replies = [];
    client.emit('messageCreate', {
      guild: { id: 'guild-1', ownerId: 'owner-1' },
      author: { id: 'owner-1', bot: false },
      content: '!feature add bounded provider retry diagnostics',
      reply: async value => replies.push(value)
    });
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.match(replies[0], /pull\/77/u);
    assert.equal(dms.length, 1);
    assert.equal(dms[0].components[0].components.map(item => item.data.label).join(','), 'Check CI');
    const prCall = calls.find(call => call.url.endsWith('/pulls') && call.method === 'POST');
    assert.equal(prCall.body.base, 'master');
    assert.match(prCall.body.head, /^fix\/self-repair-/u);
    assert.equal(calls.some(call => call.url.endsWith('/merge')), false);
    const db = new DatabaseSync(path.join(root, 'self-repair.sqlite'));
    assert.equal(db.prepare('SELECT status FROM repair_proposals WHERE pull_number=77').get().status, 'open');
    db.close();
    repair.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});


test('Approve and Reject controls are revealed only to the owner after every CI check succeeds', async () => {
  const root = await tempRoot();
  try {
    const fetchImpl = async (url, options = {}) => {
      const target = String(url);
      if (target.endsWith('/pulls/78')) return response({
        state: 'open', base: { ref: 'master' },
        head: { ref: 'fix/self-repair-check', sha: 'a'.repeat(40), repo: { full_name: 'Abdelalim07/sk-moderator-bot' } }
      });
      if (target.includes('/check-runs')) return response({ check_runs: [{ status: 'completed', conclusion: 'success' }] });
      if (target.endsWith('/status')) return response({ statuses: [{ state: 'success' }] });
      if (target.includes('/actions/runs?')) return response({ workflow_runs: [{ status: 'completed', conclusion: 'success' }] });
      throw new Error('Unexpected request ' + target + ' ' + (options.method || 'GET'));
    };
    const repair = await createSelfRepair({ dataRoot: root, env: { SK_GITHUB_TOKEN: 'mock' }, fetchImpl });
    const db = new DatabaseSync(path.join(root, 'self-repair.sqlite'));
    db.prepare('INSERT INTO repair_proposals(pull_number,branch,guild_id,owner_id,status,created_at) VALUES(78,?,?,?,?,?)')
      .run('fix/self-repair-check', 'guild-1', 'owner-1', 'open', new Date().toISOString());
    db.close();
    const client = fakeClient();
    repair.attachClient(client);
    const edited = [];
    const replies = [];
    client.emit('interactionCreate', {
      customId: 'sk-sr-check:guild-1:78',
      user: { id: 'owner-1' },
      message: { edit: async payload => edited.push(payload) },
      reply: async payload => replies.push(payload)
    });
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(edited.length, 1);
    assert.equal(edited[0].components[0].components.map(item => item.data.label).join(','), 'Approve,Reject');
    assert.match(replies[0].content, /CI checks passed/u);
    repair.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});


test('repeated-error notification threshold resets outside the ten-minute window', async () => {
  const root = await tempRoot();
  let clock = Date.parse('2026-12-09T20:00:00.000Z');
  const sent = [];
  try {
    const repair = await createSelfRepair({ dataRoot: root, now: () => clock });
    const client = fakeClient();
    client.users.fetch = async () => ({ send: async payload => sent.push(payload) });
    repair.attachClient(client);
    const error = new Error('same recoverable failure');
    await repair.recordError(error);
    clock += 9 * 60_000;
    await repair.recordError(error);
    clock += 2 * 60_000;
    await repair.recordError(error);
    let db = new DatabaseSync(path.join(root, 'self-repair.sqlite'));
    assert.equal(db.prepare('SELECT count FROM repair_errors').get().count, 1);
    db.close();
    clock += 60_000;
    await repair.recordError(error);
    clock += 60_000;
    await repair.recordError(error);
    db = new DatabaseSync(path.join(root, 'self-repair.sqlite'));
    assert.equal(db.prepare('SELECT count FROM repair_errors').get().count, 3);
    db.close();
    assert.equal(sent.length, 1);
    repair.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});


test('Reject is owner-only and closes the pending self-repair PR without merging', async () => {
  const root = await tempRoot();
  const calls = [];
  try {
    const fetchImpl = async (url, options = {}) => {
      calls.push({ url: String(url), method: options.method || 'GET' });
      if (String(url).endsWith('/pulls/79') && options.method === 'PATCH') return response({ state: 'closed' });
      throw new Error('Unexpected request ' + url);
    };
    const repair = await createSelfRepair({ dataRoot: root, env: { SK_GITHUB_TOKEN: 'mock' }, fetchImpl });
    const db = new DatabaseSync(path.join(root, 'self-repair.sqlite'));
    db.prepare('INSERT INTO repair_proposals(pull_number,branch,guild_id,owner_id,status,created_at) VALUES(79,?,?,?,?,?)')
      .run('fix/self-repair-reject', 'guild-1', 'owner-1', 'open', new Date().toISOString());
    db.close();
    const client = fakeClient();
    repair.attachClient(client);
    const replies = [];
    client.emit('interactionCreate', {
      customId: 'sk-sr-reject:guild-1:79',
      user: { id: 'ordinary-user' },
      reply: async payload => replies.push(payload)
    });
    await new Promise(resolve => setTimeout(resolve, 15));
    assert.equal(calls.length, 0);
    assert.match(replies[0].content, /verified server owner/u);
    client.emit('interactionCreate', {
      customId: 'sk-sr-reject:guild-1:79',
      user: { id: 'owner-1' },
      reply: async payload => replies.push(payload)
    });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, 'PATCH');
    const finalDb = new DatabaseSync(path.join(root, 'self-repair.sqlite'));
    assert.equal(finalDb.prepare('SELECT status FROM repair_proposals WHERE pull_number=79').get().status, 'rejected');
    finalDb.close();
    repair.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
