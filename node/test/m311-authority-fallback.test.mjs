import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeAuthorityPolicyRevision, normalizeDefaultConstraintAuthority } from '../adapter/host-plugin.js';

const wire = {
  sessionId: 'session-cb7f7ddd-da70-4f9d-9d06-cefb763628ef',
  teamId: 'ws-8d999df9876a45c8af9c3fd2',
  role: 'leader',
  authorizable: true,
  authoritySeq: 12,
  leaderEpoch: 7,
  leaderMode: 'normal',
  leaderModeValid: true,
  toolPolicyRevision: 9,
};

const invalidRevision = { code: 'AUTHORITY_INVALID' };

test('m311 fallback accepts toolPolicyRevision only when primary policyRevision is missing', () => {
  const expected = { valid: true, authoritySeq: 12, leaderEpoch: 7, leaderMode: 'normal', policyRevision: '9' };
  assert.deepEqual(normalizeDefaultConstraintAuthority(wire), expected);
  for (const policyRevision of [undefined, null, '']) {
    assert.deepEqual(normalizeDefaultConstraintAuthority({ ...wire, policyRevision }), expected);
    assert.deepEqual(normalizeDefaultConstraintAuthority({ ...wire, policyRevision, toolPolicyRevision: '4' }), { ...expected, policyRevision: '4' });
    assert.deepEqual(normalizeDefaultConstraintAuthority({ ...wire, policyRevision, toolPolicyRevision: 0 }), { ...expected, policyRevision: '0' });
  }
});

test('m311 invalid primary policyRevision never falls back to a valid numeric or string toolPolicyRevision', () => {
  const invalidPrimaries = [-1, 1.5, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NaN, {}, [], true, false, 'x'.repeat(129), 9n, Number.MAX_SAFE_INTEGER + 1];
  for (const policyRevision of invalidPrimaries) {
    for (const toolPolicyRevision of [9, '9', 0, Number.MAX_SAFE_INTEGER]) {
      assert.throws(() => normalizeDefaultConstraintAuthority({ ...wire, policyRevision, toolPolicyRevision }), invalidRevision, `primary=${String(policyRevision)} fallback=${String(toolPolicyRevision)}`);
    }
  }
});

test('m311 missing primary with invalid toolPolicyRevision stays rejected', () => {
  const invalidFallbacks = [undefined, null, '', -1, 1.5, Number.POSITIVE_INFINITY, Number.NaN, {}, [], true, false, 'x'.repeat(129), 9n, Number.MAX_SAFE_INTEGER + 1, 1e21];
  for (const policyRevision of [undefined, null, '']) {
    for (const toolPolicyRevision of invalidFallbacks) {
      assert.throws(() => normalizeDefaultConstraintAuthority({ ...wire, policyRevision, toolPolicyRevision }), invalidRevision, `primary=${String(policyRevision)} fallback=${String(toolPolicyRevision)}`);
    }
  }
});

test('m311 present valid primary policyRevision wins over toolPolicyRevision', () => {
  const expected = { valid: true, authoritySeq: 12, leaderEpoch: 7, leaderMode: 'normal' };
  assert.deepEqual(normalizeDefaultConstraintAuthority({ ...wire, policyRevision: 'policy-r9', toolPolicyRevision: 4 }), { ...expected, policyRevision: 'policy-r9' });
  assert.deepEqual(normalizeDefaultConstraintAuthority({ ...wire, policyRevision: ' policy-r9 ', toolPolicyRevision: 4 }), { ...expected, policyRevision: ' policy-r9 ' });
  assert.deepEqual(normalizeDefaultConstraintAuthority({ ...wire, policyRevision: 'policy-r9', toolPolicyRevision: { invalid: true } }), { ...expected, policyRevision: 'policy-r9' });
  assert.deepEqual(normalizeDefaultConstraintAuthority({ ...wire, policyRevision: 7, toolPolicyRevision: 4 }), { ...expected, policyRevision: '7' });
  assert.deepEqual(normalizeDefaultConstraintAuthority({ ...wire, policyRevision: 0, toolPolicyRevision: 9 }), { ...expected, policyRevision: '0' });
  assert.deepEqual(normalizeDefaultConstraintAuthority({ ...wire, policyRevision: '', toolPolicyRevision: '4' }), { ...expected, policyRevision: '4' });
  assert.deepEqual(normalizeDefaultConstraintAuthority({ ...wire, policyRevision: Number.MAX_SAFE_INTEGER, toolPolicyRevision: 4 }), { ...expected, policyRevision: '9007199254740991' });
});

test('m311 policy revision normalizer accepts non-negative safe integers and bounded original strings only', () => {
  assert.equal(normalizeAuthorityPolicyRevision(0), '0');
  assert.equal(normalizeAuthorityPolicyRevision(9), '9');
  assert.equal(normalizeAuthorityPolicyRevision(Number.MAX_SAFE_INTEGER), '9007199254740991');
  assert.equal(normalizeAuthorityPolicyRevision('policy-r9'), 'policy-r9');
  assert.equal(normalizeAuthorityPolicyRevision(' policy-r9 '), ' policy-r9 ');
  assert.equal(normalizeAuthorityPolicyRevision('x'.repeat(128)), 'x'.repeat(128));
  for (const invalid of [-1, 1.5, -0.5, Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER + 1, Number.MAX_SAFE_INTEGER + 2, 1e21, Number.MAX_VALUE, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NaN, 9n, '', 'x'.repeat(129), null, undefined, {}, [], true, false]) {
    assert.equal(normalizeAuthorityPolicyRevision(invalid), null, `revision=${String(invalid)}`);
  }
});

test('m311 unsafe numeric revisions are rejected in both primary and fallback positions', () => {
  for (const unsafe of [Number.MAX_SAFE_INTEGER + 1, Number.MAX_SAFE_INTEGER + 2, 1e21]) {
    assert.throws(() => normalizeDefaultConstraintAuthority({ ...wire, policyRevision: unsafe, toolPolicyRevision: 9 }), invalidRevision);
    assert.throws(() => normalizeDefaultConstraintAuthority({ ...wire, policyRevision: undefined, toolPolicyRevision: unsafe }), invalidRevision);
  }
});
