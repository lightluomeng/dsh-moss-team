const MAX_FIELD = 256;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

export class ModelPolicyRuntimeError extends Error {
  constructor(code, message, { retryable = false, cause = undefined } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'ModelPolicyRuntimeError';
    this.code = code;
    this.retryable = retryable;
  }
}

const isRecord = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function cleanText(value, label) {
  if (typeof value !== 'string') throw new ModelPolicyRuntimeError('invalid_policy', `${label} must be a non-empty string`);
  const text = value.trim();
  if (!text || text.length > MAX_FIELD || CONTROL_RE.test(text)) throw new ModelPolicyRuntimeError('invalid_policy', `${label} is invalid`);
  return text;
}

export function normalizeRuntimeSelection(value, label = 'selection') {
  if (!isRecord(value)) return null;
  if (!value.provider && !value.model) return null;
  const provider = cleanText(value.provider, `${label}.provider`);
  const model = cleanText(value.model, `${label}.model`);
  const selection = { provider, model };
  if (value.reasoningEffort !== undefined && value.reasoningEffort !== null && value.reasoningEffort !== '') selection.reasoningEffort = cleanText(value.reasoningEffort, `${label}.reasoningEffort`);
  return selection;
}

function selectionKey(selection) {
  return JSON.stringify([selection.provider, selection.model, selection.reasoningEffort ?? null]);
}

function selectionPayload(selection) {
  return { provider: selection.provider, model: selection.model, ...(selection.reasoningEffort !== undefined ? { reasoningEffort: selection.reasoningEffort } : {}) };
}

export function parseModelPolicyResponse(response) {
  if (!isRecord(response)) throw new ModelPolicyRuntimeError('invalid_policy_response', 'model policy response is invalid');
  if (response.ok === false) throw new ModelPolicyRuntimeError('invalid_policy_response', 'model policy response is not successful');
  const revision = Number.isSafeInteger(response.revision) && response.revision >= 0 ? response.revision : Number.isSafeInteger(response.policyRevision) && response.policyRevision >= 0 ? response.policyRevision : null;
  const rawPolicy = Object.prototype.hasOwnProperty.call(response, 'policy') ? response.policy : undefined;
  if (rawPolicy === undefined) throw new ModelPolicyRuntimeError('invalid_policy_response', 'model policy response is missing policy');
  if (rawPolicy === null) return { cleared: true, mode: null, leader: null, member: null, members: new Map(), revision };
  if (!isRecord(rawPolicy)) throw new ModelPolicyRuntimeError('invalid_policy_response', 'model policy document is invalid');
  const mode = rawPolicy.mode === 'member' ? 'member' : rawPolicy.mode === 'role' ? 'role' : null;
  if (!mode) throw new ModelPolicyRuntimeError('invalid_policy_response', 'model policy mode is invalid');
  const roles = isRecord(rawPolicy.roles) ? rawPolicy.roles : {};
  const leaderRaw = roles.leader !== undefined ? roles.leader : rawPolicy.leader;
  const memberRaw = roles.member !== undefined ? roles.member : rawPolicy.member;
  const leader = leaderRaw === null || leaderRaw === undefined ? null : normalizeRuntimeSelection(leaderRaw, 'policy.leader');
  const member = memberRaw === null || memberRaw === undefined ? null : normalizeRuntimeSelection(memberRaw, 'policy.member');
  if (leaderRaw !== null && leaderRaw !== undefined && !leader) throw new ModelPolicyRuntimeError('invalid_policy_response', 'policy.leader is invalid');
  if (memberRaw !== null && memberRaw !== undefined && !member) throw new ModelPolicyRuntimeError('invalid_policy_response', 'policy.member is invalid');
  const members = new Map();
  if (rawPolicy.members !== undefined && rawPolicy.members !== null) {
    if (!isRecord(rawPolicy.members)) throw new ModelPolicyRuntimeError('invalid_policy_response', 'policy.members is invalid');
    for (const [rawId, rawSelection] of Object.entries(rawPolicy.members)) {
      const id = cleanText(rawId, 'policy.members key');
      const selection = normalizeRuntimeSelection(rawSelection, `policy.members.${id}`);
      if (!selection) throw new ModelPolicyRuntimeError('invalid_policy_response', 'policy.members contains invalid selection');
      members.set(id, selection);
    }
  }
  if (mode === 'role' && (!leader || !member)) throw new ModelPolicyRuntimeError('invalid_policy_response', 'role policy requires leader and member');
  if (mode === 'member' && members.size === 0) throw new ModelPolicyRuntimeError('invalid_policy_response', 'member policy requires at least one override');
  return { cleared: false, mode, leader, member, members, revision };
}

