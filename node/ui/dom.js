import { renderPanel } from './view.js';
import { renderConsole } from './console-view.js';
import { PANEL_CSS, CONSOLE_CSS } from './styles.js';

const EVENT_NAME = (key) => key.slice(2).toLowerCase();

function normalizeVnode(value) {
  if (value === null || value === undefined || value === false || value === true) return null;
  if (typeof value === 'string' || typeof value === 'number') return { text: String(value) };
  return value;
}

function applyStyle(node, style) {
  if (style === undefined || style === null || style === '') {
    node.removeAttribute('style');
    return;
  }
  if (typeof style === 'string') {
    node.style.cssText = style;
    return;
  }
  for (const [key, value] of Object.entries(style)) {
    if (value === undefined || value === null) continue;
    if (key.startsWith('--')) node.style.setProperty(key, String(value));
    else node.style[key] = String(value);
  }
}

function setProp(node, key, value, previous = undefined) {
  if (key === 'children' || key === 'key' || key === 'ref') return;
  if (key.startsWith('on') && typeof value === 'function') {
    const eventName = EVENT_NAME(key);
    const listeners = node.__mossListeners ?? (node.__mossListeners = new Map());
    const old = listeners.get(eventName);
    if (old) node.removeEventListener(eventName, old);
    node.addEventListener(eventName, value);
    listeners.set(eventName, value);
    return;
  }
  if (key === 'className') {
    if (value) node.setAttribute('class', String(value));
    else node.removeAttribute('class');
    return;
  }
  if (key === 'style') {
    applyStyle(node, value);
    return;
  }
  if (key === 'value') {
    if (node.__mossTag === 'select') {
      if (node.value !== String(value ?? '')) node.value = String(value ?? '');
    } else if (node.value !== String(value ?? '')) {
      node.value = String(value ?? '');
    }
    return;
  }
  if (key === 'checked' || key === 'selected') {
    node[key] = value === true;
    return;
  }
  if (key === 'disabled' || key === 'tabIndex' || key === 'htmlFor') {
    if (value === undefined || value === null || value === false) node.removeAttribute(key === 'htmlFor' ? 'for' : key.toLowerCase());
    else if (key === 'disabled') {
      node.disabled = value === true;
      if (value) node.setAttribute('disabled', '');
      else node.removeAttribute('disabled');
    } else if (key === 'htmlFor') node.setAttribute('for', String(value));
    else node.setAttribute('tabindex', String(value));
    return;
  }
  if (value === undefined || value === null || value === false) {
    if (previous !== undefined && previous !== null && previous !== false) node.removeAttribute(key);
    return;
  }
  if (value === true) {
    if (key.startsWith('data-') || key.startsWith('aria-')) node.setAttribute(key, 'true');
    else node.setAttribute(key, '');
    return;
  }
  if (key.startsWith('on')) return;
  node.setAttribute(key, String(value));
}

function removeProp(node, key, previous) {
  if (key === 'children' || key === 'key' || key === 'ref') return;
  if (key.startsWith('on') && typeof previous === 'function') {
    const listeners = node.__mossListeners;
    if (listeners) {
      node.removeEventListener(EVENT_NAME(key), previous);
      listeners.delete(EVENT_NAME(key));
    }
    return;
  }
  if (key === 'className') node.removeAttribute('class');
  else if (key === 'style') node.removeAttribute('style');
  else if (key === 'value') node.value = '';
  else if (key === 'checked' || key === 'selected') node[key] = false;
  else if (key === 'disabled') {
    node.disabled = false;
    node.removeAttribute('disabled');
  } else if (!key.startsWith('on')) {
    node.removeAttribute(key === 'htmlFor' ? 'for' : key === 'tabIndex' ? 'tabindex' : key);
  }
}

