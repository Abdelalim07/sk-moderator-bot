import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  createSelfRepairStore,
  redactRuntimeText,
} from '../src/ai/error-store.mjs';
import { createSelfRepairService, validateSelfRepairProposal } from '../src/ai/self-repair.mjs';
import { openAIDatabase } from '../src/ai/database.mjs';

test('runtime error store redacts secrets, groups repeated fingerprints and applies owner alert cooldown', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'sk-self-repair-store-'));
  const store = createSelfRepairStore(directory);
  try {
    const first = new Error('Provider failed with token=ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456');
    first.stack = 'TypeError: provider failed\n    at invoke (/app/src/ai/providers.mjs:15:4)';
    const second = new Error('Provider failed with token=ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456');
    second.stack = 'TypeError: provider failed\n    at invoke (/app/src/ai/providers.mjs:88:19)';
    const now = Date.parse('2026-12-09T12:00:00.000Z');
    const a = store.recordError(first, { source: 'ai-provider', guildId: '123456789012345678', now });
    const b = store.recordError(second, { source: 'ai-provider', guildId: '123456789012345678', now: now + 1000 });
    const c = store.recordError(second, { source: 'ai-provider', guildId: '123456789012345678', now: now + 2000 });
    assert.equal(a.fingerprint, b.fingerprint);
    assert.equal(b.fingerprint, c.fingerprint);
    assert.equal(c.occurrenceCount, 3);
    assert.equal(c.shouldNotify, true);
    assert.equal(store.shouldNotify(c.fingerprint, '123456789012345678', 3, now + 2000), true);
    store.markNotified(c.fingerprint, '123456789012345678', 3, now + 2000);
    assert.equal(store.shouldNotify(c.fingerprint, '123456789012345678', 3, now + 3000), false);
    assert.equal(store.shouldNotify(c.fingerprint, '123456789012345678', 3, now + 7 * 60 * 60 * 1000), true);
    const saved = store.getError(c.fingerprint);
    assert.match(saved.message, /\[REDACTED\]/u);
    assert.doesNotMatch(saved.message + saved.stack, /ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456/u);
    assert.equal(store.listRecentErrors(5).length, 1);
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('secret redaction handles bearer, known token prefixes and environment assignments', () => {
  const safe = redactRuntimeText('DISCORD_TOKEN=super-secret Bearer abc.def.ghi github_pat_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456');
  assert.doesNotMatch(safe, /super-secret|abc\.def\.ghi|github_pat_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456/u);
  assert.match(safe, /\[REDACTED\]/u);
});

test('Self-repair proposal rejects protected paths, credentials and missing regression tests', () => {
  const base = {
    title: 'Fix a reproducible provider fallback defect',
    summary: 'Correct the fallback behavior and cover the regression with a focused test.',
    changes: [
      { path: 'src/ai/config.mjs', content: 'export const safe = true;' },
      { path: 'tests/sk-ai.test.mjs', content: 'import test from "node:test";' }
    ]
  };
  assert.equal(validateSelfRepairProposal(base).changes.length, 2);
  assert.throws(() => validateSelfRepairProposal({
    ...base,
    changes: [{ path: 'discord-bot/bot-owner.mjs', content: 'protected authority' }, base.changes[1]]
  }), /cannot modify|outside the approved/i);
  assert.throws(() => validateSelfRepairProposal({
    ...base,
    changes: [{ path: 'src/ai/assistant.mjs', content: 'protected' }, base.changes[1]]
  }), /cannot modify|outside the approved/i);
  assert.throws(() => validateSelfRepairProposal({
    ...base,
    changes: [{ path: 'src/ai/config.mjs', content: 'SK_GITHUB_TOKEN=ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456' }, base.changes[1]]
  }), /credential-like/i);
  assert.throws(() => validateSelfRepairProposal({
    ...base,
    changes: [{ path: 'src/ai/config.mjs', content: 'no tests' }]
  }), /regression test/i);
});

test('owner development creates a repair/* PR to master, verifies CI, and never merges or deploys', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'sk-self-repair-flow-'));
  const guild = { id: '123456789012345678', ownerId: '987654321098765432' };
  const baseSha = 'a'.repeat(40);
  const headSha = 'b'.repeat(40);
  const mergeSha = 'c'.repeat(40);
  const prNumber = 47;
  let branchName = '';
  let createdPR = null;
  let mergeCalls = 0;
  const files = {
    'src/ai/config.mjs': 'export const currentConfig = true;',
    'src/ai/providers.mjs': 'export function currentProvider() { return true; }',
    'tests/sk-ai.test.mjs': 'import test from "node:test";'
  };
  const proposal = {
    title: 'Improve AI provider fallback handling',
    summary: 'Handle a provider fallback edge case and add a focused regression test.',
    changes: [
      { path: 'src/ai/config.mjs', content: 'export const updatedConfig = true;' },
      { path: 'tests/sk-ai.test.mjs', content: 'import test from "node:test";\ntest("provider fallback regression", () => {});' }
    ]
  };
  const router = {
    async complete() {
      return { choices: [{ message: { content: JSON.stringify(proposal) } }] };
    }
  };
  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(url);
    const method = init.method || 'GET';
    const pathname = parsed.pathname.replace('/repos/Abdelalim07/sk-moderator-bot', '');
    const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
    if (pathname === '/pulls' && method === 'GET') return json([]);
    if (pathname === '/git/ref/heads/master' && method === 'GET') return json({ object: { sha: baseSha } });
    if (pathname === '/git/refs' && method === 'POST') {
      const body = JSON.parse(init.body);
      branchName = body.ref.replace('refs/heads/', '');
      return json({ ref: body.ref });
    }
    if (pathname === '/contents/tests' && method === 'GET') {
      return json([{ type: 'file', name: 'sk-ai.test.mjs', path: 'tests/sk-ai.test.mjs' }]);
    }
    if (pathname.startsWith('/contents/') && method === 'GET') {
      const filePath = decodeURIComponent(pathname.slice('/contents/'.length));
      const value = files[filePath];
      if (!value) return json({ message: 'Not Found' }, 404);
      return json({ encoding: 'base64', content: Buffer.from(value).toString('base64'), sha: 'd'.repeat(40) });
    }
    if (pathname.startsWith('/contents/') && method === 'PUT') return json({ content: { path: pathname.slice('/contents/'.length) } });
    if (pathname === '/pulls' && method === 'POST') {
      const body = JSON.parse(init.body);
      createdPR = body;
      return json({
        number: prNumber,
        html_url: 'https://github.com/Abdelalim07/sk-moderator-bot/pull/47',
        base: { ref: 'master' },
        head: { ref: branchName, sha: headSha, repo: { full_name: 'Abdelalim07/sk-moderator-bot' } }
      });
    }
    if (pathname === '/actions/runs' && method === 'GET') {
      return json({ workflow_runs: [{
        head_sha: headSha,
        name: 'SK Moderator checks',
        path: '.github/workflows/ci.yml',
        status: 'completed',
        conclusion: 'success',
        html_url: 'https://github.com/Abdelalim07/sk-moderator-bot/actions/runs/1'
      }] });
    }
    if (pathname === '/commits/' + headSha + '/check-runs' && method === 'GET') {
      return json({ check_runs: [{ name: 'verify', status: 'completed', conclusion: 'success' }] });
    }
    if (pathname === '/pulls/' + prNumber && method === 'GET') {
      return json({
        state: 'open', base: { ref: 'master' },
        head: { ref: branchName, sha: headSha, repo: { full_name: 'Abdelalim07/sk-moderator-bot' } }
      });
    }
    if (pathname === '/pulls/' + prNumber + '/merge' && method === 'PUT') {
      mergeCalls += 1;
      return json({ merged: true, sha: mergeSha });
    }
    return json({ message: 'Mock endpoint not implemented: ' + method + ' ' + pathname }, 500);
  };

  const client = new EventEmitter();
  client.guilds = { cache: new Map([[guild.id, guild]]) };
  client.users = { fetch: async () => ({ send: async () => {} }) };
  const service = createSelfRepairService({
    client,
    dataRoot: directory,
    router,
    env: { SK_GITHUB_TOKEN: 'mock_repo_scoped_token' },
    fetchImpl,
    healthFetch: async () => new Response(JSON.stringify({
      ready: true, bot: { ready: true, status: 'online' }, commitSha: mergeSha
    }), { status: 200, headers: { 'content-type': 'application/json' } }),
    pollIntervalMs: 1,
    ciTimeoutMs: 500
  });
  try {
    const result = await service.createOwnerDevelopmentPR({
      guild,
      actorId: guild.ownerId,
      input: { request: 'Improve AI response fallback handling and add regression coverage.' }
    });
    assert.equal(result.pullRequest.base, 'master');
    assert.match(result.pullRequest.head, /^repair\//u);
    assert.equal(createdPR.base, 'master');
    assert.match(branchName, /^repair\//u);
    assert.equal(result.ci.workflow.conclusion, 'success');
    assert.equal(mergeCalls, 0, 'creating a PR and passing CI must not merge automatically');

    const replies = [];
    await service.handleInteraction({
      customId: 'sk-repair-approve:' + result.approvalRequest.id,
      guild,
      user: { id: guild.ownerId },
      inGuild: () => true,
      deferReply: async () => {},
      editReply: async payload => replies.push(payload)
    });
    assert.equal(mergeCalls, 0, 'owner review must never invoke the GitHub merge endpoint');
    assert.match(replies.at(-1).content, /no merge or deployment was performed/i);
    assert.match(replies.at(-1).content, /pull\/47/u);
  } finally {
    service.close();
    await rm(directory, { recursive: true, force: true });
  }
});


