import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorkspaceConsoleController } from '../ui/console-controller.js';
import { normalizeWorkspaceConfig, normalizeModelPolicy, normalizeCommander, normalizeCoop, normalizeRuntimeSummary, normalizeCollaboration, normalizeAuditDiagnostics, normalizeAuditPage, normalizeSaveAck } from '../ui/console-dto.js';

function fixtures() {
  return {
    config: {
      revision: 3,
      source: 'Orleans TeamGrain config',
      readOnly: false,
      restartRequiredFields: ['modelPolicyId'],
      fields: [
        { key: 'modelPolicyId', label: '团队模型策略', type: 'text', value: 'balanced', restartRequired: true },
        { key: 'maxMembers', label: '最大成员数', type: 'number', value: 12 },
        { key: 'allowExternalTools', label: '允许外部工具', type: 'boolean', value: false },
        { key: 'mode', label: '模式', type: 'select', options: [{ value: 'strict', label: '严格' }, { value: 'open', label: '开放' }], value: 'strict' },
        { key: 'roleSettings', label: '角色设置', type: 'json', value: { leader: { tools: ['*'] } } },
        { key: 'readonlyNote', label: '只读说明', type: 'textarea', value: '服务端固定', readOnly: true }
      ]
    },
    modelPolicy: {
      revision: 2,
      readOnly: false,
      defaultModel: 'm1',
      availableModels: [{ id: 'm1', label: 'Model One' }, { id: 'm2', label: 'Model Two' }, { id: 'm3', label: 'Model Three' }],
      roles: [
        { role: 'leader', label: 'Leader', defaultModel: 'm1', allowedModels: ['m1', 'm2'] },
        { role: 'member', label: 'Member', defaultModel: null, allowedModels: ['m1', 'm2', 'm3'] },
        { role: 'reviewer', label: 'Reviewer', defaultModel: 'm3', allowedModels: ['m3'] }
      ]
    },
    commander: { enabled: false, ownerSessionId: null, leaderEpoch: 5, whitelistRevision: 2, whitelist: ['dmt_*', 'tdb_recall'], defaultWhitelist: ['dmt_*', 'tdb_recall'], updatedAtMs: 1000, readOnly: false },
    coop: { enabled: true, status: 'on', ownerSessionId: 'leader-sess', leaderEpoch: 5, expiresAtMs: 900000, ttlMs: 600000, updatedAtMs: 1000, readOnly: false },
    runtime: {
      leaderEpoch: 5,
      readOnly: false,
      patrol: { enabled: true, want: true, own: 1, ownPaused: 0, boardOpen: 2, nextDueAtMs: 5000, reason: 'due', updatedAtMs: 1000 },
      behavior: { enabled: false, mode: 'audit-only', updatedAtMs: 1000 },
      readouts: [{ label: 'TurnAudit 提醒', value: '2 条 / 冷却 1' }, { label: '约束规则', value: 'golden 已加载' }]
    },
    collaboration: {
      rosterRevision: 7,
      readOnly: false,
      leader: { sessionId: 'leader-sess', memberId: 'leader-1', leaderEpoch: 5, authoritySeq: 9, boundAtMs: 100 },
      currentSession: { sessionId: 'leader-sess', memberId: 'leader-1', role: 'leader', bound: true },
      members: [
        { memberId: 'leader-1', name: 'Leader', role: 'leader', status: 'active', sessionId: 'leader-sess', running: true },
        { memberId: 'dev-1', name: 'Developer 1', role: 'member', status: 'active', sessionId: 'sess-dev1', running: true },
        { memberId: 'ana-1', name: 'Analyst 1', role: 'analyst', status: 'active', sessionId: null, running: null }
      ],
      roles: [
        { role: 'leader', label: 'Leader', permissions: ['team.manage', 'task.write'], availablePermissions: ['team.manage', 'task.write', 'audit.read'] },
        { role: 'member', label: 'Member', permissions: ['task.write'], availablePermissions: ['task.write', 'task.create', 'audit.read'] },
        { role: 'reviewer', label: 'Reviewer', permissions: ['task.accept'], availablePermissions: ['task.accept', 'task.write'] },
        { role: 'analyst', label: 'Analyst', permissions: ['analysis.write'], availablePermissions: ['analysis.write', 'task.write'] }
      ]
    },
    audit: {
      diagnostics: { teamId: 'team-1', projectorVersion: 's2-v1', throughFeedSeq: 42, projectedEvents: 20, projectedFacts: 17, notEvaluatedCount: 2, duplicates: 1, feedGaps: 0, lastErrorCode: null, ruleStateEntries: 3, cooldownRuleIds: ['audit-patrol-mismatch'], revision: 4 },
      pages: {
        '': { allowed: true, limit: 50, items: [
          { itemKind: 'domain', id: 'f1', type: 'TaskFact', eventType: 'task.changed', feedSeq: 40, occurredAtMs: 1000 },
          { itemKind: 'finding', id: 'find-1', ruleId: 'audit-patrol-mismatch', verdict: 'warn', severity: 'medium', messageCode: 'patrol_mismatch', occurredAtMs: 1001 }
        ], nextCursor: 's2:2', hasMore: true, totalMatched: 3 },
        's2:2': { allowed: true, limit: 50, items: [{ itemKind: 'discussion', id: 'd1', eventType: 'discussion.updated', feedSeq: 41, round: 2, discussionStatus: 'open', occurredAtMs: 1002 }], nextCursor: null, hasMore: false, totalMatched: 3 },
        finding: { allowed: true, limit: 50, items: [{ itemKind: 'finding', id: 'find-1', ruleId: 'audit-patrol-mismatch', verdict: 'warn', severity: 'medium', occurredAtMs: 1001 }], nextCursor: null, hasMore: false, totalMatched: 1 }
      }
    }
  };
}

