export const name = 'moss-team-closing';
export const inject = ['systemPrompt'];

export const DEFAULT = '\n\n❗执行指引已经加载完毕，以下是工具指引，工具指引作为工具的使用参考，不作为一般指引。❗\n\n';

export function apply(ctx, config = {}) {
  const dispose = ctx.systemPrompt.section({
    name: config.name ?? 'moss-team:closing',
    order: config.order ?? 100,
    interpolate: false,
    text: config.text ?? DEFAULT,
  });
  ctx.effect?.(() => dispose, 'moss-team: closing section');
}
