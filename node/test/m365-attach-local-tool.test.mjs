import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAttachLocalToolDefinition, executeAttachLocalFile, ATTACH_LOCAL_TOOL_NAME } from '../adapter/attach-local-tool.js';

test('m365 dmt_attach_local_file uploads a local file to the target task through Host attachments API', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-attach-tool-'));
  const file = path.join(dir, 'report.md');
  fs.writeFileSync(file, '# report\nhello', 'utf8');
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return { ok: true, status: 200, async json() { return { attachmentId: 'att-1', taskId: 'm12', name: 'report.md', mime: 'text/markdown', size: 15, tags: [], status: 'ready', version: 1, sha256: 'abc' }; } };
  };
  const result = await executeAttachLocalFile({
    args: { taskId: 'm12', path: file, tags: ['交付'] }, sessionId: 's-leader',
    binding: { managed: true, teamId: 'team-a', role: 'leader' }, baseUrl: 'http://127.0.0.1:59821', ownerToken: 'owner-secret', fetchImpl, now: () => 1234,
  });
  assert.equal(result.ok, true);
  assert.equal(result.tool, ATTACH_LOCAL_TOOL_NAME);
  assert.equal(result.attachmentId, 'att-1');
  assert.equal(result.taskId, 'm12');
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/v1\/teams\/team-a\/attachments\?commandId=attach-/);
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers.authorization, 'Bearer owner-secret');
  assert.equal(calls[0].init.headers['x-moss-owner-session-id'], 's-leader');
  assert.equal(calls[0].body.operation, 'upload');
  assert.equal(calls[0].body.taskId, 'm12');
  assert.equal(calls[0].body.name, 'report.md');
  assert.equal(calls[0].body.mime, 'text/markdown');
  assert.equal(calls[0].body.size, 14);
  assert.equal(Buffer.from(calls[0].body.contentBase64, 'base64').toString('utf8'), '# report\nhello');
  assert.deepEqual(calls[0].body.tags, ['交付']);
  assert.equal(calls[0].body.allowNewTags, true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('m365 dmt_attach_local_file validates caller, taskId, path and Host errors', async () => {
  const base = { args: { taskId: 'm12', path: 'relative.md' }, sessionId: 's-leader', binding: { managed: true, teamId: 'team-a', role: 'leader' }, baseUrl: 'http://127.0.0.1:59821', ownerToken: 'owner-secret', fetchImpl: async () => { throw new Error('should not fetch'); } };
  assert.equal((await executeAttachLocalFile({ ...base, binding: { managed: true, teamId: 'team-a', role: 'developer' } })).error.code, 'leader_required');
  assert.equal((await executeAttachLocalFile({ ...base, args: { path: 'relative.md' } })).error.code, 'invalid_task_id');
  assert.equal((await executeAttachLocalFile({ ...base, args: { taskId: 'm12', path: 'relative.md' } })).error.code, 'invalid_path');
  assert.equal((await executeAttachLocalFile({ ...base, args: { taskId: 'm12', path: path.join(os.tmpdir(), 'missing-' + Date.now() + '.md') } })).error.code, 'file_not_found');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-attach-err-'));
  const file = path.join(dir, 'a.txt');
  fs.writeFileSync(file, 'x', 'utf8');
  assert.equal((await executeAttachLocalFile({ ...base, args: { taskId: 'm12', path: file }, ownerToken: '' })).error.code, 'owner_token_unavailable');
  const denied = await executeAttachLocalFile({ ...base, args: { taskId: 'm12', path: file }, fetchImpl: async () => ({ ok: false, status: 403, async json() { return { error: { code: 'forbidden', message: 'actor required' } }; } }) });
  assert.equal(denied.ok, false);
  assert.equal(denied.error.code, 'forbidden');
  fs.rmSync(dir, { recursive: true, force: true });
  const definition = createAttachLocalToolDefinition({ execute: async () => ({ ok: true }) });
  assert.equal(definition.name, ATTACH_LOCAL_TOOL_NAME);
  assert.deepEqual(definition.parameters.required, ['taskId', 'path']);
});
