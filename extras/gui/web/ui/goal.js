// 目标（D123，docs/design/gui.md 5.5）：铭牌下面的目标条，进程栏上的小标，两步确认的键。样子照实样 `docs/design/mock/goal/`。
// 数据都从 `app.goalFile`（整份目标）和 `app.goals`（摘要）来，算法在 `lib/goal.js`，这里只管画。
import { html, Icon, Pill, Tex, pad2, useEffect, useRef, useState } from "./common.js";
import { barMeta, fracText, KINDS, setterWord } from "../lib/goal.js";
import { formatClock, formatDuration } from "../lib/format.js";
import { plainFirstLine } from "../lib/plain.js";

/**
 * 两步确认：点一下变“确认”，3 秒不点还原，再点才执行（和任务的 `StopKey` 同一个做法）。
 * @param {() => void} run
 * @returns {[boolean, (ev: Event) => void]}
 */
export function useArm(run) {
  const [armed, setArmed] = useState(false);
  const timer = useRef(/** @type {any} */ (0));
  useEffect(() => () => clearTimeout(timer.current), []);
  const click = (/** @type {Event} */ ev) => {
    ev.stopPropagation();
    if (!armed) {
      setArmed(true);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setArmed(false), 3000);
      return;
    }
    clearTimeout(timer.current);
    setArmed(false);
    run();
  };
  return [armed, click];
}

/** 目标条上的一个小键。 @param {{ icon: any, label: string, title?: string, pri?: boolean, arm?: boolean, disabled?: boolean, onClick: (ev: Event) => void }} p */
function GKey({ icon, label, title, pri, arm, disabled, onClick }) {
  return html`<button type="button" class=${`gkey${pri ? " pri" : ""}${arm ? " arm" : ""}`} title=${title} disabled=${disabled} onClick=${onClick}><${Icon} name=${icon} size=${11} sw=${2.8} />${arm ? "确认结束" : label}</button>`;
}

/**
 * 目标的键：目标条、结束卡、目标页共用。`skip` 里的动作不画。结束键两步确认；做的事走 `app` 的 `goal*`，调完 `app.js` 自己重读目标。
 * @param {{ app: import("../app.js").App, id: string, b: { keys: ReturnType<typeof import("../lib/goal.js").barKeys>, text: string, kind?: string | null }, skip?: string[], onCollapse?: () => void, kind?: "key" | "pill" | "link" }} p
 */
export function GoalKeys({ app, id, b, skip = [], onCollapse, kind = "key" }) {
  const [busy, setBusy] = useState(false);
  // 做一件事，期间键不可用；失败的原因 `app` 已经弹了。
  const act = (/** @type {() => Promise<void>} */ f) => {
    setBusy(true);
    f().catch(() => {}).finally(() => setBusy(false));
  };
  const [armed, endClick] = useArm(() => act(() => app.goalEnd(id)));
  const doIt = (/** @type {string} */ a) => {
    if (a === "edit") app.goalEdit(id, b.text);
    else if (a === "reply") app.goalReply(id);
    else if (a === "resume") act(() => app.goalResume(id));
    else if (a === "collapse") (onCollapse ?? (() => act(() => app.goalClear(id))))();
  };
  return b.keys
    .filter((k) => !skip.includes(k.act))
    .map((k) => {
      if (kind === "pill") return html`<${Pill} key=${k.act} size="sm" icon=${k.icon} label=${k.act === "resume" && b.kind === "done" ? "没做完，接着跑" : k.label} title=${k.title} disabled=${busy} onClick=${() => doIt(k.act)} />`;
      if (kind === "link") return html`<button type="button" class=${`link${k.act === "end" ? " k" : ""}`} key=${k.act} disabled=${busy} title=${k.title} onClick=${k.act === "end" ? endClick : () => doIt(k.act)}>${k.act === "end" && armed ? "确认结束" : k.label}</button>`;
      return html`<${GKey} key=${k.act} icon=${k.icon} label=${k.label} title=${k.title} pri=${k.pri} arm=${k.act === "end" && armed} disabled=${busy} onClick=${k.act === "end" ? endClick : () => doIt(k.act)} />`;
    });
}

