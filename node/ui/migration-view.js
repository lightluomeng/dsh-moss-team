import { h, formatTime, formatBytes } from './view.js';
import { migrationErrorMessage } from './migration-client.js';

const ROLE_BADGE = Object.freeze({
  legacy_tasks: '旧任务数据',
  legacy_meta: '旧板元数据',
  legacy_archived: '旧归档任务',
  legacy_backup: '已确认旧板备份',
});

function cx(...values) {
  return values.filter(Boolean).join(' ');
}

function button({ label, className = '', ...attrs }) {
  return h('button', { type: 'button', className: cx('moss-button', className), ...attrs }, label);
}

function errorBox(error, attrs = {}) {
  if (!error) return null;
  return h('div', { className: 'moss-inline-error', role: 'alert', 'data-moss-error-code': error.code, ...attrs },
    h('span', null, migrationErrorMessage(error)));
}

function renderPromptActions(state, status, actions) {
  const prompt = state.prompt;
  const sent = status.state.sent === true;
  const failed = prompt.error || (status.state.failed ? status.state.lastFailure : null);
  let sendLabel = '发送提示给 leader';
  let sendAttr = { 'data-moss-migration-send': true };
  if (prompt.pending) {
    sendLabel = '发送中…';
  } else if (failed) {
    sendLabel = '重试发送';
    sendAttr = { 'data-moss-migration-retry-send': true };
  } else if (sent) {
    sendLabel = '重新发送提示';
    sendAttr = { 'data-moss-migration-resend': true };
  }
  return [
    button({
      label: sendLabel,
      className: 'moss-button-primary',
      ...sendAttr,
      disabled: prompt.pending || state.delete.pending || state.scanning,
      title: '仅将模板文本排队发送给 leader；不会执行工具、导入旧数据或修改任务板',
      onClick: () => actions.sendPrompt?.(),
    }),
    button({
      label: '删除旧格式产物',
      'data-moss-migration-delete': true,
      disabled: prompt.pending || state.delete.pending || state.scanning || !status.confirmation,
      title: status.confirmation ? '打开确认清单；需再次确认后才会删除允许的旧格式文件' : '当前无法取得一次性确认凭据，请刷新后重试',
      onClick: () => actions.openDeleteDialog?.(),
    }),
  ];
}

function renderPromptResult(state, status) {
  const sent = status.state.sent === true;
  const localError = state.prompt.error;
  const persistedFailure = status.state.failed ? status.state.lastFailure : null;
  const failure = localError || persistedFailure;
  return [
    failure ? h('div', { className: 'moss-banner moss-banner-error', role: 'alert', 'data-moss-migration-prompt-failed': failure.code },
      h('span', null, `提示未确认送达：${migrationErrorMessage(failure)}${failure.retryable === false ? '' : '，可重试'}`),
      failure.code ? h('span', { className: 'moss-chip' }, failure.code) : null) : null,
    sent ? h('div', { className: 'moss-banner moss-banner-ok', role: 'status', 'data-moss-migration-sent': true },
      h('span', null, `已发送给 leader（仅用户确认的文本提示，不自动导入或改板）${status.state.sentAtMs ? ` · ${formatTime(status.state.sentAtMs)}` : ''}`)) : null,
    state.prompt.receipt?.auditSinkFailed ? h('div', { className: 'moss-banner moss-banner-warn', role: 'status', 'data-moss-migration-audit-warning': true },
      h('span', null, '提示已被宿主接受，但本地审计回执写入失败；请留意本地状态目录。')) : null,
  ];
}

