import { randomUUID } from "node:crypto";
import { redisCommand } from "./redis-rest.mjs";

const RENEW_SCRIPT = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end";
const RELEASE_SCRIPT = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

function positiveInteger(value, fallback, minimum, maximum) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= minimum && parsed <= maximum ? parsed : fallback;
}

export class FailoverCoordinator {
  constructor({
    hostId = process.env.HOST_ID || process.env.HOSTNAME || "sk-host",
    priority = positiveInteger(process.env.NODE_PRIORITY, 1, 1, 100),
    leaseMs = positiveInteger(process.env.FAILOVER_LEASE_MS, 45000, 15000, 180000),
    heartbeatMs = positiveInteger(process.env.FAILOVER_HEARTBEAT_MS, 15000, 5000, 60000),
    pollMs = positiveInteger(process.env.FAILOVER_POLL_MS, 25000, 10000, 120000),
    leaseKey = process.env.FAILOVER_LEASE_KEY || "sk-moderator:gateway:leader:v1",
    command = redisCommand,
    onAcquire,
    onRelease,
    onState,
  } = {}) {
    if (!hostId || typeof hostId !== "string") throw new TypeError("HOST_ID must be a non-empty string.");
    if (heartbeatMs >= leaseMs) throw new RangeError("FAILOVER_HEARTBEAT_MS must be shorter than FAILOVER_LEASE_MS.");
    this.hostId = hostId;
    this.priority = priority;
    this.leaseMs = leaseMs;
    this.heartbeatMs = heartbeatMs;
    this.pollMs = pollMs;
    this.leaseKey = leaseKey;
    this.command = command;
    this.onAcquire = onAcquire;
    this.onRelease = onRelease;
    this.onState = onState;
    this.ownerValue = `${hostId}:${randomUUID()}`;
    this.isLeader = false;
    this.running = false;
    this.busy = false;
    this.timer = null;
    this.nextElectionAt = Date.now() + Math.max(0, priority - 1) * 750;
    this.pauseUntil = 0;
    this.status = {
      nodeId: hostId,
      priority,
      role: "standby",
      isLeader: false,
      leaseOwner: null,
      leaseTtlMs: leaseMs,
      heartbeatMs,
      pollMs,
      lastCheckedAt: null,
      lastTransition: "initializing",
      lastError: null,
    };
  }

  publish(patch = {}) {
    this.status = {
      ...this.status,
      ...patch,
      nodeId: this.hostId,
      priority: this.priority,
      role: this.isLeader ? "active" : "standby",
      isLeader: this.isLeader,
      lastCheckedAt: new Date().toISOString(),
    };
    try { this.onState?.({ ...this.status }); } catch {}
  }

  schedule(delayMs) {
    if (!this.running) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => { void this.cycle(); }, Math.max(100, delayMs));
    this.timer.unref?.();
  }

  async start() {
    if (this.running) return this.status;
    this.running = true;
    await this.cycle();
    return this.status;
  }

  async cycle() {
    if (!this.running || this.busy) return;
    this.busy = true;
    let nextDelay = this.pollMs;
    try {
      if (this.isLeader) {
        const renewed = await this.command(
          "EVAL", RENEW_SCRIPT, "1", this.leaseKey, this.ownerValue, String(this.leaseMs),
        );
        if (Number(renewed) !== 1) {
          await this.loseLeadership("lease-lost");
          return;
        }
        this.publish({ leaseOwner: this.hostId, lastTransition: "lease-renewed", lastError: null });
        nextDelay = this.heartbeatMs;
      } else {
        const now = Date.now();
        if (now < this.pauseUntil) {
          nextDelay = Math.max(1000, this.pauseUntil - now);
        } else if (now < this.nextElectionAt) {
          nextDelay = this.nextElectionAt - now;
        } else {
          const currentOwner = await this.command("GET", this.leaseKey);
          if (currentOwner) {
            this.publish({
              leaseOwner: String(currentOwner).split(":")[0],
              lastTransition: "standby",
              lastError: null,
            });
          } else {
            const result = await this.command(
              "SET", this.leaseKey, this.ownerValue, "NX", "PX", String(this.leaseMs),
            );
            if (result === "OK") {
              this.isLeader = true;
              this.publish({ leaseOwner: this.hostId, lastTransition: "lease-acquired", lastError: null });
              try {
                await this.onAcquire?.();
              } catch (error) {
                await this.loseLeadership("bot-login-failed", error);
              }
              nextDelay = this.isLeader ? this.heartbeatMs : this.pollMs;
            } else {
              this.publish({ leaseOwner: null, lastTransition: "election-race" });
              this.nextElectionAt = Date.now() + Math.max(750, this.priority * 1000);
              nextDelay = this.pollMs + Math.min(5000, this.priority * 250);
            }
          }
        }
      }
    } catch (error) {
      if (this.isLeader) await this.loseLeadership("redis-unavailable", error);
      else this.publish({ lastError: error?.message || "Shared Redis unavailable." });
      nextDelay = this.pollMs;
    } finally {
      this.busy = false;
      this.schedule(nextDelay);
    }
  }

  async loseLeadership(reason, error = null) {
    const ownedLease = this.isLeader;
    this.isLeader = false;
    if (ownedLease) {
      try { await this.onRelease?.(reason); } catch {}
      try {
        await this.command("EVAL", RELEASE_SCRIPT, "1", this.leaseKey, this.ownerValue);
      } catch {}
      this.ownerValue = `${this.hostId}:${randomUUID()}`;
    }
    this.publish({
      leaseOwner: null,
      lastTransition: reason,
      lastError: error?.message || null,
    });
  }

  async yield() {
    if (!this.isLeader || !this.running) return false;
    clearTimeout(this.timer);
    await this.loseLeadership("manual-handoff");
    // Keep this preferred node from immediately reclaiming the lease it just yielded.
    this.pauseUntil = Date.now() + 180000;
    this.schedule(this.pollMs);
    return true;
  }

  async stop() {
    this.running = false;
    clearTimeout(this.timer);
    if (this.isLeader) await this.loseLeadership("shutdown");
  }
}

export { RENEW_SCRIPT, RELEASE_SCRIPT };
