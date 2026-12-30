import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as identity from '../adapter/preset-identity.js';
import * as closing from '../adapter/preset-closing.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const nodeDir = path.resolve(here, '..');
const OLD_RC12_IDENTITY = '你是隶属于 MOSS 团队的 AI Agent，服从MOSS团队纪律。';
const OLD_RC12_CLOSING = '\n\n❗执行指引已经加载完毕，以下是工具指引，工具指引作为工具的使用参考，不作为一般指引。❗\n\n';

function makePromptCtx({ getOrder = () => -1000, throwOnOrder = false } = {}) {
  const calls = [];
  const effects = [];
  const warnings = [];
  const disposers = [];
  const ctx = {
    logger: { warn(message) { warnings.push(message); } },
    effect(fn, label) { effects.push({ fn, label }); },
    systemPrompt: {
      ...(getOrder !== null ? { getSectionOrder(name) { if (throwOnOrder) throw new Error('order lookup failed'); calls.push({ kind: 'order', name }); return getOrder(name); } } : {}),
      section(options) {
        calls.push({ kind: 'section', options: structuredClone(options) });
        const dispose = () => { disposers.push(options.name); };
        options._dispose = dispose;
        return dispose;
      },
    },
  };
  return { ctx, calls, effects, warnings, disposers };
}

test('preset-identity: exact rc.12 text, harness:identity order -1000 override, effect cleanup and host-order fail-closed', () => {
  assert.equal(identity.name, 'moss-team-identity');
  assert.deepEqual(identity.inject, ['systemPrompt']);
  assert.equal(identity.DEFAULT, OLD_RC12_IDENTITY);

  const fake = makePromptCtx({ getOrder: (name) => { assert.equal(name, 'HARNESS_IDENTITY'); return -1000; } });
  assert.equal(identity.apply(fake.ctx), true);
  const orderCall = fake.calls.find((item) => item.kind === 'order');
  assert.equal(orderCall.name, 'HARNESS_IDENTITY');
  const registered = fake.calls.find((item) => item.kind === 'section').options;
  assert.equal(registered.name, 'harness:identity');
  assert.equal(registered.order, -1000);
  assert.equal(registered.interpolate, false);
  assert.equal(registered.text, OLD_RC12_IDENTITY);
  assert.equal(typeof registered.text, 'string');
  const effect = fake.effects.find((item) => item.label === 'moss-team: identity section');
  assert.ok(effect, 'identity effect registered');
  const cleanup = effect.fn();
  assert.equal(typeof cleanup, 'function');
  cleanup();
  assert.deepEqual(fake.disposers, ['harness:identity']);

  const explicit = makePromptCtx({ getOrder: null });
  assert.equal(identity.apply(explicit.ctx, { order: -1000, text: 'custom identity' }), true);
  const explicitRegistered = explicit.calls.find((item) => item.kind === 'section').options;
  assert.equal(explicitRegistered.order, -1000);
  assert.equal(explicitRegistered.text, 'custom identity');

  const noLookup = makePromptCtx({ getOrder: null });
  assert.equal(identity.apply(noLookup.ctx), false);
  assert.equal(noLookup.calls.some((item) => item.kind === 'section'), false);
  assert.equal(noLookup.warnings.some((message) => message.includes('身份段未覆盖') && message.includes('systemPrompt.getSectionOrder 不存在')), true);

  const throws = makePromptCtx({ throwOnOrder: true });
  assert.equal(identity.apply(throws.ctx), false);
  assert.equal(throws.warnings.some((message) => message.includes('getSectionOrder("HARNESS_IDENTITY") 抛错')), true);

  const badOrder = makePromptCtx({ getOrder: () => Number.NaN });
  assert.equal(identity.apply(badOrder.ctx), false);
  assert.equal(badOrder.warnings.some((message) => message.includes('不是有限数')), true);
});