function policyDigest(parsed) {
  if (parsed.cleared) return 'cleared';
  return JSON.stringify({
    mode: parsed.mode,
    leader: parsed.leader ? selectionPayload(parsed.leader) : null,
    member: parsed.member ? selectionPayload(parsed.member) : null,
    members: [...parsed.members.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([id, selection]) => [id, selectionPayload(selection)])
  });
}

function availabilityOf(response) {
  if (!Array.isArray(response?.availableModels)) return null;
  const map = new Map();
  for (const entry of response.availableModels) {
    if (!isRecord(entry) || typeof entry.provider !== 'string' || typeof entry.model !== 'string') continue;
    const allowed = Array.isArray(entry.allowedEfforts) ? entry.allowedEfforts.filter((effort) => typeof effort === 'string' && effort) : [];
    map.set(`${entry.provider}\u0000${entry.model}`, new Set(allowed));
  }
  return map;
}

function selectionAvailabilityError(selection, availability) {
  if (!availability) return null;
  const key = `${selection.provider}\u0000${selection.model}`;
  if (!availability.has(key)) return 'model_unavailable';
  if (selection.reasoningEffort !== undefined) {
    const allowed = availability.get(key);
    if (allowed.size > 0 && !allowed.has(selection.reasoningEffort)) return 'invalid_reasoning_effort';
  }
  return null;
}

function safeError(error) {
  const code = typeof error?.code === 'string' && error.code ? error.code : typeof error?.name === 'string' && error.name && error.name !== 'Error' ? error.name : 'runtime_call_failed';
  const raw = typeof error?.message === 'string' ? error.message.trim() : '';
  const message = raw ? raw.slice(0, 300) : 'runtime model selection failed';
  return { code, message };
}

function receiptSelectionOf(receipt) {
  if (!isRecord(receipt)) return null;
  if (isRecord(receipt.selected)) return receipt.selected;
  if (isRecord(receipt.value) && isRecord(receipt.value.selected)) return receipt.value.selected;
  return null;
}

function selectedMatches(expected, actual) {
  if (!isRecord(actual)) return false;
  if (actual.provider !== expected.provider || actual.model !== expected.model) return false;
  if (expected.reasoningEffort !== undefined && actual.reasoningEffort !== expected.reasoningEffort) return false;
  return true;
}

