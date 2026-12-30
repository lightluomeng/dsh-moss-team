import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const ATTACH_LOCAL_TOOL_NAME = 'dmt_attach_local_file';
export const ATTACH_LOCAL_TOOL_DESCRIPTION = '把本机文件作为附件上传到指定任务（仅 leader 可调用；用于交付物落任务）。';

const MAX_ATTACHMENT_BYTES = 32 * 1024 * 1024;
const MIME_BY_EXT = Object.freeze({
  '.md': 'text/markdown', '.markdown': 'text/markdown', '.txt': 'text/plain', '.log': 'text/plain',
  '.json': 'application/json', '.jsonl': 'application/json', '.csv': 'text/csv', '.html': 'text/html', '.htm': 'text/html',
  '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
  '.zip': 'application/zip', '.gz': 'application/gzip', '.zst': 'application/octet-stream', '.xml': 'application/xml', '.yaml': 'text/yaml', '.yml': 'text/yaml',
});

export function createAttachLocalToolDefinition({ execute, register }) {
  const definition = {
    name: ATTACH_LOCAL_TOOL_NAME,
    description: ATTACH_LOCAL_TOOL_DESCRIPTION,
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['taskId', 'path'],
      properties: {
        taskId: { type: 'string', minLength: 1, maxLength: 128, description: '目标任务 id（如 m12）；交付物应挂到对应任务上' },
        path: { type: 'string', minLength: 1, maxLength: 1024, description: '本机文件绝对路径' },
        name: { type: 'string', maxLength: 255, description: '附件显示名；省略时取文件名' },
        tags: { type: 'array', maxItems: 32, items: { type: 'string', maxLength: 32 }, description: '附件标签' },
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

export async function executeAttachLocalFile({ args, sessionId, binding, baseUrl, ownerToken, fetchImpl = globalThis.fetch, now = Date.now } = {}) {
  if (!binding || binding.managed !== true || binding.role !== 'leader') return { ok: false, error: { code: 'leader_required', message: 'dmt_attach_local_file 仅 leader 可调用' } };
  if (typeof sessionId !== 'string' || !sessionId) return { ok: false, error: { code: 'authority_unknown', message: '工具调用缺少可信会话身份' } };
  const teamId = typeof binding.teamId === 'string' && binding.teamId ? binding.teamId : '';
  if (!teamId) return { ok: false, error: { code: 'authority_unknown', message: '缺少团队绑定' } };
  const taskId = typeof args?.taskId === 'string' ? args.taskId.trim() : '';
  if (!taskId || taskId.length > 128) return { ok: false, error: { code: 'invalid_task_id', message: 'taskId 必填（目标任务 id，如 m12）' } };
  const rawPath = typeof args?.path === 'string' ? args.path.trim() : '';
  if (!rawPath || !path.isAbsolute(rawPath)) return { ok: false, error: { code: 'invalid_path', message: 'path 必须是本机文件的绝对路径' } };
  let stat;
  try { stat = fs.statSync(rawPath); } catch { return { ok: false, error: { code: 'file_not_found', message: '文件不存在：' + rawPath } }; }
  if (!stat.isFile()) return { ok: false, error: { code: 'not_a_file', message: 'path 指向的不是普通文件' } };
  if (stat.size > MAX_ATTACHMENT_BYTES) return { ok: false, error: { code: 'attachment_too_large', message: `文件超过 ${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MiB 上限` } };
  const token = typeof ownerToken === 'string' ? ownerToken.trim() : '';
  if (!token) return { ok: false, error: { code: 'owner_token_unavailable', message: '当前环境缺少宿主 owner 凭据，无法上传附件' } };
  if (typeof fetchImpl !== 'function') return { ok: false, error: { code: 'protocol_unavailable', message: '宿主请求通道不可用' } };
  let bytes;
  try { bytes = fs.readFileSync(rawPath); } catch (error) { return { ok: false, error: { code: 'file_read_failed', message: '读取文件失败：' + String(error?.message ?? error).slice(0, 120) } }; }
  const name = typeof args?.name === 'string' && args.name.trim() ? args.name.trim().slice(0, 255) : path.basename(rawPath);
  const mime = MIME_BY_EXT[path.extname(name).toLowerCase()] ?? MIME_BY_EXT[path.extname(rawPath).toLowerCase()] ?? 'application/octet-stream';
  const tags = Array.isArray(args?.tags) ? args.tags.filter((item) => typeof item === 'string' && item.trim()).map((item) => item.trim().slice(0, 32)).slice(0, 32) : [];
  const commandId = 'attach-' + crypto.randomUUID();
  const url = String(baseUrl).replace(/\/+$/, '') + '/v1/teams/' + encodeURIComponent(teamId) + '/attachments?commandId=' + encodeURIComponent(commandId);
  let response;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'x-moss-owner-session-id': sessionId, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ operation: 'upload', taskId, name, mime, size: bytes.length, contentBase64: bytes.toString('base64'), tags, allowNewTags: true, commandId }),
    });
  } catch (error) {
    return { ok: false, error: { code: 'host_unreachable', message: 'Host 附件上传请求失败：' + String(error?.message ?? error).slice(0, 120) } };
  }
  const body = await response.json().catch(() => null);
  if (!response.ok || !body || typeof body !== 'object') {
    const err = body?.error && typeof body.error === 'object' ? body.error : {};
    return { ok: false, error: { code: String(err.code ?? 'attachment_upload_failed'), message: String(err.message ?? `Host 附件上传失败（${response.status}）`).slice(0, 200) } };
  }
  return { ok: true, tool: ATTACH_LOCAL_TOOL_NAME, taskId, attachmentId: body.attachmentId ?? null, name: body.name ?? name, mime: body.mime ?? mime, size: body.size ?? bytes.length, tags: body.tags ?? [], status: body.status ?? null, version: body.version ?? null, sha256: body.sha256 ?? null, atMs: now() };
}
