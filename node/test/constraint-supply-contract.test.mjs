import test from 'node:test';
import assert from 'node:assert/strict';
import { MossHttpClient, CONSTRAINT_SUPPLY_MAX_RESPONSE_BYTES, CONSTRAINT_SUPPLY_MAX_DOCUMENT_BYTES } from '../adapter/http-client.js';

test('MossHttpClient.constraintSupply accepts a valid >1MiB wrapped rule set response within the unified supply limits', async () => {
  assert.equal(CONSTRAINT_SUPPLY_MAX_DOCUMENT_BYTES, 1_500_000);
  assert.ok(CONSTRAINT_SUPPLY_MAX_RESPONSE_BYTES >= CONSTRAINT_SUPPLY_MAX_DOCUMENT_BYTES * 2);
  const padding = 'x'.repeat(1_200_000);
  const payload = { sessionId: 's-large', teamId: 'team-a', ruleSetDocument: { notes: padding }, constraintCapabilities: { ports: [] } };
  let seenUrl = null;
  const client = new MossHttpClient({
    baseUrl: 'http://127.0.0.1:1', adapterToken: 'test-token',
    fetchImpl: async (url) => { seenUrl = String(url); return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } }); },
  });
  const result = await client.constraintSupply('s-large');
  assert.match(seenUrl, /\/v1\/session\/s-large\/constraint-supply$/);
  assert.equal(result.ruleSetDocument.notes.length, 1_200_000);
  const ordinary = new MossHttpClient({ baseUrl: 'http://127.0.0.1:1', adapterToken: 'test-token', fetchImpl: async () => new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } }) });
  await assert.rejects(() => ordinary.requestJson('/v1/toxic'), (error) => error.code === 'response_too_large');
});
