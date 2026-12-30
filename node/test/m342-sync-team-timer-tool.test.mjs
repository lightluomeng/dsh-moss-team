import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SYNC_TEAM_TIMER_TOOL_NAME, SYNC_TEAM_TIMER_HINTS, createSyncTeamTimerToolDefinition, executeSyncTeamTimer, readSyncTeamTimerState,
} from '../adapter/sync-team-timer-tool.js';

const nodeDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function fakeTimerService(initial = {}) {
  const teams = new Map(Object.entries(initial));
  const calls = [];
  return {
    calls,
    _teams: teams,
    snapshot(teamId) {
      const team = teams.get(teamId);
      if (!team) return null;
      return { exists: team.active === true, desired: team.active ? 'active' : 'none', revision: team.revision, generation: team.generation, nextDueAtMs: team.nextDueAtMs ?? undefined, nextDueAt: team.nextDueAtMs ? new Date(team.nextDueAtMs).toISOString() : undefined, active: team.active === true };
    },
    async sync({ teamId, desired, reasonCode }) {
      calls.push({ teamId, desired, reasonCode });
      const existing = teams.get(teamId);
      if (desired === 'keep' || (desired === 'active' && existing?.active === true) || (desired === 'none' && existing && existing.active === false && existing.desired === 'none')) {
        return { status: 'noop', result: { ...(existing ? this.snapshot(teamId) : { exists: false, desired: 'none', revision: 0, generation: 0 }), reasonCode } };
      }
      if (desired === 'active') {
        const next = { active: true, desired: 'active', generation: (existing?.generation ?? 0) + 1, revision: (existing?.revision ?? 0) + 1, nextDueAtMs: 5000, lastTickAtMs: null, lastReminder: null };
        teams.set(teamId, next);
        return { status: 'applied', result: { ...this.snapshot(teamId), reasonCode } };
      }
      const next = { active: false, desired: 'none', generation: existing?.generation ?? 0, revision: (existing?.revision ?? 0) + 1, nextDueAtMs: null, lastTickAtMs: existing?.lastTickAtMs ?? null, lastReminder: existing?.lastReminder ?? null };
      teams.set(teamId, next);
      return { status: 'applied', result: { ...this.snapshot(teamId), reasonCode } };
    },
  };
}

const leader = { managed: true, role: 'leader', teamId: 'ws-team-1' };

test('m342 status reports timer state without mutating it', async () => {
  const timer = fakeTimerService({ 'ws-team-1': { active: true, desired: 'active', generation: 2, revision: 4, nextDueAtMs: 123456, lastTickAtMs: 1000, lastReminder: { ok: true, skipped: null } } });
  const out = await executeSyncTeamTimer({ args: { action: 'status' }, sessionId: 's-leader', binding: leader, timerService: timer, now: () => 2000 });
  assert.equal(out.ok, true);
  assert.equal(out.action, 'status');
  assert.equal(out.status, 'noop');
  assert.equal(out.changed, false);
  assert.equal(out.teamId, 'ws-team-1');
  assert.equal(out.state.active, true);
  assert.equal(out.state.desired, 'active');
  assert.equal(out.state.generation, 2);
  assert.equal(out.state.revision, 4);
  assert.equal(out.state.nextDueAtMs, 123456);
  assert.equal(out.state.nextDueAt, new Date(123456).toISOString());
  assert.equal(out.state.lastTickAtMs, 1000);
  assert.deepEqual(out.state.lastReminder, { ok: true, skipped: null });
  assert.equal(out.hint, SYNC_TEAM_TIMER_HINTS.status);
  assert.equal(timer.calls.length, 0);
});

test('m342 status on an unknown team reports inactive empty state', async () => {
  const out = await executeSyncTeamTimer({ args: { action: 'status' }, sessionId: 's-leader', binding: leader, timerService: fakeTimerService(), now: () => 2000 });
  assert.equal(out.ok, true);
  assert.equal(out.state.exists, false);
  assert.equal(out.state.active, false);
  assert.equal(out.state.desired, 'none');
  assert.equal(out.state.nextDueAtMs, null);
});

