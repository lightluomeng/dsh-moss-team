import { h } from './view.js';

export const WORDMARK_LABELS = Object.freeze({ normal: 'TEAM', commander: 'COMMANDER', hero: 'HERO' });
export const MOSS_GLYPH_PATH_D = "M37.009 24.9146 C37.009 24.2557 37.5431 23.7217 38.2019 23.7217 H49.9385 C50.5974 23.7217 51.1315 24.2557 51.1315 24.9146 V32.2003 C51.1315 32.8043 51.621 33.2938 52.225 33.2938 H61.8469 C62.4757 33.2938 62.9855 33.8037 62.9855 34.4325 V41.7576 C62.9855 41.9965 62.8769 42.2225 62.6903 42.3717 L51.0601 51.6708 C50.7279 51.9364 50.5998 52.3828 50.7405 52.7841 C50.8812 53.1854 51.2601 53.454 51.6853 53.454 H61.8378 C62.4717 53.454 62.9855 53.9679 62.9855 54.6017 V61.7738 C62.9855 62.0081 62.8786 62.2295 62.6952 62.3752 L45.4652 76.0649 C45.2941 76.2008 45.0821 76.2747 44.8636 76.2747 H38.1875 C37.5366 76.2747 37.009 75.7471 37.009 75.0963 V67.82 C37.009 67.5742 37.1202 67.3416 37.3114 67.1872 L48.8144 57.8985 C49.1406 57.6351 49.2653 57.1947 49.1256 56.7994 C48.986 56.4042 48.6123 56.1399 48.193 56.1399 H38.2417 C37.5609 56.1399 37.009 55.588 37.009 54.9072 V47.8015 C37.009 47.5588 37.1199 47.3294 37.31 47.1786 L47.5558 39.0479 C47.9359 38.7463 48.0836 38.2371 47.9239 37.7788 C47.7641 37.3206 47.3319 37.0136 46.8466 37.0136 H41.7536 C39.1332 37.0136 37.009 34.8894 37.009 32.269 Z";

export function wordmarkFor(mode, { leader = true } = {}) {
  if (!leader) return 'TEAM';
  return WORDMARK_LABELS[mode] ?? 'TEAM';
}

export function glyphLayers(mode) {
  if (mode === 'commander') return ['base', 'burn-trail', 'burn-head'];
  if (mode === 'hero') return ['base', 'hero-fill', 'hero-edge'];
  return ['base'];
}

const gradientIdFor = (px) => 'moss-hero-edge-' + px;
const fillIdFor = (px) => 'moss-hero-fill-' + px;

export function renderLeaderGlyph(mode, { size = 16, title = '' } = {}) {
  const normalized = mode === 'commander' || mode === 'hero' ? mode : 'normal';
  const px = Number.isFinite(size) ? size : 16;
  const layers = glyphLayers(normalized);
  const gradientId = gradientIdFor(px);
  const fillId = fillIdFor(px);
  const defs = normalized === 'hero' ? h('defs', null,
    h('linearGradient', { id: gradientId, x1: '0', y1: '0', x2: '1', y2: '1' },
      h('stop', { offset: '0', 'stop-color': '#67E8F9' }), h('stop', { offset: '0.34', 'stop-color': '#A78BFA' }),
      h('stop', { offset: '0.68', 'stop-color': '#F0ABFC' }), h('stop', { offset: '1', 'stop-color': '#FDE68A' })),
    h('linearGradient', { id: fillId, x1: '0', y1: '0', x2: '0.8', y2: '1' },
      h('stop', { offset: '0', 'stop-color': '#E0E7FF', 'stop-opacity': '.42' }), h('stop', { offset: '.42', 'stop-color': '#C4B5FD', 'stop-opacity': '.26' }),
      h('stop', { offset: '1', 'stop-color': '#7DD3FC', 'stop-opacity': '.12' }))) : null;
  const children = [
    defs,
    ...(normalized === 'hero' ? [h('path', { className: 'moss-glyph-ink', d: MOSS_GLYPH_PATH_D, fill: 'currentColor' })] : []),
    ...(normalized === 'normal' || normalized === 'commander' ? [h('path', { className: 'moss-glyph-base', d: MOSS_GLYPH_PATH_D, fill: 'currentColor' })] : []),
    ...(normalized === 'commander' ? [
      h('path', { className: 'moss-glyph-burn moss-glyph-burn-trail', d: MOSS_GLYPH_PATH_D, fill: 'none', pathLength: '100' }),
      h('path', { className: 'moss-glyph-burn moss-glyph-burn-head', d: MOSS_GLYPH_PATH_D, fill: 'none', pathLength: '100' }),
    ] : []),
    ...(normalized === 'hero' ? [
      h('path', { className: 'moss-glyph-hero-fill', d: MOSS_GLYPH_PATH_D, fill: 'url(#' + fillId + ')' }),
      h('path', { className: 'moss-glyph-hero-edge', d: MOSS_GLYPH_PATH_D, fill: 'none', stroke: 'url(#' + gradientId + ')', pathLength: '100' }),
    ] : []),
  ];
  return h('span', {
    className: 'moss-leader-glyph moss-leader-glyph-' + normalized,
    'data-moss-leader-glyph': normalized,
    'data-moss-leader-glyph-size': String(px),
    role: 'img',
    'aria-label': title || ('MOSS ' + normalized + ' glyph'),
    style: 'width:' + px + 'px;height:' + Math.round(px * 72 / 42) + 'px',
  }, h('svg', { xmlns: 'http://www.w3.org/2000/svg', viewBox: '29 14 42 72', width: px, height: Math.round(px * 72 / 42), 'aria-hidden': 'true', focusable: 'false' }, ...children));
}

