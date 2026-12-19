// 消息流里和目标有关的工具条（D123，docs/design/gui.md 5.5）：`todo`、`goal_set`、`goal_end` 的条，和模型自己设目标时的暗卡。
// 调用的视图是 `lib/goal.js` 的 `goalCallView` 算好的（`Call.goal`），这里只管画。失败、被中断、未执行的调用不走这里，用普通工具条的失败样子。
import { html, pad2, useState } from "./common.js";
import { useArm } from "./goal.js";

/** 小牌的 class：做完实心黄点，在做黄框，新加白字。 */
const CHIP = /** @type {const} */ ({ done: "ok", now: "now", new: "new" });
/** 整份清单里一步的 class 和字。 */
const STEP = /** @type {const} */ ({ done: ["ok", "完成"], now: ["now", "在做"], todo: ["todo", "待做"] });

/**
 * `todo`、`goal_set`、`goal_end` 的工具条：标签 `TODO`，不列整份清单，只写这一次改了什么，一步一个小牌，右边写 `N/M 步`。`todo` 的条点开看整份清单。
 * @param {{ call: import("../lib/messages.js").Call, seq: number }} p
 */
export function GoalStrip({ call, seq }) {
  const v = /** @type {NonNullable<import("../lib/messages.js").Call["goal"]>} */ (call.goal);
  const [open, setOpen] = useState(false);
  const pending = call.status === "pending";
  const hot = v.kind !== "todo";
  const chips = v.kind === "todo" ? v.chips : [];
  const body = html`<span class="clabel"><span class="cl">TODO</span></span>
    <span class="cbody">
      ${v.label !== "" && html`<span class=${`tdc new${hot ? " hot" : ""}`}>${v.label}</span>`}
      ${chips.map((c) => html`<span class=${`tdc ${CHIP[c.k]}`} key=${`${c.k}:${c.i}`}><i aria-hidden="true"></i><span class="mono">${pad2(c.i + 1)}</span>${c.text}</span>`)}
      ${v.kind === "todo" && v.removed > 0 && html`<span class="tdc">去掉 ${v.removed} 步</span>`}
      ${pending ? html`<span class="cr"><span class="pulse" style="width:8px;height:8px;background:var(--acc);display:inline-block"></span>运行中</span>` : v.kind === "todo" ? html`<span class="cr"><b>${v.done}/${v.total}</b> 步</span>` : ""}
    </span>`;
  return html`<li class="call td" data-call=${call.id} data-seq=${seq}>
    ${v.kind === "todo" && v.steps.length > 0
      ? html`<button type="button" class="chead" aria-expanded=${open} title="点开看整份清单" onClick=${() => setOpen(!open)}>${body}</button>`
      : html`<div class="chead">${body}</div>`}
    ${open && v.kind === "todo" && html`<ol class="td-all">${v.steps.map((x, i) => html`<li class=${STEP[x.status][0]} key=${i}><span class="mono">${pad2(i + 1)}</span>${STEP[x.status][1]} · ${x.text}</li>`)}</ol>`}
  </li>`;
}

/**
 * 模型自己设目标时，它的回复里的一张暗卡：黄竖线，写明是它设的。两个链接：“改成我的”（写信框拨到设目标，原文填进去；改了就算你设的）和“结束它”（两步确认）。
 * 只有这个目标还是现在的目标时才有链接：`app.goalFile` 的原文和这张卡一样。
 * @param {{ app: import("../app.js").App, text: string }} p
 */
export function GoalSelf({ app, text }) {
  const id = app.focusedId;
  const file = app.goalFile;
  const current = id !== null && file != null && file.text === text;
  const live = current && file != null && file.status === "run";
  const [armed, click] = useArm(() => {
    if (id !== null) app.goalEnd(id).catch(() => {});
  });
  return html`<div class="gself">
    <div class="gself-h"><span class="tag line">它设了目标</span><span class="label">GOAL · SET BY MODEL</span></div>
    <p>${text}</p>
    <div class="gself-f">从现在起它停下就会被续跑，直到它自己结束目标。${current && id !== null && html`<button type="button" class="link" onClick=${() => app.goalEdit(id, text)}>改成我的</button>`}${live && html`<button type="button" class=${`link${armed ? " k" : ""}`} title="结束目标，不再续跑" onClick=${click}>${armed ? "确认结束" : "结束它"}</button>`}</div>
  </div>`;
}
