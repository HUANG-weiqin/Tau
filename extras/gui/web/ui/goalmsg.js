// 消息流里的目标条目（D123，docs/design/gui.md 5.5）：设目标的信、续跑一行、停在半路一行、目标结束的结算卡。
// 条目由 `lib/messages.js` 的 `toItems`（前三种）和 `lib/goal.js` 的 `withGoalEnd`（结算卡）给。样子照实样 `docs/design/mock/goal/`。
import { Component } from "preact";
import { html, Icon, pad2, useState } from "./common.js";
import { Ts } from "./messages.js";
import { GoalKeys } from "./goal.js";
import { barKeys, BY_ZH, endHint, fracText, haltText, KINDS, reasonLayout, resumeFact, resumeText } from "../lib/goal.js";
import { formatDuration } from "../lib/format.js";

/** 设目标的信：你的信的一种，多一个“目标”标，下面一行小字。 @param {{ app: any, item: any, onFork: ((seq: number) => void) | null }} p */
export function GoalSetRow({ app, item, onFork }) {
  const fork = onFork
    ? html`<button type="button" class="lh-fork" title="从这条消息之前分叉出新进程" aria-label="从这条消息之前分叉" onClick=${() => onFork(item.seq)}><${Icon} name="fork" size=${13} sw=${2.6} />分叉</button>`
    : null;
  return html`<${Ts} ts=${item.ts} app=${app} pad=${11} />
    <div class="userbox">
      <article class="card letter me goalset">
        <div class="lh me"><span class="lh-k">你</span><span class="tag acc">设目标</span><span class="label">GOAL</span>${fork}</div>
        <p class="lbody">${item.text}</p>
        <div class="gs-f">它会一直做到自己结束目标。中途停下，界面替你寄“继续”。结束时写理由，发通知给你。</div>
      </article>
    </div>`;
}

/** 续跑：不是一张信卡，是一行。原文折起，点“原文”展开。 @param {{ app: any, item: any }} p */
export function ResumeRow({ app, item }) {
  const [open, setOpen] = useState(false);
  const fact = resumeFact(app.goalFile, item);
  const shown = fact ?? item;
  const idle = shown.idle;
  return html`<${Ts} ts=${item.ts} app=${app} pad=${6} />
    <div class=${`cont${idle ? " idle" : ""}`}>
      <div class="cont-r">
        <span class="cont-k"><${Icon} name="re" size=${12} sw=${2.8} />续跑 <span class="num">${pad2(item.n)}</span></span>
        <span class="cont-t">
          <span>${resumeText(shown)}</span>
          <button type="button" class="link" aria-expanded=${open} onClick=${() => setOpen(!open)}>${open ? "收起" : "原文"}</button>
        </span>
      </div>
      ${open && html`<pre>${item.raw}</pre>`}
    </div>`;
}

/** 这一轮停在半路：一行灰字，紧跟着就是续跑。 @param {{ item: any }} p */
export function HaltRow({ item }) {
  const [a = "", b = ""] = haltText({ k: item.k, n: item.n }).split("正常结束");
  return html`<div class="wide-only" aria-hidden="true"></div>
    <div class="stopline"><span>${a}<b>正常结束</b>${b}</span></div>`;
}

/** 理由里的 `代码` 画成等宽小块。 @param {string} s */
function inline(s) {
  return s.split(/`([^`]+)`/).map((x, i) => (i % 2 === 1 ? html`<code>${x}</code>` : x));
}

/** 结算卡的更新依据：这些没变，就不重画（`app.skew` 另比）。 @param {any} it */
const sig = (it) => `${it.ts}:${it.endKind}:${it.done}/${it.total}:${it.resumes}:${it.ms}:${it.reason}`;

/** 结算卡的内容。 */
function EndCard({ app, item }) {
  const id = app.focusedId;
  const lay = reasonLayout(item.endKind, item.reason);
  const tone = item.endKind === "blocked" ? "acc" : item.endKind === "error" ? "warn" : "";
  const hint = endHint(item.endKind);
  return html`<article class=${`gend k-${item.endKind}`} data-end=${item.ts}>
    <div class="lh">
      <span class="lh-k">目标结束 · ${KINDS[item.endKind].word}</span><span class="label">GOAL END</span>
      <span class="mono">${fracText(item.done, item.total)} 步${item.ms !== null ? ` · 用时 ${formatDuration(item.ms)}` : ""} · 续跑 ${item.resumes} 次</span>
      <span class="ge-by">${BY_ZH[item.by]}</span>
    </div>
    <div class="perf" aria-hidden="true"></div>
    <div class="ge-b">
      <span class="num ge-ghost" aria-hidden="true">${fracText(item.done, item.total)}</span>
      <div class="ge-k"><span class=${`tag ${tone}`}>理由</span>${item.by === "ui" ? html`<span class="dim">界面按规则写的</span>` : item.by === "model" ? html`<span class="dim">它写的</span>` : ""}</div>
      <p class="ge-lead">${inline(lay.lead)}</p>
      ${lay.rest.length > 0 && html`<ul class="ge-sum">${lay.rest.map((l, i) => html`<li key=${i}>${inline(l)}</li>`)}</ul>`}
      <div class="ge-a">${id !== null && html`<${GoalKeys} app=${app} id=${id} b=${{ keys: barKeys(item.endKind), text: item.text, kind: item.endKind }} skip=${["collapse"]} kind="pill" />`}${hint !== "" && html`<span class="dim">${hint}</span>`}</div>
    </div>
  </article>`;
}

/**
 * 目标结束：一张结算卡，只是报告。数据全来自目标文件（`withGoalEnd`），内容不变就不重画。
 * 位置在目标结束的时刻，所以重画只可能因为条目变了或服务时钟差变了。
 */
export class GoalEndRow extends Component {
  /** @param {any} next */
  shouldComponentUpdate(next) {
    const a = this.props;
    return sig(a.item) !== sig(next.item) || a.app.skew !== next.app.skew || a.app.focusedId !== next.app.focusedId;
  }
  /** @param {any} p */
  render({ app, item }) {
    return html`<${Ts} ts=${item.ts} app=${app} pad=${6} />
      <div class="abox"><${EndCard} app=${app} item=${item} /></div>`;
  }
}

