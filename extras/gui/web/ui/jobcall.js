// 消息流里和任务有关的两样东西（D117，docs/design/gui.md 5.1）：bash 的命令条（等待中、已放手、放手后结束），和任务结束的通知卡。
// 调用和任务怎么对上，由 `lib/jobs.js` 的 `callJob` 按事实判断（任务表、结果的 `job`），这里只管画。
import { html, Pill, useState } from "./common.js";
import { StopKey, jobTail, rowElapsed, rowOutputAgo, useJobTails } from "./jobs.js";
import { canJump, commandFirstLine, fileGone, jobFailed, noticeFailed, noticeTitle, NO_CALL, outcomeLabel, stateLabel } from "../lib/jobs.js";
import { formatElapsed } from "../lib/format.js";
import { tailLines } from "../lib/stream.js";

/** 等待中的实时输出收起时留最后这么多行。 */
const LIVE_LINES = 24;
/** 已放手、还在跑的命令条下面留最后这么多行。 */
const HELD_LINES = 3;
/** 通知原文收起时留最后这么多行。 */
const NOTE_LINES = 6;

/**
 * “看输出”键：打开任务查看器。输出文件不在了（磁盘清单读到了、这个任务没有文件）时不可用。
 * @param {{ app: import("../app.js").App, n: number, gone: boolean }} p
 */
export function ViewKey({ app, n, gone }) {
  return html`<button type="button" class="jk" disabled=${gone} title=${gone ? "输出文件不在了" : "在查看器里看完整输出"} aria-label=${gone ? `任务 ${n}：输出文件不在了` : `看任务 ${n} 的输出`} onClick=${(/** @type {Event} */ ev) => app.openJob(app.focusedId ?? "", n, /** @type {HTMLElement} */ (ev.currentTarget))}>看输出</button>`;
}

/**
 * 命令条右边的键：等到结束的 bash 是“任务 n”小牌加“看输出”；别的调用（`job_wait`、`job_stop`）的结果带了这个任务时，小牌自己就是打开查看器的键。
 * @param {{ app: import("../app.js").App, cj: NonNullable<ReturnType<typeof import("../lib/jobs.js").callJob>> }} p
 */
export function JobKeys({ app, cj }) {
  const open = (/** @type {Event} */ ev) => app.openJob(app.focusedId ?? "", cj.n, /** @type {HTMLElement} */ (ev.currentTarget));
  if (cj.kind === "tag") return html`<div class="ck"><button type="button" class="jk jn-b" title="在查看器里看这个任务的输出" aria-label=${`看任务 ${cj.n} 的输出`} onClick=${open}>任务 ${cj.n}</button></div>`;
  return html`<div class="ck"><span class="jn-tag mono">任务 ${cj.n}</span><${ViewKey} app=${app} n=${cj.n} gone=${fileGone(cj.row, app.jobs.loaded)} /></div>`;
}

/** @param {{ out: string, tail: string[], app: import("../app.js").App, showAll: boolean, onShowAll: () => void }} p */
function WaitingOut({ out, tail, showAll, onShowAll }) {
  const t = out !== "" ? tailLines(out, LIVE_LINES) : null;
  const text = t ? (showAll ? out : t.text) : tail.join("\n");
  return html`<div class="cout live">
    ${text === "" ? html`<p class="cls-none">还没有输出</p>` : html`<pre class="cls-out" style=${showAll ? "max-height:60vh" : ""}>${text}</pre>`}
    <p class="cls-note">${t && (t.hidden > 0 || showAll) ? html`<button type="button" class="link" aria-expanded=${showAll} onClick=${onShowAll}>${showAll ? "收起" : `展开（还有 ${t.hidden} 行）`}</button> ` : ""}命令还在跑，这是它现在的输出，只是预览（跑完以工具结果为准）。</p>
  </div>`;
}

/** 退出码 0 才是成功；结果不知道（没有行、没有结果、没有退出码）是中性的。 @param {import("../lib/jobs.js").JobRow | null} row */
const isOk = (row) => row?.outcome?.status === "exited" && row.outcome.code === 0;

/**
 * bash 的命令条：等待中、已放手还在跑、放手后结束。样子照实样 `docs/design/mock/jobs/`。
 * 展开的状态（`open`、`showAll`）和展开的结果文字（`outNode`）由调用它的 `CallStrip` 管。
 * @param {{
 *   app: import("../app.js").App, call: import("../lib/messages.js").Call, seq: number,
 *   cj: NonNullable<ReturnType<typeof import("../lib/jobs.js").callJob>>,
 *   out: string, open: boolean, onToggle: () => void, outNode: any, showAll: boolean, onShowAll: () => void,
 * }} p
 */
