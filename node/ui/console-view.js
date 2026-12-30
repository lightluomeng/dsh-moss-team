import { uiErrorMessage } from './errors.js';
import { h, formatTime, formatBytes } from './view.js';

const SECTION_LABEL = Object.freeze({ settings: '设置', collaboration: '协同', ops: '运维', audit: '审计与约束' });
const SECTIONS = ['settings', 'collaboration', 'ops', 'audit'];
const STATUS_LABEL = Object.freeze({ ready: '就绪', 'degraded-materials': '材料降级', unhealthy: '不可用', unknown: '未知' });
const EXPORT_STATE_LABEL = Object.freeze({ queued: '排队中', running: '运行中', completed: '已完成', failed: '失败', dead_letter: '死信' });
const COOP_LABEL = Object.freeze({ on: '已开启', off: '已关闭', expired: '已到期', disabled: '已关闭' });
const AUDIT_KIND_LABEL = Object.freeze({ '': '全部', domain: '领域事实', discussion: '讨论事实', finding: '规则命中', not_evaluated: '未评估' });

function cx(...values) {
  return values.filter(Boolean).join(' ');
}

function button({ className = '', label, onClick, ...attrs }, ...children) {
  return h('button', { type: 'button', className: cx('moss-button', className), onClick, ...attrs }, label === undefined ? children : label);
}

function executedLabel(error) {
  if (error?.executed === true) return '服务端确认已执行（executed:true）';
  if (error?.executed === false) return '服务端确认未执行（executed:false）';
  return '执行状态未知，请先核对列表与健康状态';
}

function errorBanner(error, attrs = {}) {
  if (!error) return null;
  return h('div', { className: 'moss-banner moss-banner-error', role: 'alert', 'data-moss-error-code': error.code, ...attrs },
    h('span', null, uiErrorMessage(error)),
    error.executed !== undefined ? h('span', { className: 'moss-chip moss-chip-danger', 'data-moss-error-executed': String(error.executed) }, executedLabel(error)) : null);
}

function card(attrs, title, actions, ...children) {
  return h('section', { className: 'moss-console-card', ...attrs },
    h('div', { className: 'moss-console-card-head' },
      h('h3', { className: 'moss-console-card-title' }, title),
      actions ? h('div', { className: 'moss-console-card-actions' }, actions) : null),
    children);
}

function renderConsoleHeader(state, actions) {
  return h('div', { className: 'moss-header moss-console-header' },
    h('div', { className: 'moss-header-title' },
      h('span', { className: 'moss-title' }, '团队控制台'),
      h('span', { className: 'moss-chip', 'data-moss-console-team': state.teamId }, state.teamId)),
    h('div', { className: 'moss-header-actions' },
      button({ label: '刷新', title: '重新读取当前页状态', 'data-moss-console-refresh': true, onClick: () => actions.refreshCurrent?.() })),
    h('div', { className: 'moss-console-tabs', role: 'tablist', 'aria-label': '控制台分区' },
      SECTIONS.map((section) => h('button', {
        type: 'button',
        role: 'tab',
        className: cx('moss-button moss-console-tab', state.section === section && 'is-active'),
        'data-moss-console-tab': section,
        'aria-selected': state.section === section ? 'true' : 'false',
        onClick: () => actions.setSection?.(section)
      }, SECTION_LABEL[section])))
  );
}

function configField(field, state, actions) {
  const draft = state.settings.configDraft;
  const config = state.settings.config;
  const value = draft.values[field.key];
  const dirty = Object.prototype.hasOwnProperty.call(draft.values, field.key) && value !== (field.type === 'boolean' ? field.value === true : field.type === 'number' ? String(field.value ?? '') : field.type === 'json' ? JSON.stringify(field.value ?? null, null, 2) : String(field.value ?? ''));
  const disabled = config.readOnly || field.readOnly || draft.pending;
  const id = `moss-config-${field.key.replace(/[^A-Za-z0-9_-]/g, '-')}`;
  let control;
  const common = {
    id,
    'data-moss-config-field': field.key,
    disabled,
    'aria-label': field.label,
    'data-moss-focus-target': draft.focusField === field.key ? 'true' : undefined
  };
  if (field.type === 'boolean') {
    control = h('input', { ...common, type: 'checkbox', checked: value === true, onChange: (event) => actions.updateConfigValue?.(field.key, event?.target?.checked === true) });
  } else if (field.type === 'select') {
    control = h('select', { ...common, className: 'moss-input', value, onChange: (event) => actions.updateConfigValue?.(field.key, event?.target?.value ?? '') },
      field.options.map(([optionValue, label]) => h('option', { value: optionValue, selected: value === optionValue }, label)));
  } else if (field.type === 'textarea' || field.type === 'json') {
    control = h('textarea', { ...common, className: cx('moss-textarea', field.type === 'json' && 'moss-code-input'), rows: field.type === 'json' ? '4' : '3', value: typeof value === 'string' ? value : '', onInput: (event) => actions.updateConfigValue?.(field.key, event?.target?.value ?? '') });
  } else {
    control = h('input', { ...common, className: 'moss-input', type: field.type === 'number' ? 'number' : 'text', value: typeof value === 'string' ? value : String(value ?? ''), onInput: (event) => actions.updateConfigValue?.(field.key, event?.target?.value ?? '') });
  }
  const fieldError = draft.fieldErrors[field.key];
  return h('div', {
    className: cx('moss-field moss-config-field', dirty && 'is-dirty', fieldError && 'has-error'),
    'data-moss-config-field-wrap': field.key,
    'data-moss-config-dirty': dirty ? 'true' : undefined,
    'data-moss-config-readonly': disabled ? 'true' : undefined
  },
  h('div', { className: 'moss-config-label-row' },
    h('label', { htmlFor: id, className: 'moss-field-label' }, field.label, field.required ? ' *' : ''),
    field.readOnly ? h('span', { className: 'moss-chip' }, '只读') : null,
    field.restartRequired ? h('span', { className: 'moss-chip' }, '需重启') : null,
    dirty ? h('span', { className: 'moss-chip moss-chip-focus', 'data-moss-config-dirty-chip': field.key }, '已修改') : null,
    h('button', { type: 'button', className: 'moss-link-button', 'data-moss-config-copy': field.key, disabled: draft.pending, onClick: () => actions.copyConfigValue?.(field.key) }, draft.copiedKey === field.key ? '已复制' : '复制值')),
  control,
  field.help ? h('div', { className: 'moss-muted' }, field.help) : null,
  fieldError ? h('div', { className: 'moss-inline-error', 'data-moss-config-field-error': field.key, role: 'alert' }, fieldError) : null);
}

function renderConfigCard(state, actions) {
  const config = state.settings.config;
  const draft = state.settings.configDraft;
  const loadError = state.settings.errors.config;
  const actionsNode = [
    config ? h('span', { className: 'moss-chip', 'data-moss-config-revision': String(config.revision) }, `revision ${config.revision}`) : null,
    config ? button({ label: draft.pending ? '保存中…' : '保存配置', className: 'moss-button-primary', 'data-moss-config-save': true, disabled: config.readOnly || draft.pending, onClick: () => actions.saveConfig?.() }) : null,
    config ? button({ label: '重置草稿', 'data-moss-config-reset': true, disabled: draft.pending, onClick: () => actions.resetConfigDraft?.() }) : null
  ];
  const dirtyKeys = config ? config.fields.filter((field) => {
    const value = draft.values[field.key];
    return value !== (field.type === 'boolean' ? field.value === true : field.type === 'number' ? String(field.value ?? '') : field.type === 'json' ? JSON.stringify(field.value ?? null, null, 2) : String(field.value ?? ''));
  }).map((field) => field.key) : [];
  return card({ 'data-moss-settings-config': true }, '工作流与团队配置',
    h('div', { className: 'moss-console-card-actions' }, actionsNode),
    loadError ? h('div', { className: 'moss-inline-error', 'data-moss-config-load-error': loadError.code, role: 'alert' },
      `${uiErrorMessage(loadError)}`,
      button({ label: '重试加载', className: 'moss-link-button', 'data-moss-config-reload': true, onClick: () => actions.loadConfig?.() })) : null,
    !config && state.settings.phase === 'loading' ? h('div', { className: 'moss-muted' }, '正在读取配置…') : null,
    config ? [
      h('div', { className: 'moss-config-meta' },
        h('span', { className: 'moss-chip', 'data-moss-config-source': true }, `来源：${config.source}`),
        h('span', { className: 'moss-chip', 'data-moss-config-dirty-count': String(dirtyKeys.length) }, `未保存 ${dirtyKeys.length} 项`),
        config.readOnly ? h('span', { className: 'moss-chip moss-chip-danger', 'data-moss-config-readonly-banner': true }, '只读配置，不能保存') : null),
      draft.reloadRequired ? h('div', { className: 'moss-banner moss-banner-warn', 'data-moss-config-conflict': draft.error?.code ?? 'revision_conflict', role: 'alert' },
        h('span', null, '配置版本冲突或权限已变化，当前草稿已保留；请重新载入服务端最新 revision 后再编辑。'),
        button({ label: '重新载入', className: 'moss-link-button', 'data-moss-config-reload': true, onClick: () => actions.loadConfig?.() })) : null,
      !draft.reloadRequired && draft.error ? h('div', { className: 'moss-inline-error', 'data-moss-config-error': draft.error.code, role: 'alert' },
        uiErrorMessage(draft.error),
        Object.keys(draft.fieldErrors).length > 0 ? h('span', { className: 'moss-config-error-links' }, Object.keys(draft.fieldErrors).map((key) => h('button', { type: 'button', className: 'moss-link-button', 'data-moss-config-error-link': key, onClick: () => actions.focusConfigField?.(key) }, `定位 ${key}`))) : null) : null,
      draft.noop ? h('div', { className: 'moss-banner moss-banner-info', 'data-moss-config-noop': true, role: 'status' }, '没有改动需要保存') : null,
      draft.receipt ? h('div', { className: 'moss-banner moss-banner-ok', 'data-moss-config-receipt': true, role: 'status' },
        h('span', null, `已保存 revision ${draft.receipt.revision}（${draft.receipt.executed ? '已执行' : '幂等重放未重复写入'}）`),
        draft.receipt.restartRequired ? h('span', { className: 'moss-chip', 'data-moss-config-restart-hint': true }, `需重启/重新加载后生效：${draft.receipt.changedFields.join('、')}`) : null) : null,
      h('div', { className: 'moss-config-form', 'data-moss-settings-config-form': true },
        config.fields.map((field) => configField(field, state, actions)))
    ] : null
  );
}

