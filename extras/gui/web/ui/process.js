// 聚焦的进程：铭牌、消息流、写信框。出错时铭牌变橙，流的末尾是结束带。
import { html, Icon, Pill, Tex, Contour, pad2, useRef, useState, useLayoutEffect, Fragment } from "./common.js";
import { itemsOf, foldMiddle, forkPoints, turnStart, clipText, phaseStartedAt, describeStart, canHandoff } from "../lib/messages.js";
import { askRemove } from "./remove.js";
import { segmentMessages, shownMessages } from "../lib/history.js";
import { formatClock } from "../lib/format.js";
import { jobCount, rulerOf } from "../lib/derive.js";
import { jobStartsOf, NO_CALL } from "../lib/jobs.js";
import { motionOn } from "../lib/motion.js";
import { Band, FoldRow, Ts, UserRow, HandoffRow, AssistantRow, OrphanRow, LiveRow, HeldRow } from "./messages.js";
import { GoalSetRow, ResumeRow, HaltRow, GoalEndRow } from "./goalmsg.js";
import { GoalBar } from "./goal.js";
import { barOf, briefOf, plateOf, stopTitle, withGoalEnd } from "../lib/goal.js";
import { PROC_TAB } from "../lib/tabs.js";
import { Compose } from "./compose.js";
import { JobDock } from "./jobs.js";
import { JobViewer } from "./jobview.js";
import { Follower } from "./follow.js";
import { slotKey, pending } from "./typer.js";

/** 上一轮没有正常结束时，下一条消息前面自动加的说明（内核 decide.ts 的 `endedNote`，这里只用来预告）。 */
const WAITED = "如果有进程在等你回信，它们已经收到上一轮的结束通知，之后的回复不会寄给它们。";
/** @param {any} ended */
function carryNote(ended) {
  if (ended === "stopped") return "（上一轮被停止。上面还没回复的消息都已取消：不要回应它们，只回应下面的信。）";
  if (ended === "stepLimit") return `（上一轮的步数用完了，停在中途。${WAITED}）`;
  if (ended && typeof ended === "object") return `（上一轮出错，没有做完：${ended.error}。${WAITED}）`;
  return null;
}

/** 铭牌右边：上下文占窗口几成、段尺。尺上的刻线是自动换段的阈值，接近它时尺变警告色。 */
function Ctx({ e, error, segMessages }) {
  const { pct, mark, near } = rulerOf(e.self.context, e.frozen?.threshold);
  const full = Math.floor(pct / 10);
  const part = pct % 10 >= 3;
  return html`<div class="ctx">
    <div class="ctx-l"><b>第 ${e.self.segment} 段</b><span>上下文已用</span></div>
    <div class="ctx-n"><span class="num ctx-big">${pct}</span><span class="num ctx-pc">%</span></div>
    <div class=${`ctx-ruler ${near ? "near" : ""}`}>
      ${mark !== null && html`<span class=${`ctx-mk ${mark > 55 ? "r" : ""}`} style=${`left:${mark}%`} aria-hidden="true"><span>自动换段</span></span>`}
      <div class=${`ctx-bar ${error ? "w" : ""}`} role="img" aria-label=${`上下文已用 ${pct}%${mark !== null ? `，自动换段的刻线在 ${mark}%` : ""}${near ? "，快到了" : ""}`}>${Array.from({ length: 10 }, (_, i) => html`<span class=${i < full ? "f" : i === full && part ? "p" : ""}></span>`)}</div>
      ${mark !== null && html`<span class="ctx-tick" style=${`left:${mark}%`} aria-hidden="true"></span>`}
    </div>
    <div class="mono ctx-m">这一段 ${segMessages} 条消息</div>
  </div>`;
}

