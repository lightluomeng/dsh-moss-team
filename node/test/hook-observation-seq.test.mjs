import test from 'node:test';
import assert from 'node:assert/strict';
import { HookForwarder } from '../adapter/hook-forwarder.js';
import { MossHttpError } from '../adapter/http-client.js';

test('observation retries with a bumped seq after a restart collides on the Host idempotency ledger', async () => {
  const calls = [];
  let rejected = false;
  const client = {
    async observeHook(envelope) {
      calls.push(envelope);
      if (!rejected) {
        rejected = true;
        throw new MossHttpError(409, { error: { code: 'idempotency_conflict', message: 'same seq different event', retryable: false } });
      }
      return { outcome: 'continue' };
    },
  };
  const forwarder = new HookForwarder({ client, adapterInstanceId: 'test' });
  const result = await forwarder.forwardObservation('session/event', { sessionId: 'sid-1', binding: { managed: true, teamId: 'team-a', role: 'leader' } });
  assert.equal(result.kind, 'ack');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].seq, 1);
  assert.ok(calls[1].seq > calls[0].seq);
  assert.equal(calls[0].session.sessionId, 'sid-1');
  assert.equal(calls[1].session.sessionId, 'sid-1');
  const next = await forwarder.forwardObservation('session/event', { sessionId: 'sid-1', binding: { managed: true, teamId: 'team-a', role: 'leader' } });
  assert.equal(next.kind, 'ack');
  assert.equal(calls[2].seq, calls[1].seq + 1);
});