function renderModelCard(state, actions) {
  const policy = state.settings.modelPolicy;
  const draft = state.settings.modelDraft;
  const loadError = state.settings.errors.modelPolicy;
  return card({ 'data-moss-settings-model-policy': true }, '团队模型策略',
    h('div', { className: 'moss-console-card-actions' },
      policy ? h('span', { className: 'moss-chip', 'data-moss-model-revision': String(policy.revision) }, `revision ${policy.revision}`) : null,
      policy ? button({ label: draft.pending ? '保存中…' : '保存模型策略', className: 'moss-button-primary', 'data-moss-model-save': true, disabled: policy.readOnly || draft.pending, onClick: () => actions.saveModelPolicy?.() }) : null,
      policy ? button({ label: '重置草稿', 'data-moss-model-reset': true, disabled: draft.pending, onClick: () => actions.resetModelDraft?.() }) : null),
    loadError ? h('div', { className: 'moss-inline-error', 'data-moss-model-load-error': loadError.code, role: 'alert' }, uiErrorMessage(loadError),
      button({ label: '重试', className: 'moss-link-button', 'data-moss-model-reload': true, onClick: () => actions.loadModelPolicy?.() })) : null,
    !policy && state.settings.phase === 'loading' ? h('div', { className: 'moss-muted' }, '正在读取模型策略…') : null,
    policy ? [
      h('div', { className: 'moss-muted', 'data-moss-model-note': true }, '仅显示服务端提供的可用模型；不读取、不保存任何 API key 或凭据。'),
      policy.readOnly ? h('div', { className: 'moss-chip moss-chip-danger', 'data-moss-model-readonly': true }, '模型策略只读') : null,
      draft.error ? h('div', { className: 'moss-inline-error', 'data-moss-model-error': draft.error.code, role: 'alert' }, uiErrorMessage(draft.error)) : null,
      draft.noop ? h('div', { className: 'moss-banner moss-banner-info', 'data-moss-model-noop': true }, '没有改动需要保存') : null,
      draft.receipt ? h('div', { className: 'moss-banner moss-banner-ok', 'data-moss-model-receipt': true }, `模型策略已保存 revision ${draft.receipt.revision}`) : null,
      h('div', { className: 'moss-model-grid', 'data-moss-model-roles': true },
        h('div', { className: 'moss-model-role', 'data-moss-model-role': '__default__' },
          h('div', { className: 'moss-model-role-name' }, '团队默认模型'),
          h('select', {
            className: 'moss-input',
            'data-moss-model-default': '__default__',
            'aria-label': '团队默认模型',
            disabled: policy.readOnly || draft.pending,
            value: draft.defaultModel,
            onChange: (event) => actions.updateModelDefault?.('__default__', event?.target?.value ?? '')
          }, h('option', { value: '', selected: draft.defaultModel === '' }, '不指定（由角色/会话决定）'), policy.availableModels.map((model) => h('option', { value: model.id, selected: draft.defaultModel === model.id }, model.label)))),
        policy.roles.map((role) => {
          const roleDraft = draft.roles[role.role] ?? { defaultModel: '', allowedModels: [] };
          return h('div', { className: 'moss-model-role', 'data-moss-model-role': role.role },
            h('div', { className: 'moss-model-role-name' }, role.label),
            h('select', {
              className: 'moss-input',
              'data-moss-model-default': role.role,
              'aria-label': `${role.label} 默认模型`,
              disabled: policy.readOnly || draft.pending,
              value: roleDraft.defaultModel,
              onChange: (event) => actions.updateModelDefault?.(role.role, event?.target?.value ?? '')
            }, h('option', { value: '', selected: roleDraft.defaultModel === '' }, '跟随团队默认'), policy.availableModels.map((model) => h('option', { value: model.id, selected: roleDraft.defaultModel === model.id }, model.label))),
            h('div', { className: 'moss-model-allowed' },
              policy.availableModels.map((model) => h('label', { className: 'moss-model-check' },
                h('input', {
                  type: 'checkbox',
                  'data-moss-model-allowed': `${role.role}:${model.id}`,
                  checked: roleDraft.allowedModels.includes(model.id),
                  disabled: policy.readOnly || draft.pending,
                  onChange: () => actions.toggleModelAllowed?.(role.role, model.id)
                }),
                model.label))));
        }))
    ] : null
  );
}

const LEADER_MODE_META = Object.freeze({
  normal: Object.freeze({ label: '普通', desc: '不额外收窄工具面；由 leader 自行决定亲自处理或与成员协作。' }),
  commander: Object.freeze({ label: '指挥官', desc: '只做任务板指挥（分派、验收、评论、收口）；执行与调研交给成员；仅白名单工具可用，run_code 被拒绝。' }),
  hero: Object.freeze({ label: '英雄', desc: '亲自处理所有事宜，任务板作为 leader 的记事本；成员协作工具被禁用，任务板 dmt_* 工具保留。' })
});

function renderLeaderModeCard(state, actions) {
  const settings = state.settings;
  const modeState = settings.leaderMode;
  const action = settings.leaderModeAction ?? { pending: false, error: null, receipt: null, failed: null };
  const loadError = settings.errors?.leaderMode ?? null;
  const pending = action.pending === true;
  const currentMode = modeState && modeState.valid ? modeState.mode : null;
  const buttons = modeState ? [
    ...(modeState.valid === false ? [h('div', { className: 'moss-inline-error', role: 'alert', 'data-moss-leader-mode-invalid': true }, 'Leader 模式状态异常，已停止修改；请刷新或重新绑定 leader 后重试。')] : []),
    h('div', { className: 'moss-leader-mode-options', role: 'radiogroup', 'aria-label': 'Leader 模式', 'data-moss-leader-mode-options': true },
      ...['normal', 'commander', 'hero'].map((mode) => button({
        label: LEADER_MODE_META[mode].label,
        className: currentMode === mode ? 'moss-button-primary' : 'moss-button',
        'data-moss-leader-mode-option': mode,
        'data-moss-leader-mode-selected': currentMode === mode ? 'true' : 'false',
        role: 'radio',
        'aria-checked': currentMode === mode ? 'true' : 'false',
        disabled: pending || modeState.readOnly || !modeState.valid,
        onClick: () => actions.setLeaderMode?.(mode)
      }))),
    h('div', { className: 'moss-muted', 'data-moss-leader-mode-description': currentMode ?? 'invalid' }, LEADER_MODE_META[currentMode ?? 'normal'].desc),
    h('div', { className: 'moss-chip-row' },
      h('span', { className: 'moss-chip', 'data-moss-leader-mode-effective': currentMode ?? 'invalid' }, `生效模式：${currentMode ? LEADER_MODE_META[currentMode].label : '无效'}`),
      h('span', { className: 'moss-chip' }, `revision ${modeState.revision}`),
      h('span', { className: 'moss-chip' }, `工具策略 revision ${modeState.toolPolicyRevision}`),
      h('span', { className: 'moss-chip' }, `更新于 ${formatTime(modeState.updatedAtMs)}`)),
    currentMode === 'commander' ? [
      h('div', { className: 'moss-chip-row', 'data-moss-leader-mode-whitelist': true },
        h('div', { className: 'moss-field-label' }, '指挥官当前白名单'),
        h('div', { className: 'moss-chip-row' }, ...((modeState.commander.effectiveWhitelist.length > 0 ? modeState.commander.effectiveWhitelist : ['（空）']).map((name) => h('span', { className: 'moss-chip', 'data-moss-leader-mode-whitelist-item': name }, name))))),
      h('label', { className: 'moss-field-label', htmlFor: 'moss-commander-whitelist' }, '指挥官工具白名单（每行一个；留空使用默认白名单）'),
      h('textarea', {
        id: 'moss-commander-whitelist', className: 'moss-textarea', rows: 4, 'data-moss-commander-whitelist': true,
        value: settings.commanderAction?.whitelistDraft ?? '', disabled: pending || modeState.readOnly,
        onInput: (event) => actions.updateCommanderWhitelist?.(event?.target?.value ?? '')
      })
    ] : [],
    currentMode === 'hero' ? h('div', { className: 'moss-chip-row', 'data-moss-leader-mode-blacklist': true },
      h('div', { className: 'moss-field-label' }, '英雄模式禁用工具（不套白名单；任务板工具保留）'),
      h('div', { className: 'moss-chip-row' }, ...(modeState.hero.toolBlacklist.length > 0 ? modeState.hero.toolBlacklist : ['（空）']).map((name) => h('span', { className: 'moss-chip moss-chip-danger', 'data-moss-leader-mode-blacklist-item': name }, name))),
      modeState.hero.fallbackToDefault ? h('span', { className: 'moss-chip moss-chip-warn', 'data-moss-leader-mode-blacklist-fallback': true }, '自定义禁用清单无效，已回落默认 5 项') : null) : [],
    action.receipt ? h('div', { className: 'moss-banner moss-banner-ok', role: 'status', 'data-moss-leader-mode-receipt': action.receipt.mode }, `已确认为${LEADER_MODE_META[action.receipt.mode]?.label ?? action.receipt.mode}模式（revision ${action.receipt.revision}）`) : null
  ] : [];
  return card({ 'data-moss-settings-leader-mode': true, 'data-moss-leader-mode-state': currentMode ?? (loadError ? 'error' : 'loading') }, 'Leader 模式（普通 / 指挥官 / 英雄）',
    modeState ? button({ label: pending ? '保存中…' : '刷新', className: 'moss-link-button', 'data-moss-leader-mode-reload': true, disabled: pending, onClick: () => actions.loadLeaderMode?.() }) : null,
    loadError ? h('div', { className: 'moss-inline-error', 'data-moss-leader-mode-load-error': loadError.code, role: 'alert' }, uiErrorMessage(loadError),
      button({ label: '重试', className: 'moss-link-button', 'data-moss-leader-mode-reload': true, onClick: () => actions.loadLeaderMode?.() })) : null,
    !modeState && !loadError ? h('div', { className: 'moss-muted', 'data-moss-leader-mode-loading': true }, '正在读取 Leader 模式…') : null,
    ...buttons,
    action.error ? h('div', { className: 'moss-inline-error', 'data-moss-leader-mode-error': action.error.code, role: 'alert' }, uiErrorMessage(action.error),
      action.error.retryable && action.failed ? button({ label: '重试', className: 'moss-link-button', 'data-moss-leader-mode-retry': true, disabled: pending, onClick: () => actions.setLeaderMode?.(action.failed.payload.mode) }) : null) : null);
}