/** @param {{ app: import("../app.js").App, e: import("../lib/derive.js").Entry }} p */
function Plate({ app, e }) {
  const d = app.describe(e);
  const error = e.status === "error";
  const running = e.status === "running";
  const parent = e.self.parent;
  const title = app.titleOf(e.id);
  const big = e.kind === "temp" ? title.title : e.name;
  const seg = e.self.segment;
  const lastLabel = running ? "已等" : "已空闲";
  const jobs = jobCount(e);
  const gb = briefOf(app.goals[e.id]);
  const gp = plateOf(gb);
  return html`<section class=${`plate-wrap ${error ? "err" : ""}`} aria-label="当前聚焦的进程">
    <${Tex} kind="tx-grid-d2" />
    <div class=${`plate ${error ? "err" : ""}`} key=${error ? "e" : "n"}>
      <${Tex} kind="tx-dots-y" mask="linear-gradient(100deg, transparent 50%, #000 96%)" />
      <div style="position:relative">
        <div class="plate-top"><span class="tag">当前聚焦</span><span class="mono" style="font-size:11px">${app.project?.name ?? "总管"} / ${e.id}</span></div>
        <div class="plate-name">
          <h1 class=${e.kind === "temp" ? "small" : ""} title=${big}>${big}</h1>
          <span class="plate-id">${e.memoryNs !== null && e.memoryNs !== e.preset ? `${e.memoryNs} · ${e.preset}` : e.preset}</span>
        </div>
        ${e.kind === "temp" && title.note && html`<div class="mono" style="font-size:11px;margin-top:6px">${title.note}</div>`}
        <dl class="plate-tags">
          <div><dt>阶段</dt><dd>${d.label}</dd></div>
          ${gp && html`<div><dt>目标</dt><dd class=${`mono g${gp.warn ? " w" : ""}`}>${gp.text}</dd></div>`}
          ${jobs > 0 && html`<div><dt>任务</dt><dd class="jmd"><button type="button" class="jm jm-b" aria-label=${`任务 ${jobs}，打开详情栏的任务页`} title="已放手、还在跑的任务。点一下打开详情栏的“任务”页" onClick=${() => app.setTab(PROC_TAB.jobs)}><i class="pulse" aria-hidden="true"></i><b>${jobs}</b></button></dd></div>`}
          ${error && html`<div><dt>上一轮</dt><dd class="w">出错</dd></div>`}
          ${e.self.phase.tag === "idle" && e.self.phase.ended && !error ? html`<div><dt>上一轮</dt><dd>${d.endedText}</dd></div>` : null}
          <div><dt>${lastLabel}</dt><dd class="mono">${d.dur}</dd></div>
          ${e.memoryNs !== null && e.memoryNs !== e.preset && html`<div><dt>记忆库</dt><dd class="mono">${e.memoryNs}</dd></div>`}
          ${parent && html`<div><dt>父进程</dt><dd class="mono">${parent}</dd></div>`}
        </dl>
      </div>
    </div>
    <div class="plate-r">
      <span class="slash xl-only" aria-hidden="true"></span>
      <${Ctx} e=${e} error=${error} segMessages=${e.self.messages} />
      <div class="plate-act">
        <div class="plate-act-row">
          <${Pill} size="sm" label="分叉" icon="fork" chip="gray" disabled=${running} title=${running ? "进程在跑时不能复制整个段。可以在某条消息上分叉" : "复制整个当前段，开一个新进程"} onClick=${() => app.fork(e.id)} />
          <${Pill} size="sm" label="换模型" icon="ext" chip="gray" disabled=${running} title=${running ? "进程在跑时不能换模型（要分叉）" : "带着当前这一段的上下文，用另一个模型分叉出一个新进程"} onClick=${(/** @type {Event} */ ev) => app.openDialog("switchmodel", /** @type {Element} */ (ev.currentTarget), { process: e.id })} />
          <${Pill} size="sm" label="换段" icon="reply" chip="gray" disabled=${running || !canHandoff(app.messages(e.id))} title=${running ? "进程在跑时不能换段" : !canHandoff(app.messages(e.id)) ? "这一段里还没有助手的回复，没有可交接的内容" : "寄一封换段信：下一轮只带交接说明，不用按整段重新算"} onClick=${() => app.handoff(e.id)} />
        </div>
        <div class="plate-act-row">
          <${Pill} size="sm" label="停止" icon="stop" chip="red" disabled=${!running} title=${stopTitle(gb)} onClick=${() => app.stop(e.id)} />
          <${Pill} size="sm" label="删除" icon="trash" chip="red" disabled=${running} title=${running ? "进程在跑时不能删除" : "删掉这个进程和它的全部段"} onClick=${(/** @type {Event} */ ev) => askRemove(e.id, /** @type {Element} */ (ev.currentTarget))} />
        </div>
      </div>
    </div>
  </section>`;
}

