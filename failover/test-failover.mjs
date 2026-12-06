import assert from 'node:assert/strict';
const ttl = 15000; let now = 0; let lease = null; const nodes = [{ id: 'host-1', priority: 1, alive: true, logins: 0 }, { id: 'host-2', priority: 2, alive: true, logins: 0 }, { id: 'host-3', priority: 3, alive: true, logins: 0 }];
const tick = ms => { now += ms; if (lease && lease.expiresAt <= now) lease = null; };
const elect = () => { if (lease) return; const node = nodes.filter(item => item.alive).sort((a, b) => a.priority - b.priority)[0]; if (node) { lease = { host: node.id, expiresAt: now + ttl }; node.logins += 1; } };
elect(); assert.equal(lease.host, 'host-1'); tick(5000); lease.expiresAt = now + ttl; nodes[0].alive = false; tick(ttl); elect(); assert.equal(lease.host, 'host-2'); assert.equal(nodes.reduce((sum, node) => sum + node.logins, 0), 2); elect(); assert.equal(nodes.reduce((sum, node) => sum + node.logins, 0), 2); console.log('PASS: priority failover completed without duplicate active logins.');
