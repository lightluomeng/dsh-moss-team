const TEAM_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAX_FIELD = 256;
const MAX_DESCRIPTION = 1024;
const MAX_PROVIDERS = 128;
const MAX_MODELS_PER_PROVIDER = 512;
const MAX_TOTAL_MODELS = 4096;
const MAX_EFFORTS = 64;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

export class ModelPolicyAdapterError extends Error {
  constructor(code, message, { status = 400, retryable = false, cause = undefined } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'ModelPolicyAdapterError';
    this.code = code;
    this.status = status;
    this.retryable = retryable;
  }
}

const isRecord = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const fail = (code, message) => { throw new ModelPolicyAdapterError(code, message, { status: 400, retryable: false }); };

function requiredText(value, label, max, code = 'invalid_catalog') {
  if (typeof value !== 'string') fail(code, `${label} must be a non-empty string`);
  const text = value.trim();
  if (!text) fail(code, `${label} must be a non-empty string`);
  if (text.length > max) fail(code, `${label} exceeds length limit`);
  if (CONTROL_RE.test(text)) fail(code, `${label} contains control characters`);
  return text;
}

function catalogText(value, label, max, allowLayout = false) {
  if (typeof value !== 'string') fail('invalid_catalog', `${label} must be a string`);
  const text = value.trim();
  if (!text) fail('invalid_catalog', `${label} must be a non-empty string`);
  if (text.length > max) fail('invalid_catalog', `${label} exceeds length limit`);
  for (const char of text) {
    const code = char.codePointAt(0);
    if ((code <= 0x1f || code === 0x7f) && !(allowLayout && (char === '\n' || char === '\t'))) fail('invalid_catalog', `${label} contains control characters`);
  }
  return text;
}

function normalizeSelection(value, label, code = 'invalid_policy') {
  if (!isRecord(value)) fail(code, `${label} must be a model selection object`);
  const allowed = new Set(['provider', 'model', 'reasoningEffort']);
  if (Object.keys(value).some((key) => !allowed.has(key))) fail(code, `${label} contains unsupported field`);
  const provider = requiredText(value.provider, `${label}.provider`, MAX_FIELD, code);
  const model = requiredText(value.model, `${label}.model`, MAX_FIELD, code);
  const selection = { provider, model };
  if (value.reasoningEffort !== undefined) selection.reasoningEffort = requiredText(value.reasoningEffort, `${label}.reasoningEffort`, MAX_FIELD, code);
  return selection;
}

function normalizeEffortOption(value, label) {
  if (typeof value === 'string') return catalogText(value, label, MAX_FIELD);
  if (isRecord(value)) {
    if (!Object.prototype.hasOwnProperty.call(value, 'id')) fail('invalid_catalog', `${label}.id must be a non-empty string`);
    return catalogText(value.id, `${label}.id`, MAX_FIELD);
  }
  fail('invalid_catalog', `${label} must be a string or an effort object with a non-empty id`);
}