/** 这一轮的结束带（出错）。 */
function EndBand({ app, e, ts, turn, msgs }) {
  const ended = e.self.phase.tag === "idle" ? e.self.phase.ended : undefined;
  const reason = ended && typeof ended === "object" ? ended.error : "";
  const broke = msgs.some((m) => m.role === "toolResult" && m.isError && (m.content[0]?.type === "text" ? m.content[0].text === "被中断，结果未知" : false));
  return html`<section class="endband" aria-label="这一轮出错">
    <span class="eb-stripe" aria-hidden="true"></span>
    <${Tex} kind="tx-grid-d2" mask="linear-gradient(90deg, transparent 40%, #000 100%)" />
    <div class="eb-ts wide-only">${ts !== null ? formatClock(app.clock(ts)) : ""}<span class="tick" aria-hidden="true"></span></div>
    <div class="eb-body">
      <div style="display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px"><span class="tag warn">本轮结束</span><span class="label dim">TURN ENDED · ERROR</span></div>
      <h2>出错：${reason}</h2>
      <p>${broke ? "正在跑的命令记为“被中断，结果未知”，后面的记为“未执行”。" : ""}tau 不自动重做任何事，重不重做由你定。</p>
      <div style="display:flex;flex-wrap:wrap;gap:8px">
        <${Pill} kind="warn" icon="arrow" label="看它改了什么" onClick=${() => app.setTab(PROC_TAB.changes)} />
        <${Pill} icon="fork" label=${turn === null ? "复制整个当前段分叉（这一轮的开头在上一段）" : "从出错前分叉"} onClick=${() => (turn === null ? app.fork(e.id) : app.fork(e.id, turn))} />
      </div>
    </div>
  </section>`;
}