test('m342 start/stop are idempotent and report applied then noop with the automatic arbitration hint', async () => {
  const timer = fakeTimerService();
  const started = await executeSyncTeamTimer({ args: { action: 'start' }, sessionId: 's-leader', binding: leader, timerService: timer, now: () => 2000 });
  assert.equal(started.ok, true);
  assert.equal(started.status, 'applied');
  assert.equal(started.changed, true);
  assert.equal(started.state.active, true);
  assert.equal(started.state.nextDueAtMs, 5000);
  assert.equal(started.hint, SYNC_TEAM_TIMER_HINTS.start);
  assert.ok(started.hint.includes('DSH 自动化任务'));
  assert.deepEqual(timer.calls.map(call => [call.desired, call.reasonCode]), [['active', 'leader:sync_team_timer_start']]);

  const again = await executeSyncTeamTimer({ args: { action: 'start' }, sessionId: 's-leader', binding: leader, timerService: timer, now: () => 3000 });
  assert.equal(again.ok, true);
  assert.equal(again.status, 'noop');
  assert.equal(again.changed, false);
  assert.equal(again.state.active, true);
  assert.equal(again.atMs, 3000);

  const stopped = await executeSyncTeamTimer({ args: { action: 'stop' }, sessionId: 's-leader', binding: leader, timerService: timer, now: () => 4000 });
  assert.equal(stopped.ok, true);
  assert.equal(stopped.status, 'applied');
  assert.equal(stopped.changed, true);
  assert.equal(stopped.state.active, false);
  assert.equal(stopped.hint, SYNC_TEAM_TIMER_HINTS.stop);
  assert.ok(stopped.hint.includes('DSH 自动化任务'));

  const stopAgain = await executeSyncTeamTimer({ args: { action: 'stop' }, sessionId: 's-leader', binding: leader, timerService: timer, now: () => 5000 });
  assert.equal(stopAgain.status, 'noop');
  assert.equal(stopAgain.changed, false);
  assert.equal(stopAgain.state.active, false);
  assert.deepEqual(timer.calls.map(call => call.reasonCode), ['leader:sync_team_timer_start', 'leader:sync_team_timer_start', 'leader:sync_team_timer_stop', 'leader:sync_team_timer_stop']);
});

test('m342 start creates and stop removes the managed DSH automation schedule entry', async () => {
  const timer = fakeTimerService();
  const entries = [];
  const scheduleService = {
    entries,
    async catalog() { return entries.map(entry => ({ ...entry })); },
    async create(request, sessionId) {
      const entry = { id: 'sched-' + (entries.length + 1), title: request.title, prompt: request.prompt, status: 'active', target: request.target, timing: request.timing, sessionId, updatedAt: 1 };
      entries.push(entry);
      return { ok: true, entry };
    },
    async edit(request, sessionId) {
      if (request.action !== 'delete') throw new Error('unexpected action');
      const index = entries.findIndex(entry => entry.id === request.id && entry.sessionId === sessionId);
      if (index < 0) return { deleted: false, code: 'schedule_not_found' };
      entries.splice(index, 1);
      return { deleted: true };
    },
  };
  const started = await executeSyncTeamTimer({ args: { action: 'start' }, sessionId: 's-leader', binding: leader, timerService: timer, scheduleService, intervalSeconds: 600, now: () => 2000 });
  assert.equal(started.ok, true);
  assert.equal(started.schedule.status, 'created');
  assert.equal(started.schedule.entryId, 'sched-1');
  assert.equal(entries.length, 1);
  assert.equal(entries[0].title, 'MOSS 团队定时巡检（ws-team-1）');
  assert.equal(entries[0].target.kind, 'session');
  assert.equal(entries[0].target.sessionId, 's-leader');
  assert.equal(entries[0].timing.kind, 'every');
  assert.equal(entries[0].timing.every_seconds, 600);
  assert.match(entries[0].prompt, /dmt_summary/);

  const status = await executeSyncTeamTimer({ args: { action: 'status' }, sessionId: 's-leader', binding: leader, timerService: timer, scheduleService, now: () => 2500 });
  assert.equal(status.schedule.status, 'listed');
  assert.equal(status.schedule.entries.length, 1);
  assert.equal(status.schedule.entries[0].intervalSeconds, 600);

  const again = await executeSyncTeamTimer({ args: { action: 'start' }, sessionId: 's-leader', binding: leader, timerService: timer, scheduleService, intervalSeconds: 600, now: () => 3000 });
  assert.equal(again.schedule.status, 'exists');
  assert.equal(entries.length, 1);

  const stopped = await executeSyncTeamTimer({ args: { action: 'stop' }, sessionId: 's-leader', binding: leader, timerService: timer, scheduleService, now: () => 4000 });
  assert.equal(stopped.schedule.status, 'deleted');
  assert.deepEqual(stopped.schedule.deletedIds, ['sched-1']);
  assert.equal(entries.length, 0);
  const stopAgain = await executeSyncTeamTimer({ args: { action: 'stop' }, sessionId: 's-leader', binding: leader, timerService: timer, scheduleService, now: () => 5000 });
  assert.equal(stopAgain.schedule.status, 'none');
});

