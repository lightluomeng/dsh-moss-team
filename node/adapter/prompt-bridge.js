import { MIGRATION_PROMPT_PREFIX, PENDING_PROMPT_PREFIX } from './constants.js';

const PENDING_TEXT = Object.freeze({
  'prepare-discussion': '讨论板有新的待处理请求，请检查并准备讨论内容。',
  'prepare-review': '讨论板有新的待处理请求，请检查并准备复核内容。',
  'expired-reorganize': '讨论板有逾期项需要重新整理，请检查并处理。',
});

function timeoutSignal(ms) {
  if (typeof AbortSignal?.timeout === 'function') return AbortSignal.timeout(ms);
  const controller = new AbortController();
  setTimeout(() => controller.abort(new Error('timeout')), ms).unref?.();
  return controller.signal;
}

export function createPromptBridge(ctx, { prefix = MIGRATION_PROMPT_PREFIX, defaultTimeoutMs = 5000 } = {}) {
  const send = async ({ leaderSessionId, deliveryId, contentText, mode = 'queue', clientTimeZone = undefined, signal = undefined, timeoutMs = defaultTimeoutMs, sourceKind = 'moss-prompt' }) => {
    if (typeof leaderSessionId !== 'string' || !leaderSessionId) throw new Error('leaderSessionId required');
    if (typeof deliveryId !== 'string' || !/^[A-Za-z0-9_.:-]{1,160}$/.test(deliveryId)) throw new Error('deliveryId must be stable and opaque');
    if (mode !== 'queue') throw new Error('trusted prompts only support queue mode');
    const requestId = `moss-prompt:${deliveryId}`;
    let controller;
    try {
      if (typeof ctx?.get === 'function') controller = ctx.get('sessionController');
      if (!controller) controller = ctx?.sessionController;
    } catch { controller = undefined; }
    let agent = null;
    if (typeof controller?.resolveAgent === 'function') {
      try {
        const resolved = await controller.resolveAgent(leaderSessionId);
        const candidate = resolved && typeof resolved === 'object' && 'agent' in resolved ? resolved.agent : resolved;
        if (candidate && typeof candidate.followup === 'function') agent = candidate;
      } catch { /* keep the prompt fallback when the session cannot be activated */ }
    }
    if (agent) {
      const message = { id: requestId, role: 'user', content: [{ type: 'text', text: contentText }], source: { kind: sourceKind } };
      agent.followup(message);
      try {
        const sessions = typeof ctx?.get === 'function' ? ctx.get('sessions') : undefined;
        if (typeof sessions?.flush === 'function' && agent.session) await sessions.flush(agent.session);
      } catch { /* persistence flush is best effort */ }
      return { accepted: true, requestId, sessionId: leaderSessionId, mode, sourceKind, channel: 'agent-followup' };
    }
    if (!controller || typeof controller.prompt !== 'function') throw new Error('host sessionController.prompt unavailable');
    const request = { requestId, sessionId: leaderSessionId, mode, content: [{ type: 'text', text: contentText }] };
    if (typeof clientTimeZone === 'string' && clientTimeZone) request.clientTimeZone = clientTimeZone;
    const timeout = timeoutSignal(Math.max(1, timeoutMs));
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const result = await controller.prompt(request, combined);
    if (!result || result.accepted !== true) throw new Error('host did not accept trusted prompt');
    return { accepted: true, requestId, sessionId: leaderSessionId, mode, sourceKind: 'user' };
  };
  return {
    async sendConfirmedMigrationPrompt({ confirmed = false, leaderSessionId, deliveryId, text, mode = 'queue', clientTimeZone = undefined, signal = undefined, timeoutMs = defaultTimeoutMs } = {}) {
      if (confirmed !== true) throw new Error('MOSS prompt requires explicit user confirmation');
      if (typeof text !== 'string' || text.trim().length === 0) throw new Error('prompt text required');
      const contentText = text.startsWith(prefix) ? text : `${prefix}${text}`;
      return send({ leaderSessionId, deliveryId, contentText, mode, clientTimeZone, signal, timeoutMs });
    },
    async sendPendingDiscussionNotification({ leaderSessionId, deliveryId, action = '', kind = '', clientTimeZone = undefined, signal = undefined, timeoutMs = defaultTimeoutMs } = {}) {
      const key = typeof action === 'string' && Object.prototype.hasOwnProperty.call(PENDING_TEXT, action)
        ? action
        : typeof kind === 'string' && Object.prototype.hasOwnProperty.call(PENDING_TEXT, kind) ? kind : '';
      const text = key ? PENDING_TEXT[key] : '讨论板有新的待处理请求，请检查。';
      return send({ leaderSessionId, deliveryId, contentText: `${PENDING_PROMPT_PREFIX}${text}`, mode: 'queue', clientTimeZone, signal, timeoutMs });
    },
  };
}
