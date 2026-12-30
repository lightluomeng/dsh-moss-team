import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const nodeDir = path.resolve(here, '..');
const legacy = fs.readFileSync(path.join(nodeDir, 'dsh-ui', 'legacy-client.js'), 'utf8');
const unified = fs.readFileSync(path.join(nodeDir, 'client-unified.js'), 'utf8');

test('m337 migration notice: full-card overlay, single row icon/title/hint and tokenized primary/ghost buttons', () => {
  for (const source of [legacy, unified]) {
    for (const marker of [
      'data-moss-migration-notice',
      'data-moss-migration-surface": "input-overlay"',
      'data-moss-migration-session',
      'data-moss-migration-text',
      'data-moss-migration-hint',
      'data-moss-migration-send',
      'data-moss-migration-dismiss',
      '仅向 leader 发送迁移提示，不会自动导入或删除旧数据。',
      '检测到旧格式的活跃任务数据，是否开始迁移？',
      'role: "status"',
      'const overlayStyle = cardHeight > 0 ? { height: `${cardHeight}px` } : { minHeight: "56px" };',
      'moss-migration-icon',
      'moss-migration-copy',
      'moss-migration-title',
      'moss-migration-hint',
      'moss-migration-actions',
      'moss-migration-primary',
      'moss-migration-ghost',
      '"/moss-team/client/migration/notice/send"',
      'state.sending ? "正在发送…" : "开始迁移"',
      'phase: "hidden"',
      'state.error ? state.status :',
    ]) assert.equal(source.includes(marker), true, 'missing migration notice marker: ' + marker);
    assert.equal(source.includes('trailingInset'), false, 'migration notice must not measure a trailing inset');
  }
});

test('m337 migration notice: CSS uses theme tokens for icon, primary/ghost buttons, focus ring, hover, narrow wrap and reduced motion', () => {
  const cssStart = legacy.indexOf('const MOSS_MIGRATION_CSS = ');
  const cssEnd = legacy.indexOf(';\n', cssStart);
  assert.equal(cssStart > 0 && cssEnd > cssStart, true);
  const cssText = legacy.slice(cssStart, cssEnd);
  const css = JSON.parse(cssText.slice('const MOSS_MIGRATION_CSS = '.length));
  for (const marker of [
    '.moss-migration-notice{position:absolute;top:0;left:0;right:0;z-index:30',
    'display:flex;flex-wrap:wrap;align-items:center',
    '.moss-migration-notice .moss-migration-icon{',
    'width:16px;height:16px;color:var(--dsw-alias-state-business-primary)',
    '.moss-migration-notice .moss-migration-title{',
    '.moss-migration-notice .moss-migration-hint{color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px',
    '.moss-migration-notice .moss-migration-actions{',
    'margin-left:auto',
    'background:var(--dsw-alias-state-business-primary)',
    'color:var(--dsw-alias-label-on-color)',
    'height:28px;padding:0 12px;border:0;border-radius:999px',
    'font-size:12px;line-height:28px;font-weight:500',
    '.moss-migration-primary:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 86%,var(--dsw-alias-label-on-color))}',
    '.moss-migration-primary:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}',
    '.moss-migration-primary:disabled{opacity:.55;cursor:default}',
    '.moss-migration-notice .moss-migration-ghost{',
    'border:0;border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary)',
    '.moss-migration-ghost:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
    '.moss-migration-ghost:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}',
    '@media (prefers-reduced-motion: no-preference){.moss-migration-notice{animation:moss-migration-in 180ms ease-out}}',
    '@keyframes moss-migration-in{from{opacity:0;transform:translateY(3px)}to{opacity:1;transform:translateY(0)}}',
    '@media (max-width:560px){.moss-migration-notice{align-items:flex-start;padding:10px 12px}',
    '.moss-migration-actions{flex:1 1 100%;justify-content:flex-end;margin-left:0}',
  ]) assert.equal(css.includes(marker), true, 'missing migration notice CSS marker: ' + marker);
  for (const forbidden of ['#7c3aed', 'rgba(124', 'rgba(127,127,127', 'rgba(255,255,255', '#18181b', '#1a1a2e']) assert.equal(css.includes(forbidden), false, 'migration notice CSS must not hardcode color: ' + forbidden);
  const bodyStart = legacy.indexOf('function MigrationNoticeDockBody(');
  const bodyEnd = legacy.indexOf('function apply(ctx, config = {}) {', bodyStart);
  const body = legacy.slice(bodyStart, bodyEnd);
  for (const forbidden of ['124,58,237', '124, 58, 237', '7c3aed', '7C3AED', 'rgba(127,127,127']) assert.equal(body.includes(forbidden), false, 'migration notice component must not hardcode color: ' + forbidden);
  assert.match(legacy, /h\("svg", \{ width: 16, height: 16, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor"/);
});