test('m342 non-leader, unbound, invalid action and missing timer service are rejected without side effects', async () => {
  const memberTimer = fakeTimerService();
  const member = await executeSyncTeamTimer({ args: { action: 'start' }, sessionId: 's-member', binding: { managed: true, role: 'member', teamId: 'ws-team-1' }, timerService: memberTimer, now: () => 1 });
  assert.equal(member.ok, false);
  assert.equal(member.error.code, 'leader_required');
  assert.equal(memberTimer.calls.length, 0);

  const unbound = await executeSyncTeamTimer({ args: { action: 'status' }, sessionId: 's-x', binding: null, timerService: memberTimer });
  assert.equal(unbound.ok, false);
  assert.equal(unbound.error.code, 'authority_unknown');

  const noSession = await executeSyncTeamTimer({ args: { action: 'status' }, sessionId: '', binding: leader, timerService: memberTimer });
  assert.equal(noSession.ok, false);
  assert.equal(noSession.error.code, 'authority_unknown');

  const badAction = await executeSyncTeamTimer({ args: { action: 'restart' }, sessionId: 's-leader', binding: leader, timerService: memberTimer });
  assert.equal(badAction.ok, false);
  assert.equal(badAction.error.code, 'invalid_action');
  assert.equal(memberTimer.calls.length, 0);

  const unavailable = await executeSyncTeamTimer({ args: { action: 'status' }, sessionId: 's-leader', binding: leader, timerService: null });
  assert.equal(unavailable.ok, false);
  assert.equal(unavailable.error.code, 'team_timer_unavailable');

  const broken = { snapshot: () => null, async sync() { throw Object.assign(new Error('team timer service disposed'), { code: 'TEAM_TIMER_DISPOSED' }); } };
  const thrown = await executeSyncTeamTimer({ args: { action: 'start' }, sessionId: 's-leader', binding: leader, timerService: broken });
  assert.equal(thrown.ok, false);
  assert.equal(thrown.error.code, 'TEAM_TIMER_DISPOSED');
});

test('m342 timer state reader tolerates partial services', () => {
  assert.deepEqual(readSyncTeamTimerState(null, 't'), { exists: false, active: false, desired: 'none', generation: 0, revision: 0, nextDueAtMs: null, nextDueAt: null, lastTickAtMs: null, lastReminder: null });
  const snapOnly = { snapshot: () => ({ exists: true, active: true, desired: 'active', generation: 1, revision: 2, nextDueAtMs: 999 }) };
  const state = readSyncTeamTimerState(snapOnly, 't');
  assert.equal(state.active, true);
  assert.equal(state.generation, 1);
  assert.equal(state.nextDueAt, new Date(999).toISOString());
});

test('m342 tool definition exposes action enum and registers through execute', async () => {
  const calls = [];
  const definition = createSyncTeamTimerToolDefinition({ execute: async (args, exec) => { calls.push({ args, exec }); return { ok: true, action: args.action }; } });
  assert.equal(definition.name, SYNC_TEAM_TIMER_TOOL_NAME);
  assert.equal(definition.name, 'dmt_sync_team_timer');
  assert.deepEqual(definition.parameters.properties.action.enum, ['status', 'start', 'stop']);
  assert.deepEqual(definition.parameters.required, ['action']);
  assert.equal(definition.parameters.additionalProperties, false);
  const result = await definition.execute({ action: 'status' }, { agent: { id: 's' } });
  assert.equal(result.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].args.action, 'status');
  const rendered = definition.output.render({ action: 'status' }, { ok: true });
  assert.equal(rendered[0].type, 'text');
  assert.ok(rendered[0].text.includes('"ok":true'));
  const registered = [];
  const def2 = createSyncTeamTimerToolDefinition({ execute: async () => ({}), register: def => registered.push(def) });
  assert.equal(registered.length, 1);
  assert.equal(registered[0], def2);
});

test('m342 host plugin registers the local leader tool and intercepts it before Host dispatch', () => {
  const host = fs.readFileSync(path.join(nodeDir, 'adapter', 'host-plugin.js'), 'utf8');
  assert.ok(host.includes("import { createSyncTeamTimerToolDefinition, executeSyncTeamTimer, SYNC_TEAM_TIMER_TOOL_NAME } from './sync-team-timer-tool.js';"));
  assert.ok(host.includes('if (toolName === SYNC_TEAM_TIMER_TOOL_NAME) {'));
  assert.ok(host.includes('timerService: constraintTimerService'));
  assert.ok(host.includes('createSyncTeamTimerToolDefinition({ execute: (args, exec) => executeTool(SYNC_TEAM_TIMER_TOOL_NAME, args ?? {}, exec), register: (def) => ctx.tools.register(def) })'));
});
