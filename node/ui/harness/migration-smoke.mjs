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
const outDir = process.argv.includes('--out-dir') ? process.argv[process.argv.indexOf('--out-dir') + 1] : path.resolve(NODE_ROOT, '..', '.temp', 'migration-smoke');
const MIME = { '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.html': 'text/html; charset=utf-8' };
const HASH = 'a'.repeat(64);
const TOKEN = 'T'.repeat(43);
const ITEM_A = { path: '.moss-team/tasks.jsonl', role: 'legacy_tasks', format: 'jsonl', label: '旧任务', sizeBytes: 120 };
const ITEM_B = { path: '.moss-team/tasks.meta.json', role: 'legacy_meta', format: 'json', label: '旧元数据', sizeBytes: 40 };
const state = {
  detected: true, sent: false, promptedAtMs: null, sentAtMs: null, deleted: false, calls: [],
};
function currentStatus() {
  const detected = state.detected;
  return {
    teamId: 'team-a', detected, corrupt: false, countKnown: detected, unfinishedCount: detected ? 2 : null,
    promptText: detected ? '检测到旧格式任务数据（2 个未完成任务）。' : null, promptHash: detected ? HASH : null,
    items: detected ? [ITEM_A, ITEM_B] : [], scanRevision: detected ? HASH : null,
    confirmation: detected ? { token: TOKEN, expiresAtMs: Date.now() + 300_000 } : null,
    state: { promptedAtMs: state.promptedAtMs, sentAtMs: state.sentAtMs, sent: state.sent, failed: false, lastFailure: null, promptHash: state.sent ? HASH : null, deliveryId: state.sent ? 'delivery-1' : null },
    warnings: [], blocking: false, newDatabaseDetected: false,
  };
}
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.once('error', reject); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
function createServer() {
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/' || url.pathname === '/migration') {
        res.writeHead(200, { 'content-type': MIME['.html'], 'cache-control': 'no-store' });
        res.end('<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>MOSS Migration smoke</title><style>html,body{margin:0;min-height:100%;background:#eef1f6;font-family:"Segoe UI","Microsoft YaHei",sans-serif}#app{width:min(100vw,980px);min-height:min(100vh,820px);margin:20px auto;box-shadow:0 8px 32px rgba(20,30,50,.12);border-radius:12px;overflow:hidden;background:#fff}@media(max-width:560px){#app{width:100vw;min-height:100vh;margin:0;border-radius:0}}</style></head><body><div id="app"></div><script type="module">import { createMigrationPanel } from "/ui/index.js"; try { const app = createMigrationPanel({ teamId: "team-a", generateId: () => "chrome-cmd-" + (++window.__seq || (window.__seq = 1)) }); window.__migrationApp = app; app.mount(document.getElementById("app")); } catch (error) { window.__migrationError = String(error && error.stack || error); }</script></body></html>');
        return;
      }
      if (url.pathname === '/moss-team/client/migration/status') {
        state.calls.push({ method: req.method, path: url.pathname });
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify(currentStatus()));
        return;
      }
      if (url.pathname === '/moss-team/client/migration/prompt' && req.method === 'POST') {
        let raw = ''; for await (const chunk of req) raw += chunk;
        const body = raw ? JSON.parse(raw) : {};
        state.calls.push({ method: req.method, path: url.pathname, body });
        if (body.confirmed !== true || typeof body.commandId !== 'string') { res.writeHead(400, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { code: 'invalid_request', retryable: false } })); return; }
        if (state.sent) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, sent: true, executed: true, duplicate: true, alreadySent: true, replayed: false, promptHash: HASH, requestId: 'req-1', deliveryId: 'delivery-1', sentAtMs: state.sentAtMs, promptedAtMs: state.promptedAtMs, mode: 'queue', sourceKind: 'user', auditSinkFailed: false })); return; }
        state.sent = true; state.sentAtMs = Date.now(); state.promptedAtMs = state.sentAtMs;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, sent: true, executed: true, duplicate: false, alreadySent: false, replayed: false, promptHash: HASH, requestId: 'req-1', deliveryId: 'delivery-1', sentAtMs: state.sentAtMs, promptedAtMs: state.promptedAtMs, mode: 'queue', sourceKind: 'user', auditSinkFailed: false }));
        return;
      }
      if (url.pathname === '/moss-team/client/migration/delete' && req.method === 'POST') {
        let raw = ''; for await (const chunk of req) raw += chunk;
        const body = raw ? JSON.parse(raw) : {};
        state.calls.push({ method: req.method, path: url.pathname, body });
        if (body.confirmed !== true || body.confirmationToken !== TOKEN) { res.writeHead(409, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { code: 'confirmation_invalid', retryable: false } })); return; }
        state.detected = false;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, partial: false, executed: true, alreadyDeleted: false, replayed: false, deleted: [ITEM_A.path, ITEM_B.path], alreadyAbsent: [], failed: [], remaining: [], commandId: body.commandId, confirmationId: 'conf-1', auditSinkFailed: false, statePersistFailed: false }));
        return;
      }
      if (!url.pathname.startsWith('/ui/')) { res.writeHead(404); res.end('not found'); return; }
      const root = path.join(NODE_ROOT, 'ui');
      const target = path.resolve(root, url.pathname.slice('/ui/'.length));
      if (!target.startsWith(root + path.sep)) { res.writeHead(403); res.end('forbidden'); return; }
      const data = await fs.readFile(target);
      res.writeHead(200, { 'content-type': MIME[path.extname(target)] ?? 'application/octet-stream', 'cache-control': 'no-store' });
      res.end(data);
    } catch { res.writeHead(404); res.end('not found'); }
  });
}
class Cdp {
  constructor(url) { this.url = url; this.id = 0; this.pending = new Map(); }
  async open() { this.ws = new WebSocket(this.url); await new Promise((resolve, reject) => { this.ws.addEventListener('open', resolve, { once: true }); this.ws.addEventListener('error', reject, { once: true }); }); this.ws.addEventListener('message', (event) => { const message = JSON.parse(event.data); if (!message.id) return; const pending = this.pending.get(message.id); if (!pending) return; this.pending.delete(message.id); if (message.error) pending.reject(new Error(message.error.message)); else pending.resolve(message.result); }); }
  send(method, params = {}) { const id = ++this.id; this.ws.send(JSON.stringify({ id, method, params })); return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject, method })); }
  close() { try { this.ws?.close(); } catch {} }
}
async function waitFor(fn, { timeoutMs = 8000, intervalMs = 50, label = 'condition' } = {}) { const started = Date.now(); let last = null; while (Date.now() - started < timeoutMs) { try { last = await fn(); if (last) return last; } catch (error) { last = error.message; } await new Promise(r => setTimeout(r, intervalMs)); } throw new Error('timeout waiting for ' + label + '; last=' + JSON.stringify(last)); }
const checks = [];
const check = (name, condition, detail = undefined) => { if (!condition) throw new Error('check failed: ' + name + ' ' + JSON.stringify(detail ?? '')); checks.push(name); };
async function main() {
  await fs.mkdir(outDir, { recursive: true });
  const server = createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const httpPort = server.address().port;
  const debugPort = await freePort();
  const userDir = await fs.mkdtemp(path.join(os.tmpdir(), 'moss-migration-chrome-'));
  const chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--hide-scrollbars', '--disable-background-networking', '--disable-component-update', '--remote-debugging-port=' + debugPort, '--user-data-dir=' + userDir, '--window-size=1100,860', 'about:blank'], { stdio: 'ignore', windowsHide: true });
  let cdp = null;
  try {
    const target = await waitFor(async () => { const r = await fetch('http://127.0.0.1:' + debugPort + '/json/list'); return (await r.json()).find(x => x.type === 'page') ?? null; }, { label: 'chrome devtools page' });
    cdp = new Cdp(target.webSocketDebuggerUrl); await cdp.open();
    await cdp.send('Page.enable'); await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1100, height: 860, deviceScaleFactor: 1, mobile: false });
    const evaluate = async (expression) => { const result = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }); if (result.exceptionDetails) throw new Error('evaluate failed: ' + (result.exceptionDetails.exception?.description ?? result.exceptionDetails.text)); return result.result.value; };
    const screenshot = async (name) => { const shot = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true }); await fs.writeFile(path.join(outDir, name), Buffer.from(shot.data, 'base64')); };
    await cdp.send('Page.navigate', { url: 'http://127.0.0.1:' + httpPort + '/migration' });
    await waitFor(() => evaluate('Boolean(window.__migrationApp && document.querySelector("[data-moss-migration-banner]"))'), { label: 'migration banner' });
    const initial = await evaluate('(() => { const q = s => document.querySelector(s); const r = el => el ? el.getBoundingClientRect().toJSON() : null; return { error: window.__migrationError || null, count: q("[data-moss-migration-banner]")?.getAttribute("data-moss-migration-count"), template: q("[data-moss-migration-template]")?.innerText || "", send: !!q("[data-moss-migration-send]"), del: !!q("[data-moss-migration-delete]"), refresh: !!q("[data-moss-migration-refresh]"), overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1, panel: r(q("[data-moss-migration]")), sendRect: r(q("[data-moss-migration-send]")), delRect: r(q("[data-moss-migration-delete]")) }; })()');
    check('migration banner ready with count=2 and template; no page error', initial.error === null && initial.count === '2' && initial.template.includes('2 个未完成任务') && initial.send && initial.del && initial.refresh, initial);
    check('desktop layout fits viewport without horizontal overflow', initial.overflow === false && initial.panel?.width > 0 && initial.sendRect?.width > 0, initial);
    await screenshot('migration-banner.png');
    await evaluate('document.querySelector("[data-moss-migration-send]").click()');
    await waitFor(() => evaluate('Boolean(document.querySelector("[data-moss-migration-sent]"))'), { label: 'prompt sent banner' });
    const afterSend = await evaluate('(() => ({ sent: document.querySelector("[data-moss-migration-sent]")?.innerText || "", resend: !!document.querySelector("[data-moss-migration-resend]"), error: document.querySelector("[data-moss-migration-prompt-failed]")?.innerText || null }))()');
    const promptCall = state.calls.find(c => c.path.endsWith('/prompt'));
    check('send prompt uses confirmed=true + commandId and UI shows delivered receipt', promptCall?.body?.confirmed === true && typeof promptCall.body.commandId === 'string' && promptCall.body.commandId.startsWith('ui-chrome-cmd-') && afterSend.resend === true && afterSend.sent.includes('已发送给 leader'), { promptCall, afterSend });
    await screenshot('migration-sent.png');
    await evaluate('document.querySelector("[data-moss-migration-delete]").click()');
    await waitFor(() => evaluate('Boolean(document.querySelector("[data-moss-migration-dialog]"))'), { label: 'delete confirm dialog' });
    const dialog = await evaluate('(() => ({ items: [...document.querySelectorAll("[data-moss-migration-confirm-item]")].map(x => x.getAttribute("data-moss-migration-confirm-item")), confirm: !!document.querySelector("[data-moss-migration-confirm-delete]"), cancel: !!document.querySelector("[data-moss-migration-cancel=button]"), text: document.querySelector("[data-moss-migration-dialog]")?.innerText || "" }))()');
    check('delete opens secondary confirmation with exact two allowed items and explicit confirm/cancel', dialog.items.length === 2 && dialog.items.includes('.moss-team/tasks.jsonl') && dialog.items.includes('.moss-team/tasks.meta.json') && dialog.confirm && dialog.cancel && dialog.text.includes('一次性使用'), dialog);
    await screenshot('migration-delete-dialog.png');
    await evaluate('document.querySelector("[data-moss-migration-confirm-delete]").click()');
    await waitFor(() => evaluate('Boolean(document.querySelector("[data-moss-migration-done]"))'), { label: 'migration done banner' });
    const done = await evaluate('(() => ({ done: document.querySelector("[data-moss-migration-done]")?.innerText || "", banner: !!document.querySelector("[data-moss-migration-banner]"), overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1 }))()');
    const deleteCall = state.calls.find(c => c.path.endsWith('/delete'));
    check('confirm delete sends token once and UI shows only-done receipt after refresh', deleteCall?.body?.confirmed === true && deleteCall.body.confirmationToken === TOKEN && done.done.includes('旧格式产物已清理') && done.banner === false && done.overflow === false, { deleteCall: deleteCall ? { method: deleteCall.method, path: deleteCall.path, hasToken: deleteCall.body?.confirmationToken === TOKEN, commandId: deleteCall.body?.commandId } : null, done });
    await screenshot('migration-done.png');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 420, height: 800, deviceScaleFactor: 1, mobile: true });
    await cdp.send('Page.navigate', { url: 'http://127.0.0.1:' + httpPort + '/migration' });
    // after deletion the state is done; just verify narrow viewport of done state does not overflow
    await waitFor(() => evaluate('Boolean(window.__migrationApp)'), { label: 'narrow page ready' });
    const narrow = await evaluate('(() => ({ overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1, app: window.__migrationApp?.controller.getState().phase }))()');
    check('narrow viewport has no horizontal overflow', narrow.overflow === false, narrow);
    await screenshot('migration-narrow.png');
    console.log(JSON.stringify({ ok: true, chrome: CHROME, checks, calls: state.calls.map(c => ({ method: c.method, path: c.path, hasBody: Boolean(c.body) })), screenshots: ['migration-banner.png', 'migration-sent.png', 'migration-delete-dialog.png', 'migration-done.png', 'migration-narrow.png'] }, null, 2));
  } finally {
    try { cdp?.close(); } catch {}
    try { chrome.kill(); } catch {}
    try { await new Promise(resolve => server.close(resolve)); } catch {}
    try { await fs.rm(userDir, { recursive: true, force: true }); } catch {}
  }
}
main().catch(async (error) => { console.error(JSON.stringify({ ok: false, error: String(error?.stack ?? error), checks }, null, 2)); process.exitCode = 1; });