export function normalizeDshModelCatalog(input, { now = Date.now(), source = 'dsh-model-catalog' } = {}) {
  let value = input;
  if (isRecord(value) && isRecord(value.catalog)) value = value.catalog;
  if (isRecord(value) && isRecord(value.value) && Array.isArray(value.value.groups)) value = value.value;
  if (!isRecord(value)) fail('invalid_catalog', 'catalog must be an object');
  if (value.schemaVersion !== undefined && value.schemaVersion !== 1) fail('invalid_catalog', 'catalog.schemaVersion must be 1');
  let normalizedSource = source;
  if (value.source !== undefined && value.source !== null) normalizedSource = catalogText(value.source, 'catalog.source', 64);
  let capturedAtMs = now;
  if (value.capturedAtMs !== undefined && value.capturedAtMs !== null) {
    if (!Number.isSafeInteger(value.capturedAtMs) || value.capturedAtMs <= 0 || value.capturedAtMs > now + 86_400_000) fail('invalid_catalog', 'catalog.capturedAtMs is invalid');
    capturedAtMs = value.capturedAtMs;
  }
  let defaultSelection = null;
  const rawDefault = value.default !== undefined ? value.default : value.current;
  if (rawDefault !== undefined && rawDefault !== null) defaultSelection = normalizeSelection(rawDefault, 'catalog.default', 'invalid_catalog');
  if (!Array.isArray(value.groups)) fail('invalid_catalog', 'catalog.groups array required');
  if (value.groups.length > MAX_PROVIDERS) fail('catalog_too_large', 'catalog provider limit exceeded');
  const groupIds = new Set();
  const groups = [];
  let totalModels = 0;
  for (const rawGroup of value.groups) {
    if (!isRecord(rawGroup)) fail('invalid_catalog', 'catalog group must be an object');
    const id = catalogText(rawGroup.id, 'catalog.groups[].id', MAX_FIELD);
    if (groupIds.has(id)) fail('invalid_catalog', 'catalog contains duplicate provider id');
    groupIds.add(id);
    const name = rawGroup.name !== undefined && rawGroup.name !== null ? catalogText(rawGroup.name, 'catalog.groups[].name', MAX_FIELD) : id;
    if (!Array.isArray(rawGroup.models)) fail('invalid_catalog', 'catalog group models array required');
    if (rawGroup.models.length > MAX_MODELS_PER_PROVIDER) fail('catalog_too_large', 'catalog model limit exceeded');
    const modelIds = new Set();
    const models = [];
    for (const rawModel of rawGroup.models) {
      if (!isRecord(rawModel)) fail('invalid_catalog', 'catalog model must be an object');
      const modelId = catalogText(rawModel.id, 'catalog.models[].id', MAX_FIELD);
      if (modelIds.has(modelId)) fail('invalid_catalog', 'catalog contains duplicate model id in provider');
      modelIds.add(modelId);
      totalModels += 1;
      if (totalModels > MAX_TOTAL_MODELS) fail('catalog_too_large', 'catalog model limit exceeded');
      const modelName = rawModel.name !== undefined && rawModel.name !== null ? catalogText(rawModel.name, 'catalog.models[].name', MAX_FIELD) : modelId;
      let description = null;
      if (rawModel.description !== undefined && rawModel.description !== null) {
        if (typeof rawModel.description !== 'string') fail('invalid_catalog', 'catalog model description must be a string');
        const text = rawModel.description.trim();
        if (text.length > MAX_DESCRIPTION) fail('invalid_catalog', 'catalog model description exceeds limit');
        for (const char of text) {
          const code = char.codePointAt(0);
          if ((code <= 0x1f || code === 0x7f) && char !== '\n' && char !== '\t') fail('invalid_catalog', 'catalog model description contains control characters');
        }
        description = text || null;
      }
      const reasoning = isRecord(rawModel.reasoning) ? rawModel.reasoning : null;
      const rawEffort = reasoning && reasoning.defaultEffort !== undefined && reasoning.defaultEffort !== null ? reasoning.defaultEffort : rawModel.defaultEffort;
      const defaultEffort = rawEffort !== undefined && rawEffort !== null ? catalogText(rawEffort, 'catalog.models[].reasoning.defaultEffort', MAX_FIELD) : null;
      const rawEfforts = reasoning && reasoning.efforts !== undefined && reasoning.efforts !== null ? reasoning.efforts : rawModel.efforts;
      const efforts = [];
      if (rawEfforts !== undefined && rawEfforts !== null) {
        if (!Array.isArray(rawEfforts)) fail('invalid_catalog', 'catalog model efforts must be an array');
        if (rawEfforts.length > MAX_EFFORTS) fail('catalog_too_large', 'catalog model efforts limit exceeded');
        const seen = new Set();
        for (const effort of rawEfforts) {
          const text = normalizeEffortOption(effort, 'catalog.models[].reasoning.efforts[]');
          if (!seen.has(text)) {
            seen.add(text);
            efforts.push(text);
          }
        }
      }
      if (defaultEffort !== null && efforts.length > 0 && !efforts.includes(defaultEffort)) fail('invalid_catalog', 'catalog.models[].reasoning.defaultEffort must be one of efforts');
      const model = { id: modelId, name: modelName };
      if (description !== null) model.description = description;
      if (defaultEffort !== null || efforts.length > 0) {
        model.reasoning = {};
        if (defaultEffort !== null) model.reasoning.defaultEffort = defaultEffort;
        if (efforts.length > 0) model.reasoning.efforts = efforts;
      }
      models.push(model);
    }
    groups.push({ id, name, models });
  }
  return { schemaVersion: 1, source: normalizedSource, capturedAtMs, default: defaultSelection, groups };
}

