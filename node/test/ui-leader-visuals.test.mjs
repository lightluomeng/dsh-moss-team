import test from 'node:test';
import assert from 'node:assert/strict';
import { WORDMARK_LABELS, MOSS_GLYPH_PATH_D, wordmarkFor, glyphLayers, renderLeaderGlyph, renderWordmark, LEADER_MODE_VISUALS_CSS } from '../ui/leader-mode-visuals.js';

function walk(node, visit) { if (!node || typeof node !== 'object') return; if (Array.isArray(node)) { for (const c of node) walk(c, visit); return; } visit(node); if (node.children) for (const c of node.children) walk(c, visit); }
function findAll(root, pred) { const out = []; walk(root, (n) => { if (n.tag && n.props && pred(n)) out.push(n); }); return out; }
const byClass = (name) => (n) => String(n.props.className ?? '').split(' ').includes(name);

test('wordmark labels follow bound leader mode; non-leader rows stay TEAM', () => {
  assert.deepEqual(WORDMARK_LABELS, { normal: 'TEAM', commander: 'COMMANDER', hero: 'HERO' });
  assert.equal(wordmarkFor('normal', { leader: true }), 'TEAM');
  assert.equal(wordmarkFor('commander', { leader: true }), 'COMMANDER');
  assert.equal(wordmarkFor('hero', { leader: true }), 'HERO');
  assert.equal(wordmarkFor('hero', { leader: false }), 'TEAM');
  assert.equal(wordmarkFor('commander', { leader: false }), 'TEAM');
  assert.equal(wordmarkFor('bogus', { leader: true }), 'TEAM');
  const hero = renderWordmark('hero', { leader: true });
  assert.equal(hero.props['data-moss-team-wordmark'], 'HERO');
  assert.equal(hero.props['data-moss-leader-mode'], 'hero');
  const ink = findAll(hero, byClass('moss-team-wordmark-ink'))[0];
  assert.equal(ink.children[0], 'HERO');
  const nonLeader = renderWordmark('hero', { leader: false });
  assert.equal(nonLeader.props['data-moss-team-wordmark'], 'TEAM');
  assert.equal(nonLeader.props['data-moss-team-wordmark-bound'], 'false');
});

test('glyph variants: normal single base, commander burn layers, hero exactly one contour edge + fill on real M path', () => {
  assert.equal(MOSS_GLYPH_PATH_D.startsWith('M37.009 24.9146'), true);
  assert.equal(MOSS_GLYPH_PATH_D.length, 1093);
  assert.deepEqual(glyphLayers('normal'), ['base']);
  assert.deepEqual(glyphLayers('commander'), ['base', 'burn-trail', 'burn-head']);
  assert.deepEqual(glyphLayers('hero'), ['base', 'hero-fill', 'hero-edge']);

  const normal = renderLeaderGlyph('normal', { size: 16 });
  assert.equal(normal.props['data-moss-leader-glyph'], 'normal');
  assert.equal(findAll(normal, byClass('moss-glyph-burn')).length, 0);
  assert.equal(findAll(normal, byClass('moss-glyph-hero-edge')).length, 0);
  assert.equal(findAll(normal, byClass('moss-glyph-base')).length, 1);
  assert.equal(findAll(normal, byClass('moss-glyph-base'))[0].props.d, MOSS_GLYPH_PATH_D);

  const commander = renderLeaderGlyph('commander', { size: 16 });
  assert.equal(findAll(commander, byClass('moss-glyph-burn')).length, 2);
  assert.equal(findAll(commander, byClass('moss-glyph-burn')).every((n) => n.props.d === MOSS_GLYPH_PATH_D), true);
  assert.equal(findAll(commander, byClass('moss-glyph-hero-edge')).length, 0);
  assert.equal(findAll(commander, byClass('moss-glyph-hero-fill')).length, 0);

  const hero = renderLeaderGlyph('hero', { size: 14 });
  const edges = findAll(hero, byClass('moss-glyph-hero-edge'));
  assert.equal(edges.length, 1, 'hero must use exactly one contour stroke, no double stroke/glow');
  assert.equal(edges[0].props.d, MOSS_GLYPH_PATH_D);
  assert.equal(edges[0].props.fill, 'none');
  assert.match(edges[0].props.stroke, /^url\(#moss-hero-edge-14\)$/);
  assert.equal(findAll(hero, byClass('moss-glyph-burn')).length, 0);
  assert.equal(findAll(hero, byClass('moss-glyph-glow')).length, 0);
  assert.equal(findAll(hero, byClass('moss-glyph-hero-fill')).length, 1);
  assert.equal(findAll(hero, byClass('moss-glyph-hero-fill'))[0].props.d, MOSS_GLYPH_PATH_D);
  assert.match(findAll(hero, byClass('moss-glyph-hero-fill'))[0].props.fill, /^url\(#moss-hero-fill-14\)$/);
  assert.equal(findAll(hero, (n) => n.tag === 'linearGradient').length, 2);
  assert.equal(findAll(hero, (n) => n.tag === 'filter').length, 0);
  // real-size variants share the same structure and carry their size
  for (const size of [14, 16]) {
    const g = renderLeaderGlyph('hero', { size });
    assert.equal(g.props['data-moss-leader-glyph-size'], String(size));
    assert.equal(findAll(g, byClass('moss-glyph-hero-edge'))[0].props.stroke, 'url(#moss-hero-edge-' + size + ')');
  }
});

test('visuals CSS: 4.8s single contour animation, reduced-motion static, forced-colors hides decoration, no glow', () => {
  assert.match(LEADER_MODE_VISUALS_CSS, /\.moss-glyph-hero-edge\{[^}]*stroke-dasharray:26 74;animation:moss-glyph-hero-edge 4\.8s linear infinite;filter:none\}/);
  assert.match(LEADER_MODE_VISUALS_CSS, /@media \(prefers-reduced-motion: reduce\)\{\.moss-glyph-burn,\.moss-glyph-hero-edge\{animation:none !important\}/);
  assert.match(LEADER_MODE_VISUALS_CSS, /\.moss-leader-glyph-hero \.moss-glyph-hero-edge\{stroke-dasharray:none\}/);
  assert.match(LEADER_MODE_VISUALS_CSS, /@media \(forced-colors: active\)\{\.moss-glyph-burn,\.moss-glyph-hero-edge,\.moss-glyph-hero-fill\{display:none !important\}/);
  assert.equal(/drop-shadow|blur|backwards|reverse/.test(LEADER_MODE_VISUALS_CSS), false);
  assert.match(LEADER_MODE_VISUALS_CSS, /\.moss-team-wordmark\{[^}]*white-space:nowrap/);
});
