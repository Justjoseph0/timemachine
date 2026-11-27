'use strict';
// Chaos test: random edits/renames/deletes against a synthetic project while the recorder is
// repeatedly killed, then restore random snapshots and compare byte-for-byte with the original.
//   node test/chaos.js [workdir] [--ops 5000] [--restores 50] [--seed N]
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const T = require('../src/store');

const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf('--' + n); return i >= 0 ? Number(args[i + 1]) : d; };
const OPS = opt('ops', 5000), RESTORES = opt('restores', 50), SEED = opt('seed', Date.now() % 1e9);
const work = path.resolve(args.find((a, i) => !a.startsWith('--') && !args[i - 1]?.startsWith('--')) || path.join(os.tmpdir(), 'timewatch-chaos'));
const proj = path.join(work, 'project'), stage = path.join(work, 'stage');
const crashlog = path.join(work, 'crash.log'), recLog = path.join(work, 'recorder.log');
const CLI = path.resolve(__dirname, '..', 'bin', 'timewatch.js');

fs.rmSync(work, { recursive: true, force: true });
for (const d of [proj, stage]) fs.mkdirSync(d, { recursive: true });

// ---- deterministic PRNG so a failing run can be replayed with --seed ----
let s = SEED >>> 0;
const rnd = () => { s = (s + 0x6D2B79F5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const ri = (a, b) => a + Math.floor(rnd() * (b - a + 1));
const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const WORDS = 'alpha beta gamma delta sigma lumen quartz ember harbor tundra vector cobalt maple nickel orbit prism'.split(' ');
const sha1 = (b) => crypto.createHash('sha1').update(b).digest('hex');

function makeContent() {
  if (rnd() < 0.2) return Buffer.from(Array.from({ length: ri(0, 4000) }, () => ri(0, 255)));
  return Buffer.from(Array.from({ length: ri(0, 150) }, () => Array.from({ length: ri(1, 8) }, () => pick(WORDS)).join(' ')).join('\n'));
}

// ---- ground truth ----
let files = new Map();            // rel -> Buffer
let dirs = new Set(['src', 'src/util', 'docs', 'data']);
const history = new Map();        // digest -> {files, dirs}
const shaCache = new WeakMap();
const csha = (b) => { let h = shaCache.get(b); if (!h) { h = sha1(b); shaCache.set(b, h); } return h; };
function digestOf(fs_, ds) {
  const lines = [...fs_].map(([p, b]) => `F ${p} ${csha(b)}`).concat([...ds].map((d) => `D ${d}`)).sort();
  return sha1(lines.join('\n'));
}
function record() { history.set(digestOf(files, dirs), { files: new Map(files), dirs: new Set(dirs) }); }

function retry(fn) { for (let i = 0; ; i++) { try { return fn(); } catch (e) { if (i < 200 && ['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5); continue; } throw e; } } }
const abs = (rel) => path.join(proj, rel);
let tmpN = 0;
function putFile(rel, buf) {       // the "user" saves atomically so ground-truth states are exact
  const t = path.join(stage, String(tmpN++));
  fs.writeFileSync(t, buf);
  fs.mkdirSync(path.dirname(abs(rel)), { recursive: true });
  retry(() => fs.renameSync(t, abs(rel)));
  files.set(rel, buf);
}
let nameN = 0;
const newName = () => { const d = pick(['', ...dirs]); return (d ? d + '/' : '') + pick(WORDS) + (nameN++) + pick(['.txt', '.md', '.js', '.dat']); };

function randomOp() {
  const keys = [...files.keys()]; const r = rnd(); let kind;
  if (keys.length < 8) kind = 'create'; else if (keys.length > 45) kind = 'delete';
  else kind = r < 0.40 ? 'edit' : r < 0.58 ? 'create' : r < 0.74 ? 'rename' : r < 0.90 ? 'delete' : r < 0.95 ? 'copy' : 'dir';
  if (kind === 'edit') { const k = pick(keys); const old = files.get(k); putFile(k, rnd() < 0.5 ? Buffer.concat([old, Buffer.from('\n' + pick(WORDS))]) : makeContent()); }
  else if (kind === 'create') putFile(newName(), makeContent());
  else if (kind === 'copy') putFile(newName(), files.get(pick(keys)));
  else if (kind === 'rename') { const k = pick(keys), n = newName(); retry(() => fs.renameSync(abs(k), abs(n))); files.set(n, files.get(k)); files.delete(k); }
  else if (kind === 'delete') { const k = pick(keys); retry(() => fs.unlinkSync(abs(k))); files.delete(k); }
  else if (rnd() < 0.5 || dirs.size < 3) { const d = pick(['', ...dirs]) + '/tmp' + (nameN++); const dd = d.replace(/^\//, ''); fs.mkdirSync(abs(dd), { recursive: true }); dirs.add(dd); }
  else { const empty = [...dirs].filter((d) => ![...files.keys()].some((f) => f.startsWith(d + '/')) && ![...dirs].some((x) => x.startsWith(d + '/'))); if (empty.length) { const d = pick(empty); fs.rmdirSync(abs(d)); dirs.delete(d); } }
  record();
  return kind;
}

// ---- recorder lifecycle under fire ----
const logFd = fs.openSync(recLog, 'a');
let child = null, stopping = false, starts = 0, extKills = 0;
function startRecorder() {
  starts++;
  child = spawn(process.execPath, [CLI, 'watch', proj], {
    stdio: ['ignore', logFd, logFd],
    env: { ...process.env, TW_CHAOS: '1', TW_CRASH_PROB: '0.03', TW_CRASHLOG: crashlog, TW_DEBOUNCE: '60' },
  });
  child.on('exit', () => { child = null; });
}
const supervisor = setInterval(() => { if (!child && !stopping) startRecorder(); }, 30);
(function killer() {
  if (stopping) return;
  setTimeout(() => { if (child) { child.kill('SIGKILL'); extKills++; } killer(); }, ri(150, 900));
})();

function latestDigest() {
  const ids = T.listIds(proj); if (!ids.length) return null;
  return manifestDigest(T.loadSnapshot(proj, ids[ids.length - 1]));
}
const objSha = new Map();
function manifestDigest(m) {
  const lines = Object.entries(m.files).map(([p, { hash }]) => { let h = objSha.get(hash); if (!h) { h = sha1(T.readObject(proj, hash)); objSha.set(hash, h); } return `F ${p} ${h}`; })
    .concat(m.dirs.map((d) => `D ${d}`)).sort();
  return sha1(lines.join('\n'));
}

async function main() {
  console.log(`seed=${SEED} ops=${OPS} restores=${RESTORES} workdir=${work}`);
  // initial synthetic project
  for (let i = 0; i < 14; i++) putFile(newName(), makeContent());
  record();
  const checkpoints = new Set([digestOf(files, dirs)]);
  const kinds = {};
  startRecorder();
  { const want = digestOf(files, dirs); const dl = Date.now() + 30000; while (latestDigest() !== want) { if (Date.now() > dl) throw new Error('recorder never took first snapshot'); await sleep(40); } }
  const t0 = Date.now();
  for (let i = 1; i <= OPS; i++) {
    const k = randomOp(); kinds[k] = (kinds[k] || 0) + 1;
    await sleep(ri(1, 20));
    if (i % 25 === 0 || i === OPS) {     // let the recorder catch up, so this exact state must be captured
      const want = digestOf(files, dirs); checkpoints.add(want);
      const deadline = Date.now() + 30000;
      while (latestDigest() !== want) { if (Date.now() > deadline) throw new Error(`recorder never caught up at op ${i}`); await sleep(40); }
    }
    if (i % 1000 === 0) console.log(`  ${i} ops, ${T.listIds(proj).length} snapshots, ${starts} recorder starts`);
  }
  stopping = true; clearInterval(supervisor);
  if (child) { child.kill('SIGKILL'); await sleep(200); }
  const runSecs = ((Date.now() - t0) / 1000).toFixed(1);

  // ---- 1. store integrity ----
  const ids = T.listIds(proj);
  let badObjects = 0, objects = 0, missingRefs = 0, badManifests = 0; const refd = new Set();
  const objRoot = T.paths(proj).objects;
  for (const sub of fs.readdirSync(objRoot)) for (const name of fs.readdirSync(path.join(objRoot, sub))) {
    objects++; if (T.sha256(fs.readFileSync(path.join(objRoot, sub, name))) !== name) badObjects++;
  }
  const digests = new Map();
  let versions = 0;
  for (const id of ids) {
    let m; try { m = T.loadSnapshot(proj, id); } catch { badManifests++; continue; }
    for (const { hash } of Object.values(m.files)) { versions++; refd.add(hash); if (!fs.existsSync(path.join(objRoot, hash.slice(0, 2), hash))) missingRefs++; }
    if (!missingRefs) digests.set(id, manifestDigest(m));
  }
  const unknown = [...digests].filter(([, d]) => !history.has(d)).length;
  const missedCheckpoints = [...checkpoints].filter((c) => ![...digests.values()].includes(c)).length;
  const tmpLeft = fs.existsSync(T.paths(proj).tmp) ? fs.readdirSync(T.paths(proj).tmp).length : 0;
  const crashes = fs.existsSync(crashlog) ? fs.readFileSync(crashlog, 'utf8').split('\n').filter(Boolean) : [];
  const crashByPoint = {}; for (const c of crashes) crashByPoint[c] = (crashByPoint[c] || 0) + 1;
  const cleaned = [...fs.readFileSync(recLog, 'utf8').matchAll(/cleaned (\d+) stale/g)].reduce((a, m) => a + Number(m[1]), 0);

  // ---- 2. restore random snapshots into the project folder and compare to the original bytes ----
  const pool = [...digests.keys()]; const sample = [];
  while (sample.length < Math.min(RESTORES, pool.length)) sample.push(...pool.splice(ri(0, pool.length - 1), 1));
  let restoreFail = 0;
  const env = { ...process.env }; for (const k of Object.keys(env)) if (k.startsWith('TW_')) delete env[k];
  for (const id of sample) {
    const r = spawnSync(process.execPath, [CLI, 'restore', proj, id], { env, encoding: 'utf8' });
    const want = history.get(digests.get(id));
    let problem = r.status !== 0 ? 'restore failed: ' + r.stderr : null;
    if (!problem) {
      const cur = T.scan(proj);
      const names = [...cur.files.keys()].sort(), wantNames = [...want.files.keys()].sort();
      if (names.join('\n') !== wantNames.join('\n')) problem = 'file list differs';
      else if (cur.dirs.join('\n') !== [...want.dirs].sort().join('\n')) problem = 'directory list differs';
      else for (const n of names) if (!fs.readFileSync(abs(n)).equals(want.files.get(n))) { problem = 'content differs: ' + n; break; }
    }
    if (problem) { restoreFail++; console.log(`  FAIL restore ${id}: ${problem}`); }
  }

  const ok = !badObjects && !missingRefs && !badManifests && !unknown && !missedCheckpoints && !restoreFail;
  console.log(`\nran ${OPS} ops in ${runSecs}s: ` + Object.entries(kinds).map(([k, v]) => `${v} ${k}`).join(', '));
  console.log(`recorder: ${starts} starts; killed externally ${extKills}x, self-killed mid-snapshot ${crashes.length}x ` + JSON.stringify(crashByPoint));
  console.log(`store: ${ids.length} snapshots, ${versions} file entries -> ${objects} unique objects (dedupe ${(versions / objects).toFixed(1)}x)`);
  console.log(`  stale temp files cleaned on restart: ${cleaned}, left in tmp/ after final kill: ${tmpLeft} (never in objects/)`);
  console.log(`  corrupt/half-written objects: ${badObjects}; manifests unreadable: ${badManifests}; dangling references: ${missingRefs}`);
  console.log(`  snapshots that are not a real past state of the project: ${unknown}`);
  console.log(`  settled checkpoints missing from history: ${missedCheckpoints} of ${checkpoints.size}`);
  console.log(`restores: ${sample.length} random snapshots restored, ${sample.length - restoreFail} matched the original exactly, ${restoreFail} failed`);
  console.log(ok ? 'PASS' : 'FAIL');
  process.exit(ok ? 0 : 1);
}
main().catch((e) => { console.error(e); stopping = true; if (child) child.kill('SIGKILL'); process.exit(1); });
