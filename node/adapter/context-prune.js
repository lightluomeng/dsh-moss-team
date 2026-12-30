export const PRUNE_HOOK = 'context/prune';
export const PRUNE_ACTION_KINDS = Object.freeze(['moss.context.replaceToolResult', 'moss.context.pruneToolResults']);
const DECISION_RE = /^prune-[a-f0-9]{24}$/;
export const PRUNE_TEMPLATES = Object.freeze({
  'moss.pruned.tool-result.v1': (info) => '[moss-team] 工具结果已按 Orleans 剪裁决策 ' + info.decisionId + ' 替换（原工具 ' + info.toolName + '，产生于第 ' + info.producedTurn + ' 轮，策略版本 ' + info.policyRevision + '）。原始正文不再展开；如需重新读取请重新调用工具。',
});

export function renderPrunePlaceholder(template, info) {
  const render = PRUNE_TEMPLATES[template];
  if (typeof render !== 'function') return null;
  return render(info);
}

export function createContextPruneExecutor({ applyResult = undefined, onWarning = undefined, maxDecisions = 256 } = {}) {
  const appliedRefs = new Map();
  const appliedDecisions = new Set();
  const warnings = [];
  const stats = { requests: 0, applied: 0, skipped: 0, failed: 0, errors: 0 };
  const limit = Math.max(1, Number.isFinite(maxDecisions) ? maxDecisions : 256);
  const warn = (code, detail = {}) => {
    const entry = { code, ...detail };
    warnings.push(entry);
    if (warnings.length > 100) warnings.shift();
    try { onWarning?.(code, entry); } catch { /* diagnostics only */ }
  };

  function applyDecision(response, candidates) {
    const map = candidates instanceof Map ? candidates : new Map((Array.isArray(candidates) ? candidates : []).map((c) => [c.ref, c]));
    const actions = Array.isArray(response?.actions) ? response.actions : [];
    const replaceActions = actions.filter((action) => action && action.kind === 'moss.context.replaceToolResult');
    const result = { decisionId: null, applied: [], skipped: [], failed: [] };
    for (const action of replaceActions) {
      const decisionId = action.decisionId;
      result.decisionId = result.decisionId || decisionId;
      if (!DECISION_RE.test(String(decisionId || ''))) { warn('context_prune_invalid_action', { reason: 'decisionId' }); continue; }
      if (appliedDecisions.has(decisionId)) {
        stats.skipped += 1;
        result.skipped.push({ decisionId, reason: 'decision-already-applied' });
        continue;
      }
      const placeholderFor = PRUNE_TEMPLATES[action.template];
      if (typeof placeholderFor !== 'function') {
        if (action.required === true) {
          stats.failed += 1;
          result.failed.push({ decisionId, reason: 'template-unknown' });
          warn('context_prune_template_unknown', { decisionId, template: action.template });
        }
        continue;
      }
      const reasonsByRef = new Map((Array.isArray(action.reasons) ? action.reasons : []).map((item) => [item?.ref, item]));
      const refs = Array.isArray(action.refs) ? action.refs : [];
      const appliedThis = [];
      for (const ref of refs) {
        const candidate = map.get(ref);
        if (!candidate) {
          stats.skipped += 1;
          result.skipped.push({ ref, reason: 'ref-unknown-or-stale' });
          warn('context_prune_ref_ignored', { ref, decisionId });
          continue;
        }
        if (appliedRefs.has(ref)) {
          stats.skipped += 1;
          result.skipped.push({ ref, reason: 'ref-already-replaced' });
          continue;
        }
        if (typeof applyResult !== 'function') {
          stats.failed += 1;
          result.failed.push({ ref, reason: 'surface-unavailable' });
          warn('context_prune_surface_unavailable', { ref, decisionId });
          break;
        }
        const meta = reasonsByRef.get(ref) || {};
        const placeholder = placeholderFor({ decisionId, policyRevision: action.policyRevision, toolName: candidate.toolName, producedTurn: candidate.producedTurn, keepTurns: meta.keepTurns });
        try {
          const outcome = applyResult({ ref, candidate, placeholder, template: action.template, version: action.version, decisionId, policyRevision: action.policyRevision });
          if (outcome === false) {
            stats.failed += 1;
            result.failed.push({ ref, reason: 'apply-rejected' });
            continue;
          }
          appliedRefs.set(ref, decisionId);
          appliedThis.push(ref);
          stats.applied += 1;
        } catch (error) {
          stats.failed += 1;
          result.failed.push({ ref, reason: 'apply-failed' });
          warn('context_prune_apply_failed', { ref, decisionId, error: error?.name || 'error' });
        }
      }
      if (appliedThis.length > 0) {
        appliedDecisions.add(decisionId);
        if (appliedDecisions.size > limit) appliedDecisions.delete(appliedDecisions.values().next().value);
        result.applied.push(...appliedThis);
      }
    }
    return result;
  }

  async function prune({ forwarder, sessionId, binding, turn, candidates, requestId = undefined, signal = undefined, budgetMs = 1500 } = {}) {
    stats.requests += 1;
    const kept = { kept: true, applied: [], skipped: [], failed: [] };
    if (!forwarder || typeof forwarder.forwardDecision !== 'function') {
      stats.errors += 1;
      warn('context_prune_unavailable', { reason: 'forwarder-missing' });
      return { ...kept, unavailable: true };
    }
    if (!Number.isInteger(turn) || turn < 0 || !Array.isArray(candidates)) {
      warn('context_prune_invalid_request', {});
      return kept;
    }
    try {
      const callId = 'context-prune-' + turn;
      const envelopeArgs = { turn, candidates };
      const decision = await forwarder.forwardDecision(PRUNE_HOOK, {
        sessionId, binding,
        toolCall: { callId, toolName: PRUNE_HOOK, args: envelopeArgs },
        requestId: requestId ?? undefined, idempotencyKey: requestId ?? undefined, signal, budgetMs,
      });
      if (decision.kind !== 'continue') {
        warn('context_prune_not_continue', { kind: decision.kind });
        return kept;
      }
      return applyDecision(decision.response, candidates);
    } catch (error) {
      stats.errors += 1;
      warn('context_prune_unavailable', { code: error?.code || error?.name || 'error' });
      return { ...kept, unavailable: true };
    }
  }

  return { prune, applyDecision, stats, warnings, appliedRefs, appliedDecisions };
}
