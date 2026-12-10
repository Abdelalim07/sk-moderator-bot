import { randomUUID } from 'node:crypto';

const REPOSITORY = 'Abdelalim07/sk-moderator-bot';
const BASE_BRANCH = 'feat/ai-agent-v2';
const API = 'https://api.github.com';
const BLOCKED_PATHS = new Set([
  'src/ai/assistant.mjs',
  'src/ai/tools.mjs',
  'src/ai/actions.mjs',
  'src/ai/database.mjs',
  'src/ai/self-modify.mjs',
  'src/ai/fleet.mjs',
  'src/ai/quota.mjs',
  'discord-bot/policy.mjs',
  'discord-bot/dashboard-auth.mjs',
  'discord-bot/bot-core.mjs',
  'discord-bot/storage.mjs'
]);

function requireOwner(guild, actorId) {
  if (!guild?.id || !guild?.ownerId || String(actorId) !== String(guild.ownerId)) {
    throw new Error('Only the verified Discord server owner may manage bot code changes.');
  }
}

function validatePath(rawPath) {
  const path = String(rawPath || '').trim();
  if (path.includes(String.fromCharCode(92))) throw new Error('Code-change path is invalid.');
  if (!path || path.startsWith('/') || path.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new Error('Code-change path is invalid.');
  }
  const protectedNames = new Set(['auth', 'audit', 'self-mod', 'self_mod', 'self-modify', 'self_modify', 'secret', 'secrets', 'credential', 'credentials']);
  if (BLOCKED_PATHS.has(path) || path.split('/').some(part => protectedNames.has(part.toLowerCase().split('.')[0]))) {
    throw new Error('This path is protected from AI code modification.');
  }
  const approvedTextFile = (path.startsWith('docs/') || path.startsWith('tests/')) &&
    ['.md', '.mjs', '.js'].some(extension => path.endsWith(extension)) &&
    path.split('/').every(part => /^[A-Za-z0-9._-]+$/u.test(part));
  const permitted =
    path === 'src/ai/config.mjs' ||
    ['src/ai/providers.mjs', 'src/ai/search.mjs', 'src/ai/names.mjs'].includes(path) ||
    approvedTextFile;
  if (!permitted) {
    throw new Error('AI code PRs are limited to approved AI modules, tests, and documentation. Protected runtime and permission modules are excluded.');
  }
  return path;
}

