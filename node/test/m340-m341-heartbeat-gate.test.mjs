import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { attachHost } from '../adapter/host-plugin.js';
import { createTeamTimerService } from '../adapter/team-timer-service.js';
import { getBuiltinRuleSet } from '../constraint/builtins/first-batch.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
class FakeHarnessError extends Error {}

function fakeClient() {
  return {
    async decideHook(envelope) { return { protocolVersion: '1.0', requestId: envelope.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; },
    async observeHook(envelope) { return { protocolVersion: '1.0', requestId: envelope.requestId, outcome: 'continue', source: 'orleans-authority', actions: [], effects: [], extensions: {} }; },
  };
}

function makeLeader(teamId, sessionId) {
  const followups = [];
  const prompts = [];
  const inbox = { nextTurn: [], nextStep: [] };
  const leader = {
    id: sessionId, name: 'lead', status: 'idle',
    session: { id: sessionId, header: { id: sessionId, name: 'lead' } },
    inbox,
    followup(message) { followups.push(message); inbox.nextTurn.push(message); },
    ctx: { reflect: { get: (service) => (service === 'agentPresets' ? { composedPreset: () => 'moss-team' } : undefined) } },
  };
  return { teamId, sessionId, leader, followups, prompts, inbox };
}

async function createHarness({ leaders = [makeLeader('team-a', 'sid-lead')], schedule, scheduleMode = 'catalog', forwardHooks = false, teamTimerIntervalMs = 60000 } = {}) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-heartbeat-gate-'));
  const clock = { at: 1000 };
  const warnings = [];
  const listeners = new Map();
  const agents = new Map(leaders.map((entry) => [entry.sessionId, entry.leader]));
  const leaderByTeam = new Map(leaders.map((entry) => [entry.teamId, entry]));
  const scheduleService = schedule === undefined ? undefined : (schedule === null ? null : schedule);
  const ctx = {
    on(event, listener) {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push(listener);
      return () => {};
    },
    tools: { register() { return () => {}; }, guard() { return () => {}; } },
    get(name) {
      if (name === 'agents') return { list: () => [...agents.values()], get: (id) => agents.get(id) };
      if (name === 'agentPresets') return { composedPreset: () => 'moss-team' };
      if (name === 'schedule') return scheduleService;
      if (name === 'sessionController') return { async prompt(request) { const entry = leaders.find((item) => item.sessionId === request.sessionId); entry?.prompts.push(request); return { accepted: true }; } };
      return undefined;
    },
  };
  const resolveBinding = async (sessionId) => {
    const entry = leaders.find((item) => item.sessionId === sessionId);
    return entry ? { managed: true, teamId: entry.teamId, role: 'leader', memberId: 'lead' } : null;
  };
  const state = await attachHost(ctx, {
    client: fakeClient(), HarnessErrorCtor: FakeHarnessError, registerTools: false, forwardHooks, attachPrompts: false, teamAutoEnable: false, leaderModePolicy: false,
    resolveBinding,
    constraints: { enabled: true, mode: 'enforce', ruleSet: getBuiltinRuleSet(), authorityProvider: async () => ({ authoritySeq: 1, leaderEpoch: 1, leaderMode: 'normal', policyRevision: 'p-1' }), projectionProvider: () => ({}) },
    constraintStateDir: stateDir, teamTimerIntervalMs, teamTimerSupervisionIntervalMs: teamTimerIntervalMs,
    now: () => clock.at,
    spoolPath: path.join(stateDir, 'spool.jsonl'), maxAttempts: 1,
  });
  for (const entry of leaders) {
    state.constraintTimerService.sync({ teamId: entry.teamId, desired: 'active', reasonCode: 'TEST_START' });
  }
  const forceTick = async (teamId = leaders[0].teamId) => {
    const team = state.constraintTimerService._teams.get(teamId);
    team.nextDueAtMs = clock.at;
    await state.constraintTimerService.tick();
  };
  const lastReminder = (teamId = leaders[0].teamId) => {
    try {
      return JSON.parse(fs.readFileSync(path.join(stateDir, 'team-timers.json'), 'utf8'))?.teams?.[teamId]?.lastReminder ?? null;
    } catch { return null; }
  };
  const cleanup = () => {
    try { state.dispose(); } catch { /* best effort */ }
    try { fs.rmSync(stateDir, { recursive: true, force: true }); } catch { /* best effort */ }
  };
  return { state, clock, warnings, listeners, leaders, leaderByTeam, forceTick, lastReminder, cleanup, stateDir };
}