function renderCommanderCard(state, actions) {
  const commander = state.settings.commander;
  const action = state.settings.commanderAction;
  const loadError = state.settings.errors.commander;
  return card({ 'data-moss-settings-commander': true }, '指挥官模式',
    commander ? button({
      label: action.pending ? '保存中…' : commander.enabled ? '关闭指挥官' : '开启指挥官',
      className: commander.enabled ? 'moss-button' : 'moss-button-primary',
      'data-moss-commander-toggle': true,
      'data-moss-commander-state': commander.enabled ? 'on' : 'off',
      'aria-pressed': commander.enabled ? 'true' : 'false',
      disabled: commander.readOnly || action.pending,
      onClick: () => actions.toggleCommander?.(!commander.enabled)
    }) : null,
    loadError ? h('div', { className: 'moss-inline-error', 'data-moss-commander-load-error': loadError.code },
      uiErrorMessage(loadError),
      button({ label: '重试', className: 'moss-link-button', 'data-moss-commander-reload': true, onClick: () => actions.loadCommander?.() })) : null,
    !commander && state.settings.phase === 'loading' ? h('div', { className: 'moss-muted' }, '正在读取指挥官状态…') : null,
    commander ? [
      h('div', { className: 'moss-console-facts' },
        h('span', { className: 'moss-chip', 'data-moss-commander-status': commander.enabled ? 'on' : 'off' }, commander.enabled ? 'ON' : 'OFF'),
        h('span', { className: 'moss-chip' }, `leaderEpoch ${commander.leaderEpoch}`),
        h('span', { className: 'moss-chip' }, `白名单 revision ${commander.whitelistRevision}`),
        h('span', { className: 'moss-chip' }, `更新于 ${formatTime(commander.updatedAtMs)}`)),
      h('div', { className: 'moss-muted' }, '仅服务端回执确认后更新显示；失败、超时或迟到响应不会把开关假切为 ON。'),
      h('label', { className: 'moss-field-label', htmlFor: 'moss-commander-whitelist' }, '指挥官工具白名单（每行一个；留空使用默认白名单）'),
      h('textarea', {
        id: 'moss-commander-whitelist',
        className: 'moss-textarea moss-code-input',
        rows: '4',
        'data-moss-commander-whitelist': true,
        value: action.whitelistDraft,
        disabled: commander.readOnly || action.pending,
        onInput: (event) => actions.updateCommanderWhitelist?.(event?.target?.value ?? '')
      }),
      h('div', { className: 'moss-toolbar-group' },
        h('span', { className: 'moss-chip', 'data-moss-commander-default-whitelist': true }, `默认：${commander.defaultWhitelist.join('、') || '无'}`),
        action.whitelistDirty ? h('span', { className: 'moss-chip moss-chip-focus', 'data-moss-commander-whitelist-dirty': true }, '白名单有改动') : null,
        button({ label: action.pending ? '保存中…' : '保存白名单', 'data-moss-commander-whitelist-save': true, disabled: commander.readOnly || action.pending || !action.whitelistDirty, onClick: () => actions.saveCommanderWhitelist?.() })),
      action.error ? h('div', { className: 'moss-inline-error', 'data-moss-commander-error': action.error.code, role: 'alert' }, uiErrorMessage(action.error),
        action.error.retryable && action.failed ? button({ label: '重试', className: 'moss-link-button', 'data-moss-commander-retry': true, disabled: action.pending, onClick: () => actions.toggleCommander?.(action.failed.payload.enabled) }) : null) : null,
      action.receipt ? h('div', { className: 'moss-banner moss-banner-ok', 'data-moss-commander-receipt': true }, `指挥官已确认为 ${action.receipt.enabled ? 'ON' : 'OFF'}`) : null
    ] : null
  );
}

function renderCoopCard(state, actions) {
  const coop = state.settings.coop;
  const action = state.settings.coopAction;
  const loadError = state.settings.errors.coop;
  return card({ 'data-moss-settings-coop': true }, '协同模式',
    coop ? button({
      label: action.pending ? '保存中…' : coop.enabled ? '关闭协同' : '开启协同',
      className: coop.enabled ? 'moss-button' : 'moss-button-primary',
      'data-moss-coop-toggle': true,
      'data-moss-coop-state': coop.enabled ? 'on' : coop.status === 'expired' ? 'expired' : 'off',
      'aria-pressed': coop.enabled ? 'true' : 'false',
      disabled: coop.readOnly || action.pending,
      onClick: () => actions.toggleCoop?.(!coop.enabled)
    }) : null,
    loadError ? h('div', { className: 'moss-inline-error', 'data-moss-coop-load-error': loadError.code }, uiErrorMessage(loadError),
      button({ label: '重试', className: 'moss-link-button', 'data-moss-coop-reload': true, onClick: () => actions.loadCoop?.() })) : null,
    !coop && state.settings.phase === 'loading' ? h('div', { className: 'moss-muted' }, '正在读取协同状态…') : null,
    coop ? [
      h('div', { className: 'moss-console-facts' },
        h('span', { className: 'moss-chip', 'data-moss-coop-status': coop.status }, COOP_LABEL[coop.status] ?? coop.status),
        h('span', { className: 'moss-chip' }, `leaderEpoch ${coop.leaderEpoch}`),
        coop.expiresAtMs !== null ? h('span', { className: 'moss-chip', 'data-moss-coop-expires': String(coop.expiresAtMs) }, `到期 ${formatTime(coop.expiresAtMs)}`) : null,
        h('span', { className: 'moss-chip' }, `更新于 ${formatTime(coop.updatedAtMs)}`)),
      h('div', { className: 'moss-field' },
        h('label', { className: 'moss-field-label', htmlFor: 'moss-coop-ttl' }, '开启时的 TTL（秒，30..86400）'),
        h('input', { id: 'moss-coop-ttl', className: 'moss-input moss-short-input', type: 'number', 'data-moss-coop-ttl': true, value: action.ttlSeconds, disabled: coop.readOnly || action.pending, onInput: (event) => actions.updateCoopTtl?.(event?.target?.value ?? '') })),
      h('div', { className: 'moss-muted' }, '开启/关闭与 TTL 以服务端状态为准；到期、leader 变化或权限拒绝不会在本地伪切换。'),
      action.error ? h('div', { className: 'moss-inline-error', 'data-moss-coop-error': action.error.code, role: 'alert' }, uiErrorMessage(action.error),
        action.error.retryable && action.failed ? button({ label: '重试', className: 'moss-link-button', 'data-moss-coop-retry': true, disabled: action.pending, onClick: () => actions.toggleCoop?.(action.failed.payload.enabled) }) : null) : null,
      action.receipt ? h('div', { className: 'moss-banner moss-banner-ok', 'data-moss-coop-receipt': true }, `协同状态已确认为 ${action.receipt.enabled ? 'ON' : 'OFF'}${action.receipt.expiresAtMs ? `，到期 ${formatTime(action.receipt.expiresAtMs)}` : ''}`) : null
    ] : null
  );
}

