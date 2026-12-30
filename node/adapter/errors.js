import { MOSS_ERROR_CODE } from './constants.js';

export class FailClosedError extends Error {
  constructor(code, message, { retryable = true, flags = [], cause = undefined, source = 'fail-closed' } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'FailClosedError';
    this.nonPolicy = true;
    this.code = code;
    this.retryable = retryable;
    this.flags = flags;
    this.source = source;
  }
}

export function codeForFailure(code) {
  switch (code) {
    case 'authority_timeout': return MOSS_ERROR_CODE.TIMEOUT;
    case 'authority_unknown': return MOSS_ERROR_CODE.UNKNOWN;
    case 'authority_stale': return MOSS_ERROR_CODE.STALE;
    case 'health_not_ready': return MOSS_ERROR_CODE.HEALTH;
    case 'hook_protocol_unsupported':
    case 'unsupported_hook': return MOSS_ERROR_CODE.PROTOCOL_UNSUPPORTED;
    case 'authority_unavailable':
    case 'authority_unreachable': return MOSS_ERROR_CODE.UNAVAILABLE;
    default: return MOSS_ERROR_CODE.UNSAFE;
  }
}

export function toHarnessError(failure, HarnessErrorCtor = undefined) {
  const code = codeForFailure(failure.code ?? 'authority_unknown');
  const fallbackByCode = {
    [MOSS_ERROR_CODE.STALE]: '授权快照已过期或与当前 Leader 不一致（authority_stale），操作未执行，请稍后重试',
    [MOSS_ERROR_CODE.UNKNOWN]: '团队授权状态未知（authority_unknown），操作未执行，请稍后重试',
    [MOSS_ERROR_CODE.UNAVAILABLE]: '授权服务暂不可用（authority_unavailable），操作未执行，请稍后重试',
  };
  let message = failure.message || fallbackByCode[code] || 'MOSS 授权失败，操作未执行，请稍后重试';
  if (code === MOSS_ERROR_CODE.STALE && /Leader\s*模式禁止工具调用/.test(message)) message = fallbackByCode[code];
  if (typeof HarnessErrorCtor === 'function') return new HarnessErrorCtor(message, code, { cause: failure });
  const error = new Error(message, { cause: failure });
  error.name = 'HarnessError';
  error.code = code;
  error.nonPolicy = true;
  error.retryable = failure.retryable ?? true;
  return error;
}
