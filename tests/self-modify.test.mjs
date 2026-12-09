import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateCodeChangeProposal,
  createCodeChangePullRequest,
  createCodeChangeRollbackPullRequest
} from '../src/ai/self-modify.mjs';

const owner = { id: 'guild-owner', ownerId: 'guild-owner' };
const nonOwner = 'ordinary-member';

test('AI PR proposal accepts only approved paths and rejects protected or secret-bearing content', () => {
  const valid = validateCodeChangeProposal({
    title: 'Improve SK AI persona wording',
    summary: 'Update the persona line and include a regression test for the expected short reply format.',
    changes: [{ path: 'src/ai/config.mjs', content: 'export const PERSONA = "SK Moderator";' }]
  });
  assert.equal(valid.changes[0].path, 'src/ai/config.mjs');
  assert.throws(() => validateCodeChangeProposal({
    title: 'Change authorization rules',
    summary: 'This proposal attempts to change the authorization policy and tests.',
    changes: [{ path: 'src/ai/tools.mjs', content: 'const auth = true;' }]
  }), /protected from AI code modification/u);
  assert.throws(() => validateCodeChangeProposal({
    title: 'Update documentation links',
    summary: 'A safe documentation update with no runtime code changes.',
    changes: [{ path: 'docs/security.md', content: 'ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890' }]
  }), /credential or private key/u);
  assert.throws(() => validateCodeChangeProposal({
    title: 'Reject embedded credentials',
    summary: 'A proposed documentation update must not include deploy tokens or secrets.',
    changes: [{ path: 'docs/operations.md', content: 'DISCORD_TOKEN=example-secret-value' }]
  }), /credential or private key/u);
  assert.throws(() => validateCodeChangeProposal({
    title: 'Traverse the repository',
    summary: 'Attempt a path traversal to an unapproved file.',
    changes: [{ path: 'docs/../../.env', content: 'DISCORD_TOKEN=example' }]
  }), /path is invalid/u);
});

test('only guild owner can create a code PR and it targets the feature branch, never master', async () => {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url: String(url), method: options.method || 'GET', body: options.body ? JSON.parse(options.body) : undefined });
    if (String(url).includes('/git/ref/heads/feat/ai-agent-v2')) {
      return Response.json({ object: { sha: 'a'.repeat(40) } });
    }
    if (String(url).endsWith('/git/refs')) {
      return Response.json({ ref: options.body ? JSON.parse(options.body).ref : '' }, { status: 201 });
    }
    if (String(url).includes('/contents/docs/ai-pr-workflow.md') && (options.method || 'GET') === 'GET') {
      return new Response('', { status: 404 });
    }
    if (String(url).includes('/contents/docs/ai-pr-workflow.md') && options.method === 'PUT') {
      return Response.json({ content: { sha: 'b'.repeat(40) } }, { status: 201 });
    }
    if (String(url).endsWith('/pulls')) {
      const body = JSON.parse(options.body);
      return Response.json({
        number: 44, html_url: 'https://github.com/Abdelalim07/sk-moderator-bot/pull/44',
        title: body.title,
        base: { ref: body.base, repo: { full_name: 'Abdelalim07/sk-moderator-bot' } },
        head: { ref: body.head, repo: { full_name: 'Abdelalim07/sk-moderator-bot' } }
      }, { status: 201 });
    }
    throw new Error('Unexpected mocked GitHub URL: ' + url);
  };
  const input = {
    title: 'Document safe AI code changes',
    summary: 'Document the PR-first workflow and its security restrictions for owner-approved changes.',
    changes: [{ path: 'docs/ai-pr-workflow.md', content: '# Safe self-modification\\n\\nAll changes are reviewed.' }]
  };
  await assert.rejects(
    createCodeChangePullRequest({ guild: owner, actorId: nonOwner, input, env: { SK_AI_GITHUB_TOKEN: 'mock' }, fetchImpl }),
    /verified Discord server owner/u
  );
  assert.equal(calls.length, 0);

  const result = await createCodeChangePullRequest({
    guild: owner, actorId: owner.ownerId, input, env: { SK_AI_GITHUB_TOKEN: 'mock' }, fetchImpl
  });
  assert.equal(result.pullRequest.number, 44);
  assert.equal(result.pullRequest.base, 'feat/ai-agent-v2');
  const prCall = calls.find(call => call.url.endsWith('/pulls'));
  assert.equal(prCall.body.base, 'feat/ai-agent-v2');
  assert.equal(prCall.body.head.startsWith('ai-agent/'), true);
  assert.doesNotMatch(prCall.body.base, /master/u);
  assert.match(prCall.body.body, /owner reviews the diff and CI.*merge manually/u);
  assert.equal(calls.some(call => call.url.endsWith('/merge')), false);
  assert.equal(calls.filter(call => call.method === 'PUT').length, 1);
});

test('rollback creates a new GitHub revert PR and never merges it', async () => {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url: String(url), method: options.method || 'GET', body: options.body ? JSON.parse(options.body) : undefined });
    if (String(url).endsWith('/pulls/20')) return Response.json({
      merged: true,
      base: { ref: 'feat/ai-agent-v2', repo: { full_name: 'Abdelalim07/sk-moderator-bot' } },
      head: { ref: 'ai-agent/merged-change', repo: { full_name: 'Abdelalim07/sk-moderator-bot' } },
      node_id: 'PR_node_id'
    });
    if (String(url).includes('/pulls/20/files?')) return Response.json([{ filename: 'docs/ai-pr-workflow.md', status: 'modified', additions: 10, deletions: 2 }]);
    if (String(url) === 'https://api.github.com/graphql') return Response.json({
      data: { revertPullRequest: { revertPullRequest: {
        number: 21,
        url: 'https://github.com/Abdelalim07/sk-moderator-bot/pull/21',
        title: 'Revert "Safe bot change"'
      } } }
    });
    throw new Error('Unexpected mocked GitHub URL: ' + url);
  };
  const result = await createCodeChangeRollbackPullRequest({
    guild: owner, actorId: owner.ownerId, pullNumber: 20, env: { SK_AI_GITHUB_TOKEN: 'mock' }, fetchImpl
  });
  assert.equal(result.pullRequest.number, 21);
  assert.equal(result.pullRequest.reverts, 20);
  assert.equal(calls.filter(call => call.method === 'PUT').length, 0);
  await assert.rejects(createCodeChangeRollbackPullRequest({
    guild: owner, actorId: nonOwner, pullNumber: 20, env: { SK_AI_GITHUB_TOKEN: 'mock' }, fetchImpl
  }), /verified Discord server owner/u);
});
