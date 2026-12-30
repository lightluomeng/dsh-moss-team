export const SYNC_TEAM_TIMER_TOOL_NAME = 'dmt_sync_team_timer';
export const SYNC_TEAM_TIMER_TOOL_DESCRIPTION = '显式查询/启动/停止当前团队的定时巡检 timer，并同步创建/移除对应的 DSH 自动化定时任务（status/start/stop；仅 leader 可调用）';

export const SYNC_TEAM_TIMER_HINTS = Object.freeze({
  status: 'status 只读；start/stop 为幂等操作（已处于目标状态时返回 noop）。',
  start: '已显式启动团队定时器并确保对应的 DSH 自动化任务已创建；需要停止请调用 stop。',
  stop: '已显式停止团队定时器并移除对应的 DSH 自动化任务；需要时再调用 start 重建。',
});

const SCHEDULE_TITLE_PREFIX = 'MOSS 团队定时巡检（';
const SCHEDULE_PROMPT = '执行 dsh-moss-team 团队巡检：调用 dmt_summary 查看任务板待办、进行中任务与成员状态，有可推进事项就安排处理（分派/评论/置挡/回复），无变化可直接结束本轮。';

export function teamTimerScheduleTitleOf(teamId) {
  return SCHEDULE_TITLE_PREFIX + String(teamId) + '）';
}

function entrySessionIdOf(entry) {
  const target = entry?.target;
  if (target !== null && typeof target === 'object') return target.sessionId ?? null;
  return entry?.sessionId ?? null;
}

async function listScheduleEntries(schedule) {
  if (typeof schedule?.catalog === 'function') {
    const result = await schedule.catalog();
    if (Array.isArray(result)) return result;
    if (Array.isArray(result?.items)) return result.items;
  }
  if (typeof schedule?.list === 'function') {
    const result = await schedule.list({ limit: 500 });
    if (Array.isArray(result)) return result;
    if (Array.isArray(result?.items)) return result.items;
    if (Array.isArray(result?.entries)) return result.entries;
  }
  throw Object.assign(new Error('schedule api unavailable'), { code: 'schedule_unavailable' });
}

async function createScheduleEntry(schedule, { title, prompt, intervalSeconds, sessionId }) {
  if (typeof schedule?.create !== 'function') throw Object.assign(new Error('schedule create unavailable'), { code: 'schedule_unavailable' });
  if (typeof schedule.edit === 'function') {
    return schedule.create({ title, prompt, timing: { kind: 'every', every_seconds: intervalSeconds }, target: { kind: 'session', sessionId } }, sessionId);
  }
  return schedule.create(sessionId, { title, prompt, every_seconds: intervalSeconds });
}

async function deleteScheduleEntry(schedule, { id, sessionId }) {
  if (typeof schedule?.edit === 'function') return schedule.edit({ id, action: 'delete' }, sessionId);
  if (typeof schedule?.delete === 'function') return schedule.delete({ sessionId, id });
  throw Object.assign(new Error('schedule delete unavailable'), { code: 'schedule_unavailable' });
}

function scheduleEntryView(entry) {
  return {
    id: entry?.id ?? null,
    title: entry?.title ?? null,
    status: entry?.status ?? null,
    sessionId: entrySessionIdOf(entry),
    intervalSeconds: entry?.timing?.every_seconds ?? entry?.every_seconds ?? entry?.intervalSeconds ?? null,
  };
}

async function syncScheduleForTimer({ scheduleService, teamId, sessionId, desired, intervalSeconds }) {
  const title = teamTimerScheduleTitleOf(teamId);
  if (!scheduleService) return { available: false, status: 'unavailable' };
  try {
    const entries = await listScheduleEntries(scheduleService);
    const managed = entries.filter((entry) => entry?.title === title);
    if (desired === 'none') {
      const deletedIds = [];
      for (const entry of managed) {
        if (!entry?.id) continue;
        await deleteScheduleEntry(scheduleService, { id: entry.id, sessionId });
        deletedIds.push(entry.id);
      }
      return { available: true, status: deletedIds.length ? 'deleted' : 'none', deletedIds, entries: managed.map(scheduleEntryView) };
    }
    const kept = managed.find((entry) => entrySessionIdOf(entry) === sessionId);
    const extras = managed.filter((entry) => entry !== kept);
    const deletedIds = [];
    for (const entry of extras) {
      if (!entry?.id) continue;
      await deleteScheduleEntry(scheduleService, { id: entry.id, sessionId });
      deletedIds.push(entry.id);
    }
    if (kept) return { available: true, status: 'exists', entryId: kept.id ?? null, entries: [scheduleEntryView(kept)] };
    const created = await createScheduleEntry(scheduleService, { title, prompt: SCHEDULE_PROMPT, intervalSeconds, sessionId });
    const entry = created && typeof created === 'object' ? (created.entry ?? created.record ?? created) : null;
    return { available: true, status: 'created', entryId: entry?.id ?? null, deletedIds, entries: entry ? [scheduleEntryView(entry)] : [] };
  } catch (error) {
    return { available: true, status: 'failed', error: String(error?.code ?? error?.message ?? error).slice(0, 160) };
  }
}

