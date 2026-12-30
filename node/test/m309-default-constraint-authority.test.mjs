import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeAuthorityPolicyRevision, normalizeDefaultConstraintAuthority } from '../adapter/host-plugin.js';

const wire = {
  sessionId: 'session-cb7f7ddd-da70-4f9d-9d06-cefb763628ef',
  teamId: 'ws-8d999df9876a45c8af9c3fd2',
  role: 'leader',
  initialized: true,
  authorizable: true,
  code: 'authorizable',
  flags: [],
  authoritySeq: 676,
  leaderEpoch: 671,
  leaderMode: 'normal',
  leaderModeValid: true,
  leaderModeRevision: 9,
  toolPolicyRevision: 9,
};

test('default constraint authority accepts the real harness numeric toolPolicyRevision without widening validity checks', () => {
  assert.deepEqual(normalizeDefaultConstraintAuthority(wire), { valid: true, authoritySeq: 676, leaderEpoch: 671, leaderMode: 'normal', policyRevision: '9' });
  assert.equal(normalizeAuthorityPolicyRevision(0), '0');
  assert.equal(normalizeAuthorityPolicyRevision(42), '42');
  assert.equal(normalizeAuthorityPolicyRevision('policy-r9'), 'policy-r9');
  assert.equal(normalizeAuthorityPolicyRevision(''), null);
  assert.equal(normalizeAuthorityPolicyRevision('x'.repeat(129)), null);
  assert.equal(normalizeAuthorityPolicyRevision(-1), null);
  assert.equal(normalizeAuthorityPolicyRevision(1.5), null);
  assert.equal(normalizeAuthorityPolicyRevision(Number.POSITIVE_INFINITY), null);
  assert.equal(normalizeAuthorityPolicyRevision(null), null);
  assert.equal(normalizeAuthorityPolicyRevision(undefined), null);
});

test('explicit string policyRevision remains authoritative and numeric toolPolicyRevision fallback is normalized', () => {
  assert.equal(normalizeDefaultConstraintAuthority({ ...wire, policyRevision: 'policy-r9' }).policyRevision, 'policy-r9');
  assert.equal(normalizeDefaultConstraintAuthority({ ...wire, policyRevision: 'policy-r9', toolPolicyRevision: 4 }).policyRevision, 'policy-r9');
  assert.equal(normalizeDefaultConstraintAuthority({ ...wire, policyRevision: 7, toolPolicyRevision: 4 }).policyRevision, '7');
  assert.equal(normalizeDefaultConstraintAuthority({ ...wire, policyRevision: 0 }).policyRevision, '0');
  assert.equal(normalizeDefaultConstraintAuthority({ ...wire, toolPolicyRevision: '4' }).policyRevision, '4');
  assert.equal(normalizeDefaultConstraintAuthority({ ...wire, policyRevision: '', toolPolicyRevision: 11 }).policyRevision, '11');
  for (const [policyRevision, toolPolicyRevision] of [[undefined, undefined], [null, null], ['', ''], [-1, -2], [1.5, NaN], ['x'.repeat(129), '']]) {
    assert.throws(() => normalizeDefaultConstraintAuthority({ ...wire, policyRevision, toolPolicyRevision }), { code: 'AUTHORITY_INVALID' });
  }
});

test('authority failure and incomplete snapshot remain fail-closed', () => {
  for (const raw of [null, undefined, 'x', [], { ...wire, authorizable: false }]) assert.throws(() => normalizeDefaultConstraintAuthority(raw), { code: 'AUTHORITY_INVALID' });
  for (const patch of [{ authoritySeq: 1.2 }, { authoritySeq: '676' }, { authoritySeq: undefined }, { leaderEpoch: 1.2 }, { leaderEpoch: '671' }, { leaderEpoch: undefined }, { leaderMode: 'dictator' }, { leaderMode: undefined }, { leaderModeValid: false }]) assert.throws(() => normalizeDefaultConstraintAuthority({ ...wire, ...patch }), { code: 'AUTHORITY_INVALID' });
});
