// 新进程：自由组合一个 Agent —— 预设、工作目录（这个项目）、记忆库（D112）。
// 预设是通用的角色模板，`(工作目录, 记忆库, 预设)` 三样合起来才是一个具体的 Agent。写第一封信，等于 `tau start`。
import { html, Popover, DlgHead, Pill, useState, useRef, useEffect, Fragment, letterKey } from "./common.js";
import { pathKey } from "../lib/state.js";
import { defaultPreset } from "../lib/derive.js";
import { memoryNsOk, suggestId } from "../lib/models.js";

/** @param {{ app: import("../app.js").App, onClose: () => void }} p */
export function NewProcDialog({ app, onClose }) {
  const project = app.project;
  const props = /** @type {any} */ (app.dialog?.props ?? null);
  const chief = app.gui.chief;
  // 能选的预设：所有读得出的，总管的那个除外。本项目绑定的排在前面，其次是通用预设，最后是别的项目的。
  const okList = app.presetList.filter((p) => p.ok && p.id !== chief);
  const inProject = (/** @type {any} */ p) => project !== null && p.workdir !== "" && pathKey(p.workdir) === project.key;
  const rank = (/** @type {any} */ p) => (inProject(p) ? 0 : p.workdir === "" ? 1 : 2);
  const all = [...okList].sort((a, b) => rank(a) - rank(b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  /** 用户点过的预设；没点过，每次渲染都重算默认值：预设列表是打开以后才读到的。 */
  const [clicked, setClicked] = useState(/** @type {string | null} */ (null));
  /** 用户点过“临时 / 长期”：null 表示跟着预设走（带记忆的预设就是长期）。从“+ 成员”进来时默认长期。 */
  const [pick, setPick] = useState(/** @type {"team" | "temp" | null} */ (props?.memory !== undefined || props?.mode === "team" ? "team" : null));
  /** 记忆库名：留空就跟着预设的库走，预设也没有就用预设 ID。 */
  const [memText, setMemText] = useState(/** @type {string} */ (typeof props?.memory === "string" ? props.memory : ""));
  const [shown, setShown] = useState("");
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const chosen = clicked !== null && all.some((p) => p.id === clicked) ? clicked : defaultPreset(all, project?.entries ?? [], app.lastAt, props?.preset);
  const sel = all.find((p) => p.id === chosen);
  /** 预设自己的库名：文件里写的，或者老预设按预设 ID。 */
  const autoNs = sel ? (sel.memoryNs ?? (sel.memory ? sel.id : "")) : "";
  /** 建议的库名：通用预设按“项目名-预设 ID”，免得两个项目开同一个通用预设时默认撞到同一个库。 */
  const projectSlug = project ? suggestId(project.path) : "";
  const suggestedNs = autoNs !== "" ? autoNs : !sel ? "" : sel.workdir === "" && projectSlug !== "" ? `${projectSlug}-${sel.id}` : sel.id;
  const mode = pick ?? (autoNs !== "" ? "team" : "temp");
  const isTeam = mode === "team";
  const memNs = isTeam ? memText.trim() || suggestedNs : "";
  const memBad = isTeam && memNs !== "" && !memoryNsOk(memNs) ? "记忆库名不能含空格、斜杠、冒号、.. 或控制字符" : "";
  // 通用预设没有工作目录：没有项目可以当它这次的工作目录，就开不了。
  const noDir = !!sel && sel.workdir === "" && !project;
  const can = !!sel && !noDir && text.trim() !== "" && !busy && !memBad && (!isTeam || memNs !== "");
  // 预设列表是打开以后才读到的：信框晚于弹窗出现时，焦点补到它上面。
  const box = useRef(/** @type {HTMLTextAreaElement | null} */ (null));
  useEffect(() => {
    if (sel) box.current?.focus();
  }, [sel !== undefined]);
  const shared = isTeam && memNs !== "" ? app.entries.filter((e) => e.kind !== "chief" && e.memoryNs === memNs) : [];
  const nameOf = (/** @type {string} */ id) => app.gui.names[id] ?? id;
  /** 本项目记着的长期 Agent 槽位：点一下就是那个库、那个预设。 */
  const slots = project?.agents ?? [];
  const presetLabel = (/** @type {any} */ p) => `${nameOf(p.id)}${inProject(p) ? "" : p.workdir === "" ? " · 通用" : " · 别的项目"}`;

  const go = async (/** @type {() => void} */ close) => {
    if (!can || !sel) return;
    setBusy(true);
    try {
      await app.start(sel.id, text, {
        ...(project ? { workdir: project.path } : {}),
        memory: isTeam ? memNs : null,
        ...(shown.trim() ? { name: shown.trim() } : {}),
      });
      close();
    } catch {
      setBusy(false);
    }
  };
  /** 空状态：先去预设页建一个（弹窗同时关掉，回来再开新进程）。 */
  const newPreset = (/** @type {() => void} */ close) => {
    close();
    app.openPresets({ isNew: true });
  };

  /** 切到长期，并且用这个库。点快捷项时也换预设。 @param {import("../lib/types.js").AgentSlot} slot */
  const useSlot = (slot) => {
    setPick("team");
    setMemText(slot.memory);
    if (all.some((p) => p.id === slot.preset)) setClicked(slot.preset);
  };

  return html`<${Popover} rect=${app.dialog?.rect} onClose=${onClose} label="新进程" width=${580} est=${all.length === 0 ? 280 : 500}>
    ${(/** @type {() => void} */ close) => html`<${Fragment}>
      <${DlgHead} icon="plus" title="新进程" en="NEW PROCESS" sub=${project ? `在 ${project.name}` : "还没有项目"} onClose=${close} />
      ${all.length === 0
        ? html`<div class="dlg-body"><div class="callout">还没有能用的预设。开进程前要先建一个。</div></div>
          <div class="dlg-foot">
            <span class="cmdline"></span>
            <${Pill} label="取消" onClick=${close} />
            <${Pill} kind="accent" icon="plus" label="新建预设" onClick=${() => newPreset(close)} />
          </div>`
        : html`<div class="dlg-body">
            <div class="usewho">
              <span>预设</span>
              <div class="toggles" role="group" aria-label="用哪个预设">
                ${all.map((p) => html`<button type="button" key=${p.id} class="toggle" aria-pressed=${chosen === p.id} title=${p.workdir === "" ? "通用预设：哪个项目都能用" : p.workdir} onClick=${() => setClicked(p.id)}>${presetLabel(p)}</button>`)}
              </div>
            </div>
            <div class="usewho">
              <span>记忆</span>
              <div class="toggles" role="group" aria-label="带不带记忆">
                <button type="button" class="toggle" aria-pressed=${!isTeam} onClick=${() => setPick("temp")}>临时（不带记忆）</button>
                <button type="button" class="toggle" aria-pressed=${isTeam} onClick=${() => setPick("team")}>长期 Agent（挂记忆库）</button>
              </div>
            </div>
            ${isTeam && html`<${Fragment}>
              ${slots.length > 0 && html`<div class="usewho" style="margin-top:-6px">
                <span>这个项目的</span>
                <div class="toggles" role="group" aria-label="本项目的长期 Agent">
                  ${slots.map((s) => html`<button type="button" key=${s.memory} class="toggle" aria-pressed=${memNs === s.memory} title=${`记忆库 ${s.memory} · 预设 ${s.preset}`} onClick=${() => useSlot(s)}>${nameOf(s.memory)}</button>`)}
                </div>
              </div>`}
              <div class="twocol">
                <label class="field"><span class="fl">记忆库名</span>
                  <input class="input mono" type="text" value=${memText} placeholder=${suggestedNs || "例如 render"} aria-invalid=${memBad !== ""} onInput=${(/** @type {any} */ e) => setMemText(e.currentTarget.value)} />
                  ${memBad !== "" && html`<span class="dnote" style="color:var(--warn-t);font-size:11.5px">${memBad}</span>`}
                </label>
                <label class="field"><span class="fl">显示名（可以不填）</span>
                  <input class="input" type="text" value=${shown} maxlength="24" placeholder=${memNs === "" ? "" : nameOf(memNs)} onInput=${(/** @type {any} */ e) => setShown(e.currentTarget.value)} />
                </label>
              </div>
              <p class="dnote" style="margin-top:-4px">
                记忆库是长期的键值存储。同一个库可以挂几个不同预设的 Agent，它们共用这份记忆${memNs !== "" ? `：${memNs}` : ""}。
                ${shared.length > 0 ? `已有 ${shared.length} 个进程，新进程和它们共用记忆 ${memNs}。` : ""}
              </p>
            </${Fragment}>`}
            <textarea ref=${box} class="letter-in" rows="4" placeholder=${`给 ${sel ? nameOf(sel.id) : "它"} 的第一封信`} value=${text} autofocus
              onInput=${(/** @type {any} */ e) => setText(e.currentTarget.value)}
              onKeyDown=${(/** @type {KeyboardEvent} */ e) => letterKey(e, () => go(close), setText)}></textarea>
            ${noDir && html`<p class="dnote" style="color:var(--warn-t)">这是通用预设，没有工作目录；先打开一个项目再启动。</p>`}
            <p class="dnote" style="margin-top:-8px;font-size:12px">Enter 开始，Ctrl+Enter 换行。</p>
          </div>
          <div class="dlg-foot">
            <span class="cmdline">${isTeam ? `长期 Agent · ${memNs}` : "临时进程：不挂记忆库"}</span>
            <${Pill} label="取消" onClick=${close} />
            <${Pill} kind="accent" label=${busy ? "开始中" : "开始"} icon="arrow" disabled=${!can} onClick=${() => go(close)} />
          </div>`}
    </${Fragment}>`}
  </${Popover}>`;
}
