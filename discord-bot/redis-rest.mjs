const endpoint = () => String(process.env.REDIS_REST_URL || "").trim().replace(/\/+$/u, "");
const token = () => String(process.env.REDIS_REST_TOKEN || "").trim();

export function redisConfigured() {
  return Boolean(endpoint() && token());
}

export async function redisCommand(...command) {
  const url = endpoint();
  const bearer = token();
  if (!url || !bearer) throw new Error("Shared Redis is not configured. Set REDIS_REST_URL and REDIS_REST_TOKEN.");
  const response = await fetch(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${bearer}`,
      "content-type": "application/json",
      accept: "application/json",
    },
    body: JSON.stringify(command),
    signal: AbortSignal.timeout(4000),
  });
  if (!response.ok) throw new Error(`Shared Redis returned HTTP ${response.status}.`);
  const payload = await response.json();
  if (payload?.error) throw new Error(String(payload.error));
  return payload?.result ?? null;
}

export async function readSharedState(key = process.env.FAILOVER_STATE_KEY || "sk-moderator:state:v1") {
  const value = await redisCommand("GET", key);
  if (!value) return null;
  if (typeof value === "object") return value;
  try {
    return JSON.parse(String(value));
  } catch {
    throw new Error("Shared Redis state is not valid JSON.");
  }
}

export async function writeSharedState(state, key = process.env.FAILOVER_STATE_KEY || "sk-moderator:state:v1") {
  await redisCommand("SET", key, JSON.stringify(state));
}
