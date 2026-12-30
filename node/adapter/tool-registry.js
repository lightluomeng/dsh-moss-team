import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { FIXED_TOOL_NAMES } from './constants.js';
import { toHarnessError, FailClosedError } from './errors.js';

const CONTRACTS_DIR = new URL('../contracts/tools/v1/', import.meta.url);
const schemaCache = new Map();

export function loadFixedToolParamsSchema(name, { contractsDir = CONTRACTS_DIR } = {}) {
  const base = contractsDir instanceof URL ? fileURLToPath(contractsDir) : path.resolve(contractsDir);
  const cacheKey = path.join(base, `${name}.params.schema.json`);
  if (schemaCache.has(cacheKey)) return schemaCache.get(cacheKey);
  const file = path.join(base, `${name}.params.schema.json`);
  let schema;
  try {
    schema = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`runtime_asset_unavailable:${name}.params.schema.json:${error?.code || 'invalid'}`, { cause: error });
  }
  if (!schema || typeof schema !== 'object' || Array.isArray(schema) || typeof schema.properties !== 'object') {
    throw new Error(`runtime_asset_invalid:${name}.params.schema.json`);
  }
  schemaCache.set(cacheKey, schema);
  return schema;
}

export function createFixedToolDefinitions({ executeTool, register = undefined, contractsDir = undefined }) {
  const definitions = FIXED_TOOL_NAMES.map((name) => ({
    name,
    description: `MOSS Team fixed method ${name} (thin HTTP adapter; authorization is authoritative in Orleans)`,
    parameters: loadFixedToolParamsSchema(name, contractsDir ? { contractsDir } : {}),
    output: {
      schema: { type: 'object' },
      render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
    },
    async execute(args, exec) {
      return executeTool(name, args ?? {}, exec);
    },
  }));
  if (typeof register === 'function') for (const definition of definitions) register(definition);
  return definitions;
}

export function createToolExecutor({ client, resolveBinding, sessionTokens, timeoutMs = 5000, HarnessErrorCtor = undefined }) {
  return async function executeTool(toolName, args, exec) {
    const agent = exec?.agent ?? exec?.exec?.agent ?? null;
    const sessionId = sessionIdOfAgent(agent);
    try {
      if (!sessionId) throw new FailClosedError('authority_unknown', '工具调用缺少可信会话身份', { retryable: false });
      const binding = await resolveBinding(sessionId, exec);
      if (!binding || binding.managed !== true) throw new FailClosedError('authority_unknown', '工具调用缺少受管团队绑定', { retryable: false });
      const explicitCommandId = args && typeof args === 'object' && !Array.isArray(args) && typeof args.commandId === 'string' && args.commandId.trim() ? args.commandId : undefined;
      const commandId = explicitCommandId ?? (exec?.callId ? `dsh:${exec.callId}` : `dsh:auto-${crypto.randomUUID()}`);
      const outboundArgs = args && typeof args === 'object' && !Array.isArray(args)
        ? (commandId && !Object.prototype.hasOwnProperty.call(args, 'commandId') ? { ...args, commandId } : args)
        : (args ?? {});
      const response = await client.callTool({
        sessionId, teamId: binding.teamId, toolName, arguments: outboundArgs,
        sessionToken: sessionTokens?.get?.(sessionId), commandId,
        signal: exec?.signal, timeoutMs,
      });
      if (response && typeof response.result === 'object' && response.result?.ok === false) {
        return { ok: false, data: null, error: response.result.error, commandId: response.commandId ?? commandId };
      }
      return response;
    } catch (error) {
      if (error instanceof FailClosedError) throw toHarnessError(error, HarnessErrorCtor);
      if (error?.name === 'MossHttpError') {
        const code = error.body?.error?.code || 'authority_unavailable';
        const retryable = Boolean(error.retryable);
        const failure = new FailClosedError(code === 'ROLE_FORBIDDEN' ? 'forbidden' : code, error.message || '工具调用失败', { retryable });
        throw toHarnessError(failure, HarnessErrorCtor);
      }
      const failure = new FailClosedError('authority_unavailable', '工具调用失败', { retryable: true, cause: error });
      throw toHarnessError(failure, HarnessErrorCtor);
    }
  };
}

export function sessionIdOfAgent(agent) {
  const id = agent?.session?.id ?? agent?.sessionId ?? agent?.id ?? null;
  return typeof id === 'string' && id ? id : null;
}
