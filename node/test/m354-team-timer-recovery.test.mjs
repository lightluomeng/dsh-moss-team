import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTeamTimerService } from '../adapter/team-timer-service.js';

const START = 2_000_000;

async function flush(rounds = 10) {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

function makeClock(start = START) {
  let current = start;
  let nextId = 1;
  const timers = new Map();
  const setTimeoutImpl = (fn, delay) => {
    const handle = { id: nextId++, fn, delay, dueAt: current + delay, cleared: false, fired: false, unrefed: false, unref() { handle.unrefed = true; return handle; } };
    timers.set(handle.id, handle);
    return handle;
  };
  const clearTimeoutImpl = (handle) => {
    if (!handle) return;
    handle.cleared = true;
    timers.delete(handle.id);
  };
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
  return { now: () => current, setTimeoutImpl, clearTimeoutImpl, advance, pending, timers };
}

function tempState(teams) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-m354-'));
  const stateFile = path.join(dir, 'team-timers.json');
  fs.writeFileSync(stateFile, JSON.stringify({ schema: 'moss-team-timers/v1', updatedAtMs: 1, teams }), 'utf8');
  return { dir, stateFile, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

function serviceOptions(clock, stateFile, overrides = {}) {
  return {
    ...(stateFile ? { stateFile } : {}),
    intervalMs: 1000,
    supervisionIntervalMs: 1000,
    now: clock.now,
    setTimeoutImpl: clock.setTimeoutImpl,
    clearTimeoutImpl: clock.clearTimeoutImpl,
    onTick: async () => {},
    onReminder: async () => true,
    ...overrides,
  };
}

test('m354 restored active team with overdue nextDueAtMs catches up once immediately and advances to the next future slot', async () => {
  const state = tempState({ 'team-a': { active: true, desired: 'active', generation: 1, revision: 1, nextDueAtMs: START - 2500, nextSupervisionAtMs: null, lastTickAtMs: START - 100000, lastReminder: { ok: true, skipped: 'has_schedule', requestId: 'old', atMs: START - 100000, errorCode: null } } });
  const clock = makeClock(START);
  const ticks = [];
  const reminders = [];
  const service = createTeamTimerService(serviceOptions(clock, state.stateFile, {
    onTick: async (teamId, payload) => { ticks.push({ teamId, exists: payload.timer.exists, nextDueAtMs: payload.timer.nextDueAtMs }); },
    onReminder: async (teamId, info) => { reminders.push({ teamId, ...info }); return true; },
  }));
  try {
    assert.equal(service.snapshot('team-a').nextDueAtMs, START - 2500, 'restore keeps persisted nextDueAtMs');
    assert.equal(clock.pending().length, 1);
    assert.equal(clock.pending()[0].delay, 0, 'overdue team schedules immediately');
    assert.equal(clock.pending()[0].unrefed, true);
    await clock.advance(0);
    assert.equal(ticks.length, 1);
    assert.deepEqual(ticks[0], { teamId: 'team-a', exists: true, nextDueAtMs: START + 500 });
    assert.equal(reminders.length, 1, 'one tick sends exactly one reminder despite multiple missed slots');
    assert.equal(reminders[0].teamId, 'team-a');
    assert.equal(reminders[0].dueAtMs, START);
    assert.equal(reminders[0].requestId, `moss-timer:team-a:1:${Math.floor((START + 500) / 1000)}`);
    assert.equal(service._teams.get('team-a').lastTickAtMs, START);
    assert.equal(service.snapshot('team-a').nextDueAtMs, START + 500);
    assert.equal(clock.pending().length, 1);
    assert.equal(clock.pending()[0].dueAt, START + 500);
    await clock.advance(499);
    assert.equal(ticks.length, 1);
    await clock.advance(1);
    assert.equal(ticks.length, 2);
    assert.equal(reminders.length, 2);
    assert.equal(service.snapshot('team-a').nextDueAtMs, START + 1500);
    assert.equal(clock.pending()[0].dueAt, START + 1500);
  } finally {
    service.dispose();
    state.cleanup();
  }
});

test('m354 restored active team aligns to a future nextDueAtMs instead of activeInterval; legacy missing due falls back to now+activeInterval', async () => {
  const future = tempState({ 'team-a': { active: true, desired: 'active', generation: 1, revision: 1, nextDueAtMs: START + 500 } });
  const clock = makeClock(START);
  const ticks = [];
  const service = createTeamTimerService(serviceOptions(clock, future.stateFile, { intervalMs: 100000, supervisionIntervalMs: 100000, onTick: async (teamId, payload) => { ticks.push({ teamId, exists: payload.timer.exists }); } }));
  try {
    assert.equal(clock.pending().length, 1);
    assert.equal(clock.pending()[0].delay, 500, 'timer aligned to nextDueAtMs, not the 100s activeInterval');
    await clock.advance(499);
    assert.equal(ticks.length, 0);
    await clock.advance(1);
    assert.deepEqual(ticks, [{ teamId: 'team-a', exists: true }]);
    assert.equal(service.snapshot('team-a').nextDueAtMs, START + 500 + 100000);
    assert.equal(clock.pending()[0].dueAt, START + 500 + 100000);
  } finally {
    service.dispose();
    future.cleanup();
  }

  const legacy = tempState({ 'team-b': { active: true, desired: 'active', generation: 1, revision: 1 } });
  const legacyClock = makeClock(START);
  const legacyService = createTeamTimerService(serviceOptions(legacyClock, legacy.stateFile, { intervalMs: 1234, supervisionIntervalMs: 1234 }));
  try {
    assert.equal(legacyService.snapshot('team-b').nextDueAtMs, START + 1234);
    assert.equal(legacyClock.pending()[0].dueAt, START + 1234);
  } finally {
    legacyService.dispose();
    legacy.cleanup();
  }
});

test('m354 multi-team single aligned timer fires active and supervision teams independently at their own due times', async () => {
  const state = tempState({
    'team-a': { active: true, desired: 'active', generation: 1, revision: 1, nextDueAtMs: START + 1000 },
    'team-b': { active: true, desired: 'active', generation: 1, revision: 1, nextDueAtMs: START + 3000 },
    'team-c': { active: false, desired: 'none', generation: 0, revision: 0, nextSupervisionAtMs: START + 500 },
    'team-d': { active: false, desired: 'none', generation: 0, revision: 0, nextSupervisionAtMs: START + 2500 },
  });
  const clock = makeClock(START);
  const ticks = [];
  const reminders = [];
  const service = createTeamTimerService(serviceOptions(clock, state.stateFile, {
    onTick: async (teamId, payload) => { ticks.push({ teamId, exists: payload.timer.exists }); },
    onReminder: async (teamId, info) => { reminders.push({ teamId, atMs: info.dueAtMs }); return true; },
  }));
  try {
    assert.equal(clock.pending().length, 1);
    assert.equal(clock.pending()[0].dueAt, START + 500);
    await clock.advance(500);
    assert.deepEqual(ticks.slice(-1), [{ teamId: 'team-c', exists: false }]);
    assert.equal(reminders.length, 0);
    assert.equal(clock.pending().length, 1);
    assert.equal(clock.pending()[0].dueAt, START + 1000);
    await clock.advance(500);
    assert.deepEqual(ticks.slice(-1), [{ teamId: 'team-a', exists: true }]);
    assert.deepEqual(reminders, [{ teamId: 'team-a', atMs: START + 1000 }]);
    assert.equal(clock.pending()[0].dueAt, START + 1500);
    await clock.advance(500);
    assert.deepEqual(ticks.slice(-1), [{ teamId: 'team-c', exists: false }]);
    assert.equal(clock.pending()[0].dueAt, START + 2000);
    await clock.advance(500);
    assert.deepEqual(ticks.slice(-1), [{ teamId: 'team-a', exists: true }]);
    assert.equal(clock.pending()[0].dueAt, START + 2500);
    await clock.advance(500);
    assert.deepEqual(ticks.slice(-2), [{ teamId: 'team-c', exists: false }, { teamId: 'team-d', exists: false }]);
    assert.equal(clock.pending()[0].dueAt, START + 3000);
    await clock.advance(500);
    assert.deepEqual(ticks.slice(-2), [{ teamId: 'team-a', exists: true }, { teamId: 'team-b', exists: true }]);
    assert.deepEqual(reminders.map((row) => row.teamId), ['team-a', 'team-a', 'team-a', 'team-b']);
    assert.equal(clock.pending().length, 1);
    assert.equal(clock.pending()[0].dueAt, START + 3500);
    assert.equal(clock.timers.size, 1, 'no orphan timers remain; one aligned timer at a time');
  } finally {
    service.dispose();
    state.cleanup();
  }
});

test('m354 dispose clears the aligned timer; sync stop/start reschedules immediately without waiting for the old phase', async () => {
  const state = tempState({ 'team-a': { active: true, desired: 'active', generation: 1, revision: 1, nextDueAtMs: START } });
  const clock = makeClock(START);
  const ticks = [];
  const reminders = [];
  const disposed = createTeamTimerService(serviceOptions(clock, state.stateFile, {
    onTick: async (teamId, payload) => { ticks.push({ teamId, exists: payload.timer.exists }); },
    onReminder: async (teamId, info) => { reminders.push({ teamId, ...info }); return true; },
  }));
  try {
    assert.equal(clock.pending().length, 1);
    disposed.dispose();
    assert.equal(clock.pending().length, 0);
    assert.equal(disposed.diagnostics().driverActive, false);
    await clock.advance(5000);
    assert.equal(ticks.length, 0);
    assert.equal(reminders.length, 0);
  } finally {
    disposed.dispose();
    state.cleanup();
  }

  const syncClock = makeClock(START);
  const syncTicks = [];
  const syncReminders = [];
  const service = createTeamTimerService(serviceOptions(syncClock, null, {
    supervisionIntervalMs: 400,
    onTick: async (teamId, payload) => { syncTicks.push({ teamId, exists: payload.timer.exists }); },
    onReminder: async (teamId, info) => { syncReminders.push({ teamId, ...info }); return true; },
  }));
  try {
    assert.equal(syncClock.pending().length, 0);
    assert.equal(service.diagnostics().driverActive, false);
    await service.sync({ teamId: 'team-a', desired: 'active', reasonCode: 'TEST_START' });
    assert.equal(syncClock.pending().length, 1);
    const firstTimer = syncClock.pending()[0];
    assert.equal(firstTimer.dueAt, START + 1000);
    assert.equal(service.diagnostics().driverActive, true);
    await syncClock.advance(400);
    assert.equal(syncTicks.length, 0);
    await service.sync({ teamId: 'team-a', desired: 'none', reasonCode: 'TEST_STOP' });
    assert.equal(firstTimer.cleared, true, 'sync stop clears the old active timer');
    assert.equal(syncClock.pending().length, 1);
    assert.equal(syncClock.pending()[0].dueAt, START + 800);
    await syncClock.advance(400);
    assert.deepEqual(syncTicks, [{ teamId: 'team-a', exists: false }]);
    assert.equal(syncReminders.length, 0);
    assert.equal(syncClock.pending()[0].dueAt, START + 1200);
    await service.sync({ teamId: 'team-a', desired: 'active', reasonCode: 'TEST_RESTART' });
    const restartedTimer = syncClock.pending()[0];
    assert.equal(restartedTimer.dueAt, START + 1800);
    await syncClock.advance(999);
    assert.equal(syncReminders.length, 0);
    await syncClock.advance(1);
    assert.deepEqual(syncTicks.slice(-1), [{ teamId: 'team-a', exists: true }]);
    assert.equal(syncReminders.length, 1);
    assert.equal(syncReminders[0].teamId, 'team-a');
    assert.equal(service.snapshot('team-a').nextDueAtMs, START + 2800);
    assert.equal(syncClock.pending()[0].dueAt, START + 2800);
  } finally {
    service.dispose();
    assert.equal(syncClock.pending().length, 0);
  }
});

test('m354 supervision restores by nextSupervisionAtMs and overdue supervision catches up once; tick exceptions keep the next schedule armed', async () => {
  const state = tempState({ 'team-x': { active: false, desired: 'none', generation: 0, revision: 0, nextSupervisionAtMs: START - 2500 } });
  const clock = makeClock(START);
  const ticks = [];
  const reminders = [];
  const service = createTeamTimerService(serviceOptions(clock, state.stateFile, {
    onTick: async (teamId, payload) => { ticks.push({ teamId, exists: payload.timer.exists }); },
    onReminder: async (teamId, info) => { reminders.push({ teamId, ...info }); return true; },
  }));
  try {
    assert.equal(clock.pending()[0].delay, 0);
    await clock.advance(0);
    assert.deepEqual(ticks, [{ teamId: 'team-x', exists: false }]);
    assert.equal(reminders.length, 0);
    assert.equal(service._teams.get('team-x').nextSupervisionAtMs, START + 500);
    assert.equal(clock.pending()[0].dueAt, START + 500);
    assert.equal(service.snapshot('team-x').exists, false);
  } finally {
    service.dispose();
    state.cleanup();
  }

  const failState = tempState({ 'team-y': { active: true, desired: 'active', generation: 1, revision: 1, nextDueAtMs: START } });
  const failClock = makeClock(START);
  let tickCalls = 0;
  let reminderCalls = 0;
  const warnings = [];
  const flaky = createTeamTimerService(serviceOptions(failClock, failState.stateFile, {
    onWarning: (message) => { warnings.push(message); },
    onTick: async () => { tickCalls += 1; throw new Error('tick boom'); },
    onReminder: async () => { reminderCalls += 1; throw new Error('remind boom'); },
  }));
  try {
    await failClock.advance(0);
    assert.equal(tickCalls, 1);
    assert.equal(reminderCalls, 1);
    assert.equal(flaky.diagnostics().errors, 1);
    assert.equal(flaky.diagnostics().remindersFailed, 1);
    assert.equal(flaky._teams.get('team-y').lastReminder.ok, false);
    assert.equal(flaky._teams.get('team-y').lastReminder.errorCode, 'remind boom');
    assert.equal(warnings.some((item) => item.includes('team_timer_tick_failed:tick boom')), true);
    assert.equal(failClock.pending().length, 1);
    assert.equal(failClock.pending()[0].dueAt, START + 1000);
    await failClock.advance(1000);
    assert.equal(tickCalls, 2);
    assert.equal(reminderCalls, 2);
    assert.equal(flaky.diagnostics().errors, 2);
    assert.equal(flaky.diagnostics().remindersFailed, 2);
    assert.equal(failClock.pending().length, 1);
    assert.equal(failClock.pending()[0].dueAt, START + 2000);
  } finally {
    flaky.dispose();
    failState.cleanup();
  }
});
