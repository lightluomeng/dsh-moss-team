import test from 'node:test';
import assert from 'node:assert/strict';
import { mapListPayload, orderCardsTree } from '../adapter/legacy-ui-bff.js';

function hostCard(id, parentId = null, extra = {}) {
  const digest = { parentId, childrenCount: extra.childCount ?? 0, openChildrenCount: extra.openChildCount ?? 0 };
  return {
    id,
    title: extra.title ?? id,
    descPreview: { text: '', truncated: false },
    status: extra.status ?? 'todo',
    kind: extra.kind ?? 'impl',
    weight: extra.weight ?? 2,
    flow: extra.flow ?? 'imp',
    stage: extra.stage ?? 'development',
    agent: extra.agent ?? null,
    assignTo: extra.assignTo ?? extra.agent ?? null,
    blocked: extra.blocked === true,
    waitFor: extra.waitFor ?? [],
    mailbox: false,
    updatedAt: extra.updatedAt ?? '2026-12-29T05:00:00.000Z',
    treeDigest: { ...digest, ...(extra.treeDigest ?? {}) },
  };
}

test('m355 host depth-first page order (parent, siblings by rank, then grandchildren) renders as a depth-first tree', () => {
  const cards = [
    hostCard('m1', null, { kind: 'scenario', status: 'todo', childCount: 2, openChildCount: 2 }),
    hostCard('m1.1', 'm1', { kind: 'module', status: 'todo', childCount: 1, openChildCount: 1 }),
    hostCard('m1.2', 'm1', { kind: 'module', status: 'todo' }),
    hostCard('m1.1.1', 'm1.1', { kind: 'analysis', status: 'todo', blocked: true, waitFor: ['user'] }),
  ];
  const payload = mapListPayload(cards);
  assert.deepEqual(payload.nodes.map(node => node.id), ['m1', 'm1.1', 'm1.1.1', 'm1.2']);
  assert.deepEqual(payload.nodes.map(node => node.depth), [0, 1, 2, 1]);
  assert.equal(payload.nodes[2].parentId, 'm1.1');
});

test('m355 sibling order and multiple roots keep their incoming order while subtrees stay grouped', () => {
  const cards = [
    hostCard('m2', null, { title: 'second root' }),
    hostCard('m1', null, { title: 'first root', childCount: 2 }),
    hostCard('m1.1', 'm1', { title: 'a' }),
    hostCard('m1.3', 'm1', { title: 'c' }),
    hostCard('m1.1.2', 'm1.1', { title: 'a-2' }),
    hostCard('m1.1.1', 'm1.1', { title: 'a-1' }),
    hostCard('m1.3.1', 'm1.3', { title: 'c-1' }),
    hostCard('m3', null, { title: 'third root' }),
  ];
  const ordered = orderCardsTree(cards).map(card => card.id);
  assert.deepEqual(ordered, ['m2', 'm1', 'm1.1', 'm1.1.2', 'm1.1.1', 'm1.3', 'm1.3.1', 'm3']);
});

test('m355 missing parent, orphans and cycles never drop or duplicate rows', () => {
  const cards = [
    hostCard('m1', null, { childCount: 1 }),
    hostCard('m1.1', 'm1', { childCount: 1 }),
    hostCard('m1.1.1', 'm1.1'),
    hostCard('m9', null, { childCount: 1 }),
    hostCard('m9.1.1', 'm9.1'),
    hostCard('m9.1', 'm9'),
    hostCard('c1', 'c2'),
    hostCard('c2', 'c1'),
  ];
  const ordered = orderCardsTree(cards);
  assert.equal(ordered.length, cards.length);
  assert.deepEqual(ordered.map(card => card.id).slice(0, 5), ['m1', 'm1.1', 'm1.1.1', 'm9', 'm9.1']);
  assert.deepEqual([...orderCardsTree(cards)].map(card => card.id).sort(), cards.map(card => card.id).sort());
});