export function renderWordmark(mode, { leader = true, attrs = {} } = {}) {
  const label = wordmarkFor(mode, { leader });
  const normalized = leader && WORDMARK_LABELS[mode] ? mode : 'normal';
  return h('span', {
    className: 'moss-team-wordmark moss-team-wordmark-' + normalized,
    'data-moss-team-wordmark': label,
    'data-moss-leader-mode': normalized,
    'data-moss-team-wordmark-bound': leader ? 'true' : 'false',
    'aria-hidden': 'true',
    ...attrs,
  }, h('span', { className: 'moss-team-wordmark-ink', 'data-moss-team-wordmark-ink': label }, label));
}

export const LEADER_MODE_VISUALS_CSS = [
  '.moss-leader-glyph{display:inline-flex;align-items:center;justify-content:center;line-height:0;flex:none}',
  '.moss-leader-glyph svg{display:block;overflow:visible}',
  '.moss-leader-glyph .moss-glyph-burn{display:none}',
  '.moss-leader-glyph-commander .moss-glyph-burn{display:block;stroke-linecap:round;opacity:0}',
  '.moss-leader-glyph-commander .moss-glyph-burn-trail{stroke:#A78BFA;stroke-width:2.4;opacity:.55;stroke-dasharray:18 82;animation:moss-glyph-burn 2.4s linear infinite}',
  '.moss-leader-glyph-commander .moss-glyph-burn-head{stroke:#67E8F9;stroke-width:2.6;stroke-dasharray:6 94;animation:moss-glyph-burn 2.4s linear infinite}',
  '.moss-leader-glyph-hero .moss-glyph-ink{display:none}',
  '.moss-leader-glyph-hero .moss-glyph-hero-fill{fill-opacity:1}',
  '.moss-leader-glyph-hero .moss-glyph-hero-edge{stroke-width:2.2;stroke-linecap:round;stroke-dasharray:26 74;animation:moss-glyph-hero-edge 4.8s linear infinite;filter:none}',
  '.moss-team-wordmark{display:inline-flex;align-items:center;justify-content:center;flex:none;max-width:100%;overflow:hidden;font-style:italic;font-weight:700;letter-spacing:.02em;white-space:nowrap}',
  '.moss-team-wordmark-ink{display:inline-block;white-space:nowrap;line-height:1}',
  '.moss-team-wordmark-normal .moss-team-wordmark-ink{color:#4C1D95}',
  '.moss-team-wordmark-commander .moss-team-wordmark-ink{color:#7C3AED}',
  '.moss-team-wordmark-hero .moss-team-wordmark-ink{color:#0E7490}',
  '@media (prefers-reduced-motion: reduce){.moss-glyph-burn,.moss-glyph-hero-edge{animation:none !important}.moss-leader-glyph-hero .moss-glyph-hero-edge{stroke-dasharray:none}}',
  '@media (forced-colors: active){.moss-glyph-burn,.moss-glyph-hero-edge,.moss-glyph-hero-fill{display:none !important}.moss-leader-glyph-hero .moss-glyph-ink{display:inline !important}}',
  '@keyframes moss-glyph-hero-edge{to{stroke-dashoffset:-100}}',
  '@keyframes moss-glyph-burn{to{stroke-dashoffset:-100}}',
].join('\n');

export function heroFillGradientDef() {
  return h('defs', null, h('linearGradient', { id: 'moss-hero-fill', x1: '0', y1: '0', x2: '0.8', y2: '1' },
    h('stop', { offset: '0', 'stop-color': '#E0E7FF', 'stop-opacity': '.42' }), h('stop', { offset: '.42', 'stop-color': '#C4B5FD', 'stop-opacity': '.26' }), h('stop', { offset: '1', 'stop-color': '#7DD3FC', 'stop-opacity': '.12' })));
}
