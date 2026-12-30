import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTeamTimerService } from '../adapter/team-timer-service.js';

const nodeDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const START = 2_000_000;
const HOUR = 3_600_000;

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
  return { now: () => current, setTimeoutImpl, clearTimeoutImpl, advance, pending };
}

function makeService(teams, clock) {
  const ticks = [];
  const reminders = [];
  const service = createTeamTimerService({
    intervalMs: HOUR,
    supervisionIntervalMs: HOUR,
    now: clock.now,
    setTimeoutImpl: clock.setTimeoutImpl,
    clearTimeoutImpl: clock.clearTimeoutImpl,
    onTick: async (teamId, payload) => { ticks.push({ teamId, payload }); },
    onReminder: async (teamId, payload) => { reminders.push({ teamId, payload }); return true; },
  });
  return { service, ticks, reminders };
}

test('m360 kick pulls an active team timer forward and fires the normal tick path once, then resumes the regular cadence', async () => {
  const clock = makeClock();
  const { service, ticks, reminders } = makeService({}, clock);
  await service.sync({ teamId: 'team-a', desired: 'active' });
  const before = service.snapshot('team-a');
  assert.equal(before.nextDueAtMs, START + HOUR);
  assert.equal(before.revision, 1);

  await clock.advance(10 * 60 * 1000);
  const kicked = service.kick('team-a', { delayMs: 1500 });
  assert.equal(kicked.nextDueAtMs, START + 10 * 60 * 1000 + 1500);
  assert.equal(kicked.revision, 2);
  assert.equal(kicked.active, true);

  await clock.advance(1400);
  assert.equal(ticks.length, 0);
  assert.equal(reminders.length, 0);

  await clock.advance(200);
  assert.equal(ticks.length, 1);
  assert.equal(ticks[0].teamId, 'team-a');
  assert.equal(reminders.length, 1);
  assert.equal(reminders[0].teamId, 'team-a');
  const after = service.snapshot('team-a');
  assert.equal(after.active, true);
  assert.equal(after.nextDueAtMs, START + 10 * 60 * 1000 + 1500 + HOUR);
  assert.equal(after.generation, before.generation);
  service.dispose();
});

test('m360 kick ignores inactive, unknown, invalid and disposed services', async () => {
  const clock = makeClock();
  const { service, reminders } = makeService({}, clock);
  assert.equal(service.kick('team-missing'), null);
  assert.equal(service.kick('bad team id'), null);
  await service.sync({ teamId: 'team-a', desired: 'active' });
  await service.sync({ teamId: 'team-a', desired: 'none' });
  const inactive = service.snapshot('team-a');
  assert.equal(inactive.active, false);
  assert.equal(service.kick('team-a', { delayMs: 100 }), null);
  assert.deepEqual(service.snapshot('team-a'), inactive);
  await clock.advance(2 * HOUR);
  assert.equal(reminders.filter((item) => item.teamId === 'team-a').length, 0);
  assert.equal(service.snapshot('team-a').active, false);
  service.dispose();
  assert.equal(service.kick('team-a'), null);
});

test('m360 leader rebound re-arms the team timer only when the new leader session has no armed patrol schedule', () => {
  const host = fs.readFileSync(path.join(nodeDir, 'adapter', 'host-plugin.js'), 'utf8');
  assert.ok(host.includes('const schedule = await heartbeatScheduleEntries(toSessionId);'));
  assert.ok(host.includes('armed = schedule?.ok === true && heartbeatHasArmedSchedule(schedule.entries, toSessionId);'));
  assert.ok(host.includes('if (!armed) {'));
  assert.ok(host.includes("constraintTimerService.kick(teamId, { delayMs: 1500 });"));
  assert.ok(host.includes("warn(\"team_timer_rearmed_on_rebound\""));
  assert.ok(host.includes('if (activeTimer) {'));
  const service = fs.readFileSync(path.join(nodeDir, 'adapter', 'team-timer-service.js'), 'utf8');
  assert.ok(service.includes('function kick(teamId, { delayMs = 0 } = {}) {'));
  assert.ok(service.includes('return { sync, snapshot, tick, recordReminder, diagnostics, dispose, ensureTeam, kick, migrateTeamKey, _teams: teams };'));
});