test('Fix on a provider circuit incident returns local diagnostics without AI or GitHub calls', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'sk-self-repair-provider-diagnosis-'));
  const guild = { id: '123456789012345678', ownerId: '987654321098765432' };
  let aiCalls = 0;
  let githubCalls = 0;
  const replies = [];
  const client = new EventEmitter();
  client.guilds = { cache: new Map([[guild.id, guild]]) };
  client.users = { fetch: async () => ({ send: async () => {} }) };
  const router = {
    async complete() {
      aiCalls += 1;
      throw new Error('The provider router must not be called for a provider-auth diagnosis.');
    },
    getHealthSnapshot() {
      return {
        providers: {
          groq: { circuit: 'OPEN', hardBlockedReason: 'authentication' },
          cloudflare: { circuit: 'OPEN' }
        }
      };
    }
  };
  const service = createSelfRepairService({
    client,
    dataRoot: directory,
    router,
    env: {},
    fetchImpl: async () => {
      githubCalls += 1;
      throw new Error('GitHub must not be called for a provider-auth diagnosis.');
    }
  });

  try {
    const error = new Error('All configured AI providers failed: groq circuit_open: Provider excluded by its circuit breaker (last failure: authentication).');
    let record = null;
    for (let i = 0; i < 5; i += 1) {
      record = service.store.recordError(error, { source: 'ai-intent-fallback', guildId: guild.id });
    }
    await service.handleInteraction({
      customId: 'sk-repair-fix:' + guild.id + ':' + record.fingerprint,
      guild: null,
      user: { id: guild.ownerId },
      inGuild: () => true,
      deferReply: async () => {},
      editReply: async payload => replies.push(payload)
    });

    assert.equal(aiCalls, 0);
    assert.equal(githubCalls, 0);
    assert.match(replies.at(-1).content, /AI provider diagnosis/i);
    assert.match(replies.at(-1).content, /GROQ_API_KEY/u);
    assert.match(replies.at(-1).content, /CLOUDFLARE_API_TOKEN/u);
    assert.match(replies.at(-1).content, /No GitHub PR, merge, deployment/u);
  } finally {
    service.close();
    await rm(directory, { recursive: true, force: true });
  }
});
