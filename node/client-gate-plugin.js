const DEFAULT_REASON = 'MOSS 服务不可用或未就绪，已暂停 leader 输入；正在重试…';

export function createAuthorityVerifier({ baseUrl, sessionId, token, fetchImpl = globalThis.fetch, expectedTeamId = undefined, expectedRole = 'leader', expectedLeaderSessionId = undefined, timeoutMs = 1500 } = {}) {
  return async () => {
    if (!baseUrl || !sessionId || !token) return { ok: false, code: 'authority_verifier_unconfigured' };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(1, timeoutMs));
    try {
      const response = await fetchImpl(`${String(baseUrl).replace(/\/+$/, '')}/v1/session/${encodeURIComponent(sessionId)}/authority`, {
        method: 'GET', headers: { authorization: `Bearer ${token}`, accept: 'application/json' }, signal: controller.signal,
      });
      let body = null;
      try { body = await response.json(); } catch { body = null; }
      if (response.status !== 200 || !body) return { ok: false, code: `authority_http_${response.status}` };
      if (body.authorizable !== true || body.initialized !== true) return { ok: false, code: body.code || 'authority_not_authorizable' };
      if (!Number.isInteger(body.authoritySeq) || body.authoritySeq <= 0 || !Number.isInteger(body.leaderEpoch) || body.leaderEpoch <= 0) {
        return { ok: false, code: 'authority_snapshot_incomplete' };
      }
      if (typeof body.leaderSessionId !== 'string' || !body.leaderSessionId) return { ok: false, code: 'authority_unbound' };
      if (expectedTeamId && body.teamId !== expectedTeamId) return { ok: false, code: 'binding_team_mismatch' };
      if (expectedRole && body.role !== expectedRole) return { ok: false, code: 'binding_role_mismatch' };
      if (expectedLeaderSessionId && body.leaderSessionId !== expectedLeaderSessionId) return { ok: false, code: 'leader_session_changed' };
      if (body.sessionId !== sessionId) return { ok: false, code: 'binding_session_mismatch' };
      return { ok: true, snapshot: body };
    } catch (error) {
      return { ok: false, code: error?.name === 'AbortError' ? 'authority_timeout' : 'authority_unreachable' };
    } finally { clearTimeout(timer); }
  };
}

export class LeaderHealthGate {
  constructor({
    sessionId, healthUrl, fetchImpl = globalThis.fetch, blocks, verifyAuthority,
    intervalMs = 5000, failureIntervalMs = 1000, maxBackoffMs = 30_000, fetchTimeoutMs = 1500,
    stableSuccesses = 2, now = () => Date.now(), setTimeoutImpl = setTimeout, clearTimeoutImpl = clearTimeout,
    onStateChange = undefined,
  } = {}) {
    if (!sessionId) throw new Error('sessionId required');
    if (!healthUrl) throw new Error('healthUrl required');
    if (typeof fetchImpl !== 'function') throw new Error('fetchImpl required');
    if (!blocks || typeof blocks.set !== 'function') throw new Error('conversation.blocks.set required');
    if (typeof verifyAuthority !== 'function') throw new Error('verifyAuthority required');
    this.sessionId = sessionId;
    this.healthUrl = healthUrl;
    this.fetchImpl = fetchImpl;
    this.blocks = blocks;
    this.verifyAuthority = verifyAuthority;
    this.intervalMs = Math.max(10, intervalMs);
    this.failureIntervalMs = Math.max(10, failureIntervalMs);
    this.maxBackoffMs = Math.max(this.failureIntervalMs, maxBackoffMs);
    this.fetchTimeoutMs = fetchTimeoutMs;
    this.stableSuccesses = Math.max(1, stableSuccesses);
    this.now = now;
    this.setTimeoutImpl = setTimeoutImpl;
    this.clearTimeoutImpl = clearTimeoutImpl;
    this.onStateChange = onStateChange;
    this.blocked = false;
    this.blockReason = null;
    this.consecutiveSuccesses = 0;
    this.consecutiveFailures = 0;
    this.lastCheckAtMs = null;
    this.nextCheckAtMs = null;
    this.lastCode = 'unknown';
    this._timer = null;
    this._checking = null;
    this._stopped = false;
  }

  snapshot() {
    return {
      sessionId: this.sessionId, blocked: this.blocked, blockReason: this.blockReason,
      consecutiveSuccesses: this.consecutiveSuccesses, consecutiveFailures: this.consecutiveFailures,
      lastCheckAtMs: this.lastCheckAtMs, nextCheckAtMs: this.nextCheckAtMs, lastCode: this.lastCode,
      retryable: this.blocked,
    };
  }

  _block(reason, code) {
    this.blocked = true;
    this.blockReason = reason;
    this.lastCode = code;
    this.blocks.set(this.sessionId, { reason });
    this.onStateChange?.(this.snapshot());
  }

  _unblock() {
    this.blocked = false;
    this.blockReason = null;
    this.lastCode = 'ready';
    this.blocks.set(this.sessionId, undefined);
    this.onStateChange?.(this.snapshot());
  }

  async checkNow() {
    if (this._checking) return this._checking;
    this._checking = this._check().finally(() => { this._checking = null; });
    return this._checking;
  }

