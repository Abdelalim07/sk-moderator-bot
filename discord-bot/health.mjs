export function resolveReleaseCommitSha(env = process.env) {
  for (const key of ["SK_RELEASE_SHA", "GITHUB_SHA", "RAILWAY_GIT_COMMIT_SHA"]) {
    const value = String(env?.[key] || "").trim();
    if (/^[a-f0-9]{40}$/iu.test(value)) return value;
  }
  return null;
}
export function buildHealthResponse({ botState, startedAt, now = Date.now(), commitSha = null, aiState = null } = {}) {
  const ready = botState?.ready === true && botState?.status === 'online';
  const uptimeSeconds = Number.isFinite(Number(startedAt))
    ? Math.max(0, Math.round((now - Number(startedAt)) / 1000))
    : 0;
  return {
    // Liveness stays healthy while Discord is temporarily reconnecting; readiness is separate.
    statusCode: 200,
    readinessStatusCode: ready ? 200 : 503,
    body: {
      live: true,
      ready,
      bot: botState || { ready: false, status: 'unknown' },
      aiState: aiState || { enabled: false, status: 'disabled' },
      uptimeS: uptimeSeconds,
      commitSha: commitSha || null,
      railwayGitCommitSha: commitSha || null
    }
  };
}
