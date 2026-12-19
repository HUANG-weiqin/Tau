// 写信框：调度台底座。左边写给谁、它在哪个阶段；右边是墨井，墨井底行是“寄出以后会怎样”、快捷键和寄出键。
// Enter 寄出，Ctrl+Enter 换行，/ 跳过来，Esc 离开（全局键在 app.js）。能贴图片（base64 放进 images）。
import { html, Icon, Lamp, Pill, Tex, pad2, letterKey, useState, useRef, useLayoutEffect } from "./common.js";
import { newDraft } from "../lib/draft.js";
import { contextPercent } from "../lib/format.js";
import { useAttach, AttachBar, Thumbs } from "./attach.js";
import { refusesImages } from "../lib/derive.js";
import { blockedReason, briefOf, GOAL_CHARS, goalDock, letterFate } from "../lib/goal.js";

/** @type {Map<string | null, ReturnType<typeof newDraft>>} */
const drafts = new Map();

/** 一个收件人同时只有一个写信框。总管用 null，第一封信还没有进程 ID。 @param {string | null} id */
export function useDraft(id) {
  const [, bump] = useState(0);
  const d = drafts.get(id) ?? newDraft();
  drafts.set(id, d);
  useLayoutEffect(() => {
    d.refresh = () => bump((n) => n + 1);
    return () => { d.refresh = () => {}; };
  }, [d]);
  return { ...d, at: useAttach(d) };
}

/** 草稿，没有就建一份。写信框之外（目标条、Alt+G）要动拨档和文字时用。 @param {string | null} id */
function draftOf(id) {
  const d = drafts.get(id) ?? newDraft();
  drafts.set(id, d);
  return d;
}

/** 写信框重画以后把光标放进去。 */
function focusInput() {
  requestAnimationFrame(() => document.getElementById("compose-input")?.focus());
}

/** Alt+G：在“寄信”和“设目标”之间拨档。 @param {string} id */
export function toggleGoalMode(id) {
  const d = draftOf(id);
  d.setMode(d.mode === "goal" ? "letter" : "goal");
  focusInput();
}

/** “改”、“改成我的”：拨到设目标，给了原文就填进去。 @param {string} id @param {string} [text] */
export function editGoal(id, text) {
  const d = draftOf(id);
  if (text !== undefined) d.text = text;
  d.setMode("goal");
  focusInput();
}

/** “去回话”：拨回寄信，光标放进写信框。 @param {string} id */
export function focusCompose(id) {
  draftOf(id).setMode("letter");
  focusInput();
}

/**
 * 寄出以后会怎样，全从阶段算。
 * @param {import("../lib/derive.js").Entry} e @param {string | null} note
 * @returns {{ k: "idle" | "run" | "err" | "note", token: string, cap: string, line: string }}
 */
function fateOf(e, note) {
  const ph = e.self.phase;
  if (ph.tag !== "idle") {
    const q = ph.queued ?? 0;
    return { k: "run", token: pad2(q), cap: "封在排队", line: "排进队，下个安全点并进这一轮" };
  }
  if (note) return { k: e.status === "error" ? "err" : "note", token: "NOW", cap: "", line: "先接上一轮的说明，再开始新一轮" };
  return { k: "idle", token: "NOW", cap: "", line: e.status === "fresh" ? "立即开始它的第一轮" : "立即开始新一轮" };
}

/**
 * @param {{ app: import("../app.js").App, e: import("../lib/derive.js").Entry, name: string, note?: string | null }} p
 */