function fakeSettings(initial = fixtures()) {
  const data = structuredClone(initial);
  const calls = [];
  let failSaveConfig = null;
  let failCommander = null;
  let failCoop = null;
  let failRuntime = null;
  const api = {
    async getConfig() { calls.push(['getConfig']); return structuredClone(data.config); },
    async getModelPolicy() { calls.push(['getModelPolicy']); return structuredClone(data.modelPolicy); },
    async getCommander() { calls.push(['getCommander']); return structuredClone(data.commander); },
    async getCoop() { calls.push(['getCoop']); return structuredClone(data.coop); },
    async getRuntime() { calls.push(['getRuntime']); return structuredClone(data.runtime); },
    async saveConfig({ patch, expectedRevision, commandId }) {
      calls.push(['saveConfig', { patch: structuredClone(patch), expectedRevision, commandId }]);
      if (failSaveConfig) throw failSaveConfig;
      if (expectedRevision !== data.config.revision) throw Object.assign(new Error('conflict'), { code: 'revision_conflict', retryable: false });
      data.config.revision += 1;
      for (const field of data.config.fields) if (Object.prototype.hasOwnProperty.call(patch, field.key)) field.value = patch[field.key];
      return { ok: true, revision: data.config.revision, changedFields: Object.keys(patch), restartRequired: false, executed: true };
    },
    async saveModelPolicy({ policy, expectedRevision, commandId }) {
      calls.push(['saveModelPolicy', { policy: structuredClone(policy), expectedRevision, commandId }]);
      data.modelPolicy.revision += 1;
      data.modelPolicy.defaultModel = policy.defaultModel;
      for (const role of data.modelPolicy.roles) {
        const next = policy.roles.find((item) => item.role === role.role);
        role.defaultModel = next.defaultModel;
        role.allowedModels = [...next.allowedModels];
      }
      return { ok: true, revision: data.modelPolicy.revision, executed: true };
    },
    async setCommander({ enabled, whitelist, expectedLeaderEpoch, commandId }) {
      calls.push(['setCommander', { enabled, whitelist, expectedLeaderEpoch, commandId }]);
      if (failCommander) throw failCommander;
      data.commander.enabled = enabled;
      data.commander.leaderEpoch = expectedLeaderEpoch;
      if (whitelist) {
        data.commander.whitelist = [...whitelist];
        data.commander.whitelistRevision += 1;
      }
      data.commander.updatedAtMs = 2000;
      return { ok: true, state: structuredClone(data.commander), executed: true };
    },
    async setCoop({ enabled, ttlMs, expectedLeaderEpoch, commandId }) {
      calls.push(['setCoop', { enabled, ttlMs, expectedLeaderEpoch, commandId }]);
      if (failCoop) throw failCoop;
      data.coop.enabled = enabled;
      data.coop.status = enabled ? 'on' : 'off';
      data.coop.leaderEpoch = expectedLeaderEpoch;
      if (ttlMs) {
        data.coop.ttlMs = ttlMs;
        data.coop.expiresAtMs = 100000 + ttlMs;
      }
      if (!enabled) data.coop.expiresAtMs = null;
      return { ok: true, state: structuredClone(data.coop), executed: true };
    },
    async setRuntimeToggle({ key, enabled, expectedLeaderEpoch, commandId }) {
      calls.push(['setRuntimeToggle', { key, enabled, expectedLeaderEpoch, commandId }]);
      if (failRuntime) throw failRuntime;
      data.runtime[key].enabled = enabled;
      return { ok: true, state: structuredClone(data.runtime), executed: true };
    }
  };
  return {
    api,
    calls,
    data,
    setFailSaveConfig(error) { failSaveConfig = error; },
    setFailCommander(error) { failCommander = error; },
    setFailCoop(error) { failCoop = error; },
    setFailRuntime(error) { failRuntime = error; }
  };
}

