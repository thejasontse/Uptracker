// Guard: every graph.<x> access in the app bundles must exist on createGraph()'s
// public return object, and the clipboard/paste wiring must be registered.
//
// Why this exists: the library also builds an INTERNAL interactions object with
// extra members (screenToGraph, getSelectedNodes, getSelectedGroups) that are NOT
// part of the public API. Calling them throws a TypeError — and inside an event
// listener the browser swallows that error, so "copy does nothing across tabs"
// was the only visible symptom while same-tab paste kept working. Same class of
// bug as `graph.screenToGraph is not a function` crashing the append import.
// Executed by tests/test_graph_js.py so pytest reports it.

import { readFileSync } from 'fs';

const ROOT = new URL('../../', import.meta.url);
const R = (rel) => readFileSync(new URL(rel, ROOT), 'utf8');

// Public API = the member names of the object literal createGraph() returns.
const vendor = R('admin/vendor/nodegraph.js');
const body = vendor.slice(vendor.lastIndexOf('  return {\n'));
const publicNames = new Set([...body.matchAll(/^\s{4}(?:get\s+)?([A-Za-z_$][\w$]*)\s*[:(]/gm)].map((m) => m[1]));
if (publicNames.size < 30) {
  console.error('FAIL  could not read createGraph() public API surface — vendor file changed shape?');
  process.exit(1);
}

// Comments and string literals produce false hits (`nodegraph.js`, 'graph.pdf').
const stripNoise = (src) => src
  .replace(/\/\/[^\n]*/g, '')
  .replace(/'[^'\n]*'|"[^"\n]*"|`[^`]*`/g, "''");

let bad = 0;
const check = (cond, label) => {
  if (!cond) bad++;
  console.log(`${cond ? 'OK  ' : 'BAD '} ${label}`);
};

for (const f of ['admin/js/graph.js', 'designer/js/designer.js', 'dashboard/js/graph.js']) {
  const src = stripNoise(R(f));
  for (const name of new Set([...src.matchAll(/\bgraph\.([A-Za-z_$][\w$]*)(?![\w$])/g)].map((m) => m[1]))) {
    check(publicNames.has(name), `${f}: graph.${name} is public`);
  }
}

// Clipboard wiring: the copy/paste handlers must stay registered in the capture
// phase (the library binds window keydown in the bubble phase, at vendor line
// ~3956) and must never reach for the internal selection/viewport members.
const wiring = {
  'admin/js/graph.js': [
    [/addEventListener\('keydown', onCopyKeydown, true\)/, 'copy keydown (capture)'],
    [/addEventListener\('keydown', onPasteKeydown, true\)/, 'paste keydown (capture)'],
    [/addEventListener\('paste', onPasteEvent, true\)/, 'paste event (document capture)'],
  ],
  'designer/js/designer.js': [
    [/addEventListener\('keydown',[\s\S]{0,200}[!=]== 'c'[\s\S]{0,800}\}, true\)/, 'copy keydown (capture)'],
    [/addEventListener\('keydown',[\s\S]{0,200}[!=]== 'v'[\s\S]{0,800}stopPropagation[\s\S]{0,300}\}, true\)/, 'paste keydown (capture)'],
    [/addEventListener\('paste',[\s\S]*?clipboardData[\s\S]*?\}, true\)/, 'paste event (document capture)'],
  ],
};
for (const [f, checks] of Object.entries(wiring)) {
  const src = R(f);
  for (const [re, label] of checks) check(re.test(src), `${f}: ${label}`);
  for (const internal of ['getSelectedNodes', 'getSelectedGroups', 'screenToGraph']) {
    check(!new RegExp(`\\bgraph\\.${internal}\\b`).test(src), `${f}: does not use internal graph.${internal}`);
  }
}

console.log(bad ? `\n${bad} PROBLEM(S)` : `\nall clear (${publicNames.size} public members checked)`);
process.exit(bad ? 1 : 0);
