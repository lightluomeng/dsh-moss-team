import { canonicalJson } from './schema-validator.js';
import { getField, resolveParams, ResolutionError } from './values.js';
import { LIMITS } from './spec.js';

const orderingOps = new Set(['gt', 'gte', 'lt', 'lte']);

function traceActual(field, value) {
  if (value === undefined) return undefined;
  if (typeof value === 'string') {
    const safeString = field.startsWith('scope.') || field.startsWith('identity.') || field.startsWith('authority.')
      || ['toolCall.toolName', 'payload.result.outcome', 'projection.timer.desired', 'projection.turn.roleAtStart', 'projection.coop.eventKind', 'projection.coop.actorRole', 'projection.coop.targetRole', 'projection.guard.state'].includes(field);
    return safeString ? value : { redacted: true, type: 'string', length: [...value].length };
  }
  if (Array.isArray(value)) return { redacted: true, type: 'array', length: value.length };
  if (value && typeof value === 'object') return { redacted: true, type: 'object', size: Object.keys(value).length };
  return value;
}

function strictEqual(a, b) {
  if (a === null || b === null) return a === b;
  const ta = typeof a;
  const tb = typeof b;
  if (ta !== tb) return false;
  if (ta === 'object') return canonicalJson(a) === canonicalJson(b);
  return a === b;
}

function applyWindow(items, window, request) {
  let list = items;
  if (window?.ms !== undefined) {
    const from = request.occurredAtMs - window.ms;
    const to = request.occurredAtMs + 1;
    list = list.filter((item) => typeof item?.atMs === 'number' && item.atMs >= from && item.atMs < to);
  }
  if (window?.turns !== undefined) {
    const current = request.scope.turnId;
    const first = current - window.turns + 1;
    list = list.filter((item) => typeof item?.turnId === 'number' && item.turnId >= first && item.turnId <= current);
  }
  if (window?.maxFacts !== undefined) list = list.slice(Math.max(0, list.length - window.maxFacts));
  return list;
}

function resolveOperand(operand, roots) {
  if (operand && typeof operand === 'object' && !Array.isArray(operand) && (Object.prototype.hasOwnProperty.call(operand, '$field') || Object.prototype.hasOwnProperty.call(operand, '$map'))) {
    try {
      const value = resolveParams(operand, roots);
      return { present: true, value };
    } catch (error) {
      if (error instanceof ResolutionError) return { present: false, value: undefined };
      throw error;
    }
  }
  return { present: true, value: operand };
}

function evaluateCompare(node, roots, out) {
  const { field, op, value } = node.compare;
  const found = getField(roots, field);
  if (!found.present) {
    out.missing.push(field);
    out.evidence.push({ field, op, expected: value, ok: false, missing: true, missingReason: 'MISSING_FIELD' });
    return null;
  }
  const actual = found.value;
  const expectedResult = resolveOperand(value, roots);
  if (!expectedResult.present) {
    out.missing.push(field + '.expected');
    out.evidence.push({ field, op, ok: false, missing: true, missingReason: 'MISSING_EXPECTED' });
    return null;
  }
  const expected = expectedResult.value;
  let ok = false;
  if (op === 'eq' || op === 'neq') {
    ok = strictEqual(actual, expected);
    if (op === 'neq') ok = !ok;
  } else if (op === 'in') {
    ok = Array.isArray(expected) && expected.some((item) => strictEqual(actual, item));
  } else if (orderingOps.has(op)) {
    if (orderingOps.has(op) && !((typeof actual === 'number' && typeof expected === 'number') || (typeof actual === 'string' && typeof expected === 'string'))) {
      out.errors.push({ field, code: 'TYPE_MISMATCH', op });
      out.evidence.push({ field, op, expected: traceActual(field, expected), actual: traceActual(field, actual), ok: false, missingReason: 'TYPE_MISMATCH' });
      return null;
    }
    if (actual === null || expected === null) {
      out.errors.push({ field, code: 'TYPE_MISMATCH', op });
      return null;
    }
    if (op === 'gt') ok = actual > expected;
    if (op === 'gte') ok = actual >= expected;
    if (op === 'lt') ok = actual < expected;
    if (op === 'lte') ok = actual <= expected;
  } else {
    out.errors.push({ field, code: 'UNKNOWN_OPERATOR', op });
    return null;
  }
  out.evidence.push({ field, op, expected: traceActual(field, expected), actual: traceActual(field, actual), ok });
  return ok;
}

function evaluateItemPredicate(expr, contexts, out) {
  const result = evaluateNode(expr, contexts, out);
  return { value: result.value, missing: result.missing, errors: result.errors };
}

