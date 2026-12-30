import { renderMigrationView } from './migration-view.js';
import { PANEL_CSS, CONSOLE_CSS } from './styles.js';

export const MIGRATION_CSS = `
.moss-migration-panel{min-height:100%;height:100%;padding:18px;gap:14px;align-content:start;background:var(--dsw-alias-bg-layer-1,#f5f7fb);color:var(--dsw-alias-label-primary,#1a1a2e);box-sizing:border-box;overflow:auto}
.moss-migration-panel .moss-console-header{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:2px 2px 4px}
.moss-migration-panel .moss-migration-card{padding:16px;gap:10px;display:flex;flex-direction:column}
.moss-migration-panel .moss-console-card-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap}
.moss-migration-panel .moss-console-card-title-group{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.moss-migration-panel .moss-console-card-title{margin:0;font-size:15px;line-height:22px}
.moss-migration-panel .moss-console-card-actions{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.moss-migration-panel .moss-button-danger{background:var(--moss-danger,#b42318);border-color:var(--moss-danger,#b42318);color:#fff;font-weight:600}
.moss-migration-panel .moss-button-danger:hover:not(:disabled){background:color-mix(in srgb,var(--moss-danger,#b42318) 86%,#000)}
.moss-migration-panel .moss-button:disabled{opacity:.55;cursor:not-allowed}
.moss-migration-panel .moss-banner{border-radius:7px;border:1px solid var(--moss-border,rgba(0,0,0,.1));padding:9px 11px;white-space:pre-wrap}
.moss-migration-panel .moss-migration-result-body{display:flex;flex-direction:column;align-items:flex-start;gap:6px}
.moss-migration-panel .moss-migration-failed-list{margin:0;padding-left:18px;display:grid;gap:3px}
.moss-migration-panel .moss-dialog-layer{position:fixed;z-index:80}
.moss-migration-panel .moss-dialog{width:min(560px,calc(100% - 28px));max-height:calc(100% - 40px)}
.moss-migration-panel .moss-migration-confirm-list{list-style:none;margin:0;padding:0;display:grid;gap:6px}
.moss-migration-panel .moss-migration-confirm-list li{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:8px 10px;border:1px solid var(--moss-border,rgba(0,0,0,.1));border-radius:6px;background:color-mix(in srgb,var(--dsw-alias-bg-layer-2,#fff) 92%,var(--moss-soft,#eef1f6))}
.moss-migration-panel .moss-config-label{font-family:Consolas,"SFMono-Regular",monospace;font-size:12px;font-weight:600;overflow-wrap:anywhere}
.moss-migration-panel .moss-migration-unavailable{padding:14px;display:grid;gap:8px}
`;

function appendChildren(node, children, doc) {
  for (const child of children) {
    if (child === null || child === undefined || child === false || child === true) continue;
    if (Array.isArray(child)) {
      appendChildren(node, child, doc);
      continue;
    }
    if (typeof child === 'string' || typeof child === 'number') {
      node.appendChild(doc.createTextNode(String(child)));
      continue;
    }
    const element = doc.createElement(child.tag);
    for (const [key, value] of Object.entries(child.props ?? {})) {
      if (value === undefined || value === null || value === false) continue;
      if (key === 'className') {
        if (value) element.setAttribute('class', String(value));
      } else if (key === 'disabled') {
        if (value === true) {
          element.disabled = true;
          element.setAttribute('disabled', '');
        }
      } else if (key.startsWith('on') && typeof value === 'function') {
        element.addEventListener(key.slice(2).toLowerCase(), value);
      } else if (value === true) {
        element.setAttribute(key, '');
      } else {
        element.setAttribute(key, String(value));
      }
    }
    appendChildren(element, child.children ?? [], doc);
    node.appendChild(element);
  }
}

export function mountMigrationPanel(container, controller, { injectStyles = true, autoStart = true, document: docOverride = undefined } = {}) {
  if (!container) throw new Error('container required');
  const doc = docOverride ?? container.ownerDocument ?? globalThis.document;
  if (!doc) throw new Error('document required');
  let style = null;
  if (injectStyles && doc.head) {
    style = doc.querySelector('style[data-moss-migration-styles]');
    if (!style) {
      style = doc.createElement('style');
      style.setAttribute('data-moss-migration-styles', '');
      doc.head.appendChild(style);
    }
    style.textContent = `${PANEL_CSS}\n${CONSOLE_CSS}\n${MIGRATION_CSS}`;
  }
  const actions = {
    refresh: () => controller.refresh?.(),
    sendPrompt: () => controller.sendPrompt?.(),
    openDeleteDialog: () => controller.openDeleteDialog?.(),
    cancelDelete: () => controller.cancelDelete?.(),
    confirmDelete: () => controller.confirmDelete?.(),
  };
  let disposed = false;
  const render = () => {
    if (disposed) return;
    const vnode = renderMigrationView(controller.getState(), actions);
    container.replaceChildren();
    if (vnode) appendChildren(container, [vnode], doc);
  };
  const unsubscribe = controller.subscribe(render);
  render();
  if (autoStart && typeof controller.refresh === 'function') controller.refresh();
  return {
    unmount() {
      if (disposed) return;
      disposed = true;
      unsubscribe?.();
      controller.dispose?.();
      container.replaceChildren();
      style?.remove?.();
    },
  };
}

export const MIGRATION_DOM = Object.freeze({ mountMigrationPanel, MIGRATION_CSS });
