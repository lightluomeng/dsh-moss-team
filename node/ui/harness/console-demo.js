import { createWorkspaceConsole } from '../index.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function startConsoleDemo(root) {
  const requests = [];
  const config = {
    revision: 3,
    source: 'Orleans TeamGrain config',
    readOnly: false,
    restartRequiredFields: ['modelPolicyId'],
    fields: [
      { key: 'modelPolicyId', label: '团队模型策略', type: 'text', value: 'balanced', restartRequired: true },
      { key: 'maxMembers', label: '最大成员数', type: 'number', value: 12 },
      { key: 'allowExternalTools', label: '允许外部工具', type: 'boolean', value: false },
      { key: 'mode', label: '运行模式', type: 'select', options: [{ value: 'strict', label: '严格' }, { value: 'open', label: '开放' }], value: 'strict' },
      { key: 'readonlyNote', label: '只读说明', type: 'textarea', value: '服务端固定，只读展示', readOnly: true }
    ]
  };
  const modelPolicy = { revision: 2, readOnly: false, defaultModel: 'm1', availableModels: [{ id: 'm1', label: 'Model One' }, { id: 'm2', label: 'Model Two' }, { id: 'm3', label: 'Model Three' }], roles: [{ role: 'leader', label: 'Leader', defaultModel: 'm1', allowedModels: ['m1', 'm2'] }, { role: 'member', label: 'Member', defaultModel: null, allowedModels: ['m1', 'm2', 'm3'] }, { role: 'reviewer', label: 'Reviewer', defaultModel: 'm3', allowedModels: ['m3'] }] };
  const commander = { enabled: false, ownerSessionId: null, leaderEpoch: 5, whitelistRevision: 2, whitelist: ['dmt_*', 'tdb_recall'], defaultWhitelist: ['dmt_*', 'tdb_recall'], updatedAtMs: 1000, readOnly: false };
  const coop = { enabled: true, status: 'on', ownerSessionId: 'leader-sess', leaderEpoch: 5, expiresAtMs: 900000, ttlMs: 600000, updatedAtMs: 1000, readOnly: false };
  const runtime = { leaderEpoch: 5, readOnly: false, patrol: { enabled: true, want: true, own: 1, ownPaused: 0, boardOpen: 2, nextDueAtMs: 5000, reason: '巡检到期', updatedAtMs: 1000 }, behavior: { enabled: false, mode: 'audit-only', updatedAtMs: 1000 }, readouts: [{ label: 'TurnAudit 提醒', value: '2 条 / 冷却 1' }, { label: '约束规则', value: 'golden 已加载' }] };
  let leaderMode = {
    mode: 'normal', valid: true, modes: ['normal', 'commander', 'hero'], ownerSessionId: 'leader-sess', leaderEpoch: 5, revision: 1, updatedAtMs: 1000, toolPolicyRevision: 1,
    commander: { enabled: false, defaultWhitelist: ['dmt_*', 'tdb_recall'], whitelist: ['dmt_*', 'tdb_recall', 'send_message', 'team_member', 'list_agents', 'ask_user_question', 'read', 'read_image', 'glob', 'grep'], effectiveWhitelist: ['dmt_*', 'tdb_recall'], whitelistRevision: 2 },
    hero: { toolBlacklist: ['team_member', 'send_message', 'wait_agent', 'list_agents', 'dmt_arrange'], fallbackToDefault: false, rejectedEntries: 0 }
  };
  let leaderModeFails = 0;
  const settings = {
    async getConfig() { await sleep(8); return structuredClone(config); },
    async getLeaderMode() { await sleep(8); return structuredClone(leaderMode); },
    async setLeaderMode({ mode, expectedLeaderEpoch, commandId }) {
      requests.push({ kind: 'setLeaderMode', mode, expectedLeaderEpoch, commandId });
      await sleep(14);
      if (leaderModeFails > 0) { leaderModeFails -= 1; throw Object.assign(new Error('unavailable'), { code: 'operation_failed', retryable: true }); }
      leaderMode.mode = mode;
      leaderMode.commander.enabled = mode === 'commander';
      leaderMode.commander.effectiveWhitelist = mode === 'commander' ? [...leaderMode.commander.whitelist] : ['dmt_*', 'tdb_recall'];
      leaderMode.revision += 1;
      leaderMode.toolPolicyRevision += 1;
      leaderMode.updatedAtMs = 2000 + leaderMode.revision;
      return { ok: true, state: structuredClone(leaderMode), executed: true };
    },
    async getModelPolicy() { await sleep(8); return structuredClone(modelPolicy); },
    async getCommander() { await sleep(8); return structuredClone(commander); },
    async getCoop() { await sleep(8); return structuredClone(coop); },
    async getRuntime() { await sleep(8); return structuredClone(runtime); },
    async saveConfig({ patch, expectedRevision, commandId }) {
      requests.push({ kind: 'saveConfig', patch, expectedRevision, commandId });
      await sleep(10);
      if (expectedRevision !== config.revision) throw Object.assign(new Error('conflict'), { code: 'revision_conflict', retryable: false });
      config.revision += 1;
      for (const field of config.fields) if (Object.prototype.hasOwnProperty.call(patch, field.key)) field.value = patch[field.key];
      return { ok: true, revision: config.revision, changedFields: Object.keys(patch), restartRequired: false, executed: true };
    },
    async saveModelPolicy({ policy, expectedRevision, commandId }) {
      requests.push({ kind: 'saveModelPolicy', expectedRevision, commandId });
      await sleep(10);
      modelPolicy.revision += 1;
      modelPolicy.defaultModel = policy.defaultModel;
      for (const role of modelPolicy.roles) {
        const next = policy.roles.find((item) => item.role === role.role);
        role.defaultModel = next.defaultModel;
        role.allowedModels = next.allowedModels;
      }
      return { ok: true, revision: modelPolicy.revision, executed: true };
    },
    async setCommander({ enabled, whitelist, expectedLeaderEpoch, commandId }) {
      requests.push({ kind: 'setCommander', enabled, whitelist, expectedLeaderEpoch, commandId });
      await sleep(12);
      commander.enabled = enabled;
      commander.leaderEpoch = expectedLeaderEpoch;
      if (whitelist) {
        commander.whitelist = [...whitelist];
        commander.whitelistRevision += 1;
      }
      return { ok: true, state: structuredClone(commander), executed: true };
    },
    async setCoop({ enabled, ttlMs, expectedLeaderEpoch, commandId }) {
      requests.push({ kind: 'setCoop', enabled, ttlMs, expectedLeaderEpoch, commandId });
      await sleep(12);
      coop.enabled = enabled;
      coop.status = enabled ? 'on' : 'off';
      coop.leaderEpoch = expectedLeaderEpoch;
      if (ttlMs) {
        coop.ttlMs = ttlMs;
        coop.expiresAtMs = 100000 + ttlMs;
      }
      if (!enabled) coop.expiresAtMs = null;
      return { ok: true, state: structuredClone(coop), executed: true };
    },
    async setRuntimeToggle({ key, enabled, expectedLeaderEpoch, commandId }) {
      requests.push({ kind: 'setRuntimeToggle', key, enabled, expectedLeaderEpoch, commandId });
      runtime[key].enabled = enabled;
      return { ok: true, state: structuredClone(runtime), executed: true };
    }
  };
  const collab = {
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
  };
  const collaboration = {
    async getCollaboration() { await sleep(8); return structuredClone(collab); },
    async upsertMember(payload, options) {
      requests.push({ kind: 'upsertMember', payload, options });
      await sleep(10);
      if (options.expectedRosterRevision !== collab.rosterRevision) throw Object.assign(new Error('conflict'), { code: 'roster_revision_conflict', retryable: false });
      const existing = collab.members.find((member) => member.memberId === payload.memberId);
      if (existing) {
        existing.name = payload.name;
        existing.role = payload.role;
        existing.sessionId = payload.sessionId ?? null;
      } else collab.members.push({ memberId: payload.memberId, name: payload.name, role: payload.role, status: 'active', sessionId: payload.sessionId ?? null, running: null });
      collab.rosterRevision += 1;
      return { ok: true, rosterRevision: collab.rosterRevision, executed: true };
    },
    async changeMemberRole(payload, options) {
      requests.push({ kind: 'changeMemberRole', payload, options });
      await sleep(10);
      const member = collab.members.find((item) => item.memberId === payload.memberId);
      member.role = payload.role;
      collab.rosterRevision += 1;
      return { ok: true, rosterRevision: collab.rosterRevision, executed: true };
    },
    async setRolePermissions(payload, options) {
      requests.push({ kind: 'setRolePermissions', payload, options });
      await sleep(10);
      collab.roles.find((role) => role.role === payload.role).permissions = [...payload.permissions];
      return { ok: true, executed: true };
    }
  };
  const audit = {
    async getDiagnostics() { await sleep(8); return { teamId: 'team-1', projectorVersion: 's2-v1', throughFeedSeq: 42, projectedEvents: 20, projectedFacts: 17, notEvaluatedCount: 2, duplicates: 1, feedGaps: 0, lastErrorCode: null, ruleStateEntries: 3, cooldownRuleIds: ['audit-patrol-mismatch'], revision: 4 }; },
    async query(request) {
      requests.push({ kind: 'auditQuery', request });
      await sleep(10);
      if (request.cursor === 's2:2') return { allowed: true, limit: 50, items: [{ itemKind: 'discussion', id: 'd1', eventType: 'discussion.updated', feedSeq: 41, round: 2, discussionStatus: 'open', occurredAtMs: 1002 }], nextCursor: null, hasMore: false, totalMatched: 3 };
      return { allowed: true, limit: 50, items: [{ itemKind: 'domain', id: 'f1', type: 'TaskFact', eventType: 'task.changed', feedSeq: 40, occurredAtMs: 1000 }, { itemKind: 'finding', id: 'find-1', ruleId: 'audit-patrol-mismatch', verdict: 'warn', severity: 'medium', messageCode: 'patrol_mismatch', occurredAtMs: 1001 }], nextCursor: 's2:2', hasMore: true, totalMatched: 3 };
    }
  };
  const ops = {
    health: { teamId: 'team-1', status: 'ready', code: 'ready', retryable: false, coreReady: true, degraded: false, reason: 'ready', backupBarrierActive: false, legacyBoardDetected: false, schemaVersion: 3, incarnation: 'inc-1', recovery: null },
    inventory: { teamId: 'team-1', capturedAtMs: 100, schemaVersion: 3, incarnation: 'inc-1', lastShutdown: 'clean', journalMode: 'wal', grainRows: 8, walSizeBytes: 1024, dbSizeBytes: 4096, tables: ['grain_state', 'team_meta'], grainStateCounts: { team: 1, task: 7 }, migrationVersions: [1, 2, 3], legacyBoardDetected: false },
    recovery: null,
    backups: [{ backupId: 'backup-20261225-01', teamId: 'team-1', createdAtMs: 1000, dbSchemaVersion: 3, incarnation: 'inc-1', sourceAuthoritySeq: 1, leaderEpoch: 1, grainRows: 8, fileCount: 3, totalBytes: 8192, materials: [{ refId: 'spec', strategy: 'external-ref', bytes: 120, sha256: 'a'.repeat(64), required: true }], includesOutboxLedgerProof: true }],
    exports: [{ exportId: 'export-baseline', teamId: 'team-1', commandId: 'cmd-baseline', format: 'jsonl', state: 'completed', attempts: 1, maxAttempts: 3, maxRows: 1000, maxBytes: 1048576, rowCount: 8, bytes: 512, sha256: 'b'.repeat(64), restricted: true, source: 'inventory-summary-only' }]
  };
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const fakeFetch = async (url, init = {}) => {
    const path = String(url).split('?')[0];
    const method = init.method ?? 'GET';
    requests.push({ kind: 'opsFetch', path, method, credentials: init.credentials, authorization: init.headers?.authorization ?? null });
    await sleep(8);
    if (path.endsWith('/ops/health')) return json(ops.health);
    if (path.endsWith('/ops/inventory')) return json(ops.inventory);
    if (path.endsWith('/ops/recovery')) return ops.recovery ? json(ops.recovery) : json({ error: { code: 'recovery_not_available', message: 'none', retryable: false } }, 404);
    if (path.endsWith('/ops/backups') && method === 'GET') return json({ items: ops.backups, count: ops.backups.length });
    if (path.endsWith('/ops/exports') && method === 'GET') return json({ items: ops.exports, count: ops.exports.length });
    if (path.endsWith('/ops/backups') && method === 'POST') {
      const body = JSON.parse(init.body);
      const backup = { ...ops.backups[0], backupId: body.backupId, createdAtMs: 2000, fileCount: 4, totalBytes: 10000, materials: body.materials ?? [] };
      ops.backups.unshift(backup);
      return json({ ok: true, backup, executed: true });
    }
    if (path.endsWith('/verify')) return json({ ok: false, coreValid: true, degraded: true, state: 'degraded-materials', errors: [], warnings: ['material_missing_or_changed:spec'], missingMaterialRefs: ['spec'], executed: false });
    if (path.endsWith('/restores/preview')) {
      const body = JSON.parse(init.body);
      return json({ ok: true, backupId: body.backupId, teamId: 'team-1', canApply: true, coreValid: true, degraded: false, state: 'ready-to-restore', proposedIncarnation: 'inc-2', currentIncarnation: 'inc-1', errors: [], warnings: [], executed: false });
    }
    if (path.endsWith('/restores/apply')) {
      const body = JSON.parse(init.body);
      ops.recovery = { teamId: 'team-1', incarnation: 'inc-2', previousIncarnation: 'inc-1', backupId: body.backupId, restoredAtMs: 3000, degradedMaterials: false, materialWarnings: [], phase: 'active', tokensInvalidated: true, snapshotRequired: true, tokensInvalidBeforeMs: 3000, authorityCacheInvalidBeforeMs: 3000 };
      ops.health = { ...ops.health, incarnation: 'inc-2', recovery: ops.recovery };
      ops.inventory = { ...ops.inventory, incarnation: 'inc-2', lastShutdown: 'restored' };
      return json({ ok: true, applied: true, backupId: body.backupId, teamId: 'team-1', incarnation: 'inc-2', previousIncarnation: 'inc-1', degraded: false, state: 'restored', tokensInvalidated: true, snapshotRequired: true, warnings: [], executed: true });
    }
    if (path.endsWith('/ops/exports') && method === 'POST') {
      const body = JSON.parse(init.body);
      const job = { exportId: body.exportId ?? 'export-new', teamId: 'team-1', commandId: body.commandId, format: 'jsonl', state: 'queued', attempts: 0, maxAttempts: body.maxAttempts ?? 3, maxRows: body.maxRows ?? 1000, maxBytes: body.maxBytes ?? 1048576, rowCount: 0, bytes: 0, restricted: true, source: 'inventory-summary-only' };
      ops.exports.unshift(job);
      return json({ ok: true, job, executed: true });
    }
    if (path.endsWith('/ops/cleanup')) {
      const body = JSON.parse(init.body);
      if (body.mode === 'backups') ops.backups = ops.backups.slice(0, Math.max(1, body.keepCount ?? 2));
      if (body.mode === 'exports') ops.exports = ops.exports.slice(0, 1);
      return json({ ok: true, mode: body.mode, removed: 1, kept: 1, protected: 0, failed: 0, removedIds: ['old-artifact'], executed: true });
    }
    return json({ error: { code: 'not_found', message: 'not found', retryable: false } }, 404);
  };
  const panel = createWorkspaceConsole({ teamId: 'team-1', fetchImpl: fakeFetch, settings, collaboration, audit, copyText: async () => {} });
  const mounted = panel.mount(root);
  window.__consoleDemo = { panel, controller: panel.controller, mounted, requests, failNextLeaderMode: () => { leaderModeFails += 1; } };
  return window.__consoleDemo;
}