/** 消息流。往上翻着读的时候不拽到底，只在底下提示。 */
function Stream({ app, e }) {
  const scrollEl = useRef(/** @type {HTMLElement | null} */ (null));
  const flowEl = useRef(/** @type {HTMLElement | null} */ (null));
  const follow = useRef(/** @type {Follower | null} */ (null));
  const [fresh, setFresh] = useState(false);
  const [openMid, setOpenMid] = useState(false);
  const [openPre, setOpenPre] = useState(false);
  const [openOld, setOpenOld] = useState(/** @type {Record<number, boolean>} */ ({}));
  const h = app.history(e.id);
  const segs = Object.keys(h.segs).map(Number).sort((a, b) => a - b);
  const cur = e.self.segment;
  // 整段还没读到预览的末尾时，先用预览（只有末尾一截）；整段到了就用整段。
  const { msgs, base, preview: pv } = shownMessages(h, app.preview(e.id), cur);
  /** 已知的条数：条目的 seq 是段内绝对序号。 */
  const count = base + msgs.length;
  const lv = app.streamLive(e.id);
  const live = lv?.text ?? "";
  const running = e.status === "running";
  const error = e.status === "error";
  const ended = e.self.phase.tag === "idle" ? e.self.phase.ended : undefined;

  const onFork = (/** @type {number} */ seq) => app.fork(e.id, seq);
  const items = itemsOf(msgs, base);
  const starts = jobStartsOf(items);
  // 目标结束的结算卡按目标文件的结束时刻插进消息流（预览只有末尾一截，不插）。
  // 折叠中间的消息以后再插，免得卡被折进去；进程出错时，卡排在出错带下面，不在消息里找位置（gui.md 5.5）。
  const withEnd = (/** @type {any[]} */ list) => (pv || error ? list : withGoalEnd(list, app.goalFile, msgs, base));
  const endCards = pv || !error ? [] : withGoalEnd([], app.goalFile, msgs, base);
  // 正在写的字将来是当前段第 e.self.messages 条消息。写完了、历史还没读到那条的，先留住（typer.js）。
  const awaiting = e.self.phase.tag === "awaitingModel";
  const liveSeq = awaiting ? e.self.messages : -1;
  const holds = count < e.self.messages ? pending(e.id, cur, count, liveSeq) : [];
  const sig = `${cur}:${count}:${live.length}:${lv?.thinking.length ?? 0}:${lv?.argsLen ?? 0}:${e.self.phase.tag}`;

  // 跟着末尾走（留白进纸，见 follow.js）：往上翻着读的时候不拽，只提示。
  useLayoutEffect(() => {
    const n = scrollEl.current;
    const c = flowEl.current;
    if (!n || !c) return;
    const f = new Follower(n, c, setFresh);
    follow.current = f;
    f.snap();
    return () => {
      f.destroy();
      follow.current = null;
    };
  }, []);
  // 切了聚焦的进程：组件复用，直接到底。
  const shownId = useRef(e.id);
  useLayoutEffect(() => {
    if (shownId.current === e.id) return;
    shownId.current = e.id;
    setOpenOld({});
    follow.current?.snap();
  }, [e.id]);
  // “跳到调用”：停掉跟随末尾，折着的先展开，再滚过去闪一下。找不到（不在已读的消息里）弹提示。
  const gt = app.goto;
  useLayoutEffect(() => {
    if (gt === null) return;
    app.clearGoto();
    if (gt.process !== e.id) return;
    follow.current?.leave();
    setOpenMid(true);
    setOpenPre(true);
    // 展开的那次重画在微任务里做完，下一帧再找。
    requestAnimationFrame(() => {
      const list = scrollEl.current?.querySelectorAll(`[data-call="${CSS.escape(gt.id)}"]`) ?? [];
      const el = [...list].find((x) => x.getAttribute("data-seq") === String(gt.seq));
      if (!el) {
        app.toast(NO_CALL);
        return;
      }
      el.scrollIntoView({ block: "center", behavior: motionOn() ? "smooth" : "auto" });
      el.classList.remove("flash");
      void /** @type {HTMLElement} */ (el).offsetWidth;
      el.classList.add("flash");
      setTimeout(() => el.classList.remove("flash"), 1100);
    });
  }, [gt]);
  // “有新消息”按数据算：来了消息或新字、并且没跟着末尾。用户自己展开东西不算。
  useLayoutEffect(() => {
    const f = follow.current;
    if (f && !f.stick) setFresh(true);
  }, [sig]);

  /** @type {any[]} */
  const rows = [];
  // 打开已有会话默认只读当前段，按需往回翻。读完别跟到末尾去。
  const earlier = (/** @type {number} */ s) => {
    follow.current?.leave();
    setOpenOld({ ...openOld, [s]: true });
    app.readOlder(e.id, s);
  };
  const firstSeg = segs[0];
  if (firstSeg && firstSeg > 1 && (firstSeg === cur || (h.segs[firstSeg]?.sealed && !h.segs[firstSeg]?.failed))) {
    rows.push(html`<${FoldRow} text="更早的消息" label=${`看第 ${firstSeg - 1} 段`} onOpen=${() => earlier(firstSeg - 1)} />`);
  }
  for (const s of segs) {
    if (s >= cur) continue;
    const old = segmentMessages(h, s);
    if (h.segs[s]?.failed) rows.push(html`<${FoldRow} text=${`第 ${s} 段没读完，可能已清理`} label="重试" onOpen=${() => earlier(s)} />`);
    else if (!h.segs[s]?.sealed && old.length === 0) rows.push(html`<${FoldRow} text=${`正在读取第 ${s} 段…`} />`);
    if (old.length === 0) continue;
    rows.push(html`<${FoldRow} key=${`old${e.id}:${s}`} text=${`第 ${s} 段 · ${old.length} 条消息`} label=${openOld[s] ? "收起" : "展开"} onOpen=${() => setOpenOld({ ...openOld, [s]: !openOld[s] })} />`);
    if (openOld[s]) rows.push(...renderItems(app, e, itemsOf(old), s, false, null, null));
  }
  if (!pv && msgs.length > 0) {
    const first = msgs[0];
    rows.push(html`<${Band} label="换段" text=${`第 ${cur} 段从 ${first ? formatClock(app.clock(first.timestamp)) : ""} 开始`} />`);
  }

  const turn = error && !pv ? turnStart(msgs) : null;
  if (pv) {
    // 预览：只画末尾那一截，和整段折叠时显示的末尾 14 条是同一批。前面的条数是第一个显示的条目的序号。
    const shown = items.slice(-14);
    const first = shown[0];
    const lead = first && first.kind !== "fold" ? first.seq : base;
    rows.push(html`<${FoldRow} text=${`前面还有 ${lead} 条消息，正在读取…`} />`);
    rows.push(...renderItems(app, e, shown, cur, running, onFork, starts));
  } else if (error && msgs.length > 0 && turn !== null) {
    const before = items.filter((it) => it.kind !== "fold" && it.seq < turn);
    const after = items.filter((it) => it.kind !== "fold" && it.seq >= turn);
    if (before.length > 0) {
      rows.push(html`<${FoldRow} text=${`这一轮前面还有 ${turn} 条消息`} label=${openPre ? "收起" : "展开"} onOpen=${() => setOpenPre(!openPre)} />`);
      if (openPre) rows.push(...renderItems(app, e, before, cur, running, onFork, starts));
    }
    const head = msgs[turn];
    const first = head && head.role === "user" ? describeStart(head) : "";
    rows.push(html`<${Band} label="这一轮" text=${`${head ? formatClock(app.clock(head.timestamp)) : ""} ${first}`} warn=${true} />`);
    rows.push(...renderItems(app, e, after, cur, running, onFork, starts));
  } else if (error && turn === null && msgs.length > 0) {
    rows.push(html`<${Band} label="这一轮" text="开头在上一段，这一段里是它的后半" warn=${true} />`);
    rows.push(...renderItems(app, e, items, cur, running, onFork, starts));
  } else {
    const shown = withEnd(openMid ? items : foldMiddle(items, 2, 14));
    const folded = shown.length !== items.length || shown.some((x) => x.kind === "fold");
    shown.forEach((it, i) => {
      if (it.kind === "fold") {
        const next = shown.slice(i + 1).find((x) => x.kind !== "goalEnd");
        const n = next && next.kind !== "fold" ? next.seq - it.from : it.to - it.from + 1;
        rows.push(html`<${FoldRow} text=${`中间还有 ${n} 条消息`} onOpen=${() => setOpenMid(true)} />`);
      } else rows.push(...renderItems(app, e, [it], cur, running, onFork, starts));
    });
    void folded;
  }

  if (error) {
    // 预览时不画结束带：它要整段才知道这一轮从哪开始。
    if (!pv) {
      const last = msgs[msgs.length - 1];
      const turnMsgs = turn !== null ? msgs.slice(turn) : msgs;
      rows.push(html`<${EndBand} app=${app} e=${e} ts=${last ? last.timestamp : null} turn=${turn} msgs=${turnMsgs} />`);
      for (const c of endCards) rows.push(html`<${GoalEndRow} key=${`ge${e.id}:${cur}`} app=${app} item=${c} />`);
    }
  } else {
    // 写完了、历史还没到的字留着；后面有新的正在写的行时，工作条只留在最后那行。
    for (const r of holds) rows.push(html`<${HeldRow} key=${`held${r.key}`} rec=${r} bar=${!awaiting} />`);
    if (awaiting) {
      const slot = slotKey(e.id, cur, liveSeq);
      rows.push(html`<${LiveRow} key=${`live${slot}`} app=${app} slot=${slot} text=${live} think=${lv?.thinking ?? ""} args=${lv?.args ?? ""} argsLen=${lv?.argsLen ?? 0} purpose=${e.self.phase.purpose} since=${phaseStartedAt(msgs, "awaitingModel")} />`);
    } else if (holds.length === 0 && msgs.length === 0 && segs.length === 0) rows.push(html`<div class="wide-only"></div><p class="hintp">${running || e.status === "fresh" ? "正在读取消息…" : "这一段还没有消息。"}</p>`);
  }

  return html`<div class="stage">
    <${Tex} kind="tx-grid-l" mask="radial-gradient(ellipse 85% 80% at 90% 90%, #000 0%, transparent 72%)" />
    <${Contour} />
    <span class="bignum wide-only" aria-hidden="true">${pad2(cur)}</span>
    <span class="vlabel wide-only" aria-hidden="true">PROC ${e.id} / SEG ${pad2(cur)} / ${e.self.phase.tag === "idle" ? "IDLE" : `STEP ${String(e.self.phase.steps).padStart(3, "0")}`} / ${e.self.messages} MSG${ended !== undefined ? ` / ENDED: ${typeof ended === "object" ? "ERROR" : String(ended).toUpperCase()}` : ""}</span>
    <span class="cross wide-only" style="left:116px;top:10px"></span><span class="cross" style="right:10px;bottom:10px"></span>
    <div class="scroll" ref=${scrollEl} tabindex="0">
      <div class="stream" ref=${flowEl}><span class="vrule wide-only" aria-hidden="true"></span>${rows}</div>
    </div>
    ${fresh && html`<button type="button" class="jump" onClick=${() => follow.current?.attach()}><${Icon} name="down" size=${14} sw=${3} />有新消息</button>`}
  </div>`;
}

