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
const outDir = process.argv.includes('--out-dir') ? process.argv[process.argv.indexOf('--out-dir') + 1] : path.resolve(NODE_ROOT, '..', '.temp', 'console-smoke');
const MIME = { '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.html': 'text/html; charset=utf-8' };

const freePort = () => new Promise((resolve, reject) => {
  const server = net.createServer();
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    server.close(() => resolve(port));
  });
});

function createServer() {
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/' || url.pathname === '/console') {
        res.writeHead(200, { 'content-type': MIME['.html'], 'cache-control': 'no-store' });
        res.end('<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>MOSS Console smoke</title><style>html,body{margin:0;height:100%;background:#eef1f6;font-family:"Segoe UI","Microsoft YaHei",sans-serif}#app{width:min(100vw,980px);height:min(100vh,820px);margin:20px auto;box-shadow:0 8px 32px rgba(20,30,50,.12);border-radius:12px;overflow:hidden;background:#fff}@media(max-width:560px){#app{width:100vw;height:100vh;margin:0;border-radius:0}}</style></head><body><div id="app"></div><script type="module">import { startConsoleDemo } from "/ui/harness/console-demo.js"; try { startConsoleDemo(document.getElementById("app")); } catch (error) { window.__consoleDemoError = String(error && error.stack || error); }</script></body></html>');
        return;
      }
      if (!url.pathname.startsWith('/ui/')) {
        res.writeHead(404);
        res.end('not found');
        return;
      }
      const root = path.join(NODE_ROOT, 'ui');
      const target = path.resolve(root, url.pathname.slice('/ui/'.length));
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
      } else if (message.method) this.events.push(message);
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject, method }));
  }
  close() {
    try { this.ws?.close(); } catch {}
  }
}

