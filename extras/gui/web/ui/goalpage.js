// 详情栏的“目标”页（docs/design/gui.md 第 6 节）。数据是 `app.goalFile`（聚焦进程的整份目标，目标页开着时每 2 秒重读，见 `goalsdata.js`）。
// 样子照实样 `docs/design/mock/goal/` 的 `renderInspector`。
import { html, Pill, Sec, Stats, Note, pad2 } from "./common.js";
import { GoalKeys, useArm } from "./goal.js";
import { barOf, BY_ZH, fracText, IDLE_LIMIT, KINDS, resumeLine, setterWord } from "../lib/goal.js";
import { formatAgo, formatClock } from "../lib/format.js";

/** 一步的行：序号、方块、文字、右边的时刻（做完）或“在做”。 @param {{ app: import("../app.js").App, steps: import("../lib/goal.js").Step[] }} p */
function Steps({ app, steps }) {
  return html`<ol class="gsteps">${steps.map((x, i) => html`<li class=${x.status === "done" ? "ok" : x.status === "now" ? "now" : ""} key=${i}><span class="mono">${pad2(i + 1)}</span><i aria-hidden="true"></i><span class="t">${x.text}</span><span class="w">${x.status === "done" ? (x.at === undefined ? "" : formatClock(app.clock(x.at))) : x.status === "now" ? "在做" : ""}</span></li>`)}</ol>`;
}

