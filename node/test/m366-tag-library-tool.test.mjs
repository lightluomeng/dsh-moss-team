import test from 'node:test';
import assert from 'node:assert/strict';
import { executeTagLibraryTool, TAG_LIBRARY_TOOL_NAME, BUILTIN_TAG_LABELS } from '../adapter/tag-library-tool.js';

function world(initialValue = '评审') {
  const calls = [];
  let value = initialValue;
  let revision = 3;
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? 'GET', body: init.body ? JSON.parse(String(init.body)) : null, headers: init.headers });
    const json = (payload, status = 200) => new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });
    if (String(url).endsWith('/settings/config') && (init.method ?? 'GET') === 'GET') {
      return json({ revision, fields: [{ key: 'attachments.tagLibrary', value }] });
    }
    if (String(url).endsWith('/settings/config') && init.method === 'POST') {
      const body = JSON.parse(String(init.body));
      if (body.expectedRevision !== revision) return json({ error: { code: 'revision_conflict', message: 'conflict' } }, 409);
      value = String(body.patch['attachments.tagLibrary'] ?? '');
      revision += 1;
      return json({ ok: true, revision, changedFields: ['attachments.tagLibrary'] });
    }
    if (String(url).endsWith('/settings/runtime')) return json({ leaderEpoch: 2 });
    return json({ error: { code: 'not_found' } }, 404);
  };
  return { calls, fetchImpl, get value() { return value; }, get revision() { return revision; } };
}

const binding = { managed: true, teamId: 'team-a', role: 'leader' };

test('m366 leader tag library tool lists, adds, renames and removes custom tags through team settings config', async () => {
  assert.equal(TAG_LIBRARY_TOOL_NAME, 'dmt_attachment_tag_library');
  const w = world('评审');
  const base = { sessionId: 'sid-leader', binding, baseUrl: 'http://127.0.0.1:59821', ownerToken: 'owner-token', fetchImpl: w.fetchImpl };
  const listed = await executeTagLibraryTool({ ...base, args: { action: 'list' } });
  assert.equal(listed.ok, true);
  assert.deepEqual(listed.builtins, [...BUILTIN_TAG_LABELS]);
  assert.deepEqual(listed.custom, ['评审']);

  const added = await executeTagLibraryTool({ ...base, args: { action: 'add', tag: '紧急' } });
  assert.equal(added.ok, true);
  assert.deepEqual(added.custom, ['评审', '紧急']);
  assert.equal(w.value, '评审,紧急');
  const post = w.calls.find((call) => call.method === 'POST');
  assert.equal(post.body.expectedRevision, 3);
  assert.equal(post.body.expectedLeaderEpoch, 2);
  assert.equal(post.headers['x-moss-owner-session-id'], 'sid-leader');

  const renamed = await executeTagLibraryTool({ ...base, args: { action: 'rename', tag: '评审', newTag: '待评审' } });
  assert.equal(renamed.ok, true);
  assert.deepEqual(renamed.custom, ['待评审', '紧急']);
  assert.equal(w.value, '待评审,紧急');

  const removed = await executeTagLibraryTool({ ...base, args: { action: 'remove', tag: '紧急' } });
  assert.equal(removed.ok, true);
  assert.deepEqual(removed.custom, ['待评审']);
  assert.equal(w.value, '待评审');

  const rejectedBuiltin = await executeTagLibraryTool({ ...base, args: { action: 'remove', tag: '交付' } });
  assert.equal(rejectedBuiltin.ok, false);
  assert.equal(rejectedBuiltin.error.code, 'tag_builtin_readonly');
  const rejectedDuplicate = await executeTagLibraryTool({ ...base, args: { action: 'add', tag: '待评审' } });
  assert.equal(rejectedDuplicate.ok, false);
  assert.equal(rejectedDuplicate.error.code, 'tag_exists');
  const rejectedMember = await executeTagLibraryTool({ ...base, binding: { managed: true, teamId: 'team-a', role: 'member' }, args: { action: 'list' } });
  assert.equal(rejectedMember.ok, false);
  assert.equal(rejectedMember.error.code, 'leader_required');
});
