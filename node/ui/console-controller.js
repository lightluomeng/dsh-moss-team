import { uiError, toUiError } from './errors.js';
import {
  normalizeWorkspaceConfig,
  normalizeModelPolicy,
  normalizeCommander, normalizeLeaderMode,
  normalizeCoop,
  normalizeRuntimeSummary,
  normalizeCollaboration,
  normalizeAuditDiagnostics,
  normalizeAuditPage,
  normalizeSaveAck,
  normalizeStateAck,
  AUDIT_KINDS
} from './console-dto.js';
import { createOpsController } from './ops-controller.js';

const SECTIONS = new Set(['settings', 'collaboration', 'ops', 'audit']);
const TOOL_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$/;
const MEMBER_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const ROLE_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const isRecord = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const initialSettings = () => ({
  phase: 'idle',
  loading: false,
  errors: { config: null, modelPolicy: null, commander: null, leaderMode: null, coop: null, runtime: null },
  config: null,
  configDraft: { values: {}, fieldErrors: {}, error: null, pending: false, receipt: null, failed: null, reloadRequired: false, copiedKey: null, focusField: null, noop: false },
  modelPolicy: null,
  modelDraft: { defaultModel: '', roles: {}, error: null, pending: false, receipt: null, failed: null, noop: false },
  commander: null,
  commanderAction: { pending: false, error: null, receipt: null, failed: null, whitelistDraft: '', whitelistDirty: false },
  leaderMode: null,
  leaderModeAction: { pending: false, error: null, receipt: null, failed: null },
  coop: null,
  coopAction: { pending: false, error: null, receipt: null, failed: null, ttlSeconds: '' },
  runtime: null,
  runtimeAction: { pending: false, error: null, receipt: null, failed: null }
});

const initialCollaboration = () => ({
  phase: 'idle',
  loading: false,
  data: null,
  error: null,
  dialog: null,
  action: { pending: false, error: null, receipt: null, failed: null, reloadRequired: false }
});

const initialAudit = () => ({
  phase: 'idle',
  diagnostics: null,
  error: null,
  query: { kind: '', cursor: null, items: [], nextCursor: null, hasMore: false, loading: false, error: null, loaded: false, totalMatched: 0 }
});

function normalizeError(error) {
  const normalized = toUiError(error);
  if (isRecord(error?.fields)) {
    const fields = {};
    for (const [key, value] of Object.entries(error.fields)) if (typeof value === 'string' && value) fields[key] = value;
    if (Object.keys(fields).length > 0) normalized.fields = fields;
  }
  return normalized;
}

function formatFieldInput(field, value) {
  if (field.type === 'boolean') return value === true;
  if (field.type === 'number') return String(value ?? '');
  if (field.type === 'json') return JSON.stringify(value ?? null, null, 2);
  return String(value ?? '');
}

function convertFieldInput(field, input) {
  if (field.type === 'boolean') return input === true;
  if (field.type === 'number') {
    if (typeof input !== 'string' || input.trim() === '' || !Number.isFinite(Number(input))) throw uiError('invalid_action', '请输入有效数字', { retryable: false });
    return Number(input);
  }
  if (field.type === 'json') {
    if (typeof input !== 'string') throw uiError('invalid_action', '请输入有效 JSON', { retryable: false });
    let parsed;
    try {
      parsed = JSON.parse(input);
    } catch {
      throw uiError('invalid_action', 'JSON 格式不正确', { retryable: false });
    }
    if (parsed === null || typeof parsed !== 'object') throw uiError('invalid_action', '该字段必须是 JSON 对象或数组', { retryable: false });
    return parsed;
  }
  const text = typeof input === 'string' ? input : String(input ?? '');
  if (field.type === 'select' && field.options.length > 0 && !field.options.some(([value]) => value === text)) throw uiError('invalid_action', '不在允许选项内', { retryable: false });
  if (field.required && text.trim() === '') throw uiError('invalid_action', '此字段必填', { retryable: false });
  return text;
}

function configDraftValues(config) {
  const values = {};
  for (const field of config.fields) values[field.key] = formatFieldInput(field, field.value);
  return values;
}

function draftConfig(config) {
  return { defaultModel: config.defaultModel ?? '', roles: Object.fromEntries(config.roles.map((role) => [role.role, { defaultModel: role.defaultModel ?? '', allowedModels: [...role.allowedModels] }])) };
}

function parseWhitelistText(text) {
  const raw = typeof text === 'string' ? text : '';
  const names = raw.split(/[,，\n]+/).map((item) => item.trim()).filter(Boolean);
  const unique = [...new Set(names)];
  if (unique.length > 256) throw uiError('invalid_action', '白名单条目过多', { retryable: false });
  for (const name of unique) if (!TOOL_NAME.test(name)) throw uiError('invalid_action', '白名单包含非法工具名', { retryable: false });
  return unique;
}

const fingerprintOf = (value) => JSON.stringify(value);