export function syncTeamTimerParamsSchema() {
  return {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['status', 'start', 'stop'], description: 'status=查询状态；start=显式初始化/启动团队定时器；stop=显式停止团队定时器' },
      commandId: { type: 'string', description: '幂等命令 id（可选，由运行时补齐）' },
    },
    required: ['action'],
    additionalProperties: false,
  };
}

export function createSyncTeamTimerToolDefinition({ execute, register = undefined } = {}) {
  const definition = {
    name: SYNC_TEAM_TIMER_TOOL_NAME,
    description: SYNC_TEAM_TIMER_TOOL_DESCRIPTION,
    parameters: syncTeamTimerParamsSchema(),
    output: {
      schema: { type: 'object' },
      render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
    },
    async execute(args, exec) {
      return execute(args ?? {}, exec);
    },
  };
  if (typeof register === 'function') register(definition);
  return definition;
}

export function readSyncTeamTimerState(timerService, teamId) {
  let snap = null;
  try { snap = timerService?.snapshot?.(teamId) ?? null; } catch { snap = null; }
  let raw = null;
  try { raw = timerService?._teams?.get?.(teamId) ?? null; } catch { raw = null; }
  const nextDueAtMs = raw?.nextDueAtMs ?? snap?.nextDueAtMs ?? null;
  const active = snap?.active === true || raw?.active === true;
  return {
    exists: Boolean(raw) || snap?.exists === true || active,
    active,
    desired: snap?.desired ?? raw?.desired ?? 'none',
    generation: snap?.generation ?? raw?.generation ?? 0,
    revision: snap?.revision ?? raw?.revision ?? 0,
    nextDueAtMs,
    nextDueAt: nextDueAtMs ? new Date(nextDueAtMs).toISOString() : null,
    lastTickAtMs: raw?.lastTickAtMs ?? null,
    lastReminder: raw?.lastReminder ?? null,
  };
}

export async function executeSyncTeamTimer({ args, sessionId, binding, timerService, scheduleService = null, intervalSeconds = 3600, now = Date.now } = {}) {
  const action = typeof args?.action === 'string' ? args.action.trim() : '';
  if (!['status', 'start', 'stop'].includes(action)) {
    return { ok: false, error: { code: 'invalid_action', message: 'action 必须是 status、start 或 stop' } };
  }
  if (typeof sessionId !== 'string' || !sessionId) {
    return { ok: false, error: { code: 'authority_unknown', message: '工具调用缺少可信会话身份' } };
  }
  if (!binding || binding.managed !== true) {
    return { ok: false, error: { code: 'authority_unknown', message: '工具调用缺少受管团队绑定' } };
  }
  if (binding.role !== 'leader') {
    return { ok: false, error: { code: 'leader_required', message: 'dmt_sync_team_timer 仅 leader 可调用' } };
  }
  const teamId = typeof binding.teamId === 'string' ? binding.teamId.trim() : '';
  if (!teamId) {
    return { ok: false, error: { code: 'authority_unknown', message: '无法确定团队' } };
  }
  if (!timerService || typeof timerService.sync !== 'function' || typeof timerService.snapshot !== 'function') {
    return { ok: false, error: { code: 'team_timer_unavailable', message: '团队定时器服务在当前宿主未启用（约束宿主未装配）' } };
  }
  try {
    const normalizedInterval = Number.isInteger(intervalSeconds) && intervalSeconds >= 60 ? intervalSeconds : 3600;
    if (action === 'status') {
      let schedule = { available: Boolean(scheduleService), status: 'unavailable' };
      if (scheduleService) {
        try {
          const entries = (await listScheduleEntries(scheduleService)).filter((entry) => entry?.title === teamTimerScheduleTitleOf(teamId));
          schedule = { available: true, status: 'listed', entries: entries.map(scheduleEntryView) };
        } catch (error) {
          schedule = { available: true, status: 'failed', error: String(error?.code ?? error?.message ?? error).slice(0, 160) };
        }
      }
      return { ok: true, tool: SYNC_TEAM_TIMER_TOOL_NAME, action, status: 'noop', changed: false, teamId, state: readSyncTeamTimerState(timerService, teamId), schedule, hint: SYNC_TEAM_TIMER_HINTS.status };
    }
    const desired = action === 'start' ? 'active' : 'none';
    const outcome = await timerService.sync({ teamId, desired, reasonCode: action === 'start' ? 'leader:sync_team_timer_start' : 'leader:sync_team_timer_stop' });
    const status = outcome?.status === 'applied' ? 'applied' : 'noop';
    const schedule = await syncScheduleForTimer({ scheduleService, teamId, sessionId, desired, intervalSeconds: normalizedInterval });
    return {
      ok: true, tool: SYNC_TEAM_TIMER_TOOL_NAME, action, status, changed: status === 'applied', teamId,
      state: readSyncTeamTimerState(timerService, teamId), schedule, hint: SYNC_TEAM_TIMER_HINTS[action], atMs: now(),
    };
  } catch (error) {
    return { ok: false, error: { code: String(error?.code ?? 'team_timer_failed').slice(0, 64), message: String(error?.message ?? error).slice(0, 160) } };
  }
}