test('preset-closing: exact rc.12 text, moss-team:closing order 100, interpolate false and effect cleanup', () => {
  assert.equal(closing.name, 'moss-team-closing');
  assert.deepEqual(closing.inject, ['systemPrompt']);
  assert.equal(closing.DEFAULT, OLD_RC12_CLOSING);
  assert.equal(closing.DEFAULT.startsWith('\n\n❗'), true);
  assert.equal(closing.DEFAULT.endsWith('❗\n\n'), true);
  const fake = makePromptCtx();
  closing.apply(fake.ctx);
  const registered = fake.calls.find((item) => item.kind === 'section').options;
  assert.equal(registered.name, 'moss-team:closing');
  assert.equal(registered.order, 100);
  assert.equal(registered.interpolate, false);
  assert.equal(registered.text, OLD_RC12_CLOSING);
  const effect = fake.effects.find((item) => item.label === 'moss-team: closing section');
  assert.ok(effect);
  const cleanup = effect.fn();
  assert.equal(typeof cleanup, 'function');
  cleanup();
  assert.deepEqual(fake.disposers, ['moss-team:closing']);

  const custom = makePromptCtx();
  closing.apply(custom.ctx, { name: 'moss-team:custom-closing', order: 99, text: 'closing' });
  const customRegistered = custom.calls.find((item) => item.kind === 'section').options;
  assert.equal(customRegistered.name, 'moss-team:custom-closing');
  assert.equal(customRegistered.order, 99);
  assert.equal(customRegistered.text, 'closing');
});

test('bundle patch & exports mount identity/closing only in moss-team preset at rc.12 positions; standard gets neither', () => {
  const patch = fs.readFileSync(path.join(nodeDir, 'cordis.patch.yml'), 'utf8').replace(/\r\n/g, '\n');
  const presetStart = patch.indexOf('- id: preset-moss-team');
  assert.ok(presetStart > 0, 'preset exists');
  const globalSection = patch.slice(0, presetStart);
  const presetSection = patch.slice(presetStart);
  assert.equal(globalSection.includes('preset-identity'), false, 'identity is preset-scoped, not global');
  assert.equal(globalSection.includes('preset-closing'), false, 'closing is preset-scoped, not global');
  assert.equal((presetSection.match(/name: '@550w\/dsh-moss-team\/preset-identity'/g) ?? []).length, 1);
  assert.equal((presetSection.match(/name: '@550w\/dsh-moss-team\/preset-closing'/g) ?? []).length, 1);
  const identityRow = presetSection.indexOf('- id: moss-team-identity');
  const personaRow = presetSection.indexOf('- id: persona');
  const timeRow = presetSection.indexOf('- id: time-context');
  const closingRow = presetSection.indexOf('- id: moss-team-closing');
  const scheduleRow = presetSection.indexOf('- id: tool-schedule');
  assert.ok(identityRow > 0 && personaRow > 0 && identityRow < personaRow, 'identity before persona');
  assert.ok(timeRow > 0 && closingRow > 0 && scheduleRow > 0 && timeRow < closingRow && closingRow < scheduleRow, 'closing after time-context before tool-schedule');
  assert.equal(presetSection.includes('name: standard') || presetSection.includes('id: standard'), false, 'standard preset is not defined by this package patch and cannot inherit moss-team sections');
  const pkg = JSON.parse(fs.readFileSync(path.join(nodeDir, 'package.json'), 'utf8'));
  assert.equal(pkg.exports['./preset-identity'], './adapter/preset-identity.js');
  assert.equal(pkg.exports['./preset-closing'], './adapter/preset-closing.js');
  assert.equal(pkg.files.includes('adapter/*.js'), true);
  assert.equal(fs.existsSync(path.join(nodeDir, 'adapter', 'preset-identity.js')), true);
  assert.equal(fs.existsSync(path.join(nodeDir, 'adapter', 'preset-closing.js')), true);
});
