import { DEFAULT_ALLOWED_PRESETS, readAgentPreset } from './tool-scope.js';

const TEAM_SERVICE = 'agentTeams';
const MAX_DECISIONS = 50;

const agentIdOf = (agent) => agent?.session?.id ?? agent?.sessionId ?? agent?.id ?? null;

function lastTeamModeOf(session) {
  if (typeof session?.snapshotEvents !== 'function') return null;
  let events;
  try { events = session.snapshotEvents() ?? []; } catch { return null; }
  if (!Array.isArray(events)) return null;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const hit = events[i];
    if (hit?.type === 'team/mode') return { enabled: hit?.data?.enabled === true ? true : hit?.data?.enabled === false ? false : null };
  }
  return { enabled: null };
}

export function attachTeamAutoEnable(ctx, config = {}) {
  if (typeof ctx?.on !== 'function') return { ok: false, why: 'no-hook', stats: () => ({}) };
  const allowedPresets = new Set(config.allowedPresets ?? DEFAULT_ALLOWED_PRESETS);
  const getAgents = typeof config.getAgents === 'function' ? config.getAgents : () => serviceOf('agents');
  const counters = {
    checked: 0, enabled: 0, alreadyEnabled: 0, userDisabled: 0, skippedSubagent: 0,
    skippedNotTeam: 0, noService: 0, eventsUnreadable: 0, coalesced: 0, failed: 0, lastError: null,
  };
  const decisions = [];
  const inFlight = new Map();
  const granted = new Set();
  const offs = [];

  const record = (row) => {
    decisions.push({ at: Date.now(), ...row });
    if (decisions.length > MAX_DECISIONS) decisions.shift();
  };
  const serviceOf = (serviceName) => {
    try {
      const hit = ctx?.get?.(serviceName);
      if (hit !== undefined && hit !== null) return hit;
    } catch { /* optional service */ }
    try { return ctx?.[serviceName] ?? null; } catch { return null; }
  };
  const warn = (code, detail) => {
    try { config.onWarning?.(code, detail); } catch { /* diagnostics only */ }
  };

  async function sync(agent) {
    counters.checked += 1;
    const id = agentIdOf(agent);
    const session = agent?.session ?? null;
    const key = id === null ? null : String(id);
    const skip = (reason, extra = {}) => { record({ id: key, action: 'skip', reason, ...extra }); return null; };
    if (!key || !session) return skip('no-session');
    const subagents = serviceOf('subagents');
    if (!subagents || typeof subagents.rootOf !== 'function') { counters.skippedSubagent += 1; return skip('no-subagents'); }
    let root;
    try { root = subagents.rootOf(agent); } catch { counters.skippedSubagent += 1; return skip('subagent'); }
    if (!root || root !== agent) { counters.skippedSubagent += 1; return skip('subagent'); }
    let preset;
    try { preset = readAgentPreset(ctx, agent); } catch { preset = { status: 'error' }; }
    if (preset.status !== 'ok' || !allowedPresets.has(preset.presetId)) { counters.skippedNotTeam += 1; return skip('preset-not-team', { preset: preset.presetId ?? null }); }
    const teams = serviceOf(TEAM_SERVICE);
    if (typeof teams?.setEnabled !== 'function' || typeof teams?.isEnabled !== 'function') { counters.noService += 1; return skip('no-service'); }
    let enabled;
    try { enabled = teams.isEnabled(agent) === true; } catch { return skip('enabled-unreadable'); }
    if (enabled) {
      counters.alreadyEnabled += 1;
      granted.add(key);
      return skip('already-enabled', { action: 'already-enabled' });
    }
    if (granted.has(key)) return skip('already-granted');
    const last = lastTeamModeOf(session);
    if (last === null) { counters.eventsUnreadable += 1; return skip('events-unreadable'); }
    if (last.enabled === false) { counters.userDisabled += 1; return skip('user-disabled'); }
    if (last.enabled === true) return skip('mode-enabled-projection-pending');
    if (inFlight.has(key)) { counters.coalesced += 1; return inFlight.get(key); }
    const pending = (async () => {
      try {
        await teams.setEnabled(agent, true);
        counters.enabled += 1;
        granted.add(key);
        record({ id: key, action: 'enabled', preset: preset.presetId });
        return { enabled: true, id: key };
      } catch (error) {
        counters.failed += 1;
        counters.lastError = String(error?.message ?? error).slice(0, 160);
        record({ id: key, action: 'failed', reason: 'set-enabled-failed', error: counters.lastError });
        warn('team_auto_enable_failed', counters.lastError);
        return null;
      }
    })();
    inFlight.set(key, pending);
    try { return await pending; } finally { inFlight.delete(key); }
  }

  const safeSync = (agent) => { void sync(agent).catch(() => {}); };
  try {
    offs.push(ctx.on('agent/created', (payload) => {
      const agent = payload && typeof payload === 'object' && Object.prototype.hasOwnProperty.call(payload, 'agent') ? payload.agent : payload;
      safeSync(agent);
    }));
    offs.push(ctx.on('session/event', (session, event) => {
      const type = event?.type ?? null;
      if (type !== 'team/mode') return;
      let list = [];
      try { list = getAgents()?.list?.() ?? []; } catch { list = []; }
      for (const agent of list) {
        if ((agent?.session?.id ?? agent?.sessionId ?? agent?.id) === (session?.id ?? null)) safeSync(agent);
      }
    }, { global: true }));
  } catch { /* optional events */ }

  try {
    for (const agent of getAgents()?.list?.() ?? []) safeSync(agent);
  } catch { /* initial sweep best effort */ }

  return {
    ok: true,
    sync,
    stats: () => ({ ...counters, inFlight: inFlight.size, granted: granted.size, decisions: decisions.slice(-20) }),
    dispose() {
      for (const off of offs.splice(0)) { try { if (typeof off === 'function') off(); } catch { /* ignore */ } }
      inFlight.clear();
      granted.clear();
    },
  };
}
