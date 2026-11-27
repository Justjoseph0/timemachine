#!/usr/bin/env node
'use strict';
const fs = require('fs');
const path = require('path');
const T = require('../src/store');

const [cmd, dir, arg] = process.argv.slice(2);
const usage = () => { console.error('usage: timewatch <watch|snapshot|list|restore> <folder> [snapshot-id|latest]'); process.exit(2); };
if (!cmd || !dir) usage();
const root = path.resolve(dir);
if (!fs.existsSync(root)) { console.error('no such folder: ' + root); process.exit(1); }
const log = (m) => console.log(`${new Date().toISOString()} ${m}`);
const fmt = (n) => (n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(1) + ' KB' : (n / 1048576).toFixed(1) + ' MB');

if (cmd === 'snapshot') {
  const r = T.snapshot(root);
  console.log(r.id ? `snapshot ${r.id}: ${r.files} files, ${r.newObjects} new objects` : 'no changes since last snapshot');
} else if (cmd === 'list') {
  const ids = T.listIds(root);
  if (!ids.length) console.log('no snapshots');
  for (const id of ids) {
    const m = T.loadSnapshot(root, id);
    const v = Object.values(m.files);
    console.log(`${id}  ${m.time}  ${String(v.length).padStart(4)} files  ${fmt(v.reduce((a, f) => a + f.size, 0))}`);
  }
} else if (cmd === 'restore') {
  if (!arg) usage();
  const r = T.restore(root, arg);
  console.log(`restored snapshot ${r.id}: ${r.files} files (${r.written} rewritten)` + (r.savedAs ? `; previous state saved as ${r.savedAs}` : ''));
} else if (cmd === 'watch') {
  const DEBOUNCE = Number(process.env.TW_DEBOUNCE) || 300;   // quiet period before snapshotting
  const MAXWAIT = 3000;                                      // never postpone longer than this under constant edits
  const stale = T.cleanTmp(root);
  log(`started; cleaned ${stale} stale temp file(s)`);
  let timer = null, first = 0, lastSig = null;
  const run = () => {
    timer = null; first = 0;
    try {
      const r = T.snapshot(root);
      lastSig = r.sig;
      if (r.id) log(`snapshot ${r.id}: ${r.files} files, ${r.newObjects} new objects`);
    } catch (e) { log('snapshot failed: ' + e.message); timer = setTimeout(run, 1000); }
  };
  const trigger = () => {
    const now = Date.now(); if (!first) first = now;
    clearTimeout(timer);
    timer = setTimeout(run, Math.max(0, Math.min(DEBOUNCE, first + MAXWAIT - now)));
  };
  run();
  fs.watch(root, { recursive: true }, (_ev, name) => { if (name && name.split(path.sep)[0] === T.STORE) return; trigger(); });
  // fs.watch can drop events; a cheap stat-only poll is the safety net.
  setInterval(() => { try { if (T.signature(T.scan(root)) !== lastSig) trigger(); } catch { /* mid-change; next tick */ } }, 1000);
} else usage();