test('m340 heartbeat gate skips unconsumed followup, re-sends after inbox consumption, and caps unconsumed skips at 3 ticks', async () => {
  const h = await createHarness({ schedule: { entries: [], async catalog() { return this.entries; } } });
  try {
    const entry = h.leaderByTeam.get('team-a');
    await h.forceTick('team-a');
    assert.equal(entry.followups.length, 1, 'first tick delivers one trigger followup');
    assert.equal(h.lastReminder().ok, true);
    assert.equal(h.lastReminder().skipped, null);
    assert.equal(h.lastReminder().errorCode, null);
    assert.equal(h.state.constraintTimerService.diagnostics().remindersAccepted, 1);
    assert.equal(h.state.constraintTimerHeartbeat.diagnostics().pendingTeams, 1);

    for (let i = 0; i < 3; i += 1) {
      await h.forceTick('team-a');
      assert.equal(entry.followups.length, 1, 'unconsumed queued heartbeat must not enqueue duplicates');
      assert.equal(h.lastReminder().ok, true, 'skipped is not a reminder failure');
      assert.equal(h.lastReminder().skipped, 'unconsumed');
      assert.equal(h.lastReminder().errorCode, null);
    }
    assert.equal(h.state.constraintTimerService.diagnostics().remindersSkipped, 3);
    assert.equal(h.state.constraintTimerService.diagnostics().remindersFailed, 0);

    await h.forceTick('team-a');
    assert.equal(entry.followups.length, 2, 'after 3 unconsumed skips the safety cap allows one resend');
    assert.equal(h.lastReminder().ok, true);
    assert.equal(h.lastReminder().skipped, null);
    assert.equal(h.state.constraintTimerHeartbeat.diagnostics().pending['team-a'].messageId, entry.followups[1].id);

    entry.inbox.nextTurn.length = 0;
    await h.forceTick('team-a');
    assert.equal(entry.followups.length, 3, 'claiming the queued message lets the next tick send normally');
    assert.equal(h.lastReminder().skipped, null);
    assert.equal(h.state.constraintTimerHeartbeat.diagnostics().pending['team-a'].messageId, entry.followups[2].id);
  } finally { h.cleanup(); }
});

test('m340 heartbeat gate marks prompt-fallback reminders consumed on session/event turn/start', async () => {
  const entry = makeLeader('team-a', 'sid-lead');
  entry.leader.followup = undefined;
  const h = await createHarness({ leaders: [entry], schedule: { entries: [], async catalog() { return []; } }, forwardHooks: true });
  try {
    await h.forceTick('team-a');
    assert.equal(entry.prompts.length, 1, 'fallback prompt delivers without a messageId');
    await h.forceTick('team-a');
    assert.equal(entry.prompts.length, 1);
    assert.equal(h.lastReminder().skipped, 'unconsumed');
    const sessionEventListeners = h.listeners.get('session/event') ?? [];
    assert.ok(sessionEventListeners.length > 0, 'session/event hook registered');
    for (const listener of sessionEventListeners) listener({ session: { id: 'sid-lead' } }, { type: 'turn/start', data: { turn: 2 } });
    await sleep(40);
    await h.forceTick('team-a');
    assert.equal(entry.prompts.length, 2, 'turn/start consumes the pending reminder so the next tick can remind again');
    assert.equal(h.lastReminder().skipped, null);
  } finally { h.cleanup(); }
});