/** 中块第二行：谁设的，和正在做的那一步（结束了是目标原文）。 */
function Now({ b }) {
  const who = html`<span class=${`gb-who${b.by === "model" ? " m" : ""}`}>${setterWord(b.by)}设的</span>`;
  if (b.state === "ended") return html`${who}<span class="tag">目标</span><span class="q" title=${b.text}>${b.text}</span>`;
  const d = b.doing;
  if (d.kind === "step" || d.kind === "next") return html`${who}<span class=${`tag ${d.kind === "step" ? "line" : ""}`}>${d.kind === "step" ? "在做" : "下一步"}</span><b>${pad2(d.no)} · ${d.text}</b>`;
  return html`${who}<span class="tag line">在做</span><b>${d.kind === "wrap" ? "收尾" : "先列步骤"}</b>`;
}

/**
 * 目标条：铭牌和消息流之间，有目标才有（收起了就没有）。左块状态，中块你的原话和现在做的，右块步数、格子、键。窄的时候排成上下两行（容器查询，css/goal.css）。
 * @param {{ app: import("../app.js").App, id: string, b: NonNullable<ReturnType<typeof import("../lib/goal.js").barOf>> }} p
 */
export function GoalBar({ app, id, b }) {
  const [open, setOpen] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const ended = b.state === "ended";
  const tone = b.kind === null ? "" : KINDS[b.kind].tone === "acc" ? "acc" : KINDS[b.kind].tone === "warn" ? "warn" : "";
  const first = b.reason === null ? "" : plainFirstLine(b.reason);
  const clock = (/** @type {number} */ ts) => formatClock(app.clock(ts));
  // 收起：条先收一下（160ms），再让桥收；没收成就放回来。
  const collapse = () => {
    setLeaving(true);
    setTimeout(() => app.goalClear(id).catch(() => setLeaving(false)), 160);
  };
  return html`<section class=${`gbar in${leaving ? " out" : ""}`} data-st=${b.state} data-end=${b.kind ?? ""} aria-label="目标">
    <div class="gb-in">
      <div class="gb-side">
        <${Tex} kind="tx-hatch-d gb-hatch" />
        <div class="dk-lbl"><span class="gb-k">${ended ? "ENDED" : "GOAL"}</span><span class="dk-tick" aria-hidden="true"></span><span class=${`mono gb-rs${b.resumes > 0 ? " on" : ""}`}>续跑 ${pad2(b.resumes)}</span></div>
        <div class="gb-st"><i class="gb-lamp" aria-hidden="true"></i><b>${b.word}</b></div>
        <div class="mono gb-meta">${barMeta(b, { now: app.now + app.skew, clock, span: formatDuration })}</div>
      </div>
      <div class="gb-main">
        <button type="button" class=${`gb-text${ended ? " rsn" : ""}`} aria-expanded=${open} title="点开看全文" onClick=${() => setOpen(!open)}>
          ${ended ? html`<span class=${`tag ${tone}`}>理由</span>${open ? b.reason : first}` : b.text}
        </button>
        <div class="gb-now"><${Now} b=${b} /></div>
      </div>
      <div class="gb-track">
        <div class="gb-n"><span class="num gb-big">${b.done}</span><span class="num gb-of">/${b.total > 0 ? b.total : "–"}</span><span class="gb-nl">步</span></div>
        <div class="gb-cells" role="img" aria-label=${`步骤，做完 ${fracText(b.done, b.total)}`}>
          ${b.total === 0 ? html`<span class="gb-empty">它还没写步骤</span>` : b.cells.map((c, i) => html`<i class=${c} title=${`${pad2(i + 1)} · ${b.steps[i]?.text ?? ""}`}></i>`)}
        </div>
        <div class="gb-keys"><${GoalKeys} app=${app} id=${id} b=${b} onCollapse=${collapse} /></div>
      </div>
    </div>
  </section>`;
}

/**
 * 进程栏上的目标小标：进行中画几个小格加“2/7”，结束了写种类。
 * @param {{ m: ReturnType<typeof import("../lib/goal.js").markOf> }} p
 */
export function GoalMark({ m }) {
  if (!m) return null;
  return html`<span class=${m.cls} title=${m.title}>${m.cells.length > 0 && html`<span class="gm-c" aria-hidden="true">${m.cells.map((c) => html`<i class=${c}></i>`)}</span>`}${m.cells.length > 0 || m.cls === "gm" ? html`<b>${m.text}</b>` : m.text}</span>`;
}