function createDom(vnode, doc) {
  const nodeValue = normalizeVnode(vnode);
  if (nodeValue === null) return doc.createTextNode('');
  if (Object.prototype.hasOwnProperty.call(nodeValue, 'text')) return doc.createTextNode(nodeValue.text);
  const node = doc.createElement(nodeValue.tag);
  node.__mossTag = nodeValue.tag;
  node.__mossVnode = nodeValue;
  for (const [key, value] of Object.entries(nodeValue.props ?? {})) setProp(node, key, value);
  for (const child of nodeValue.children ?? []) {
    const childNode = createDom(child, doc);
    if (childNode) node.appendChild(childNode);
  }
  if (nodeValue.tag === 'select' && nodeValue.props?.value !== undefined) node.value = String(nodeValue.props.value ?? '');
  return node;
}

function sameType(a, b) {
  if (a === null || b === null) return false;
  const hasTextA = Object.prototype.hasOwnProperty.call(a, 'text');
  const hasTextB = Object.prototype.hasOwnProperty.call(b, 'text');
  if (hasTextA || hasTextB) return hasTextA && hasTextB;
  return a.tag === b.tag;
}

function patchProps(node, oldProps = {}, newProps = {}) {
  for (const key of Object.keys(oldProps)) {
    if (!(key in newProps)) removeProp(node, key, oldProps[key]);
  }
  for (const [key, value] of Object.entries(newProps)) {
    if (oldProps[key] !== value) setProp(node, key, value, oldProps[key]);
  }
}

function patchDom(node, oldVnode, newVnode, doc) {
  const a = normalizeVnode(oldVnode);
  const b = normalizeVnode(newVnode);
  if (a === null || b === null || !sameType(a, b)) {
    const replacement = createDom(b, doc);
    if (node && node.parentNode) node.parentNode.replaceChild(replacement, node);
    return replacement;
  }
  if (Object.prototype.hasOwnProperty.call(b, 'text')) {
    if (node.nodeValue !== b.text) node.nodeValue = b.text;
    return node;
  }
  patchProps(node, a.props ?? {}, b.props ?? {});
  node.__mossVnode = b;
  const oldChildren = a.children ?? [];
  const newChildren = b.children ?? [];
  const common = Math.min(oldChildren.length, newChildren.length);
  for (let index = 0; index < common; index += 1) {
    const domChild = node.childNodes[index];
    const normalizedOld = normalizeVnode(oldChildren[index]);
    const normalizedNew = normalizeVnode(newChildren[index]);
    if (!domChild || normalizedOld === null || normalizedNew === null || !sameType(normalizedOld, normalizedNew)) {
      const replacement = createDom(newChildren[index], doc);
      if (domChild) node.replaceChild(replacement, domChild);
      else node.appendChild(replacement);
    } else patchDom(domChild, normalizedOld, normalizedNew, doc);
  }
  for (let index = common; index < newChildren.length; index += 1) node.appendChild(createDom(newChildren[index], doc));
  while (node.childNodes.length > newChildren.length) node.removeChild(node.lastChild);
  if (b.tag === 'select' && b.props?.value !== undefined && node.value !== String(b.props.value ?? '')) node.value = String(b.props.value ?? '');
  return node;
}

