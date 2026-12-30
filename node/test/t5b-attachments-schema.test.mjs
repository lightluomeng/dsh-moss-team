import test from 'node:test';
import assert from 'node:assert/strict';
import { validateHostAttachmentsProjection, attachmentsUnavailableWarningFor, HOST_ATTACHMENTS_UNAVAILABLE_WARNING } from '../adapter/host-plugin.js';

const valid = () => ({ available: true, complete: true, attachedCount: 1, items: [{ attachmentId: 'att-1', taskId: 'm1', name: 'plan.md', mime: 'text/markdown', size: 12, version: 1, status: 'ready' }] });

test('T5b strict attachment schema accepts only complete typed available ready items and never falls back to partial counts', () => {
  const ok = validateHostAttachmentsProjection(valid());
  assert.equal(ok.ok, true);
  assert.equal(ok.warning, null);
  assert.equal(ok.value.attachedCount, 1);
  assert.equal(ok.value.items[0].status, 'ready');
  const bad = [
    null, [], {}, { ...valid(), available: false }, { ...valid(), available: 'true' },
    { ...valid(), complete: false }, { ...valid(), complete: 'true' },
    { ...valid(), attachedCount: 1.5 }, { ...valid(), attachedCount: '1' },
    { ...valid(), attachedCount: 0 }, { ...valid(), attachedCount: -1 },
    { ...valid(), items: 'bad' }, { ...valid(), attachedCount: 2 },
    { ...valid(), items: [null] }, { ...valid(), items: [{ ...valid().items[0], attachmentId: '' }] },
    { ...valid(), items: [{ ...valid().items[0], taskId: 1 }] }, { ...valid(), items: [{ ...valid().items[0], name: '' }] },
    { ...valid(), items: [{ ...valid().items[0], mime: null }] }, { ...valid(), items: [{ ...valid().items[0], size: -1 }] },
    { ...valid(), items: [{ ...valid().items[0], size: '12' }] }, { ...valid(), items: [{ ...valid().items[0], version: 1.2 }] },
    { ...valid(), items: [{ ...valid().items[0], status: 'uploading' }] }, { ...valid(), items: [{ ...valid().items[0], status: 'deleted' }] },
  ];
  for (const candidate of bad) {
    const checked = validateHostAttachmentsProjection(candidate);
    assert.equal(checked.ok, false);
    assert.equal(checked.value, null, 'malformed projection must not publish partial/zero/empty fallback');
    assert.equal(checked.available, false);
    assert.equal(typeof checked.reasonCode, 'string');
    assert.equal(checked.warning, HOST_ATTACHMENTS_UNAVAILABLE_WARNING);
  }
});

test('T5b attachment unavailable warning is fixed and emitted only for leader turn-end evaluation', () => {
  assert.equal(attachmentsUnavailableWarningFor('leader', 'turn/end'), HOST_ATTACHMENTS_UNAVAILABLE_WARNING);
  for (const args of [['leader', 'agent/pre-step'], ['member', 'turn/end'], ['reviewer', 'turn/end'], ['leader', 'compaction/end'], [null, 'turn/end']]) {
    assert.equal(attachmentsUnavailableWarningFor(...args), null);
  }
});