/** 理由和目标原文里的 Markdown 记号不渲染，只去掉反引号。 @param {string} s */
const plain = (s) => s.replace(/`/g, "");

/** 每种结束一行：什么时候结束、理由谁写（RULES 一节）。 */
function Rules() {
  return html`<section class="isection">
    <${Sec} zh="续跑和结束" en="RULES" right="" />
    <ul class="grules">
      <li><b>续跑</b><span>这一轮正常结束或步数用完，目标还没结束</span></li>
      <li><b>完成</b><span>它用 goal_end 结束目标，理由必填</span></li>
      <li><b>需要你</b><span>有只能由你定的事。它结束目标，理由写清楚要你定什么；你回了话，目标接着跑</span></li>
      <li><b>卡住</b><span>连续 ${IDLE_LIMIT} 次续跑，它一个工具都没调。界面结束目标</span></li>
      <li><b>出错</b><span>这一轮出错结束。界面结束目标，理由照抄出错原因</span></li>
      <li><b>你结束</b><span>你按了停止，或在目标条上点了结束</span></li>
      <li><b>通知</b><span>只在目标结束时通知你。中途每次停下都被续跑，不打扰你</span></li>
    </ul>
  </section>`;
}

/** @param {{ app: import("../app.js").App }} p */
export function GoalPage({ app }) {
  const id = app.focusedId;
  const file = app.goalFile;
  // 结束键两步确认（和目标条一样）。放在最前面：下面有提前返回，钩子的个数不能变。
  const [armed, endClick] = useArm(() => {
    if (id !== null) app.goalEnd(id).catch(() => {});
  });
  if (id === null) return html`<div class="ipage"><div class="ibody"><${Note}>没有聚焦的进程。<//></div></div>`;
  if (file === undefined) return html`<div class="ipage"><div class="ibody"><${Note}>读取中…<//></div></div>`;
  const b = barOf(file);
  const steps = file?.steps ?? [];
  const lastEdit = steps.reduce((m, s) => Math.max(m, s.at ?? 0), 0);
  const frac = fracText(steps.filter((s) => s.status === "done").length, steps.length);

  if (b === null) {
    return html`<div class="ipage"><div class="ibody">
      <div class="gempty">
        <h3>这个进程没有目标</h3>
        <p>没有目标时，它一轮做完就停，等你下一封信。弱模型常在半路就结束这一轮，说一句“接下来我会……”就不动了。</p>
        <p>设了目标，你就可以走开。它停下时只要还没自己结束目标，界面就替你寄一行“继续”。它做完、需要你、卡住或出错，目标就结束，写明理由，发通知给你。</p>
        <p>它自己也能设目标：接到一件大活时，它可以先给自己定个目标，再开始做。</p>
        <div><${Pill} icon="arrow" label="设目标" onClick=${() => app.goalEdit(id)} /></div>
      </div>
      ${steps.length > 0 && html`<section class="isection"><${Sec} zh="步骤清单" en="STEPS" right=${frac} /><${Steps} app=${app} steps=${steps} /></section>`}
      <${Rules} />
    </div></div>`;
  }

  const e = file?.end;
  const mins = Math.floor(((b.endAt ?? app.now + app.skew) - (b.at ?? app.now + app.skew)) / 60000);
  const endLines = b.reason === null ? [] : plain(b.reason).split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== "");
  const setAt = b.at === null ? "" : formatClock(app.clock(b.at));
  return html`<div class="ipage">
    <${Stats} items=${[
      { en: "STEPS", label: "步骤", value: b.done, unit: `/${b.total > 0 ? b.total : "–"}`, hot: b.state === "run" },
      { en: "RESUMES", label: "自动续跑", value: b.resumes, unit: "次" },
      { en: "TIME", label: "用时", value: Math.max(0, mins), unit: "分钟" },
    ]} />
    <div class="ibody">
      ${e && b.kind !== null
        ? html`<section class="isection">
            <${Sec} zh="结束理由" en="END" right=${KINDS[b.kind].word} />
            <div class=${`gcard k-${b.kind}`}>
              <div class="gcard-h"><span class=${`tag ${b.kind === "blocked" ? "acc" : b.kind === "error" ? "warn" : ""}`}>${KINDS[b.kind].word}</span><span class="mono">${formatClock(app.clock(e.at))} · ${BY_ZH[KINDS[b.kind].by]}</span></div>
              ${endLines.map((l, j) => html`<p class=${j > 0 ? "sub" : ""} key=${j}>${l}</p>`)}
              <div class="gcard-f"><span class="sp"></span><${GoalKeys} app=${app} id=${id} b=${b} kind="link" /></div>
            </div>
          </section>`
        : html`<${Note}>它停下时只要还没自己结束目标，界面就替你寄“继续”。你可以走开：结束时会写理由，发通知给你。<//>`}
      <section class="isection">
        <${Sec} zh="目标" en="GOAL" right=${`${setterWord(b.by)}设的`} />
        <div class=${`gcard${b.state === "run" ? " run" : ""}`}>
          <p>${b.text}</p>
          <div class="gcard-f">
            <span class="mono">${setterWord(b.by)} ${setAt} 设的</span><span class="sp"></span>
            <button type="button" class="link" title="写信框换成设目标，原文填进去" onClick=${() => app.goalEdit(id, b.text)}>${b.by === "model" ? "改成我的" : "改"}</button>
            ${b.state === "run" && html`<button type="button" class="link k" title="结束目标，不再续跑。这一轮照常做完" onClick=${endClick}>${armed ? "确认结束" : "结束"}</button>`}
          </div>
        </div>
        ${b.by === "model" && html`<${Note}>这个目标是它自己设的。它能改自己设的目标；你设的目标它改不了。你一改，就变成你设的。<//>`}
      </section>
      <section class="isection">
        <${Sec} zh="它的步骤" en="STEPS" right=${frac} />
        ${steps.length > 0 ? html`<${Steps} app=${app} steps=${steps} />` : html`<${Note}>它还没写步骤。它用 todo 工具写下以后，这里一行一步。<//>`}
        ${lastEdit > 0 && html`<${Note}>步骤是它自己写的，界面只读。最近一次改：<span class="fg mono">${formatAgo(app.now - app.clock(lastEdit))}</span>。<//>`}
      </section>
      <section class="isection">
        <${Sec} zh="自动续跑" en="RESUMES" right=${b.resumes} />
        ${b.resumes > 0
          ? html`<ul class="gresumes">${(file?.resumes ?? []).map((r, i) => ({ r, n: i + 1 })).reverse().map(({ r, n }) => html`<li class=${r.idle > 0 ? "none" : ""} key=${n}><span class="num">#${pad2(n)}</span><span class="mono">${formatClock(app.clock(r.at))}</span><span>${resumeLine(r.idle)}</span></li>`)}</ul>`
          : html`<${Note}>还没续跑过。<//>`}
        <div class=${`gmeter${b.idleRuns > 0 ? " hot" : ""}`}><span class="seg">${Array.from({ length: IDLE_LIMIT }, (_, j) => html`<i class=${j < b.idleRuns ? "on" : ""} key=${j}></i>`)}</span><span>连续没有动作的续跑 <b class="mono" style="color:var(--fg)">${b.idleRuns}/${IDLE_LIMIT}</b>，到 ${IDLE_LIMIT} 就结束</span></div>
      </section>
      <${Rules} />
    </div>
  </div>`;
}
