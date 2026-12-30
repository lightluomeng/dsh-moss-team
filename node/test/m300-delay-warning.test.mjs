import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { delayWarningsOf, DELAY_WARNING_CODES } from '../adapter/legacy-ui-bff.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const nodeDir = path.resolve(here, '..');

test('m300 delayWarningsOf keeps only delayed-timer inconsistencies and never invents warnings', () => {
  assert.deepEqual([...DELAY_WARNING_CODES].sort(), ['delayed_timer_inactive', 'delayed_timer_mismatch', 'delayed_without_timer', 'timer_without_delayed_task']);
  assert.deepEqual(delayWarningsOf(null), []);
  assert.deepEqual(delayWarningsOf({}), []);
  assert.deepEqual(delayWarningsOf({ inconsistencies: [{ code: 'owner-presence', nodeId: 'm1', message: 'x' }] }), []);
  const warnings = delayWarningsOf({
    inconsistencies: [
      { code: 'delayed_without_timer', nodeId: 'm1', message: 'delayed_without_timer:m1: 任务「A」延迟到 …，但对应的定时提醒没有注册' },
      { code: 'stray-container', nodeId: 'm2', message: 'stray-container:m2: …' },
      { code: 'timer_without_delayed_task', nodeId: null, message: 'timer_without_delayed_task:m9: 定时提醒 …' },
      { code: 'delayed_timer_inactive', nodeId: 'm3' },
    ],
  });
  assert.equal(warnings.length, 3);
  assert.deepEqual(warnings[0], { code: 'delayed_without_timer', nodeId: 'm1', message: 'delayed_without_timer:m1: 任务「A」延迟到 …，但对应的定时提醒没有注册' });
  assert.deepEqual(warnings[1], { code: 'timer_without_delayed_task', nodeId: null, message: 'timer_without_delayed_task:m9: 定时提醒 …' });
  assert.deepEqual(warnings[2], { code: 'delayed_timer_inactive', nodeId: 'm3', message: '' });
});

test('m300 delay warning: summary route asks the Host board-maintain check and forwards its delay findings', () => {
  const source = fs.readFileSync(path.join(nodeDir, 'adapter', 'legacy-ui-bff.js'), 'utf8');
  assert.equal(source.includes("callTool(context, 'dmt_board_maintain', { dryRun: true })"), true);
  assert.equal(source.includes('payload.delayWarnings = delayWarnings'), true);
});

test('m300 delay warning: vendored task panel renders a banner only when summary carries delayWarnings', () => {
  const product = fs.readFileSync(path.join(nodeDir, 'dsh-ui', 'legacy-client.js'), 'utf8');
  const manifest = JSON.parse(fs.readFileSync(path.join(nodeDir, 'dsh-ui', 'copy-patches.json'), 'utf8'));
  assert.equal(manifest.patchedSha256, crypto.createHash('sha256').update(Buffer.from(product, 'utf8')).digest('hex'));
  const patch = manifest.patches.find(item => item.id === 'm300-delay-warning');
  assert.ok(patch, 'm300 patch entry must exist');
  assert.equal(patch.textOnly, false);
  assert.equal(patch.edits.length, 5);
  for (const marker of [
    'function delayWarningTextOf(item)',
    'discussionBusy = null, delayWarnings = null }) {',
    'delayWarnings: state.data?.delayWarnings ?? null })',
    'Array.isArray(delayWarnings) && delayWarnings.length > 0 ? h(',
    '"data-moss-delay-warning": true',
    '个延迟任务的定时提醒未生效，到点不会自动回来处理',
    '"data-moss-delay-warning-item": item.nodeId ?? ""',
    'style: styles.delayWarningItem',
  ]) assert.equal(product.includes(marker), true, 'missing delay warning marker: ' + marker);
  const unified = fs.readFileSync(path.join(nodeDir, 'client-unified.js'), 'utf8');
  for (const marker of ['data-moss-delay-warning', 'delayWarningTextOf', 'delayWarnings: state.data?.delayWarnings ?? null']) {
    assert.equal(unified.includes(marker), true, 'unified client missing: ' + marker);
  }
});
