// 任务界面实样的模拟。原生 JS，假数据，逻辑是真的：
// 输出一行行写进任务的文件，各处（命令条、任务坞的走纸带、详情栏、查看器、小地图）都读同一份行。
(() => {
"use strict";

/* ------------------------------------------------------------------ 小工具 */
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const pad = (n) => String(n).padStart(2, "0");
const dur = (ms) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60;
  return h ? `${h}:${pad(m)}:${pad(ss)}` : `${m}:${pad(ss)}`;
};
const clock = (ts) => { const d = new Date(ts); return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`; };
const ago = (ms) => (ms < 1500 ? "刚刚" : ms < 60000 ? `${Math.floor(ms / 1000)} 秒前` : ms < 3600000 ? `${Math.floor(ms / 60000)} 分钟前` : `${Math.floor(ms / 3600000)} 小时前`);
const fmtBytes = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);
const rnd = (a, b) => a + Math.random() * (b - a);
const plain = (raw) => raw.replace(/\x1b\[[0-9;]*m/g, "");
const ERR = /✖|\berror\b|\bfail(?:ed|ure|ures)?\b|\bERR!/i;
const PROC = "e7";

const ICONS = {
  arrow: ["M4 12h15", "M13 6l6 6-6 6"], ext: ["M7 17L17 7", "M9 7h8v8"], up: ["M6 15l6-6 6 6"], down: ["M6 9l6 6 6-6"],
  copy: ["M8 8h12v12H8z", "M4 16V4h12"], close: ["M5 5l14 14", "M19 5L5 19"], term: ["M3 5h18v14H3z", "M7 9.5l3 2.5-3 2.5", "M12.5 15H17"],
};
const svg = (name, size = 13, sw = 2.8) => `<svg aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${sw}" stroke-linecap="square">${ICONS[name].map((d) => `<path d="${d}"/>`).join("")}</svg>`;
/** 真的 Pill 结构（common.js） */
const pill = ({ label, icon, kind = "", size = "sm", chip = "", attrs = "" }) =>
  `<button type="button" class="pill ${size} ${kind} ${icon ? "" : "bare"}" ${attrs}><span class="pill-shell"><span class="pill-face"><span class="pill-txt">${label}</span>${icon ? `<span class="chip ${chip}" aria-hidden="true">${icon === "stop" ? '<span style="width:9px;height:9px;background:currentColor;display:block"></span>' : svg(icon, 13)}</span>` : ""}</span></span></button>`;

/* ------------------------------------------------------------------ ANSI */
function hl(txt, q) {
  if (!q) return esc(txt);
  const re = new RegExp("(" + q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + ")", "gi");
  return txt.split(re).map((p, i) => (i % 2 ? `<mark class="hit">${esc(p)}</mark>` : esc(p))).join("");
}
const COLORS = { 31: "a-r", 91: "a-r", 32: "a-g", 92: "a-g", 33: "a-y", 93: "a-y", 36: "a-c", 96: "a-c", 90: "a-k", 30: "a-k" };
/** 基本的 ANSI：粗体、暗、红绿黄青灰。 */
function ansi(raw, q) {
  let out = "", last = 0, m, color = "", bold = false, dim = false;
  const re = /\x1b\[([0-9;]*)m/g;
  const push = (txt) => {
    if (!txt) return;
    const c = [color, bold ? "a-b" : "", dim ? "a-d" : ""].filter(Boolean).join(" ");
    out += c ? `<span class="${c}">${hl(txt, q)}</span>` : hl(txt, q);
  };
  while ((m = re.exec(raw))) {
    push(raw.slice(last, m.index));
    last = re.lastIndex;
    for (const code of (m[1] || "0").split(";").map(Number)) {
      if (code === 0) { color = ""; bold = false; dim = false; }
      else if (code === 1) bold = true;
      else if (code === 2) dim = true;
      else if (code === 22) { bold = false; dim = false; }
      else if (code === 39) color = "";
      else if (COLORS[code]) color = COLORS[code];
    }
  }
  push(raw.slice(last));
  return out;
}

/* ------------------------------------------------------------------ 状态 */
let jobs = [];
const byId = {};
let timers = new Set();
let ticker = 0;
let V = null; // 查看器：{ id, follow, q, hit, unseen, from }
let P = { state: "tool", since: Date.now() };
let colors = null;
const later = (fn, ms) => { const id = setTimeout(() => { timers.delete(id); fn(); }, ms); timers.add(id); return id; };
const running = () => jobs.filter((j) => j.state === "run");

/** 往任务文件里写一行。所有显示都读这份。 */
function write(j, raw, ts = Date.now(), live = true) {
  const text = plain(raw);
  const l = { n: j.lines.length + 1, ts, raw, plain: text, err: ERR.test(text) };
  j.lines.push(l);
  const b = text.length + 1;
  j.bytes += b;
  const s = Math.floor(ts / 1000);
  j.sec[s] = (j.sec[s] || 0) + b;
  j.lastOut = ts;
  if (live) onLine(j, l);
  return l;
}

/* ------------------------------------------------------------------ 假输出 */
function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const FILES = ["web/ui/process.js", "web/ui/messages.js", "web/ui/inspector.js", "web/ui/compose.js", "web/ui/list.js", "web/ui/rail.js", "web/ui/follow.js", "web/ui/typer.js", "web/lib/messages.js", "web/lib/derive.js", "web/css/main.css", "web/css/inspector.css", "web/css/dock.css"];
const MODS = ["web/app.js", "web/api.js", "web/conn.js", "web/ui/common.js", "web/ui/process.js", "web/ui/messages.js", "web/ui/inspector.js", "web/ui/compose.js", "web/ui/list.js", "web/ui/rail.js", "web/ui/follow.js", "web/ui/typer.js", "web/ui/mdview.js", "web/ui/session.js", "web/ui/settings.js", "web/ui/chief.js", "web/lib/messages.js", "web/lib/derive.js", "web/lib/format.js", "web/lib/state.js", "web/lib/markdown.js", "web/css/base.css", "web/css/main.css", "web/css/inspector.css"];
const T = (ts) => `\x1b[90m[${clock(ts)}]\x1b[0m`;

function dev12(start, end) {
  const r = rng(12);
  const out = [];
  let t = start;
  const add = (raw, dt = 0) => { t += dt; out.push([t, raw]); };
  add("", 0);
  add("> tau-gui@0.1.0 dev", 700);
  add("> node --watch server.js --port 5173 --host 127.0.0.1", 40);
  add("", 30);
  add(`${T(t)} \x1b[1mtau-gui\x1b[0m v0.1.0 · node v24.2 · pid 18344`, 600);
  add(`${T(t)} 读取 ~/.tau/gui.json …… \x1b[32mok\x1b[0m`, 120);
  add(`${T(t)} 命名管道 \\\\.\\pipe\\tau  \x1b[32m已连上\x1b[0m`, 280);
  add(`${T(t)} 预热模块图（${MODS.length} 个模块）`, 150);
  for (const f of MODS) add(`  \x1b[32m✔\x1b[0m \x1b[90m${f}\x1b[0m ${(r() * 14 + 1).toFixed(0)}ms`, 60 + r() * 380);
  add(`${T(t)} 监听 \x1b[1mhttp://127.0.0.1:5173\x1b[0m`, 300);
  add(`${T(t)} \x1b[90m按 q 退出，按 r 重启\x1b[0m`, 40);
  const errAt = end - 158000, fixAt = end - 112000, warnAt = end - 61000;
  let didErr = false, didFix = false, didWarn = false;
  while (t < end - 2500) {
    t += 2200 + r() * 4800;
    if (t > end - 2500) break;
    const f = FILES[Math.floor(r() * FILES.length)];
    if (!didErr && t > errAt) {
      didErr = true;
      add(`${T(t)} \x1b[36mchange\x1b[0m web/app.js`);
      add(`\x1b[31m✖\x1b[0m ${T(t)} Failed to resolve import "./jobs.js" from "web/app.js"`, 90);
      add("\x1b[90m    at resolve (server.js:211:15)\x1b[0m", 4);
      add("\x1b[90m    at async load (server.js:98:9)\x1b[0m", 3);
      continue;
    }
    if (!didFix && t > fixAt) {
      didFix = true;
      add(`${T(t)} \x1b[36mchange\x1b[0m web/ui/jobs.js \x1b[90m(新文件)\x1b[0m`);
      add(`${T(t)} \x1b[32mhmr\x1b[0m update web/app.js \x1b[90m(34ms)\x1b[0m`, 140);
      add(`${T(t)} \x1b[32mhmr\x1b[0m update web/ui/jobs.js \x1b[90m(9ms)\x1b[0m`, 22);
      continue;
    }
    if (!didWarn && t > warnAt) {
      didWarn = true;
      add(`${T(t)} \x1b[33m⚠ slow\x1b[0m web/ui/messages.js 渲染 412ms \x1b[90m（阈值 200ms）\x1b[0m`);
      continue;
    }
    const k = r();
    if (k < 0.5) add(`${T(t)} \x1b[32mhmr\x1b[0m update ${f} \x1b[90m(${(r() * 40 + 4).toFixed(0)}ms)\x1b[0m`);
    else if (k < 0.8) add(`${T(t)} GET /api/watch/${PROC} \x1b[32m200\x1b[0m ${(r() * 9 + 1).toFixed(0)}ms`);
    else {
      add(`${T(t)} \x1b[36mchange\x1b[0m ${f}`);
      add(`${T(t)} 重新打包 …`, 60);
      add(`${T(t)} \x1b[32mhmr\x1b[0m update ${f} \x1b[90m(${(r() * 30 + 8).toFixed(0)}ms)\x1b[0m`, 90 + r() * 80);
    }
  }
  return out;
}
const LIVE12 = [
  (ts) => `${T(ts)} \x1b[32mhmr\x1b[0m update ${FILES[Math.floor(Math.random() * FILES.length)]} \x1b[90m(${(rnd(4, 40)).toFixed(0)}ms)\x1b[0m`,
  (ts) => `${T(ts)} GET /api/watch/${PROC} \x1b[32m200\x1b[0m ${rnd(1, 10).toFixed(0)}ms`,
  (ts) => `${T(ts)} GET /api/bg/${PROC} \x1b[32m200\x1b[0m ${rnd(2, 12).toFixed(0)}ms`,
  (ts) => `${T(ts)} \x1b[90mws 心跳 · 1 个连接\x1b[0m`,
];

const POOL = [
  "idle → awaitingModel on letter", "awaitingTool collects results in order", "stop writes interrupted results", "handoff keeps the user's words verbatim",
  "reply goes to the waiting process", "hop limit rejects at 8", "queued letters merge at safe point", "empty letters are skipped",
  "crash marks running tools interrupted", "rolls back when the transaction aborts", "same input twice is idempotent", "stale version is refused",
  "写入必须带读到的版本号", "memory view is fetched at segment start", "context files are re-read on handoff", "preset change does not touch live session",
  "reconfigure applies call params now", "structural fields wait for the next segment", "bash waits, then goes background", "output file is created before spawn",
  "exit code is recorded once", "kill ends the whole process tree", "notification is not written for waited calls", "image over 1.5 MiB is refused",
  "tool definition timeout is clamped", "unknown tool name is refused with a note", "args JSON is validated", "message size limit is enforced",
  "pipe lock is held after listen", "second server exits cleanly", "watch resumes from a cursor", "history dump writes brief view",
];
const SUITES = ["kernel/decide", "kernel/effect-of", "kernel/observe", "store/transaction", "store/inbox", "store/crash-inject", "executor/bash", "executor/model-retry", "service/pipe", "service/watch", "memory/cas", "presets/format", "tools/definitions"];
function tests14() {
  const r = rng(14);
  const out = ["", "> tau@0.9.0 test", "> node --test --test-reporter=spec test/", ""];
  let n = 0, nS = 0;
  const bag = [...POOL].sort(() => r() - 0.5);
  for (const s of SUITES) {
    nS++;
    out.push(`\x1b[1m▶\x1b[0m ${s}`);
    const k = 5 + Math.floor(r() * 4);
    let sum = 0;
    for (let i = 0; i < k; i++) {
      const name = bag[(n + i) % bag.length];
      const ms = r() < 0.12 ? r() * 420 + 40 : r() * 4 + 0.2;
      sum += ms;
      out.push(`  \x1b[32m✔\x1b[0m ${name} \x1b[90m(${ms.toFixed(2)}ms)\x1b[0m`);
    }
    n += k;
    out.push(`\x1b[1m▶\x1b[0m ${s} \x1b[90m(${sum.toFixed(2)}ms)\x1b[0m`);
  }
  out.push("");
  out.push(`\x1b[36mℹ\x1b[0m tests ${n}`, `\x1b[36mℹ\x1b[0m suites ${nS}`, `\x1b[36mℹ\x1b[0m pass ${n}`, "\x1b[36mℹ\x1b[0m cancelled 0", "\x1b[36mℹ\x1b[0m skipped 0", "\x1b[36mℹ\x1b[0m duration_ms 24731.4");
  return { lines: out, n };
}
function build9(start) {
  const out = [];
  let t = start;
  const add = (raw, dt = 0) => { t += dt; out.push([t, raw]); };
  add("", 0);
  add("> tau-gui@0.1.0 build", 600);
  add("> tsc -p tsconfig.json --noEmit && node scripts/bundle.mjs", 40);
  add("", 20);
  add("\x1b[90m[tsc]\x1b[0m 读取 tsconfig.json", 900);
  add("\x1b[90m[tsc]\x1b[0m 检查 187 个文件 …", 400);
  for (const f of MODS.slice(0, 22)) add(`\x1b[90m  checking\x1b[0m ${f}`, 4600 + Math.random() * 900);
  add("", 6000);
  add("web/ui/messages.js(212,9): \x1b[31merror\x1b[0m\x1b[90m TS2339:\x1b[0m Property 'jobId' does not exist on type 'Call'.", 2000);
  add("web/ui/messages.js(231,22): \x1b[31merror\x1b[0m\x1b[90m TS2345:\x1b[0m Argument of type 'Job | undefined' is not assignable to 'Job'.", 8);
  add("web/ui/process.js(88,21): \x1b[31merror\x1b[0m\x1b[90m TS2322:\x1b[0m Type 'string' is not assignable to type 'JobState'.", 8);
  add("", 4);
  add("Found 3 errors in 2 files.", 4);
  add("\x1b[31mnpm ERR!\x1b[0m Lifecycle script `build` failed with error:", 1100);
  add("\x1b[31mnpm ERR!\x1b[0m code 2", 8);
  return out;
}

/* ------------------------------------------------------------------ 任务 */
function mkJob(o) {
  const j = Object.assign({ state: "run", code: null, held: false, ended: null, lines: [], sec: {}, bytes: 0, lastOut: 0, inStream: false }, o);
  j.cmd1 = j.cmd.split("\n")[0].replace(/\s*\\$/, "");
  j.file = `~/.tau/extras/shell/${PROC}/${j.id}.log`;
  jobs.push(j);
  byId[j.id] = j;
  return j;
}
const isErr = (j) => j.state === "killed" || (j.state === "exit" && j.code !== 0);
const stateWord = (j) => (j.state === "run" ? (j.held ? "运行中" : "等待中") : j.state === "killed" ? "被结束" : j.state === "lost" ? "没留下退出码" : `退出 ${j.code}`);

function seed() {
  const now = Date.now();
  const j9 = mkJob({ id: 9, cmd: "npm run build", held: true, started: now - 290000, inStream: true });
  for (const [ts, raw] of build9(j9.started)) write(j9, raw, ts, false);
  j9.state = "exit"; j9.code = 1; j9.ended = j9.started + 128000;
  const j11 = mkJob({ id: 11, cmd: "node scripts/probe.mjs --pipe tau", held: true, started: now - 960000, ended: now - 900000, state: "lost", inStream: false });
  [["probe: 连接 \\\\.\\pipe\\tau"], ["probe: 等待回应 …"]].forEach(([r], i) => write(j11, r, j11.started + i * 9000, false));
  const j13 = mkJob({ id: 13, cmd: "git diff --stat", held: false, started: now - 192000, ended: now - 191000, state: "exit", code: 0 });
  ["\x1b[90m web/css/dock.css  |  6 \x1b[32m+++\x1b[31m---\x1b[0m", "\x1b[90m web/ui/process.js |  4 \x1b[32m++\x1b[31m--\x1b[0m", " 2 files changed, 6 insertions(+), 4 deletions(-)"].forEach((r, i) => write(j13, r, j13.started + 200 + i * 60, false));
  const j12 = mkJob({ id: 12, cmd: "npm run dev -- --port 5173 \\\n  --host 127.0.0.1", held: true, started: now - 289000, inStream: true });
  for (const [ts, raw] of dev12(j12.started, now)) write(j12, raw, ts, false);
  const t = tests14();
  const j14 = mkJob({ id: 14, cmd: "npm test", held: false, started: now - 5200, inStream: true });
  j14.pending = t.lines.slice();
  j14.total = t.n;
  const pre = 26;
  for (let i = 0; i < pre; i++) write(j14, j14.pending.shift(), j14.started + 120 + (i * (5200 - 300)) / pre, false);
}

/* ------------------------------------------------------------------ 命令条 */
const SLOT_MAX = 12;
const lineHTML = (l, fresh) => `<div class="jl ${l.err ? "er" : ""} ${fresh ? "new" : ""}" data-n="${l.n}"><span class="jn">${String(l.n).padStart(4, "0")}</span><span class="jx">${ansi(l.raw)}</span></div>`;
const stripClass = (j) => `call jc ${j.state === "run" ? (j.held ? "h" : "w") : "d " + (j.state === "killed" ? "kd" : j.state === "exit" && j.code === 0 ? "ok" : j.state === "lost" ? "ok" : "bad")}`;
function labelHTML(j) {
  const timer = `<span class="num jc-t" data-el="${j.id}">${dur((j.ended ?? Date.now()) - j.started)}</span>`;
  if (j.state === "run") return `<span class="jc-st"><i></i>${j.held ? `任务 ${j.id} · 运行中` : "等待中"}</span>${timer}`;
  return `<span class="jc-st">任务 ${j.id} · ${stateWord(j)}</span>${timer}`;
}
function metaHTML(j) {
  if (j.state === "run" && !j.held) return `<b>模型停在这里等</b><span data-lines="${j.id}">${j.lines.length} 行</span>`;
  if (j.state === "run") return `<b>已放手</b><span class="fresh" data-ago="${j.id}">${ago(Date.now() - j.lastOut)}有输出</span>`;
  return `<span data-lines="${j.id}">共 ${j.lines.length} 行</span>`;
}
function keysHTML(j) {
  if (j.state === "run") return `<button type="button" class="jk" data-act="view" data-job="${j.id}" title="在查看器里看完整输出">展开 ${svg("ext", 11, 2.8)}</button>`;
  const open = $(`#call-${j.id}`)?.classList.contains("open");
  return `<button type="button" class="jk" data-act="toggle" data-job="${j.id}" aria-expanded="${!!open}">${open ? "收起" : "展开"}</button><button type="button" class="jk" data-act="view" data-job="${j.id}" title="在查看器里看完整输出" aria-label="在查看器里看">${svg("ext", 11, 2.8)}</button>`;
}
function stripHTML(j) {
  const last = j.lines.slice(-SLOT_MAX);
  return `<li class="${stripClass(j)}" id="call-${j.id}" data-job="${j.id}">
    <div class="chead"><span class="clabel">${labelHTML(j)}</span><span class="cbody"><span class="csum" title="${esc(j.cmd)}"><span class="jc-pr">$</span>${esc(j.cmd1)}</span><span class="cr">${metaHTML(j)}</span></span></div>
    <div class="jt"><div class="jt-view" aria-live="off" role="log" aria-label="任务 ${j.id} 的输出">${last.map((l) => lineHTML(l, false)).join("")}</div><div class="jt-k">${keysHTML(j)}</div></div>
    ${j.state === "run" ? `<span class="scan ${j.held ? "slow" : ""}" aria-hidden="true"></span>` : ""}
  </li>`;
}
function refreshStrip(j) {
  const el = $(`#call-${j.id}`);
  if (!el) return;
  const open = el.classList.contains("open");
  el.className = stripClass(j) + (open ? " open" : "");
  $(".clabel", el).innerHTML = labelHTML(j);
  $(".cr", el).innerHTML = metaHTML(j);
  $(".jt-k", el).innerHTML = keysHTML(j);
  $(".scan", el)?.remove();
  if (j.state === "run") el.insertAdjacentHTML("beforeend", `<span class="scan ${j.held ? "slow" : ""}" aria-hidden="true"></span>`);
}

/* ------------------------------------------------------------------ 消息流 */
const ts = (t, padTop = 4) => `<div class="ts wide-only" style="padding-top:${padTop}px">${clock(t)}<span class="tick" aria-hidden="true"></span></div>`;
const grp = (inner, id = "") => `<div class="grp" style="display:contents" ${id ? `id="${id}"` : ""}>${inner}</div>`;
function buildStream() {
  const now = Date.now();
  const j9 = byId[9], j12 = byId[12], j14 = byId[14];
  const html = [
    `<span class="vrule wide-only" aria-hidden="true"></span>`,
    grp(`<div class="band hatch-l"><span class="band-in"><span class="bl">换段</span><span class="bt">第 3 段从 ${clock(now - 34 * 60000)} 开始</span></span></div>`),
    grp(`${ts(now - 330000, 11)}<div class="userbox"><article class="card letter me"><div class="lh me"><span class="lh-k">你</span></div><p class="lbody">把 dev server 和 build 都放到后台，我要同时盯着。完了再跑一遍测试，看内核有没有被牵连。</p></article></div>`),
    grp(`${ts(j9.started)}<div class="abox"><ul class="calls">${stripHTML(j9)}${stripHTML(j12)}</ul></div>`),
    notifHTML(j9),
    grp(`${ts(now - 9000)}<div class="abox"><div class="reply"><div class="md"><p>build 挂了，3 处类型错误，先放着。接着跑测试，看内核本身有没有被牵连。</p></div></div><ul class="calls">${stripHTML(j14)}</ul></div>`),
  ];
  $("#stream").innerHTML = html.join("");
}
function notifHTML(j) {
  const bad = isErr(j);
  const d = dur(j.ended - j.started);
  const head = j.state === "killed" ? `任务 ${j.id} 被结束 · 用时 ${d}` : `任务 ${j.id} 结束 · 退出码 ${j.code} · 用时 ${d}`;
  const tail = j.lines.slice(-3).map((l) => ansi(l.raw)).join("\n");
  return grp(`${ts(j.ended, 11)}<div class="userbox"><article class="card letter nt ${bad ? "bad" : ""}" data-job="${j.id}">
    <div class="lh"><span class="lh-k">通知</span><span class="label">NOTICE</span><span>放手的任务 · 进程 <span class="mono" style="color:var(--fg)">${PROC}</span></span><span class="lh-w ${bad ? "w" : ""}">${j.state === "killed" ? "被结束" : `退出码 ${j.code}`}</span></div>
    <div class="perf" aria-hidden="true"></div>
    <div class="nt-b"><span class="num nt-ghost" aria-hidden="true">${j.id}</span>
      <h3 class="nt-h">${head}</h3>
      <div class="nt-cmd mono" title="${esc(j.cmd)}">${esc(j.cmd1)}</div>
      <details class="nt-tail"><summary>最后 3 行</summary><pre>${tail}</pre></details>
      <div class="nt-a">${pill({ label: "看输出", icon: "ext", kind: "dark", attrs: `data-act="view" data-job="${j.id}"` })}${pill({ label: j.inStream ? "跳到调用" : "调用在前面的段里", icon: "arrow", kind: "dark", attrs: `data-act="goto" data-job="${j.id}" ${j.inStream ? "" : "disabled"}` })}</div>
    </div></article></div>`, `nt-${j.id}`);
}
function appendStream(html) {
  const sc = $("#scroll");
  const near = sc.scrollHeight - sc.scrollTop - sc.clientHeight < 90;
  $("#stream").insertAdjacentHTML("beforeend", html);
  if (near) sc.scrollTo({ top: sc.scrollHeight, behavior: "smooth" });
  else $("#jump").hidden = false;
}
function say(text, done) {
  const id = "say" + Math.random().toString(36).slice(2, 7);
  appendStream(grp(`${ts(Date.now())}<div class="abox"><div class="reply"><div class="md"><p id="${id}"></p></div></div></div>`));
  const p = $("#" + id);
  let i = 0;
  const step = () => {
    i = Math.min(text.length, i + 2);
    p.textContent = text.slice(0, i);
    if (i < text.length) later(step, 28); else done && done();
  };
  step();
}

/* ------------------------------------------------------------------ 输出到了：各处更新 */
function onLine(j, l) {
  // 命令条
  const view = $(`#call-${j.id} .jt-view`);
  if (view) {
    view.insertAdjacentHTML("beforeend", lineHTML(l, true));
    while (view.children.length > SLOT_MAX) view.firstElementChild.remove();
  }
  $$(`[data-lines="${j.id}"]`).forEach((n) => (n.textContent = j.state === "run" && !j.held ? `${j.lines.length} 行` : `共 ${j.lines.length} 行`));
  // 详情栏卡片的末尾两行
  const pre = $(`pre[data-tail="${j.id}"]`);
  if (pre) pre.textContent = tailText(j);
  // 查看器
  if (V && V.id === j.id) viewerAppend(l);
}
const tailText = (j) => j.lines.slice(-2).map((l) => l.plain || " ").join("\n");

/* ------------------------------------------------------------------ 任务坞 */
function bayHTML(j) {
  return `<div class="jbay ${j.held ? "h" : "w"} in" role="listitem" tabindex="0" data-act="view" data-job="${j.id}" id="bay-${j.id}" aria-label="任务 ${j.id}：${esc(j.cmd1)}，${j.held ? "已放手" : "等待中"}">
    <span class="jb-bar" aria-hidden="true"></span>
    <div class="jb-no" aria-hidden="true"><div class="jb-flip">
      <div class="jb-face"><span class="label">JOB</span><span class="num">${j.id}</span></div>
      <div class="jb-face x"><span class="label">EXIT</span><span class="num">·</span></div>
    </div></div>
    <div class="jb-tx"><span class="jb-cmd mono ell" title="${esc(j.cmd)}">${esc(j.cmd1)}</span>
      <span class="jb-meta"><span class="jb-tag ${j.held ? "h" : "w"}">${j.held ? "已放手" : "等待中"}</span><span class="mono jb-time"><i></i><b data-el="${j.id}">${dur(Date.now() - j.started)}</b></span></span></div>
    <button type="button" class="jb-kill" data-act="kill" data-job="${j.id}" aria-label="结束任务 ${j.id}" title="结束任务"><i></i></button>
    <canvas class="tape" data-tape="${j.id}" aria-hidden="true"></canvas>
  </div>`;
}
function flipBay(j) {
  const el = $(`#bay-${j.id}`);
  if (!el) return;
  const bad = isErr(j);
  el.classList.add("d");
  el.classList.toggle("bad", bad);
  const x = $(".jb-face.x", el);
  if (j.state === "killed") { $(".label", x).textContent = "END"; $(".num", x).outerHTML = '<span class="sq"></span>'; }
  else { $(".label", x).textContent = "EXIT"; $(".num", x).textContent = j.code; }
  const tag = $(".jb-tag", el);
  tag.className = `jb-tag ${bad ? "bad" : "ok"}`;
  tag.textContent = j.state === "killed" ? "被结束" : `退出 ${j.code}`;
  el.setAttribute("aria-label", `任务 ${j.id} ${stateWord(j)}`);
  later(() => {
    el.classList.add("out");
    later(() => { el.remove(); syncDock(); }, 200);
  }, 4600);
}
function syncDock() {
  const run = running();
  const w = run.filter((j) => !j.held).length, h = run.length - w;
  $("#jd-n").textContent = pad(run.length);
  $("#jd-n").classList.toggle("on", run.length > 0);
  $("#jd-split").textContent = `等待 ${w} · 放手 ${h}`;
  $("#jdock").classList.toggle("out", $$(".jbay").length === 0);
  // 详情栏页签、进程栏的小记号
  $("#tab-n").textContent = run.length;
  $("#tab-c").hidden = run.length === 0;
  $("#pl-jm-n").textContent = run.length;
  $("#pl-jm").classList.toggle("zero", run.length === 0);
  $("#pl-jm").title = `${run.length} 个任务在跑`;
  $(".vlabel").textContent = `PROC ${PROC} / SEG 03 / STEP 011 / 38 MSG / JOBS ${run.length}`;
}

/* ------------------------------------------------------------------ 走纸带 */
function themeColors() {
  if (colors) return colors;
  const cs = getComputedStyle(document.documentElement);
  const g = (k) => cs.getPropertyValue(k).trim();
  colors = { card: g("--card"), ink: g("--ink"), acc: g("--acc"), warn: g("--warn"), fg2: g("--fg2"), fg3: g("--fg3"), acct: g("--acc-t"), k: g("--k") };
  return colors;
}
const levelOf = (b) => (b <= 0 ? 0 : Math.min(5, 1 + Math.floor(Math.log2(b / 40 + 1))));
const hash = (a, b) => { let h = (Math.imul(a, 2654435761) ^ Math.imul(b + 1, 40503)) >>> 0; h ^= h >>> 15; h = Math.imul(h, 2246822519) >>> 0; return (h ^ (h >>> 13)) >>> 0; };
/** 孔的疏密 = 最近 60 秒每秒写出的字节数。一秒一列，没有输出的秒没有孔。 */
function drawTape(cv, j) {
  const dpr = window.devicePixelRatio || 1;
  const W = cv.clientWidth, H = cv.clientHeight;
  if (!W || !H) return;
  if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); }
  const c = cv.getContext("2d");
  const C = themeColors();
  c.setTransform(dpr, 0, 0, dpr, 0, 0);
  c.clearRect(0, 0, W, H);
  c.fillStyle = C.card; c.fillRect(0, 0, W, H);
  const now = j.ended ?? Date.now();
  const cw = W / 60;
  const s0 = Math.floor(now / 1000);
  const tracks = 5, pitch = H / (tracks + 0.4), hole = Math.max(2, Math.min(3.2, cw * 0.62));
  for (let s = s0 - 61; s <= s0; s++) {
    const x = W - (now / 1000 - s) * cw;
    if (x + cw < 0 || x > W) continue;
    // 每十秒一条刻度，标出这是 60 秒的窗口
    if (s % 10 === 0) { c.fillStyle = `rgb(${C.k.replace(/ /g, ",")})`; c.globalAlpha = 0.28; c.fillRect(x, 0, 1, 3); c.fillRect(x, H - 3, 1, 3); c.globalAlpha = 1; }
    const L = levelOf(j.sec[s] || 0);
    if (!L) continue;
    const order = [0, 1, 2, 3, 4].sort((a, b) => hash(s, a) - hash(s, b)).slice(0, L);
    c.fillStyle = C.ink;
    for (const t of order) c.fillRect(Math.round(x + (cw - hole) / 2), Math.round(pitch * (t + 0.7) - hole / 2), Math.round(hole), Math.round(hole));
  }
  // 读头：右边缘一条黄线
  if (!j.ended) { c.fillStyle = C.acc; c.fillRect(W - 2, 0, 2, H); }
  c.fillStyle = `rgb(${C.k.replace(/ /g, ",")})`; c.globalAlpha = 0.22; c.fillRect(0, 0, W, 1); c.fillRect(0, H - 1, W, 1); c.globalAlpha = 1;
}
let lastFrame = 0;
function frame(t) {
  requestAnimationFrame(frame);
  if (t - lastFrame < 45 || document.hidden) return;
  lastFrame = t;
  for (const cv of $$("canvas[data-tape]")) { const j = byId[cv.dataset.tape]; if (j) drawTape(cv, j); }
  if (V && V.mapDirty) { V.mapDirty = false; drawMap(); }
}

/* ------------------------------------------------------------------ 详情栏：任务页 */
function cardHTML(j) {
  const run = j.state === "run";
  const kind = run ? "run" : isErr(j) ? "bad" : "ok";
  const tag = run ? (j.held ? `<span class="bgtag line">已放手</span>` : `<span class="bgtag">等待中</span>`) : `<span class="bgtag ${j.state === "killed" || j.state === "lost" ? "line" : ""}">${stateWord(j)}</span>`;
  const state = run
    ? j.held ? "已放手：模型接着在做别的事。结束时进程会收到一条通知。" : "模型停在这条调用上，等它出结果。结束后直接回到那条调用，没有通知。"
    : `<span data-endago="${j.id}">结束于 ${ago(Date.now() - j.ended)}</span> · 用时 ${dur(j.ended - j.started)} · ${j.lines.length} 行`;
  return `<li class="bgcard jcard ${kind} ${V && V.id === j.id ? "watching" : ""}" data-act="view" data-job="${j.id}" tabindex="0">
    <span class="bgbar ${run ? "pulse" : ""}" aria-hidden="true"></span>
    <div class="bg-h"><span class="num jc-no">${j.id}</span>${tag}<span class="mono jc-time"><span data-el="${j.id}">${dur((j.ended ?? Date.now()) - j.started)}</span></span></div>
    <div class="mono jc-cmd ell" title="${esc(j.cmd)}">${esc(j.cmd1)}</div>
    <p class="jc-state">${state}</p>
    <pre class="bg-pre mono" data-tail="${j.id}">${esc(tailText(j))}</pre>
    ${run ? `<canvas class="tape" data-tape="${j.id}" aria-hidden="true"></canvas>` : ""}
    <div class="bg-f"><button type="button" class="link" data-act="view" data-job="${j.id}">看输出${svg("ext", 11, 2.8)}</button>${run ? `<button type="button" class="link k" data-act="kill" data-job="${j.id}">结束任务</button>` : ""}<span class="sp"></span><span class="mono dim bg-file" title="${j.file}">…/${PROC}/${j.id}.log</span></div>
  </li>`;
}
function renderInspector() {
  const body = $("#insp-body");
  const top = body.scrollTop;
  const run = jobs.filter((j) => j.state === "run").sort((a, b) => (a.held - b.held) || b.id - a.id);
  const end = jobs.filter((j) => j.state !== "run").sort((a, b) => b.ended - a.ended);
  const bad = jobs.filter((j) => j.state === "killed" || (j.state === "exit" && j.code !== 0)).length;
  const cell = (en, label, v, cls = "") => `<div class="istat ${cls}"><dt><span class="label">${en}</span><span>${label}</span></dt><dd style="--n:2.5"><span>${v}</span></dd></div>`;
  const sec = (zh, en, n) => `<h3 class="isec"><span>${zh}</span><span class="label dim">${en}</span><span class="sep" aria-hidden="true"></span><span class="mono n">${n}</span></h3>`;
  body.innerHTML = `<div class="ipage">
    <dl class="istats">${cell("RUNNING", "在跑", run.length, run.length ? "hot" : "")}${cell("EXITED", "已结束", end.length)}${cell("FAILED", "非 0 或被结束", bad, "")}</dl>
    <div class="ibody">
      <p class="inote">bash 启动的每条命令都是一个任务。完整输出在一个文件里，在跑的和结束的都能回头看。<span class="fg">等待中</span>：模型停在这条调用上。<span class="fg">已放手</span>：模型接着干别的，任务照跑。</p>
      <section class="isection">${sec("在跑", "RUNNING", run.length)}${run.length ? `<ul class="jlist">${run.map(cardHTML).join("")}</ul>` : `<p class="inote">没有在跑的任务。</p>`}</section>
      <section class="isection">${sec("已结束", "ENDED", end.length)}<ul class="jlist">${end.map(cardHTML).join("")}</ul></section>
    </div></div>`;
  $("#insp-body .istats .istat:nth-child(3) dd").classList.toggle("warn", bad > 0);
  body.scrollTop = top;
}

/* ------------------------------------------------------------------ 进程状态（只为让铭牌、写信框、进程栏跟着变） */
function setProc(state) {
  P = { state, since: Date.now() };
  const word = { tool: "等工具", model: "在写", idle: "空闲" }[state];
  const lamp = (cls) => `<i class="${state === "idle" ? "on" : ""}"></i><i class="${state === "model" ? "on run" : ""}"></i><i class="${state === "tool" ? "on run" : ""}"></i>`;
  $$(".lamp").forEach((l) => { if (l.closest(".dk-st") || l.closest(".row[aria-current]")) { l.className = "lamp " + (state === "idle" ? "idle" : ""); l.innerHTML = lamp(); } });
  $(".plate-tags > div:first-child dd").textContent = word;
  $(".plate-tags > div:nth-child(2) dt").textContent = state === "idle" ? "已空闲" : "已等";
  $(".dk-st b").textContent = state === "tool" ? "等工具 bash" : word;
  const dock = $("form.dock");
  dock.classList.toggle("k-run", state !== "idle");
  dock.classList.toggle("k-idle", state === "idle");
  $(".dk-tok").textContent = state === "idle" ? "NOW" : "00";
  $(".dk-tcap").textContent = state === "idle" ? "" : "封在排队";
  $(".dk-fate p").textContent = state === "idle" ? "立即开始新一轮" : "排进队，下个安全点并进这一轮";
  $("#compose-input").placeholder = state === "idle" ? "写给 内核…" : "内核 在跑。写下要补充的话，寄出后排队…";
  $(".pill.sm .chip.red")?.closest(".pill").toggleAttribute("disabled", state === "idle");
}

/* ------------------------------------------------------------------ 结束任务 */
function endJob(j, state, code) {
  if (j.state !== "run") return;
  const wasHeld = j.held;
  j.state = state; j.code = code; j.ended = Date.now();
  refreshStrip(j);
  flipBay(j);
  syncDock();
  renderInspector();
  if (V && V.id === j.id) { renderHead(); renderKill(); updateFoot(); }
  // 放手的任务结束时，进程收到一条通知。等着的命令结束时，结果直接回到那条调用，没有通知。
  if (wasHeld) {
    appendStream(notifHTML(j));
    setProc("model");
    later(() => say(`${j.cmd1} 被你结束了（任务 ${j.id}，用时 ${dur(j.ended - j.started)}）。后面的检查我不再依赖它，直接读源码。`, () => setProc("idle")), 1500);
  } else if (state === "killed") {
    setProc("model");
    later(() => say("测试被结束了，没有拿到结果。要我重跑吗？", () => setProc("idle")), 1300);
  } else {
    setProc("model");
    later(() => say(`测试全过：${j.total} 项，0 失败。dev server 还在后台跑，它的输出里没有新的报错。`, () => setProc("idle")), 1300);
  }
}
let pop = null;
function closePop() { pop?.remove(); pop = null; }
function askKill(j, anchor) {
  closePop();
  const wait = !j.held;
  pop = document.createElement("div");
  pop.className = "jpop";
  pop.setAttribute("role", "alertdialog");
  pop.innerHTML = `<h4>结束任务 ${j.id}？</h4><p>${wait ? "模型正在等它。结束后，这条调用会收到“被结束”的结果。" : "它已经放手。结束后，进程会收到一条通知。"}命令被终止，已写出的输出仍留在文件里。</p><div class="jpop-r">${pill({ label: "取消", attrs: 'data-pop="no"' })}${pill({ label: "结束任务", icon: "stop", kind: "warn", chip: "", attrs: 'data-pop="yes"' })}</div>`;
  document.body.appendChild(pop);
  const r = anchor.getBoundingClientRect(), h = pop.offsetHeight;
  pop.style.left = Math.max(8, Math.min(innerWidth - 308, r.right - 300)) + "px";
  pop.style.top = (r.bottom + 6 + h > innerHeight ? Math.max(8, r.top - h - 6) : r.bottom + 6) + "px";
  pop.addEventListener("click", (e) => {
    const b = e.target.closest("[data-pop]");
    if (!b) return;
    closePop();
    if (b.dataset.pop === "yes") endJob(j, "killed", null);
  });
  $('[data-pop="no"]', pop).focus();
}

/* ------------------------------------------------------------------ 查看器 */
function openViewer(id, from) {
  const j = byId[id];
  if (!j) return;
  closePop();
  const was = V;
  V = { id, follow: true, q: "", hit: -1, unseen: 0, from: was ? was.from : from, mapDirty: true };
  const jv = $("#jv");
  jv.hidden = false;
  jv.classList.remove("leave");
  if (!was) jv.style.animation = "";
  $("#jv-q").value = "";
  renderHead();
  renderAll();
  renderKill();
  $("#jv-copy").textContent = "复制"; $("#jv-copyp").textContent = "路径";
  $("#jv-goto").disabled = !j.inStream;
  $("#jv-goto").title = j.inStream ? "" : "这条调用在前面的段里";
  setFollow(true);
  toBottom();
  $("#jv-out").focus({ preventScroll: true });
  $$(".jcard").forEach((c) => c.classList.toggle("watching", +c.dataset.job === id));
  updateFoot();
}
function closeViewer() {
  if (!V) return;
  const jv = $("#jv"), from = V.from;
  V = null;
  jv.classList.add("leave");
  later(() => { if (!V) { jv.hidden = true; jv.classList.remove("leave"); } }, 160);
  $$(".jcard").forEach((c) => c.classList.remove("watching"));
  if (from && document.contains(from)) from.focus({ preventScroll: true });
}
function renderHead() {
  const j = byId[V.id];
  const st = j.state === "run" ? ["run", "运行中"] : j.state === "killed" ? ["kd", "被结束"] : j.state === "lost" ? ["nx", "没留下退出码"] : j.code === 0 ? ["ok", "退出 0"] : ["bad", `退出 ${j.code}`];
  const sub = j.state === "run" ? (j.held ? "已放手 · 模型在做别的事" : "有调用在等它 · 模型停在这里") : j.state === "killed" ? `被你结束 · ${ago(Date.now() - j.ended)}` : j.state === "lost" ? "服务重启过，没来得及记下结果" : `结束于 ${ago(Date.now() - j.ended)}`;
  $("#jv-head").innerHTML = `<span aria-hidden="true" class="tx tx-grid-d2" style="--m:linear-gradient(90deg, transparent 20%, #000 100%)"></span>
    <span aria-hidden="true" class="tx tx-hatch-d" style="--m:linear-gradient(90deg, transparent 55%, #000 100%)"></span>
    <div class="jv-no"><span class="label" aria-hidden="true">JOB</span><span class="num" aria-label="任务 ${j.id}">${j.id}</span></div>
    <div class="jv-cmd"><pre>${esc(j.cmd)}</pre>
      <dl class="ichips"><div><dt>调用</dt><dd>${j.state === "run" ? (j.held ? "已放手" : "有调用在等") : j.held ? "已放手" : "等过它"}</dd></div><div><dt>已跑</dt><dd class="mono" data-el="${j.id}">${dur((j.ended ?? Date.now()) - j.started)}</dd></div><div><dt>输出</dt><dd class="mono" data-bytes="${j.id}">${fmtBytes(j.bytes)}</dd></div><div><dt>开始于</dt><dd class="mono">${clock(j.started)}</dd></div></dl></div>
    <div class="jv-state"><div class="jv-lamp ${st[0]}" role="status"><i></i><span>${st[1]}</span></div><small>${sub}</small></div>`;
}
function renderKill() {
  const j = byId[V.id];
  $("#jv-kill-slot").innerHTML = pill({ label: "结束任务", icon: "stop", kind: "warn", attrs: `id="jv-kill" data-act="kill" data-job="${j.id}" ${j.state === "run" ? "" : "disabled"}` });
}
const vline = (l, fresh) => `<div class="vl ${l.err ? "er" : ""} ${fresh ? "new" : ""}" data-n="${l.n}"><span class="vn">${l.n}</span><span class="vx">${l.raw === "" ? " " : ansi(l.raw, V.q)}</span></div>`;
function renderAll() {
  const j = byId[V.id];
  $("#jv-out").innerHTML = j.lines.map((l) => vline(l, false)).join("");
  V.mapDirty = true;
  collectHits();
}
function viewerAppend(l) {
  const out = $("#jv-out");
  out.insertAdjacentHTML("beforeend", vline(l, true));
  V.mapDirty = true;
  if (V.q) collectHits(true);
  if (V.follow) toBottom();
  else { V.unseen++; const b = $("#jv-new"); b.hidden = false; b.innerHTML = `${svg("down", 14, 3)}有新输出 <span class="mono">+${V.unseen}</span>`; }
  updateFoot();
}
function toBottom() { const o = $("#jv-out"); o.scrollTop = o.scrollHeight; }
function setFollow(v) {
  if (!V) return;
  V.follow = v;
  $("#jv-follow").setAttribute("aria-pressed", String(v));
  if (v) { V.unseen = 0; $("#jv-new").hidden = true; }
}
function collectHits(keep) {
  const hits = $$("#jv-out mark.hit");
  V.hits = hits;
  const c = $("#jv-count");
  if (!V.q) { c.textContent = ""; c.classList.remove("none"); V.hit = -1; return; }
  if (!hits.length) { c.textContent = "没有"; c.classList.add("none"); V.hit = -1; return; }
  c.classList.remove("none");
  if (!keep || V.hit < 0) V.hit = 0;
  goHit(V.hit, !keep);
}
function goHit(i, scroll = true) {
  const hits = V.hits;
  if (!hits.length) return;
  V.hit = (i + hits.length) % hits.length;
  hits.forEach((h) => h.classList.remove("hit-now"));
  const h = hits[V.hit];
  h.classList.add("hit-now");
  $("#jv-count").textContent = `${V.hit + 1}/${hits.length}`;
  if (scroll) { setFollow(false); h.scrollIntoView({ block: "center" }); }
}
function updateFoot() {
  if (!V) return;
  const j = byId[V.id], o = $("#jv-out");
  const lh = 20;
  const a = Math.min(j.lines.length, Math.floor(o.scrollTop / lh) + 1), b = Math.min(j.lines.length, Math.ceil((o.scrollTop + o.clientHeight) / lh));
  $("#jv-foot").innerHTML = `<span>最后输出于 <b data-ago-s="${j.id}">${j.lastOut ? ago(Date.now() - j.lastOut) : "—"}</b></span><span>共 <b>${j.lines.length}</b> 行</span><span>视野 <b>${a}–${Math.max(a, b)}</b></span><span class="jv-path" title="${j.file}">${j.file}</span>`;
  const errs = j.lines.filter((l) => l.err).length;
  $("#jv-err").textContent = errs ? `ERR ${errs}` : "";
  const bytes = $(`[data-bytes="${j.id}"]`);
  if (bytes) bytes.textContent = fmtBytes(j.bytes);
  updateFrame();
}
/* 小地图：按行的密度，含 error / fail / ✖ 的行是橙的，黄框是当前视野 */
function drawMap() {
  if (!V) return;
  const cv = $("#jv-map"), box = $("#jv-mapc");
  const dpr = window.devicePixelRatio || 1;
  const W = box.clientWidth, H = box.clientHeight;
  if (!W || !H) return;
  cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr);
  const c = cv.getContext("2d");
  c.setTransform(dpr, 0, 0, dpr, 0, 0);
  const C = themeColors();
  const out = $("#jv-out"), SH = out.scrollHeight || 1;
  const j = byId[V.id];
  const kids = out.children;
  for (let i = 0; i < kids.length; i++) {
    const l = j.lines[i], el = kids[i];
    if (!l || !l.plain.trim()) continue;
    const y = (el.offsetTop / SH) * H, h = Math.max(1, (el.offsetHeight / SH) * H - 0.5);
    const w = 5 + (Math.min(l.plain.length, 110) / 110) * (W - 10);
    c.fillStyle = l.err ? C.warn : C.fg2;
    c.globalAlpha = l.err ? 1 : 0.5;
    c.fillRect(l.err ? 2 : 4, y, l.err ? W - 4 : w, l.err ? Math.max(2, h) : h);
  }
  c.globalAlpha = 1;
  updateFrame();
}
function updateFrame() {
  if (!V) return;
  const out = $("#jv-out"), box = $("#jv-mapc"), f = $("#jv-mapf");
  const SH = out.scrollHeight || 1, H = box.clientHeight;
  f.style.top = (out.scrollTop / SH) * H + "px";
  f.style.height = Math.min(H, (out.clientHeight / SH) * H) + "px";
}
function wireViewer() {
  const out = $("#jv-out");
  out.addEventListener("scroll", () => {
    if (!V) return;
    const bottom = out.scrollHeight - out.scrollTop - out.clientHeight < 6;
    if (bottom) setFollow(true); else if (V.follow) setFollow(false);
    updateFoot();
  }, { passive: true });
  out.addEventListener("wheel", (e) => { if (V && e.deltaY < 0) setFollow(false); }, { passive: true });
  $("#jv-follow").addEventListener("click", () => { const v = $("#jv-follow").getAttribute("aria-pressed") !== "true"; setFollow(v); if (v) toBottom(); });
  $("#jv-new").addEventListener("click", () => { setFollow(true); toBottom(); });
  $("#jv-q").addEventListener("input", (e) => { V.q = e.target.value; renderAll(); });
  $("#jv-q").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); goHit(V.hit + (e.shiftKey ? -1 : 1)); } });
  $("#jv-next").addEventListener("click", () => goHit(V.hit + 1));
  $("#jv-prev").addEventListener("click", () => goHit(V.hit - 1));
  const flash = (btn, ok, back) => { btn.textContent = ok ? "已复制" : "复制失败"; later(() => (btn.textContent = back), 1500); };
  $("#jv-copy").addEventListener("click", async (e) => flash(e.currentTarget, await copy(byId[V.id].lines.map((l) => l.plain).join("\n")), "复制"));
  $("#jv-copyp").addEventListener("click", async (e) => flash(e.currentTarget, await copy(byId[V.id].file), "路径"));
  $("#jv-goto").addEventListener("click", () => gotoCall(V.id));
  $("#jv-close").addEventListener("click", closeViewer);
  const mapc = $("#jv-mapc");
  const jump = (e) => { const r = mapc.getBoundingClientRect(), y = Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)); out.scrollTop = y * out.scrollHeight - out.clientHeight / 2; };
  mapc.addEventListener("pointerdown", (e) => { mapc.setPointerCapture(e.pointerId); mapc.dataset.drag = "1"; jump(e); });
  mapc.addEventListener("pointermove", (e) => { if (mapc.dataset.drag) jump(e); });
  mapc.addEventListener("pointerup", () => delete mapc.dataset.drag);
  new ResizeObserver(() => { if (V) { V.mapDirty = true; updateFoot(); } }).observe(out);
}
async function copy(t) {
  try { await navigator.clipboard.writeText(t); return true; } catch { /* 退回 */ }
  try { const a = document.createElement("textarea"); a.value = t; document.body.appendChild(a); a.select(); const ok = document.execCommand("copy"); a.remove(); return ok; } catch { return false; }
}
function gotoCall(id) {
  closeViewer();
  const el = $(`#call-${id}`);
  if (!el) return;
  el.scrollIntoView({ block: "center", behavior: "smooth" });
  el.classList.remove("flash"); void el.offsetWidth; el.classList.add("flash");
  later(() => el.classList.remove("flash"), 1100);
}