function renderRuntimeCard(state, actions) {
  const runtime = state.settings.runtime;
  const action = state.settings.runtimeAction;
  const loadError = state.settings.errors.runtime;
  return card({ 'data-moss-settings-runtime': true }, '巡檢、行为提醒与约束读数',
    loadError ? h('div', { className: 'moss-inline-error', 'data-moss-runtime-load-error': loadError.code }, uiErrorMessage(loadError),
      button({ label: '重试', className: 'moss-link-button', 'data-moss-runtime-reload': true, onClick: () => actions.loadRuntime?.() })) : null,
    !runtime && state.settings.phase === 'loading' ? h('div', { className: 'moss-muted' }, '正在读取运行摘要…') : null,
    runtime ? [
      h('div', { className: 'moss-runtime-grid' },
        h('div', { className: 'moss-runtime-block', 'data-moss-runtime-patrol': true },
          h('div', { className: 'moss-console-card-subtitle' }, '巡检（Patrol）'),
          h('div', { className: 'moss-toolbar-group' },
            h('span', { className: 'moss-chip', 'data-moss-runtime-state': `patrol:${runtime.patrol.enabled ? 'on' : 'off'}` }, runtime.patrol.enabled ? '已启用' : '未启用'),
            button({ label: runtime.patrol.enabled ? '停用巡检' : '启用巡检', 'data-moss-runtime-toggle': 'patrol', disabled: runtime.readOnly || action.pending, onClick: () => actions.toggleRuntimeFlag?.('patrol', !runtime.patrol.enabled) })),
          h('div', { className: 'moss-console-facts' },
            h('span', { className: 'moss-chip' }, `want ${runtime.patrol.want ? 'true' : 'false'}`),
            h('span', { className: 'moss-chip' }, `own ${runtime.patrol.own}`),
            h('span', { className: 'moss-chip' }, `ownPaused ${runtime.patrol.ownPaused}`),
            h('span', { className: 'moss-chip' }, `boardOpen ${runtime.patrol.boardOpen}`),
            runtime.patrol.nextDueAtMs ? h('span', { className: 'moss-chip' }, `下次 ${formatTime(runtime.patrol.nextDueAtMs)}`) : null),
          runtime.patrol.reason ? h('div', { className: 'moss-muted' }, `原因：${runtime.patrol.reason}`) : null),
        h('div', { className: 'moss-runtime-block', 'data-moss-runtime-behavior': true },
          h('div', { className: 'moss-console-card-subtitle' }, '行为提醒（Behavior）'),
          h('div', { className: 'moss-toolbar-group' },
            h('span', { className: 'moss-chip', 'data-moss-runtime-state': `behavior:${runtime.behavior.enabled ? 'on' : 'off'}` }, runtime.behavior.enabled ? '已启用' : '未启用'),
            button({ label: runtime.behavior.enabled ? '停用行为提醒' : '启用行为提醒', 'data-moss-runtime-toggle': 'behavior', disabled: runtime.readOnly || action.pending, onClick: () => actions.toggleRuntimeFlag?.('behavior', !runtime.behavior.enabled) })),
          runtime.behavior.mode ? h('div', { className: 'moss-console-facts' }, h('span', { className: 'moss-chip' }, `模式 ${runtime.behavior.mode}`)) : null)),
      runtime.readouts.length > 0 ? h('div', { className: 'moss-runtime-readouts', 'data-moss-runtime-readouts': true },
        runtime.readouts.map((item) => h('div', { className: 'moss-runtime-readout', 'data-moss-runtime-readout': item.label },
          h('span', { className: 'moss-runtime-readout-label' }, item.label),
          h('span', { className: 'moss-runtime-readout-value' }, item.value)))) : null,
      h('div', { className: 'moss-muted' }, 'TurnAudit/约束规则状态为只读诊断读数；完整审计条目在「审计与约束」页。'),
      action.error ? h('div', { className: 'moss-inline-error', 'data-moss-runtime-error': action.error.code, role: 'alert' }, uiErrorMessage(action.error)) : null,
      action.receipt ? h('div', { className: 'moss-banner moss-banner-ok', 'data-moss-runtime-receipt': true }, `运行开关已确认：${action.receipt.key} ${action.receipt.enabled ? 'ON' : 'OFF'}`) : null
    ] : null
  );
}

function renderSettings(state, actions) {
  const settings = state.settings;
  if (settings.phase === 'loading' && !settings.config && !settings.commander && !settings.modelPolicy) return h('div', { className: 'moss-empty', 'data-moss-settings-loading': true }, '正在读取设置…');
  if (!state.capabilities.settings) return h('div', { className: 'moss-empty', 'data-moss-settings-unavailable': true },
    h('div', { className: 'moss-empty-title' }, '设置代理尚未接入'),
    h('div', { className: 'moss-empty-hint' }, '配置、模型策略、指挥官与协同开关通过注入的 owner-only gateway 工作；缺少 gateway 时不会显示伪造状态。'));
  return h('div', { className: 'moss-console-stack', 'data-moss-settings': true },
    settings.phase === 'error' && !settings.config && !settings.commander && !settings.modelPolicy
      ? h('div', { className: 'moss-error', 'data-moss-settings-error': true }, '设置读取失败，请检查各分区错误后重试。')
      : null,
    renderConfigCard(state, actions),
    renderModelCard(state, actions),
    settings.leaderMode || settings.errors?.leaderMode ? renderLeaderModeCard(state, actions) : renderCommanderCard(state, actions),
    renderCoopCard(state, actions),
    renderRuntimeCard(state, actions));
}

function renderCollabDialog(state, actions) {
  const dialog = state.collaboration.dialog;
  if (!dialog) return null;
  let body;
  if (dialog.kind === 'rolePermissions') {
    body = h('div', { className: 'moss-role-permissions' }, dialog.availablePermissions.map((permission) => h('label', { className: 'moss-model-check' },
      h('input', {
        type: 'checkbox',
        'data-moss-role-permission-option': permission,
        checked: dialog.permissions.includes(permission),
        disabled: dialog.busy,
        onChange: () => actions.toggleRolePermission?.(permission)
      }),
      permission)));
  } else {
    body = dialog.fields.map((field) => {
      const id = `moss-collab-${dialog.kind}-${field.name}`;
      const value = dialog.values[field.name] ?? '';
      let control;
      if (field.type === 'select') control = h('select', { id, className: 'moss-input', 'data-moss-collab-field': field.name, value, disabled: dialog.busy, onChange: (event) => actions.updateCollabDialogField?.(field.name, event?.target?.value ?? '') }, field.options.map(([optionValue, label]) => h('option', { value: optionValue, selected: value === optionValue }, label)));
      else control = h('input', { id, className: 'moss-input', type: 'text', 'data-moss-collab-field': field.name, value, readOnly: field.readOnly === true, disabled: dialog.busy || field.readOnly === true, onInput: (event) => actions.updateCollabDialogField?.(field.name, event?.target?.value ?? '') });
      return h('label', { className: 'moss-field', htmlFor: id }, h('span', { className: 'moss-field-label' }, field.label), control);
    });
  }
  return h('div', { className: 'moss-dialog-layer' },
    h('div', { className: 'moss-dialog-scrim', onClick: () => actions.closeCollabDialog?.() }),
    h('div', { className: 'moss-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': dialog.title, 'data-moss-collab-dialog': dialog.kind },
      h('div', { className: 'moss-dialog-header' },
        h('h2', { className: 'moss-dialog-title' }, dialog.title),
        button({ className: 'moss-dialog-close', label: '✕', 'aria-label': '关闭', 'data-moss-collab-dialog-close': true, disabled: dialog.busy, onClick: () => actions.closeCollabDialog?.() })),
      h('div', { className: 'moss-dialog-body' },
        dialog.kind === 'rolePermissions' ? h('div', { className: 'moss-muted' }, `角色：${dialog.role}；权限变更由服务端校验，界面不自行判权。`) : null,
        body,
        dialog.error ? h('div', { className: 'moss-inline-error', 'data-moss-collab-dialog-error': dialog.error.code, role: 'alert' }, uiErrorMessage(dialog.error)) : null),
      h('div', { className: 'moss-dialog-actions' },
        button({ label: '取消', 'data-moss-collab-dialog-cancel': true, disabled: dialog.busy, onClick: () => actions.closeCollabDialog?.() }),
        button({ label: dialog.busy ? '保存中…' : '保存', className: 'moss-button-primary', 'data-moss-collab-dialog-submit': true, disabled: dialog.busy, onClick: () => actions.submitCollabDialog?.() }))));
}

