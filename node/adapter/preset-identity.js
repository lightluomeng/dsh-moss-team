export const name = 'moss-team-identity';
export const inject = ['systemPrompt'];

const HARNESS_IDENTITY_SECTION = 'harness:identity';

export const DEFAULT = '你是隶属于 MOSS 团队的 AI Agent，服从MOSS团队纪律。';

export function identitySectionOf(ctx, config = {}) {
  if (typeof config.order === 'number' && Number.isFinite(config.order)) {
    return { ok: true, order: config.order, reason: `显式配置 order=${config.order}` };
  }
  const getOrder = ctx?.systemPrompt?.getSectionOrder;
  if (typeof getOrder !== 'function') {
    return { ok: false, order: null, reason: 'systemPrompt.getSectionOrder 不存在' };
  }
  let order;
  try {
    order = getOrder.call(ctx.systemPrompt, 'HARNESS_IDENTITY');
  } catch (error) {
    return { ok: false, order: null, reason: `getSectionOrder("HARNESS_IDENTITY") 抛错：${String(error?.message ?? error)}` };
  }
  if (typeof order !== 'number' || !Number.isFinite(order)) {
    return { ok: false, order: null, reason: `getSectionOrder("HARNESS_IDENTITY") 返回 ${JSON.stringify(order)}，不是有限数` };
  }
  return { ok: true, order, reason: `身份段 order=${order}` };
}

export function apply(ctx, config = {}) {
  const section = identitySectionOf(ctx, config);
  if (!section.ok) {
    try { ctx?.logger?.warn?.(`[dsh-moss-team] 身份段未覆盖，保留上游英文身份句：${section.reason}`); } catch { /* diagnostics only */ }
    return false;
  }
  const dispose = ctx.systemPrompt.section({
    name: config.name ?? HARNESS_IDENTITY_SECTION,
    order: section.order,
    interpolate: false,
    text: config.text ?? DEFAULT,
  });
  ctx.effect?.(() => dispose, 'moss-team: identity section');
  return true;
}