  async _check() {
    const controller = new AbortController();
    const timer = this.setTimeoutImpl(() => controller.abort(), Math.max(1, this.fetchTimeoutMs));
    let ready = false;
    let code = 'health_unreachable';
    try {
      const response = await this.fetchImpl(this.healthUrl, { method: 'GET', headers: { accept: 'application/json' }, signal: controller.signal });
      let body = null;
      try { body = await response.json(); } catch { body = null; }
      ready = response.status === 200 && body?.status === 'ready';
      if (!ready) code = body?.code || `health_http_${response.status}`;
    } catch (error) {
      ready = false;
      code = error?.name === 'AbortError' ? 'health_timeout' : 'health_unreachable';
    } finally { this.clearTimeoutImpl(timer); }
    this.lastCheckAtMs = this.now();
    if (!ready) {
      this.consecutiveSuccesses = 0;
      this.consecutiveFailures += 1;
      this._block(this._reasonOf(code), code);
      this._scheduleFailure();
      return this.snapshot();
    }
    let verified = { ok: false, code: 'authority_unverified' };
    try { verified = await this.verifyAuthority(); } catch { verified = { ok: false, code: 'authority_check_failed' }; }
    if (!verified?.ok) {
      this.consecutiveSuccesses = 0;
      this.consecutiveFailures += 1;
      const c = verified?.code || 'authority_not_authorizable';
      this._block('MOSS 授权状态尚未确认，已暂停 leader 输入；正在重新校验…', c);
      this._scheduleFailure();
      return this.snapshot();
    }
    this.consecutiveFailures = 0;
    this.consecutiveSuccesses += 1;
    if (this.consecutiveSuccesses >= this.stableSuccesses) {
      if (this.blocked) this._unblock();
      else { this.lastCode = 'ready'; this.onStateChange?.(this.snapshot()); }
    } else if (!this.blocked) {
      this.lastCode = 'verifying';
      this.onStateChange?.(this.snapshot());
    }
    this._scheduleHealthy();
    return this.snapshot();
  }

  _reasonOf(code) {
    if (code === 'health_timeout') return 'MOSS 服务健康检查超时，已暂停 leader 输入；正在重试…';
    return DEFAULT_REASON;
  }

  _scheduleFailure() {
    if (this._stopped) return;
    const delay = Math.min(this.maxBackoffMs, this.failureIntervalMs * (2 ** Math.min(6, Math.max(0, this.consecutiveFailures - 1))));
    this._schedule(delay);
  }

  _scheduleHealthy() { if (!this._stopped) this._schedule(this.intervalMs); }

  _schedule(delay) {
    if (this._timer) this.clearTimeoutImpl(this._timer);
    this.nextCheckAtMs = this.now() + delay;
    this._timer = this.setTimeoutImpl(() => { this._timer = null; void this.checkNow(); }, delay);
    this._timer?.unref?.();
  }

  start({ immediate = true } = {}) {
    this._stopped = false;
    if (!this.blocked) this._block('MOSS 正在校验授权状态，已暂停 leader 输入…', 'verifying');
    if (immediate) return this.checkNow();
    this._scheduleHealthy();
    return Promise.resolve(this.snapshot());
  }

  refresh() { return this.checkNow(); }

  stop() {
    this._stopped = true;
    if (this._timer) this.clearTimeoutImpl(this._timer);
    this._timer = null;
    this.nextCheckAtMs = null;
    if (this.blocked) {
      try { this.blocks.set(this.sessionId, undefined); } catch { /* host cleanup best effort */ }
      this.blocked = false;
      this.blockReason = null;
    }
  }
}

export function createClientGatePlugin(config = {}) {
  let gate = null;
  const plugin = {
    name: 'moss-team-s1b-client-gate',
    inject: ['conversation'],
    async apply(ctx) {
      const blocks = ctx?.conversation?.blocks;
      if (!blocks || typeof blocks.set !== 'function') throw new Error('rc.4 ctx.conversation.blocks.set unavailable');
      const sessionId = typeof config.getLeaderSessionId === 'function' ? config.getLeaderSessionId(ctx) : (config.leaderSessionId ?? ctx?.leaderSessionId);
      if (!sessionId) throw new Error('leaderSessionId required for health gate');
      const baseUrl = config.baseUrl ?? 'http://127.0.0.1:39410';
      const healthUrl = config.healthUrl ?? `${String(baseUrl).replace(/\/+$/, '')}/health/ready`;
      const verifier = config.verifyAuthority ?? (() => createAuthorityVerifier({
        baseUrl, sessionId, token: config.panelToken ?? config.token, fetchImpl: config.fetchImpl,
        expectedTeamId: config.expectedTeamId, expectedRole: config.expectedRole ?? 'leader', expectedLeaderSessionId: config.expectedLeaderSessionId ?? sessionId,
      })());
      gate = new LeaderHealthGate({
        sessionId, healthUrl, fetchImpl: config.fetchImpl, blocks, verifyAuthority: verifier,
        intervalMs: config.intervalMs, failureIntervalMs: config.failureIntervalMs, maxBackoffMs: config.maxBackoffMs,
        fetchTimeoutMs: config.fetchTimeoutMs, stableSuccesses: config.stableSuccesses, onStateChange: config.onStateChange,
      });
      const dispose = () => { gate?.stop(); };
      try { ctx.on?.('dispose', dispose); } catch { /* optional */ }
      try { ctx.on?.('visibilitychange', () => { void gate.refresh(); }); } catch { /* optional browser hook */ }
      await gate.start({ immediate: config.immediate !== false });
      return gate;
    },
    get gate() { return gate; },
  };
  return plugin;
}

let defaultGate = null;
export const name = 'moss-team-s1b-client-gate';
export const inject = ['conversation'];
export async function apply(ctx, config = {}) {
  const plugin = createClientGatePlugin(config);
  defaultGate = await plugin.apply(ctx);
  return defaultGate;
}