function renderCollaboration(state, actions) {
  const collab = state.collaboration;
  if (!state.capabilities.collaboration) return h('div', { className: 'moss-empty', 'data-moss-collab-unavailable': true },
    h('div', { className: 'moss-empty-title' }, '协同代理尚未接入'),
    h('div', { className: 'moss-empty-hint' }, '成员、角色、权限与会话绑定需要 owner-only collaboration gateway。'));
  if (collab.phase === 'loading' && !collab.data) return h('div', { className: 'moss-empty', 'data-moss-collab-loading': true }, '正在读取成员与角色…');
  if (collab.phase === 'error' && !collab.data) return h('div', { className: 'moss-error', 'data-moss-collab-error': collab.error?.code ?? 'error', role: 'alert' },
    h('div', null, `协同状态读取失败：${uiErrorMessage(collab.error)}`),
    button({ label: '重试', 'data-moss-collab-retry': true, onClick: () => actions.loadCollaboration?.() }));
  const data = collab.data;
  if (!data) return h('div', { className: 'moss-empty' }, '暂无可读取的协同状态');
  const sessionRows = [];
  if (data.leader.sessionId) sessionRows.push({ who: 'leader', memberId: data.leader.memberId, role: 'leader', sessionId: data.leader.sessionId, bound: true });
  for (const member of data.members) if (member.sessionId && member.sessionId !== data.leader.sessionId) sessionRows.push({ who: member.name, memberId: member.memberId, role: member.role, sessionId: member.sessionId, bound: true });
  return h('div', { className: 'moss-console-stack', 'data-moss-collaboration': true },
    collab.error ? h('div', { className: 'moss-inline-error', 'data-moss-collab-stale': collab.error.code, role: 'alert' }, `刷新失败，显示上次确认数据：${uiErrorMessage(collab.error)}`,
      button({ label: '重试', className: 'moss-link-button', 'data-moss-collab-retry': true, onClick: () => actions.loadCollaboration?.() })) : null,
    card({ 'data-moss-collab-leader': true }, '团队负责人与会话',
      h('div', { className: 'moss-console-card-actions' },
        button({ label: '刷新', 'data-moss-collab-refresh': true, disabled: collab.loading, onClick: () => actions.loadCollaboration?.() })),
      h('div', { className: 'moss-console-facts' },
        h('span', { className: 'moss-chip', 'data-moss-collab-roster-revision': String(data.rosterRevision) }, `rosterRevision ${data.rosterRevision}`),
        h('span', { className: 'moss-chip' }, `leaderEpoch ${data.leader.leaderEpoch}`),
        h('span', { className: 'moss-chip' }, `authoritySeq ${data.leader.authoritySeq}`),
        h('span', { className: 'moss-chip', 'data-moss-collab-leader-session': data.leader.sessionId ?? '' }, `leader 会话：${data.leader.sessionId ?? '未绑定'}`),
        data.leader.memberId ? h('span', { className: 'moss-chip' }, `leader 成员：${data.leader.memberId}`) : null,
        h('span', { className: 'moss-chip', 'data-moss-collab-current-session': data.currentSession.bound ? 'bound' : 'unbound' }, `当前会话：${data.currentSession.role ?? '未知角色'} / ${data.currentSession.bound ? '已绑定' : '未绑定'}`)),
      data.readOnly ? h('div', { className: 'moss-chip moss-chip-danger', 'data-moss-collab-readonly': true }, '协同视图只读') : null),
    collab.action.receipt ? h('div', { className: 'moss-banner moss-banner-ok', 'data-moss-collab-receipt': collab.action.receipt.tool, role: 'status' },
      `${collab.action.receipt.tool} 已提交（${collab.action.receipt.executed ? '已执行' : '幂等重放未重复写入'}）${collab.action.receipt.rosterRevision !== null ? `，rosterRevision ${collab.action.receipt.rosterRevision}` : ''}`) : null,
    collab.action.error && !collab.dialog ? h('div', { className: 'moss-inline-error', 'data-moss-collab-action-error': collab.action.error.code, role: 'alert' },
      uiErrorMessage(collab.action.error),
      collab.action.reloadRequired ? button({ label: '重新载入协同状态', className: 'moss-link-button', 'data-moss-collab-reload': true, onClick: () => actions.loadCollaboration?.() }) : null) : null,
    card({ 'data-moss-collab-members': true }, '成员',
      button({ label: '添加成员', className: 'moss-button-primary', 'data-moss-member-add': true, disabled: data.readOnly, onClick: () => actions.openMemberDialog?.(null) }),
      h('div', { className: 'moss-table-wrap' },
        h('table', { className: 'moss-table' },
          h('thead', null, h('tr', null, ['成员', '角色', '状态', '会话绑定'].map((label) => h('th', null, label)), h('th', null, '操作'))),
          h('tbody', null, data.members.map((member) => h('tr', { 'data-moss-member-row': member.memberId, 'data-moss-member-role': member.role },
            h('td', null, h('div', { className: 'moss-member-name' }, member.name), h('div', { className: 'moss-muted' }, member.memberId)),
            h('td', null, h('span', { className: 'moss-chip' }, member.role)),
            h('td', null, h('span', { className: 'moss-chip' }, member.status), member.running === null ? h('span', { className: 'moss-muted' }, '运行态未知') : h('span', { className: 'moss-muted', 'data-moss-member-running': String(member.running) }, member.running ? '运行中' : '未运行')),
            h('td', null, member.sessionId ? h('span', { className: 'moss-chip', 'data-moss-member-session': member.sessionId }, member.sessionId) : h('span', { className: 'moss-muted', 'data-moss-member-session': '' }, '未绑定')),
            h('td', null, h('div', { className: 'moss-toolbar-group' },
              button({ label: '编辑/会话', 'data-moss-member-edit': member.memberId, disabled: data.readOnly, onClick: () => actions.openMemberDialog?.(member.memberId) }),
              button({ label: '调整角色', 'data-moss-member-role-edit': member.memberId, disabled: data.readOnly, onClick: () => actions.openChangeRoleDialog?.(member.memberId) }))))))))),
    card({ 'data-moss-collab-roles': true }, '角色与权限', null,
      h('div', { className: 'moss-role-list' }, data.roles.map((role) => h('div', { className: 'moss-role-row', 'data-moss-role-row': role.role },
        h('div', { className: 'moss-role-main' },
          h('div', { className: 'moss-role-name' }, role.label, h('span', { className: 'moss-muted' }, ` ${role.role}`)),
          h('div', { className: 'moss-tag-list' }, role.permissions.length === 0 ? h('span', { className: 'moss-muted' }, '无权限') : role.permissions.map((permission) => h('span', { className: 'moss-tag', 'data-moss-role-permission': permission }, permission)))),
        button({ label: '编辑权限', 'data-moss-role-edit': role.role, disabled: data.readOnly, onClick: () => actions.openRoleDialog?.(role.role) }))))),
    card({ 'data-moss-collab-sessions': true }, '会话绑定', null,
      sessionRows.length === 0 ? h('div', { className: 'moss-muted' }, '暂无已绑定会话') : h('div', { className: 'moss-session-list' }, sessionRows.map((row) => h('div', { className: 'moss-session-row', 'data-moss-session-row': row.sessionId, 'data-moss-session-role': row.role },
        h('span', { className: 'moss-chip' }, row.role),
        h('span', { className: 'moss-session-who' }, row.who),
        h('span', { className: 'moss-session-id' }, row.sessionId)))),
      h('div', { className: 'moss-muted' }, '成员会话绑定通过编辑成员应用；leader 会话由宿主重置/绑定流程管理，界面不直接冒充该操作。')),
    renderCollabDialog(state, actions));
}

const RESOURCE_LABEL = Object.freeze({ health: '健康状态', inventory: '数据清册', recovery: '恢复状态', backups: '备份', exports: '导出任务' });

function resourceError(name, resource, actions) {
  if (resource?.error) return h('div', { className: 'moss-inline-error', 'data-moss-ops-resource-error': name, 'data-moss-ops-error-code': resource.error.code, role: 'alert' },
    `${uiErrorMessage(resource.error)}${resource.data ? '；下方为上次确认数据' : ''}`,
    button({ label: '重试', className: 'moss-link-button', 'data-moss-ops-resource-retry': name, onClick: () => actions.loadOne?.(name) }));
  return null;
}

function renderHealth(state, actions) {
  const resource = state.ops.resources.health;
  const data = resource.data;
  return card({ 'data-moss-ops-health': true }, '团队健康',
    button({ label: '重试', 'data-moss-ops-health-retry': true, disabled: resource.phase === 'loading', onClick: () => actions.loadOne?.('health') }),
    resourceError('health', resource, actions),
    resource.phase === 'loading' && !data ? h('div', { className: 'moss-muted' }, '读取中…') : null,
    data ? [
      h('div', { className: 'moss-console-facts' },
        h('span', { className: `moss-status ${data.status === 'ready' ? 'moss-status-completed' : data.status === 'degraded-materials' ? 'moss-status-todo' : 'moss-status-todo'}`, 'data-moss-health-status': data.status }, STATUS_LABEL[data.status] ?? data.status),
        h('span', { className: 'moss-chip', 'data-moss-health-code': data.code }, data.code),
        h('span', { className: 'moss-chip', 'data-moss-health-core': data.coreReady ? 'ready' : 'not-ready' }, `核心 ${data.coreReady ? '可用' : '不可用'}`),
        data.degraded ? h('span', { className: 'moss-chip moss-chip-danger', 'data-moss-health-degraded': true }, '材料降级') : null,
        data.retryable ? h('span', { className: 'moss-chip' }, '可重试') : null,
        data.backupBarrierActive ? h('span', { className: 'moss-chip' }, '备份屏障活动') : null,
        data.legacyBoardDetected ? h('span', { className: 'moss-chip', 'data-moss-health-legacy': true }, '检测到旧板（只读，不阻塞）') : null,
        h('span', { className: 'moss-chip' }, `schema v${data.schemaVersion}`)),
      h('div', { className: 'moss-muted' }, `原因：${data.reason || data.code} · incarnation ${data.incarnation || '未知'}`)
    ] : null);
}

function renderRecovery(state, actions) {
  const resource = state.ops.resources.recovery;
  const data = resource.data;
  return card({ 'data-moss-ops-recovery': true }, '恢复状态与旧令牌失效',
    button({ label: '刷新', 'data-moss-ops-recovery-retry': true, disabled: resource.phase === 'loading', onClick: () => actions.loadOne?.('recovery') }),
    resourceError('recovery', resource, actions),
    resource.phase === 'loading' && !data && !resource.absent ? h('div', { className: 'moss-muted' }, '读取中…') : null,
    resource.phase === 'ready' && resource.absent ? h('div', { className: 'moss-muted', 'data-moss-ops-recovery-absent': true }, '尚未发生恢复操作，无恢复记录。') : null,
    data ? [
      h('div', { className: 'moss-console-facts' },
        h('span', { className: 'moss-chip', 'data-moss-recovery-phase': data.phase }, `阶段 ${data.phase}`),
        h('span', { className: 'moss-chip', 'data-moss-recovery-backup': data.backupId || '' }, `备份 ${data.backupId || '-'}`),
        h('span', { className: 'moss-chip' }, `恢复于 ${formatTime(data.restoredAtMs)}`),
        data.tokensInvalidated ? h('span', { className: 'moss-chip moss-chip-danger', 'data-moss-recovery-tokens-invalidated': true }, '旧令牌/会话已失效') : null,
        data.snapshotRequired ? h('span', { className: 'moss-chip', 'data-moss-recovery-snapshot-required': true }, '需要重新获取快照') : null,
        data.degradedMaterials ? h('span', { className: 'moss-chip moss-chip-danger', 'data-moss-recovery-degraded': true }, '材料降级') : null),
      h('div', { className: 'moss-muted' }, `incarnation ${data.incarnation || '-'} ← ${data.previousIncarnation || '-'}`),
      data.materialWarnings.length > 0 ? h('div', { className: 'moss-tag-list' }, data.materialWarnings.map((warning) => h('span', { className: 'moss-tag', 'data-moss-recovery-warning': warning }, warning))) : null
    ] : null);
}