test('m340 heartbeat gate keeps dedupe state independent across teams', async () => {
  const a = makeLeader('team-a', 'sid-lead-a');
  const b = makeLeader('team-b', 'sid-lead-b');
  const h = await createHarness({ leaders: [a, b], schedule: { entries: [], async catalog() { return []; } } });
  try {
    await h.forceTick('team-a');
    await h.forceTick('team-b');
    assert.equal(a.followups.length, 1);
    assert.equal(b.followups.length, 1);
    b.inbox.nextTurn.length = 0;
    await h.forceTick('team-a');
    await h.forceTick('team-b');
    assert.equal(a.followups.length, 1, 'team-a stays unconsumed and skipped');
    assert.equal(h.lastReminder('team-a').skipped, 'unconsumed');
    assert.equal(b.followups.length, 2, 'team-b consumption does not release team-a dedupe');
    assert.equal(h.lastReminder('team-b').skipped, null);
    assert.equal(h.state.constraintTimerHeartbeat.diagnostics().pendingTeams, 2);
  } finally { h.cleanup(); }
});

test('m341 heartbeat gate skips when the leader already has an owned armed schedule (paused counts, ended/inactive/foreign do not block)', async () => {
  const entry = makeLeader('team-a', 'sid-lead');
  const schedule = { entries: [], async catalog() { return this.entries; } };
  const h = await createHarness({ leaders: [entry], schedule });
  try {
    schedule.entries = [{ id: 's-active', kind: 'rrule', status: 'active', title: '周期巡检', target: { kind: 'session', sessionId: 'sid-lead' } }];
    await h.forceTick('team-a');
    assert.equal(entry.followups.length, 0);
    assert.equal(h.lastReminder().ok, true);
    assert.equal(h.lastReminder().skipped, 'has_schedule');
    assert.equal(h.lastReminder().errorCode, null);
    assert.equal(h.state.constraintTimerService.diagnostics().remindersSkipped, 1);

    schedule.entries = [{ id: 's-paused', kind: 'rrule', status: 'paused', title: '周期巡检', target: { kind: 'session', sessionId: 'sid-lead' } }];
    await h.forceTick('team-a');
    assert.equal(entry.followups.length, 0, 'paused schedule still counts as existing');
    assert.equal(h.lastReminder().skipped, 'has_schedule');

    schedule.entries = [{ id: 's-ended', kind: 'rrule', status: 'ended', title: '周期巡检', target: { kind: 'session', sessionId: 'sid-lead' } }];
    await h.forceTick('team-a');
    assert.equal(entry.followups.length, 1, 'ended schedule does not suppress the reminder');
    assert.equal(h.lastReminder().skipped, null);

    entry.inbox.nextTurn.length = 0;
    schedule.entries = [{ id: 's-inactive', kind: 'rrule', status: 'inactive', title: '周期巡检', target: { kind: 'session', sessionId: 'sid-lead' } }];
    await h.forceTick('team-a');
    assert.equal(entry.followups.length, 2, 'inactive schedule does not suppress the reminder');

    entry.inbox.nextTurn.length = 0;
    schedule.entries = [{ id: 's-foreign', kind: 'rrule', status: 'active', title: '周期巡检', target: { kind: 'session', sessionId: 'sid-other' } }];
    await h.forceTick('team-a');
    assert.equal(entry.followups.length, 3, 'another session schedule does not suppress this leader reminder');
    assert.equal(h.lastReminder().skipped, null);
  } finally { h.cleanup(); }
});

