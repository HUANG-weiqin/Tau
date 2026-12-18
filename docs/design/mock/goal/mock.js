// 目标和清单的界面实样。原生 JS，假数据。
// 一份状态 S，各处（目标条、铭牌、进程栏、写信框、详情栏、通知）都从它画。
// 前提：设了目标，人就走开了。所以目标要自己结束，每种结束都写理由，结束时发通知。
// 演示的故事：你给一个弱模型定了目标，人走开；它做到一半自己停了，界面自动续跑；
// 最后它自己标完成、写理由，目标结束，你收到一条通知。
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
const mins = (ms) => String(Math.max(0, Math.floor(ms / 60000)));
const span = (ms) => (ms < 60000 ? `${Math.max(0, Math.floor(ms / 1000))} 秒` : `${Math.floor(ms / 60000)} 分钟`);
const hm = (ts) => { const d = new Date(ts); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const ICONS = {
  ext: ["M7 17L17 7", "M9 7h8v8"], re: ["M20 12a8 8 0 1 1-2.3-5.6", "M20 4v5h-5"], check: ["M5 12.5l4.5 4.5L19 7.5"],
  stop: ["M6 6h12v12H6z"], play: ["M7 5l11 7-11 7z"], pen: ["M4 20h4L19 9l-4-4L4 16z"], x: ["M6 6l12 12", "M18 6L6 18"], arrow: ["M4 12h15", "M13 6l6 6-6 6"], down: ["M6 9l6 6 6-6"],
};
const svg = (name, size = 12, sw = 2.8) => `<svg aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${sw}" stroke-linecap="square">${ICONS[name].map((d) => `<path d="${d}"/>`).join("")}</svg>`;
/** 真的 Pill 结构（common.js） */
const pill = ({ label, icon, size = "sm", attrs = "" }) =>
  `<button type="button" class="pill ${size} ${icon ? "" : "bare"}" ${attrs}><span class="pill-shell"><span class="pill-face"><span class="pill-txt">${label}</span>${icon ? `<span class="chip" aria-hidden="true">${svg(icon, 13)}</span>` : ""}</span></span></button>`;
const key = (label, act, { icon, pri, title } = {}) => `<button type="button" class="gkey ${pri ? "pri" : ""}" data-act="${act}" ${title ? `title="${esc(title)}"` : ""}>${icon ? svg(icon, 11) : ""}${label}</button>`;

/* ------------------------------------------------------------------ 剧本里的文字 */
const GOAL = "把 goal 模式做完：todo 工具、桥里的续跑循环、tx goal 的命令都要有，tx wait 要认目标。npm test 和 typecheck 全绿再停。我不在电脑前，做完自己收尾，写清楚结果。";
const MY_GOAL = "补齐 goal 模式的测试：续跑、卡住、出错、你停下四种结束都要有用例，npm test 全绿为止。";
const STEPS = [
  "读 kb-extras 里清单和续跑的两行",
  "写 todo 工具定义",
  "在桥里写续跑循环",
  "续跑的结束规则和卡住判定",
  "tx goal 的四个命令",
  "tx wait 认目标",
  "跑完成门槛",
];
const DONE_REASON = [
  "7 步都做完了，完成门槛全过。",
  "todo 工具：`extras/tools/todo.ts`，整份替换清单，也能设目标、结束目标",
  "续跑循环：`extras/gui/bridge/goal.ts`，停下了、没结束，就寄一行“继续”",
  "连续 3 次续跑没有动作就结束，理由写“卡住”",
  "`tx goal set / show / end / resume`；`tx wait` 遇到进行中的目标不算结束",
  "`npm test` 412 条通过，`typecheck` 0 个错",
];
const BLOCK_REASON = "续跑循环要读每一轮的结束原因。投影里没有，只能从 history 里一条条翻，会随年头变慢。要么内核把它放进投影（改契约，按 AGENTS.md 要你先点头），要么接受慢。我停在这里，等你定。";
const contRaw = (n, left, next) => `【目标续跑 ${pad(n)}】目标还没结束，还剩 ${left} 步，下一步：${next}。接着做。做完了，用 todo 结束目标并写理由；有只能由用户定的事，也用 todo 结束目标，理由写清楚要用户定什么。`;
/** 结束的种类：谁结束的、写成什么 */
const END = {
  done: { word: "完成", by: "它", tag: "" },
  blocked: { word: "需要你", by: "它", tag: "acc" },
  stuck: { word: "卡住了", by: "界面", tag: "" },
  error: { word: "出错了", by: "界面", tag: "warn" },
  stopped: { word: "被停止", by: "你", tag: "" },
  user: { word: "你结束的", by: "你", tag: "" },
};

/* ------------------------------------------------------------------ 状态 */
let S;
function fresh() {
  return {
    phase: "idle", since: vnow(), tool: "",
    goal: null,          // { text, by: 你|它, at, st: run|resume|ended, end: { kind, reason, at }, resumes: [{n, at, from, left, idle, raw}] }
    todo: [],            // { t, s: todo|now|ok, at }
    todoAt: 0,
    mode: "letter",
    idleRuns: 0,         // 连续没有动作的续跑
    acted: false,        // 这一轮有没有工具调用（判卡住用）
    unseen: 0,           // 标签页标题上的数
  };
}
let gen = 0;            // 剧本代号：跳状态、重演时让旧的剧本停下
let fast = false;
// 虚拟时钟：快进时每等 1 秒算 40 秒，跳到某个状态时各处的时刻才拉得开
let vshift = 0;
const vnow = () => Date.now() + vshift;
const sleep = (ms) => { if (fast) { vshift += ms * 40; return Promise.resolve(); } return new Promise((r) => setTimeout(r, ms)); };

/* ------------------------------------------------------------------ 派生 */
const doneN = () => S.todo.filter((x) => x.s === "ok").length;
const nowStep = () => S.todo.findIndex((x) => x.s === "now");
const leftN = () => S.todo.filter((x) => x.s !== "ok").length;
const nextText = () => { const i = nowStep(); return i >= 0 ? S.todo[i].t : S.todo.find((x) => x.s === "todo")?.t ?? "收尾"; };
const live = () => S.goal && S.goal.st !== "ended";
const stWord = (g) => (g.st === "run" ? "进行中" : g.st === "resume" ? "停下了" : END[g.end.kind].word);
const frac = () => `${doneN()}/${S.todo.length || "–"}`;

/* ------------------------------------------------------------------ 消息流 */
const stream = () => $("#stream");
let cur = null; // 当前这一条助手消息（.abox）
const ts = (t, padTop = 4) => `<div class="ts wide-only" style="padding-top:${padTop}px">${clock(t)}<span class="tick" aria-hidden="true"></span></div>`;
function add(html) {
  const sc = $("#scroll");
  const near = sc.scrollHeight - sc.scrollTop - sc.clientHeight < 140;
  stream().insertAdjacentHTML("beforeend", html);
  if (near || fast) requestAnimationFrame(() => sc.scrollTo({ top: sc.scrollHeight, behavior: fast ? "auto" : "smooth" }));
  else $("#jump").hidden = false;
}
function turn() {
  add(`<div class="grp" style="display:contents">${ts(vnow())}<div class="abox"></div></div>`);
  cur = $$("#stream .abox").pop();
  return cur;
}
function inTurn(html) {
  if (!cur) turn();
  $(".working", cur)?.remove();
  cur.insertAdjacentHTML("beforeend", html);
  add("");
}
function working(on, word = "在想") {
  $$("#stream .working").forEach((w) => w.remove());
  if (!on) return;
  if (!cur) turn();
  cur.insertAdjacentHTML("beforeend", `<div class="working"><span class="wk-l">MODEL</span><span class="wk-t">${word}</span><span class="wk-dots" aria-hidden="true"><i></i><i></i><i></i></span><span class="wk-s mono" data-since="${vnow()}">0s</span><span class="scan" aria-hidden="true"></span></div>`);
  add("");
}
function band(label, text, warn = false) {
  cur = null;
  add(`<div class="band hatch-l"><span class="band-in"><span class="bl ${warn ? "warn" : ""}">${label}</span><span class="bt">${text}</span></span></div>`);
}
function myLetter(text, at = vnow()) {
  cur = null;
  add(`<div class="grp" style="display:contents">${ts(at, 11)}<div class="userbox"><article class="card letter me"><div class="lh me"><span class="lh-k">你</span></div><p class="lbody">${esc(text)}</p></article></div></div>`);
}
/** 你设的目标：你的信的一种 */
function goalLetter(text, replaced) {
  cur = null;
  add(`<div class="grp" style="display:contents">${ts(vnow(), 11)}<div class="userbox"><article class="card letter me goalset"><div class="lh me"><span class="lh-k">你</span><span class="tag acc">${replaced ? "换目标" : "设目标"}</span><span class="label">GOAL</span></div><p class="lbody">${esc(text)}</p><div class="gs-f">它会一直做到自己结束目标。中途停下，界面替你寄“继续”。结束时写理由，发通知给你。</div></article></div></div>`);
}
/** 它设的目标：在它的回复里，一张小卡，标明是它设的 */
function goalByModel(text, changed) {
  inTurn(`<div class="gself"><div class="gself-h"><span class="tag line">它${changed ? "改了" : "设了"}目标</span><span class="label">GOAL · SET BY MODEL</span></div><p>${esc(text)}</p><div class="gself-f">从现在起它停下就会被续跑，直到它自己结束目标。<button type="button" class="link" data-act="edit">改成我的</button><button type="button" class="link" data-act="end">结束它</button></div></div>`);
}
function reply(text) {
  inTurn(`<div class="reply"><div class="md"><p>${esc(text)}</p></div></div>`);
}
let callN = 0;
/** 同一条回复里连着的调用排在同一组 .calls 里，和真界面一样 */
function addLi(li) {
  if (!cur) turn();
  $(".working", cur)?.remove();
  const last = cur.lastElementChild;
  if (last && last.matches("ul.calls")) { last.insertAdjacentHTML("beforeend", li); add(""); }
  else inTurn(`<ul class="calls">${li}</ul>`);
}
function call(tool, sum, { run = true } = {}) {
  const id = "c" + ++callN;
  addLi(`<li class="call ${run ? "run" : ""}" id="${id}"><div class="chead"><span class="clabel"><span class="cl">${tool}</span></span><span class="cbody"><span class="csum">${esc(sum)}</span><span class="cr" data-cr>${run ? `运行中<span class="run-s mono" data-since="${vnow()}">0s</span>` : "完成"}</span></span></div>${run ? `<span class="scan" aria-hidden="true"></span>` : ""}</li>`);
  S.acted = true;
  return id;
}
function finish(id, text = "完成") {
  const el = id && $("#" + id);
  if (!el) return;
  el.classList.remove("run");
  $(".scan", el)?.remove();
  $("[data-cr]", el).innerHTML = text;
}
/** 清单的工具条：只写这一次改了什么 */
function todoCall(diff, label = "", { hot = false } = {}) {
  const chips = diff.map(([k, i]) => {
    const x = S.todo[i];
    const cls = k === "ok" ? "ok" : k === "now" ? "now" : "new";
    return `<span class="tdc ${cls}"><i aria-hidden="true"></i><span class="mono">${pad(i + 1)}</span>${esc(x.t)}</span>`;
  }).join("");
  const all = S.todo.map((x, i) => `<li class="${x.s}"><span class="mono">${pad(i + 1)}</span>${x.s === "ok" ? "完成" : x.s === "now" ? "在做" : "待做"} · ${esc(x.t)}</li>`).join("");
  addLi(`<li class="call td"><button type="button" class="chead" data-act="td" aria-expanded="false" title="点开看整份清单"><span class="clabel"><span class="cl">TODO</span></span><span class="cbody">${label ? `<span class="tdc new ${hot ? "hot" : ""}">${label}</span>` : ""}${chips}<span class="cr"><b>${frac()}</b>&nbsp;步</span></span></button><ol class="td-all" hidden>${all}</ol></li>`);
  S.acted = true;
}
function contRow(n, idle) {
  cur = null;
  const r = S.goal.resumes[n - 1];
  add(`<div class="grp" style="display:contents">${ts(r.at, 6)}<div class="cont ${idle ? "idle" : ""}"><div class="cont-r"><span class="cont-k">${svg("re", 12)}续跑 <span class="num">${pad(n)}</span></span><span class="cont-t"><span>${idle ? "上一轮又停了，还是没有动作" : `上一轮停在 <b>${r.from}</b>，目标没结束`}</span><span class="dim mono">剩 ${r.left} 步</span><button type="button" class="link" data-act="raw" aria-expanded="false">原文</button></span></div><pre hidden>${esc(r.raw)}</pre></div></div>`);
}
function stopLine(text) {
  cur = null;
  add(`<div class="grp" style="display:contents"><span class="wide-only"></span><div class="stopline"><span>${text}</span></div></div>`);
}
/** 目标结束：一张结算卡。写谁结束的、理由、用时。它不需要你点什么，只是报告 */
function endCard() {
  const g = S.goal, e = g.end, k = END[e.kind];
  const lines = Array.isArray(e.reason) ? e.reason : [e.reason];
  const md = (s) => esc(s).replace(/`([^`]+)`/g, "<code>$1</code>");
  const body = lines.length > 1 ? `<p class="ge-lead">${md(lines[0])}</p><ul class="ge-sum">${lines.slice(1).map((l) => `<li>${md(l)}</li>`).join("")}</ul>` : `<p class="ge-lead">${md(lines[0])}</p>`;
  const act = e.kind === "done" ? pill({ label: "没做完，接着跑", icon: "re", attrs: 'data-act="resume"' })
    : e.kind === "blocked" ? `<span class="dim">回它的话，目标就接着跑。</span>`
    : pill({ label: "接着跑", icon: "play", attrs: 'data-act="resume"' });
  const html = `<div class="gend k-${e.kind}" data-end="${e.at}"><div class="lh"><span class="lh-k">目标结束 · ${k.word}</span><span class="label">GOAL END</span><span class="mono">${frac()} 步 · 用时 ${span(e.at - g.at)} · 续跑 ${g.resumes.length} 次</span><span class="ge-by">${k.by === "它" ? "它结束的" : k.by === "界面" ? "界面结束的" : "你结束的"}</span></div><div class="perf" aria-hidden="true"></div>
    <div class="ge-b"><span class="num ge-ghost" aria-hidden="true">${frac()}</span>
      <div class="ge-k"><span class="tag ${k.tag}">理由</span>${k.by === "界面" ? `<span class="dim">界面按规则写的</span>` : k.by === "它" ? `<span class="dim">它写的</span>` : ""}</div>
      ${body}
      <div class="ge-a">${act}</div>
    </div></div>`;
  if (k.by === "它") inTurn(html);
  else { cur = null; add(`<div class="grp" style="display:contents">${ts(e.at, 6)}<div class="abox">${html}</div></div>`); }
}

/* ------------------------------------------------------------------ 状态动作 */
function phase(p, tool = "") {
  S.phase = p; S.tool = tool; S.since = vnow();
  if (p === "model") working(true, tool || "在想"); else if (p !== "tool") working(false);
  render();
}
function setTodo(i, s) {
  S.todo[i].s = s; S.todo[i].at = vnow(); S.todoAt = vnow();
}
/** 推进一步：i 完成，下一步开始 */
function advance(i) {
  setTodo(i, "ok");
  const diff = [["ok", i]];
  if (i + 1 < S.todo.length) { setTodo(i + 1, "now"); diff.push(["now", i + 1]); }
  todoCall(diff);
}
function newGoal(text, by) {
  S.goal = { text, by, at: vnow(), st: "run", resumes: [] };
  S.idleRuns = 0;
}
/** 你设目标（或换掉现在的） */
function userSetsGoal(text) {
  const replaced = live();
  newGoal(text, "你");
  goalLetter(text, replaced);
}
/** 结束目标：写理由、出结算卡、发通知 */
function endGoal(kind, reason) {
  const g = S.goal;
  g.st = "ended";
  g.end = { kind, reason, at: vnow() };
  endCard();
  notify();
  render();
}
/** 一轮停下了：界面看目标还没结束，就续跑；连续 3 次没动作就结束 */
async function endTurn(my) {
  phase("idle");
  if (!S.goal || S.goal.st !== "run") return;
  const from = frac();
  S.goal.st = "resume"; render();
  stopLine(`这一轮<b>正常结束</b>，目标停在 ${from}，它没结束目标`);
  await sleep(1500);
  if (my !== gen) return;
  const idle = !S.acted;
  S.idleRuns = idle ? S.idleRuns + 1 : 0;
  if (S.idleRuns >= 3) {
    endGoal("stuck", `连续 3 次续跑，它一个工具都没调，只回了话。停在 ${from}，下一步是“${nextText()}”。`);
    return;
  }
  const n = S.goal.resumes.length + 1;
  S.goal.resumes.push({ n, at: vnow(), from, left: leftN(), idle, raw: contRaw(n, leftN(), nextText()) });
  S.goal.st = "run"; S.acted = false;
  contRow(n, idle);
  phase("model");
}

/* ------------------------------------------------------------------ 通知（实样里画成右上角的一张卡，真界面用浏览器通知） */
function notify() {
  const g = S.goal, e = g.end, k = END[e.kind];
  const first = Array.isArray(e.reason) ? e.reason[0] : e.reason;
  S.unseen++;
  document.title = `(${S.unseen}) tau`;
  const box = $("#gnote");
  box.className = `gnote k-${e.kind}`;
  box.innerHTML = `<div class="gn-h"><span class="gn-app">tau</span><span class="mono">${hm(e.at)}</span><button type="button" class="gn-x" data-act="note-x" aria-label="关掉">${svg("x", 10)}</button></div>
    <b class="gn-t">内核 · 目标结束：${k.word}</b><p>${esc(first)}</p>`;
  box.hidden = false;
  if (!fast) setTimeout(() => { if (box.innerHTML.includes(esc(first))) box.hidden = true; }, 9000);
}

/* ------------------------------------------------------------------ 画 */
function cellsHTML() {
  if (!S.todo.length) return `<span class="gb-empty">它还没写步骤</span>`;
  return S.todo.map((x, i) => `<i class="${x.s === "ok" ? "d" : x.s === "now" ? "n" : ""}" title="${pad(i + 1)} · ${esc(x.t)}"></i>`).join("");
}
function reasonFirst(e) { return Array.isArray(e.reason) ? e.reason[0] : e.reason; }
function renderBar() {
  const bar = $("#gbar"), g = S.goal;
  if (!g || g.hidden) { bar.hidden = true; return; }
  if (bar.hidden) { bar.hidden = false; bar.classList.add("in"); setTimeout(() => bar.classList.remove("in"), 400); }
  bar.dataset.st = g.st;
  bar.dataset.end = g.st === "ended" ? g.end.kind : "";
  $("#gb-k").textContent = g.st === "ended" ? "ENDED" : "GOAL";
  $("#gb-st").textContent = stWord(g);
  $("#gb-rs").textContent = `续跑 ${pad(g.resumes.length)}`;
  $("#gb-rs").classList.toggle("on", g.resumes.length > 0);
  const text = $("#gb-text");
  if (g.st === "ended") {
    text.classList.add("rsn");
    text.innerHTML = `<span class="tag ${END[g.end.kind].tag}">理由</span>${esc(reasonFirst(g.end).replace(/`/g, ""))}`;
  } else {
    text.classList.remove("rsn");
    text.textContent = g.text;
  }
  $("#gb-big").textContent = doneN();
  $("#gb-of").textContent = `/${S.todo.length || "–"}`;
  $("#gb-cells").innerHTML = cellsHTML();
  const i = nowStep();
  const who = `<span class="gb-who ${g.by === "它" ? "m" : ""}">${g.by}设的</span>`;
  const now = g.st === "run" ? `${who}<span class="tag line">在做</span><b>${i >= 0 ? `${pad(i + 1)} · ${esc(S.todo[i].t)}` : S.todo.length ? "收尾" : "先列步骤"}</b>`
    : g.st === "resume" ? `${who}<span class="tag acc">续跑</span><b>它自己停了，目标没结束</b><span class="mono">马上寄“继续”</span>`
    : `${who}<span class="tag">目标</span><span class="q">${esc(g.text)}</span>`;
  $("#gb-now").innerHTML = now;
  const k = g.st === "ended" ? g.end.kind : g.st;
  $("#gb-keys").innerHTML = {
    run: key("改", "edit", { icon: "pen" }) + key("结束", "end", { icon: "stop", title: "结束目标，不再续跑。这一轮照常做完" }),
    resume: key("改", "edit", { icon: "pen" }) + key("结束", "end", { icon: "stop" }),
    done: key("没做完", "resume", { icon: "re", title: "没做完，接着跑" }) + key("收起", "hide", { icon: "down" }),
    blocked: key("去回话", "answer", { icon: "arrow", pri: true }) + key("收起", "hide", { icon: "down" }),
    stuck: key("接着跑", "resume", { icon: "play", pri: true }) + key("改目标", "edit", { icon: "pen" }) + key("收起", "hide", { icon: "down" }),
    error: key("接着跑", "resume", { icon: "play", pri: true }) + key("收起", "hide", { icon: "down" }),
    stopped: key("接着跑", "resume", { icon: "play" }) + key("收起", "hide", { icon: "down" }),
    user: key("接着跑", "resume", { icon: "play" }) + key("收起", "hide", { icon: "down" }),
  }[k];
}
function renderPlate() {
  const word = { idle: "空闲", model: "在写", tool: "等工具" }[S.phase];
  $("#pt-phase").textContent = word;
  $("#pt-dur-k").textContent = S.phase === "idle" ? "已空闲" : "已等";
  const g = S.goal;
  $("#pt-goal").hidden = !g;
  if (g) {
    const v = $("#pt-goal-v");
    v.textContent = g.st === "ended" ? END[g.end.kind].word : frac();
    v.className = "mono g" + (g.st === "ended" && g.end.kind === "error" ? " w" : "");
  }
  $("#btn-stop").toggleAttribute("disabled", S.phase === "idle");
  $("#vlabel").textContent = `PROC e7 / SEG 02 / GOAL ${g ? (g.st === "ended" ? "END " + g.end.kind.toUpperCase() : g.st.toUpperCase()) : "OFF"} / STEP ${pad(doneN())}`;
}
function renderList() {
  const g = S.goal;
  const lamp = $("#pl-lamp");
  lamp.className = "lamp" + (S.phase === "idle" ? " idle" : "");
  lamp.innerHTML = `<i class="${S.phase === "idle" ? "on" : ""}"></i><i class="${S.phase === "model" ? "on run" : ""}"></i><i class="${S.phase === "tool" ? "on run" : ""}"></i>`;
  $("#pl-row").dataset.st = S.phase === "idle" ? "idle" : "running";
  $("#pl-run-n").textContent = S.phase === "idle" ? "0" : "1";
  const gm = $("#pl-gm");
  gm.hidden = !g;
  if (g) {
    const k = g.st === "ended" ? g.end.kind : "";
    gm.className = "gm" + (k ? " end k-" + k : "");
    gm.title = `目标 ${stWord(g)}`;
    gm.innerHTML = k && k !== "done" ? END[k].word : `<span class="gm-c">${S.todo.map((x) => `<i class="${x.s === "ok" ? "d" : x.s === "now" ? "n" : ""}"></i>`).join("")}</span><b>${frac()}</b>`;
  }
  const i = nowStep();
  const sub = !g ? { idle: "空闲 · 1 分钟", model: "在写", tool: `等工具 · ${S.tool}` }[S.phase]
    : g.st === "ended" ? `目标结束 · ${END[g.end.kind].word} · ${reasonFirst(g.end).replace(/`/g, "")}`
    : i >= 0 ? `目标 ${pad(i + 1)} · ${S.todo[i].t}` : "目标 · 先列步骤";
  $("#pl-sub").textContent = sub;
}
function renderDock() {
  const dock = $("#dock"), g = S.goal, goalMode = S.mode === "goal";
  dock.classList.toggle("k-run", S.phase !== "idle");
  dock.classList.toggle("k-goal", goalMode);
  $("#mode-letter").setAttribute("aria-pressed", String(!goalMode));
  $("#mode-goal").setAttribute("aria-pressed", String(goalMode));
  $("#mode-goal-l").textContent = live() ? "换目标" : "设目标";
  $("#dk-letter").textContent = goalMode ? "GOAL" : "LETTER";
  $("#dk-to").textContent = goalMode ? "目标给" : "写信给";
  const lamp = $("#dk-lamp");
  lamp.className = "lamp";
  lamp.innerHTML = `<i class="${S.phase === "idle" ? "on" : ""}"></i><i class="${S.phase === "model" ? "on run" : ""}"></i><i class="${S.phase === "tool" ? "on run" : ""}"></i>`;
  $("#dk-stb").textContent = { idle: "空闲", model: "在写", tool: `等工具 ${S.tool}` }[S.phase];
  const blocked = g && g.st === "ended" && g.end.kind === "blocked";
  const pre = $("#dk-pre");
  pre.hidden = !blocked || goalMode;
  $("#dk-pre-p").textContent = blocked ? reasonFirst(g.end) : "";
  $("#dk-well").classList.toggle("pre", !pre.hidden);
  const input = $("#compose-input");
  let tok, cap, fate, go, ph;
  if (goalMode) {
    tok = "GOAL"; cap = "";
    fate = live() ? "换掉现在的目标。步骤清单留着，它会按新目标重排" : "寄出后你就可以走开：它一直做到自己结束目标，结束时写理由、发通知";
    go = live() ? "换目标" : "设目标";
    ph = "写下要它一直做到完成的事。写清楚“做到什么程度算完”…";
  } else if (S.phase === "idle") {
    tok = "NOW"; cap = "";
    fate = blocked ? "立即开始新一轮。这是回它的话：目标接着跑" : live() ? "立即开始新一轮；目标照常续跑" : g ? "立即开始新一轮；目标已结束，不续跑" : "立即开始新一轮";
    go = "寄出";
    ph = blocked ? "回它的话，目标会接着跑…" : "写给 内核…";
  } else {
    tok = "00"; cap = "封在排队";
    fate = live() ? "排进队，下个安全点并进这一轮；不打断目标" : "排进队，下个安全点并进这一轮";
    go = "寄出";
    ph = "内核 在跑。写下要补充的话，寄出后排队…";
  }
  $("#dk-tok").textContent = tok; $("#dk-tcap").textContent = cap; $("#dk-fate-p").textContent = fate;
  $("#dk-go-t").textContent = go;
  input.placeholder = ph;
  $("#dk-go").disabled = !input.value.trim();
}
function renderInspector() {
  const body = $("#insp-body"), g = S.goal;
  const top = body.scrollTop;
  const cell = (en, label, v, cls = "") => `<div class="istat ${cls}"><dt><span class="label">${en}</span><span>${label}</span></dt><dd style="--n:3">${v}</dd></div>`;
  const sec = (zh, en, n) => `<h3 class="isec"><span>${zh}</span><span class="label dim">${en}</span><span class="sep" aria-hidden="true"></span><span class="mono n">${n}</span></h3>`;
  $("#tab-c").hidden = !g;
  $("#tab-n").textContent = g ? (g.st === "ended" ? END[g.end.kind].word : frac()) : "";
  if (!g) {
    body.innerHTML = `<div class="ipage"><div class="ibody"><div class="gempty"><h3>这个进程没有目标</h3>
      <p>没有目标时，它一轮做完就停，等你下一封信。弱模型常在半路就结束这一轮，说一句“接下来我会……”就不动了。</p>
      <p>设了目标，你就可以走开。它停下时只要还没自己结束目标，界面就替你寄一行“继续”。它做完、需要你、卡住或出错，目标就结束，写明理由，发通知给你。</p>
      <p>它自己也能设目标：接到一件大活时，它可以先给自己定个目标，再开始做。</p>
      <div>${pill({ label: "设目标", icon: "arrow", attrs: 'data-act="mode-goal"' })}</div></div>
      ${S.todo.length ? `<section class="isection">${sec("上一个目标的步骤", "STEPS", frac())}${stepsHTML()}</section>` : ""}
      ${rulesHTML(sec)}</div></div>`;
    body.scrollTop = top;
    return;
  }
  const e = g.end, k = e ? END[e.kind] : null;
  const endAt = e?.at ?? vnow();
  body.innerHTML = `<div class="ipage">
    <dl class="istats">${cell("STEPS", "步骤", `<span>${doneN()}</span><span class="u">/${S.todo.length || "–"}</span>`, g.st === "run" ? "hot" : "")}${cell("RESUMES", "自动续跑", `<span>${g.resumes.length}</span><span class="u">次</span>`)}${cell("TIME", "用时", `<span data-elapsed="${g.at}">${mins(endAt - g.at)}</span><span class="u">分钟</span>`)}</dl>
    <div class="ibody">
      ${e ? `<section class="isection">${sec("结束理由", "END", k.word)}
        <div class="gcard k-${e.kind}"><div class="gcard-h"><span class="tag ${k.tag}">${k.word}</span><span class="mono">${hm(e.at)} · ${k.by === "它" ? "它结束的" : k.by === "界面" ? "界面按规则结束的" : "你结束的"}</span></div>
          ${(Array.isArray(e.reason) ? e.reason : [e.reason]).map((l, j) => `<p class="${j ? "sub" : ""}">${esc(l.replace(/`/g, ""))}</p>`).join("")}
          <div class="gcard-f"><span class="sp"></span>${e.kind === "blocked" ? `<button type="button" class="link" data-act="answer">去回话</button>` : `<button type="button" class="link" data-act="resume">${e.kind === "done" ? "没做完，接着跑" : "接着跑"}</button>`}</div></div>
      </section>` : `<p class="inote">它停下时只要还没自己结束目标，界面就替你寄一行“继续”。你可以走开：结束时会写理由，发通知给你。</p>`}
      <section class="isection">${sec("目标", "GOAL", `${g.by}设的`)}
        <div class="gcard ${live() ? "run" : ""}"><p>${esc(g.text)}</p>
          <div class="gcard-f"><span class="mono">${g.by} ${hm(g.at)} 设的</span><span class="sp"></span>
            <button type="button" class="link" data-act="edit">${g.by === "它" ? "改成我的" : "改"}</button>
            ${live() ? `<button type="button" class="link k" data-act="end">结束</button>` : ""}</div></div>
        ${g.by === "它" ? `<p class="inote">这个目标是它自己设的。它能改自己设的目标；你设的目标它改不了。你一改，就变成你设的。</p>` : ""}
      </section>
      <section class="isection">${sec("它的步骤", "STEPS", frac())}
        ${S.todo.length ? stepsHTML() : `<p class="inote">它还没写步骤。它用 todo 工具写下以后，这里一行一步。</p>`}
        ${S.todoAt ? `<p class="inote">步骤是它自己写的，界面只读。最后一次改：<span class="fg mono" data-ago="${S.todoAt}"></span>。</p>` : ""}
      </section>
      <section class="isection">${sec("自动续跑", "RESUMES", g.resumes.length)}
        ${g.resumes.length ? `<ul class="gresumes">${g.resumes.slice().reverse().map((r) => `<li class="${r.idle ? "none" : ""}"><span class="num">#${pad(r.n)}</span><span class="mono">${hm(r.at)}</span><span>${r.idle ? "上一轮没有动作" : `停在 ${r.from}，接着做`}</span></li>`).join("")}</ul>` : `<p class="inote">还没续跑过。</p>`}
        <div class="gmeter ${S.idleRuns ? "hot" : ""}"><span class="seg">${[0, 1, 2].map((j) => `<i class="${j < S.idleRuns ? "on" : ""}"></i>`).join("")}</span><span>连续没有动作的续跑 <b class="mono" style="color:var(--fg)">${S.idleRuns}/3</b>，到 3 就结束</span></div>
      </section>
      ${rulesHTML(sec)}
    </div></div>`;
  body.scrollTop = top;
}
function stepsHTML() {
  return `<ol class="gsteps">${S.todo.map((x, i) => `<li class="${x.s}"><span class="mono">${pad(i + 1)}</span><i aria-hidden="true"></i><span class="t">${esc(x.t)}</span><span class="w">${x.s === "ok" ? hm(x.at) : x.s === "now" ? "在做" : ""}</span></li>`).join("")}</ol>`;
}
function rulesHTML(sec) {
  return `<section class="isection">${sec("续跑和结束", "RULES", "")}<ul class="grules">
    <li><b>续跑</b><span>这一轮正常结束或步数用完，目标还没结束</span></li>
    <li><b>完成</b><span>它用 todo 结束目标，理由必填</span></li>
    <li><b>需要你</b><span>有只能由你定的事。它结束目标，理由写清楚要你定什么；你回了话，目标接着跑</span></li>
    <li><b>卡住</b><span>连续 3 次续跑，它一个工具都没调。界面结束目标</span></li>
    <li><b>出错</b><span>这一轮出错结束。界面结束目标，理由照抄出错原因</span></li>
    <li><b>你结束</b><span>你按了停止，或在目标条上点了结束</span></li>
    <li><b>通知</b><span>只在目标结束时通知你。中途每次停下都被续跑，不打扰你</span></li></ul></section>`;
}
function render() { renderBar(); renderPlate(); renderList(); renderDock(); renderInspector(); tick(); }

/* 计时：每秒一次 */
function tick() {
  const now = vnow();
  const d = dur(now - S.since);
  $("#pt-dur").textContent = d; $("#dk-dur").textContent = d;
  $$("[data-since]").forEach((n) => (n.textContent = `${Math.floor((now - +n.dataset.since) / 1000)}s`));
  const g = S.goal;
  if (g) $("#gb-meta").textContent = g.st === "ended" ? `${hm(g.end.at)} 结束 · 用时 ${span(g.end.at - g.at)}` : `已跑 ${span(now - g.at)} · ${g.by} ${hm(g.at)} 设的`;
  $$("[data-elapsed]").forEach((n) => (n.textContent = mins((g?.end?.at ?? now) - +n.dataset.elapsed)));
  $$("[data-ago]").forEach((n) => { const s = Math.floor((now - +n.dataset.ago) / 1000); n.textContent = s < 5 ? "刚刚" : s < 60 ? `${s} 秒前` : `${Math.floor(s / 60)} 分钟前`; });
}
setInterval(tick, 1000);

/* ------------------------------------------------------------------ 剧本 */
async function typeInto(text, my) {
  const input = $("#compose-input");
  input.focus();
  for (let i = 1; i <= text.length; i += 2) {
    if (my !== gen) return false;
    input.value = text.slice(0, i); renderDock();
    await sleep(22);
  }
  input.value = text; renderDock();
  await sleep(500);
  return my === gen;
}
function reset() {
  gen++;
  S = fresh();
  cur = null; callN = 0;
  document.title = "tau";
  $("#gnote").hidden = true;
  $("#stream").innerHTML = `<span class="vrule wide-only" aria-hidden="true"></span>`;
  $("#compose-input").value = "";
  $("#gbar").hidden = true;
  $("#jump").hidden = true;
  // 之前的对话
  const t0 = vnow() - 6 * 60000;
  band("换段", `第 2 段从 ${hm(t0 - 20 * 60000)} 开始`);
  myLetter("看一下 goal 模式该怎么接，先别写代码。", t0);
  turn();
  inTurn(`<ul class="calls"><li class="call"><div class="chead"><span class="clabel"><span class="cl">READ</span></span><span class="cbody"><span class="csum">.knowledge/kb-extras.md</span><span class="cr">完成</span></span></div></li></ul>`);
  reply("看完了。清单和续跑在 kb-extras 里已经判成 4.2，放上层就行，内核不用动。要我开始做吗？");
  phase("idle");
  S.since = vnow() - 60000;
  render();
}
const go = (my) => my === gen;

/** 剧本分成几段，跳状态时快进到那里。 */
async function scriptSet(my, animated) {
  // 你拨到“设目标”，写下目标，寄出，走开
  S.mode = "goal"; renderDock();
  if (animated) { await sleep(700); if (!(await typeInto(GOAL, my))) return false; }
  $("#compose-input").value = "";
  userSetsGoal(GOAL);
  S.mode = "letter";
  phase("model");
  await sleep(1400); if (!go(my)) return false;
  return await scriptSteps(my);
}
/** 它先列步骤，做两步，然后弱模型的老毛病：说一句“接下来我会……”就结束了这一轮 */
async function scriptSteps(my) {
  S.todo = STEPS.map((t) => ({ t, s: "todo", at: 0 }));
  setTodo(0, "now");
  todoCall([["now", 0]], `写下 ${STEPS.length} 步`);
  render();
  await sleep(900); if (!go(my)) return false;
  phase("tool", "read"); const c1 = call("READ", ".knowledge/kb-extras.md  · 第 104–113 行");
  await sleep(1100); if (!go(my)) return false;
  finish(c1); phase("model");
  await sleep(900); if (!go(my)) return false;
  advance(0); render();
  await sleep(700); if (!go(my)) return false;
  phase("tool", "write"); const c2 = call("WRITE", "~/.tau/tools/todo.json");
  await sleep(800); if (!go(my)) return false;
  finish(c2, "完成 · 1.2 KB");
  const c3 = call("WRITE", "extras/tools/todo.ts");
  await sleep(1000); if (!go(my)) return false;
  finish(c3, "完成 · 3.4 KB"); phase("model");
  await sleep(800); if (!go(my)) return false;
  advance(1); render();
  await sleep(900); if (!go(my)) return false;
  reply("todo 工具写好了，整份替换，写完回显清单。接下来我会在桥里写续跑循环。");
  await sleep(600); if (!go(my)) return false;
  S.acted = true;
  await endTurn(my);
  return go(my);
}
async function scriptRun(my) {
  await sleep(1100); if (!go(my)) return false;
  phase("tool", "write"); const c = call("WRITE", "extras/gui/bridge/goal.ts");
  await sleep(1200); if (!go(my)) return false;
  finish(c, "完成 · 5.8 KB");
  call("BASH", "node --test test/extras/gui/goal.test.ts");
  S.tool = "bash"; render();
  return go(my);
}
async function scriptDone(my) {
  await sleep(1600); if (!go(my)) return false;
  finish($$("#stream .call.run").pop()?.id, "退出 0 · 9 条通过"); phase("model");
  await sleep(800); if (!go(my)) return false;
  advance(2); render();
  const steps = [
    ["EDIT", "extras/gui/bridge/goal.ts  · 结束规则：卡住、出错、你停下", "edit", "完成"],
    ["WRITE", "extras/tx/goal.ts", "write", "完成 · 2.9 KB"],
    ["EDIT", "extras/tx/cmds.ts  · wait 的结束判断", "edit", "完成"],
  ];
  for (let j = 0; j < steps.length; j++) {
    const [tool, sum, t, res] = steps[j];
    await sleep(800); if (!go(my)) return false;
    phase("tool", t); const c = call(tool, sum);
    await sleep(900); if (!go(my)) return false;
    finish(c, res); phase("model");
    await sleep(500); if (!go(my)) return false;
    advance(3 + j); render();
  }
  await sleep(700); if (!go(my)) return false;
  phase("tool", "bash"); const c4 = call("BASH", "npm test && npm run typecheck && git diff --check");
  await sleep(2200); if (!go(my)) return false;
  finish(c4, "退出 0 · 412 条通过"); phase("model");
  await sleep(700); if (!go(my)) return false;
  // 它自己结束目标，写理由。不等你。
  setTodo(6, "ok");
  todoCall([["ok", 6]], "结束目标：完成", { hot: true });
  phase("idle");
  endGoal("done", DONE_REASON);
  return go(my);
}
async function scriptBlocked(my) {
  await sleep(1600); if (!go(my)) return false;
  finish($$("#stream .call.run").pop()?.id, "退出 0 · 9 条通过"); phase("model");
  await sleep(800); if (!go(my)) return false;
  advance(2); render();
  await sleep(800); if (!go(my)) return false;
  phase("tool", "bash"); const c = call("BASH", "rg -n \"ended\" src/kernel/observe.ts");
  await sleep(900); if (!go(my)) return false;
  finish(c, "退出 1 · 没找到"); phase("model");
  await sleep(800); if (!go(my)) return false;
  // 只能由你定的事：它结束目标，理由写清楚要你定什么
  todoCall([["now", 3]], "结束目标：需要你", { hot: true });
  phase("idle");
  endGoal("blocked", BLOCK_REASON);
  return go(my);
}
async function scriptStuck(my) {
  // 续跑以后它还是只说话、不动手。连续 3 次就结束
  for (let k = 0; k < 3; k++) {
    await sleep(1300); if (!go(my)) return false;
    reply(["好的，我继续。接下来写桥里的续跑循环。", "明白。我会先看一下桥的结构，再写续跑循环。", "收到，马上开始写续跑循环。"][k]);
    await sleep(500); if (!go(my)) return false;
    S.acted = false;
    await endTurn(my);
    if (!go(my)) return false;
  }
  return go(my);
}
async function scriptError(my) {
  await sleep(1600); if (!go(my)) return false;
  finish($$("#stream .call.run").pop()?.id, "退出 0 · 9 条通过"); phase("model");
  await sleep(1800); if (!go(my)) return false;
  // 这一轮出错结束：内核写的结束原因。界面结束目标，照抄原因
  phase("idle");
  const why = "出错：模型调用失败：429 Too Many Requests（重试 5 次后放弃）";
  cur = null;
  add(`<div class="endband"><span class="eb-stripe" aria-hidden="true"></span><div class="eb-ts">${clock(vnow())}<span class="tick"></span></div><div class="eb-body"><h2>这一轮出错结束</h2><p>${esc(why)}</p></div></div>`);
  endGoal("error", `这一轮出错结束，不续跑：${why}。停在 ${frac()}，下一步是“${nextText()}”。`);
  return go(my);
}
/** 另一条路：它自己设目标。你只寄了一封普通的信 */
async function scriptModelSets(my) {
  myLetter("goal 模式的测试还不全，补一下。");
  phase("model");
  await sleep(1300); if (!go(my)) return false;
  reply("这件活要好几步，我先给自己定个目标，免得做到一半停下。");
  newGoal(MY_GOAL, "它");
  S.todo = ["列出四种结束各要的用例", "续跑和卡住的用例", "出错和你停下的用例", "跑 npm test"].map((t) => ({ t, s: "todo", at: 0 }));
  setTodo(0, "now");
  todoCall([["now", 0]], "设目标 · 写下 4 步", { hot: true });
  goalByModel(MY_GOAL, false);
  render();
  await sleep(900); if (!go(my)) return false;
  phase("tool", "read"); const c = call("READ", "test/extras/gui/goal.test.ts");
  await sleep(1000); if (!go(my)) return false;
  finish(c); phase("model");
  await sleep(700); if (!go(my)) return false;
  advance(0); render();
  await sleep(600); if (!go(my)) return false;
  phase("tool", "edit"); call("EDIT", "test/extras/gui/goal.test.ts  · 续跑、卡住");
  return go(my);
}

async function play() {
  vshift = 0; reset(); const my = gen; fast = false;
  await sleep(600); if (!go(my)) return;
  if (await scriptSet(my, true) && await scriptRun(my)) await scriptDone(my);
}
async function jump(to) {
  vshift = to === "none" ? 0 : -22 * 60000;
  reset(); const my = gen;
  if (to === "none") { mark(to); return; }
  fast = true;
  try {
    if (to === "self") await scriptModelSets(my);
    else {
      await scriptSet(my, false);
      if (to === "stuck") await scriptStuck(my);
      else {
        await scriptRun(my);
        if (to === "done") await scriptDone(my);
        else if (to === "blocked") await scriptBlocked(my);
        else if (to === "error") await scriptError(my);
      }
    }
  } finally { fast = false; }
  if (!go(my)) return;
  S.since = vnow() - 4000;
  render(); mark(to);
  $("#scroll").scrollTo({ top: $("#scroll").scrollHeight });
}
function mark(to) { $$(".mc [data-jump]").forEach((b) => b.classList.toggle("on", b.dataset.jump === to)); }

/* ------------------------------------------------------------------ 交互 */
let armed = null;
function resume() {
  const g = S.goal;
  if (!g || live()) return;
  gen++;
  $$("#stream .gend .ge-a").forEach((a) => a.remove());
  g.st = "run"; delete g.end; S.idleRuns = 0; S.acted = false;
  const n = g.resumes.length + 1;
  g.resumes.push({ n, at: vnow(), from: frac(), left: leftN(), idle: false, raw: contRaw(n, leftN(), nextText()) });
  contRow(n, false);
  if (S.phase === "idle") phase("model"); else render();
}
function endByUser(kind, text, bandText) {
  if (!live()) return;
  gen++;
  if (S.phase !== "idle") { $$("#stream .call.run").forEach((c) => finish(c.id, "被停止")); phase("idle"); }
  if (bandText) band("停止", bandText);
  endGoal(kind, text);
}
document.addEventListener("click", (e) => {
  const t = e.target.closest("[data-act]");
  const jb = e.target.closest("[data-jump]");
  if (jb) { jump(jb.dataset.jump); return; }
  if (!t) return;
  const g = S.goal;
  switch (t.dataset.act) {
    case "td": { const list = t.parentElement.querySelector(".td-all"); list.hidden = !list.hidden; t.setAttribute("aria-expanded", String(!list.hidden)); break; }
    case "raw": { const pre = t.closest(".cont").querySelector("pre"); pre.hidden = !pre.hidden; t.setAttribute("aria-expanded", String(!pre.hidden)); t.textContent = pre.hidden ? "原文" : "收起"; break; }
    case "answer": S.mode = "letter"; renderDock(); $("#compose-input").focus(); break;
    case "mode-goal": setMode("goal"); break;
    case "edit": setMode("goal"); $("#compose-input").value = g?.text ?? ""; renderDock(); $("#compose-input").focus(); break;
    case "resume": resume(); break;
    case "hide": if (g) { const bar = $("#gbar"); bar.classList.add("out"); setTimeout(() => { g.hidden = true; bar.classList.remove("out"); render(); }, 180); } break;
    case "note-x": $("#gnote").hidden = true; break;
    case "end":
      if (armed !== t) { armed = t; t.classList.add("arm"); const old = t.innerHTML; t.innerHTML = "确认结束"; setTimeout(() => { if (armed === t) { armed = null; t.classList.remove("arm"); t.innerHTML = old; } }, 3000); break; }
      armed = null;
      endByUser("user", "你在目标条上点了结束。");
      break;
  }
});
$("#gb-text").addEventListener("click", (e) => { const b = e.currentTarget; b.setAttribute("aria-expanded", String(b.getAttribute("aria-expanded") !== "true")); });
function setMode(m) { S.mode = m; renderDock(); $("#compose-input").focus(); }
$("#mode-letter").addEventListener("click", () => setMode("letter"));
$("#mode-goal").addEventListener("click", () => setMode("goal"));
$("#compose-input").addEventListener("input", renderDock);
function send() {
  const input = $("#compose-input"), text = input.value.trim();
  if (!text) return;
  gen++;
  input.value = "";
  if (S.mode === "goal") {
    userSetsGoal(text); S.mode = "letter";
    if (S.phase === "idle") phase("model"); else render();
    return;
  }
  const g = S.goal;
  myLetter(text);
  // 它结束目标是因为需要你：你回了话，目标接着跑
  if (g && g.st === "ended" && g.end.kind === "blocked") {
    $$("#stream .gend .ge-a").forEach((a) => a.remove());
    g.st = "run"; delete g.end; g.hidden = false; S.idleRuns = 0; S.acted = false;
  }
  if (S.phase === "idle") phase("model"); else render();
}
$("#dk-go").addEventListener("click", send);
$("#compose-input").addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); } });
document.addEventListener("keydown", (e) => {
  if (e.altKey && (e.key === "g" || e.key === "G")) { e.preventDefault(); setMode(S.mode === "goal" ? "letter" : "goal"); }
  if (e.key === "/" && document.activeElement?.tagName !== "TEXTAREA") { e.preventDefault(); $("#compose-input").focus(); }
});
$("#btn-stop").addEventListener("click", () => {
  if (S.phase === "idle") return;
  if (live()) { endByUser("stopped", "你按了停止，这一轮停下，目标跟着结束。", "你停下了这一轮"); return; }
  gen++;
  $$("#stream .call.run").forEach((c) => finish(c.id, "被停止"));
  phase("idle");
  band("停止", "你停下了这一轮");
});
$("#scroll").addEventListener("scroll", () => { const sc = $("#scroll"); if (sc.scrollHeight - sc.scrollTop - sc.clientHeight < 60) $("#jump").hidden = true; });
$("#jump").addEventListener("click", () => { $("#scroll").scrollTo({ top: $("#scroll").scrollHeight, behavior: "smooth" }); $("#jump").hidden = true; });
$("#mc-play").addEventListener("click", () => { mark(""); play(); });
$("#mc-theme").addEventListener("click", (e) => {
  const night = document.documentElement.dataset.theme !== "night";
  if (night) document.documentElement.dataset.theme = "night"; else delete document.documentElement.dataset.theme;
  e.currentTarget.setAttribute("aria-pressed", String(night));
});

// 打开时停在“进行中”，点“从头演”看完整的一遍
jump("run");
})();