async function waitFor(fn, { timeoutMs = 8000, intervalMs = 40, label = 'condition' } = {}) {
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
  const userDir = await fs.mkdtemp(path.join(os.tmpdir(), 'moss-console-chrome-'));
  const chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--hide-scrollbars', '--disable-background-networking', '--disable-component-update', `--remote-debugging-port=${debugPort}`, `--user-data-dir=${userDir}`, '--window-size=1100,860', 'about:blank'], { stdio: 'ignore', windowsHide: true });
  let cdp = null;
  try {
    const target = await waitFor(async () => {
      const response = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
      return (await response.json()).find((item) => item.type === 'page') ?? null;
    }, { label: 'chrome devtools page' });
    cdp = new Cdp(target.webSocketDebuggerUrl);
    await cdp.open();
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1100, height: 860, deviceScaleFactor: 1, mobile: false });
    const evaluate = async (expression) => {
      const result = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (result.exceptionDetails) throw new Error(`evaluate failed: ${result.exceptionDetails.exception?.description ?? result.exceptionDetails.text}`);
      return result.result.value;
    };
    const screenshot = async (name) => {
      const shot = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
      await fs.writeFile(path.join(outDir, name), Buffer.from(shot.data, 'base64'));
    };
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${httpPort}/console` });
    await waitFor(() => evaluate('window.__consoleDemo?.controller.getState().settings.phase === "ready"'), { label: 'settings ready' });
    const initial = await evaluate(`(() => ({
      error: window.__consoleDemoError || null,
      tabs: [...document.querySelectorAll('[data-moss-console-tab]')].map((node) => node.getAttribute('data-moss-console-tab')),
      section: document.querySelector('[data-moss-console]')?.getAttribute('data-moss-section'),
      fields: document.querySelectorAll('[data-moss-config-field]').length,
      revision: document.querySelector('[data-moss-config-revision]')?.getAttribute('data-moss-config-revision'),
      modelRoles: [...document.querySelectorAll('[data-moss-model-role]')].map((node) => node.getAttribute('data-moss-model-role')),
      commander: document.querySelector('[data-moss-leader-mode-effective]')?.getAttribute('data-moss-leader-mode-effective'),
      leaderModeOptions: document.querySelectorAll('[data-moss-leader-mode-option]').length,
      coop: document.querySelector('[data-moss-coop-status]')?.getAttribute('data-moss-coop-status'),
      readouts: document.querySelectorAll('[data-moss-runtime-readout]').length,
      style: Boolean(document.querySelector('style[data-moss-console-styles]'))
    }))()`);
    check('console module mounts without page exception', initial.error === null, initial.error);
    check('four console tabs render in order', JSON.stringify(initial.tabs) === JSON.stringify(['settings', 'collaboration', 'ops', 'audit']), initial.tabs);
    check('settings page shows config fields, model roles, leader mode/coop and runtime readouts', initial.section === 'settings' && initial.fields === 5 && initial.revision === '3' && initial.modelRoles.length === 4 && initial.commander === 'normal' && initial.leaderModeOptions === 3 && initial.coop === 'on' && initial.readouts === 2 && initial.style === true, initial);
    await screenshot('console-settings.png');

    const editResult = await evaluate(`(() => {
      const max = document.querySelector('[data-moss-config-field="maxMembers"]');
      max.focus();
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(max, '20');
      max.dispatchEvent(new Event('input', { bubbles: true }));
      const model = document.querySelector('[data-moss-config-field="modelPolicyId"]');
      setter.call(model, 'strict-v2');
      model.dispatchEvent(new Event('input', { bubbles: true }));
      return { value: document.querySelector('[data-moss-config-field="maxMembers"]').value, focusKept: document.activeElement === document.querySelector('[data-moss-config-field="maxMembers"]') };
    })()`);
    check('config inputs remain controlled without losing focus', editResult.value === '20' && editResult.focusKept === true, editResult);
    await evaluate(`document.querySelector('[data-moss-config-save]').click()`);
    await waitFor(() => evaluate('window.__consoleDemo.controller.getState().settings.config.revision === 4 && window.__consoleDemo.controller.getState().settings.configDraft.pending === false'), { label: 'config saved' });
    const configSaved = await evaluate(`({ receipt: Boolean(document.querySelector('[data-moss-config-receipt]')), restartHint: Boolean(document.querySelector('[data-moss-config-restart-hint]')), dirty: document.querySelector('[data-moss-config-dirty-count]')?.textContent })`);
    check('config save shows revision receipt and restart hint', configSaved.receipt === true && configSaved.restartHint === true && configSaved.dirty.includes('0'), configSaved);
    const configRequest = await evaluate(`window.__consoleDemo.requests.filter((item) => item.kind === 'saveConfig').at(-1)`);
    check('config save sends CAS revision and idempotency key', configRequest.expectedRevision === 3 && configRequest.patch.maxMembers === 20 && configRequest.patch.modelPolicyId === 'strict-v2' && /^config-/.test(configRequest.commandId), configRequest);

    await evaluate(`document.querySelector('[data-moss-leader-mode-option="commander"]').click()`);
    await waitFor(() => evaluate('window.__consoleDemo.controller.getState().settings.leaderMode.mode === "commander" && window.__consoleDemo.controller.getState().settings.leaderModeAction.pending === false'), { label: 'leader mode commander' });
    const commanderView = await evaluate(`({ effective: document.querySelector('[data-moss-leader-mode-effective]').getAttribute('data-moss-leader-mode-effective'), selected: document.querySelector('[data-moss-leader-mode-option][data-moss-leader-mode-selected="true"]')?.getAttribute('data-moss-leader-mode-option'), whitelist: document.querySelectorAll('[data-moss-leader-mode-whitelist-item]').length, receipt: document.querySelector('[data-moss-leader-mode-receipt]')?.getAttribute('data-moss-leader-mode-receipt') })`);
    check('commander mode shows authoritative readback, whitelist and receipt', commanderView.effective === 'commander' && commanderView.selected === 'commander' && commanderView.whitelist > 0 && commanderView.receipt === 'commander', commanderView);
    const submitCountBefore = await evaluate(`window.__consoleDemo.requests.filter((r) => r.kind === 'setLeaderMode').length`);
    await evaluate(`(() => { const b = document.querySelector('[data-moss-leader-mode-option="hero"]'); b.click(); const again = document.querySelector('[data-moss-leader-mode-option="normal"]'); again.click(); })()`);
    await waitFor(() => evaluate('window.__consoleDemo.controller.getState().settings.leaderMode.mode === "hero" && window.__consoleDemo.controller.getState().settings.leaderModeAction.pending === false'), { label: 'leader mode hero' });
    const heroView = await evaluate(`({ effective: document.querySelector('[data-moss-leader-mode-effective]').getAttribute('data-moss-leader-mode-effective'), blacklist: [...document.querySelectorAll('[data-moss-leader-mode-blacklist-item]')].map((n) => n.textContent), whitelistHidden: document.querySelector('[data-moss-leader-mode-whitelist]') === null, submits: window.__consoleDemo.requests.filter((r) => r.kind === 'setLeaderMode').length })`);
    check('hero mode hides whitelist, lists disabled tools and only one submit fires during pending', heroView.effective === 'hero' && heroView.whitelistHidden === true && heroView.blacklist.includes('dmt_arrange') && heroView.blacklist.includes('team_member') && heroView.submits === submitCountBefore + 1, { heroView, submitCountBefore });
    await screenshot('console-leader-mode-hero.png');
    await evaluate(`document.querySelector('[data-moss-leader-mode-option="normal"]').click()`);
    await waitFor(() => evaluate('window.__consoleDemo.controller.getState().settings.leaderMode.mode === "normal" && window.__consoleDemo.controller.getState().settings.leaderModeAction.pending === false'), { label: 'leader mode normal' });
    check('normal mode returns to unrestricted state with authoritative readback', (await evaluate(`document.querySelector('[data-moss-leader-mode-effective]').getAttribute('data-moss-leader-mode-effective')`)) === 'normal');
    await evaluate(`document.querySelector('[data-moss-coop-toggle]').click()`);
    await waitFor(() => evaluate('window.__consoleDemo.controller.getState().settings.coop.enabled === false && window.__consoleDemo.controller.getState().settings.coopAction.pending === false'), { label: 'coop off' });
    check('coop toggle reflects authoritative OFF state', (await evaluate(`document.querySelector('[data-moss-coop-toggle]').getAttribute('data-moss-coop-state')`)) === 'off');

    await evaluate(`document.querySelector('[data-moss-console-tab="collaboration"]').click()`);
    await waitFor(() => evaluate('window.__consoleDemo.controller.getState().collaboration.phase === "ready" && document.querySelectorAll("[data-moss-member-row]").length === 3'), { label: 'collab ready' });
    const collabView = await evaluate(`({ members: document.querySelectorAll('[data-moss-member-row]').length, sessions: document.querySelectorAll('[data-moss-session-row]').length, roles: document.querySelectorAll('[data-moss-role-row]').length, leader: document.querySelector('[data-moss-collab-leader-session]')?.getAttribute('data-moss-collab-leader-session') })`);
    check('collaboration page shows leader, roster, sessions and roles', collabView.members === 3 && collabView.sessions === 2 && collabView.roles === 4 && collabView.leader === 'leader-sess', collabView);
    await evaluate(`document.querySelector('[data-moss-member-add]').click()`);
    await waitFor(() => evaluate('Boolean(document.querySelector(\'[data-moss-collab-dialog="memberUpsert"]\'))'), { label: 'member dialog' });
    await evaluate(`(() => {
      const setInput = (name, value) => {
        const el = document.querySelector('[data-moss-collab-field="' + name + '"]');
        const proto = el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
        el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
      };
      setInput('memberId', 'dev-2');
      setInput('name', 'Developer 2');
      setInput('role', 'member');
      setInput('sessionId', 'sess-dev2');
      document.querySelector('[data-moss-collab-dialog-submit]').click();
    })()`);
    await waitFor(() => evaluate('window.__consoleDemo.controller.getState().collaboration.dialog === null && document.querySelectorAll("[data-moss-member-row]").length === 4 && window.__consoleDemo.controller.getState().collaboration.action.receipt?.tool === "collaboration.member.upsert"'), { label: 'member added' });
    const memberRequest = await evaluate(`window.__consoleDemo.requests.filter((item) => item.kind === 'upsertMember').at(-1)`);
    check('member add uses CAS and reloads authoritative roster', memberRequest.payload.memberId === 'dev-2' && memberRequest.payload.sessionId === 'sess-dev2' && memberRequest.options.expectedRosterRevision === 7 && Boolean(await evaluate(`document.querySelector('[data-moss-collab-receipt="collaboration.member.upsert"]')`)), memberRequest);
    await screenshot('console-collab.png');

    await evaluate(`document.querySelector('[data-moss-console-tab="ops"]').click()`);
    await waitFor(() => evaluate('window.__consoleDemo.controller.getState().ops.resources.health.phase === "ready" && window.__consoleDemo.controller.getState().ops.resources.backups.phase === "ready" && Boolean(document.querySelector("[data-moss-ops-backup]"))'), { label: 'ops ready' });
    const opsInitial = await evaluate(`({ health: document.querySelector('[data-moss-health-status]')?.getAttribute('data-moss-health-status'), backups: document.querySelectorAll('[data-moss-ops-backup]').length, exports: document.querySelectorAll('[data-moss-ops-export]').length, recoveryAbsent: Boolean(document.querySelector('[data-moss-ops-recovery-absent]')), inventory: document.querySelector('[data-moss-inventory-schema]')?.getAttribute('data-moss-inventory-schema') })`);
    check('ops page shows health, inventory, backups, exports and absent recovery', opsInitial.health === 'ready' && opsInitial.backups === 1 && opsInitial.exports === 1 && opsInitial.recoveryAbsent === true && opsInitial.inventory === '3', opsInitial);
    const opsAuth = await evaluate(`window.__consoleDemo.requests.filter((item) => item.kind === 'opsFetch').map((item) => ({ auth: item.authorization, credentials: item.credentials }))`);
    check('ops browser requests are same-origin without tokens', opsAuth.length >= 5 && opsAuth.every((item) => item.auth === null && item.credentials === 'same-origin'), opsAuth);
    await screenshot('console-ops.png');

    await evaluate(`document.querySelector('[data-moss-ops-verify="backup-20261225-01"]').click()`);
    await waitFor(() => evaluate('Boolean(document.querySelector(\'[data-moss-ops-verification="backup-20261225-01"] [data-moss-verify-degraded]\'))'), { label: 'backup verify degraded' });
    check('backup verify shows degraded materials without calling core invalid', await evaluate(`document.querySelector('[data-moss-verify-core="backup-20261225-01"]') === null && Boolean(document.querySelector('[data-moss-ops-verification="backup-20261225-01"] [data-moss-verify-core="valid"]'))`));

    await evaluate(`document.querySelector('[data-moss-ops-restore="backup-20261225-01"]').click()`);
    await waitFor(() => evaluate('Boolean(document.querySelector("[data-moss-ops-restore-preview]"))'), { label: 'restore preview' });
    await screenshot('console-restore.png');
    const preview = await evaluate(`({ canApply: document.querySelector('[data-moss-preview-can-apply]')?.getAttribute('data-moss-preview-can-apply'), coreValid: document.querySelector('[data-moss-preview-core-valid]')?.getAttribute('data-moss-preview-core-valid'), button: document.querySelector('[data-moss-ops-restore-apply]')?.textContent })`);
    check('restore preview is non-mutating and offers explicit apply', preview.canApply === 'true' && preview.coreValid === 'valid' && preview.button === '准备恢复', preview);
    await evaluate(`document.querySelector('[data-moss-ops-restore-apply]').click()`);
    await waitFor(() => evaluate('Boolean(document.querySelector("[data-moss-ops-confirm]"))'), { label: 'restore confirm' });
    check('restore first click only shows confirmation', (await evaluate(`window.__consoleDemo.requests.filter((item) => item.kind === 'opsFetch' && item.path.endsWith('/restores/apply')).length`)) === 0);
    await evaluate(`document.querySelector('[data-moss-ops-restore-apply]').click()`);
    await waitFor(() => evaluate('window.__consoleDemo.controller.getState().ops.action.receipt?.kind === "restoreApply" && window.__consoleDemo.controller.getState().ops.dialog === null'), { label: 'restore applied' });
    const restoreResult = await evaluate(`({ receipt: document.querySelector('[data-moss-ops-receipt="ops.restore.apply"]')?.getAttribute('data-moss-ops-receipt-executed'), snapshotRequired: Boolean(document.querySelector('[data-moss-ops-receipt] [data-moss-ops-restore-snapshot-required]')), recoveryVisible: window.__consoleDemo.controller.getState().ops.resources.recovery.data?.incarnation, tokens: Boolean(document.querySelector('[data-moss-recovery-tokens-invalidated]')) })`);
    check('restore apply confirms once, reports executed:true and requires fresh snapshot', restoreResult.receipt === 'true' && restoreResult.snapshotRequired === true && restoreResult.recoveryVisible === 'inc-2' && restoreResult.tokens === true, restoreResult);

    await evaluate(`document.querySelector('[data-moss-ops-cleanup]').click()`);
    await waitFor(() => evaluate('Boolean(document.querySelector(\'[data-moss-ops-dialog="cleanup"]\'))'), { label: 'cleanup dialog' });
    await evaluate(`document.querySelector('[data-moss-ops-dialog-submit]').click()`);
    await waitFor(() => evaluate('Boolean(document.querySelector("[data-moss-ops-confirm]"))'), { label: 'cleanup confirm' });
    await evaluate(`document.querySelector('[data-moss-ops-dialog-submit]').click()`);
    await waitFor(() => evaluate('window.__consoleDemo.controller.getState().ops.action.receipt?.kind === "cleanup" && window.__consoleDemo.controller.getState().ops.dialog === null'), { label: 'cleanup done' });
    const cleanupReceipt = await evaluate(`({ tool: document.querySelector('[data-moss-ops-receipt="ops.cleanup"]')?.getAttribute('data-moss-ops-receipt'), executed: document.querySelector('[data-moss-ops-receipt="ops.cleanup"]')?.getAttribute('data-moss-ops-receipt-executed') })`);
    check('cleanup requires destructive confirmation and reports executed receipt', cleanupReceipt.tool === 'ops.cleanup' && cleanupReceipt.executed === 'true', cleanupReceipt);
    await screenshot('console-ops-receipt.png');

    await evaluate(`document.querySelector('[data-moss-console-tab="audit"]').click()`);
    await waitFor(() => evaluate('window.__consoleDemo.controller.getState().audit.phase === "ready" && document.querySelectorAll("[data-moss-audit-item]").length === 2'), { label: 'audit ready' });
    const auditView = await evaluate(`({ projector: document.querySelector('[data-moss-audit-projector]')?.getAttribute('data-moss-audit-projector'), items: document.querySelectorAll('[data-moss-audit-item]').length, cooldown: Boolean(document.querySelector('[data-moss-audit-cooldown-rule]')), loadMore: Boolean(document.querySelector('[data-moss-audit-load-more]')) })`);
    check('audit page shows diagnostics, cooldown rule and paged items', auditView.projector === 's2-v1' && auditView.items === 2 && auditView.cooldown === true && auditView.loadMore === true, auditView);
    await evaluate(`document.querySelector('[data-moss-audit-kind]').value = 'finding'; document.querySelector('[data-moss-audit-kind]').dispatchEvent(new Event('change', { bubbles: true }))`);
    await waitFor(() => evaluate('window.__consoleDemo.controller.getState().audit.query.kind === "finding" && window.__consoleDemo.controller.getState().audit.query.loading === false && window.__consoleDemo.controller.getState().audit.query.loaded === true'), { label: 'audit kind finding' });
    const auditRequest = await evaluate(`window.__consoleDemo.requests.filter((item) => item.kind === 'auditQuery').at(-1)`);
    check('audit kind filter sends read-only kind query', auditRequest.request.kind === 'finding' && auditRequest.request.limit === 50, auditRequest);
    await screenshot('console-audit.png');

    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 500, height: 820, deviceScaleFactor: 1, mobile: true });
    await evaluate(`document.querySelector('[data-moss-console-tab="settings"]').click()`);
    await waitFor(() => evaluate('window.__consoleDemo.controller.getState().section === "settings" && document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1'), { label: 'narrow settings' });
    const narrow = await evaluate(`({ scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth, tabs: document.querySelectorAll('[data-moss-console-tab]').length, panel: document.querySelector('[data-moss-console]')?.getBoundingClientRect().width })`);
    check('narrow viewport keeps console readable without page overflow', narrow.scrollWidth <= narrow.clientWidth + 1 && narrow.tabs === 4 && narrow.panel <= 500, narrow);
    await screenshot('console-narrow.png');
    const exceptions = cdp.events.filter((event) => event.method === 'Runtime.exceptionThrown');
    check('no browser exceptions observed', exceptions.length === 0, exceptions.map((event) => event.params?.exceptionDetails?.text));
    const report = { ok: true, chrome: CHROME, viewport: { wide: [1100, 860], narrow: [500, 820] }, checks, screenshots: ['console-settings.png', 'console-collab.png', 'console-ops.png', 'console-restore.png', 'console-ops-receipt.png', 'console-audit.png', 'console-narrow.png'] };
    await fs.writeFile(path.join(outDir, 'console-smoke.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
  } finally {
    cdp?.close();
    try { chrome.kill(); } catch {}
    server.close();
    await new Promise((resolve) => setTimeout(resolve, 200));
    await fs.rm(userDir, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((error) => {
  console.error(error.stack || error);
  process.exitCode = 1;
});
