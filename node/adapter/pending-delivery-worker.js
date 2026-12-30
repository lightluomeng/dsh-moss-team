import crypto from 'node:crypto';

const TERMINAL = new Set(['delivered', 'cancelled', 'superseded']);

function deliveryIdFor(requestId, attempt) {
  const candidate = `${requestId}:${attempt}`;
  if (/^[A-Za-z0-9_.:-]{1,160}$/.test(candidate)) return candidate;
  const digest = crypto.createHash('sha256').update(requestId).digest('hex').slice(0, 40);
  return `dlv-${digest}-${attempt}`;
}
function errorCodeOf(error, fallback = 'prompt_delivery_failed') {
  const text = String(error?.message || '');
  if (error?.code === 'MOSS_AUTHORITY_TIMEOUT' || /timeout/i.test(text)) return 'prompt_timeout';
  if (/unavailable/i.test(text)) return 'prompt_unavailable';
  if (/accept/i.test(text)) return 'prompt_rejected';
  return fallback;
}

export function createPendingDeliveryWorker({
  client, promptBridge, resolveLeaderSessionId,
  now = () => Date.now(), maxAttempts = 3, retryBaseMs = 1000, retryMaxMs = 30000,
  limit = 20, timeoutMs = 5000, onTransportLog = undefined, maxTransportLog = 200,
} = {}) {
  const inFlight = new Set();
  const retries = new Map();
  const transportLog = [];
  let timer = null;

  function record(entry) {
    const item = { atMs: now(), ...entry };
    transportLog.push(item);
    while (transportLog.length > maxTransportLog) transportLog.shift();
    try { onTransportLog?.(item); } catch { /* diagnostics only */ }
  }
  function backoff(attempt) {
    return Math.min(retryMaxMs, Math.max(1, retryBaseMs) * (2 ** Math.max(0, attempt - 1)));
  }
  async function targetLeader(teamId) {
    if (typeof resolveLeaderSessionId !== 'function') return null;
    const resolved = await resolveLeaderSessionId(teamId);
    if (typeof resolved === 'string' && resolved) return resolved;
    if (Array.isArray(resolved) && resolved.length === 1 && typeof resolved[0] === 'string' && resolved[0]) return resolved[0];
    return null;
  }

  async function attemptDelivery(teamId, leaderSessionId, request, attempt) {
    const requestId = request.requestId;
    if (!requestId || inFlight.has(`${teamId}|${requestId}`)) return { outcome: 'busy' };
    inFlight.add(`${teamId}|${requestId}`);
    retries.delete(`${teamId}|${requestId}`);
    const deliveryId = deliveryIdFor(requestId, attempt);
    try {
      const claim = await client.claimPendingDelivery({ teamId, requestId, deliveryId, attempt, timeoutMs });
      if (!claim) { record({ teamId, requestId, deliveryId, attempt, outcome: 'ignored', errorCode: 'request_not_found' }); return { outcome: 'ignored' }; }
      if (claim.ignored === true || claim.status !== 'pending') {
        record({ teamId, requestId, deliveryId, attempt, outcome: 'ignored', errorCode: claim.status || 'claim_ignored' });
        return { outcome: 'ignored', status: claim.status };
      }
      const fresh = await client.getPendingRequest({ teamId, requestId, timeoutMs });
      if (!fresh || fresh.status !== 'pending') {
        record({ teamId, requestId, deliveryId, attempt, outcome: 'skipped', errorCode: fresh?.status || 'request_unavailable' });
        return { outcome: 'skipped', status: fresh?.status };
      }
      if (fresh.deliveryId && fresh.deliveryId !== deliveryId) {
        record({ teamId, requestId, deliveryId, attempt, outcome: 'ignored', errorCode: 'delivery_superseded' });
        return { outcome: 'ignored' };
      }
      record({ teamId, requestId, deliveryId, attempt, outcome: 'claimed' });
      try {
        const sent = await promptBridge.sendPendingDiscussionNotification({
          leaderSessionId, deliveryId, action: fresh.action || request.action || '', kind: fresh.kind || request.kind || '', timeoutMs,
        });
        const outcome = await client.recordDeliveryOutcome({
          teamId, requestId, deliveryId, attempt, status: 'delivered', providerMessageId: sent?.requestId, timeoutMs,
        });
        if (outcome?.ignored === true) record({ teamId, requestId, deliveryId, attempt, outcome: 'ignored', errorCode: outcome.status || 'late_outcome' });
        else record({ teamId, requestId, deliveryId, attempt, outcome: 'delivered' });
        return { outcome: outcome?.ignored === true ? 'ignored' : 'delivered', status: outcome?.status };
      } catch (error) {
        const errorCode = errorCodeOf(error);
        record({ teamId, requestId, deliveryId, attempt, outcome: 'failed', errorCode });
        try {
          const outcome = await client.recordDeliveryOutcome({ teamId, requestId, deliveryId, attempt, status: 'failed', errorCode, timeoutMs });
          if (outcome?.ignored === true) {
            record({ teamId, requestId, deliveryId, attempt, outcome: 'ignored', errorCode: outcome.status || 'late_failure' });
            return { outcome: 'ignored', errorCode };
          }
        } catch (recordError) {
          record({ teamId, requestId, deliveryId, attempt, outcome: 'record_failed', errorCode: errorCodeOf(recordError, 'outcome_write_failed') });
        }
        const retryable = error?.retryable !== false;
        if (retryable && attempt < maxAttempts) {
          retries.set(`${teamId}|${requestId}`, { teamId, requestId, attempt, nextAttemptAtMs: now() + backoff(attempt) });
          record({ teamId, requestId, deliveryId, attempt, outcome: 'retry_scheduled', errorCode });
        } else {
          record({ teamId, requestId, deliveryId, attempt, outcome: 'exhausted', errorCode });
        }
        return { outcome: 'failed', errorCode };
      }
    } catch (error) {
      const errorCode = errorCodeOf(error, 'delivery_claim_failed');
      record({ teamId, requestId, deliveryId, attempt, outcome: 'failed', errorCode });
      if (error?.retryable !== false && attempt < maxAttempts) {
        retries.set(`${teamId}|${requestId}`, { teamId, requestId, attempt, nextAttemptAtMs: now() + backoff(attempt) });
        record({ teamId, requestId, deliveryId, attempt, outcome: 'retry_scheduled', errorCode });
      }
      return { outcome: 'failed', errorCode };
    } finally {
      inFlight.delete(`${teamId}|${requestId}`);
    }
  }

  async function retryDue(teamId, leaderSessionId, results) {
    for (const [key, state] of [...retries.entries()]) {
      if (state.teamId !== teamId) continue;
      if (state.nextAttemptAtMs > now()) continue;
      let request;
      try { request = await client.getPendingRequest({ teamId, requestId: state.requestId, timeoutMs }); }
      catch { continue; }
      if (!request) { retries.delete(key); record({ teamId, requestId: state.requestId, outcome: 'skipped', errorCode: 'request_not_found' }); continue; }
      if (TERMINAL.has(request.status)) { retries.delete(key); record({ teamId, requestId: state.requestId, outcome: 'skipped', errorCode: request.status }); continue; }
      if (request.status !== 'failed' && request.status !== 'pending') { retries.delete(key); record({ teamId, requestId: state.requestId, outcome: 'skipped', errorCode: request.status || 'unexpected_status' }); continue; }
      const attempt = Math.max(state.attempt + 1, (request.attempts ?? 0) + 1);
      if (attempt > maxAttempts) { retries.delete(key); record({ teamId, requestId: request.requestId, attempt, outcome: 'exhausted', errorCode: 'max_attempts' }); continue; }
      results.push(await attemptDelivery(teamId, leaderSessionId, request, attempt));
    }
  }

  async function pollOnce({ teamId } = {}) {
    if (typeof teamId !== 'string' || !teamId) throw new Error('teamId required');
    const leaderSessionId = await targetLeader(teamId);
    if (!leaderSessionId) { record({ teamId, outcome: 'no_leader' }); return { teamId, status: 'no_leader', processed: 0, results: [] }; }
    const results = [];
    await retryDue(teamId, leaderSessionId, results);
    const listed = await client.listPendingDeliveries({ teamId, limit, includeFailed: true, timeoutMs });
    const items = Array.isArray(listed?.items) ? listed.items : [];
    let processed = 0;
    for (const item of items) {
      if (!item?.requestId) continue;
      const failed = item.status === 'failed';
      if (item.status !== 'pending' && !failed) continue;
      const key = `${teamId}|${item.requestId}`;
      if (inFlight.has(key) || retries.has(key)) continue;
      if (failed) {
        const dueAt = Number.isFinite(item.updatedAtMs) ? item.updatedAtMs + backoff(Math.max(1, item.attempts ?? 1)) : 0;
        if (dueAt > now()) continue;
      }
      const attempt = Math.max(1, (item.attempts ?? 0) + 1);
      if (attempt > maxAttempts) { record({ teamId, requestId: item.requestId, outcome: 'exhausted', errorCode: 'max_attempts' }); continue; }
      results.push(await attemptDelivery(teamId, leaderSessionId, item, attempt));
      processed += 1;
    }
    return { teamId, status: 'polled', scanned: items.length, processed, results };
  }

  function start(teams, { intervalMs = 1000 } = {}) {
    if (timer) return;
    const list = [...new Set(teams)].filter(teamId => typeof teamId === 'string' && teamId);
    const tick = async () => {
      for (const teamId of list) {
        try { await pollOnce({ teamId }); }
        catch (error) { record({ teamId, outcome: 'poll_failed', errorCode: errorCodeOf(error, 'authority_unavailable') }); }
      }
    };
    timer = setInterval(() => { void tick(); }, Math.max(50, intervalMs));
    timer.unref?.();
    void tick();
  }
  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }
  return {
    pollOnce, start, stop,
    transportLog,
    retries,
    deliveryIdFor,
  };
}