function fakeCollab(initial = fixtures()) {
  const data = structuredClone(initial.collaboration);
  const calls = [];
  let fail = null;
  return {
    data,
    calls,
    setFail(error) { fail = error; },
    api: {
      async getCollaboration() { calls.push(['getCollaboration']); return structuredClone(data); },
      async upsertMember(payload, options) {
        calls.push(['upsertMember', structuredClone(payload), { ...options }]);
        if (fail) throw fail;
        if (options.expectedRosterRevision !== data.rosterRevision) throw Object.assign(new Error('conflict'), { code: 'roster_revision_conflict', retryable: false });
        const existing = data.members.find((member) => member.memberId === payload.memberId);
        if (existing) {
          existing.name = payload.name;
          existing.role = payload.role;
          existing.sessionId = payload.sessionId ?? null;
        } else {
          data.members.push({ memberId: payload.memberId, name: payload.name, role: payload.role, status: 'active', sessionId: payload.sessionId ?? null, running: null });
        }
        data.rosterRevision += 1;
        return { ok: true, rosterRevision: data.rosterRevision, executed: true };
      },
      async changeMemberRole(payload, options) {
        calls.push(['changeMemberRole', structuredClone(payload), { ...options }]);
        if (fail) throw fail;
        if (options.expectedRosterRevision !== data.rosterRevision) throw Object.assign(new Error('conflict'), { code: 'roster_revision_conflict', retryable: false });
        const member = data.members.find((item) => item.memberId === payload.memberId);
        if (!member) throw Object.assign(new Error('missing'), { code: 'member_not_found', retryable: false });
        member.role = payload.role;
        data.rosterRevision += 1;
        return { ok: true, rosterRevision: data.rosterRevision, executed: true };
      },
      async setRolePermissions(payload, options) {
        calls.push(['setRolePermissions', structuredClone(payload), { ...options }]);
        if (fail) throw fail;
        const role = data.roles.find((item) => item.role === payload.role);
        role.permissions = [...payload.permissions];
        return { ok: true, executed: true };
      }
    }
  };
}

function fakeAudit(initial = fixtures()) {
  const data = structuredClone(initial.audit);
  const calls = [];
  let diagnosticsError = null;
  let pageOverride = null;
  return {
    calls,
    setDiagnosticsError(error) { diagnosticsError = error; },
    setPageOverride(page) { pageOverride = page; },
    api: {
      async getDiagnostics() {
        calls.push(['getDiagnostics']);
        if (diagnosticsError) throw diagnosticsError;
        return structuredClone(data.diagnostics);
      },
      async query(request) {
        calls.push(['query', { ...request }]);
        if (pageOverride) return structuredClone(pageOverride);
        const key = request.cursor ?? request.kind ?? '';
        return structuredClone(data.pages[key] ?? { allowed: true, limit: 50, items: [], nextCursor: null, hasMore: false, totalMatched: 0 });
      }
    }
  };
}

function fakeOpsClient() {
  const calls = [];
  const data = fixtures();
  return {
    calls,
    teamId: 'team-1',
    async getHealth() { calls.push('getHealth'); return { teamId: 'team-1', status: 'ready', code: 'ready', coreReady: true, degraded: false, schemaVersion: 3, incarnation: 'inc-1', recovery: null }; },
    async getInventory() { calls.push('getInventory'); return { teamId: 'team-1', capturedAtMs: 1, schemaVersion: 3, incarnation: 'inc-1', grainRows: 1, tables: ['grain_state'], grainStateCounts: {}, migrationVersions: [1], legacyBoardDetected: false }; },
    async getRecovery() { calls.push('getRecovery'); return { teamId: 'team-1', incarnation: 'inc-1', previousIncarnation: 'inc-0', backupId: 'b1', restoredAtMs: 1, phase: 'active', tokensInvalidated: true, snapshotRequired: true, degradedMaterials: false, materialWarnings: [] }; },
    async getBackups() { calls.push('getBackups'); return { items: [], count: 0 }; },
    async getExports() { calls.push('getExports'); return { items: [], count: 0 }; }
  };
}