/**
 * 条目变成行。`onFork` 非 null 时用户消息带分叉入口（只有当前段的用户消息）。
 * 助手消息带它的记录键，刚写完的那条靠它接手正在吐的字（typer.js）。
 * 行的 key 带进程 ID：切聚焦的进程时 Stream 不重建，行不能串。
 * `starts` 是当前段的 `jobStarts`（调用和任务对得上才画命令条）；旧的段不传：它的任务号和任务表对不上。
 * @param {any} app @param {any} e @param {any[]} items @param {number} seg @param {boolean} running @param {((seq: number) => void) | null} onFork @param {ReadonlyMap<number, { seq: number, id: string }> | null} starts
 */
function renderItems(app, e, items, seg, running, onFork, starts) {
  /** @type {any[]} */
  const out = [];
  for (const it of items) {
    if (it.kind === "user") out.push(html`<${UserRow} key=${`u${e.id}:${seg}:${it.seq}`} app=${app} item=${it} onFork=${onFork} />`);
    else if (it.kind === "handoff") out.push(html`<${HandoffRow} key=${`h${e.id}:${seg}:${it.seq}`} app=${app} item=${it} segment=${seg} />`);
    else if (it.kind === "assistant") out.push(html`<${AssistantRow} key=${`a${e.id}:${seg}:${it.seq}`} app=${app} item=${it} running=${running && e.self.phase.tag === "awaitingTool"} slot=${slotKey(e.id, seg, it.seq)} out=${app.streamOutput(e.id)} starts=${starts} />`);
    else if (it.kind === "goalSet") out.push(html`<${GoalSetRow} key=${`gs${e.id}:${seg}:${it.seq}`} app=${app} item=${it} onFork=${onFork} />`);
    else if (it.kind === "resume") out.push(html`<${ResumeRow} key=${`gr${e.id}:${seg}:${it.seq}`} app=${app} item=${it} />`);
    else if (it.kind === "halt") out.push(html`<${HaltRow} key=${`gh${e.id}:${seg}:${it.seq}`} item=${it} />`);
    else if (it.kind === "goalEnd") out.push(html`<${GoalEndRow} key=${`ge${e.id}:${seg}`} app=${app} item=${it} />`);
    else if (it.kind === "orphanResult") out.push(html`<${OrphanRow} key=${`o${e.id}:${seg}:${it.seq}`} app=${app} item=${it} />`);
  }
  return out;
}