function renderInventory(state, actions) {
  const resource = state.ops.resources.inventory;
  const data = resource.data;
  return card({ 'data-moss-ops-inventory': true }, '数据清册',
    button({ label: '刷新', 'data-moss-ops-inventory-retry': true, disabled: resource.phase === 'loading', onClick: () => actions.loadOne?.('inventory') }),
    resourceError('inventory', resource, actions),
    resource.phase === 'loading' && !data ? h('div', { className: 'moss-muted' }, '读取中…') : null,
    data ? [
      h('div', { className: 'moss-console-facts' },
        h('span', { className: 'moss-chip', 'data-moss-inventory-schema': String(data.schemaVersion) }, `schema v${data.schemaVersion}`),
        h('span', { className: 'moss-chip' }, `incarnation ${data.incarnation || '未知'}`),
        h('span', { className: 'moss-chip' }, `${data.grainRows} 行 grain`),
        h('span', { className: 'moss-chip' }, `DB ${formatBytes(data.dbSizeBytes)}`),
        h('span', { className: 'moss-chip' }, `WAL ${formatBytes(data.walSizeBytes)}`),
        h('span', { className: 'moss-chip' }, `journal ${data.journalMode || '未知'}`),
        h('span', { className: 'moss-chip' }, `lastShutdown ${data.lastShutdown || '未知'}`),
        data.legacyBoardDetected ? h('span', { className: 'moss-chip', 'data-moss-inventory-legacy': true }, '检测到旧板（只读）') : null),
      h('div', { className: 'moss-muted' }, `迁移版本：${data.migrationVersions.join(', ') || '无'} · 抓取于 ${formatTime(data.capturedAtMs)}`),
      h('details', { className: 'moss-inventory-details', 'data-moss-inventory-details': true },
        h('summary', null, `表（${data.tables.length}）与 grain 状态计数`),
        h('div', { className: 'moss-tag-list' }, data.tables.map((table) => h('span', { className: 'moss-tag', 'data-moss-inventory-table': table }, table))),
        h('div', { className: 'moss-inventory-counts' }, Object.entries(data.grainStateCounts).map(([key, value]) => h('div', { className: 'moss-inventory-count', 'data-moss-inventory-state': key },
          h('span', { className: 'moss-inventory-state-name' }, key),
          h('span', { className: 'moss-inventory-state-count' }, String(value)))))
      )
    ] : null);
}

function renderBackups(state, actions) {
  const resource = state.ops.resources.backups;
  const data = resource.data;
  return card({ 'data-moss-ops-backups': true }, '备份与恢复',
    h('div', { className: 'moss-console-card-actions' },
      button({ label: '刷新备份', 'data-moss-ops-backups-retry': true, disabled: resource.phase === 'loading', onClick: () => actions.loadOne?.('backups') }),
      button({ label: '创建备份', className: 'moss-button-primary', 'data-moss-ops-create-backup': true, disabled: state.ops.action.pending, onClick: () => actions.openCreateBackup?.() })),
    resourceError('backups', resource, actions),
    resource.phase === 'loading' && !data ? h('div', { className: 'moss-muted' }, '读取中…') : null,
    data && data.items.length === 0 ? h('div', { className: 'moss-muted', 'data-moss-ops-backups-empty': true }, '暂无备份') : null,
    data && data.items.length > 0 ? h('div', { className: 'moss-ops-list' }, data.items.map((backup) => {
      const verification = state.ops.verification[backup.backupId];
      return h('div', { className: 'moss-ops-row', 'data-moss-ops-backup': backup.backupId },
        h('div', { className: 'moss-ops-row-main' },
          h('div', { className: 'moss-ops-row-title' }, backup.backupId, h('span', { className: 'moss-chip' }, `schema v${backup.dbSchemaVersion}`), h('span', { className: 'moss-chip' }, `${backup.fileCount} 文件`), h('span', { className: 'moss-chip' }, formatBytes(backup.totalBytes))),
          h('div', { className: 'moss-muted' }, `创建 ${formatTime(backup.createdAtMs)} · incarnation ${backup.incarnation} · authoritySeq ${backup.sourceAuthoritySeq} · grain ${backup.grainRows}`),
          backup.materials.length > 0 ? h('div', { className: 'moss-tag-list' }, backup.materials.map((material) => h('span', { className: 'moss-tag', 'data-moss-backup-material': material.refId }, `${material.refId} · ${material.strategy}${material.required ? ' · 必需' : ''}`))) : null,
          backup.includesOutboxLedgerProof ? h('div', { className: 'moss-muted' }, '包含 outbox/ledger proof 清册') : null),
        h('div', { className: 'moss-ops-row-actions' },
          button({ label: verification?.phase === 'loading' ? '校验中…' : '校验', 'data-moss-ops-verify': backup.backupId, disabled: verification?.phase === 'loading' || state.ops.action.pending, onClick: () => actions.verifyBackup?.(backup.backupId) }),
          button({ label: '恢复…', 'data-moss-ops-restore': backup.backupId, disabled: state.ops.action.pending, onClick: () => actions.openRestoreDialog?.(backup.backupId) })),
        verification ? h('div', { className: 'moss-ops-verify-result', 'data-moss-ops-verification': backup.backupId, 'data-moss-verify-state': verification.phase },
          verification.phase === 'loading' ? '正在校验备份…' : verification.error ? h('div', { className: 'moss-inline-error', 'data-moss-ops-verify-error': verification.error.code }, uiErrorMessage(verification.error)) : [
            h('div', { className: 'moss-console-facts' },
              h('span', { className: `moss-chip ${verification.result.ok && verification.result.coreValid ? 'moss-status-completed' : 'moss-chip-danger'}`, 'data-moss-verify-core': verification.result.coreValid ? 'valid' : 'invalid' }, verification.result.coreValid ? '核心有效' : '核心无效'),
              h('span', { className: 'moss-chip', 'data-moss-verify-overall': verification.result.ok ? 'ok' : 'blocked' }, verification.result.state),
              verification.result.degraded ? h('span', { className: 'moss-chip moss-chip-danger', 'data-moss-verify-degraded': true }, '材料降级，不冒充完整') : null),
            verification.result.errors.length > 0 ? h('div', { className: 'moss-inline-error', 'data-moss-verify-errors': true }, verification.result.errors.join('、')) : null,
            verification.result.warnings.length > 0 || verification.result.missingMaterialRefs.length > 0
              ? h('div', { className: 'moss-tag-list' }, [...verification.result.warnings, ...verification.result.missingMaterialRefs].map((warning) => h('span', { className: 'moss-tag', 'data-moss-verify-warning': warning }, warning)))
              : null
          ]) : null);
    })) : null);
}

function renderExports(state, actions) {
  const resource = state.ops.resources.exports;
  const data = resource.data;
  return card({ 'data-moss-ops-exports': true }, '导出任务',
    h('div', { className: 'moss-console-card-actions' },
      button({ label: '刷新导出', 'data-moss-ops-exports-retry': true, disabled: resource.phase === 'loading', onClick: () => actions.loadOne?.('exports') }),
      button({ label: '创建导出', className: 'moss-button-primary', 'data-moss-ops-create-export': true, disabled: state.ops.action.pending, onClick: () => actions.openCreateExport?.() })),
    h('div', { className: 'moss-muted' }, '导出仅生成受限的 inventory 摘要（不含任务正文、材料内容或密钥）；异步任务状态以服务端为准。'),
    resourceError('exports', resource, actions),
    resource.phase === 'loading' && !data ? h('div', { className: 'moss-muted' }, '读取中…') : null,
    data && data.items.length === 0 ? h('div', { className: 'moss-muted', 'data-moss-ops-exports-empty': true }, '暂无导出任务') : null,
    data && data.items.length > 0 ? h('div', { className: 'moss-ops-list' }, data.items.map((job) => h('div', { className: 'moss-ops-row', 'data-moss-ops-export': job.exportId, 'data-moss-export-state': job.state },
      h('div', { className: 'moss-ops-row-main' },
        h('div', { className: 'moss-ops-row-title' }, job.exportId, h('span', { className: 'moss-chip' }, EXPORT_STATE_LABEL[job.state] ?? job.state), h('span', { className: 'moss-chip' }, `${job.attempts}/${job.maxAttempts} 次`)),
        h('div', { className: 'moss-muted' }, `commandId ${job.commandId} · ${job.format} · ${job.rowCount} 行 / ${formatBytes(job.bytes)} · restricted=${job.restricted ? 'true' : 'false'} · ${job.source}`),
        job.sha256 ? h('div', { className: 'moss-muted moss-sha' }, `sha256 ${job.sha256}`) : null,
        job.errorCode ? h('div', { className: 'moss-inline-error', 'data-moss-export-error': job.errorCode }, `${job.errorCode}${job.retryable ? '（可重试）' : ''}`) : null,
        h('div', { className: 'moss-muted' }, `创建 ${formatTime(job.createdAtMs)}${job.completedAtMs ? ` · 完成 ${formatTime(job.completedAtMs)}` : ''}${job.nextAttemptAtMs ? ` · 下次重试 ${formatTime(job.nextAttemptAtMs)}` : ''}`))))) : null);
}

function fieldRelevantForCleanup(field, mode) {
  if (field.name === 'mode') return true;
  if (mode === 'backups') return ['keepCount', 'olderThanMs', 'protectedBackupIds'].includes(field.name);
  if (mode === 'exports') return ['retentionMs', 'protectedExportIds'].includes(field.name);
  return field.name === 'staleAfterMs';
}