test('console DTOs validate config/model/runtime/collab/audit payloads and reject malformed shapes', () => {
  const f = fixtures();
  assert.equal(normalizeWorkspaceConfig(f.config).fields.length, 6);
  assert.throws(() => normalizeWorkspaceConfig({ ...f.config, revision: -1 }), (error) => error.code === 'invalid_response');
  assert.throws(() => normalizeWorkspaceConfig({ ...f.config, fields: [{ key: '../x', type: 'text', value: 'x' }] }), (error) => error.code === 'invalid_response');
  assert.throws(() => normalizeWorkspaceConfig({ ...f.config, fields: [{ key: 'n', type: 'number', value: '12' }] }), (error) => error.code === 'invalid_response');
  assert.throws(() => normalizeWorkspaceConfig({ ...f.config, fields: [{ key: 'mode', type: 'select', options: [{ value: 'strict', label: '严格' }], value: 'open' }] }), (error) => error.code === 'invalid_response');
  assert.throws(() => normalizeModelPolicy({ ...f.modelPolicy, availableModels: [{ id: 'm1', label: 'a' }, { id: 'm1', label: 'b' }] }), (error) => error.code === 'invalid_response');
  assert.equal(normalizeCommander({ ...f.commander, whitelist: ['dmt_create', 'bad tool', 'tdb_recall'] }).whitelist.length, 2);
  assert.equal(normalizeCoop({ ...f.coop, status: 'expired', enabled: false }).status, 'expired');
  assert.equal(normalizeRuntimeSummary(f.runtime).readouts.length, 2);
  assert.equal(normalizeCollaboration(f.collaboration).members.length, 3);
  assert.throws(() => normalizeCollaboration({ ...f.collaboration, members: [f.collaboration.members[0], f.collaboration.members[0]] }), (error) => error.code === 'invalid_response');
  assert.equal(normalizeAuditDiagnostics(f.audit.diagnostics).ruleStateEntries, 3);
  assert.equal(normalizeAuditPage(f.audit.pages['']).hasMore, true);
  assert.throws(() => normalizeAuditPage({ allowed: false, errorCode: 'forbidden', items: [] }), (error) => error.code === 'forbidden');
  assert.throws(() => normalizeAuditPage({ allowed: false, errorCode: 'invalid_cursor', items: [] }), (error) => error.code === 'cursor_invalid');
  assert.equal(normalizeSaveAck({ ok: true, revision: 4, executed: true }).revision, 4);
  assert.throws(() => normalizeSaveAck({ ok: false, revision: 5 }), (error) => error.code === 'invalid_response');
});

test('settings load, config editing, validation, focus, copy, save, restart hint and noop work through gateway', async () => {
  const fake = fakeSettings();
  let copied = null;
  const console = createWorkspaceConsoleController({ teamId: 'team-1', settings: fake.api, copyText: async (text) => { copied = text; }, now: () => 5000, generateId: () => 'abc' });
  await console.start();
  assert.equal(console.getState().settings.phase, 'ready');
  assert.equal(console.getState().settings.config.revision, 3);
  assert.equal(console.getState().settings.configDraft.values.maxMembers, '12');
  assert.equal(console.getState().settings.configDraft.values.allowExternalTools, false);
  assert.match(console.getState().settings.configDraft.values.roleSettings, /"leader"/);
  console.updateConfigValue('maxMembers', 'abc');
  const invalid = await console.saveConfig();
  assert.equal(invalid.ok, false);
  assert.equal(invalid.error.code, 'invalid_action');
  assert.equal(console.getState().settings.configDraft.fieldErrors.maxMembers.length > 0, true);
  console.focusConfigField('maxMembers');
  assert.equal(console.getState().settings.configDraft.focusField, 'maxMembers');
  console.clearConfigFocus();
  assert.equal(console.getState().settings.configDraft.focusField, null);
  console.updateConfigValue('roleSettings', '{bad');
  const invalidJson = await console.saveConfig();
  assert.equal(invalidJson.ok, false);
  assert.equal(console.getState().settings.configDraft.fieldErrors.roleSettings.length > 0, true);
  console.updateConfigValue('roleSettings', '{"leader":{"tools":["dmt_*"]}}');
  console.updateConfigValue('maxMembers', '20');
  console.updateConfigValue('modelPolicyId', 'strict-v2');
  console.updateConfigValue('allowExternalTools', true);
  console.updateConfigValue('mode', 'open');
  assert.equal(await console.copyConfigValue('modelPolicyId'), true);
  assert.equal(copied, 'strict-v2');
  assert.equal(console.getState().settings.configDraft.copiedKey, 'modelPolicyId');
  const saved = await console.saveConfig();
  assert.equal(saved.ok, true);
  const call = fake.calls.find((entry) => entry[0] === 'saveConfig');
  assert.equal(call[1].expectedRevision, 3);
  assert.match(call[1].commandId, /^config-/);
  assert.deepEqual(call[1].patch, { modelPolicyId: 'strict-v2', maxMembers: 20, allowExternalTools: true, mode: 'open', roleSettings: { leader: { tools: ['dmt_*'] } } });
  assert.equal(console.getState().settings.config.revision, 4);
  assert.equal(console.getState().settings.configDraft.receipt.revision, 4);
  assert.equal(console.getState().settings.configDraft.receipt.restartRequired, true);
  assert.equal(console.getState().settings.configDraft.receipt.executed, true);
  assert.equal(console.getState().settings.configDraft.failed, null);
  const callsBefore = fake.calls.length;
  const noop = await console.saveConfig();
  assert.equal(noop.ok, true);
  assert.equal(noop.noop, true);
  assert.equal(fake.calls.length, callsBefore);
  console.updateConfigValue('readonlyNote', 'changed');
  assert.equal(console.getState().settings.configDraft.values.readonlyNote, '服务端固定');
});