export function Compose({ app, e, name, note = null }) {
  const id = e.id;
  const { text, setText, images, setImages, at, busy, send: submit, mode, setMode } = useDraft(id);
  const brief = briefOf(app.goals[id]);
  const goalMode = mode === "goal";
  const gd = goalDock(brief?.state === "run");
  const needYou = blockedReason(app.goals[id]);
  const area = useRef(/** @type {HTMLTextAreaElement | null} */ (null));

  // 高度跟着内容走；最低两行，最高由 CSS 的 max-height 卡住，再多就在框里滚。
  useLayoutEffect(() => {
    const a = area.current;
    if (!a) return;
    a.style.flex = "none";
    a.style.height = "0px";
    const h = a.scrollHeight;
    a.style.height = h + "px";
    a.style.flex = "";
  }, [text, images.length]);

  // 图片还在压缩时不许寄：不然信不带图寄出，图随后落进清空了的草稿。
  const can = goalMode ? text.trim() !== "" && [...text].length <= GOAL_CHARS && images.length === 0 && !busy : (text.trim() !== "" || images.length > 0) && !busy && at.busy === 0;
  const send = () => {
    if (!can) return;
    if (goalMode)
      submit(async (body) => {
        await app.goalSet(id, body);
        setMode("letter");
      });
    else submit((body, pics) => app.send(id, body, pics));
  };

  const d = app.describe(e);
  const base = fateOf(e, note);
  const lf = letterFate(base.k, base.line, brief);
  const chars0 = [...text].length;
  const goalLine = images.length > 0 ? "目标不带图片：先去掉图片，或拨回寄信" : chars0 > GOAL_CHARS ? `目标最多 ${GOAL_CHARS} 字，现在 ${chars0} 字` : gd.line;
  const fate = goalMode ? { ...base, token: gd.token, cap: "", line: goalLine } : { ...base, line: lf.line };
  const ph = e.self.phase.tag;
  const temp = e.kind === "temp";
  const chars = [...text].length;
  const noteErr = e.status === "error";

  return html`<form class=${`dock k-${fate.k} ${goalMode ? "k-goal" : ""} ${text !== "" || images.length > 0 ? "has" : ""}`} aria-label=${`写信给 ${name}`} onSubmit=${(/** @type {Event} */ ev) => { ev.preventDefault(); send(); }}>
    <div class="dk-edge" aria-hidden="true"></div>
    <div class="dk-grid">
      <div class="dk-side">
        <${Tex} kind="tx-dots-d" mask="linear-gradient(180deg, transparent 20%, #000 100%)" />
        <div class="dk-lbl"><span class="dk-letter">${goalMode ? "GOAL" : "LETTER"}</span><span class="dk-tick" aria-hidden="true"></span></div>
        <label for="compose-input" class="dk-who"><span class="dk-to">${goalMode ? "目标给" : "写信给"}</span><span class=${`dk-name ${temp ? "small" : ""}`} title=${name}>${name}</span></label>
        <div class="chips gk" role="group" aria-label="这一封是信还是目标">
          <button type="button" class="chip" aria-pressed=${!goalMode} title="Alt+G 切换" onClick=${() => setMode("letter")}><span class="chip-l">寄信</span></button>
          <button type="button" class="chip" aria-pressed=${goalMode} title="Alt+G 切换" onClick=${() => setMode("goal")}><span class="chip-l">${gd.tab}</span></button>
        </div>
        <div class="dk-ids mono"><span>${e.preset} · <b class="dk-pid">${id}</b></span><span>SEG ${pad2(e.self.segment)} · CTX ${contextPercent(e.self.context)}%</span></div>
        <div class="dk-st">
          <${Lamp} phase=${ph} />
          <b>${d.label}${d.tool ? ` ${d.tool}` : ""}</b>
          <span class="mono">${d.dur}</span>
        </div>
      </div>

      <div class=${`dk-well ${note || (needYou && !goalMode) ? "pre" : ""} ${at.over ? "over" : ""}`} ...${goalMode ? {} : at.drop}>
        <span class="dk-br g" aria-hidden="true"></span><span class="dk-br y" aria-hidden="true"></span>
        <${Tex} kind="tx-grid-d" mask="radial-gradient(ellipse 90% 120% at 100% 100%, #000 0%, transparent 75%)" />
        ${note && html`<div class=${`dk-pre ${noteErr ? "err" : ""}`}>
          <span class=${`tag ${noteErr ? "warn" : "acc"}`}>自动加在信前</span>
          <p class="mono" title=${note}>${note}</p>
        </div>`}
        ${needYou && !goalMode && html`<div class="dk-pre gpre"><span class="tag acc">它需要你</span><p title=${needYou}>${needYou}</p></div>`}
        <${Thumbs} images=${images} onRemove=${(/** @type {number} */ i) => setImages(images.filter((_, j) => j !== i))} />
        <textarea
          id="compose-input" ref=${area} rows="2" class="dk-in" value=${text}
          placeholder=${goalMode ? gd.placeholder : lf.placeholder ?? (fate.k === "run" ? `${name} 在跑。写下要补充的话，寄出后排队…` : `写给 ${name}…`)}
          onInput=${(/** @type {any} */ ev) => setText(ev.currentTarget.value)} onPaste=${goalMode ? undefined : at.onPaste}
          onKeyDown=${(/** @type {KeyboardEvent} */ ev) => letterKey(ev, send, setText)}
        ></textarea>
        ${!goalMode && html`<div class="dk-att"><${AttachBar} at=${at} count=${images.length} noImage=${refusesImages(e.frozen)} /></div>`}
        <div class="dk-row">
          <div class="dk-fate" role="status">
            <span class="dk-tok">${fate.token}</span>${fate.cap && html`<span class="dk-tcap">${fate.cap}</span>`}
            <p title=${fate.line}>${fate.line}</p>
          </div>
          <div class="dk-hints" aria-hidden="true">
            <span><kbd>Enter</kbd>寄出</span><span><kbd>Ctrl+Enter</kbd>换行</span><span><kbd>/</kbd>跳到这里</span><span><kbd>Esc</kbd>离开</span><span class="dk-xl">能贴、拖图片</span>
            <span class="dk-count mono"><b>${String(chars).padStart(4, "0")}</b> 字${images.length > 0 ? ` · ${images.length} 图` : ""}</span>
          </div>
          <${Pill} type="submit" kind=${can ? "accent" : ""} class="dk-go" icon="arrow" disabled=${!can} title="Enter" label=${busy ? "寄出中" : goalMode ? gd.go : "寄出"} />
        </div>
      </div>
    </div>
  </form>`;
}
