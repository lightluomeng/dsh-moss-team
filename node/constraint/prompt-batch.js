import { AsyncLocalStorage } from 'node:async_hooks';

const promptBatchStore = new AsyncLocalStorage();
let flushHandler = null;
let deliveredHook = null;

export function setConstraintPromptBatchFlush(handler) {
  flushHandler = typeof handler === 'function' ? handler : null;
}

export function setConstraintPromptDeliveredHook(handler) {
  deliveredHook = typeof handler === 'function' ? handler : null;
}

export function noteConstraintPromptDelivered(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) return;
  try { deliveredHook?.(sessionId); } catch { /* hook is advisory */ }
}

export function enqueueConstraintPrompt(item) {
  const batch = promptBatchStore.getStore();
  if (!batch) return false;
  batch.items.push(item);
  return true;
}

export async function withConstraintPromptBatch(fn) {
  const batch = { items: [] };
  let result;
  try {
    result = await promptBatchStore.run(batch, fn);
  } finally {
    if (batch.items.length > 0 && flushHandler) {
      try { await flushHandler(batch.items); } catch { /* delivery failures surface through the delivery channel warnings */ }
    }
  }
  return result;
}