export function mountTaskPanel(container, controller, { injectStyles = true, onOpenAttachment = undefined, autoStart = true, document: docOverride = undefined } = {}) {
  if (!container || typeof container.appendChild !== 'function') throw new Error('container required');
  const doc = docOverride ?? container.ownerDocument ?? globalThis.document;
  if (!doc) throw new Error('document required');
  if (injectStyles && !doc.querySelector('style[data-moss-ui-styles]')) {
    const style = doc.createElement('style');
    style.setAttribute('data-moss-ui-styles', '');
    style.textContent = PANEL_CSS;
    (doc.head ?? doc.documentElement).appendChild(style);
  }
  const host = doc.createElement('div');
  host.className = 'moss-ui-mount';
  host.setAttribute('data-moss-ui-mount', '');
  host.style.width = '100%';
  host.style.height = '100%';
  host.style.minHeight = '0';
  container.appendChild(host);
  const actions = { ...controller, ...(typeof onOpenAttachment === 'function' ? { openAttachment: onOpenAttachment } : {}) };
  let rootNode = null;
  let lastVnode = null;
  const paint = () => {
    const vnode = renderPanel(controller.getState(), actions);
    if (!rootNode) {
      rootNode = createDom(vnode, doc);
      host.appendChild(rootNode);
    } else {
      rootNode = patchDom(rootNode, lastVnode, vnode, doc);
    }
    lastVnode = vnode;
  };
  const unsubscribe = controller.subscribe(paint);
  paint();
  const measure = (width) => {
    if (Number.isFinite(width) && width > 0) controller.setUiContainerWidth(width);
  };
  const bounds = typeof container.getBoundingClientRect === 'function' ? container.getBoundingClientRect() : null;
  measure(bounds && bounds.width > 0 ? bounds.width : container.clientWidth);
  let observer = null;
  if (typeof globalThis.ResizeObserver === 'function') {
    observer = new globalThis.ResizeObserver((entries) => {
      const entry = entries?.[0];
      const width = entry?.contentRect?.width ?? entry?.target?.clientWidth;
      measure(width);
    });
    try {
      observer.observe(container);
    } catch {
      observer = null;
    }
  }
  if (autoStart) void controller.start();
  let mounted = true;
  return {
    unmount() {
      if (!mounted) return;
      mounted = false;
      unsubscribe?.();
      observer?.disconnect?.();
      try {
        host.remove();
      } catch {}
    },
    refresh: paint
  };
}

export const UI_DOM = Object.freeze({ mountTaskPanel });

export function mountConsole(container, controller, { injectStyles = true, autoStart = true, document: docOverride = undefined } = {}) {
  if (!container || typeof container.appendChild !== 'function') throw new Error('container required');
  const doc = docOverride ?? container.ownerDocument ?? globalThis.document;
  if (!doc) throw new Error('document required');
  if (injectStyles) {
    if (!doc.querySelector('style[data-moss-ui-styles]')) {
      const base = doc.createElement('style');
      base.setAttribute('data-moss-ui-styles', '');
      base.textContent = PANEL_CSS;
      (doc.head ?? doc.documentElement).appendChild(base);
    }
    if (!doc.querySelector('style[data-moss-console-styles]')) {
      const style = doc.createElement('style');
      style.setAttribute('data-moss-console-styles', '');
      style.textContent = CONSOLE_CSS;
      (doc.head ?? doc.documentElement).appendChild(style);
    }
  }
  const host = doc.createElement('div');
  host.className = 'moss-ui-mount';
  host.setAttribute('data-moss-ui-mount', '');
  host.style.width = '100%';
  host.style.height = '100%';
  host.style.minHeight = '0';
  container.appendChild(host);
  let rootNode = null;
  let lastVnode = null;
  const paint = () => {
    const vnode = renderConsole(controller.getState(), controller);
    if (!rootNode) {
      rootNode = createDom(vnode, doc);
      host.appendChild(rootNode);
    } else rootNode = patchDom(rootNode, lastVnode, vnode, doc);
    lastVnode = vnode;
    const focusKey = controller.getState().settings?.configDraft?.focusField;
    if (focusKey) {
      try {
        const target = host.querySelector('[data-moss-focus-target="true"]');
        target?.focus?.();
      } catch {}
      queueMicrotask(() => controller.clearConfigFocus?.());
    }
  };
  const unsubscribe = controller.subscribe(paint);
  paint();
  if (autoStart) void controller.start();
  let mounted = true;
  return {
    unmount() {
      if (!mounted) return;
      mounted = false;
      unsubscribe?.();
      try {
        host.remove();
      } catch {}
    },
    refresh: paint
  };
}

export const CONSOLE_DOM = Object.freeze({ mountConsole });