/* ------------------------------------------------------------------ 事件 */
function onClick(e) {
  const t = e.target.closest("[data-act]");
  if (!t) return;
  const id = +t.dataset.job, j = byId[id];
  switch (t.dataset.act) {
    case "view": if (e.target.closest("[data-act=kill]")) return; e.stopPropagation(); openViewer(id, t); break;
    case "kill": e.stopPropagation(); if (j && j.state === "run") askKill(j, t); break;
    case "goto": gotoCall(id); break;
    case "toggle": { const el = $(`#call-${id}`); el.classList.toggle("open"); $(".jt-k", el).innerHTML = keysHTML(j); break; }
  }
}
function onKey(e) {
  if (e.key === "Escape") {
    if (pop) { closePop(); return; }
    if (V) {
      const q = $("#jv-q");
      if (document.activeElement === q && q.value) { q.value = ""; V.q = ""; renderAll(); return; }
      closeViewer();
    }
    return;
  }
  if (V && (e.key === "/" || (e.key === "f" && (e.ctrlKey || e.metaKey))) && document.activeElement !== $("#jv-q")) { e.preventDefault(); $("#jv-q").focus(); return; }
  if ((e.key === "Enter" || e.key === " ") && e.target.matches?.(".jbay,.jcard")) { e.preventDefault(); openViewer(+e.target.dataset.job, e.target); }
}
document.addEventListener("click", (e) => { if (pop && !pop.contains(e.target)) closePop(); onClick(e); }, true);
document.addEventListener("keydown", onKey);