function renderOpsDialog(state, actions) {
  const dialog = state.ops.dialog;
  if (!dialog) return null;
  const action = state.ops.action;
  if (dialog.kind === 'restore') {
    const preview = dialog.preview;
    return h('div', { className: 'moss-dialog-layer' },
      h('div', { className: 'moss-dialog-scrim', onClick: () => actions.closeDialog?.() }),
      h('div', { className: 'moss-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': dialog.title, 'data-moss-ops-dialog': 'restore', 'data-moss-ops-restore-backup': dialog.backupId },
        h('div', { className: 'moss-dialog-header' }, h('h2', { className: 'moss-dialog-title' }, `${dialog.title}：${dialog.backupId}`), button({ className: 'moss-dialog-close', label: '✕', 'aria-label': '关闭', 'data-moss-ops-dialog-close': true, disabled: dialog.busy, onClick: () => actions.closeDialog?.() })),
        h('div', { className: 'moss-dialog-body' },
          dialog.step === 'previewing' ? h('div', { className: 'moss-loading-inline', 'data-moss-ops-restore-preview-loading': true }, '正在生成恢复预览…') : null,
          dialog.step === 'preview-error' ? h('div', { className: 'moss-inline-error', 'data-moss-ops-restore-preview-error': dialog.previewError?.code ?? 'error', role: 'alert' },
            uiErrorMessage(dialog.previewError),
            button({ label: '重试预览', className: 'moss-link-button', 'data-moss-ops-restore-preview-retry': true, onClick: () => actions.previewRestore?.() })) : null,
          preview ? h('div', { className: 'moss-ops-preview', 'data-moss-ops-restore-preview': true, 'data-moss-preview-state': preview.state },
            h('div', { className: 'moss-console-facts' },
              h('span', { className: 'moss-chip', 'data-moss-preview-can-apply': preview.canApply ? 'true' : 'false' }, preview.canApply ? '可恢复' : '不可恢复'),
              h('span', { className: 'moss-chip', 'data-moss-preview-core-valid': preview.coreValid ? 'valid' : 'invalid' }, preview.coreValid ? '核心有效' : '核心无效'),
              preview.degraded ? h('span', { className: 'moss-chip moss-chip-danger', 'data-moss-preview-degraded': true }, '材料降级（恢复后仅核心可用）') : null,
              h('span', { className: 'moss-chip' }, `state ${preview.state}`),
              h('span', { className: 'moss-chip' }, `当前 ${preview.currentIncarnation || '-'}`),
              h('span', { className: 'moss-chip' }, `目标 ${preview.proposedIncarnation || '-'}`)),
            preview.errors.length > 0 ? h('div', { className: 'moss-inline-error', 'data-moss-preview-errors': true }, preview.errors.join('、')) : null,
            preview.warnings.length > 0 ? h('div', { className: 'moss-tag-list' }, preview.warnings.map((warning) => h('span', { className: 'moss-tag', 'data-moss-preview-warning': warning }, warning))) : null,
            h('div', { className: 'moss-muted' }, '恢复将替换当前团队数据库并轮换 incarnation，使旧令牌、长轮询游标与会话授权失效；恢复后必须从新快照重建。')) : null,
          dialog.confirming ? h('div', { className: 'moss-dialog-confirm', 'data-moss-ops-confirm': true, role: 'alert' }, dialog.confirmText) : null,
          dialog.error ? h('div', { className: 'moss-inline-error', 'data-moss-ops-dialog-error': dialog.error.code, 'data-moss-ops-dialog-executed': dialog.error.executed === undefined ? 'unknown' : String(dialog.error.executed), role: 'alert' },
            uiErrorMessage(dialog.error),
            h('span', { className: 'moss-chip moss-chip-danger' }, executedLabel(dialog.error)),
            dialog.error.retryable && dialog.error.executed === false ? button({ label: '核对状态', className: 'moss-link-button', 'data-moss-ops-reconcile': true, onClick: () => actions.refreshAll?.() }) : null) : null,
          action.reconcileNeeded ? h('div', { className: 'moss-banner moss-banner-warn', 'data-moss-ops-reconcile-needed': true, role: 'status' }, action.reconciled ? '已重新读取健康/恢复/列表用于核对；请确认结果后再决定是否重试。' : '正在核对服务端状态…') : null),
        h('div', { className: 'moss-dialog-actions' },
          button({ label: '取消', 'data-moss-ops-dialog-cancel': true, disabled: dialog.busy, onClick: () => actions.closeDialog?.() }),
          preview?.canApply ? button({ label: dialog.busy ? '恢复中…' : dialog.confirming ? '确认恢复' : '准备恢复', className: 'moss-button-primary', 'data-moss-ops-restore-apply': true, disabled: dialog.busy || action.pending, onClick: () => actions.submitDialog?.() }) : null)));
  }
  const mode = dialog.fields.find((field) => field.name === 'mode')?.value ?? 'backups';
  return h('div', { className: 'moss-dialog-layer' },
    h('div', { className: 'moss-dialog-scrim', onClick: () => actions.closeDialog?.() }),
    h('div', { className: 'moss-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': dialog.title, 'data-moss-ops-dialog': dialog.kind },
      h('div', { className: 'moss-dialog-header' }, h('h2', { className: 'moss-dialog-title' }, dialog.title), button({ className: 'moss-dialog-close', label: '✕', 'aria-label': '关闭', 'data-moss-ops-dialog-close': true, disabled: dialog.busy, onClick: () => actions.closeDialog?.() })),
      h('div', { className: 'moss-dialog-body' },
        dialog.confirming ? h('div', { className: 'moss-dialog-confirm', 'data-moss-ops-confirm': true, role: 'alert' }, dialog.confirmText) : null,
        dialog.fields.filter((field) => dialog.kind !== 'cleanup' || fieldRelevantForCleanup(field, mode)).map((field) => {
          const id = `moss-ops-${dialog.kind}-${field.name}`;
          let control;
          if (field.type === 'select') control = h('select', { id, className: 'moss-input', 'data-moss-ops-field': field.name, value: field.value, disabled: dialog.busy, onChange: (event) => actions.updateDialogField?.(field.name, event?.target?.value ?? '') }, field.options.map(([value, label]) => h('option', { value, selected: field.value === value }, label)));
          else if (field.type === 'textarea') control = h('textarea', { id, className: 'moss-textarea moss-code-input', rows: '4', 'data-moss-ops-field': field.name, value: field.value, disabled: dialog.busy, onInput: (event) => actions.updateDialogField?.(field.name, event?.target?.value ?? '') });
          else control = h('input', { id, className: 'moss-input', type: 'text', 'data-moss-ops-field': field.name, value: field.value, disabled: dialog.busy, onInput: (event) => actions.updateDialogField?.(field.name, event?.target?.value ?? '') });
          return h('label', { className: 'moss-field', htmlFor: id }, h('span', { className: 'moss-field-label' }, field.label, field.required ? ' *' : ''), control);
        }),
        dialog.error ? h('div', { className: 'moss-inline-error', 'data-moss-ops-dialog-error': dialog.error.code, 'data-moss-ops-dialog-executed': dialog.error.executed === undefined ? 'unknown' : String(dialog.error.executed), role: 'alert' },
          uiErrorMessage(dialog.error),
          h('span', { className: 'moss-chip moss-chip-danger' }, executedLabel(dialog.error))) : null,
        action.reconcileNeeded ? h('div', { className: 'moss-banner moss-banner-warn', 'data-moss-ops-reconcile-needed': true, role: 'status' }, action.reconciled ? '已重新读取服务端列表与健康状态用于核对；请确认后再决定是否重试。' : '正在核对服务端状态…') : null),
      h('div', { className: 'moss-dialog-actions' },
        button({ label: '取消', 'data-moss-ops-dialog-cancel': true, disabled: dialog.busy, onClick: () => actions.closeDialog?.() }),
        button({ label: dialog.busy ? '执行中…' : dialog.confirming ? dialog.kind === 'cleanup' ? '确认清理' : dialog.kind === 'createBackup' ? '确认创建备份' : '确认创建导出' : '继续', className: 'moss-button-primary', 'data-moss-ops-dialog-submit': true, disabled: dialog.busy || action.pending, onClick: () => actions.submitDialog?.() }))));
}