test('config conflict keeps draft and error mapping, retries same commandId, reload discards draft after authoritative reread', async () => {
  const fake = fakeSettings();
  const console = createWorkspaceConsoleController({ teamId: 'team-1', settings: fake.api, generateId: () => 'xyz' });
  await console.start();
  console.updateConfigValue('modelPolicyId', 'candidate');
  const conflict = Object.assign(new Error('conflict'), { code: 'revision_conflict', retryable: false, fields: { modelPolicyId: '版本冲突：字段已变化' } });
  fake.setFailSaveConfig(conflict);
  const first = await console.saveConfig();
  assert.equal(first.ok, false);
  assert.equal(console.getState().settings.configDraft.error.code, 'revision_conflict');
  assert.equal(console.getState().settings.configDraft.reloadRequired, true);
  assert.equal(console.getState().settings.configDraft.values.modelPolicyId, 'candidate');
  assert.equal(console.getState().settings.configDraft.fieldErrors.modelPolicyId, '版本冲突：字段已变化');
  const commandId = console.getState().settings.configDraft.failed.commandId;
  const second = await console.saveConfig();
  assert.equal(second.ok, false);
  assert.equal(fake.calls.filter((call) => call[0] === 'saveConfig').at(-1)[1].commandId, commandId);
  fake.setFailSaveConfig(null);
  fake.data.config.revision = 5;
  assert.equal(await console.loadConfig(), true);
  assert.equal(console.getState().settings.config.revision, 5);
  assert.equal(console.getState().settings.configDraft.values.modelPolicyId, 'balanced');
  assert.equal(console.getState().settings.configDraft.reloadRequired, false);
  assert.equal(console.getState().settings.configDraft.failed, null);
});

test('read-only config and model policy reject saves without calling gateway', async () => {
  const fake = fakeSettings();
  fake.api.getConfig = async () => ({ ...structuredClone(fake.data.config), readOnly: true });
  fake.api.getModelPolicy = async () => ({ ...structuredClone(fake.data.modelPolicy), readOnly: true });
  const console = createWorkspaceConsoleController({ teamId: 'team-1', settings: fake.api });
  await console.loadSettings();
  const configResult = await console.saveConfig();
  assert.equal(configResult.ok, false);
  assert.equal(configResult.error.code, 'read_only');
  console.updateModelDefault('member', 'm2');
  assert.equal(console.getState().settings.modelDraft.roles.member.defaultModel, '');
  const modelResult = await console.saveModelPolicy();
  assert.equal(modelResult.error.code, 'read_only');
  assert.equal(fake.calls.some((call) => call[0] === 'saveConfig' || call[0] === 'saveModelPolicy'), false);
});

test('model policy validates availability/allowed/default and saves revision CAS', async () => {
  const fake = fakeSettings();
  const console = createWorkspaceConsoleController({ teamId: 'team-1', settings: fake.api, generateId: () => 'm' });
  await console.start();
  assert.equal(console.getState().settings.modelPolicy.availableModels.length, 3);
  assert.deepEqual(console.getState().settings.modelDraft.roles.leader.allowedModels, ['m1', 'm2']);
  const noop = await console.saveModelPolicy();
  assert.equal(noop.noop, true);
  console.updateModelDefault('leader', 'm3');
  const invalid = await console.saveModelPolicy();
  assert.equal(invalid.ok, false);
  assert.equal(invalid.error.code, 'invalid_action');
  assert.match(invalid.error.message, /不在允许范围/);
  assert.equal(fake.calls.some((call) => call[0] === 'saveModelPolicy'), false);
  console.toggleModelAllowed('leader', 'm3');
  assert.deepEqual(console.getState().settings.modelDraft.roles.leader.allowedModels, ['m1', 'm2', 'm3']);
  console.updateModelDefault('member', 'm2');
  console.updateModelDefault('__default__', 'm2');
  console.updateModelDefault('leader', 'missing-model');
  assert.equal(console.getState().settings.modelDraft.roles.leader.defaultModel, 'm3');
  const saved = await console.saveModelPolicy();
  assert.equal(saved.ok, true);
  const call = fake.calls.find((entry) => entry[0] === 'saveModelPolicy');
  assert.equal(call[1].expectedRevision, 2);
  assert.match(call[1].commandId, /^model-policy-/);
  assert.equal(call[1].policy.defaultModel, 'm2');
  assert.deepEqual(call[1].policy.roles.find((role) => role.role === 'leader'), { role: 'leader', defaultModel: 'm3', allowedModels: ['m1', 'm2', 'm3'] });
  assert.equal(JSON.stringify(call[1]).includes('apiKey'), false);
  assert.equal(console.getState().settings.modelPolicy.revision, 3);
  assert.equal(console.getState().settings.modelDraft.receipt.executed, true);
});

