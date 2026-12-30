import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mapLegacyConstraintRules } from '../adapter/legacy-ui-bff.js';

const nodeDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const legacy = fs.readFileSync(path.join(nodeDir, 'dsh-ui', 'legacy-client.js'), 'utf8');
const hostPlugin = fs.readFileSync(path.join(nodeDir, 'adapter', 'host-plugin.js'), 'utf8');

test('m361.4 constraint rules UI shows checkpoint, condition and action, with per-action editable text', () => {
  assert.ok(legacy.includes('"data-moss-rule-spec": rule.ruleId'));
  assert.ok(legacy.includes('"data-moss-rule-field-label": "checkpoint"'));
  assert.ok(legacy.includes('"data-moss-rule-field-label": "condition"'));
  assert.ok(legacy.includes('"data-moss-rule-field-label": "action"'));
  assert.ok(legacy.includes('"data-moss-rule-checkpoint": rule.ruleId'));
  assert.ok(legacy.includes('"data-moss-rule-condition": rule.ruleId'));
  assert.ok(legacy.includes('"data-moss-rule-action-summary": rule.ruleId'));
  assert.ok(legacy.includes('"data-moss-rule-action-edit": rule.ruleId'));
  assert.ok(legacy.includes('"data-moss-rule-action-content": rule.ruleId'));
  assert.ok(legacy.includes('editingPrompt ? "收起" : "编辑"'));
  assert.ok(legacy.includes('[data-moss-rule-item]:hover [data-moss-rule-action-edit]'));
  assert.ok(legacy.includes('const [promptEditorRuleId, setPromptEditorRuleId] = React.useState(null);'));
  assert.ok(legacy.includes('"data-moss-rule-prompt-input": rule.ruleId'));
});

test('m361.4 BFF keeps rule checkpoint/condition and action label/content metadata', () => {
  const mapped = mapLegacyConstraintRules({
    available: true,
    rules: [{
      ruleId: 'r1', title: '规则一', trigger: 'turn/end', checkpointLabel: '轮次结束', conditionText: '任务板有待办但本轮未看板', description: '说明', enabled: true, enabledByDefault: true,
      actions: [{ actionId: 'remind', type: 'moss.prompt.inject', label: '立刻提示', content: true }],
    }],
  });
  assert.equal(mapped.rules[0].checkpointLabel, '轮次结束');
  assert.equal(mapped.rules[0].conditionText, '任务板有待办但本轮未看板');
  assert.equal(mapped.rules[0].actions[0].label, '立刻提示');
  assert.equal(mapped.rules[0].actions[0].content, true);
});

test('m361.4 user-aborted turns do not trigger turn/end constraints', () => {
  assert.ok(hostPlugin.includes('const isUserAbortedTurnEnd = (first, nativeEvent) =>'));
  assert.ok(hostPlugin.includes("kind !== 'aborted' && kind !== 'cancelled' && kind !== 'canceled'"));
  assert.ok(hostPlugin.includes("(typeof cause === 'string' ? cause : cause?.kind) === 'user'"));
  assert.ok(hostPlugin.includes('const userAbortedTurn = (hookName === \'turn/end\' || (nativeEvent && nativeEvent.type === \'turn/end\')) && isUserAbortedTurnEnd(first, nativeEvent);'));
  assert.ok(hostPlugin.includes('if (userAbortedTurn) return;'));
  assert.ok(hostPlugin.includes("if (!(hookName === 'turn/end' && userAbortedTurn)) await constraintHost.observe("));
  assert.ok(hostPlugin.includes("if (!(nativeEvent.type === 'turn/end' && userAbortedTurn)) await constraintHost.observe("));
});

test('m361.4 settings panel uses the discussion-board visual system', () => {
  assert.ok(legacy.includes('const MOSS_SETTINGS_CSS = '));
  assert.ok(legacy.includes('+ MOSS_SETTINGS_CSS'));
  assert.ok(legacy.includes('[data-moss-settings-overlay]{inset:8px!important;border-radius:12px!important'));
  assert.ok(legacy.includes('[data-moss-settings-header]{padding:14px 18px!important'));
  assert.ok(legacy.includes('[data-moss-config-group]{border:1px solid color-mix(in srgb,currentColor 11%,transparent)!important;border-radius:10px!important'));
  assert.ok(legacy.includes('[data-moss-config-save]{background:#7C3AED!important'));
  assert.ok(legacy.includes('[data-moss-rule-item]{border:1px solid color-mix(in srgb,currentColor 11%,transparent)!important;border-radius:10px!important'));
  assert.ok(legacy.includes('"data-moss-config-root": true'));
});

test('m365 settings groups are collapsible by default and inherited-default notes are not repeated per field', () => {
  assert.ok(legacy.includes('h("details", { key: group.id, "data-moss-config-group": group.id'));
  assert.ok(legacy.includes('h("summary", { "data-moss-config-summary": group.id'));
  assert.ok(legacy.includes('h("details", { "data-moss-config-group": "constraintRules"'));
  assert.ok(legacy.includes('h("summary", { "data-moss-config-summary": "constraintRules"'));
  assert.ok(legacy.includes('[data-moss-config-group] > summary::after'));
  assert.ok(legacy.includes('[data-moss-config-group][open] > summary > h3'));
  assert.equal(legacy.includes('note: inheritedNoteOf(draft, `numbers.${field.key}`'), false);
  assert.equal(legacy.includes('note: inheritedNoteOf(draft, `bools.${field.key}`) }'), false);
  assert.equal(legacy.includes('note: field.allowEmpty === true ? inheritedNoteOf(draft, `texts.${field.key}`'), false);
  assert.ok(legacy.includes('(ttlItem || otherPlainNumbers.length) ? { id: "thresholds", title: "阈值"'));
  assert.ok(legacy.includes('...(ttlItem ? [ttlItem] : [])'));
  assert.equal(legacy.includes('id: "cooperativeMode", title: "协同模式 / 阈值"'), false);
  assert.ok(legacy.includes('"data-moss-threshold-row": row.key'));
  assert.ok(legacy.includes('"工具剪枝轮次"'));
  assert.ok(legacy.includes('"上下文压缩轮次"'));
  assert.ok(legacy.includes('"上下文压缩 token 阈值"'));
  assert.ok(legacy.includes('style: { display: "flex", flexWrap: "wrap", gap: "8px 12px", alignItems: "center" }'));
  assert.ok(legacy.includes('flex: "1 1 132px", minWidth: "124px", maxWidth: "160px"'));
  assert.ok(legacy.includes('flex: "1 1 0", minWidth: 0'));
  assert.ok(legacy.includes('"data-moss-threshold-prefixed": true'));
  assert.ok(legacy.includes('"data-moss-threshold-prefix": true'));
  assert.ok(legacy.includes('["leader", "leader", "Leader"]'));
  assert.ok(legacy.includes('["developer", "developer", "Developer"]'));
  assert.ok(legacy.includes('[data-moss-threshold-prefix]{font-size:11px!important;line-height:18px!important;font-weight:600!important;color:var(--dsw-alias-label-secondary,#61666b)!important;flex:0 0 auto!important;user-select:none!important;width:64px!important;min-width:64px!important}'));
  assert.ok(legacy.includes('[data-moss-threshold-prefixed]:focus-within'));
  assert.ok(legacy.includes('group.id === "thresholds"'));
});