export function JobStrip({ app, call, seq, cj, out, open, onToggle, outNode, showAll, onShowAll }) {
  const id = app.focusedId ?? "";
  const { kind, row } = cj;
  // 等待中的实时输出没到、和已放手的，才要读文件末尾。
  useJobTails(app, kind === "held" || (kind === "waiting" && out === ""));
  const r = call.result;
  const can = !!r && r.text.trim() !== "";
  const cmd = typeof call.args["command"] === "string" ? call.args["command"] : (row?.command ?? "");
  const cmd1 = commandFirstLine(cmd);
  const running = kind === "waiting" || kind === "held";
  const el = row ? (running ? rowElapsed(app, id, row) : row.ms) : null;
  const tone = kind === "waiting" ? "w" : kind === "held" ? "h" : row && jobFailed(row) ? "d bad" : row?.outcome?.status === "stopped" ? "d kd" : isOk(row) ? "d ok" : "d un";
  const word = kind === "waiting" ? "等待中" : kind === "held" ? stateLabel(row?.state ?? "released") : "已放手 · 已结束";
  const big = running ? (el === null ? "" : formatElapsed(el)) : outcomeLabel(row?.outcome ?? null);
  const ago = kind === "held" && row ? rowOutputAgo(app, row) : "";
  const used = kind === "heldEnded" && el !== null ? `用时 ${formatElapsed(el)}` : "";
  const head = html`<span class="clabel"><span class="jc-st"><i aria-hidden="true"></i>${word}</span>${big !== "" && html`<span class=${`num jc-t${big.length > 5 ? " long" : ""}`}>${big}</span>`}</span>
    <span class="cbody"><span class="csum" title=${cmd}><span class="jc-pr">$</span>${cmd1 === "" ? "（命令不详）" : cmd1}</span>
      <span class="cr"><span class="jn-tag mono">任务 ${cj.n}</span>${ago !== "" && html`<span class="fresh">${ago}</span>`}${used !== "" && html`<span>${used}</span>`}</span></span>`;
  const gone = fileGone(row, app.jobs.loaded);
  return html`<li class=${`call jc ${tone}${kind === "held" ? "" : " ck-on"}`} data-call=${call.id} data-seq=${seq}>
    ${can ? html`<button type="button" class="chead" aria-expanded=${open} onClick=${onToggle}>${head}</button>` : html`<div class="chead">${head}</div>`}
    ${open && outNode}
    ${kind === "waiting" && html`<${WaitingOut} app=${app} out=${out} tail=${out === "" && row ? jobTail(app, id, row, LIVE_LINES) : []} showAll=${showAll} onShowAll=${onShowAll} />`}
    ${kind === "held" && row && html`<${HeldTerm} app=${app} id=${id} row=${row} gone=${gone} />`}
    ${kind !== "held" && html`<div class="ck"><${ViewKey} app=${app} n=${cj.n} gone=${gone} /></div>`}
    ${running && html`<span class=${`scan${kind === "held" ? " slow" : ""}`} aria-hidden="true"></span>`}
  </li>`;
}

/** 已放手的命令条下面的终端槽：输出文件的最后 3 行，右边“看输出”和“结束任务”。 @param {{ app: import("../app.js").App, id: string, row: import("../lib/jobs.js").JobRow, gone: boolean }} p */
function HeldTerm({ app, id, row, gone }) {
  const lines = jobTail(app, id, row, HELD_LINES);
  return html`<div class="jt s3">
    <div class="jt-view" role="log" aria-live="off" aria-label=${`任务 ${row.n} 的最后几行输出`}>
      ${lines.length === 0 ? html`<div class="jl none"><span class="jx">还没有输出</span></div>` : lines.map((l, i) => html`<div class="jl" key=${i}><span class="jx">${l}</span></div>`)}
    </div>
    <div class="jt-k"><${ViewKey} app=${app} n=${row.n} gone=${gone} /><${StopKey} app=${app} process=${id} row=${row} variant="bar" /></div>
  </div>`;
}

/**
 * 任务结束的通知卡（不是信，没有分叉）：每个任务一块（标题、命令、两个键），底下是通知原文，只放一份，原样，默认露最后 6 行。
 * @param {{ app: import("../app.js").App, notice: import("../lib/messages.js").Notice }} p
 */
export function NoticeCard({ app, notice }) {
  const [open, setOpen] = useState(false);
  const { jobs, text } = notice;
  const tail = tailLines(text, NOTE_LINES);
  const bad = jobs.some(noticeFailed);
  const loaded = app.jobs.loaded;
  return html`<article class=${`card letter nt${bad ? " bad" : ""}`}>
    <div class="lh"><span class="lh-k">通知</span><span class="label">NOTICE</span><span>放手的任务</span></div>
    <div class="perf" aria-hidden="true"></div>
    <div class="nt-b">
      ${jobs.map((j) => {
        const row = app.jobs.rows.find((x) => x.n === j.n) ?? null;
        const jump = canJump(row);
        const gone = fileGone(row, loaded);
        return html`<section class="nt-job" key=${j.n}>
          <span class="num nt-ghost" aria-hidden="true">${j.n}</span>
          <h3 class=${`nt-h${noticeFailed(j) ? " w" : ""}`}>${noticeTitle(j)}</h3>
          ${typeof j.command === "string" && j.command !== "" && html`<div class="nt-cmd mono" title=${j.command}>${commandFirstLine(j.command)}</div>`}
          <div class="nt-a">
            <${Pill} size="sm" kind="dark" icon="ext" label="看输出" disabled=${gone} title=${gone ? "输出文件不在了" : "在查看器里看完整输出"} onClick=${(/** @type {Event} */ ev) => app.openJob(app.focusedId ?? "", j.n, /** @type {HTMLElement} */ (ev.currentTarget))} />
            <${Pill} size="sm" kind="dark" icon="arrow" label="跳到调用" disabled=${!jump} title=${jump ? "滚到启动它的那条调用" : NO_CALL} onClick=${() => row && app.gotoCall(row.callSeq, row.callId)} />
          </div>
        </section>`;
      })}
      <div class="nt-tail">
        <pre class=${open ? "open" : ""}>${open ? text.replace(/\s+$/, "") : tail.text}</pre>
        ${(tail.hidden > 0 || open) && html`<button type="button" class="link nt-more" aria-expanded=${open} onClick=${() => setOpen(!open)}>${open ? "收起" : `展开（还有 ${tail.hidden} 行）`}</button>`}
      </div>
    </div>
  </article>`;
}