export function createModelPolicyRuntime(options = {}) {
  const now = options.now ?? Date.now;
  const timeoutMs = Number.isInteger(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 8000;
  const loadPolicy = typeof options.loadPolicy === 'function' ? options.loadPolicy : null;
  const resolveBinding = typeof options.resolveBinding === 'function' ? options.resolveBinding : null;
  const onEvent = typeof options.onEvent === 'function' ? options.onEvent : () => {};
  const teamStates = new Map();
  const rootTeams = new Map();
  let attachedSubagents = null;
  let originalStartActivation = null;
  let wrappedStartActivation = null;

  const resolveService = (name) => {
    let value = options.services && Object.prototype.hasOwnProperty.call(options.services, name) ? options.services[name] : options[name];
    if (typeof value === 'function') {
      try { value = value(); } catch { value = undefined; }
    }
    return value;
  };

  const timed = async (fn) => {
    const controller = new AbortController();
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        try { controller.abort(); } catch {}
        reject(new ModelPolicyRuntimeError('runtime_timeout', 'runtime model selection timed out', { retryable: true }));
      }, timeoutMs);
      timer.unref?.();
    });
    try {
      return await Promise.race([Promise.resolve().then(() => fn(controller.signal)), timeout]);
    } finally {
      clearTimeout(timer);
    }
  };

  const bindingFor = async (sessionId) => {
    if (!resolveBinding) return null;
    try {
      const binding = await resolveBinding(sessionId);
      if (!isRecord(binding) || binding.managed === false) return null;
      return binding;
    } catch {
      return null;
    }
  };

  const registerTeamPolicy = (teamId, leaderSessionId, response) => {
    if (typeof teamId !== 'string' || !teamId) throw new ModelPolicyRuntimeError('invalid_policy_response', 'teamId is invalid');
    if (typeof leaderSessionId !== 'string' || !leaderSessionId) throw new ModelPolicyRuntimeError('invalid_policy_response', 'leader session is invalid');
    const parsed = parseModelPolicyResponse(response);
    const digest = policyDigest(parsed);
    const previous = teamStates.get(teamId);
    const samePolicy = previous && previous.leaderSessionId === leaderSessionId && previous.revision === parsed.revision && previous.digest === digest;
    if (previous && previous.leaderSessionId !== leaderSessionId) rootTeams.delete(previous.leaderSessionId);
    const state = samePolicy ? previous : { successes: new Set() };
    state.teamId = teamId;
    state.leaderSessionId = leaderSessionId;
    state.response = response;
    state.parsed = parsed;
    state.revision = parsed.revision;
    state.digest = digest;
    state.updatedAtMs = now();
    if (!samePolicy) state.result = null;
    teamStates.set(teamId, state);
    rootTeams.set(leaderSessionId, teamId);
    return state;
  };

  const loadTeamPolicy = async (teamId, leaderSessionId, { fallbackToCache = false } = {}) => {
    const previous = teamStates.get(teamId);
    if (!loadPolicy) {
      if (fallbackToCache && previous) return previous.response;
      return null;
    }
    let response;
    try {
      response = await timed(() => loadPolicy(teamId, leaderSessionId));
    } catch (error) {
      if (fallbackToCache && previous) {
        onEvent({ level: 'warning', code: 'model_policy_refresh_failed', message: 'model policy refresh failed; using cached policy', teamId, leaderSessionId });
        return previous.response;
      }
      throw new ModelPolicyRuntimeError('model_policy_unavailable', 'model policy unavailable', { retryable: true, cause: error });
    }
    if (!isRecord(response) || response.ok === false) {
      if (fallbackToCache && previous) return previous.response;
      throw new ModelPolicyRuntimeError('model_policy_unavailable', 'model policy unavailable', { retryable: true });
    }
    const state = registerTeamPolicy(teamId, leaderSessionId, response);
    return state.response;
  };

  const makeTarget = (target, role, sessionId, selection) => ({
    target,
    role,
    ...(sessionId ? { sessionId } : {}),
    selection: { ...selection },
  });

  const applyState = async (teamId, state, trigger) => {
    const parsed = state.parsed;
    const base = {
      ok: true,
      teamId,
      leaderSessionId: state.leaderSessionId,
      trigger,
      revision: state.revision,
      policyDigest: state.digest,
      policyMode: parsed.cleared ? null : parsed.mode,
      cleared: parsed.cleared,
      replayed: false,
      applied: 0,
      cached: 0,
      failed: 0,
      targets: [],
    };
    if (parsed.cleared) {
      const receipt = base;
      state.result = receipt;
      return receipt;
    }
    const availability = availabilityOf(state.response);
    const targets = [];
    if (parsed.leader) targets.push(makeTarget('leader', 'leader', state.leaderSessionId, parsed.leader));
    const subagents = resolveService('subagents');
    const leaderSessionId = state.leaderSessionId;
    const needsMemberList = parsed.member !== null || parsed.members.size > 0;
    const descendants = new Map();
    let discoveryFailure = null;
    if (needsMemberList) {
      if (!subagents || typeof subagents.listDescendants !== 'function') {
        discoveryFailure = { code: 'member_list_unavailable', message: 'member discovery is unavailable' };
      } else {
        try {
          const entries = await timed((signal) => subagents.listDescendants(leaderSessionId, signal));
          if (Array.isArray(entries)) {
            for (const entry of entries) {
              if (!isRecord(entry) || entry.kind !== 'child' || typeof entry.id !== 'string' || !entry.id) continue;
              descendants.set(entry.id, entry);
            }
          }
        } catch (error) {
          discoveryFailure = { code: safeError(error).code === 'runtime_timeout' ? 'member_discovery_timeout' : 'member_list_unavailable', message: 'member discovery failed' };
        }
      }
    }
    if (parsed.member) {
      if (discoveryFailure) {
        targets.push({ target: 'member_discovery', role: 'member', selection: null, status: 'failed', code: discoveryFailure.code, message: discoveryFailure.message });
      } else {
        for (const [id, entry] of [...descendants.entries()].sort(([a], [b]) => a.localeCompare(b))) {
          if (id === leaderSessionId || entry.mode !== 'continuable') continue;
          targets.push(makeTarget('member', 'member', id, parsed.members.get(id) ?? parsed.member));
        }
      }
    }
    for (const [id, override] of [...parsed.members.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      if (id === leaderSessionId) {
        targets.push({ target: 'member', role: 'member', sessionId: id, selection: { ...override }, status: 'failed', code: 'member_target_is_leader', message: 'leader session is not a member target' });
        continue;
      }
      const already = targets.findIndex((entry) => entry.target === 'member' && entry.sessionId === id);
      const known = descendants.get(id);
      if (known && known.mode !== 'continuable') {
        if (already >= 0) targets.splice(already, 1);
        targets.push({ target: 'member', role: 'member', sessionId: id, selection: { ...override }, status: 'failed', code: 'member_not_switchable', message: 'member is not a continuable switchable member' });
        continue;
      }
      if (already >= 0) targets[already] = makeTarget('member', 'member', id, override);
      else targets.push(makeTarget('member', 'member', id, override));
    }
    let applied = 0;
    let cached = 0;
    let failed = 0;
    const results = [];
    for (const target of targets) {
      if (target.status === 'failed') {
        failed += 1;
        results.push(target);
        continue;
      }
      const availabilityError = selectionAvailabilityError(target.selection, availability);
      if (availabilityError) {
        failed += 1;
        results.push({ ...target, status: 'failed', code: availabilityError, message: availabilityError === 'model_unavailable' ? 'selected model is not available in the current catalog' : 'selected reasoning effort is not available for model' });
        continue;
      }
      const cacheKey = `${target.target}:${target.sessionId ?? 'leader'}:${selectionKey(target.selection)}`;
      if (state.successes.has(cacheKey)) {
        cached += 1;
        results.push({ ...target, status: 'cached' });
        continue;
      }
      try {
        let receipt;
        if (target.target === 'leader') {
          const sessionController = resolveService('sessionController');
          if (!sessionController || typeof sessionController.selectModel !== 'function') throw new ModelPolicyRuntimeError('session_model_api_unavailable', 'session model selection API is unavailable');
          receipt = await timed(() => sessionController.selectModel({ sessionId: state.leaderSessionId, ...selectionPayload(target.selection) }));
        } else {
          if (!subagents || typeof subagents.selectModelByUser !== 'function') throw new ModelPolicyRuntimeError('subagent_model_api_unavailable', 'subagent model selection API is unavailable');
          receipt = await timed((signal) => subagents.selectModelByUser({ childSessionId: target.sessionId, ...selectionPayload(target.selection) }, signal));
        }
        const selected = normalizeRuntimeSelection(receiptSelectionOf(receipt), 'runtime receipt');
        if (!selected) throw new ModelPolicyRuntimeError('receipt_missing', 'runtime did not return the selected model');
        if (!selectedMatches(target.selection, selected)) throw new ModelPolicyRuntimeError('selection_mismatch', 'runtime returned a different model selection');
        state.successes.add(cacheKey);
        applied += 1;
        results.push({ ...target, status: 'applied', selected: selectionPayload(selected) });
      } catch (error) {
        failed += 1;
        const mapped = safeError(error);
        results.push({ ...target, status: 'failed', code: mapped.code, message: mapped.message });
      }
    }
    const receipt = { ...base, ok: failed === 0, applied, cached, failed, targets: results };
    state.result = receipt;
    state.updatedAtMs = now();
    if (!receipt.ok) onEvent({ level: 'warning', code: 'model_policy_runtime_partial_failure', message: 'one or more model policy targets failed', teamId, revision: state.revision, failed });
    return receipt;
  };

  const onPolicySaved = async ({ teamId, leaderSessionId, response } = {}) => {
    const state = registerTeamPolicy(teamId, leaderSessionId, response);
    if (state.result && state.result.ok && state.result.replayed !== true && state.result.trigger === 'policy-save' && state.result.revision === state.revision && state.result.leaderSessionId === state.leaderSessionId) {
      return { ...state.result, replayed: true };
    }
    return applyState(teamId, state, 'policy-save');
  };

  const reconcileAgentCreated = async (sessionId, { source = null } = {}) => {
    if (typeof sessionId !== 'string' || !sessionId) return null;
    let teamId = rootTeams.get(sessionId) ?? null;
    if (!teamId) {
      const binding = await bindingFor(sessionId);
      if (binding && binding.role === 'leader' && typeof binding.teamId === 'string' && binding.teamId) {
        teamId = binding.teamId;
        rootTeams.set(sessionId, teamId);
      }
    }
    if (!teamId) return null;
    let state;
    try {
      const response = await loadTeamPolicy(teamId, sessionId, { fallbackToCache: true });
      if (!response) return null;
      state = registerTeamPolicy(teamId, sessionId, response);
    } catch (error) {
      const mapped = safeError(error);
      const receipt = { ok: false, teamId, leaderSessionId: sessionId, trigger: 'startup', revision: null, policyDigest: null, policyMode: null, cleared: false, replayed: false, applied: 0, cached: 0, failed: 0, targets: [], error: mapped, source };
      const previous = teamStates.get(teamId);
      if (previous) previous.lastStartupResult = receipt;
      onEvent({ level: 'warning', code: 'model_policy_startup_load_failed', message: 'model policy load failed during session startup', teamId, sessionId });
      return receipt;
    }
    if (state.result && state.result.ok && state.result.leaderSessionId === sessionId && state.result.revision === state.revision && state.result.policyDigest === state.digest) return { ...state.result, replayed: true, trigger: 'startup' };
    return applyState(teamId, state, 'startup');
  };

  const selectionForNewMember = async (spec, subagents = null) => {
    if (!isRecord(spec) || !spec.parent) return null;
    const sub = subagents ?? resolveService('subagents');
    let rootId = typeof spec.parent.id === 'string' ? spec.parent.id : typeof spec.parent.sessionId === 'string' ? spec.parent.sessionId : null;
    if (sub && typeof sub.rootOf === 'function') {
      try {
        const root = sub.rootOf(spec.parent);
        const candidate = isRecord(root) ? (typeof root.id === 'string' ? root.id : typeof root.sessionId === 'string' ? root.sessionId : null) : typeof root === 'string' ? root : null;
        if (candidate) rootId = candidate;
      } catch {}
    }
    if (!rootId) return null;
    let teamId = rootTeams.get(rootId) ?? null;
    if (!teamId) {
      const binding = await bindingFor(rootId);
      if (binding && binding.role === 'leader' && typeof binding.teamId === 'string' && binding.teamId) {
        teamId = binding.teamId;
        rootTeams.set(rootId, teamId);
      }
    }
    if (!teamId) return null;
    let state = teamStates.get(teamId);
    if (loadPolicy) {
      try {
        const response = await loadTeamPolicy(teamId, rootId, { fallbackToCache: true });
        if (response) state = registerTeamPolicy(teamId, rootId, response);
      } catch (error) {
        if (!state) throw error;
      }
    }
    if (!state) return null;
    if (state.parsed.cleared || !state.parsed.member) return null;
    const error = selectionAvailabilityError(state.parsed.member, availabilityOf(state.response));
    if (error) throw new ModelPolicyRuntimeError(error, error === 'model_unavailable' ? 'selected member default model is not available' : 'selected member default reasoning effort is not available');
    return { ...state.parsed.member };
  };

  const attachSubagents = (subagents) => {
    if (!subagents || typeof subagents.startActivation !== 'function') return false;
    if (attachedSubagents === subagents) return true;
    detachSubagents();
    const original = subagents.startActivation;
    const wrapped = async function startActivationWithModelPolicy(spec) {
      let selection = null;
      try {
        selection = await selectionForNewMember(spec, subagents);
      } catch (error) {
        throw error instanceof ModelPolicyRuntimeError ? error : new ModelPolicyRuntimeError('model_policy_unavailable', 'new member model policy unavailable', { retryable: true, cause: error });
      }
      if (!selection) return original.call(subagents, spec);
      let provider = undefined;
      if (typeof subagents.getProvider === 'function') {
        try { provider = subagents.getProvider(spec.provider); } catch { provider = undefined; }
      }
      if (provider && provider.capabilities && provider.capabilities.agentOptions === false) throw new ModelPolicyRuntimeError('member_model_injection_unsupported', 'subagent provider does not support agentOptions');
      const nextOptions = isRecord(spec.agentOptions) ? { ...spec.agentOptions } : {};
      nextOptions.provider = selection.provider;
      nextOptions.model = selection.model;
      if (selection.reasoningEffort !== undefined) nextOptions.reasoningEffort = selection.reasoningEffort;
      else delete nextOptions.reasoningEffort;
      return original.call(subagents, { ...spec, agentOptions: nextOptions });
    };
    try {
      subagents.startActivation = wrapped;
    } catch {
      return false;
    }
    attachedSubagents = subagents;
    originalStartActivation = original;
    wrappedStartActivation = wrapped;
    return true;
  };

  const detachSubagents = () => {
    if (!attachedSubagents) return;
    try {
      attachedSubagents.startActivation = originalStartActivation;
    } catch {}
    attachedSubagents = null;
    originalStartActivation = null;
    wrappedStartActivation = null;
  };

  return {
    onPolicySaved,
    onAgentCreated: reconcileAgentCreated,
    selectionForNewMember,
    attachSubagents,
    detachSubagents,
    dispose: detachSubagents,
    get subagentsAttached() { return attachedSubagents !== null; },
    snapshot(teamId) {
      const state = teamStates.get(teamId);
      if (!state) return null;
      return { teamId, leaderSessionId: state.leaderSessionId, revision: state.revision, digest: state.digest, updatedAtMs: state.updatedAtMs, result: state.result ?? null, lastStartupResult: state.lastStartupResult ?? null };
    }
  };
}
