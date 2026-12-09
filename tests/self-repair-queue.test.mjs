import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openAIDatabase } from '../src/ai/database.mjs';
import { createSelfRepairService } from '../src/ai/self-repair.mjs';

test('owner development requests are durably queued and deduplicated when AI capacity is exhausted', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'sk-self-repair-queue-'));
  const guild = { id: '123456789012345678', ownerId: '987654321098765432' };
  const db = await openAIDatabase(directory);
  const client = new EventEmitter();
  client.guilds = { cache: new Map([[guild.id, guild]]) };
  client.users = { fetch: async () => ({ send: async () => {} }) };
  let providerCalls = 0;
  let createdPullRequests = 0;
  const retryAt = Date.now() + 60 * 60_000;
  const router = {
    async complete() {
      providerCalls += 1;
      throw Object.assign(new Error('provider capacity exhausted'), {
        code: 'ERR_PROVIDER_QUOTA_EXHAUSTED',
        failureCategory: 'quota_exhausted',
        retryAt
      });
    }
  };
  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(url);
    const pathname = parsed.pathname.replace('/repos/Abdelalim07/sk-moderator-bot', '');
    const method = init.method || 'GET';
    const json = (value, status = 200) => new Response(JSON.stringify(value), {
      status, headers: { 'content-type': 'application/json' }
    });
    if (pathname === '/git/ref/heads/feat%2Fai-agent-v2' && method === 'GET') {
      return json({ object: { sha: 'a'.repeat(40) } });
    }
    if (pathname === '/contents/tests' && method === 'GET') {
      return json([{ type: 'file', name: 'sk-ai.test.mjs', path: 'tests/sk-ai.test.mjs' }]);
    }
    if (pathname.startsWith('/contents/') && method === 'GET') {
      const pathName = decodeURIComponent(pathname.slice('/contents/'.length));
      if (pathName === 'tests/sk-ai.test.mjs') {
        return json({ encoding: 'base64', content: Buffer.from('import test from "node:test";').toString('base64') });
      }
      if (pathName === 'src/ai/config.mjs' || pathName === 'src/ai/providers.mjs') {
        return json({ encoding: 'base64', content: Buffer.from('export const existing = true;').toString('base64') });
      }
    }
    if (pathname === '/pulls' && method === 'GET') return json([]);
    if (pathname === '/git/refs' && method === 'POST') {
      throw new Error('Branch creation must not happen before patch generation succeeds.');
    }
    if (pathname === '/pulls' && method === 'POST') {
      createdPullRequests += 1;
      return json({});
    }
    return json({ message: 'Unmocked GitHub endpoint ' + method + ' ' + pathname }, 500);
  };
  const service = createSelfRepairService({
    client,
    dataRoot: directory,
    router,
    db,
    env: { SK_GITHUB_TOKEN: 'mock_repo_scoped_token' },
    fetchImpl
  });
  try {
    const input = { request: 'Improve AI provider fallback and add safe quota recovery behavior.' };
    const first = await service.createOwnerDevelopmentPR({ guild, actorId: guild.ownerId, input });
    const second = await service.createOwnerDevelopmentPR({ guild, actorId: guild.ownerId, input });
    assert.equal(first.queued, true);
    assert.equal(second.queued, true);
    assert.equal(first.job.id, second.job.id);
    assert.equal(first.retryAt, retryAt);
    assert.equal(first.job.state, 'queued');
    assert.equal(providerCalls, 1);
    assert.equal(createdPullRequests, 0);
    assert.match(first.message, /durably queued/u);
    assert.match(first.message, /will not merge or deploy/u);
  } finally {
    service.close();
    db.close();
    await rm(directory, { recursive: true, force: true });
  }
});