test('commander and coop never switch optimistically, validate input, and confirm only from server readback', async () => {
  const fake = fakeSettings();
  const console = createWorkspaceConsoleController({ teamId: 'team-1', settings: fake.api, generateId: () => 'c' });
  await console.start();
  assert.equal(console.getState().settings.commander.enabled, false);
  fake.setFailCommander(Object.assign(new Error('down'), { code: 'network_error', retryable: true }));
  const failure = await console.toggleCommander(true);
  assert.equal(failure.ok, false);
  assert.equal(console.getState().settings.commander.enabled, false);
  assert.equal(console.getState().settings.commanderAction.error.code, 'network_error');
  assert.equal(console.getState().settings.commanderAction.receipt, null);
  fake.setFailCommander(null);
  const enabled = await console.toggleCommander(true);
  assert.equal(enabled.ok, true);
  assert.equal(console.getState().settings.commander.enabled, true);
  assert.equal(console.getState().settings.commanderAction.receipt.enabled, true);
  let call = fake.calls.filter((entry) => entry[0] === 'setCommander').at(-1);
  assert.equal(call[1].expectedLeaderEpoch, 5);
  assert.match(call[1].commandId, /^commander-/);
  console.updateCommanderWhitelist('dmt_create\ndmt_change\nbad tool');
  const invalidWhitelist = await console.saveCommanderWhitelist();
  assert.equal(invalidWhitelist.ok, false);
  assert.equal(invalidWhitelist.error.code, 'invalid_action');
  console.updateCommanderWhitelist('dmt_create\ndmt_change\ndmt_create');
  assert.equal(console.getState().settings.commanderAction.whitelistDirty, true);
  const whitelistSaved = await console.saveCommanderWhitelist();
  assert.equal(whitelistSaved.ok, true);
  call = fake.calls.filter((entry) => entry[0] === 'setCommander').at(-1);
  assert.deepEqual(call[1].whitelist, ['dmt_create', 'dmt_change']);
  assert.equal(call[1].enabled, true);
  assert.deepEqual(console.getState().settings.commander.whitelist, ['dmt_create', 'dmt_change']);

  assert.equal(console.getState().settings.coop.enabled, true);
  console.updateCoopTtl('5');
  const invalidTtl = await console.toggleCoop(true);
  assert.equal(invalidTtl.ok, false);
  assert.equal(invalidTtl.error.code, 'invalid_action');
  fake.setFailCoop(Object.assign(new Error('timeout'), { code: 'timeout', retryable: true }));
  console.updateCoopTtl('120');
  const coopFailure = await console.toggleCoop(false);
  assert.equal(coopFailure.ok, false);
  assert.equal(console.getState().settings.coop.enabled, true);
  assert.equal(console.getState().settings.coopAction.error.code, 'timeout');
  assert.equal(console.getState().settings.coopAction.receipt, null);
  fake.setFailCoop(null);
  const coopOff = await console.toggleCoop(false);
  assert.equal(coopOff.ok, true);
  assert.equal(console.getState().settings.coop.enabled, false);
  assert.equal(console.getState().settings.coopAction.receipt.enabled, false);
  const coopOn = await console.toggleCoop(true);
  assert.equal(coopOn.ok, true);
  const coopCall = fake.calls.filter((entry) => entry[0] === 'setCoop').at(-1);
  assert.equal(coopCall[1].ttlMs, 120000);
  assert.equal(coopCall[1].expectedLeaderEpoch, 5);
  assert.equal(console.getState().settings.coop.expiresAtMs, 100000 + 120000);
  assert.equal(console.getState().settings.coopAction.receipt.expiresAtMs, 220000);
});

