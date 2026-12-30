import crypto from 'node:crypto';

export const TAG_LIBRARY_TOOL_NAME = 'dmt_attachment_tag_library';
export const TAG_LIBRARY_TOOL_DESCRIPTION = '查看或维护团队附件标签库（仅 leader 可调用）：action=list/add/remove/rename；内置标签（调查/交付/验收）不可删改；自定义标签最多 32 个、每个 1–32 个字符。';

export const BUILTIN_TAG_LABELS = Object.freeze(['调查', '交付', '验收']);
const MAX_CUSTOM_TAGS = 32;
const MAX_TAG_CODE_POINTS = 32;
const CONFIG_KEY = 'attachments.tagLibrary';

function codePointLength(text) {
  return Array.from(text).length;
}

function normalizeLabel(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim().replace(/\s+/g, ' ');
  if (!text) return null;
  if (/[\u0000-\u001f\u007f]/.test(text)) return null;
  if (text.includes(',') || text.includes('，')) return null;
  if (codePointLength(text) > MAX_TAG_CODE_POINTS) return null;
  return text;
}

function sameLabel(left, right) {
  return left.trim().toLowerCase() === right.trim().toLowerCase();
}

function parseCustom(raw) {
  const text = typeof raw === 'string' ? raw : '';
  const out = [];
  for (const segment of text.split(/[,，]/)) {
    const label = normalizeLabel(segment);
    if (!label) continue;
    if (BUILTIN_TAG_LABELS.some((builtin) => sameLabel(builtin, label))) continue;
    if (out.some((item) => sameLabel(item, label))) continue;
    out.push(label);
    if (out.length >= MAX_CUSTOM_TAGS) break;
  }
  return out;
}

function fail(code, message, extra = {}) {
  return { ok: false, error: { code, message, ...extra } };
}

export function createTagLibraryToolDefinition({ execute, register }) {
  const definition = {
    name: TAG_LIBRARY_TOOL_NAME,
    description: TAG_LIBRARY_TOOL_DESCRIPTION,
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['list', 'add', 'remove', 'rename'], description: 'list=查看；add=新增；remove=删除；rename=重命名' },
        tag: { type: 'string', maxLength: 64, description: 'add/remove/rename 的目标标签（rename 时为旧标签）' },
        newTag: { type: 'string', maxLength: 64, description: 'rename 时的新标签名' },
      },
    },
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

