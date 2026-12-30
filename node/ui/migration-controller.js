import { MigrationUiError, toMigrationError, migrationErrorMessage } from './migration-client.js';

const TEAM_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

function validTeamId(value) {
  return typeof value === 'string' && TEAM_RE.test(value) && value !== '.' && value !== '..'
    && !value.startsWith('.') && !value.endsWith('.') && !value.includes('..');
}

function initialPrompt() {
  return { pending: false, error: null, receipt: null, failedCommand: null };
}

function initialDelete() {
  return { dialog: null, pending: false, error: null, receipt: null, failedCommand: null };
}

function copyItems(items) {
  return items.map(item => ({ ...item }));
}

export function createMigrationController({ teamId, client = null, now = () => Date.now(), generateId = undefined } = {}) {
  const idGenerator = generateId ?? (() => globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const state = {
    teamId,
    available: Boolean(client && typeof client.getStatus === 'function' && typeof client.sendPrompt === 'function' && typeof client.deleteLegacy === 'function'),
    phase: 'idle',
    scanning: false,
    status: null,
    error: null,
    prompt: initialPrompt(),
    delete: initialDelete(),
  };
  const listeners = new Set();
  let scanSeq = 0;
  let promptFlight = null;
  let deleteFlight = null;

  const emit = () => {
    for (const listener of [...listeners]) {
      try { listener(state); } catch { /* listener isolation */ }
    }
  };

  const newCommandId = () => {
    const raw = String(idGenerator() ?? '').replace(/[^A-Za-z0-9_.:-]/g, '-');
    const safe = raw.replace(/^[-.:]+/, '').slice(0, 100);
    return `ui-${safe || Date.now().toString(36)}`;
  };

  const markLocallyDeleted = () => {
    if (!state.status) return;
    state.status = {
      ...state.status,
      detected: false,
      corrupt: false,
      countKnown: false,
      unfinishedCount: null,
      promptText: null,
      promptHash: null,
      items: [],
      scanRevision: null,
      confirmation: null,
      state: { promptedAtMs: null, sentAtMs: null, sent: false, failed: false, lastFailure: null, promptHash: null, deliveryId: null },
    };
  };

  const refresh = async () => {
    if (!state.available) {
      state.error = new MigrationUiError('migration_unavailable', { retryable: false });
      state.phase = 'error';
      emit();
      return false;
    }
    const seq = ++scanSeq;
    state.scanning = true;
    emit();
    try {
      const status = await client.getStatus();
      if (seq !== scanSeq) return false;
      state.status = status;
      state.phase = 'ready';
      state.error = null;
      state.scanning = false;
      state.delete.dialog = null;
      state.delete.failedCommand = null;
      if (status.detected) {
        if (status.state.sent && !status.state.failed) {
          state.prompt.error = null;
          state.prompt.failedCommand = null;
        }
      } else {
        state.prompt.error = null;
        state.prompt.failedCommand = null;
        state.delete.error = null;
      }
      emit();
      return true;
    } catch (error) {
      if (seq !== scanSeq) return false;
      state.scanning = false;
      state.error = toMigrationError(error);
      if (!state.status) state.phase = 'error';
      emit();
      return false;
    }
  };

  const sendPrompt = async () => {
    if (promptFlight) return promptFlight;
    if (!state.available) {
      state.prompt.error = new MigrationUiError('migration_unavailable', { retryable: false });
      emit();
      return null;
    }
    if (!state.status || !state.status.detected) {
      state.prompt.error = new MigrationUiError('no_legacy_board', { retryable: false });
      emit();
      return null;
    }
    if (state.delete.pending) return null;
    const failed = state.prompt.failedCommand;
    const resend = failed ? failed.resend : state.status.state.sent === true;
    const commandId = failed ? failed.id : newCommandId();
    state.prompt.pending = true;
    state.prompt.error = null;
    emit();
    promptFlight = (async () => {
      try {
        const receipt = await client.sendPrompt({ confirmed: true, commandId, resend });
        state.prompt.receipt = receipt;
        state.prompt.error = null;
        state.prompt.failedCommand = null;
        state.prompt.pending = false;
        await refresh();
        return receipt;
      } catch (error) {
        const failure = toMigrationError(error);
        state.prompt.pending = false;
        state.prompt.error = failure;
        state.prompt.failedCommand = (failure.retryable || failure.status >= 500) ? { id: commandId, resend } : null;
        emit();
        return null;
      } finally {
        promptFlight = null;
      }
    })();
    return promptFlight;
  };

  const openDeleteDialog = () => {
    if (deleteFlight || state.delete.pending || state.prompt.pending || state.scanning) return false;
    if (!state.status || !state.status.detected || state.status.items.length === 0) {
      state.delete.error = new MigrationUiError('no_legacy_board', { retryable: false });
      emit();
      return false;
    }
    const confirmation = state.status.confirmation;
    if (!confirmation) {
      state.delete.error = new MigrationUiError('confirmation_unavailable', { retryable: true });
      emit();
      return false;
    }
    if (now() >= confirmation.expiresAtMs) {
      state.delete.error = new MigrationUiError('confirmation_expired', { retryable: true });
      emit();
      return false;
    }
    state.delete.dialog = {
      items: copyItems(state.status.items),
      token: confirmation.token,
      expiresAtMs: confirmation.expiresAtMs,
      openedAtMs: now(),
    };
    state.delete.error = null;
    state.delete.receipt = null;
    state.delete.failedCommand = null;
    emit();
    return true;
  };

  const cancelDelete = () => {
    if (deleteFlight || state.delete.pending || !state.delete.dialog) return false;
    state.delete.dialog = null;
    state.delete.error = null;
    state.delete.failedCommand = null;
    emit();
    return true;
  };

  const confirmDelete = async () => {
    if (deleteFlight) return deleteFlight;
    const dialog = state.delete.dialog;
    if (!dialog) {
      state.delete.error = new MigrationUiError('confirm_required', { retryable: false });
      emit();
      return null;
    }
    if (state.prompt.pending) return null;
    const failed = state.delete.failedCommand;
    const commandId = failed && failed.token === dialog.token ? failed.id : newCommandId();
    state.delete.pending = true;
    state.delete.error = null;
    emit();
    deleteFlight = (async () => {
      try {
        const receipt = await client.deleteLegacy({ confirmed: true, commandId, confirmationToken: dialog.token });
        state.delete.receipt = receipt;
        state.delete.failedCommand = null;
        state.delete.pending = false;
        state.delete.dialog = null;
        if (receipt.ok) {
          state.delete.error = null;
          markLocallyDeleted();
        } else {
          state.delete.error = new MigrationUiError(receipt.partial ? 'delete_partial' : 'delete_failed', { retryable: true });
        }
        await refresh();
        if (!receipt.ok && !state.delete.error) state.delete.error = new MigrationUiError(receipt.partial ? 'delete_partial' : 'delete_failed', { retryable: true });
        emit();
        return receipt;
      } catch (error) {
        const failure = toMigrationError(error);
        state.delete.pending = false;
        state.delete.error = failure;
        const tokenProblem = ['confirmation_stale', 'confirmation_expired', 'confirmation_replayed', 'confirmation_invalid'].includes(failure.code);
        if (tokenProblem || failure.code === 'command_id_conflict') {
          state.delete.dialog = null;
          state.delete.failedCommand = null;
          await refresh();
        } else if (failure.retryable || failure.status >= 500) {
          state.delete.failedCommand = { id: commandId, token: dialog.token };
          emit();
        } else {
          state.delete.failedCommand = null;
          emit();
        }
        return null;
      } finally {
        deleteFlight = null;
      }
    })();
    return deleteFlight;
  };

  const getState = () => state;
  const subscribe = listener => {
    if (typeof listener !== 'function') return () => {};
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  const dispose = () => {
    listeners.clear();
    scanSeq += 1;
  };
  const actions = { refresh, sendPrompt, openDeleteDialog, cancelDelete, confirmDelete };
  return { getState, subscribe, actions, refresh, sendPrompt, openDeleteDialog, cancelDelete, confirmDelete, dispose };
}

export const MIGRATION_CONTROLLER = Object.freeze({ createMigrationController, migrationErrorMessage });