/** @param {{ app: import("../app.js").App }} p */
export function ProcessView({ app }) {
  const e = app.focused;
  if (!e) {
    return html`<div class="pending"><${Tex} kind="tx-grid-l" /><p class="mono">正在读取进程 ${app.focusedId}…</p><${Pill} kind="dark" icon="arrow" label="回到项目" onClick=${() => app.focusProject(null)} /></div>`;
  }
  const ended = e.self.phase.tag === "idle" ? e.self.phase.ended : undefined;
  const note = e.status === "error" || ended === "stopped" || ended === "stepLimit" ? carryNote(ended) : null;
  // 临时进程的标题是第一封信的第一行，可能很长；写信框里只写开头。
  const name = e.kind === "temp" ? clipText(app.titleOf(e.id).title, 16) : e.name;
  const bar = barOf(app.goalFile);
  return html`<${Fragment}>
    <${Plate} app=${app} e=${e} />
    ${bar && html`<${GoalBar} key=${e.id} app=${app} id=${e.id} b=${bar} />`}
    <${Stream} app=${app} e=${e} />
    <${JobDock} app=${app} e=${e} />
    <${Compose} key=${e.id} app=${app} e=${e} name=${name} note=${note} />
    ${app.jobView && html`<${JobViewer} key=${`${e.id}:${app.jobView.n}`} app=${app} e=${e} n=${app.jobView.n} />`}
  </${Fragment}>`;
}