function renderOps(state) {
  const ops = state.ops;
  if (!ops.available) return h('div', { className: 'moss-empty', 'data-moss-ops-unavailable': true },
    h('div', { className: 'moss-empty-title' }, '运维代理尚未接入'),
    h('div', { className: 'moss-empty-hint' }, '健康、清册、备份、恢复、导出与清理通过 owner-only ops 代理工作；缺少代理时不显示伪造数据或成功状态。'));
  const action = ops.action;
  const receipt = action.receipt;
  return h('div', { className: 'moss-console-stack', 'data-moss-ops': true },
    h('div', { className: 'moss-ops-toolbar', 'data-moss-ops-toolbar': true },
      h('div', { className: 'moss-console-facts' },
        h('span', { className: 'moss-chip' }, ops.lastRefreshAtMs ? `上次全部刷新 ${formatTime(ops.lastRefreshAtMs)}` : '尚未完整刷新'),
        ops.refreshing ? h('span', { className: 'moss-chip moss-chip-focus', 'data-moss-ops-refreshing': true }, '刷新中…') : null),
      h('div', { className: 'moss-toolbar-group' },
        button({ label: ops.refreshing ? '刷新中…' : '刷新全部', 'data-moss-ops-refresh': true, disabled: ops.refreshing, onClick: () => state._actions?.refreshAll?.() }),
        button({ label: '创建备份', 'data-moss-ops-create-backup': true, disabled: action.pending, onClick: () => state._actions?.openCreateBackup?.() }),
        button({ label: '创建导出', 'data-moss-ops-create-export': true, disabled: action.pending, onClick: () => state._actions?.openCreateExport?.() }),
        button({ label: '清理…', 'data-moss-ops-cleanup': true, disabled: action.pending, onClick: () => state._actions?.openCleanup?.('backups') }))),
    action.error && !ops.dialog ? h('div', { className: 'moss-banner moss-banner-error', 'data-moss-ops-error': action.error.code, 'data-moss-ops-executed': action.error.executed === undefined ? 'unknown' : String(action.error.executed), role: 'alert' },
      h('span', null, uiErrorMessage(action.error)),
      h('span', { className: 'moss-chip moss-chip-danger' }, executedLabel(action.error)),
      action.reconcileNeeded ? h('span', { className: 'moss-chip', 'data-moss-ops-reconcile-needed': true }, action.reconciled ? '已刷新列表/健康用于核对' : '需要核对服务端状态') : null,
      button({ label: '刷新核对', className: 'moss-link-button', 'data-moss-ops-reconcile': true, disabled: ops.refreshing, onClick: () => state._actions?.refreshAll?.() }),
      button({ label: '关闭', className: 'moss-link-button', 'data-moss-ops-error-dismiss': true, onClick: () => state._actions?.clearError?.() })) : null,
    receipt ? h('div', { className: 'moss-banner moss-banner-ok', 'data-moss-ops-receipt': receipt.tool, 'data-moss-ops-receipt-executed': String(receipt.executed), role: 'status' },
      h('span', null, receipt.kind === 'createBackup' ? `备份已创建：${receipt.result.backup.backupId}（${receipt.executed ? 'executed:true' : '已存在/未重复执行'}）`
        : receipt.kind === 'createExport' ? `导出任务：${receipt.result.job.exportId} / ${receipt.result.job.state}（executed:${receipt.executed}）`
          : receipt.kind === 'cleanup' ? `清理完成：删除 ${receipt.result.removed}，保留 ${receipt.result.kept}，保护 ${receipt.result.protected}，失败 ${receipt.result.failed}`
            : `恢复完成：${receipt.result.state} · incarnation ${receipt.result.incarnation}（executed:${receipt.executed}${receipt.result.alreadyApplied ? '，alreadyApplied' : ''}）`),
      receipt.kind === 'cleanup' && receipt.result.failed > 0 ? h('span', { className: 'moss-chip moss-chip-danger', 'data-moss-ops-partial-failure': String(receipt.result.failed) }, `部分条目失败 ${receipt.result.failed}`) : null,
      receipt.kind === 'restoreApply' && receipt.result.snapshotRequired ? h('span', { className: 'moss-chip', 'data-moss-ops-restore-snapshot-required': true }, '旧令牌/游标失效，需重建快照') : null,
      button({ label: '关闭', className: 'moss-link-button', 'data-moss-ops-receipt-dismiss': true, onClick: () => state._actions?.clearReceipt?.() })) : null,
    h('div', { className: 'moss-ops-grid' }, renderHealth(state, state._actions ?? {}), renderRecovery(state, state._actions ?? {})),
    renderBackups(state, state._actions ?? {}),
    renderExports(state, state._actions ?? {}),
    renderInventory(state, state._actions ?? {}),
    renderOpsDialog(state, state._actions ?? {}));
}

function renderAudit(state, actions) {
  if (!state.capabilities.audit) return h('div', { className: 'moss-empty', 'data-moss-audit-unavailable': true },
    h('div', { className: 'moss-empty-title' }, '审计诊断代理尚未接入'),
    h('div', { className: 'moss-empty-hint' }, '约束规则状态与只读审计分页需要注入 owner-only audit gateway。'));
  const audit = state.audit;
  const query = audit.query;
  const diag = audit.diagnostics;
  return h('div', { className: 'moss-console-stack', 'data-moss-audit': true },
    card({ 'data-moss-audit-diagnostics': true }, '规则状态与审计诊断',
      button({ label: audit.phase === 'loading' ? '读取中…' : '刷新诊断', 'data-moss-audit-refresh': true, disabled: audit.phase === 'loading', onClick: () => actions.loadAudit?.() }),
      audit.error ? h('div', { className: 'moss-inline-error', 'data-moss-audit-error': audit.error.code, role: 'alert' }, uiErrorMessage(audit.error)) : null,
      audit.phase === 'loading' && !diag ? h('div', { className: 'moss-muted' }, '正在读取审计诊断…') : null,
      diag ? [
        h('div', { className: 'moss-console-facts' },
          h('span', { className: 'moss-chip', 'data-moss-audit-projector': diag.projectorVersion }, `projector ${diag.projectorVersion || '-'}`),
          h('span', { className: 'moss-chip' }, `throughFeedSeq ${diag.throughFeedSeq}`),
          h('span', { className: 'moss-chip' }, `已投影事件 ${diag.projectedEvents}`),
          h('span', { className: 'moss-chip' }, `事实 ${diag.projectedFacts}`),
          h('span', { className: 'moss-chip' }, `未评估 ${diag.notEvaluatedCount}`),
          h('span', { className: 'moss-chip' }, `重复 ${diag.duplicates} · 缺口 ${diag.feedGaps}`),
          h('span', { className: 'moss-chip', 'data-moss-audit-rule-state': String(diag.ruleStateEntries) }, `规则状态 ${diag.ruleStateEntries} 项`),
          h('span', { className: 'moss-chip' }, `revision ${diag.revision}`)),
        diag.lastErrorCode ? h('div', { className: 'moss-inline-error', 'data-moss-audit-last-error': diag.lastErrorCode }, `最后错误：${diag.lastErrorCode}`) : null,
        diag.cooldownRuleIds.length > 0 ? h('div', { className: 'moss-tag-list', 'data-moss-audit-cooldowns': true }, diag.cooldownRuleIds.map((ruleId) => h('span', { className: 'moss-tag', 'data-moss-audit-cooldown-rule': ruleId }, `冷却 ${ruleId}`))) : h('div', { className: 'moss-muted' }, '当前无规则冷却状态'),
        h('div', { className: 'moss-muted' }, '约束与规则状态为只读诊断；规则加载、求值与状态持久由服务端 Audit/规则引擎负责，界面不修改规则或令牌。')
      ] : null),
    card({ 'data-moss-audit-query': true }, '审计条目（只读分页）',
      h('div', { className: 'moss-toolbar-group' },
        h('label', { className: 'moss-field-label', htmlFor: 'moss-audit-kind' }, '类型'),
        h('select', { id: 'moss-audit-kind', className: 'moss-input moss-short-input', 'data-moss-audit-kind': true, value: query.kind, disabled: query.loading, onChange: (event) => actions.setAuditKind?.(event?.target?.value ?? '') }, Object.entries(AUDIT_KIND_LABEL).map(([value, label]) => h('option', { value, selected: query.kind === value }, label))),
        button({ label: query.loading ? '读取中…' : '查询', 'data-moss-audit-query-run': true, disabled: query.loading, onClick: () => actions.queryAudit?.({ reset: true }) })),
      query.error ? h('div', { className: 'moss-inline-error', 'data-moss-audit-query-error': query.error.code, role: 'alert' }, uiErrorMessage(query.error)) : null,
      query.items.length === 0 && query.loaded && !query.loading ? h('div', { className: 'moss-muted', 'data-moss-audit-empty': true }, '当前筛选下没有审计条目') : null,
      query.items.length > 0 ? h('div', { className: 'moss-audit-list' }, query.items.map((item) => h('div', { className: 'moss-audit-row', 'data-moss-audit-item': item.key, 'data-moss-audit-kind': item.itemKind, 'data-moss-audit-rule': item.ruleId ?? '' },
        h('div', { className: 'moss-audit-head' },
          h('span', { className: 'moss-chip' }, item.itemKind),
          item.eventType ? h('span', { className: 'moss-event-type' }, item.eventType) : null,
          item.ruleId ? h('span', { className: 'moss-chip' }, item.ruleId) : null,
          item.feedSeq !== null ? h('span', { className: 'moss-muted' }, `#${item.feedSeq}`) : null,
          item.occurredAtMs ? h('time', { dateTime: new Date(item.occurredAtMs).toISOString() }, formatTime(item.occurredAtMs)) : null),
        h('div', { className: 'moss-muted' }, [item.verdict ? `裁定 ${item.verdict}` : null, item.severity ? `级别 ${item.severity}` : null, item.messageCode ? `消息 ${item.messageCode}` : null, item.code ? `代码 ${item.code}` : null, item.field ? `字段 ${item.field}` : null, item.discussionStatus ? `讨论 ${item.discussionStatus}` : null, item.round !== null ? `轮次 ${item.round}` : null].filter(Boolean).join(' · ') || item.id)))) : null,
      query.hasMore ? h('div', { className: 'moss-load-more-row' },
        button({ label: query.loading ? '加载中…' : '加载更多', 'data-moss-audit-load-more': true, disabled: query.loading, onClick: () => actions.queryAudit?.({ reset: false }) })) : query.loaded ? h('div', { className: 'moss-list-end', 'data-moss-audit-end': true }, `已加载全部 ${query.items.length} 条`) : null));
}

export function renderConsole(state, actions = {}) {
  const opsActions = { ...actions, ...(actions.ops ?? {}) };
  const viewState = state.section === 'ops' ? { ...state, _actions: opsActions } : state;
  let body;
  if (state.section === 'settings') body = renderSettings(state, actions);
  else if (state.section === 'collaboration') body = renderCollaboration(state, actions);
  else if (state.section === 'ops') body = renderOps(viewState);
  else body = renderAudit(state, actions);
  return h('div', { className: 'moss-panel moss-console', 'data-moss-console': true, 'data-moss-section': state.section, 'data-moss-team': state.teamId },
    renderConsoleHeader(state, actions),
    h('div', { className: 'moss-console-body', 'data-moss-console-body': true }, body));
}

export const CONSOLE_VIEW = Object.freeze({ renderConsole, SECTION_LABEL });