function evaluateNode(expr, contexts, out) {
  if (typeof expr === 'boolean') return { value: expr, missing: [], errors: [] };
  if (!expr || typeof expr !== 'object') {
    out.errors.push({ code: 'INVALID_EXPRESSION' });
    return { value: null, missing: [], errors: ['INVALID_EXPRESSION'] };
  }

  if (expr.all) {
    let hasNull = false;
    const missing = [];
    const errors = [];
    for (const child of expr.all) {
      const result = evaluateNode(child, contexts, out);
      if (result.errors.length) errors.push(...result.errors);
      if (result.value === false) {
        out.evidence.push({ field: 'all', op: 'and', actual: false, ok: false });
        return { value: false, missing, errors };
      }
      if (result.value === null) {
        hasNull = true;
        missing.push(...result.missing);
      }
    }
    if (hasNull) return { value: null, missing, errors };
    out.evidence.push({ field: 'all', op: 'and', actual: true, ok: true });
    return { value: true, missing, errors };
  }

  if (expr.any) {
    let hasNull = false;
    const missing = [];
    const errors = [];
    for (const child of expr.any) {
      const result = evaluateNode(child, contexts, out);
      if (result.errors.length) errors.push(...result.errors);
      if (result.value === true) {
        out.evidence.push({ field: 'any', op: 'or', actual: true, ok: true });
        return { value: true, missing, errors };
      }
      if (result.value === null) {
        hasNull = true;
        missing.push(...result.missing);
      }
    }
    if (hasNull) return { value: null, missing, errors };
    out.evidence.push({ field: 'any', op: 'or', actual: false, ok: false });
    return { value: false, missing, errors };
  }

  if (Object.prototype.hasOwnProperty.call(expr, 'not')) {
    const result = evaluateNode(expr.not, contexts, out);
    if (result.value === null) return result;
    const value = !result.value;
    out.evidence.push({ field: 'not', op: 'not', actual: value, ok: value });
    return { value, missing: result.missing, errors: result.errors };
  }

  if (expr.compare) {
    const value = evaluateCompare(expr, contexts.roots, out);
    return { value, missing: value === null ? [...out.missing] : [], errors: out.errors };
  }

  if (expr.in) {
    const { field, values } = expr.in;
    const found = getField(contexts.roots, field);
    if (!found.present) {
      out.missing.push(field);
      out.evidence.push({ field, op: 'in', expected: values, ok: false, missing: true, missingReason: 'MISSING_FIELD' });
      return { value: null, missing: [field], errors: [] };
    }
    const ok = values.some((item) => strictEqual(found.value, item));
    out.evidence.push({ field, op: 'in', expected: values, actual: traceActual(field, found.value), ok });
    return { value: ok, missing: [], errors: [] };
  }

  if (expr.exists) {
    const found = getField(contexts.roots, expr.exists.field);
    const actual = found.present ? (found.value === null ? 'null' : 'present') : 'missing';
    out.evidence.push({ field: expr.exists.field, op: 'exists', expected: true, actual, ok: found.present });
    return { value: found.present, missing: [], errors: [] };
  }

  if (expr.count) {
    const { over, where, op, value } = expr.count;
    const found = getField(contexts.roots, over);
    if (!found.present || !Array.isArray(found.value)) {
      out.missing.push(over);
      out.evidence.push({ field: over, op: 'count', ok: false, missing: true, missingReason: found.present ? 'TYPE_MISMATCH' : 'MISSING_FIELD' });
      return { value: null, missing: [over], errors: [] };
    }
    if (found.value.length > LIMITS.maxHistory) {
      out.errors.push({ field: over, code: 'POLICY_LIMIT_EXCEEDED' });
      return { value: null, missing: [], errors: ['POLICY_LIMIT_EXCEEDED'] };
    }
    const items = applyWindow(found.value, contexts.rule.window, contexts.request);
    let count = 0;
    const whereErrors = [];
    const whereMissing = [];
    for (const item of items) {
      if (!where) {
        count += 1;
        continue;
      }
      const itemOut = { evidence: [], missing: [], errors: [] };
      const itemContexts = { ...contexts, roots: { ...contexts.roots, item } };
      const result = evaluateItemPredicate(where, itemContexts, itemOut);
      if (result.errors.length) {
        whereErrors.push(...result.errors);
        continue;
      }
      if (result.value === null) {
        whereMissing.push(...(result.missing.length ? result.missing : [over + '[]']));
        continue;
      }
      if (result.value === true) count += 1;
    }
    if (whereErrors.length) {
      out.errors.push(...whereErrors.map((item) => (typeof item === 'string' ? item : item.code || 'RULE_EVALUATION_ERROR')));
      out.evidence.push({ field: 'count(' + over + ')', op, expected: value, ok: false, missing: true, missingReason: 'EVALUATION_ERROR' });
      return { value: null, missing: [], errors: whereErrors.map((item) => (typeof item === 'string' ? item : item.code || 'RULE_EVALUATION_ERROR')) };
    }
    if (whereMissing.length) {
      const missing = [...new Set(whereMissing)];
      out.missing.push(...missing);
      out.evidence.push({ field: 'count(' + over + ')', op, expected: value, ok: false, missing: true, missingReason: 'MISSING_FIELD' });
      return { value: null, missing, errors: [] };
    }
    let ok = false;
    if (op === 'eq') ok = count === value;
    if (op === 'neq') ok = count !== value;
    if (op === 'gt') ok = count > value;
    if (op === 'gte') ok = count >= value;
    if (op === 'lt') ok = count < value;
    if (op === 'lte') ok = count <= value;
    out.evidence.push({ field: 'count(' + over + ')', op, expected: value, actual: count, ok });
    return { value: ok, missing: [], errors: [] };
  }

  if (expr.consecutive) {
    const { over, where, orderBy, count: required } = expr.consecutive;
    const found = getField(contexts.roots, over);
    if (!found.present || !Array.isArray(found.value)) {
      out.missing.push(over);
      out.evidence.push({ field: over, op: 'consecutive', ok: false, missing: true, missingReason: found.present ? 'TYPE_MISMATCH' : 'MISSING_FIELD' });
      return { value: null, missing: [over], errors: [] };
    }
    if (found.value.length > LIMITS.maxHistory) {
      out.errors.push({ field: over, code: 'POLICY_LIMIT_EXCEEDED' });
      return { value: null, missing: [], errors: ['POLICY_LIMIT_EXCEEDED'] };
    }
    const items = applyWindow(found.value, contexts.rule.window, contexts.request);
    const sorted = [...items].sort((a, b) => {
      const av = a?.[orderBy];
      const bv = b?.[orderBy];
      if (typeof av === 'number' && typeof bv === 'number') return av - bv;
      return String(av).localeCompare(String(bv));
    });
    const tail = sorted.slice(Math.max(0, sorted.length - required));
    if (tail.length < required) {
      out.evidence.push({ field: 'consecutive(' + over + ')', op: 'consecutive', expected: required, actual: tail.length, ok: false });
      return { value: false, missing: [], errors: [] };
    }
    let ok = true;
    const missing = [];
    const errors = [];
    for (const item of tail) {
      const itemOut = { evidence: [], missing: [], errors: [] };
      const result = evaluateItemPredicate(where, { ...contexts, roots: { ...contexts.roots, item } }, itemOut);
      if (result.errors.length) {
        errors.push(...result.errors.map((entry) => (typeof entry === 'string' ? entry : entry.code || 'RULE_EVALUATION_ERROR')));
        continue;
      }
      if (result.value === null) {
        missing.push(...(result.missing.length ? result.missing : [over + '[]']));
        continue;
      }
      if (result.value !== true) {
        ok = false;
        break;
      }
    }
    if (errors.length) {
      const codes = [...new Set(errors)];
      out.errors.push(...codes);
      out.evidence.push({ field: 'consecutive(' + over + ')', op: 'consecutive', expected: required, actual: tail.length, ok: false, missing: true, missingReason: 'EVALUATION_ERROR' });
      return { value: null, missing: [], errors: codes };
    }
    if (missing.length) {
      const unique = [...new Set(missing)];
      out.missing.push(...unique);
      out.evidence.push({ field: 'consecutive(' + over + ')', op: 'consecutive', expected: required, actual: tail.length, ok: false, missing: true, missingReason: 'MISSING_FIELD' });
      return { value: null, missing: unique, errors: [] };
    }
    out.evidence.push({ field: 'consecutive(' + over + ')', op: 'consecutive', expected: required, actual: tail.length, ok });
    return { value: ok, missing: [], errors: [] };
  }

  out.errors.push({ code: 'INVALID_EXPRESSION' });
  return { value: null, missing: [], errors: ['INVALID_EXPRESSION'] };
}

export function evaluateCondition(expr, { request, rule, item, rootsExtra }) {
  const roots = { request, scope: request.scope, identity: request.identity, authority: request.authority, toolCall: request.toolCall, payload: request.payload, projection: request.projection, rule, ...(rootsExtra || {}) };
  if (item !== undefined) roots.item = item;
  const out = { evidence: [], missing: [], errors: [] };
  const result = evaluateNode(expr, { roots, request, rule }, out);
  return { value: result.value, evidence: out.evidence.slice(0, 256), missing: [...new Set(result.missing.length ? result.missing : out.missing)], errors: [...new Set([...result.errors, ...out.errors.map((e) => e.code || e)])], rawErrors: out.errors };
}
