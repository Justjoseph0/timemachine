'use strict';
// timewatch core: content-addressed snapshots of a folder.
//
// Layout inside <root>/.timewatch/
//   objects/ab/<sha256>   file contents, named by their own hash (so identical content is stored once)
//   snapshots/000001.json manifest: relative path -> {hash,size}, plus the list of directories
//   tmp/<pid>-...tmp      staging area; every write goes here first, is fsync'd, then renamed into place
//
// Crash safety rests on one rule: a file only ever appears under its final name via an atomic
// rename of a fully written, fsync'd temp file. A kill at any instant therefore leaves either
// nothing or a complete file, never a partial one. A manifest is renamed into place only after
// every object it references is durable, so a snapshot never points at missing data.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const STORE = '.timewatch';
const sleepCell = new Int32Array(new SharedArrayBuffer(4));
const sleep = (ms) => Atomics.wait(sleepCell, 0, 0, ms);
let tmpCounter = 0;

// Test-only fault injection (inactive unless env vars are set): random tiny delays and
// random hard self-kills at the dangerous points inside a snapshot.
function hook(name) {
  const p = Number(process.env.TW_CRASH_PROB) || 0;
  if (p && Math.random() < p) {
    if (process.env.TW_CRASHLOG) fs.appendFileSync(process.env.TW_CRASHLOG, name + '\n');
    process.kill(process.pid, 'SIGKILL');
  }
  if (process.env.TW_CHAOS) sleep(Math.floor(Math.random() * 3));
}

