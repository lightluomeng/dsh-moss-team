import fs from 'node:fs';
import path from 'node:path';

const TEAM_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const SCHEMA = 'moss-team-timers/v1';

function safeError(error) {
  return String(error?.code ?? error?.message ?? error ?? 'timer_error').slice(0, 120);
}

export function createTeamTimerService({
  stateFile = null,
  intervalMs = 30000,
  supervisionIntervalMs = undefined,
  now = Date.now,
  onTick = undefined,
  onReminder = undefined,
  onWarning = undefined,
  identity = 'team',
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
} = {}) {
  const leaderKeyed = identity === 'leader';
  const resolveKey = (teamId, leaderSessionId) => {
    if (!leaderKeyed || leaderSessionId === undefined) return teamId;
    if (typeof leaderSessionId !== 'string' || !TEAM_ID.test(leaderSessionId)) throw Object.assign(new Error('invalid leaderSessionId'), { code: 'TEAM_TIMER_INVALID_TEAM', retryable: false });
    return leaderSessionId;
  };
  const activeInterval = Number.isInteger(intervalMs) && intervalMs >= 5 ? intervalMs : 30000;
  const idleInterval = Number.isInteger(supervisionIntervalMs) && supervisionIntervalMs >= 5 ? supervisionIntervalMs : Math.min(activeInterval, 30000);
  const teams = new Map();
  let driver = null;
  let driverDueAtMs = null;
  let ticking = false;
  let disposed = false;
  const counters = { ticks: 0, activeTicks: 0, supervisionTicks: 0, remindersAttempted: 0, remindersAccepted: 0, remindersSkipped: 0, remindersFailed: 0, syncApplied: 0, syncNoop: 0, errors: 0 };

  const warn = (message) => { try { onWarning?.(String(message).slice(0, 160)); } catch { /* diagnostics only */ } };

  const sanitizeTeam = (raw) => {
    if (!raw || typeof raw !== 'object') return null;
    const active = raw.active === true;
    return {
      active,
      desired: active ? 'active' : 'none',
      generation: Number.isInteger(raw.generation) && raw.generation >= 0 ? raw.generation : 0,
      revision: Number.isInteger(raw.revision) && raw.revision >= 0 ? raw.revision : 0,
      nextDueAtMs: active && Number.isFinite(raw.nextDueAtMs) ? raw.nextDueAtMs : null,
      nextSupervisionAtMs: Number.isFinite(raw.nextSupervisionAtMs) ? raw.nextSupervisionAtMs : null,
      lastTickAtMs: Number.isFinite(raw.lastTickAtMs) ? raw.lastTickAtMs : null,
      lastReminder: raw.lastReminder && typeof raw.lastReminder === 'object' ? {
        ok: raw.lastReminder.ok === true,
        skipped: typeof raw.lastReminder.skipped === 'string' && raw.lastReminder.skipped ? raw.lastReminder.skipped.slice(0, 80) : null,
        requestId: typeof raw.lastReminder.requestId === 'string' ? raw.lastReminder.requestId.slice(0, 160) : null,
        atMs: Number.isFinite(raw.lastReminder.atMs) ? raw.lastReminder.atMs : null,
        errorCode: typeof raw.lastReminder.errorCode === 'string' ? raw.lastReminder.errorCode.slice(0, 80) : null,
      } : null,
      teamId: typeof raw.teamId === 'string' && TEAM_ID.test(raw.teamId) ? raw.teamId : null,
      workspaceKey: typeof raw.workspaceKey === 'string' && raw.workspaceKey ? raw.workspaceKey.slice(0, 512) : null,
    };
  };

  const persist = () => {
    if (!stateFile) return;
    try {
      fs.mkdirSync(path.dirname(stateFile), { recursive: true });
      const doc = { schema: SCHEMA, updatedAtMs: now(), teams: Object.fromEntries([...teams.entries()].map(([teamId, team]) => [teamId, sanitizeTeam(team)])) };
      const temp = stateFile + '.tmp-' + process.pid;
      fs.writeFileSync(temp, JSON.stringify(doc, null, 2) + '\n', 'utf8');
      fs.renameSync(temp, stateFile);
    } catch (error) {
      counters.errors += 1;
      warn('team_timer_persist_failed:' + safeError(error));
    }
  };

  if (stateFile) {
    try {
      if (fs.existsSync(stateFile)) {
        const doc = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
        if (doc?.schema === SCHEMA && doc.teams && typeof doc.teams === 'object') {
          for (const [teamId, raw] of Object.entries(doc.teams)) {
            if (!TEAM_ID.test(teamId)) continue;
            const team = sanitizeTeam(raw);
            if (!team) continue;
            if (team.active) {
              if (team.nextDueAtMs === null) team.nextDueAtMs = now() + activeInterval;
              team.nextSupervisionAtMs = null;
            } else if (team.nextSupervisionAtMs === null) {
              team.nextSupervisionAtMs = now() + idleInterval;
            }
            teams.set(teamId, team);
          }
        }
      }
    } catch (error) {
      counters.errors += 1;
      warn('team_timer_restore_failed:' + safeError(error));
    }
  }

  const snapshot = (teamId) => {
    if (typeof teamId !== 'string' || !TEAM_ID.test(teamId)) return null;
    const team = teams.get(teamId);
    if (!team) return null;
    return {
      exists: team.active === true,
      desired: team.active ? 'active' : 'none',
      revision: team.revision,
      generation: team.generation,
      nextDueAtMs: team.nextDueAtMs ?? undefined,
      nextDueAt: team.nextDueAtMs ? new Date(team.nextDueAtMs).toISOString() : undefined,
      active: team.active === true,
    };
  };

  const clearDriver = () => {
    if (driver !== null) { try { clearTimeoutImpl(driver); } catch { /* best effort */ } driver = null; }
    driverDueAtMs = null;
  };

  const nextWakeAtMs = () => {
    const at = now();
    let earliest = null;
    for (const team of teams.values()) {
      const dueAt = team.active
        ? (team.nextDueAtMs === null ? (team.nextDueAtMs = at + activeInterval) : team.nextDueAtMs)
        : (team.nextSupervisionAtMs === null ? (team.nextSupervisionAtMs = at + idleInterval) : team.nextSupervisionAtMs);
      if (earliest === null || dueAt < earliest) earliest = dueAt;
    }
    return earliest;
  };

  const reschedule = () => {
    if (disposed) return;
    clearDriver();
    const wakeAt = nextWakeAtMs();
    if (wakeAt === null) return;
    driverDueAtMs = wakeAt;
    driver = setTimeoutImpl(() => {
      driver = null;
      driverDueAtMs = null;
      void tick();
    }, Math.max(0, wakeAt - now()));
    driver?.unref?.();
  };

  async function tick() {
    if (ticking || disposed) return;
    ticking = true;
    try {
      const at = now();
      for (const [teamId, team] of teams) {
        if (team.active) {
          if (team.nextDueAtMs === null) team.nextDueAtMs = at + activeInterval;
          if (at < team.nextDueAtMs) continue;
          while (team.nextDueAtMs <= at) team.nextDueAtMs += activeInterval;
          team.lastTickAtMs = at;
          counters.ticks += 1;
          counters.activeTicks += 1;
          persist();
          try {
            const activeTimerInfo = { exists: true, desired: 'active', revision: team.revision, generation: team.generation, nextDueAtMs: team.nextDueAtMs };
            if (team.teamId) { activeTimerInfo.teamId = team.teamId; activeTimerInfo.workspaceKey = team.workspaceKey ?? null; }
            await onTick?.(teamId, { timer: activeTimerInfo });
          } catch (error) {
            counters.errors += 1;
            warn('team_timer_tick_failed:' + safeError(error));
          }
          counters.remindersAttempted += 1;
          const requestId = 'moss-timer:' + teamId + ':' + team.generation + ':' + Math.floor(team.nextDueAtMs / activeInterval);
          let reminderOk = false;
          let errorCode = null;
          let skipped = null;
          try {
            const reminderMeta = { requestId, dueAtMs: at };
            if (team.teamId) { reminderMeta.teamId = team.teamId; reminderMeta.workspaceKey = team.workspaceKey ?? null; }
            const accepted = await onReminder?.(teamId, reminderMeta);
            const acceptedFlag = accepted === true || accepted?.accepted === true;
            skipped = typeof accepted?.skipped === 'string' && accepted.skipped ? accepted.skipped.slice(0, 80) : null;
            reminderOk = acceptedFlag;
            if (!reminderOk) errorCode = 'TIMER_REMINDER_NOT_ACCEPTED';
          } catch (error) {
            errorCode = safeError(error);
          }
          if (reminderOk && skipped) counters.remindersSkipped += 1;
          else if (reminderOk) counters.remindersAccepted += 1;
          else counters.remindersFailed += 1;
          team.lastReminder = { ok: reminderOk, skipped, requestId, atMs: at, errorCode };
          persist();
        } else {
          if (team.nextSupervisionAtMs === null) team.nextSupervisionAtMs = at + idleInterval;
          if (at < team.nextSupervisionAtMs) continue;
          while (team.nextSupervisionAtMs <= at) team.nextSupervisionAtMs += idleInterval;
          team.lastTickAtMs = at;
          counters.ticks += 1;
          counters.supervisionTicks += 1;
          persist();
          try {
            const idleTimerInfo = { exists: false, desired: 'none', revision: team.revision, generation: team.generation };
            if (team.teamId) { idleTimerInfo.teamId = team.teamId; idleTimerInfo.workspaceKey = team.workspaceKey ?? null; }
            await onTick?.(teamId, { timer: idleTimerInfo });
          } catch (error) {
            counters.errors += 1;
            warn('team_timer_supervision_failed:' + safeError(error));
          }
        }
      }
    } catch (error) {
      counters.errors += 1;
      warn('team_timer_tick_failed:' + safeError(error));
    } finally {
      ticking = false;
      if (!disposed) reschedule();
    }
  }

  async function sync({ teamId, leaderSessionId = undefined, workspaceKey = undefined, desired, reasonCode = undefined } = {}) {
    if (disposed) throw Object.assign(new Error('team timer service disposed'), { code: 'TEAM_TIMER_DISPOSED', retryable: false });
    if (typeof teamId !== 'string' || !TEAM_ID.test(teamId)) throw Object.assign(new Error('invalid teamId'), { code: 'TEAM_TIMER_INVALID_TEAM', retryable: false });
    if (!['active', 'none', 'keep'].includes(desired)) throw Object.assign(new Error('desired must be active, none or keep'), { code: 'TEAM_TIMER_INVALID_DESIRED', retryable: false });
    const key = resolveKey(teamId, leaderSessionId);
    const at = now();
    const existing = teams.get(key);
    if (desired === 'keep' || (desired === 'active' && existing?.active === true) || (desired === 'none' && existing && existing.active === false && existing.desired === 'none')) {
      counters.syncNoop += 1;
      return { status: 'noop', result: { ...(existing ? snapshot(key) : { exists: false, desired: 'none', revision: 0, generation: 0 }), reasonCode } };
    }
    if (desired === 'active') {
      const next = {
        active: true, desired: 'active', generation: (existing?.generation ?? 0) + 1, revision: (existing?.revision ?? 0) + 1,
        nextDueAtMs: at + activeInterval, nextSupervisionAtMs: null, lastTickAtMs: existing?.lastTickAtMs ?? null, lastReminder: existing?.lastReminder ?? null,
        teamId: typeof teamId === 'string' && TEAM_ID.test(teamId) ? teamId : existing?.teamId ?? null, workspaceKey: typeof workspaceKey === 'string' && workspaceKey ? workspaceKey.slice(0, 512) : existing?.workspaceKey ?? null,
      };
      teams.set(key, next);
      reschedule();
      persist();
      counters.syncApplied += 1;
      return { status: 'applied', result: { ...snapshot(key), reasonCode } };
    }
    const next = {
      active: false, desired: 'none', generation: existing?.generation ?? 0, revision: (existing?.revision ?? 0) + 1,
      nextDueAtMs: null, nextSupervisionAtMs: at + idleInterval, lastTickAtMs: existing?.lastTickAtMs ?? null, lastReminder: existing?.lastReminder ?? null,
      teamId: typeof teamId === 'string' && TEAM_ID.test(teamId) ? teamId : existing?.teamId ?? null, workspaceKey: typeof workspaceKey === 'string' && workspaceKey ? workspaceKey.slice(0, 512) : existing?.workspaceKey ?? null,
    };
    teams.set(key, next);
    reschedule();
    persist();
    counters.syncApplied += 1;
    return { status: 'applied', result: { ...snapshot(key), reasonCode } };
  }

  function ensureTeam(teamId, { leaderSessionId = undefined, workspaceKey = undefined } = {}) {
    if (disposed) return null;
    if (typeof teamId !== 'string' || !TEAM_ID.test(teamId)) return null;
    let key;
    try { key = resolveKey(teamId, leaderSessionId); } catch { return null; }
    let team = teams.get(key);
    if (!team) {
      team = {
        active: false, desired: 'none', generation: 0, revision: 0,
        nextDueAtMs: null, nextSupervisionAtMs: now() + Math.min(idleInterval, 1500),
        lastTickAtMs: null, lastReminder: null,
        teamId: typeof teamId === 'string' && TEAM_ID.test(teamId) ? teamId : null, workspaceKey: typeof workspaceKey === 'string' && workspaceKey ? workspaceKey.slice(0, 512) : null,
      };
      teams.set(key, team);
      persist();
    }
    reschedule();
    return snapshot(key);
  }

  function recordReminder(teamId, { ok = false, requestId = null, errorCode = null, skipped = null } = {}) {
    const team = teams.get(teamId);
    if (!team) return false;
    team.lastReminder = { ok: ok === true, skipped: typeof skipped === 'string' && skipped ? skipped.slice(0, 80) : null, requestId: typeof requestId === 'string' ? requestId.slice(0, 160) : null, atMs: now(), errorCode: typeof errorCode === 'string' ? errorCode.slice(0, 80) : null };
    persist();
    return true;
  }

  function migrateTeamKey(oldTeamId, leaderSessionId, { workspaceKey = undefined } = {}) {
    if (disposed) return null;
    if (typeof oldTeamId !== 'string' || !TEAM_ID.test(oldTeamId)) return null;
    if (typeof leaderSessionId !== 'string' || !TEAM_ID.test(leaderSessionId)) return null;
    const old = teams.get(oldTeamId);
    if (!old) return null;
    if (teams.has(leaderSessionId)) return snapshot(leaderSessionId);
    teams.delete(oldTeamId);
    teams.set(leaderSessionId, { ...old, teamId: old.teamId ?? oldTeamId, workspaceKey: typeof workspaceKey === 'string' && workspaceKey ? workspaceKey.slice(0, 512) : old.workspaceKey ?? null });
    reschedule();
    persist();
    return snapshot(leaderSessionId);
  }

  function diagnostics() {
    return { ...counters, identity: leaderKeyed ? 'leader' : 'team', driverActive: driver !== null, driverDueAtMs, teams: teams.size, activeTeams: [...teams.values()].filter((team) => team.active).length, statePersistent: Boolean(stateFile), intervalMs: activeInterval, supervisionIntervalMs: idleInterval };
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    clearDriver();
    persist();
  }

  reschedule();

  function kick(teamId, { delayMs = 0 } = {}) {
    if (disposed) return null;
    if (typeof teamId !== "string" || !TEAM_ID.test(teamId)) return null;
    const team = teams.get(teamId);
    if (!team || team.active !== true) return null;
    const wait = Number.isFinite(delayMs) ? Math.max(0, delayMs) : 0;
    team.nextDueAtMs = now() + wait;
    team.revision = (team.revision ?? 0) + 1;
    reschedule();
    persist();
    return snapshot(teamId);
  }

  return { sync, snapshot, tick, recordReminder, diagnostics, dispose, ensureTeam, kick, migrateTeamKey, _teams: teams };
}
