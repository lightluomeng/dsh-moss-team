import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTeamTimerService } from '../adapter/team-timer-service.js';
import { executeSyncTeamTimer } from '../adapter/sync-team-timer-tool.js';

const START = 5_000_000;
const LEADER_A = 'session-11111111-2222-3333-4444-555555555555';
const LEADER_B = 'session-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const OLD_TEAM = 'ws-0123456789abcdef01234567';

async function flush(rounds = 10) {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

function makeClock(start = START) {
  let current = start;
  let nextId = 1;
  const timers = new Map();
  const setTimeoutImpl = (fn, delay) => {
    const handle = { id: nextId++, fn, delay, dueAt: current + delay, cleared: false, fired: false, unref() { return handle; } };
    timers.set(handle.id, handle);
    return handle;
  };
  const clearTimeoutImpl = (handle) => { if (handle) { handle.cleared = true; timers.delete(handle.id); } };
  const pending = () => [...timers.values()].filter((handle) => !handle.cleared && !handle.fired).sort((a, b) => a.dueAt - b.dueAt || a.id - b.id);
  const advance = async (ms) => {
    const target = current + ms;
    let guard = 0;
    for (;;) {
      await flush();
      const next = pending().find((handle) => handle.dueAt <= target);
      if (!next) break;
      if (guard++ > 40) throw new Error('fake timer runaway');
      current = Math.max(current, next.dueAt);
      timers.delete(next.id);
      next.fired = true;
      next.fn();
    }
    current = target;
    await flush();
  };
  return { now: () => current, setTimeoutImpl, clearTimeoutImpl, advance };
}

function tempState(teams) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-m361-timer-'));
  const stateFile = path.join(dir, 'team-timers.json');
  fs.writeFileSync(stateFile, JSON.stringify({ schema: 'moss-team-timers/v1', updatedAtMs: 1, teams }), 'utf8');
  return { dir, stateFile, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('m361: leader-keyed timer stores context teamId and ticks/reminds on the leader session id', async () => {
  const state = tempState({});
  try {
    const clock = makeClock();
    const ticks = [];
    const reminders = [];
    const service = createTeamTimerService({
      stateFile: state.stateFile, intervalMs: 1000, supervisionIntervalMs: 1000,
      now: clock.now, setTimeoutImpl: clock.setTimeoutImpl, clearTimeoutImpl: clock.clearTimeoutImpl,
      identity: 'leader',
      onTick: async (key, info) => { ticks.push({ key, info }); },
      onReminder: async (key, info) => { reminders.push({ key, info }); return true; },
    });
    const applied = await service.sync({ teamId: OLD_TEAM, leaderSessionId: LEADER_A, workspaceKey: 'wk-a', desired: 'active' });
    assert.equal(applied.status, 'applied');
    assert.equal(service.snapshot(LEADER_A).active, true);
    assert.equal(service.snapshot(OLD_TEAM), null);
    assert.equal(service.diagnostics().identity, 'leader');
    const record = service._teams.get(LEADER_A);
    assert.equal(record.teamId, OLD_TEAM);
    assert.equal(record.workspaceKey, 'wk-a');

    const doc = JSON.parse(fs.readFileSync(state.stateFile, 'utf8'));
    assert.deepEqual(Object.keys(doc.teams), [LEADER_A]);
    assert.equal(doc.teams[LEADER_A].teamId, OLD_TEAM);
    assert.equal(doc.teams[LEADER_A].workspaceKey, 'wk-a');

    await clock.advance(1000);
    assert.equal(ticks.length, 1);
    assert.equal(ticks[0].key, LEADER_A);
    assert.equal(ticks[0].info.timer.teamId, OLD_TEAM);
    assert.equal(ticks[0].info.timer.workspaceKey, 'wk-a');
    assert.equal(reminders.length, 1);
    assert.equal(reminders[0].key, LEADER_A);
    assert.equal(reminders[0].info.teamId, OLD_TEAM);
    assert.equal(reminders[0].info.workspaceKey, 'wk-a');
    assert.ok(reminders[0].info.requestId.startsWith('moss-timer:' + LEADER_A + ':'));
    service.dispose();

    const restored = createTeamTimerService({ stateFile: state.stateFile, intervalMs: 1000, now: clock.now, setTimeoutImpl: clock.setTimeoutImpl, clearTimeoutImpl: clock.clearTimeoutImpl, identity: 'leader' });
    assert.equal(restored.snapshot(LEADER_A).active, true);
    restored.dispose();
  } finally { state.cleanup(); }
});

test('m361: two leader sessions keep independent timers for the same workspace', async () => {
  const state = tempState({});
  try {
    const clock = makeClock();
    const service = createTeamTimerService({ stateFile: state.stateFile, intervalMs: 1000, now: clock.now, setTimeoutImpl: clock.setTimeoutImpl, clearTimeoutImpl: clock.clearTimeoutImpl, identity: 'leader', onTick: async () => {}, onReminder: async () => true });
    await service.sync({ teamId: OLD_TEAM, leaderSessionId: LEADER_A, workspaceKey: 'wk', desired: 'active' });
    await service.sync({ teamId: OLD_TEAM, leaderSessionId: LEADER_B, workspaceKey: 'wk', desired: 'active' });
    assert.equal(service.snapshot(LEADER_A).active, true);
    assert.equal(service.snapshot(LEADER_B).active, true);
    await service.sync({ teamId: OLD_TEAM, leaderSessionId: LEADER_A, workspaceKey: 'wk', desired: 'none' });
    assert.equal(service.snapshot(LEADER_A).active, false);
    assert.equal(service.snapshot(LEADER_B).active, true);
    assert.equal(service.diagnostics().teams, 2);
    service.dispose();
  } finally { state.cleanup(); }
});

test('m361: migrateTeamKey moves a legacy team-keyed timer to the current leader id without clobbering an existing record', async () => {
  const state = tempState({ [OLD_TEAM]: { active: true, desired: 'active', generation: 3, revision: 2, nextDueAtMs: START + 4000, nextSupervisionAtMs: null, lastTickAtMs: null, lastReminder: null } });
  try {
    const clock = makeClock();
    const service = createTeamTimerService({ stateFile: state.stateFile, intervalMs: 1000, now: clock.now, setTimeoutImpl: clock.setTimeoutImpl, clearTimeoutImpl: clock.clearTimeoutImpl, identity: 'leader', onTick: async () => {}, onReminder: async () => true });
    const moved = service.migrateTeamKey(OLD_TEAM, LEADER_A, { workspaceKey: 'wk-a' });
    assert.equal(moved.active, true);
    assert.equal(moved.generation, 3);
    assert.equal(service.snapshot(OLD_TEAM), null);
    const record = service._teams.get(LEADER_A);
    assert.equal(record.teamId, OLD_TEAM);
    assert.equal(record.workspaceKey, 'wk-a');
    assert.equal(record.nextDueAtMs, START + 4000);
    const doc = JSON.parse(fs.readFileSync(state.stateFile, 'utf8'));
    assert.deepEqual(Object.keys(doc.teams), [LEADER_A]);

    await service.sync({ teamId: OLD_TEAM, leaderSessionId: LEADER_B, workspaceKey: 'wk-a', desired: 'none' });
    service._teams.set(OLD_TEAM, { ...service._teams.get(LEADER_B), nextDueAtMs: START + 1 });
    const untouched = service.migrateTeamKey(OLD_TEAM, LEADER_B);
    assert.equal(untouched.active, false);
    assert.equal(service._teams.has(OLD_TEAM), true);
    service.dispose();
  } finally { state.cleanup(); }
});

test('m361: legacy (team-keyed) timer identity keeps its original keys and payload shape', async () => {
  const state = tempState({});
  try {
    const clock = makeClock();
    const service = createTeamTimerService({ stateFile: state.stateFile, intervalMs: 1000, now: clock.now, setTimeoutImpl: clock.setTimeoutImpl, clearTimeoutImpl: clock.clearTimeoutImpl, onTick: async () => {}, onReminder: async () => true });
    const applied = await service.sync({ teamId: OLD_TEAM, workspaceKey: 'wk', desired: 'active' });
    assert.equal(applied.status, 'applied');
    assert.equal(service.snapshot(OLD_TEAM).active, true);
    assert.equal(service.snapshot(LEADER_A), null);
    assert.equal(service.diagnostics().identity, 'team');
    assert.equal(service._teams.get(OLD_TEAM).teamId, OLD_TEAM);
    service.dispose();
  } finally { state.cleanup(); }
});

test('m361: dmt_sync_team_timer operates on the leader-keyed timer when binding.teamId is the leader session id', async () => {
  const state = tempState({});
  try {
    const clock = makeClock();
    const service = createTeamTimerService({ stateFile: state.stateFile, intervalMs: 1000, now: clock.now, setTimeoutImpl: clock.setTimeoutImpl, clearTimeoutImpl: clock.clearTimeoutImpl, identity: 'leader', onTick: async () => {}, onReminder: async () => true });
    const binding = { managed: true, role: 'leader', teamId: LEADER_A };
    const started = await executeSyncTeamTimer({ args: { action: 'start' }, sessionId: LEADER_A, binding, timerService: service, now: clock.now });
    assert.equal(started.ok, true);
    assert.equal(started.status, 'applied');
    assert.equal(started.teamId, LEADER_A);
    assert.equal(started.state.active, true);
    assert.equal(service.snapshot(LEADER_A).active, true);
    assert.equal(service.snapshot(OLD_TEAM), null);
    const status = await executeSyncTeamTimer({ args: { action: 'status' }, sessionId: LEADER_A, binding, timerService: service, now: clock.now });
    assert.equal(status.ok, true);
    assert.equal(status.state.active, true);
    assert.ok(Number.isFinite(status.state.nextDueAtMs));
    const stopped = await executeSyncTeamTimer({ args: { action: 'stop' }, sessionId: LEADER_A, binding, timerService: service, now: clock.now });
    assert.equal(stopped.status, 'applied');
    assert.equal(stopped.state.active, false);
    service.dispose();
  } finally { state.cleanup(); }
});
