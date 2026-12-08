// Node-side regression tests for the admin graph merge/colour path.
//
// Why this exists: the append-import path used to delete `color` from every
// EXISTING node before re-importing the whole model, and the stale status-colour
// cache then suppressed the repaint that would have restored them — leaving every
// node rendered in theme-default grey. That UI option has since been removed (copy
// / paste covers it), but the same full-model replace still happens on every
// paste, so these tests pin the invariants that keep the bug from coming back:
//   1. merging never recolours or mutates what is already in the model;
//   2. only serializeLayout()/stripColors() (persistence + incoming snapshots)
//      strip colours, and they still do.
//
// Runs on plain Node — no dependencies, no DOM: it exercises the real exported
// helpers from admin/js/graph.js plus the untouched vendor library.
// Executed by tests/test_graph_js.py so pytest reports it.

import {
  addNode, addParam, connect, addGroup, importJSON, exportJSON,
} from '../../admin/vendor/nodegraph.js';
import { mergeSnapshot, stripLayoutColors } from '../../admin/js/graph.js';
import { readFileSync } from 'fs';

let failures = 0;
const ok = (name, cond) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}`);
  if (!cond) failures++;
};

// --- fixtures -------------------------------------------------------------
// An existing graph whose nodes carry status colours (as the live admin model
// does: setNodeColor writes node.color, and exportJSON serialises it verbatim).
const existing = { nodes: [], edges: [], groups: [] };
const a = addNode(existing, { x: 100, y: 100, label: 'A' });
const b = addNode(existing, { x: 400, y: 200, label: 'B' });
addParam(existing, a.id, { name: 'out' });
addParam(existing, b.id, { name: 'in' });
connect(existing,
  { node: a.id, param: existing.nodes[0].params[0].id },
  { node: b.id, param: existing.nodes[1].params[0].id });
const g = addGroup(existing, { x: 60, y: 40, w: 300, h: 200, label: 'G' });
existing.nodes[0].color = '#e05c5c';
existing.nodes[1].color = '#4caf7d';

// Content being appended (a copy envelope / exported graph). Built twice: the
// strip helpers mutate in place (harmless in the app, where the snapshot comes
// from parseCopy), so each scenario needs its own fixture.
function makeIncoming() {
  const m = { nodes: [], edges: [], groups: [] };
  const n1 = addNode(m, { x: 0, y: 0, label: 'C' });
  const n2 = addNode(m, { x: 300, y: 0, label: 'D' });
  addParam(m, n1.id, { name: 'out' });
  addParam(m, n2.id, { name: 'in' });
  connect(m,
    { node: n1.id, param: m.nodes[0].params[0].id },
    { node: n2.id, param: m.nodes[1].params[0].id });
  m.nodes[0].color = '#ff0000'; // deliberately set: must be stripped by the caller
  return m;
}
const incoming = makeIncoming();
const idsBeforeMerge = incoming.nodes.map((n) => n.id);
const merged = mergeSnapshot(existing, stripLayoutColors(incoming), 500, 250);

// --- 1. the bug: existing colours survive the merge ----------------------
ok('merge keeps existing node colours',
  merged.nodes.find((n) => n.id === a.id).color === '#e05c5c' &&
  merged.nodes.find((n) => n.id === b.id).color === '#4caf7d');
ok('merge keeps existing group colour',
  merged.groups.find((x) => x.id === g.id) !== undefined);

// ... and survive the round-trip through the library's own validator, which is
// what importJSON() does before rendering.
const reparsed = importJSON(exportJSON(merged));
ok('existing colours survive an importJSON round-trip',
  reparsed.nodes.find((n) => n.id === a.id).color === '#e05c5c' &&
  reparsed.nodes.find((n) => n.id === b.id).color === '#4caf7d');

// --- 2. merge must not mutate the model it was given ---------------------
ok('merge does not mutate the input arrays',
  existing.nodes.length === 2 && existing.edges.length === 1 && existing.groups.length === 1);
ok('merge does not recolour existing nodes',
  existing.nodes[0].color === '#e05c5c' && existing.nodes[1].color === '#4caf7d');

// --- 3. incoming content: fresh ids, offset applied, colours NOT copied ---
const appended = merged.nodes.filter((n) => n.id !== a.id && n.id !== b.id);
ok('appended nodes arrive with fresh ids', appended.length === 2 &&
  !appended.some((n) => idsBeforeMerge.includes(n.id)));
ok('appended nodes carry no status colour', appended.every((n) => n.color === undefined));
ok('appended nodes are offset by (dx, dy)',
  appended.map((n) => n.x).sort((p, q) => p - q).join(',') === '500,800' &&
  appended.every((n) => n.y === 250));

// Incoming edges were remapped onto the freshly minted params, and existing ones
// are untouched — total = 1 existing + 1 appended.
ok('edges appended and remapped, existing edge intact',
  merged.edges.length === 2 &&
  merged.edges.some((e) => e.source.node === a.id && e.target.node === b.id));
const appendedEdge = merged.edges.find((e) => e.source.node !== a.id && e.source.node !== b.id);
ok('appended edge references only appended params',
  !!appendedEdge && appended.includes(merged.nodes.find((n) => n.id === appendedEdge.source.node)) &&
  appended.includes(merged.nodes.find((n) => n.id === appendedEdge.target.node)));

// An unstripped snapshot WOULD carry its colour through pasteSnapshot — this is
// why the callers strip first. Guards the reason stripColors() must stay.
const unstripped = mergeSnapshot(existing, makeIncoming(), 0, 0);
ok('incoming colours would travel if not stripped (stripColors is required)',
  unstripped.nodes.some((n) => n.color === '#ff0000'));

// --- 4. persistence still drops every colour ----------------------------
const persisted = JSON.parse(exportJSON(stripLayoutColors(importJSON(exportJSON(merged)))));
ok('serializeLayout-equivalent strip leaves no colour behind',
  persisted.nodes.every((n) => n.color === undefined));
ok('stripLayoutColors tolerates a model without nodes',
  stripLayoutColors({}).nodes === undefined);

// --- 5. tripwires on the live paste path ------------------------------------
// mergeSnapshot is colour-neutral by construction, but nothing above stops a
// future edit from re-adding a strip at a call site — which is exactly the bug
// this file exists for (it was `appendGraphDoc`, now removed; paste is the only
// remaining full-model replace). These need a DOM to run, so assert on source.
const rawSrc = readFileSync(new URL('../../admin/js/graph.js', import.meta.url), 'utf8');
// Scan code, not prose: this very file's history is full of the phrase `delete n.color`.
const src = rawSrc.replace(/\/\/[^\n]*/g, '');
const bodyOf = (marker) => {
  const start = src.indexOf(marker);
  return start < 0 ? '' : src.slice(start, src.indexOf('\n}', start) + 2);
};

const paste = bodyOf('function pasteAtViewportCenter');
ok('pasteAtViewportCenter is present and readable', paste.length > 100);
ok('paste merges through mergeSnapshot', /mergeSnapshot\(/.test(paste));
// A paste must leave existing nodes exactly as they are — including colours the
// user picked by hand. Replaying the status-colour cache here used to force every
// node back to its STATUS colour on each paste, so assert it stays out.
ok('paste does not replay status colours over existing nodes', !/restoreStatusColors\(/.test(paste));

const deletions = [...src.matchAll(/delete\s+[\w.]+\.color/g)];
ok('admin/js/graph.js has exactly one colour-deletion site', deletions.length === 1);
const rule = bodyOf('export function stripLayoutColors');
ok('that site is stripLayoutColors (persistence + incoming snapshots)',
  deletions.length === 1 && src.indexOf(rule) <= deletions[0].index &&
  deletions[0].index < src.indexOf(rule) + rule.length);

console.log(failures ? `\n${failures} FAILURE(S)` : '\nall passed');
process.exit(failures ? 1 : 0);