function renderDeleteReceipt(state, actions) {
  const receipt = state.delete.receipt;
  if (!receipt || receipt.ok) return null;
  return h('section', { className: 'moss-banner moss-banner-error', role: 'alert', 'data-moss-migration-delete-result': receipt.partial ? 'partial' : 'failed' },
    h('div', { className: 'moss-migration-result-body' },
      h('strong', null, receipt.partial ? '部分旧格式文件未删除' : '旧格式文件删除失败'),
      receipt.deleted.length > 0 ? h('div', { 'data-moss-migration-deleted': true }, `已删除：${receipt.deleted.join('、')}`) : null,
      receipt.failed.length > 0 ? h('ul', { className: 'moss-migration-failed-list' }, receipt.failed.map(entry => h('li', {
        'data-moss-migration-failed': entry.path,
        'data-moss-migration-failed-code': entry.code,
      }, `${entry.path}：${migrationErrorMessage(entry)}${entry.retryable ? '（可重试）' : ''}`))) : null,
      receipt.remaining.length > 0 ? h('div', { 'data-moss-migration-remaining': true },
        `未删清单：${receipt.remaining.map(item => `${item.path}（${item.label}，${formatBytes(item.sizeBytes)}）`).join('；')}`) : null,
      receipt.auditSinkFailed || receipt.statePersistFailed ? h('div', { className: 'moss-chip moss-chip-danger', 'data-moss-migration-delete-audit-warning': true }, '部分删除已执行，但本地审计或状态回执写入失败；请刷新核对') : null,
      !receipt.ok ? button({
        label: '重新确认删除',
        'data-moss-migration-delete-retry': true,
        disabled: state.delete.pending || state.prompt.pending || state.scanning,
        onClick: () => actions.openDeleteDialog?.(),
      }) : null));
}

function renderConfirmDialog(state, actions) {
  const dialog = state.delete.dialog;
  if (!dialog) return null;
  const pending = state.delete.pending;
  const retry = Boolean(state.delete.failedCommand);
  return h('div', { className: 'moss-dialog-layer', role: 'dialog', 'aria-modal': 'true', 'aria-label': '确认删除旧格式产物', 'data-moss-migration-dialog': true },
    h('div', { className: 'moss-dialog-scrim', onClick: () => { if (!pending) actions.cancelDelete?.(); } }),
    h('div', { className: 'moss-dialog moss-migration-dialog' },
      h('div', { className: 'moss-dialog-header' },
        h('h3', { className: 'moss-dialog-title' }, '确认删除旧格式产物'),
        button({ label: '×', className: 'moss-dialog-close', 'aria-label': '取消', 'data-moss-migration-cancel': 'close', disabled: pending, onClick: () => actions.cancelDelete?.() })),
      h('div', { className: 'moss-dialog-body' },
        h('div', { className: 'moss-dialog-confirm' }, '以下旧格式文件将被永久删除；不会删除新 SQLite/WAL/SHM、新任务板、state/config/roster/log、附件、材料、任务产物或其他用户文件。不会自动备份或回滚。'),
        h('ul', { className: 'moss-migration-confirm-list', 'data-moss-migration-confirm-list': true },
          dialog.items.map(item => h('li', {
            'data-moss-migration-confirm-item': item.path,
            'data-moss-migration-confirm-role': item.role,
            'data-moss-migration-confirm-size': String(item.sizeBytes),
          },
          h('span', { className: 'moss-config-label' }, item.path),
          h('span', { className: 'moss-chip' }, `${ROLE_BADGE[item.role] ?? item.label} · ${item.format}`),
          h('span', { className: 'moss-muted' }, formatBytes(item.sizeBytes))))),
        h('div', { className: 'moss-muted', 'data-moss-migration-confirm-expiry': String(dialog.expiresAtMs) }, `此确认仅对当前清单快照有效，并于 ${formatTime(dialog.expiresAtMs)} 前一次性使用；过期、清单变化或重复提交都会被服务端拒绝。`),
        errorBox(state.delete.error, { 'data-moss-migration-delete-error': state.delete.error?.code ?? true })),
      h('div', { className: 'moss-dialog-actions' },
        button({ label: '取消', 'data-moss-migration-cancel': 'button', disabled: pending, onClick: () => actions.cancelDelete?.() }),
        button({ label: pending ? '删除中…' : retry ? '重试确认删除' : '确认删除旧格式产物', className: 'moss-button-danger', 'data-moss-migration-confirm-delete': true, disabled: pending, onClick: () => actions.confirmDelete?.() }))));
}