function validateChanges(rawChanges) {
  if (!Array.isArray(rawChanges) || rawChanges.length < 1 || rawChanges.length > 8) {
    throw new Error('Provide between 1 and 8 file changes.');
  }
  const seen = new Set();
  let total = 0;
  return rawChanges.map(change => {
    const path = validatePath(change?.path);
    if (seen.has(path)) throw new Error('A code PR cannot contain duplicate paths.');
    seen.add(path);
    if (typeof change?.content !== 'string' || change.content.length > 30_000) {
      throw new Error('Each file must have UTF-8 text content under 30,000 characters.');
    }
    total += change.content.length;
    if (total > 80_000) throw new Error('The complete PR content exceeds 80,000 characters.');
    if (/(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{20,}|mfa\.[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|(?:DISCORD|GROQ|ANTHROPIC|CLOUDFLARE|SK_AI_GITHUB)_TOKEN\s*=\s*\S+|(?:GROQ|ANTHROPIC|CLOUDFLARE)_API_KEY\s*=\s*\S+|Authorization:\s*Bearer\s+\S+|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----)/iu.test(change.content)) {
      throw new Error('The proposed content appears to contain a credential or private key.');
    }
    return { path, content: change.content };
  });
}

function createHeaders(token) {
  return {
    accept: 'application/vnd.github+json',
    authorization: 'Bearer ' + token,
    'x-github-api-version': '2022-11-28',
    'content-type': 'application/json'
  };
}

async function githubRequest(token, url, { method = 'GET', body, allowNotFound = false } = {}, fetchImpl = fetch) {
  const response = await fetchImpl(url, {
    method,
    headers: createHeaders(token),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(20_000)
  });
  const text = await response.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch {
    throw new Error('GitHub returned a non-JSON response (HTTP ' + response.status + ').');
  }
  if (allowNotFound && response.status === 404) return null;
  if (!response.ok) {
    const message = String(data?.message || 'GitHub API request failed.')
      .replace(/[\\r\\n\\t]+/gu, ' ').slice(0, 260);
    throw new Error('GitHub HTTP ' + response.status + ': ' + message);
  }
  return data;
}

function apiUrl(path) {
  return API + '/repos/' + REPOSITORY + path;
}

export function validateCodeChangeProposal(input) {
  const title = String(input?.title || '').trim().slice(0, 120);
  const summary = String(input?.summary || '').trim().slice(0, 4000);
  if (title.length < 8) throw new Error('Provide a descriptive code PR title.');
  if (summary.length < 20) throw new Error('Provide a clear explanation and validation plan for the PR.');
  return { title, summary, changes: validateChanges(input?.changes) };
}

export async function createCodeChangePullRequest({
  guild, actorId, input, env = process.env, fetchImpl = fetch
}) {
  requireOwner(guild, actorId);
  const proposal = validateCodeChangeProposal(input);
  const token = String(env.SK_GITHUB_TOKEN || env.SK_AI_GITHUB_TOKEN || '').trim();
  if (!token) throw new Error('SK_GITHUB_TOKEN is not configured; no repository changes were made.');

  const ref = await githubRequest(token, apiUrl('/git/ref/heads/' + BASE_BRANCH), {}, fetchImpl);
  const baseSha = String(ref?.object?.sha || '');
  if (!/^[a-f0-9]{40}$/iu.test(baseSha)) throw new Error('GitHub did not return the current feature-branch commit.');
  const branch = 'ai-agent/' + randomUUID().replaceAll('-', '').slice(0, 20);

  await githubRequest(token, apiUrl('/git/refs'), {
    method: 'POST',
    body: { ref: 'refs/heads/' + branch, sha: baseSha }
  }, fetchImpl);

  for (const change of proposal.changes) {
    const contentPath = change.path.split('/').map(encodeURIComponent).join('/');
    const current = await githubRequest(
      token,
      apiUrl('/contents/' + contentPath + '?ref=' + encodeURIComponent(BASE_BRANCH)),
      { allowNotFound: true },
      fetchImpl
    );
    const currentSha = current?.sha;
    await githubRequest(token, apiUrl('/contents/' + contentPath), {
      method: 'PUT',
      body: {
        message: 'ai: ' + proposal.title,
        content: Buffer.from(change.content, 'utf8').toString('base64'),
        branch,
        ...(currentSha ? { sha: currentSha } : {})
      }
    }, fetchImpl);
  }

  const body = [
    proposal.summary,
    '',
    '## Guardrails',
    '- Base branch is `feat/ai-agent-v2`; this PR never targets `master`.',
    '- The owner reviews the diff and CI on GitHub and performs any merge manually. This workflow never merges.',
    '- Authentication, permission, audit, pending-action and self-modification control files are protected from AI edits.',
    '- No production deploy or Railway restart is performed by this PR workflow.'
  ].join('\n');

  const pr = await githubRequest(token, apiUrl('/pulls'), {
    method: 'POST',
    body: { title: proposal.title, head: branch, base: BASE_BRANCH, body, draft: false }
  }, fetchImpl);

  if (!Number.isInteger(pr?.number) || typeof pr?.html_url !== 'string' ||
      pr.base?.ref !== BASE_BRANCH || pr.head?.ref !== branch ||
      pr.head?.repo?.full_name?.toLowerCase() !== REPOSITORY.toLowerCase()) {
    throw new Error('GitHub did not confirm creation of the code pull request.');
  }

  return {
    message: 'Code change PR opened for owner review.',
    pullRequest: {
      number: pr.number,
      url: pr.html_url,
      title: pr.title,
      head: branch,
      base: BASE_BRANCH
    }
  };
}

export async function createCodeChangeRollbackPullRequest({
  guild, actorId, pullNumber, env = process.env, fetchImpl = fetch
}) {
  requireOwner(guild, actorId);
  const number = Number(pullNumber);
  if (!Number.isInteger(number) || number < 1) throw new Error('A valid merged PR number is required.');
  const token = String(env.SK_GITHUB_TOKEN || env.SK_AI_GITHUB_TOKEN || '').trim();
  if (!token) throw new Error('SK_GITHUB_TOKEN is not configured; no rollback PR was created.');

  const pr = await githubRequest(token, apiUrl('/pulls/' + number), {}, fetchImpl);
  if (!pr.merged || pr.base?.ref !== BASE_BRANCH ||
      pr.base?.repo?.full_name?.toLowerCase() !== REPOSITORY.toLowerCase() ||
      pr.head?.repo?.full_name?.toLowerCase() !== REPOSITORY.toLowerCase() ||
      !String(pr.head?.ref || '').startsWith('ai-agent/')) {
    throw new Error('Only a merged, same-repository AI change PR targeting feat/ai-agent-v2 can be rolled back.');
  }
  if (!pr.node_id) throw new Error('GitHub did not return the pull request node ID.');
  const changedFiles = await githubRequest(token, apiUrl('/pulls/' + number + '/files?per_page=100'), {}, fetchImpl);
  if (!Array.isArray(changedFiles) || changedFiles.length < 1 || changedFiles.length > 8) {
    throw new Error('The source PR file list is empty or exceeds the eight-file AI change limit.');
  }
  for (const file of changedFiles) validatePath(file?.filename);
  const response = await githubRequest(token, API + '/graphql', {
    method: 'POST',
    body: {
      query: 'mutation RevertPullRequest($pullRequestId: ID!) { revertPullRequest(input: { pullRequestId: $pullRequestId }) { revertPullRequest { number url title } } }',
      variables: { pullRequestId: pr.node_id }
    }
  }, fetchImpl);
  const revert = response?.data?.revertPullRequest?.revertPullRequest;
  if (!Number.isInteger(revert?.number) || typeof revert?.url !== 'string') {
    const errors = Array.isArray(response?.errors) ? response.errors.map(item => String(item.message || '')).join('; ').slice(0, 240) : '';
    throw new Error('GitHub did not confirm creation of a rollback PR.' + (errors ? ' ' + errors : ''));
  }
  return {
    message: 'Rollback PR opened for owner review; no branch was merged automatically.',
    pullRequest: { number: revert.number, url: revert.url, title: revert.title, base: BASE_BRANCH, reverts: number }
  };
}