export async function loadDshModelCatalog(runtime, sessionId) {
  const source = runtime ?? {};
  let primaryError = null;
  const directoryFor = source.modelDirectories && typeof source.modelDirectories.directoryFor === 'function' ? source.modelDirectories.directoryFor : null;
  if (directoryFor && typeof sessionId === 'string' && sessionId) {
    try {
      const directory = directoryFor.call(source.modelDirectories, sessionId);
      let snapshot = directory && typeof directory.load === 'function' ? await directory.load() : undefined;
      if (directory?.store && typeof directory.store.getSnapshot === 'function') snapshot = directory.store.getSnapshot();
      if (!snapshot || typeof snapshot !== 'object') throw new Error('model directory snapshot unavailable');
      const groups = Array.isArray(snapshot.groups) ? snapshot.groups : [];
      if (snapshot.status === 'error' && groups.length === 0) throw new Error(snapshot.error || 'model directory load failed');
      const modelCount = countCatalogModels(groups);
      return { status: 'ready', source: 'dsh-model-directory', groups, current: snapshot.current ?? snapshot.default ?? null, empty: modelCount === 0, modelCount };
    } catch (error) {
      primaryError = error;
    }
  }
  try {
    if (!source.remote || !source.remote.models || typeof source.remote.models.catalog !== 'function') throw new Error(primaryError?.message || 'model catalog unavailable');
    const response = await source.remote.models.catalog();
    if (!response || response.ok !== true) throw new Error(response?.error?.message || response?.error?.code || 'model catalog unavailable');
    const value = response.value && typeof response.value === 'object' ? response.value : null;
    if (!value || !Array.isArray(value.groups)) throw new Error('model catalog result invalid');
    const modelCount = countCatalogModels(value.groups);
    return { status: 'ready', source: 'dsh-model-catalog', groups: value.groups, default: value.default ?? null, empty: modelCount === 0, modelCount };
  } catch (fallbackError) {
    throw new ModelPolicyAdapterError('catalog_unavailable', 'model catalog unavailable', { status: 503, retryable: true, cause: fallbackError });
  }
}

function countCatalogModels(groups) {
  return groups.reduce((total, group) => total + (Array.isArray(group?.models) ? group.models.length : 0), 0);
}

function adapterErrorFromBody(body, status) {
  const error = isRecord(body) && isRecord(body.error) ? body.error : {};
  const code = typeof error.code === 'string' && error.code ? error.code : status === 401 ? 'owner_auth_unavailable' : status === 403 ? 'forbidden_leader' : status === 409 ? 'model_policy_conflict' : status >= 500 ? 'model_policy_unavailable' : 'model_policy_request_failed';
  const retryable = typeof error.retryable === 'boolean' ? error.retryable : status >= 500;
  return new ModelPolicyAdapterError(code, code === 'model_unavailable' ? 'selected model is not available in the current catalog' : 'model policy request failed', { status, retryable });
}