/* ------------------------------------------------------------------ 时间在走 */
function tick() {
  const now = Date.now();
  for (const n of $$("[data-el]")) { const j = byId[n.dataset.el]; if (j) n.textContent = dur((j.ended ?? now) - j.started); }
  for (const n of $$("[data-ago]")) { const j = byId[n.dataset.ago]; if (j) n.textContent = `${ago(now - j.lastOut)}有输出`; }
  for (const n of $$("[data-endago]")) { const j = byId[n.dataset.endago]; if (j) n.textContent = `结束于 ${ago(now - j.ended)}`; }
  for (const n of $$("[data-ago-s]")) { const j = byId[n.dataset.agoS]; if (j) n.textContent = ago(now - j.lastOut); }
  const d = dur(now - P.since);
  $("#pl-dur").textContent = d; $("#dk-dur").textContent = d;
  const word = { tool: "等工具 · bash", model: "在写", idle: "空闲" }[P.state];
  $("#pl-sub").textContent = `${word} ${d}`;
}

/* ------------------------------------------------------------------ 模拟 */
function emit12() {
  const j = byId[12];
  if (j.state !== "run") return;
  const n = Math.random() < 0.18 ? 3 : 1;
  for (let i = 0; i < n; i++) later(() => { if (j.state === "run") write(j, LIVE12[Math.floor(Math.random() * LIVE12.length)](Date.now())); }, i * 80);
  later(emit12, rnd(3000, 6200));
}
function emit14() {
  const j = byId[14];
  if (j.state !== "run") return;
  if (!j.pending.length) return endJob(j, "exit", 0);
  write(j, j.pending.shift());
  later(emit14, rnd(100, 300));
}
function init() {
  jobs = []; for (const k of Object.keys(byId)) delete byId[k];
  seed();
  buildStream();
  $("#jd-bays").innerHTML = [byId[14], byId[12]].map(bayHTML).join("");
  $("#jdock").classList.remove("out");
  $("#jump").hidden = true;
  $("#jump").innerHTML = `${svg("down", 14, 3)}有新消息`;
  setProc("tool");
  P.since = byId[14].started;
  syncDock();
  renderInspector();
  const sc = $("#scroll");
  sc.scrollTop = sc.scrollHeight;
  later(emit12, 1800);
  later(emit14, 400);
  tick();
}
function reset() {
  closePop();
  for (const t of timers) clearTimeout(t);
  timers = new Set();
  if (V) { V = null; $("#jv").hidden = true; }
  init();
}
$("#jump").addEventListener("click", () => { $("#scroll").scrollTo({ top: $("#scroll").scrollHeight, behavior: "smooth" }); $("#jump").hidden = true; });
$("#scroll").addEventListener("scroll", () => { const s = $("#scroll"); if (s.scrollHeight - s.scrollTop - s.clientHeight < 40) $("#jump").hidden = true; }, { passive: true });
$("#mc-replay").addEventListener("click", reset);
$("#mc-theme").addEventListener("click", (e) => {
  const night = document.documentElement.dataset.theme !== "night";
  if (night) document.documentElement.dataset.theme = "night"; else delete document.documentElement.dataset.theme;
  e.currentTarget.setAttribute("aria-pressed", String(night));
  e.currentTarget.textContent = night ? "亮" : "夜";
  colors = null;
  if (V) V.mapDirty = true;
});
wireViewer();
init();
ticker = setInterval(tick, 250);
requestAnimationFrame(frame);
window.__jobs = { reset, byId, endJob, openViewer, closeViewer, gotoCall };
})();