test('m341 heartbeat gate degrades with throttled warning and skipped on unavailable/invalid schedule readings', async () => {
  const entry = makeLeader('team-a', 'sid-lead');
  const h = await createHarness({ leaders: [entry], schedule: null });
  try {
    await h.forceTick('team-a');
    assert.equal(entry.followups.length, 0, 'unavailable schedule reading fails closed without sending');
    assert.equal(h.lastReminder().ok, true);
    assert.equal(h.lastReminder().skipped, 'schedule_unavailable');
    assert.equal(h.lastReminder().errorCode, null);
    assert.equal(h.state.constraintTimerService.diagnostics().remindersFailed, 0);
    const warningCount = () => h.state.warnings.filter((item) => item.code === 'team_timer_heartbeat_schedule_unavailable').length;
    assert.equal(warningCount(), 1);
    await h.forceTick('team-a');
    assert.equal(warningCount(), 1, 'warning is throttled within the 5 minute window');
    assert.equal(entry.followups.length, 0);
    h.clock.at += 300001;
    await h.forceTick('team-a');
    assert.equal(warningCount(), 2, 'warning is repeated after the throttle window');
  } finally { h.cleanup(); }

  const throwingEntry = makeLeader('team-a', 'sid-lead');
  const throwing = await createHarness({ leaders: [throwingEntry], schedule: { async catalog() { throw Object.assign(new Error('schedule store locked'), { code: 'SCHEDULE_LOCKED' }); } } });
  try {
    await throwing.forceTick('team-a');
    assert.equal(throwingEntry.followups.length, 0);
    assert.equal(throwing.lastReminder().ok, true);
    assert.equal(throwing.lastReminder().skipped, 'schedule_unavailable');
    assert.equal(throwing.state.warnings.some((item) => item.message.includes('SCHEDULE_LOCKED')), true);
  } finally { throwing.cleanup(); }

  const listedEntry = makeLeader('team-a', 'sid-lead');
  const listedSchedule = { async list() { return { items: [], shown: 0, total: 0, limit: 500, offset: 0 }; } };
  const listed = await createHarness({ leaders: [listedEntry], schedule: listedSchedule });
  try {
    await listed.forceTick('team-a');
    assert.equal(listedEntry.followups.length, 1, 'list fallback works when catalog is absent');
  } finally { listed.cleanup(); }
});

test('m340 team-timer-service records skipped reminders as ok with skipped reason and counts remindersSkipped compatibly', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-timer-skipped-'));
  const stateFile = path.join(dir, 'team-timers.json');
  fs.writeFileSync(stateFile, JSON.stringify({ schema: 'moss-team-timers/v1', updatedAtMs: 1, teams: { 'team-old': { active: false, allowed: true, generation: 0, revision: 0, lastReminder: { ok: false, requestId: 'old-req', atMs: 1, errorCode: 'OLD_ERROR' } } } }), 'utf8');
  let clock = 100;
  let result = { accepted: true, skipped: 'has_schedule' };
  const service = createTeamTimerService({
    stateFile, intervalMs: 20, supervisionIntervalMs: 20, now: () => clock,
    onReminder: async () => result, onTick: async () => {},
  });
  try {
    const restored = service._teams.get('team-old');
    assert.equal(restored.lastReminder.skipped, null, 'legacy lastReminder without skipped restores with null');
    assert.equal(restored.lastReminder.ok, false);
    service.sync({ teamId: 'team-a', desired: 'active', reasonCode: 'TEST' });
    const team = service._teams.get('team-a');
    team.nextDueAtMs = clock;
    await service.tick();
    let doc = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.deepEqual(doc.teams['team-a'].lastReminder, { ok: true, skipped: 'has_schedule', requestId: doc.teams['team-a'].lastReminder.requestId, atMs: 100, errorCode: null });
    assert.equal(service.diagnostics().remindersSkipped, 1);
    assert.equal(service.diagnostics().remindersAccepted, 0);
    assert.equal(service.diagnostics().remindersFailed, 0);
    result = true;
    clock = 200;
    team.nextDueAtMs = clock;
    await service.tick();
    doc = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(doc.teams['team-a'].lastReminder.ok, true);
    assert.equal(doc.teams['team-a'].lastReminder.skipped, null);
    assert.equal(service.diagnostics().remindersAccepted, 1);
    result = false;
    clock = 300;
    team.nextDueAtMs = clock;
    await service.tick();
    doc = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(doc.teams['team-a'].lastReminder.ok, false);
    assert.equal(doc.teams['team-a'].lastReminder.errorCode, 'TIMER_REMINDER_NOT_ACCEPTED');
    assert.equal(service.diagnostics().remindersFailed, 1);
  } finally {
    service.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