export function createModelPolicyAdapter({ teamId, leaderSessionId = undefined, fetchImpl = globalThis.fetch, basePath = '/moss-team/client/settings/model-policy', now = Date.now } = {}) {
  if (typeof teamId !== 'string' || !TEAM_RE.test(teamId)) throw new ModelPolicyAdapterError('invalid_params', 'teamId is invalid');
  if (leaderSessionId !== undefined && (typeof leaderSessionId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(leaderSessionId))) throw new ModelPolicyAdapterError('invalid_params', 'leaderSessionId is invalid');
  if (typeof fetchImpl !== 'function') throw new ModelPolicyAdapterError('invalid_params', 'fetch is required');
  const fetchFn = fetchImpl === globalThis.fetch ? globalThis.fetch.bind(globalThis) : fetchImpl;
  const root = String(basePath).replace(/\/+$/, '');
  const url = (suffix = '') => `${root}${suffix}?teamId=${encodeURIComponent(teamId)}`;
  const request = async (target, { method = 'GET', body = undefined, signal = undefined } = {}) => {
    const headers = { accept: 'application/json' };
    if (leaderSessionId) headers['x-moss-leader-session-id'] = leaderSessionId;
    if (body !== undefined) headers['content-type'] = 'application/json; charset=utf-8';
    let response;
    try {
      response = await fetchFn(target, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), credentials: 'same-origin', cache: 'no-store', signal });
    } catch (error) {
      if (error?.name === 'AbortError') throw new ModelPolicyAdapterError('cancelled', 'request cancelled', { status: 0, retryable: false });
      throw new ModelPolicyAdapterError('network_error', 'model policy service unavailable', { status: 0, retryable: true, cause: error });
    }
    let parsed = null;
    const raw = await response.text().catch(() => '');
    if (raw) {
      try { parsed = JSON.parse(raw); } catch { throw new ModelPolicyAdapterError('invalid_response', 'model policy response invalid', { status: response.status, retryable: response.status >= 500 }); }
    }
    if (!response.ok) throw adapterErrorFromBody(parsed, response.status);
    if (!isRecord(parsed)) throw new ModelPolicyAdapterError('invalid_response', 'model policy response invalid', { status: response.status, retryable: false });
    if (parsed.ok === false) throw adapterErrorFromBody(parsed, response.status);
    return parsed;
  };
  const adapter = {
    async getPolicy({ signal = undefined } = {}) { return request(url(), { signal }); },
    async syncCatalog(input, { raw = false, expectedLeaderEpoch = undefined, signal = undefined } = {}) {
      const catalog = raw ? normalizeDshModelCatalog(input, { now: now(), source: 'dsh-model-catalog' }) : normalizeDshModelCatalog(input, { now: now() });
      const body = { catalog };
      if (expectedLeaderEpoch !== undefined) body.expectedLeaderEpoch = expectedLeaderEpoch;
      return request(url('/catalog'), { method: 'POST', body, signal });
    },
    async syncCatalogFromRuntime(runtime, sessionId, { expectedLeaderEpoch = undefined, signal = undefined } = {}) {
      const loaded = await loadDshModelCatalog(runtime, sessionId);
      return adapter.syncCatalog({ schemaVersion: 1, source: loaded.source, capturedAtMs: now(), groups: loaded.groups, ...(loaded.current ? { default: loaded.current } : loaded.default ? { default: loaded.default } : {}) }, { raw: false, expectedLeaderEpoch, signal });
    },
    async savePolicy(policy, { expectedRevision, commandId, expectedLeaderEpoch = undefined, signal = undefined } = {}) {
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) throw new ModelPolicyAdapterError('invalid_params', 'expectedRevision is required');
      if (typeof commandId !== 'string' || !SAFE_ID_RE.test(commandId)) throw new ModelPolicyAdapterError('invalid_command_id', 'commandId is invalid');
      const body = { expectedRevision, commandId, policy };
      if (expectedLeaderEpoch !== undefined) body.expectedLeaderEpoch = expectedLeaderEpoch;
      return request(url(), { method: 'POST', body, signal });
    },
    async clearPolicy({ expectedRevision, commandId, expectedLeaderEpoch = undefined, signal = undefined } = {}) {
      return adapter.savePolicy(null, { expectedRevision, commandId, expectedLeaderEpoch, signal });
    }
  };
  return adapter;
}
