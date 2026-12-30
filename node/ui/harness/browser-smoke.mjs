import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const NODE_ROOT = path.resolve(HERE, '..', '..');
const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const outDir = process.argv.includes('--out-dir') ? process.argv[process.argv.indexOf('--out-dir') + 1] : path.resolve(NODE_ROOT, '..', '.temp', 'ui-browser-smoke');

const freePort = () => new Promise((resolve, reject) => {
  const server = net.createServer();
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    server.close(() => resolve(port));
  });
});

const MIME = { '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.html': 'text/html; charset=utf-8', '.json': 'application/json; charset=utf-8' };

function createServer() {
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/') {
        res.writeHead(200, { 'content-type': MIME['.html'], 'cache-control': 'no-store' });
        res.end('<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>MOSS UI smoke</title><style>html,body{margin:0;height:100%;background:#eef1f6;font-family:"Segoe UI","Microsoft YaHei",sans-serif}#app{width:min(100vw,900px);height:min(100vh,760px);margin:24px auto;box-shadow:0 8px 32px rgba(20,30,50,.12);border-radius:12px;overflow:hidden;background:#fff}@media(max-width:560px){#app{width:100vw;height:100vh;margin:0;border-radius:0}}</style></head><body><div id="app"></div><script type="module">import { startDemo } from "/ui/harness/browser-demo.js"; try { startDemo(document.getElementById("app")); } catch (error) { window.__uiDemoError = String(error && error.stack || error); }</script></body></html>');
        return;
      }
      let root = null;
      let relative = '';
      if (url.pathname.startsWith('/ui/')) {
        root = path.join(NODE_ROOT, 'ui');
        relative = url.pathname.slice('/ui/'.length);
      } else if (url.pathname.startsWith('/test/')) {
        root = path.join(NODE_ROOT, 'test');
        relative = url.pathname.slice('/test/'.length);
      }
      if (!root) {
        res.writeHead(404);
        res.end('not found');
        return;
      }
      const target = path.resolve(root, relative);
      if (!target.startsWith(root + path.sep)) {
        res.writeHead(403);
        res.end('forbidden');
        return;
      }
      const data = await fs.readFile(target);
      res.writeHead(200, { 'content-type': MIME[path.extname(target)] ?? 'application/octet-stream', 'cache-control': 'no-store' });
      res.end(data);
    } catch {
      res.writeHead(404);
      res.end('not found');
    }
  });
}

class Cdp {
  constructor(url) {
    this.url = url;
    this.id = 0;
    this.pending = new Map();
    this.events = [];
  }
  async open() {
    this.ws = new WebSocket(this.url);
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', reject, { once: true });
    });
    this.ws.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (message.id) {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        if (message.error) pending.reject(new Error(`${pending.method}: ${message.error.message}`));
        else pending.resolve(message.result);
      } else if (message.method) {
        this.events.push(message);
      }
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject, method }));
  }
  close() {
    try {
      this.ws?.close();
    } catch {}
  }
}

