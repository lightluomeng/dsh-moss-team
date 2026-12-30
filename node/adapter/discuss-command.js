import crypto from 'node:crypto';

export const DISCUSS_COMMAND_NAME = 'discuss';
export const DISCUSS_COMMAND_DESCRIPTION = '请 leader 整理当前对话中要讨论的项目并发布讨论板';
export const DISCUSS_COOLDOWN_MS = 15000;
export const DISCUSS_MESSAGE_SOURCE_KIND = 'moss-discuss';

export function buildDiscussPrompt(note) {
  const base = '【/discuss】请整理当前对话中需要用户讨论或拍板的事项，并用 dmt_discussion_write（action: "publish"）发布讨论板：title、intro（说明背景）与 items（每项一个待决问题；options 给出可选答案，可用 other；需要多选时用 multi）。不要替用户作答；若当前对话没有需要讨论的事项，请直接回复用户说明。整理完成后无需等待用户再发消息。';
  const extra = typeof note === 'string' ? note.trim() : '';
  return extra ? `${base}\n用户补充说明：${extra}` : base;
}

export function createDiscussRuntime({ resolveBinding, now = Date.now, warn = () => {}, cooldownMs = DISCUSS_COOLDOWN_MS } = {}) {
  const openSignals = new Map();
  const lastRequestedAt = new Map();
  const openSignalOf = (sessionId) => {
    const value = openSignals.get(sessionId);
    return value ? { seq: value.seq, atMs: value.atMs } : null;
  };
  const handle = async (invocation) => {
    try {
      const agent = invocation?.agent ?? null;
      const sessionId = String(agent?.id ?? agent?.session?.id ?? agent?.sessionId ?? '').trim();
      if (!sessionId) return { kind: 'error', text: '/discuss 无法确定当前会话' };
      let binding = null;
      try { binding = typeof resolveBinding === 'function' ? await resolveBinding(sessionId) : null; } catch { binding = null; }
      if (!binding || binding.managed !== true || binding.role !== 'leader' || typeof binding.teamId !== 'string' || !binding.teamId) {
        return { kind: 'error', text: '/discuss 仅可在绑定团队的 leader 会话使用' };
      }
      const at = now();
      const last = lastRequestedAt.get(sessionId) ?? 0;
      if (last > 0 && at - last < cooldownMs) {
        return { kind: 'success', text: 'leader 正在整理要讨论的项目，请稍候（讨论板即将打开）' };
      }
      if (typeof agent.followup !== 'function') return { kind: 'error', text: '/discuss 投递失败：当前会话不支持直接消息投递' };
      const note = typeof invocation?.rawInput === 'string' ? invocation.rawInput : '';
      const message = { id: crypto.randomUUID(), role: 'user', content: [{ type: 'text', text: buildDiscussPrompt(note) }], source: { kind: DISCUSS_MESSAGE_SOURCE_KIND } };
      await agent.followup(message);
      lastRequestedAt.set(sessionId, at);
      const previous = openSignals.get(sessionId);
      openSignals.set(sessionId, { seq: (previous?.seq ?? 0) + 1, atMs: at });
      return { kind: 'success', text: '已请 leader 整理当前对话中要讨论的项目，讨论板即将打开。' };
    } catch (error) {
      warn('discuss_command_failed', String(error?.message ?? error).slice(0, 160));
      return { kind: 'error', text: '/discuss 执行失败，请稍后重试' };
    }
  };
  const registerWith = (commands) => {
    if (!commands || typeof commands.register !== 'function') return null;
    try {
      return commands.register({
        name: DISCUSS_COMMAND_NAME,
        description: DISCUSS_COMMAND_DESCRIPTION,
        input: { hint: '补充说明（可选）' },
        handler: handle,
      });
    } catch (error) {
      warn('discuss_command_register_failed', String(error?.message ?? error).slice(0, 160));
      return null;
    }
  };
  return { handle, openSignalOf, registerWith, openSignals, lastRequestedAt };
}