test('runtime patrol/behavior toggles use authoritative state and keep old values on failure', async () => {
  const fake = fakeSettings();
  const console = createWorkspaceConsoleController({ teamId: 'team-1', settings: fake.api, generateId: () => 'r' });
  await console.start();
  assert.equal(console.getState().settings.runtime.patrol.enabled, true);
  assert.equal(console.getState().settings.runtime.readouts.length, 2);
  assert.equal(console.getState().settings.runtime.readouts[0].label, 'TurnAudit 提醒');
  fake.setFailRuntime(Object.assign(new Error('down'), { code: 'network_error', retryable: true }));
  const fail = await console.toggleRuntimeFlag('patrol', false);
  assert.equal(fail.ok, false);
  assert.equal(console.getState().settings.runtime.patrol.enabled, true);
  fake.setFailRuntime(null);
  const patrol = await console.toggleRuntimeFlag('patrol', false);
  assert.equal(patrol.ok, true);
  assert.equal(console.getState().settings.runtime.patrol.enabled, false);
  const behavior = await console.toggleRuntimeFlag('behavior', true);
  assert.equal(behavior.ok, true);
  assert.equal(console.getState().settings.runtime.behavior.enabled, true);
  const bad = await console.toggleRuntimeFlag('turnAudit', true);
  assert.equal(bad.ok, false);
  assert.equal(bad.error.code, 'invalid_action');
  const call = fake.calls.filter((entry) => entry[0] === 'setRuntimeToggle').at(-1);
  assert.equal(call[1].expectedLeaderEpoch, 5);
});

test('collaboration loads members/roles/session bindings and mutations use CAS with authoritative reload', async () => {
  const fake = fakeCollab();
  const console = createWorkspaceConsoleController({ teamId: 'team-1', collaboration: fake.api, generateId: () => 'collab' });
  await console.start();
  console.setSection('collaboration');
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(console.getState().collaboration.phase, 'ready');
  assert.equal(console.getState().collaboration.data.members.length, 3);
  assert.equal(console.getState().collaboration.data.leader.sessionId, 'leader-sess');
  assert.equal(console.openMemberDialog(null), true);
  console.updateCollabDialogField('memberId', 'dev-2');
  console.updateCollabDialogField('name', 'Developer 2');
  console.updateCollabDialogField('role', 'member');
  console.updateCollabDialogField('sessionId', 'sess-dev2');
  const added = await console.submitCollabDialog();
  assert.equal(added.ok, true);
  let call = fake.calls.find((entry) => entry[0] === 'upsertMember');
  assert.deepEqual(call[1], { memberId: 'dev-2', name: 'Developer 2', role: 'member', sessionId: 'sess-dev2' });
  assert.equal(call[2].expectedRosterRevision, 7);
  assert.equal(call[2].expectedLeaderEpoch, 5);
  assert.match(call[2].commandId, /^collab-/);
  assert.equal(console.getState().collaboration.dialog, null);
  assert.equal(console.getState().collaboration.action.receipt.tool, 'collaboration.member.upsert');
  assert.equal(console.getState().collaboration.data.rosterRevision, 8);
  assert.equal(console.getState().collaboration.data.members.some((member) => member.memberId === 'dev-2' && member.sessionId === 'sess-dev2'), true);
  assert.equal(console.openMemberDialog('dev-2'), true);
  console.updateCollabDialogField('sessionId', '');
  const edited = await console.submitCollabDialog();
  assert.equal(edited.ok, true);
  call = fake.calls.filter((entry) => entry[0] === 'upsertMember').at(-1);
  assert.deepEqual(call[1], { memberId: 'dev-2', name: 'Developer 2', role: 'member' });
  assert.equal(call[2].expectedRosterRevision, 8);
  assert.equal(console.getState().collaboration.data.members.find((member) => member.memberId === 'dev-2').sessionId, null);
  assert.equal(console.openChangeRoleDialog('dev-1'), true);
  console.updateCollabDialogField('role', 'reviewer');
  const changed = await console.submitCollabDialog();
  assert.equal(changed.ok, true);
  call = fake.calls.find((entry) => entry[0] === 'changeMemberRole');
  assert.deepEqual(call[1], { memberId: 'dev-1', role: 'reviewer' });
  assert.equal(call[2].expectedRosterRevision, 9);
  assert.equal(console.getState().collaboration.data.members.find((member) => member.memberId === 'dev-1').role, 'reviewer');
  assert.equal(console.openRoleDialog('member'), true);
  console.toggleRolePermission('task.create');
  console.toggleRolePermission('nonexistent');
  const roleSaved = await console.submitCollabDialog();
  assert.equal(roleSaved.ok, true);
  call = fake.calls.find((entry) => entry[0] === 'setRolePermissions');
  assert.deepEqual(call[1], { role: 'member', permissions: ['task.write', 'task.create'] });
  assert.equal(call[2].expectedLeaderEpoch, 5);
  assert.deepEqual(console.getState().collaboration.data.roles.find((role) => role.role === 'member').permissions, ['task.write', 'task.create']);
});

