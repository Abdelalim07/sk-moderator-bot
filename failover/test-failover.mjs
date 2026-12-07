import assert from "node:assert/strict";
import { FailoverCoordinator, RENEW_SCRIPT, RELEASE_SCRIPT } from "../discord-bot/failover-coordinator.mjs";

class MemoryRedis {
  values = new Map();

  async command(command, ...args) {
    if (command === "GET") return this.values.get(args[0]) ?? null;
    if (command === "SET") {
      const [key, value, nx, px] = args;
      if (nx === "NX" && this.values.has(key)) return null;
      assert.equal(px, "PX");
      this.values.set(key, value);
      return "OK";
    }
    if (command === "EVAL") {
      const [script, , key, owner] = args;
      if (this.values.get(key) !== owner) return 0;
      if (script === RENEW_SCRIPT) return 1;
      if (script === RELEASE_SCRIPT) {
        this.values.delete(key);
        return 1;
      }
    }
    throw new Error(`Unsupported test Redis command: ${command}`);
  }
}

const redis = new MemoryRedis();
const logins = [];
const releases = [];
const options = {
  leaseMs: 15000,
  heartbeatMs: 5000,
  pollMs: 60000,
  command: (...args) => redis.command(...args),
  onAcquire: async () => { logins.push("connected"); },
  onRelease: async reason => { releases.push(reason); },
};
const primary = new FailoverCoordinator({ ...options, hostId: "railway-primary", priority: 1 });
const standby = new FailoverCoordinator({ ...options, hostId: "northflank-standby", priority: 2 });

standby.nextElectionAt = Date.now();
await primary.start();
await standby.start();
assert.equal(primary.isLeader, true, "the first host should acquire the lease");
assert.equal(standby.isLeader, false, "a standby must not log in while a lease exists");
assert.equal(logins.length, 1, "only one host may connect to Discord");

await primary.stop();
await standby.cycle();
assert.equal(standby.isLeader, true, "the standby should acquire the released lease");
assert.equal(logins.length, 2, "the standby should connect only after the primary releases the lease");
assert.deepEqual(releases, ["shutdown"]);

await standby.stop();
console.log("PASS: shared lease elects one active Gateway and hands over after release.");
