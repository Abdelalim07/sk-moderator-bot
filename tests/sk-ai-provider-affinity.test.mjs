import test from 'node:test';
import assert from 'node:assert/strict';
import { getProviderTaskAffinity } from '../src/ai/providers.mjs';

test('provider affinity is deterministic by task class and neutral for unknown tasks', () => {
  assert.deepEqual(getProviderTaskAffinity('technical'), { groq: 0.66, cloudflare: 0.50 });
  assert.deepEqual(getProviderTaskAffinity('administration'), { groq: 0.66, cloudflare: 0.50 });
  assert.deepEqual(getProviderTaskAffinity('casual'), { groq: 0.48, cloudflare: 0.62 });
  assert.deepEqual(getProviderTaskAffinity('research'), { groq: 0.58, cloudflare: 0.58 });
  assert.deepEqual(getProviderTaskAffinity('unknown'), { groq: 0.5, cloudflare: 0.5 });
});
