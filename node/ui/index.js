export { UiError, uiError, toUiError, uiErrorMessage, isAbortError, isRetryableError } from './errors.js';
export {
  UI_DTO,
  mapTaskCard,
  normalizeSnapshot,
  mapLegacySummary,
  mapLegacyList,
  normalizeEventsPage,
  mapAttachmentItem,
  mapAttachmentPage,
  mapCommentsPage,
  normalizeContentRead,
  normalizeDetail,
  normalizeDiscussionRead,
  normalizeEventStream
} from './dto.js';
export {
  ACTIONS,
  UI_READ_TOOLS,
  UI_WRITE_TOOLS,
  buildToolAction,
  isAllowedUiTool,
  canonicalPayload,
  normalizeTagInput
} from './actions.js';
export { createBrowserUiTransport } from './transport.js';
export { WORDMARK_LABELS, MOSS_GLYPH_PATH_D, wordmarkFor, glyphLayers, renderLeaderGlyph, renderWordmark, LEADER_MODE_VISUALS_CSS } from './leader-mode-visuals.js';
export { createBrowserSettingsClient } from './settings-client.js';
export { createTaskPanelController, UI_DIALOG_DEFINITIONS } from './controller.js';
export { UI_SELECTORS, selectBoardRows, selectEventItems, selectDetailCounts, isActiveCard, cardMatchesView, activityMatches, focusMatches } from './selectors.js';
export { UI_VIEW, renderPanel, h, text, formatTime, formatBytes, kindLabel } from './view.js';
export { UI_DOM, mountTaskPanel, mountConsole, CONSOLE_DOM } from './dom.js';
export { UI_STYLES, PANEL_CSS, CONSOLE_CSS, CONSOLE_STYLES } from './styles.js';
export { MigrationUiError, toMigrationError, migrationErrorMessage, normalizeMigrationStatus, normalizeMigrationPromptResult, normalizeMigrationDeleteReceipt, createBrowserMigrationClient, MIGRATION_CLIENT_CONTRACT } from './migration-client.js';
export { createMigrationController, MIGRATION_CONTROLLER } from './migration-controller.js';
export { renderMigrationView, MIGRATION_VIEW } from './migration-view.js';
export { mountMigrationPanel, MIGRATION_CSS, MIGRATION_DOM } from './migration-dom.js';
export { OpsError, toOpsError, createBrowserOpsClient, normalizeOpsHealth, normalizeOpsInventory, normalizeOpsRecovery, normalizeOpsBackupSummary, normalizeOpsBackups, normalizeOpsExportJob, normalizeOpsExports, normalizeOpsVerifyResult, normalizeOpsRestorePreview, normalizeOpsRestoreResult, normalizeOpsCleanupResult, normalizeOpsBackupCreateResult, normalizeOpsExportCreateResult, OPS_CONTRACT } from './ops-client.js';
export { createOpsController, OPS_CONTROLLER } from './ops-controller.js';
export { normalizeLeaderMode } from './console-dto.js';
export { normalizeWorkspaceConfig, normalizeModelPolicy, normalizeCommander, normalizeCoop, normalizeRuntimeSummary, normalizeCollaboration, normalizeAuditDiagnostics, normalizeAuditPage, normalizeAuditQueryItem, normalizeSaveAck, CONSOLE_CONTRACT } from './console-dto.js';
export { createWorkspaceConsoleController, CONSOLE_CONTROLLER } from './console-controller.js';
export { renderConsole, CONSOLE_VIEW } from './console-view.js';

import { createBrowserUiTransport } from './transport.js';
import { createBrowserSettingsClient } from './settings-client.js';
import { createTaskPanelController } from './controller.js';
import { mountTaskPanel } from './dom.js';
import { createBrowserOpsClient } from './ops-client.js';
import { createWorkspaceConsoleController } from './console-controller.js';
import { mountConsole } from './dom.js';
import { createBrowserMigrationClient } from './migration-client.js';
import { createMigrationController } from './migration-controller.js';
import { mountMigrationPanel } from './migration-dom.js';

export function createTaskPanel({ teamId, fetchImpl = globalThis.fetch, basePath = '/moss-team/client', tools = undefined, attachments = null, onOpenAttachment = undefined, waitMs = 25000, limit = 64, retryBaseMs = 250, retryMaxMs = 10000, jitterRatio = 0.2, autoRefreshOnWrite = true } = {}) {
  const transport = createBrowserUiTransport({ teamId, fetchImpl, basePath });
  const controller = createTaskPanelController({
    events: transport.events,
    tools: tools === undefined ? transport.tools : tools,
    attachments,
    waitMs,
    limit,
    retryBaseMs,
    retryMaxMs,
    jitterRatio,
    autoRefreshOnWrite
  });
  return {
    transport,
    controller,
    mount(container, options = {}) {
      return mountTaskPanel(container, controller, { onOpenAttachment, ...options });
    }
  };
}

export function createMigrationPanel({ teamId, fetchImpl = globalThis.fetch, basePath = '/moss-team/client/migration', client = undefined, now = undefined, generateId = undefined } = {}) {
  const migrationClient = client !== undefined ? client : createBrowserMigrationClient({ teamId, fetchImpl, basePath });
  const controller = createMigrationController({
    teamId,
    client: migrationClient,
    ...(now ? { now } : {}),
    ...(generateId ? { generateId } : {}),
  });
  return {
    client: migrationClient,
    controller,
    mount(container, options = {}) {
      return mountMigrationPanel(container, controller, options);
    },
  };
}

export function createWorkspaceConsole({ teamId, fetchImpl = globalThis.fetch, basePath = '/moss-team/client/ops', opsClient = undefined, settings = undefined, settingsClient = undefined, collaboration = null, audit = null, copyText = undefined, onRestored = undefined, now = undefined, generateId = undefined } = {}) {
  const client = opsClient !== undefined ? opsClient : createBrowserOpsClient({ teamId, fetchImpl, basePath });
  const resolvedSettings = settings !== undefined ? settings : (settingsClient !== undefined ? settingsClient : createBrowserSettingsClient({ teamId, fetchImpl }));
  const controller = createWorkspaceConsoleController({
    teamId,
    settings: resolvedSettings,
    collaboration,
    audit,
    ops: client,
    copyText,
    onRestored,
    ...(now ? { now } : {}),
    ...(generateId ? { generateId } : {})
  });
  return {
    opsClient: client,
    settingsClient: resolvedSettings,
    controller,
    mount(container, options = {}) {
      return mountConsole(container, controller, options);
    }
  };
}