// Windows can transiently refuse rename/unlink (antivirus, indexers); retry briefly.
function retry(fn) {
  for (let i = 0; ; i++) {
    try { return fn(); } catch (e) {
      if (i < 40 && ['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) { sleep(5 * (i + 1)); continue; }
      throw e;
    }
  }
}

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const paths = (root) => ({
  store: path.join(root, STORE),
  objects: path.join(root, STORE, 'objects'),
  snaps: path.join(root, STORE, 'snapshots'),
  tmp: path.join(root, STORE, 'tmp'),
});

function writeAtomic(dest, data, tmpDir, tag) {
  fs.mkdirSync(tmpDir, { recursive: true });
  const tmp = path.join(tmpDir, `${process.pid}-${Date.now()}-${tmpCounter++}.tmp`);
  const fd = fs.openSync(tmp, 'wx');
  try {
    const mid = data.length >> 1;
    fs.writeSync(fd, data, 0, mid);
    hook(tag + '-halfwritten');           // a kill here leaves a half-written *temp* file only
    fs.writeSync(fd, data, mid, data.length - mid);
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  hook(tag + '-before-rename');
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  retry(() => fs.renameSync(tmp, dest));
}

function objectPath(root, hash) { return path.join(paths(root).objects, hash.slice(0, 2), hash); }

// Returns true if a new object was written, false if it was already stored.
function putObject(root, hash, data) {
  const dest = objectPath(root, hash);
  try { if (fs.statSync(dest).size === data.length) return false; } catch (e) { if (e.code !== 'ENOENT') throw e; }
  writeAtomic(dest, data, paths(root).tmp, 'obj');
  return true;
}

function readObject(root, hash) {
  const data = fs.readFileSync(objectPath(root, hash));
  if (sha256(data) !== hash) throw new Error(`object ${hash} is corrupt`);
  return data;
}

// Walk the folder (excluding the store). Returns {files: Map(rel -> {size,mtimeMs}), dirs: [rel]}.
function scan(root) {
  const files = new Map(); const dirs = [];
  (function walk(rel) {
    const abs = rel ? path.join(root, rel) : root;
    for (const ent of fs.readdirSync(abs, { withFileTypes: true })) {
      const r = rel ? rel + '/' + ent.name : ent.name;
      if (!rel && ent.name === STORE) continue;
      if (ent.isDirectory()) { dirs.push(r); walk(r); }
      else if (ent.isFile()) { const st = fs.statSync(path.join(root, r)); files.set(r, { size: st.size, mtimeMs: st.mtimeMs }); }
      // symlinks and other special files are ignored
    }
  })('');
  dirs.sort();
  return { files, dirs };
}
function signature(s) {
  return [...s.files].sort(([a], [b]) => (a < b ? -1 : 1)).map(([p, v]) => `${p}|${v.size}|${v.mtimeMs}`).join('\n') + '\n#\n' + s.dirs.join('\n');
}

function listIds(root) {
  try { return fs.readdirSync(paths(root).snaps).filter((n) => /^\d{6}\.json$/.test(n)).map((n) => n.slice(0, 6)).sort(); }
  catch (e) { if (e.code === 'ENOENT') return []; throw e; }
}
function loadSnapshot(root, id) {
  return JSON.parse(fs.readFileSync(path.join(paths(root).snaps, String(id).padStart(6, '0') + '.json'), 'utf8'));
}

// Take a snapshot if anything changed since the last one. Returns {sig, id|null, files, newObjects}.
function snapshot(root) {
  for (let attempt = 0; attempt < 100; attempt++) {
    let s1, s2; const data = new Map();
    try {
      s1 = scan(root);
      for (const rel of s1.files.keys()) data.set(rel, fs.readFileSync(path.join(root, rel)));
      s2 = scan(root);
    } catch (e) { if (e.code === 'ENOENT') { sleep(5); continue; } throw e; }  // something vanished mid-scan
    const sig = signature(s1);
    if (sig !== signature(s2)) { sleep(5); continue; }   // folder changed while reading: take a consistent view
    const files = {}; let newObjects = 0;
    for (const [rel, buf] of data) { const hash = sha256(buf); files[rel] = { hash, size: buf.length }; }
    const ids = listIds(root);
    if (ids.length) {
      const last = loadSnapshot(root, ids[ids.length - 1]);
      if (JSON.stringify(last.files) === JSON.stringify(files) && JSON.stringify(last.dirs) === JSON.stringify(s1.dirs)) {
        return { sig, id: null, files: data.size, newObjects: 0 };
      }
    }
    const done = new Set();
    for (const [rel, buf] of data) {
      const h = files[rel].hash;
      if (done.has(h)) continue; done.add(h);
      if (putObject(root, h, buf)) newObjects++;
    }
    hook('after-objects');
    const id = String(ids.length ? Number(ids[ids.length - 1]) + 1 : 1).padStart(6, '0');
    const manifest = { version: 1, id, time: new Date().toISOString(), files, dirs: s1.dirs };
    writeAtomic(path.join(paths(root).snaps, id + '.json'), Buffer.from(JSON.stringify(manifest)), paths(root).tmp, 'manifest');
    return { sig, id, files: data.size, newObjects };
  }
  throw new Error('folder kept changing; could not take a consistent snapshot');
}

// Remove temp files left behind by processes that died mid-write.
function cleanTmp(root) {
  let n = 0;
  let names; try { names = fs.readdirSync(paths(root).tmp); } catch { return 0; }
  for (const name of names) {
    const pid = Number(name.split('-')[0]);
    let alive = false;
    try { process.kill(pid, 0); alive = pid !== process.pid ? true : false; } catch (e) { alive = e.code === 'EPERM'; }
    if (alive) continue;
    try { fs.unlinkSync(path.join(paths(root).tmp, name)); n++; } catch { /* already gone */ }
  }
  return n;
}

// Make the folder exactly match a snapshot. Everything needed is verified before anything is touched.
function restore(root, id) {
  const ids = listIds(root);
  if (id === 'latest') id = ids[ids.length - 1];
  if (!id || !ids.includes(String(id).padStart(6, '0'))) throw new Error(`no such snapshot: ${id}`);
  const m = loadSnapshot(root, id);
  const wanted = new Map(Object.entries(m.files));
  const wantedDirs = new Set(m.dirs);
  const verified = new Set();
  for (const { hash } of wanted.values()) if (!verified.has(hash)) { readObject(root, hash); verified.add(hash); }

  const before = snapshot(root);   // keep the pre-restore state in history so a restore can be undone
  const cur = scan(root);
  for (const rel of cur.files.keys()) if (!wanted.has(rel)) retry(() => fs.unlinkSync(path.join(root, rel)));
  for (const d of [...cur.dirs].reverse()) if (!wantedDirs.has(d)) retry(() => fs.rmSync(path.join(root, d), { recursive: true, force: true }));
  for (const d of m.dirs) fs.mkdirSync(path.join(root, d), { recursive: true });
  let written = 0;
  for (const [rel, { hash, size }] of wanted) {
    const abs = path.join(root, rel);
    const have = cur.files.get(rel);
    if (have && have.size === size && sha256(fs.readFileSync(abs)) === hash) continue;
    writeAtomic(abs, readObject(root, hash), paths(root).tmp, 'restore');
    written++;
  }
  return { id: m.id, written, files: wanted.size, savedAs: before.id };
}

module.exports = { STORE, paths, scan, signature, snapshot, restore, listIds, loadSnapshot, readObject, cleanTmp, sha256 };