export function createWorkspaceConsoleController({ teamId, settings = null, collaboration = null, audit = null, ops = null, now = () => Date.now(), generateId = () => Math.random().toString(36).slice(2, 10), copyText = undefined, onRestored = undefined } = {}) {
  if (typeof teamId !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(teamId)) throw uiError('invalid_params', '团队标识非法', { retryable: false });
  const opsController = ops && (typeof ops.refreshAll === 'function') && ops.getState ? ops : createOpsController({ client: ops, teamId, now, generateId: () => generateId(), onRestored });
  const state = {
    section: 'settings',
    teamId,
    capabilities: {
      settings: Boolean(settings),
      collaboration: Boolean(collaboration),
      audit: Boolean(audit),
      ops: Boolean(opsController.getState().available)
    },
    settings: initialSettings(),
    collaboration: initialCollaboration(),
    audit: initialAudit(),
    ops: opsController.getState()
  };
  const listeners = new Set();
  const getState = () => state;
  const subscribe = (listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  const emit = () => {
    state.ops = opsController.getState();
    for (const listener of [...listeners]) {
      try {
        listener(state);
      } catch {}
    }
  };
  const unsubscribeOps = opsController.subscribe(() => emit());
  let settingsToken = 0;
  let collabToken = 0;
  let auditToken = 0;
  let commanderSeq = 0;
  let leaderModeSeq = 0;
  let coopSeq = 0;
  let runtimeSeq = 0;
  const updateSettings = (patch) => {
    state.settings = { ...state.settings, ...patch };
    emit();
  };
  const updateDraft = (patch) => {
    state.settings.configDraft = { ...state.settings.configDraft, ...patch };
    emit();
  };
  const updateModelDraft = (patch) => {
    state.settings.modelDraft = { ...state.settings.modelDraft, ...patch };
    emit();
  };
  const updateCommanderAction = (patch) => {
    state.settings.commanderAction = { ...state.settings.commanderAction, ...patch };
    emit();
  };
  const updateCoopAction = (patch) => {
    state.settings.coopAction = { ...state.settings.coopAction, ...patch };
    emit();
  };
  const updateRuntimeAction = (patch) => {
    state.settings.runtimeAction = { ...state.settings.runtimeAction, ...patch };
    emit();
  };
  const updateCollab = (patch) => {
    state.collaboration = { ...state.collaboration, ...patch };
    emit();
  };
  const setSettingError = (key, error) => {
    state.settings = { ...state.settings, errors: { ...state.settings.errors, [key]: error } };
    emit();
  };

  const loadConfig = async ({ silent = false } = {}) => {
    if (!settings || typeof settings.getConfig !== 'function') {
      setSettingError('config', uiError('tool_gateway_unavailable', '设置代理尚未接入', { retryable: true }));
      return false;
    }
    if (!silent) setSettingError('config', null);
    try {
      const data = normalizeWorkspaceConfig(await settings.getConfig());
      state.settings.config = data;
      state.settings.errors = { ...state.settings.errors, config: null };
      state.settings.configDraft = { values: configDraftValues(data), fieldErrors: {}, error: null, pending: false, receipt: null, failed: null, reloadRequired: false, copiedKey: null, focusField: null, noop: false };
      emit();
      return true;
    } catch (error) {
      setSettingError('config', normalizeError(error));
      return false;
    }
  };
  const loadModelPolicy = async ({ silent = false } = {}) => {
    if (!settings || typeof settings.getModelPolicy !== 'function') {
      setSettingError('modelPolicy', uiError('tool_gateway_unavailable', '设置代理尚未接入', { retryable: true }));
      return false;
    }
    if (!silent) setSettingError('modelPolicy', null);
    try {
      const data = normalizeModelPolicy(await settings.getModelPolicy());
      state.settings.modelPolicy = data;
      state.settings.errors = { ...state.settings.errors, modelPolicy: null };
      state.settings.modelDraft = { ...draftConfig(data), error: null, pending: false, receipt: null, failed: null, noop: false };
      emit();
      return true;
    } catch (error) {
      setSettingError('modelPolicy', normalizeError(error));
      return false;
    }
  };
  const applyCommander = (data) => {
    state.settings.commander = data;
    state.settings.errors = { ...state.settings.errors, commander: null };
    state.settings.commanderAction = { ...state.settings.commanderAction, whitelistDraft: data.whitelist.join('\n'), whitelistDirty: false, error: null, failed: null };
    emit();
  };
  const loadCommander = async ({ silent = false } = {}) => {
    if (!settings || typeof settings.getCommander !== 'function') {
      setSettingError('commander', uiError('tool_gateway_unavailable', '设置代理尚未接入', { retryable: true }));
      return false;
    }
    if (!silent) setSettingError('commander', null);
    try {
      const data = normalizeCommander(await settings.getCommander());
      applyCommander(data);
      return true;
    } catch (error) {
      setSettingError('commander', normalizeError(error));
      return false;
    }
  };
  const applyLeaderMode = (data) => {
    state.settings.leaderMode = data;
    state.settings.errors = { ...state.settings.errors, leaderMode: null };
    state.settings.leaderModeAction = { ...state.settings.leaderModeAction, error: null, failed: null };
    emit();
  };
  const loadLeaderMode = async ({ silent = false } = {}) => {
    if (!settings || typeof settings.getLeaderMode !== 'function') {
      state.settings.leaderMode = null;
      emit();
      return true;
    }
    if (!silent) setSettingError('leaderMode', null);
    try {
      const data = normalizeLeaderMode(await settings.getLeaderMode());
      applyLeaderMode(data);
      return true;
    } catch (error) {
      setSettingError('leaderMode', normalizeError(error));
      return false;
    }
  };
  const applyCoop = (data, { preserveDraft = false } = {}) => {
    const existingDraft = state.settings.coopAction.ttlSeconds;
    state.settings.coop = data;
    state.settings.errors = { ...state.settings.errors, coop: null };
    state.settings.coopAction = { ...state.settings.coopAction, ttlSeconds: preserveDraft && existingDraft ? existingDraft : String(data.ttlMs > 0 ? Math.max(1, Math.round(data.ttlMs / 1000)) : 600), error: null, failed: null };
    emit();
  };
  const loadCoop = async ({ silent = false } = {}) => {
    if (!settings || typeof settings.getCoop !== 'function') {
      setSettingError('coop', uiError('tool_gateway_unavailable', '设置代理尚未接入', { retryable: true }));
      return false;
    }
    if (!silent) setSettingError('coop', null);
    try {
      const data = normalizeCoop(await settings.getCoop());
      applyCoop(data);
      return true;
    } catch (error) {
      setSettingError('coop', normalizeError(error));
      return false;
    }
  };
  const loadRuntime = async ({ silent = false } = {}) => {
    if (!settings || typeof settings.getRuntime !== 'function') {
      setSettingError('runtime', uiError('tool_gateway_unavailable', '设置代理尚未接入', { retryable: true }));
      return false;
    }
    if (!silent) setSettingError('runtime', null);
    try {
      const data = normalizeRuntimeSummary(await settings.getRuntime());
      state.settings.runtime = data;
      state.settings.errors = { ...state.settings.errors, runtime: null };
      emit();
      return true;
    } catch (error) {
      setSettingError('runtime', normalizeError(error));
      return false;
    }
  };
  const loadSettings = async () => {
    settingsToken += 1;
    const token = settingsToken;
    state.settings = { ...state.settings, phase: state.settings.config || state.settings.commander || state.settings.modelPolicy ? 'refreshing' : 'loading', loading: true };
    emit();
    const results = await Promise.all([loadConfig(), loadModelPolicy(), loadCommander(), loadLeaderMode(), loadCoop(), loadRuntime()]);
    if (token !== settingsToken) return false;
    const anyData = Boolean(state.settings.config || state.settings.modelPolicy || state.settings.commander || state.settings.leaderMode || state.settings.coop || state.settings.runtime);
    state.settings = { ...state.settings, loading: false, phase: anyData ? 'ready' : 'error' };
    emit();
    return results.every(Boolean);
  };

  const updateConfigValue = (key, value) => {
    const config = state.settings.config;
    const draft = state.settings.configDraft;
    if (!config || draft.pending) return;
    const field = config.fields.find((item) => item.key === key);
    if (!field || config.readOnly || field.readOnly) return;
    const nextErrors = { ...draft.fieldErrors };
    delete nextErrors[key];
    state.settings.configDraft = {
      ...draft,
      values: { ...draft.values, [key]: field.type === 'boolean' ? value === true : String(value ?? '') },
      fieldErrors: nextErrors,
      error: null,
      receipt: null,
      noop: false,
      copiedKey: null
    };
    emit();
  };
  const resetConfigDraft = () => {
    const config = state.settings.config;
    if (!config) return;
    state.settings.configDraft = { values: configDraftValues(config), fieldErrors: {}, error: null, pending: false, receipt: null, failed: null, reloadRequired: false, copiedKey: null, focusField: null, noop: false };
    emit();
  };
  const focusConfigField = (key) => {
    if (!state.settings.config?.fields.some((field) => field.key === key)) return;
    updateDraft({ focusField: key });
  };
  const clearConfigFocus = () => {
    if (state.settings.configDraft.focusField !== null) updateDraft({ focusField: null });
  };
  const copyConfigValue = async (key) => {
    const config = state.settings.config;
    const field = config?.fields.find((item) => item.key === key);
    if (!field) return false;
    const value = String(state.settings.configDraft.values[key] ?? '');
    try {
      if (typeof copyText === 'function') await copyText(value);
      else if (globalThis.navigator?.clipboard?.writeText) await globalThis.navigator.clipboard.writeText(value);
      else throw new Error('clipboard unavailable');
      updateDraft({ copiedKey: key, error: null });
      return true;
    } catch (error) {
      updateDraft({ copiedKey: null, error: uiError('copy_failed', '复制失败，请手动选择文本复制', { retryable: false }) });
      return false;
    }
  };
  const saveConfig = async () => {
    const config = state.settings.config;
    const draft = state.settings.configDraft;
    if (!config || !settings || typeof settings.saveConfig !== 'function') {
      const error = uiError('tool_gateway_unavailable', '设置代理尚未接入', { retryable: true });
      updateDraft({ error });
      return { ok: false, error };
    }
    if (config.readOnly) {
      const error = uiError('read_only', '当前配置为只读，无法保存', { retryable: false });
      updateDraft({ error });
      return { ok: false, error };
    }
    if (draft.pending) return { ok: false, error: uiError('busy', undefined, { retryable: true }) };
    const patch = {};
    const fieldErrors = {};
    for (const field of config.fields) {
      if (field.readOnly) continue;
      const input = draft.values[field.key];
      if (input === formatFieldInput(field, field.value)) continue;
      try {
        const converted = convertFieldInput(field, input);
        if (JSON.stringify(converted) !== JSON.stringify(field.value)) patch[field.key] = converted;
      } catch (error) {
        fieldErrors[field.key] = normalizeError(error).message;
      }
    }
    if (Object.keys(fieldErrors).length > 0) {
      const error = uiError('invalid_action', '请修正标记的配置字段', { retryable: false });
      error.fields = fieldErrors;
      updateDraft({ fieldErrors, error, receipt: null, noop: false });
      return { ok: false, error };
    }
    if (Object.keys(patch).length === 0) {
      updateDraft({ fieldErrors: {}, error: null, receipt: null, noop: true });
      return { ok: true, noop: true };
    }
    const failed = draft.failed;
    const fp = fingerprintOf({ patch, expectedRevision: config.revision });
    const commandId = failed && failed.fingerprint === fp ? failed.commandId : `config-${generateId()}`;
    updateDraft({ pending: true, error: null, receipt: null, failed: null, noop: false });
    try {
      const ack = normalizeSaveAck(await settings.saveConfig({ patch, expectedRevision: config.revision, commandId }), { requireRevision: true });
      const fields = config.fields.map((field) => Object.prototype.hasOwnProperty.call(patch, field.key) ? { ...field, value: patch[field.key] } : field);
      const updated = { ...config, revision: ack.revision, fields };
      const changedFields = ack.changedFields.length > 0 ? ack.changedFields : Object.keys(patch);
      const restartRequired = ack.restartRequired || changedFields.some((key) => fields.find((field) => field.key === key)?.restartRequired === true || config.restartRequiredFields.includes(key));
      state.settings.config = updated;
      state.settings.configDraft = { values: configDraftValues(updated), fieldErrors: {}, error: null, pending: false, receipt: { tool: 'settings.config', commandId, executed: ack.executed, revision: ack.revision, changedFields, restartRequired, atMs: now() }, failed: null, reloadRequired: false, copiedKey: null, focusField: null, noop: false };
      emit();
      return { ok: true, receipt: state.settings.configDraft.receipt };
    } catch (error) {
      const normalized = normalizeError(error);
      const errors = {};
      if (normalized.fields) {
        for (const [key, message] of Object.entries(normalized.fields)) if (config.fields.some((field) => field.key === key)) errors[key] = message;
      }
      const reloadRequired = typeof normalized.code === 'string' && /revision_conflict|config_conflict|stale_revision/.test(normalized.code);
      state.settings.configDraft = { ...state.settings.configDraft, pending: false, error: normalized, fieldErrors: errors, failed: { fingerprint: fp, commandId, patch, expectedRevision: config.revision }, reloadRequired: reloadRequired || draft.reloadRequired };
      emit();
      return { ok: false, error: normalized };
    }
  };

  const updateModelDefault = (role, modelId) => {
    const policy = state.settings.modelPolicy;
    const draft = state.settings.modelDraft;
    if (!policy || policy.readOnly || draft.pending) return;
    const allowed = new Set(policy.availableModels.map((model) => model.id));
    if (modelId !== '' && !allowed.has(modelId)) return;
    if (role === '__default__') state.settings.modelDraft = { ...draft, defaultModel: modelId, error: null, receipt: null, noop: false };
    else if (draft.roles[role]) state.settings.modelDraft = { ...draft, roles: { ...draft.roles, [role]: { ...draft.roles[role], defaultModel: modelId } }, error: null, receipt: null, noop: false };
    else return;
    emit();
  };
  const toggleModelAllowed = (role, modelId) => {
    const policy = state.settings.modelPolicy;
    const draft = state.settings.modelDraft;
    if (!policy || policy.readOnly || draft.pending || !draft.roles[role]) return;
    if (!policy.availableModels.some((model) => model.id === modelId)) return;
    const current = new Set(draft.roles[role].allowedModels);
    if (current.has(modelId)) current.delete(modelId);
    else current.add(modelId);
    const allowedModels = policy.availableModels.map((model) => model.id).filter((id) => current.has(id));
    state.settings.modelDraft = { ...draft, roles: { ...draft.roles, [role]: { ...draft.roles[role], allowedModels } }, error: null, receipt: null, noop: false };
    emit();
  };
  const resetModelDraft = () => {
    if (!state.settings.modelPolicy) return;
    state.settings.modelDraft = { ...draftConfig(state.settings.modelPolicy), error: null, pending: false, receipt: null, failed: null, noop: false };
    emit();
  };
  const saveModelPolicy = async () => {
    const policy = state.settings.modelPolicy;
    const draft = state.settings.modelDraft;
    if (!policy || !settings || typeof settings.saveModelPolicy !== 'function') {
      const error = uiError('tool_gateway_unavailable', '设置代理尚未接入', { retryable: true });
      updateModelDraft({ error });
      return { ok: false, error };
    }
    if (policy.readOnly) {
      const error = uiError('read_only', '模型策略为只读，无法保存', { retryable: false });
      updateModelDraft({ error });
      return { ok: false, error };
    }
    if (draft.pending) return { ok: false, error: uiError('busy', undefined, { retryable: true }) };
    const available = new Set(policy.availableModels.map((model) => model.id));
    const roles = policy.roles.map((role) => {
      const values = draft.roles[role.role] ?? { defaultModel: '', allowedModels: [] };
      return { role: role.role, defaultModel: values.defaultModel || null, allowedModels: [...values.allowedModels] };
    });
    const err = (message) => {
      const error = uiError('invalid_action', message, { retryable: false });
      updateModelDraft({ error });
      return { ok: false, error };
    };
    if (draft.defaultModel && !available.has(draft.defaultModel)) return err('默认模型不在可用模型列表内');
    for (const role of roles) {
      if (role.defaultModel && !available.has(role.defaultModel)) return err(`角色 ${role.role} 的默认模型不可用`);
      if (role.allowedModels.some((id) => !available.has(id))) return err(`角色 ${role.role} 允许模型列表含不可用模型`);
      if (role.defaultModel && role.allowedModels.length > 0 && !role.allowedModels.includes(role.defaultModel)) return err(`角色 ${role.role} 的默认模型不在允许范围`);
    }
    const nextPolicy = { defaultModel: draft.defaultModel || null, roles };
    const currentPolicy = { defaultModel: policy.defaultModel ?? null, roles: policy.roles.map((role) => ({ role: role.role, defaultModel: role.defaultModel ?? null, allowedModels: [...role.allowedModels] })) };
    if (fingerprintOf(nextPolicy) === fingerprintOf(currentPolicy)) {
      updateModelDraft({ error: null, receipt: null, noop: true });
      return { ok: true, noop: true };
    }
    const failed = draft.failed;
    const fp = fingerprintOf({ policy: nextPolicy, expectedRevision: policy.revision });
    const commandId = failed && failed.fingerprint === fp ? failed.commandId : `model-policy-${generateId()}`;
    updateModelDraft({ pending: true, error: null, receipt: null, failed: null, noop: false });
    try {
      const ack = normalizeSaveAck(await settings.saveModelPolicy({ policy: nextPolicy, expectedRevision: policy.revision, commandId }), { requireRevision: true });
      const updated = { ...policy, revision: ack.revision, defaultModel: nextPolicy.defaultModel, roles: policy.roles.map((role) => {
        const draftRole = roles.find((item) => item.role === role.role);
        return { ...role, defaultModel: draftRole.defaultModel, allowedModels: [...draftRole.allowedModels] };
      }) };
      state.settings.modelPolicy = updated;
      state.settings.modelDraft = { ...draftConfig(updated), error: null, pending: false, receipt: { tool: 'settings.modelPolicy', commandId, executed: ack.executed, revision: ack.revision, atMs: now() }, failed: null, noop: false };
      emit();
      return { ok: true, receipt: state.settings.modelDraft.receipt };
    } catch (error) {
      const normalized = normalizeError(error);
      state.settings.modelDraft = { ...draft, pending: false, error: normalized, failed: { fingerprint: fp, commandId, policy: nextPolicy, expectedRevision: policy.revision } };
      emit();
      return { ok: false, error: normalized };
    }
  };

  const updateCommanderWhitelist = (text) => {
    const commander = state.settings.commander;
    if (!commander || commander.readOnly || state.settings.commanderAction.pending) return;
    const next = String(text ?? '');
    let normalized = [];
    try {
      normalized = parseWhitelistText(next);
    } catch {}
    state.settings.commanderAction = { ...state.settings.commanderAction, whitelistDraft: next, whitelistDirty: next !== commander.whitelist.join('\n'), error: null, receipt: null, failed: null };
    emit();
  };
  const setCommanderInternal = async (payload) => {
    const commander = state.settings.commander;
    const action = state.settings.commanderAction;
    if (!commander || !settings || typeof settings.setCommander !== 'function') {
      const error = uiError('tool_gateway_unavailable', '设置代理尚未接入', { retryable: true });
      updateCommanderAction({ error });
      return { ok: false, error };
    }
    if (commander.readOnly) {
      const error = uiError('read_only', '指挥官状态为只读，无法修改', { retryable: false });
      updateCommanderAction({ error });
      return { ok: false, error };
    }
    if (action.pending) return { ok: false, error: uiError('busy', undefined, { retryable: true }) };
    const fp = fingerprintOf({ payload, expectedLeaderEpoch: commander.leaderEpoch });
    const commandId = action.failed && action.failed.fingerprint === fp ? action.failed.commandId : `commander-${generateId()}`;
    const seq = ++commanderSeq;
    updateCommanderAction({ pending: true, error: null, receipt: null, failed: null });
    try {
      const ack = normalizeStateAck(await settings.setCommander({ ...payload, expectedLeaderEpoch: commander.leaderEpoch, commandId }), normalizeCommander, '指挥官');
      if (seq !== commanderSeq) return { ok: false, error: uiError('cancelled', '响应已过期', { retryable: true }) };
      applyCommander(ack.state);
      state.settings.commanderAction = { ...state.settings.commanderAction, pending: false, error: null, failed: null, whitelistDraft: ack.state.whitelist.join('\n'), whitelistDirty: false, receipt: { tool: 'settings.commander', commandId, executed: ack.executed, enabled: ack.state.enabled, whitelistRevision: ack.state.whitelistRevision, atMs: now() } };
      emit();
      return { ok: true, receipt: state.settings.commanderAction.receipt };
    } catch (error) {
      const normalized = normalizeError(error);
      if (seq === commanderSeq) {
        state.settings.commanderAction = { ...state.settings.commanderAction, pending: false, error: normalized, failed: { fingerprint: fp, commandId, payload }, whitelistDirty: payload.whitelist ? true : state.settings.commanderAction.whitelistDirty };
        emit();
        if (['stale_leader_epoch', 'leader_epoch_required', 'forbidden'].includes(normalized.code)) void loadCommander({ silent: true });
      }
      return { ok: false, error: normalized };
    }
  };
  const toggleCommander = (enabled) => setCommanderInternal({ enabled: enabled === true });
  const saveCommanderWhitelist = async () => {
    let whitelist;
    try {
      whitelist = parseWhitelistText(state.settings.commanderAction.whitelistDraft);
    } catch (error) {
      const normalized = normalizeError(error);
      updateCommanderAction({ error: normalized });
      return { ok: false, error: normalized };
    }
    return setCommanderInternal({ enabled: state.settings.commander?.enabled === true, whitelist });
  };

  const setLeaderMode = async (mode, { heroToolBlacklist = undefined } = {}) => {
    const current = state.settings.leaderMode;
    const action = state.settings.leaderModeAction;
    if (!current || !settings || typeof settings.setLeaderMode !== 'function') {
      const error = uiError('tool_gateway_unavailable', 'Leader 模式接口尚未接入', { retryable: true });
      state.settings.leaderModeAction = { ...action, error, failed: null };
      emit();
      return { ok: false, error };
    }
    if (current.readOnly) {
      const error = uiError('read_only', 'Leader 模式为只读，无法修改', { retryable: false });
      state.settings.leaderModeAction = { ...action, error, failed: null };
      emit();
      return { ok: false, error };
    }
    if (action.pending) return { ok: false, error: uiError('busy', '保存中，请等待当前提交完成', { retryable: true }) };
    const payload = { mode, ...(Array.isArray(heroToolBlacklist) ? { heroToolBlacklist } : {}) };
    if (!['normal', 'commander', 'hero'].includes(mode) || !current.valid) {
      const error = uiError('invalid_leader_mode', '模式状态无效，无法保存，请刷新后重试', { retryable: true });
      state.settings.leaderModeAction = { ...action, error, failed: null };
      emit();
      return { ok: false, error };
    }
    if (action.failed === null && current.valid && current.mode === mode && !Array.isArray(heroToolBlacklist)) return { ok: true, noop: true };
    const fp = fingerprintOf({ payload, expectedLeaderEpoch: current.leaderEpoch });
    const commandId = action.failed && action.failed.fingerprint === fp ? action.failed.commandId : `leader-mode-${generateId()}`;
    const seq = ++leaderModeSeq;
    state.settings.leaderModeAction = { ...action, pending: true, error: null, receipt: null, failed: null };
    emit();
    try {
      const ack = normalizeStateAck(await settings.setLeaderMode({ ...payload, expectedLeaderEpoch: current.leaderEpoch, commandId }), normalizeLeaderMode, 'Leader 模式');
      if (seq !== leaderModeSeq) return { ok: false, error: uiError('cancelled', '响应已过期', { retryable: true }) };
      state.settings.leaderMode = ack.state;
      state.settings.errors = { ...state.settings.errors, leaderMode: null };
      state.settings.leaderModeAction = { pending: false, error: null, failed: null, receipt: { tool: 'settings.leader-mode', commandId, executed: ack.executed, mode: ack.state.mode, revision: ack.state.revision, atMs: now() } };
      emit();
      return { ok: true, receipt: state.settings.leaderModeAction.receipt };
    } catch (error) {
      const normalized = normalizeError(error);
      if (seq === leaderModeSeq) {
        state.settings.leaderModeAction = { ...state.settings.leaderModeAction, pending: false, error: normalized, failed: { fingerprint: fp, commandId, payload } };
        emit();
        if (['stale_leader_epoch', 'leader_epoch_required', 'forbidden', 'leader_mode_state_invalid'].includes(normalized.code)) void loadLeaderMode({ silent: true });
      }
      return { ok: false, error: normalized };
    }
  };

  const updateCoopTtl = (text) => {
    if (!state.settings.coop || state.settings.coop.readOnly || state.settings.coopAction.pending) return;
    state.settings.coopAction = { ...state.settings.coopAction, ttlSeconds: String(text ?? ''), error: null, receipt: null, failed: null };
    emit();
  };
  const toggleCoop = async (enabled) => {
    const coop = state.settings.coop;
    const action = state.settings.coopAction;
    if (!coop || !settings || typeof settings.setCoop !== 'function') {
      const error = uiError('tool_gateway_unavailable', '设置代理尚未接入', { retryable: true });
      updateCoopAction({ error });
      return { ok: false, error };
    }
    if (coop.readOnly) {
      const error = uiError('read_only', '协同状态为只读，无法修改', { retryable: false });
      updateCoopAction({ error });
      return { ok: false, error };
    }
    if (action.pending) return { ok: false, error: uiError('busy', undefined, { retryable: true }) };
    let ttlMs;
    if (enabled === true) {
      const seconds = Number(String(action.ttlSeconds).trim());
      if (!Number.isInteger(seconds) || seconds < 30 || seconds > 86400) {
        const error = uiError('invalid_action', '协同 TTL 必须是 30..86400 秒的整数', { retryable: false });
        updateCoopAction({ error });
        return { ok: false, error };
      }
      ttlMs = seconds * 1000;
    }
    const payload = { enabled: enabled === true, ...(ttlMs !== undefined ? { ttlMs } : {}) };
    const fp = fingerprintOf({ payload, expectedLeaderEpoch: coop.leaderEpoch });
    const commandId = action.failed && action.failed.fingerprint === fp ? action.failed.commandId : `coop-${generateId()}`;
    const seq = ++coopSeq;
    updateCoopAction({ pending: true, error: null, receipt: null, failed: null });
    try {
      const ack = normalizeStateAck(await settings.setCoop({ ...payload, expectedLeaderEpoch: coop.leaderEpoch, commandId }), normalizeCoop, '协同');
      if (seq !== coopSeq) return { ok: false, error: uiError('cancelled', '响应已过期', { retryable: true }) };
      applyCoop(ack.state, { preserveDraft: true });
      state.settings.coopAction = { ...state.settings.coopAction, pending: false, error: null, failed: null, receipt: { tool: 'settings.coop', commandId, executed: ack.executed, enabled: ack.state.enabled, status: ack.state.status, expiresAtMs: ack.state.expiresAtMs, atMs: now() } };
      emit();
      return { ok: true, receipt: state.settings.coopAction.receipt };
    } catch (error) {
      const normalized = normalizeError(error);
      if (seq === coopSeq) {
        state.settings.coopAction = { ...state.settings.coopAction, pending: false, error: normalized, failed: { fingerprint: fp, commandId, payload } };
        emit();
        if (['stale_leader_epoch', 'leader_epoch_required', 'forbidden'].includes(normalized.code)) void loadCoop({ silent: true });
      }
      return { ok: false, error: normalized };
    }
  };

  const toggleRuntimeFlag = async (key, enabled) => {
    const runtime = state.settings.runtime;
    const action = state.settings.runtimeAction;
    if (key !== 'patrol' && key !== 'behavior') return { ok: false, error: uiError('invalid_action', '运行项非法', { retryable: false }) };
    if (!runtime || !settings || typeof settings.setRuntimeToggle !== 'function') {
      const error = uiError('tool_gateway_unavailable', '设置代理尚未接入', { retryable: true });
      updateRuntimeAction({ error });
      return { ok: false, error };
    }
    if (runtime.readOnly) {
      const error = uiError('read_only', '运行摘要为只读，无法修改', { retryable: false });
      updateRuntimeAction({ error });
      return { ok: false, error };
    }
    if (action.pending) return { ok: false, error: uiError('busy', undefined, { retryable: true }) };
    const payload = { key, enabled: enabled === true };
    const fp = fingerprintOf({ payload, expectedLeaderEpoch: runtime.leaderEpoch });
    const commandId = action.failed && action.failed.fingerprint === fp ? action.failed.commandId : `runtime-${generateId()}`;
    const seq = ++runtimeSeq;
    updateRuntimeAction({ pending: true, error: null, receipt: null, failed: null });
    try {
      const ack = normalizeStateAck(await settings.setRuntimeToggle({ ...payload, expectedLeaderEpoch: runtime.leaderEpoch, commandId }), normalizeRuntimeSummary, '运行摘要');
      if (seq !== runtimeSeq) return { ok: false, error: uiError('cancelled', '响应已过期', { retryable: true }) };
      state.settings.runtime = ack.state;
      state.settings.runtimeAction = { pending: false, error: null, failed: null, receipt: { tool: 'settings.runtime', commandId, executed: ack.executed, key, enabled: ack.state[key].enabled, atMs: now() } };
      emit();
      return { ok: true, receipt: state.settings.runtimeAction.receipt };
    } catch (error) {
      const normalized = normalizeError(error);
      if (seq === runtimeSeq) {
        state.settings.runtimeAction = { ...state.settings.runtimeAction, pending: false, error: normalized, failed: { fingerprint: fp, commandId, payload } };
        emit();
        if (['stale_leader_epoch', 'leader_epoch_required', 'forbidden'].includes(normalized.code)) void loadRuntime({ silent: true });
      }
      return { ok: false, error: normalized };
    }
  };

  const loadCollaboration = async ({ silent = false } = {}) => {
    if (!collaboration || typeof collaboration.getCollaboration !== 'function') {
      state.collaboration = { ...state.collaboration, loading: false, phase: state.collaboration.data ? 'ready' : 'error', error: uiError('tool_gateway_unavailable', '协同代理尚未接入', { retryable: true }) };
      emit();
      return false;
    }
    collabToken += 1;
    const token = collabToken;
    if (!silent) updateCollab({ loading: true, error: null, phase: state.collaboration.data ? 'refreshing' : 'loading' });
    try {
      const data = normalizeCollaboration(await collaboration.getCollaboration());
      if (token !== collabToken) return false;
      state.collaboration = { ...state.collaboration, data, error: null, loading: false, phase: 'ready', action: { ...state.collaboration.action, reloadRequired: false } };
      emit();
      return true;
    } catch (error) {
      if (token !== collabToken) return false;
      state.collaboration = { ...state.collaboration, loading: false, phase: state.collaboration.data ? 'ready' : 'error', error: normalizeError(error) };
      emit();
      return false;
    }
  };
  const updateCollabDialog = (patch) => {
    if (!state.collaboration.dialog) return;
    state.collaboration = { ...state.collaboration, dialog: { ...state.collaboration.dialog, ...patch } };
    emit();
  };
  const closeCollabDialog = () => {
    if (state.collaboration.dialog?.busy) return;
    state.collaboration = { ...state.collaboration, dialog: null };
    emit();
  };
  const roleOptions = () => {
    const roles = state.collaboration.data?.roles ?? [];
    return roles.length > 0 ? roles.map((role) => [role.role, role.label]) : [['leader', 'leader'], ['member', 'member'], ['reviewer', 'reviewer'], ['analyst', 'analyst']];
  };
  const openMemberDialog = (memberId = null) => {
    const data = state.collaboration.data;
    if (!data || data.readOnly) return false;
    const existing = memberId ? data.members.find((member) => member.memberId === memberId) : null;
    if (memberId && !existing) return false;
    const options = roleOptions();
    const initialRole = existing?.role && options.some(([role]) => role === existing.role) ? existing.role : options[0][0];
    state.collaboration = {
      ...state.collaboration,
      dialog: {
        kind: 'memberUpsert',
        mode: existing ? 'edit' : 'add',
        title: existing ? '编辑成员' : '添加成员',
        memberId: existing?.memberId ?? null,
        fields: [
          { name: 'memberId', label: '成员 ID', type: 'text', value: existing?.memberId ?? '', readOnly: Boolean(existing) },
          { name: 'name', label: '名称', type: 'text', value: existing?.name ?? '' },
          { name: 'role', label: '角色', type: 'select', options, value: initialRole },
          { name: 'sessionId', label: '绑定会话 ID（可选，留空不绑定）', type: 'text', value: existing?.sessionId ?? '' }
        ],
        values: { memberId: existing?.memberId ?? '', name: existing?.name ?? '', role: initialRole, sessionId: existing?.sessionId ?? '' },
        error: null,
        busy: false,
        failed: null
      }
    };
    emit();
    return true;
  };
  const openChangeRoleDialog = (memberId) => {
    const data = state.collaboration.data;
    if (!data || data.readOnly) return false;
    const member = data.members.find((item) => item.memberId === memberId);
    if (!member) return false;
    const options = roleOptions();
    const initialRole = options.some(([role]) => role === member.role) ? member.role : options[0][0];
    state.collaboration = {
      ...state.collaboration,
      dialog: { kind: 'changeRole', title: `调整角色：${member.name}`, memberId, fields: [{ name: 'role', label: '角色', type: 'select', options, value: initialRole }], values: { role: initialRole }, error: null, busy: false, failed: null }
    };
    emit();
    return true;
  };
  const openRoleDialog = (roleName) => {
    const data = state.collaboration.data;
    if (!data || data.readOnly) return false;
    const role = data.roles.find((item) => item.role === roleName);
    if (!role) return false;
    state.collaboration = {
      ...state.collaboration,
      dialog: {
        kind: 'rolePermissions',
        title: `编辑角色权限：${role.label}`,
        role: role.role,
        availablePermissions: [...role.availablePermissions],
        permissions: [...role.permissions],
        error: null,
        busy: false,
        failed: null
      }
    };
    emit();
    return true;
  };
  const updateCollabDialogField = (name, value) => {
    const dialog = state.collaboration.dialog;
    if (!dialog || dialog.busy || dialog.kind === 'rolePermissions') return;
    if (dialog.fields.some((field) => field.name === name && !field.readOnly)) {
      updateCollabDialog({ values: { ...dialog.values, [name]: String(value ?? '') }, error: null });
    }
  };
  const toggleRolePermission = (permission) => {
    const dialog = state.collaboration.dialog;
    if (!dialog || dialog.busy || dialog.kind !== 'rolePermissions') return;
    if (typeof permission !== 'string' || !dialog.availablePermissions.includes(permission)) return;
    const current = new Set(dialog.permissions);
    if (current.has(permission)) current.delete(permission);
    else current.add(permission);
    const permissions = dialog.availablePermissions.filter((item) => current.has(item));
    updateCollabDialog({ permissions, error: null });
  };
  const submitCollabDialog = async () => {
    const dialog = state.collaboration.dialog;
    const data = state.collaboration.data;
    const action = state.collaboration.action;
    if (!dialog) return { ok: false, error: uiError('invalid_action', '没有待提交的协同操作', { retryable: false }) };
    if (dialog.busy || action.pending) return { ok: false, error: uiError('busy', undefined, { retryable: true }) };
    if (!collaboration || !data) {
      const error = uiError('tool_gateway_unavailable', '协同代理尚未接入', { retryable: true });
      updateCollabDialog({ error });
      return { ok: false, error };
    }
    let call;
    let fp;
    let commandPrefix = 'collab';
    try {
      if (dialog.kind === 'memberUpsert') {
        const memberId = String(dialog.values.memberId ?? '').trim();
        const name = String(dialog.values.name ?? '').trim();
        const role = String(dialog.values.role ?? '').trim();
        const sessionId = String(dialog.values.sessionId ?? '').trim();
        if (!MEMBER_ID.test(memberId)) throw uiError('invalid_action', '成员 ID 非法', { retryable: false });
        if (!name || name.length > 120) throw uiError('invalid_action', '成员名称不能为空且不超过 120 字符', { retryable: false });
        if (!ROLE_NAME.test(role)) throw uiError('invalid_action', '角色非法', { retryable: false });
        if (sessionId && !MEMBER_ID.test(sessionId)) throw uiError('invalid_action', '会话 ID 非法', { retryable: false });
        const payload = { memberId, name, role, ...(sessionId ? { sessionId } : {}) };
        fp = fingerprintOf({ kind: dialog.kind, payload, rosterRevision: data.rosterRevision, leaderEpoch: data.leader.leaderEpoch });
        const commandId = dialog.failed?.fingerprint === fp ? dialog.failed.commandId : `${commandPrefix}-${generateId()}`;
        call = () => collaboration.upsertMember(payload, { expectedRosterRevision: data.rosterRevision, expectedLeaderEpoch: data.leader.leaderEpoch, commandId });
        dialog.commandId = commandId;
      } else if (dialog.kind === 'changeRole') {
        const role = String(dialog.values.role ?? '').trim();
        if (!ROLE_NAME.test(role)) throw uiError('invalid_action', '角色非法', { retryable: false });
        const payload = { memberId: dialog.memberId, role };
        fp = fingerprintOf({ kind: dialog.kind, payload, rosterRevision: data.rosterRevision, leaderEpoch: data.leader.leaderEpoch });
        const commandId = dialog.failed?.fingerprint === fp ? dialog.failed.commandId : `${commandPrefix}-${generateId()}`;
        call = () => collaboration.changeMemberRole(payload, { expectedRosterRevision: data.rosterRevision, expectedLeaderEpoch: data.leader.leaderEpoch, commandId });
        dialog.commandId = commandId;
      } else if (dialog.kind === 'rolePermissions') {
        if (!Array.isArray(dialog.permissions) || dialog.permissions.some((item) => !dialog.availablePermissions.includes(item))) throw uiError('invalid_action', '权限列表非法', { retryable: false });
        const payload = { role: dialog.role, permissions: [...dialog.permissions] };
        fp = fingerprintOf({ kind: dialog.kind, payload, leaderEpoch: data.leader.leaderEpoch });
        const commandId = dialog.failed?.fingerprint === fp ? dialog.failed.commandId : `${commandPrefix}-${generateId()}`;
        call = () => collaboration.setRolePermissions(payload, { expectedLeaderEpoch: data.leader.leaderEpoch, commandId });
        dialog.commandId = commandId;
      } else throw uiError('invalid_action', '未知协同操作', { retryable: false });
    } catch (error) {
      const normalized = normalizeError(error);
      updateCollabDialog({ error: normalized });
      return { ok: false, error: normalized };
    }
    state.collaboration = {
      ...state.collaboration,
      dialog: { ...dialog, busy: true, error: null },
      action: { ...action, pending: true, error: null, failed: null }
    };
    emit();
    try {
      const raw = await call();
      if (!isRecord(raw) || raw.ok !== true) throw uiError('invalid_response', '协同保存未确认成功', { retryable: true });
      const executed = raw.executed === false ? false : true;
      const receipt = { tool: dialog.kind === 'rolePermissions' ? 'collaboration.role.permissions' : dialog.kind === 'changeRole' ? 'collaboration.member.role' : 'collaboration.member.upsert', commandId: dialog.commandId, executed, rosterRevision: Number.isSafeInteger(raw.rosterRevision) ? raw.rosterRevision : null, atMs: now() };
      state.collaboration = {
        ...state.collaboration,
        dialog: null,
        action: { pending: false, error: null, failed: null, receipt, reloadRequired: false }
      };
      if (Number.isSafeInteger(raw.rosterRevision) && state.collaboration.data) state.collaboration.data = { ...state.collaboration.data, rosterRevision: raw.rosterRevision };
      emit();
      await loadCollaboration({ silent: true });
      return { ok: true, receipt };
    } catch (error) {
      const normalized = normalizeError(error);
      const reloadRequired = typeof normalized.code === 'string' && /conflict|stale_leader_epoch|leader_epoch_required|stale_revision/.test(normalized.code);
      state.collaboration = {
        ...state.collaboration,
        dialog: { ...dialog, busy: false, error: normalized, failed: { fingerprint: fp, commandId: dialog.commandId } },
        action: { pending: false, error: normalized, failed: { fingerprint: fp, commandId: dialog.commandId, dialogKind: dialog.kind }, receipt: null, reloadRequired }
      };
      emit();
      return { ok: false, error: normalized };
    }
  };

  const loadAuditDiagnostics = async ({ silent = false } = {}) => {
    if (!audit || typeof audit.getDiagnostics !== 'function') {
      state.audit = { ...state.audit, phase: state.audit.diagnostics ? 'ready' : 'error', error: uiError('tool_gateway_unavailable', '审计诊断代理尚未接入', { retryable: true }) };
      emit();
      return false;
    }
    auditToken += 1;
    const token = auditToken;
    if (!silent) {
      state.audit = { ...state.audit, phase: state.audit.diagnostics ? 'refreshing' : 'loading', error: null };
      emit();
    }
    try {
      const diagnostics = normalizeAuditDiagnostics(await audit.getDiagnostics());
      if (token !== auditToken) return false;
      state.audit = { ...state.audit, phase: 'ready', diagnostics, error: null };
      emit();
      return true;
    } catch (error) {
      if (token !== auditToken) return false;
      state.audit = { ...state.audit, phase: state.audit.diagnostics ? 'ready' : 'error', error: normalizeError(error) };
      emit();
      return false;
    }
  };
  const queryAudit = async ({ reset = false } = {}) => {
    if (!audit || typeof audit.query !== 'function') {
      const error = uiError('tool_gateway_unavailable', '审计诊断代理尚未接入', { retryable: true });
      state.audit = { ...state.audit, query: { ...state.audit.query, loading: false, error, loaded: true } };
      emit();
      return false;
    }
    const current = state.audit.query;
    if (current.loading) return false;
    if (!reset && current.loaded && !current.hasMore) return false;
    const kind = AUDIT_KINDS.includes(current.kind) ? current.kind : '';
    const cursor = reset ? undefined : current.nextCursor ?? undefined;
    state.audit = { ...state.audit, query: { ...current, kind, loading: true, error: null, ...(reset ? { items: [], nextCursor: null, hasMore: false, totalMatched: 0, loaded: false } : {}) } };
    emit();
    try {
      const page = normalizeAuditPage(await audit.query({ ...(kind ? { kind } : {}), ...(cursor ? { cursor } : {}), limit: 50 }));
      if (page.hasMore && !page.nextCursor) throw uiError('invalid_response', '审计分页缺少游标', { retryable: true });
      const existing = reset ? [] : state.audit.query.items;
      const seen = new Set(existing.map((item) => item.key));
      const additions = page.items.filter((item) => !seen.has(item.key));
      state.audit = { ...state.audit, query: { kind, cursor: page.nextCursor, items: [...existing, ...additions], nextCursor: page.nextCursor, hasMore: page.hasMore, loading: false, error: null, loaded: true, totalMatched: page.totalMatched } };
      emit();
      return true;
    } catch (error) {
      state.audit = { ...state.audit, query: { ...state.audit.query, kind, loading: false, error: normalizeError(error), loaded: true } };
      emit();
      return false;
    }
  };
  const setAuditKind = (kind) => {
    if (!AUDIT_KINDS.includes(kind)) return;
    state.audit = { ...state.audit, query: { ...state.audit.query, kind, items: [], nextCursor: null, hasMore: false, error: null, loaded: false, totalMatched: 0 } };
    emit();
    if (audit) void queryAudit({ reset: true });
  };
  const loadAudit = async () => {
    const ok = await loadAuditDiagnostics();
    await queryAudit({ reset: true });
    return ok;
  };

  const loadSection = (section) => {
    if (section === 'settings' && state.settings.phase === 'idle') return loadSettings();
    if (section === 'collaboration' && state.collaboration.phase === 'idle') return loadCollaboration();
    if (section === 'ops' && Object.values(state.ops.resources).every((resource) => resource.phase === 'idle')) return opsController.refreshAll();
    if (section === 'audit' && state.audit.phase === 'idle') return loadAudit();
    return Promise.resolve(true);
  };
  const setSection = (section) => {
    if (!SECTIONS.has(section)) return Promise.resolve(false);
    state.section = section;
    emit();
    return loadSection(section);
  };
  const start = async () => {
    await loadSection(state.section);
    return true;
  };
  const refreshCurrent = () => {
    if (state.section === 'settings') return loadSettings();
    if (state.section === 'collaboration') return loadCollaboration();
    if (state.section === 'ops') return opsController.refreshAll();
    if (state.section === 'audit') return loadAudit();
    return Promise.resolve(false);
  };
  const stop = () => {};
  const dispose = () => {
    unsubscribeOps?.();
    listeners.clear();
    for (const dialog of [state.settings.commanderAction, state.settings.coopAction]) {
      dialog.failed = null;
    }
  };

  const controller = {
    getState,
    subscribe,
    start,
    stop,
    dispose,
    setSection,
    refreshCurrent,
    loadSettings,
    loadConfig,
    loadModelPolicy,
    loadCommander,
    loadLeaderMode,
    setLeaderMode,
    loadCoop,
    loadRuntime,
    updateConfigValue,
    resetConfigDraft,
    focusConfigField,
    clearConfigFocus,
    copyConfigValue,
    saveConfig,
    updateModelDefault,
    toggleModelAllowed,
    resetModelDraft,
    saveModelPolicy,
    updateCommanderWhitelist,
    toggleCommander,
    saveCommanderWhitelist,
    updateCoopTtl,
    toggleCoop,
    toggleRuntimeFlag,
    loadCollaboration,
    openMemberDialog,
    openChangeRoleDialog,
    openRoleDialog,
    updateCollabDialogField,
    toggleRolePermission,
    closeCollabDialog,
    submitCollabDialog,
    loadAuditDiagnostics,
    queryAudit,
    setAuditKind,
    loadAudit,
    ops: opsController
  };
  return controller;
}

export const CONSOLE_CONTROLLER = Object.freeze({ createWorkspaceConsoleController });