async function hostJson(fetchImpl, url, { method = 'GET', sessionId, token, body } = {}) {
  const init = {
    method,
    headers: { authorization: 'Bearer ' + token, 'x-moss-owner-session-id': sessionId, accept: 'application/json', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  };
  const response = await fetchImpl(url, init);
  const payload = await response.json().catch(() => null);
  return { ok: response.ok, status: response.status, payload };
}

export async function executeTagLibraryTool({ args, sessionId, binding, baseUrl, ownerToken, fetchImpl = globalThis.fetch } = {}) {
  if (!binding || binding.managed !== true || binding.role !== 'leader') return fail('leader_required', `${TAG_LIBRARY_TOOL_NAME} 仅 leader 可调用`);
  if (typeof sessionId !== 'string' || !sessionId) return fail('authority_unknown', '工具调用缺少可信会话身份');
  const teamId = typeof binding.teamId === 'string' && binding.teamId ? binding.teamId : '';
  if (!teamId) return fail('authority_unknown', '缺少团队绑定');
  const token = typeof ownerToken === 'string' ? ownerToken.trim() : '';
  if (!token) return fail('owner_token_unavailable', '当前环境缺少宿主 owner 凭据，无法维护标签库');
  if (typeof fetchImpl !== 'function') return fail('protocol_unavailable', '宿主请求通道不可用');
  const action = typeof args?.action === 'string' ? args.action.trim().toLowerCase() : '';
  if (!['list', 'add', 'remove', 'rename'].includes(action)) return fail('invalid_action', 'action 必须是 list / add / remove / rename');
  const root = String(baseUrl).replace(/\/+$/, '') + '/v1/teams/' + encodeURIComponent(teamId);
  let config;
  try { config = await hostJson(fetchImpl, root + '/settings/config', { sessionId, token }); }
  catch (error) { return fail('host_unreachable', '读取标签库失败：' + String(error?.message ?? error).slice(0, 120)); }
  if (!config.ok || !config.payload || typeof config.payload !== 'object') return fail('config_read_failed', `宿主拒绝读取团队配置（http-${config.status}）`);
  const fields = Array.isArray(config.payload.fields) ? config.payload.fields : [];
  const field = fields.find((item) => item && item.key === CONFIG_KEY) ?? null;
  const custom = parseCustom(field?.value);
  const buildView = () => ({ ok: true, action, builtins: [...BUILTIN_TAG_LABELS], custom: [...custom], all: [...BUILTIN_TAG_LABELS, ...custom], revision: Number(config.payload.revision ?? 0) });
  if (action === 'list') return buildView();
  const tag = normalizeLabel(args?.tag);
  if (!tag) return fail('invalid_tag', `tag 必填，且必须是 1–${MAX_TAG_CODE_POINTS} 个字符、不含逗号或控制字符`);
  const isBuiltin = BUILTIN_TAG_LABELS.some((builtin) => sameLabel(builtin, tag));
  if (action === 'add') {
    if (isBuiltin) return fail('tag_builtin', `内置标签不可重复添加：${tag}`);
    if (custom.some((item) => sameLabel(item, tag))) return fail('tag_exists', `标签已存在：${tag}`);
    if (custom.length >= MAX_CUSTOM_TAGS) return fail('tag_library_full', `自定义标签最多 ${MAX_CUSTOM_TAGS} 个`);
    custom.push(tag);
  } else if (action === 'remove') {
    if (isBuiltin) return fail('tag_builtin_readonly', `内置标签不可删除：${tag}`);
    const index = custom.findIndex((item) => sameLabel(item, tag));
    if (index < 0) return fail('tag_not_found', `自定义标签不存在：${tag}`);
    custom.splice(index, 1);
  } else {
    if (isBuiltin) return fail('tag_builtin_readonly', `内置标签不可重命名：${tag}`);
    const index = custom.findIndex((item) => sameLabel(item, tag));
    if (index < 0) return fail('tag_not_found', `自定义标签不存在：${tag}`);
    const next = normalizeLabel(args?.newTag);
    if (!next) return fail('invalid_new_tag', `newTag 必填，且必须是 1–${MAX_TAG_CODE_POINTS} 个字符、不含逗号或控制字符`);
    if (BUILTIN_TAG_LABELS.some((builtin) => sameLabel(builtin, next))) return fail('tag_builtin', `不能重命名为内置标签：${next}`);
    if (custom.some((item, i) => i !== index && sameLabel(item, next))) return fail('tag_exists', `标签已存在：${next}`);
    custom[index] = next;
  }
  let runtime = null;
  try { runtime = await hostJson(fetchImpl, root + '/settings/runtime', { sessionId, token }); } catch { runtime = null; }
  const body = {
    expectedRevision: Number(config.payload.revision ?? 0),
    commandId: `tag-library-${crypto.randomUUID()}`,
    patch: { [CONFIG_KEY]: custom.join(',') },
  };
  const epoch = Number(runtime?.payload?.leaderEpoch);
  if (Number.isInteger(epoch) && epoch > 0) body.expectedLeaderEpoch = epoch;
  let saved;
  try { saved = await hostJson(fetchImpl, root + '/settings/config', { method: 'POST', sessionId, token, body }); }
  catch (error) { return fail('host_unreachable', '保存标签库失败：' + String(error?.message ?? error).slice(0, 120)); }
  if (!saved.ok || !saved.payload || saved.payload.ok !== true) {
    const err = saved.payload?.error && typeof saved.payload.error === 'object' ? saved.payload.error : {};
    return fail(String(err.code ?? `http-${saved.status}`), String(err.message ?? '保存标签库失败'));
  }
  const revision = Number(saved.payload.revision ?? saved.payload.state?.revision ?? body.expectedRevision);
  return { ok: true, action, builtins: [...BUILTIN_TAG_LABELS], custom: [...custom], all: [...BUILTIN_TAG_LABELS, ...custom], previous: parseCustom(field?.value), revision };
}