async function waitFor(fn, { timeoutMs = 6000, intervalMs = 50, label = 'condition' } = {}) {
  const started = Date.now();
  let last = null;
  while (Date.now() - started < timeoutMs) {
    try {
      last = await fn();
      if (last) return last;
    } catch (error) {
      last = error.message;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`timeout waiting for ${label}; last=${JSON.stringify(last)}`);
}

const checks = [];
const check = (name, condition, detail = undefined) => {
  if (!condition) throw new Error(`check failed: ${name} ${detail === undefined ? '' : JSON.stringify(detail)}`);
  checks.push(name);
};

async function main() {
  await fs.mkdir(outDir, { recursive: true });
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const httpPort = server.address().port;
  const debugPort = await freePort();
  const userDir = await fs.mkdtemp(path.join(os.tmpdir(), 'moss-ui-chrome-'));
  const chrome = spawn(CHROME, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-extensions',
    '--hide-scrollbars', '--disable-background-networking', '--disable-component-update',
    `--remote-debugging-port=${debugPort}`, `--user-data-dir=${userDir}`, '--window-size=1100,820', 'about:blank'
  ], { stdio: 'ignore', windowsHide: true });
  let cdp = null;
  try {
    const target = await waitFor(async () => {
      const response = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
      const list = await response.json();
      return list.find((item) => item.type === 'page') ?? null;
    }, { label: 'chrome devtools page' });
    cdp = new Cdp(target.webSocketDebuggerUrl);
    await cdp.open();
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1100, height: 820, deviceScaleFactor: 1, mobile: false });
    const evaluate = async (expression) => {
      const result = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (result.exceptionDetails) throw new Error(`evaluate failed: ${result.exceptionDetails.exception?.description ?? result.exceptionDetails.text}`);
      return result.result.value;
    };
    const screenshot = async (name) => {
      const shot = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
      const file = path.join(outDir, name);
      await fs.writeFile(file, Buffer.from(shot.data, 'base64'));
      return file;
    };
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${httpPort}/` });
    await waitFor(() => evaluate('Boolean(window.__uiDemo && window.__uiDemo.controller.getState().phase === "ready")'), { label: 'ui ready' });
    const initial = await evaluate(`(() => ({
      error: window.__uiDemoError || null,
      panel: Boolean(document.querySelector('[data-moss-panel]')),
      connection: document.querySelector('[data-moss-panel]')?.getAttribute('data-moss-connection'),
      rows: [...document.querySelectorAll('[data-moss-task-row]')].map((node) => node.getAttribute('data-moss-task-row')),
      metrics: [...document.querySelectorAll('[data-moss-metric]')].map((node) => node.getAttribute('data-moss-metric')),
      style: Boolean(document.querySelector('style[data-moss-ui-styles]')),
      authHeaders: window.__uiDemo.requests.filter((item) => item.authorization !== null).length,
      requestCount: window.__uiDemo.requests.length
    }))()`);
    check('browser module mounts without exception', initial.error === null, initial.error);
    check('panel mounted in real DOM', initial.panel === true);
    check('panel connection is live', initial.connection === 'live', initial.connection);
    check('active rows render in legacy order', JSON.stringify(initial.rows) === JSON.stringify(['root', 'm1', 'm2']), initial.rows);
    check('metrics render in legacy order', JSON.stringify(initial.metrics) === JSON.stringify(['workInprocess', 'workTodo', 'stuck', 'processed', 'ready', 'unassigned']), initial.metrics);
    check('theme CSS injected once', initial.style === true);
    check('browser requests never carry browser tokens', initial.authHeaders === 0 && initial.requestCount >= 2, initial);
    await screenshot('ui-browser-board.png');

    await evaluate(`document.querySelector('[data-moss-task-open="m1"]').click()`);
    await waitFor(() => evaluate('window.__uiDemo.controller.getState().detail.phase === "ready"'), { label: 'detail ready' });
    const detail = await evaluate(`(() => ({
      drawer: document.querySelector('[data-moss-drawer]')?.getAttribute('data-moss-drawer'),
      mode: document.querySelector('[data-moss-drawer]')?.getAttribute('data-moss-drawer-mode'),
      width: document.querySelector('[data-moss-drawer]')?.getAttribute('data-moss-drawer-width'),
      sections: [...document.querySelectorAll('[data-moss-detail-section]')].map((node) => node.getAttribute('data-moss-detail-section')),
      attachments: document.querySelectorAll('[data-moss-attachment-row]').length,
      tags: document.querySelectorAll('[data-moss-attachment-tag]').length,
      total: document.querySelector('[data-moss-attachment-total]')?.textContent,
      truncated: Boolean(document.querySelector('[data-moss-attachments-truncated]')),
      longDetail: Boolean(document.querySelector('[data-moss-expand="detail"]')),
      reviewReadonly: Boolean(document.querySelector('[data-moss-legacy-review]')),
      actions: [...document.querySelectorAll('[data-moss-action]')].map((node) => node.getAttribute('data-moss-action'))
    }))()`);
    check('drawer opens wide with legacy section order', detail.drawer === 'm1' && detail.mode === 'wide' && JSON.stringify(detail.sections) === JSON.stringify(['core', 'detail', 'comments', 'attachments', 'refs', 'children', 'reviews']), detail);
    check('attachment first page is twenty with real total and truncation visible', detail.attachments === 20 && detail.tags === 40 && detail.total.includes('21') && detail.truncated === true, detail);
    check('long detail folds without hiding data', detail.longDetail === true);
    check('legacy reviews readonly and no verify buttons', detail.reviewReadonly === true && !detail.actions.some((action) => /verify|review|reopen/.test(action)), detail.actions);
    await screenshot('ui-browser-detail.png');

    await evaluate(`document.querySelector('[data-moss-load-more-attachments]').click()`);
    await waitFor(() => evaluate('window.__uiDemo.controller.getState().detail.data.attachments.items.length === 21'), { label: 'attachments next page' });
    const afterMore = await evaluate(`({ rows: document.querySelectorAll('[data-moss-attachment-row]').length, truncated: Boolean(document.querySelector('[data-moss-attachments-truncated]')), complete: Boolean(document.querySelector('[data-moss-attachments-complete]')) })`);
    check('attachment next page appends via cursor and clears truncation', afterMore.rows === 21 && afterMore.truncated === false && afterMore.complete === true, afterMore);

    await evaluate(`document.querySelector('[data-moss-comment-expand="c-long"]').click()`);
    await waitFor(() => evaluate('(() => { const item = window.__uiDemo.controller.getState().detail.content["c-long"]; return item && item.phase === "ready" && !item.truncated; })()'), { label: 'comment UTF8 content' });
    const commentText = await evaluate(`document.querySelector('[data-moss-comment-text="c-long"]')?.textContent`);
    const expectedText = await evaluate('window.__uiDemo.fullText');
    check('UTF-8 comment loaded in full without mojibake', commentText === expectedText && commentText.includes('🙂'), commentText);

    const inputResult = await evaluate(`(() => {
      const input = document.querySelector('[data-moss-comment-input]');
      input.focus();
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(input, '你好，评论：保留焦点');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return { same: document.activeElement === input, value: input.value, draft: window.__uiDemo.controller.getState().drafts.comment };
    })()`);
    check('controlled textarea keeps focus and value after patch', inputResult.same === true && inputResult.value === '你好，评论：保留焦点' && inputResult.draft === inputResult.value, inputResult);
    await evaluate(`document.querySelector('[data-moss-comment-submit]').click()`);
    await waitFor(() => evaluate('window.__uiDemo.state().submitted === true && window.__uiDemo.controller.getState().action.receipt?.tool === "dmt_comment"'), { label: 'comment submitted' });
    const afterSubmit = await evaluate(`({ syncing: Boolean(document.querySelector('[data-moss-banner="syncing"]')), value: document.querySelector('[data-moss-comment-input]')?.value, rowCount: document.querySelectorAll('[data-moss-task-row]').length })`);
    check('comment receipt waits for event sync and clears draft', afterSubmit.syncing === true && afterSubmit.value === '', afterSubmit);

    await evaluate(`document.querySelector('[data-moss-action="delay"]').click()`);
    await waitFor(() => evaluate('Boolean(document.querySelector(\'[data-moss-dialog="delay"]\'))'), { label: 'delay dialog' });
    const delayIso = '2026-12-26T01:00:00Z';
    await evaluate(`(() => {
      const input = document.querySelector('[data-moss-dialog-field="until"]');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, '${delayIso}');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return input.value;
    })()`);
    await evaluate(`document.querySelector('[data-moss-dialog-submit]').click()`);
    await waitFor(() => evaluate('window.__uiDemo.state().delayed === "2026-12-26T01:00:00Z" && window.__uiDemo.controller.getState().action.receipt?.tool === "dmt_change" && window.__uiDemo.controller.getState().dialog === null'), { label: 'delay set' });
    const delayCall = await evaluate(`window.__uiDemo.state().changeCalls.at(-1)`);
    check('delay dialog sends dmt_change delayedUntil ISO', delayCall.field === 'delayedUntil' && delayCall.delayedUntil === '2026-12-26T01:00:00Z' && delayCall.value === '2026-12-26T01:00:00Z' && delayCall.taskId === 'm1', delayCall);
    await evaluate(`document.querySelector('[data-moss-action="delay"]').click()`);
    await waitFor(() => evaluate('Boolean(document.querySelector(\'[data-moss-dialog="delay"]\'))'), { label: 'delay dialog clear' });
    await evaluate(`document.querySelector('[data-moss-dialog-submit]').click()`);
    await waitFor(() => evaluate('window.__uiDemo.state().delayed === null && window.__uiDemo.state().changeCalls.length >= 2'), { label: 'delay cleared' });
    const clearCall = await evaluate(`window.__uiDemo.state().changeCalls.at(-1)`);
    check('delay dialog clears with null value', clearCall.field === 'delayedUntil' && clearCall.value === null && clearCall.delayedUntil === null, clearCall);

    await evaluate(`document.querySelector('[data-moss-action="remove"]').click()`);
    await waitFor(() => evaluate('Boolean(document.querySelector(\'[data-moss-dialog="remove"]\'))'), { label: 'remove dialog' });
    await evaluate(`document.querySelector('[data-moss-dialog-submit]').click()`);
    await waitFor(() => evaluate('Boolean(document.querySelector("[data-moss-dialog-confirm]"))'), { label: 'remove confirm step' });
    const beforeSecond = await evaluate('window.__uiDemo.state().removed');
    check('first destructive click only shows confirmation', beforeSecond === false);
    await evaluate(`document.querySelector('[data-moss-dialog-submit]').click()`);
    await waitFor(() => evaluate('window.__uiDemo.state().removed === true && window.__uiDemo.controller.getState().dialog === null'), { label: 'remove confirmed' });
    check('second destructive click submits once and closes dialog', await evaluate(`!document.querySelector('[data-moss-dialog]')`));

    await evaluate(`document.querySelector('[data-moss-drawer-close]').click()`);
    await waitFor(() => evaluate('window.__uiDemo.controller.getState().drawerOpen === false'), { label: 'drawer closed' });
    await evaluate(`document.querySelector('[data-moss-filter="completed"]').click()`);
    await waitFor(() => evaluate('JSON.stringify([...document.querySelectorAll("[data-moss-task-row]")].map((node) => node.getAttribute("data-moss-task-row"))) === JSON.stringify(["root","m3"])'), { label: 'completed filter' });
    await evaluate(`document.querySelector('[data-moss-filter="active"]').click()`);
    await waitFor(() => evaluate('document.querySelectorAll("[data-moss-task-row]").length === 3'), { label: 'active filter restore' });
    await evaluate(`document.querySelector('[data-moss-view="tree"]').click()`);
    await waitFor(() => evaluate('window.__uiDemo.controller.getState().view.mode === "tree" && document.querySelectorAll("[data-moss-task-row]").length === 3'), { label: 'tree mode' });
    await evaluate(`document.querySelector('[data-moss-toggle-id="root"]').click()`);
    await waitFor(() => evaluate('document.querySelectorAll("[data-moss-task-row]").length === 1'), { label: 'tree collapse' });
    await evaluate(`document.querySelector('[data-moss-toggle-id="root"]').click()`);
    await waitFor(() => evaluate('document.querySelectorAll("[data-moss-task-row]").length === 3'), { label: 'tree expand' });
    check('filter and tree interactions update real DOM', true);

    await evaluate(`window.__uiDemo.controller.openTask('m1')`);
    const upload = await evaluate(`window.__uiDemo.controller.uploadAttachment(new File(['spec'], 'spec.txt', { type: 'text/plain' }), { tags: '设计, Spec, spec' }).then((result) => ({ ok: result.ok, receipt: window.__uiDemo.controller.getState().action.receipt?.tool, tags: result.receipt?.tags }))`);
    check('attachment upload fake receives normalized tags', upload.ok === true && upload.receipt === 'attachment.upload' && JSON.stringify(upload.tags) === JSON.stringify(['设计', 'Spec']), upload);

    await evaluate(`document.querySelector('[data-moss-discussion-open]').click()`);
    await waitFor(() => evaluate('window.__uiDemo.controller.getState().discussion.phase === "ready"'), { label: 'discussion ready' });
    const discussion = await evaluate(`({ open: Boolean(document.querySelector('[data-moss-discussion]')), items: document.querySelectorAll('[data-moss-discussion-item]').length, options: document.querySelectorAll('[data-moss-discussion-option]').length })`);
    check('discussion drawer renders items and answer controls', discussion.open === true && discussion.items === 1 && discussion.options === 2, discussion);
    await evaluate(`document.querySelector('[data-moss-discussion-option="ok"]').click()`);
    await waitFor(() => evaluate('window.__uiDemo.controller.getState().action.receipt?.tool === "dmt_discussion_write"'), { label: 'discussion answer write' });
    check('discussion answer uses frozen write gateway', true);
    await screenshot('ui-browser-discussion.png');
    await evaluate(`document.querySelector('[data-moss-discussion-close]').click()`);

    await evaluate(`document.querySelector('[data-moss-task-open="m1"]').click()`);
    await waitFor(() => evaluate('window.__uiDemo.controller.getState().detail.phase === "ready"'), { label: 'detail ready narrow' });
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 500, height: 780, deviceScaleFactor: 1, mobile: true });
    await waitFor(() => evaluate('document.querySelector("[data-moss-drawer]")?.getAttribute("data-moss-drawer-mode") === "narrow"'), { label: 'narrow drawer' });
    const narrow = await evaluate(`({ mode: document.querySelector('[data-moss-drawer]')?.getAttribute('data-moss-drawer-mode'), full: document.querySelector('[data-moss-drawer]')?.getAttribute('data-moss-drawer-fullscreen'), scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth })`);
    check('narrow container switches drawer to fullscreen without page overflow', narrow.mode === 'narrow' && narrow.full === 'true' && narrow.scrollWidth <= narrow.clientWidth + 1, narrow);
    await screenshot('ui-browser-narrow.png');

    const jsExceptions = cdp.events.filter((event) => event.method === 'Runtime.exceptionThrown');
    check('no browser exceptions observed', jsExceptions.length === 0, jsExceptions.map((event) => event.params?.exceptionDetails?.text));
    const report = { ok: true, chrome: CHROME, viewport: { wide: [1100, 820], narrow: [500, 780] }, checks, screenshots: ['ui-browser-board.png', 'ui-browser-detail.png', 'ui-browser-discussion.png', 'ui-browser-narrow.png'] };
    await fs.writeFile(path.join(outDir, 'ui-browser-smoke.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
  } finally {
    cdp?.close();
    try {
      chrome.kill();
    } catch {}
    server.close();
    await new Promise((resolve) => setTimeout(resolve, 200));
    await fs.rm(userDir, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((error) => {
  console.error(error.stack || error);
  process.exitCode = 1;
});