function renderUnavailable(state, actions) {
  if (!state.error) return null;
  return h('div', { className: 'moss-console-card moss-migration-unavailable', role: 'alert', 'data-moss-migration-unavailable': state.error.code },
    h('h3', { className: 'moss-console-card-title' }, '旧格式产物迁移提示'),
    h('div', { className: 'moss-inline-error' },
      h('span', null, `${migrationErrorMessage(state.error)}${state.phase === 'error' ? '' : '；当前显示上次读取的检测结果'}`),
      button({ label: '刷新检测', 'data-moss-migration-refresh': true, disabled: state.scanning, onClick: () => actions.refresh?.() })));
}

function renderDone(state) {
  const receipt = state.delete.receipt;
  if (!receipt || !receipt.ok || state.status?.detected) return null;
  return h('div', { className: 'moss-banner moss-banner-ok', role: 'status', 'data-moss-migration-done': true },
    h('span', null, `旧格式产物已清理（${receipt.deleted.length + receipt.alreadyAbsent.length} 项）；仅删除允许的旧格式文件，未导入任何旧数据。`));
}

export function renderMigrationView(state, actions = {}) {
  const status = state.status;
  const banner = status?.detected ? h('section', {
    className: 'moss-console-card moss-migration-card',
    'data-moss-migration-banner': true,
    'data-moss-migration-count': status.countKnown ? String(status.unfinishedCount) : 'unknown',
    'data-moss-migration-corrupt': status.corrupt ? 'true' : 'false',
  },
  h('div', { className: 'moss-console-card-head' },
    h('div', { className: 'moss-console-card-title-group' },
      h('h3', { className: 'moss-console-card-title' }, '发现旧格式任务数据'),
      h('span', { className: 'moss-chip' }, '只读检测'),
      h('span', { className: 'moss-chip' }, '不阻塞新任务板')),
    h('div', { className: 'moss-console-card-actions' }, renderPromptActions(state, status, actions))),
  h('div', { className: 'moss-banner moss-banner-warn', 'data-moss-migration-template': true }, h('span', null, status.promptText)),
  !status.countKnown || status.corrupt ? h('div', { className: 'moss-muted', 'data-moss-migration-unknown-count': true }, '旧文件可能损坏或无法解析，无法统计未完成任务数量；不会猜测或编造数量。') : null,
  h('div', { className: 'moss-muted' }, '建议由 leader 使用现有任务工具重新创建未完成任务。旧数据不会被自动导入、改名、覆盖或双写；确认删除前旧文件保持原样。'),
  renderPromptResult(state, status),
  errorBox(state.delete.error, { 'data-moss-migration-delete-banner-error': state.delete.error?.code ?? true }),
  renderDeleteReceipt(state, actions),
  state.error ? renderUnavailable(state, actions) : null,
  renderConfirmDialog(state, actions)) : null;
  const done = renderDone(state);
  if (!banner && !done) return h('div', { className: 'moss-panel moss-console moss-migration-panel', 'data-moss-migration': true, 'data-moss-team': state.teamId },
    renderUnavailable(state, actions));
  return h('div', { className: 'moss-panel moss-console moss-migration-panel', 'data-moss-migration': true, 'data-moss-team': state.teamId, 'data-moss-migration-phase': state.phase },
    h('div', { className: 'moss-header moss-console-header' },
      h('div', { className: 'moss-header-title' },
        h('span', { className: 'moss-title' }, '旧格式产物'),
        h('span', { className: 'moss-chip', 'data-moss-migration-team': state.teamId }, state.teamId)),
      h('div', { className: 'moss-header-actions' },
        button({ label: state.scanning ? '读取中…' : '刷新检测', 'data-moss-migration-refresh': true, disabled: state.scanning || state.delete.pending || state.prompt.pending, onClick: () => actions.refresh?.() }))),
    done,
    banner);
}

export const MIGRATION_VIEW = Object.freeze({ renderMigrationView, ROLE_BADGE });