test('collaboration conflict preserves dialog and never mutates local roster optimistically', async () => {
  const fake = fakeCollab();
  const console = createWorkspaceConsoleController({ teamId: 'team-1', collaboration: fake.api, generateId: () => 'c' });
  await console.loadCollaboration();
  console.openMemberDialog(null);
  console.updateCollabDialogField('memberId', 'dev-9');
  console.updateCollabDialogField('name', 'Developer 9');
  console.updateCollabDialogField('role', 'member');
  fake.setFail(Object.assign(new Error('conflict'), { code: 'roster_revision_conflict', retryable: false }));
  const failed = await console.submitCollabDialog();
  assert.equal(failed.ok, false);
  assert.equal(failed.error.code, 'roster_revision_conflict');
  assert.equal(console.getState().collaboration.action.reloadRequired, true);
  assert.equal(console.getState().collaboration.data.members.some((member) => member.memberId === 'dev-9'), false);
  assert.equal(console.getState().collaboration.dialog.error.code, 'roster_revision_conflict');
  assert.equal(console.getState().collaboration.dialog.busy, false);
  const commandId = console.getState().collaboration.dialog.failed.commandId;
  fake.setFail(null);
  fake.data.rosterRevision = 9;
  assert.equal(await console.loadCollaboration(), true);
  const retried = await console.submitCollabDialog();
  assert.equal(retried.ok, true);
  assert.notEqual(fake.calls.filter((entry) => entry[0] === 'upsertMember').at(-1)[2].commandId, undefined);
  assert.equal(commandId !== undefined, true);
});

test('audit diagnostics and kind/cursor pagination are read-only, authorized and normalized', async () => {
  const fake = fakeAudit();
  const console = createWorkspaceConsoleController({ teamId: 'team-1', audit: fake.api });
  assert.equal(await console.loadAudit(), true);
  assert.equal(console.getState().audit.phase, 'ready');
  assert.equal(console.getState().audit.diagnostics.projectedFacts, 17);
  assert.deepEqual(console.getState().audit.diagnostics.cooldownRuleIds, ['audit-patrol-mismatch']);
  assert.equal(console.getState().audit.query.items.length, 2);
  assert.equal(console.getState().audit.query.hasMore, true);
  assert.equal(await console.queryAudit({ reset: false }), true);
  let queryCall = fake.calls.filter((entry) => entry[0] === 'query').at(-1);
  assert.deepEqual(queryCall[1], { cursor: 's2:2', limit: 50 });
  assert.equal(console.getState().audit.query.items.length, 3);
  assert.equal(console.getState().audit.query.hasMore, false);
  assert.equal(console.getState().audit.query.items[2].round, 2);
  assert.equal(await console.queryAudit({ reset: false }), false);
  assert.equal(fake.calls.filter((entry) => entry[0] === 'query').length, 2);
  console.setAuditKind('finding');
  await new Promise((resolve) => setTimeout(resolve, 10));
  queryCall = fake.calls.filter((entry) => entry[0] === 'query').at(-1);
  assert.deepEqual(queryCall[1], { kind: 'finding', limit: 50 });
  assert.equal(console.getState().audit.query.kind, 'finding');
  assert.equal(console.getState().audit.query.items.length, 1);
  fake.setPageOverride({ allowed: false, errorCode: 'forbidden', items: [] });
  assert.equal(await console.queryAudit({ reset: true }), false);
  assert.equal(console.getState().audit.query.error.code, 'forbidden');
  assert.equal(console.getState().audit.query.error.retryable, false);
  console.setAuditKind('invalid-kind');
  assert.equal(console.getState().audit.query.kind, 'finding');
});

test('console section switching loads ops and missing gateways remain explicit', async () => {
  const settings = fakeSettings();
  const collab = fakeCollab();
  const audit = fakeAudit();
  const ops = fakeOpsClient();
  const console = createWorkspaceConsoleController({ teamId: 'team-1', settings: settings.api, collaboration: collab.api, audit: audit.api, ops });
  await console.start();
  assert.equal(console.getState().section, 'settings');
  assert.equal(console.getState().capabilities.ops, true);
  console.setSection('ops');
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(ops.calls.sort(), ['getBackups', 'getExports', 'getHealth', 'getInventory', 'getRecovery']);
  console.setSection('collaboration');
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(console.getState().collaboration.phase, 'ready');
  console.setSection('audit');
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(console.getState().audit.phase, 'ready');
  const unavailable = createWorkspaceConsoleController({ teamId: 'team-1' });
  await unavailable.start();
  assert.equal(unavailable.getState().capabilities.settings, false);
  assert.equal(unavailable.getState().settings.errors.config.code, 'tool_gateway_unavailable');
  unavailable.setSection('ops');
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(unavailable.getState().ops.available, false);
  unavailable.setSection('collaboration');
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(unavailable.getState().collaboration.error.code, 'tool_gateway_unavailable');
  unavailable.setSection('audit');
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(unavailable.getState().audit.error.code, 'tool_gateway_unavailable');
});
