// 预设管理页：左栏列表（筛选、搜索、新建），右栏暗面工台（查看/就地编辑、异常详情、新建含复制预填）。
// 改的是预设文件：只对新出生的会话生效。切换前有没保存的改动会先问一句，不悄悄丢掉。
import { html, Icon, Lamp, Pill, Plate, Fragment, useState, useEffect, useRef, useCallback, pad2, copyText, useFlash, useShellDetail } from "./common.js";
import { pathKey } from "../lib/state.js";
import { splitModel } from "../lib/models.js";
import { buildPresetItems, duplicatePresetDraft, filterPresets, presetCounts } from "../lib/presets-view.js";
import { CheckStrip, PresetFields, usePresetForm } from "./presetform.js";
import { askDeletePreset } from "./remove.js";

/** @typedef {import("../lib/types.js").PresetInfo} PresetInfo */
/** @typedef {import("../lib/presets-view.js").PresetItem} PresetItem */
/** @typedef {import("../lib/presets-view.js").PresetFilter} PresetFilter */
/** @typedef {import("../lib/models.js").Draft} Draft */
/** @typedef {Extract<PresetInfo, { ok: true }>} OkPreset */

const FILTERS = /** @type {const} */ ([
  ["all", "全部"],
  ["general", "通用"],
  ["project", "绑项目"],
  ["bad", "异常"],
]);

/** @param {unknown} e */
const msg = (e) => (e instanceof Error ? e.message : String(e));

/** 模型的短名：`供应商/模型` 取后面那段，不是这种写法就原样。 @param {string} ref */
function shortModel(ref) {
  const s = splitModel(ref);
  return s ? /** @type {{ id: string }} */ (s).id : ref;
}

/** 预设文件在磁盘上的位置。 @param {string} id */
const presetPath = (id) => `~/.tau/presets/${id}.md`;

/** 列表行里的标签。 @param {PresetItem} it */
function rowTags(it) {
  /** @type {{ text: string, tone: string }[]} */
  const out = [];
  if (!it.ok) out.push({ text: "异常", tone: "warn" });
  else if (it.category === "general") out.push({ text: "通用", tone: "line" });
  if (it.projectName !== null) out.push({ text: it.projectName, tone: "line" });
  if (it.isChief) out.push({ text: "总管", tone: "acc" });
  return out;
}

/** 引用：几个进程、几个项目槽位。 @param {PresetItem} it */
function refsText(it) {
  return [it.procs.length > 0 ? `${it.procs.length} 进程` : "", it.slots.length > 0 ? `${it.slots.length} 槽位` : ""].filter((x) => x !== "").join(" · ");
}

/**
 * 预设页。
 * @param {{ app: import("../app.js").App }} p
 */
export function PresetsPage({ app }) {
  const view = app.assetView;
  const isNew = view?.isNew === true;
  const selectedId = isNew ? null : (view?.id ?? null);
  const [filter, setFilter] = useState(/** @type {PresetFilter} */ ("all"));
  const [query, setQuery] = useState("");
  /** 复制预设时给新建表单的预填内容。只在这一次会话里，不进地址栏。 */
  const [seed, setSeed] = useState(/** @type {(Draft & { suggestId: string }) | null} */ (null));
  /** 保存或建好以后换一个 key，把表单整个重挂一遍（读到新的预设文件）。 */
  const [nonce, setNonce] = useState(0);
  /** 有没保存的改动时先问一句。 */
  const [ask, setAsk] = useState(/** @type {{ text: string, run: () => void } | null} */ (null));
  const dirty = useRef(false);

  const items = buildPresetItems({ presetList: app.presetList, entries: app.entries, state: app.gui, projects: app.projects });
  const counts = presetCounts(items);
  const shown = filterPresets(items, filter, query);
  const selected = selectedId === null ? null : (items.find((x) => x.id === selectedId) ?? null);
  useShellDetail(isNew || selected !== null);

  const onDirty = useCallback((/** @type {boolean} */ d) => void (dirty.current = d), []);
  // 离开这一页的所有出口（左侧 Rail、Alt+P/M/T、Alt+数字、谁在用它的进程和槽位）都先问一句。
  // `switchTo` 会先清掉 `dirty`，所以页内切换不会自己拦自己。
  useEffect(() => {
    app.setLeaveGuard((proceed) => {
      if (!dirty.current) return false;
      setAsk({ text: "还有未保存的改动，放弃并切换？", run: proceed });
      return true;
    });
    return () => app.setLeaveGuard(null);
  }, []);
  /** 有改动时先确认，再切走。 */
  const guard = (/** @type {() => void} */ run) => {
    if (dirty.current) setAsk({ text: "还有未保存的改动，放弃并切换？", run });
    else run();
  };
  /**
   * 换到另一态：丢掉暂存，写地址栏。
   * @param {{ id?: string | null, isNew?: boolean }} opts
   * @param {(Draft & { suggestId: string }) | null} [nextSeed]
   */
  const switchTo = (opts, nextSeed = null) => {
    dirty.current = false;
    setAsk(null);
    setSeed(nextSeed);
    app.openPresets(opts);
  };
  const pick = (/** @type {string} */ id) => {
    if (!isNew && id === selectedId) return;
    guard(() => switchTo({ id }));
  };
  const fresh = () => guard(() => switchTo({ isNew: true }));
  /** @param {PresetItem} it */
  const copy = (it) =>
    guard(() => {
      const orig = /** @type {OkPreset} */ (it.info);
      switchTo({ isNew: true }, duplicatePresetDraft(orig, app.presetList.map((p) => p.id)));
    });
  const back = () => guard(() => switchTo({ id: null }));

  return html`<${Fragment}>
    <aside class="alist" aria-label="预设列表">
      <div class="alist-top">
        <div class="alist-head">
          <div class="alist-t"><span class="alist-h">预设</span><span class="label dim">PRESETS</span></div>
          <span class="alist-n num">${pad2(counts.all)}</span>
        </div>
        <div class="alist-act">
          <${Pill} size="sm" kind="accent" icon="plus" label="新建" onClick=${fresh} />
        </div>
        <div class="chips" role="group" aria-label="预设筛选">
          ${FILTERS.map(([k, label]) => {
            const n = k === "all" ? counts.all : counts[k];
            const hot = k === "bad" && counts.bad > 0;
            return html`<button type="button" key=${k} class=${`chip ${k === "bad" ? "error" : ""} ${hot ? "hot" : ""}`} aria-pressed=${filter === k} onClick=${() => setFilter(k)}>
              <span class="chip-l">${label}</span><span class="chip-n mono">${n}</span>
            </button>`;
          })}
        </div>
        <div class="asearch">
          <span class="sbox"><${Icon} name="search" size=${13} sw=${2.6} /><input type="search" value=${query} placeholder="搜 ID、名字、模型、目录" aria-label="搜预设" onInput=${(/** @type {any} */ e) => setQuery(e.currentTarget.value)} /></span>
        </div>
      </div>
      <ul class="alist-body" aria-label="预设">
        ${shown.length === 0 && html`<li class="alist-empty dnote">没有匹配的预设。</li>`}
        ${shown.map((it, i) => {
          const sel = !isNew && it.id === selectedId;
          const refs = refsText(it);
          return html`<li key=${it.id}>
            <button type="button" class=${`arow ${sel ? "sel" : ""} ${it.ok ? "" : "bad"}`} aria-current=${sel ? "true" : undefined} onClick=${() => pick(it.id)}>
              <span class="arow-n num">${pad2(i + 1)}</span>
              <span class="arow-main">
                <span class="arow-h"><b class="arow-name">${it.name}</b><span class="mono arow-id">${it.id}</span></span>
                <span class="mono arow-sub">${it.info.ok ? shortModel(it.info.model) : "读不出来"}</span>
                <span class="arow-tags">${rowTags(it).map((t) => html`<span class=${`tag ${t.tone}`} key=${t.text}>${t.text}</span>`)}</span>
              </span>
              ${refs !== "" && html`<span class="arow-refs mono">${refs}</span>`}
            </button>
          </li>`;
        })}
      </ul>
    </aside>
    <div class="apane" aria-label="预设详情">
      ${ask !== null && html`<div class="abatch warn" role="alert"><span>${ask.text}</span><span class="abatch-act"><${Pill} size="sm" label="留下继续改" onClick=${() => setAsk(null)} /><${Pill} size="sm" kind="warn" label="放弃并切换" onClick=${() => { const r = ask.run; dirty.current = false; setAsk(null); r(); }} /></span></div>`}
      ${isNew
        ? html`<${PresetCreator} key=${`new:${seed?.suggestId ?? ""}:${nonce}`} app=${app} seed=${seed} onDirty=${onDirty} onCreated=${(/** @type {string} */ id) => { setNonce((n) => n + 1); switchTo({ id }); }} onCancel=${back} />`
        : selected === null
          ? html`<${PaneEmpty} app=${app} onBack=${back} hasAny=${items.length > 0} onNew=${fresh} />`
          : !selected.ok
            ? html`<${BrokenPreset} key=${selected.id} app=${app} item=${selected} onBack=${back} />`
            : html`<${PresetEditor} key=${`${selected.id}:${nonce}`} app=${app} item=${selected} onDirty=${onDirty} onCopy=${() => copy(selected)} onSaved=${() => { setNonce((n) => n + 1); }} onBack=${back} />`}
    </div>
  </${Fragment}>`;
}

/** 右栏没有选中东西时：说清楚左栏能做什么。 @param {{ app: import("../app.js").App, onBack: () => void, hasAny: boolean, onNew: () => void }} p */
function PaneEmpty({ onBack, hasAny, onNew }) {
  return html`<${Fragment}>
    <${Plate} tag="预设" title="预设 PRESETS" sub="~/.tau/presets" back=${onBack} actions=${html`<${Pill} size="sm" kind="accent" icon="plus" label="新建" onClick=${onNew} />`} />
    <div class="apane-scroll"><div class="apane-body">
      <p class="dnote" style="color:var(--fg)">${hasAny ? "从左边选一个预设，右边能就地改它。" : "还没有预设。新建一个试试。"}</p>
      <p class="dnote">预设是角色模板：模型、工具、提示词。工作目录留空就是通用预设，哪个项目都能用；填上就是那个项目专用的。带记忆就是长期 Agent。</p>
    </div></div>
  </${Fragment}>`;
}

/**
 * 拆不出来的预设：报错原文、路径、重新读取、删除。
 * @param {{ app: import("../app.js").App, item: PresetItem, onBack: () => void }} p
 */
function BrokenPreset({ app, item, onBack }) {
  const [copied, flash] = useFlash("复制路径");
  const info = item.info;
  const error = info.ok ? "" : info.error;
  return html`<${Fragment}>
    <${Plate}
      tag="异常" warn title=${item.name} sub=${item.id}
      tags=${[["路径", presetPath(item.id)]]}
      back=${onBack}
      actions=${html`<${Fragment}>
        <${Pill} size="sm" label="重新读取" icon="arrow" onClick=${() => app.reloadPresets()} />
        <${Pill} size="sm" kind="warn" icon="trash" label="删除" onClick=${(/** @type {Event} */ e) => askDeletePreset(item.id, /** @type {Element} */ (e.currentTarget))} />
      </${Fragment}>`} />
    <div class="apane-scroll"><div class="apane-body">
      <div class="callout warn" role="alert">这个预设文件读不出来，所以没法在这里改它的字段。在编辑器里改好 <span class="mono">${presetPath(item.id)}</span>，再点“重新读取”。</div>
      <pre class="abroken mono">${error}</pre>
      <div class="arow-btns">
        <${Pill} size="sm" label=${copied} onClick=${() => copyText(presetPath(item.id)).then((ok) => flash(ok ? "已复制" : "没复制成"))} />
      </div>
      <p class="dnote">它现在开不了新进程，也不能被会话用。读不出来的预设不影响别的预设。</p>
    </div></div>
  </${Fragment}>`;
}

/**
 * 一个正常预设的就地编辑：字段和“改预设”弹窗同一张表，另加界面显示名。
 * @param {{ app: import("../app.js").App, item: PresetItem, onDirty: (d: boolean) => void, onCopy: () => void, onSaved: () => void, onBack: () => void }} p
 */
function PresetEditor({ app, item, onDirty, onCopy, onSaved, onBack }) {
  const orig = /** @type {OkPreset} */ (item.info);
  const form = usePresetForm({ app, orig });
  /** 显示名记在记忆库名下（挂了库）或预设 ID 下：和列表里显示的是同一个键。 */
  const nameKey = orig.memoryNs ?? orig.id;
  // 老数据可能只记在预设 ID 下：两个键都认，和列表里的显示名同一个口径。
  const stored = app.gui.names[nameKey] ?? app.gui.names[orig.id] ?? "";
  const [name, setName] = useState(stored);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(/** @type {string | null} */ (null));
  const draft = form.update();
  const patch = draft.ok ? draft.patch : {};
  const trimmed = name.trim();
  const nameChanged = trimmed !== stored;
  const changed = (draft.ok && Object.keys(patch).length > 0) || nameChanged;

  useEffect(() => void onDirty(changed), [changed, onDirty]);
  // 卸载（选中项被删、切到别的态）时清掉脏标记，别让它漏给下一个表单。
  useEffect(() => () => onDirty(false), [onDirty]);

  const save = async () => {
    if (!changed || !draft.ok || busy) return;
    setBusy(true);
    setErr(null);
    try {
      /** 保存后的显示名记在哪个键下：改了记忆库配置就按新的库名算。 */
      let savedKey = nameKey;
      if (Object.keys(patch).length > 0) {
        const info = await app.updatePreset({ id: orig.id, ...patch });
        if (patch["memory"] !== undefined) savedKey = info.ok ? (info.memoryNs ?? info.id) : orig.id;
      }
      if (nameChanged) await app.setGui((g) => {
        const names = { ...g.names };
        if (trimmed === "") delete names[savedKey];
        else names[savedKey] = trimmed;
        return { names };
      });
      if (patch["model"] !== undefined) app.rememberModel(form.model.trim()).catch(() => {});
      app.toast(`预设 ${orig.id} 改好了。新出生的会话用新的，已有的会话不变`);
      onSaved();
    } catch (e) {
      setErr(msg(e));
      setBusy(false);
    }
  };

  const strip = err !== null ? { ok: false, text: err } : !draft.ok ? { ok: false, text: draft.error } : { ok: true, text: "现在的文件能启动" };
  const memNs = orig.memoryNs ?? (orig.memory ? orig.id : "");

  return html`<${Fragment}>
    <${Plate}
      tag=${item.isChief ? "总管" : item.category === "general" ? "通用预设" : "项目预设"}
      title=${item.name}
      sub=${orig.id}
      tags=${[
        ["路径", presetPath(orig.id)],
        ["模型", orig.model],
        ["记忆库", memNs === "" ? "不带记忆" : memNs],
        .../** @type {[string, string][]} */ (orig.workdir === "" ? [] : [["工作目录", orig.workdir]]),
      ]}
      back=${onBack}
      actions=${html`<${Fragment}>
        <div class="plate-act-row">
          <${Pill} size="sm" kind="accent" icon="plus" label="开新进程" onClick=${(/** @type {Event} */ e) => app.openDialog("newproc", /** @type {Element} */ (e.currentTarget), { preset: orig.id })} />
          <${Pill} size="sm" icon="copy" label="复制" onClick=${onCopy} />
        </div>
        <div class="plate-act-row">
          <${Pill} size="sm" icon="pin" label=${item.isChief ? "取消总管" : "设为总管"} onClick=${() => app.setGui({ chief: item.isChief ? null : orig.id })} />
          <${Pill} size="sm" kind="warn" icon="trash" label="删除" onClick=${(/** @type {Event} */ e) => askDeletePreset(orig.id, /** @type {Element} */ (e.currentTarget))} />
        </div>
      </${Fragment}>`} />
    <div class="apane-scroll"><div class="apane-body">
      <p class="dnote" style="color:var(--fg)">改的是预设文件：只对新出生的会话生效。已经有的会话不变，要改它们，在进程概况里点“改这个会话”。</p>
      <label class="field aname">显示名（只在界面上用，可以不填）<input class="input" type="text" value=${name} placeholder=${orig.id} maxlength="24" onInput=${(/** @type {any} */ e) => setName(e.currentTarget.value)} /></label>
      <${PresetFields} form=${form} app=${app} wide />
      <${Refs} app=${app} item=${item} />
    </div></div>
    <div class="asave-bar">
      <${CheckStrip} ok=${strip.ok} text=${strip.text} />
      <div class="asave-act">
        <${Pill} size="sm" label="放弃改动" disabled=${!changed || busy} onClick=${onSaved} />
        <${Pill} size="sm" kind="accent" icon="arrow" label=${busy ? "保存中" : changed ? "保存" : "没有改动"} disabled=${!changed || !draft.ok || busy} onClick=${save} />
      </div>
    </div>
  </${Fragment}>`;
}

/**
 * 新建预设（含复制预填）。建好以后自动选中它、切回编辑态。
 * @param {{ app: import("../app.js").App, seed: (Draft & { suggestId: string }) | null, onDirty: (d: boolean) => void, onCreated: (id: string) => void, onCancel: () => void }} p
 */
function PresetCreator({ app, seed, onDirty, onCreated, onCancel }) {
  const form = usePresetForm({ app, ...(seed !== null ? { initial: seed, suggest: seed.suggestId } : {}) });
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const extra = form.create();
  const can = form.valid(app.presets) && extra.ok && !busy;
  /** 表单和刚打开时不一样就算有改动：切走前也问一句。 */
  const snap = () => JSON.stringify([form.id, name, form.model, form.thinking, form.workdirText, form.memText, form.prompt, form.tools, form.ctx, form.handoff, form.options]);
  const start = useRef(snap());
  useEffect(
    () => void onDirty(snap() !== start.current),
    [form.id, name, form.model, form.thinking, form.workdirText, form.memText, form.prompt, form.tools, form.ctx, form.handoff, form.options, onDirty],
  );
  // 卸载时清掉脏标记（建好了切进编辑态、取消、被替换都不应该再拦导航）。
  useEffect(() => () => onDirty(false), [onDirty]);

  const go = async () => {
    if (!can || !extra.ok) return;
    setBusy(true);
    const id = form.idFinal;
    try {
      await app.createPreset({ id, model: form.model.trim(), tools: form.tools, prompt: form.prompt, ...extra.fields });
      app.rememberModel(form.model.trim()).catch(() => {});
      const shown = name.trim();
      // 挂了指定记忆库就记在库名下（列表按库名找显示名），否则记在预设 ID 下。
      const key = typeof extra.fields["memory"] === "string" && extra.fields["memory"] !== "" ? extra.fields["memory"] : id;
      if (shown !== "") {
        try {
          await app.setGui((g) => ({ names: { ...g.names, [key]: shown } }));
        } catch {
          // 提示已经弹了；预设建好了，只是显示名没记上。
        }
      }
      app.toast(`预设 ${id} 建好了`);
      onCreated(id);
    } catch {
      setBusy(false);
    }
  };

  return html`<${Fragment}>
    <${Plate}
      tag=${seed !== null ? "复制预设" : "新建预设"}
      title=${seed !== null ? `复制 ${seed.suggestId.replace(/-copy(-\d+)?$/, "")}` : "新预设"}
      sub=${form.idFinal === "" ? "还没填 ID" : form.idFinal}
      tags=${/** @type {[string, string][]} */ ([["写入", presetPath(form.idFinal || "<ID>")]])}
      back=${onCancel}
      actions=${html`<${Fragment}>
        <div class="plate-act-row">
          <${Pill} size="sm" label="取消" onClick=${onCancel} />
          <${Pill} size="sm" kind="accent" icon="arrow" label=${busy ? "建立中" : "创建"} disabled=${!can} onClick=${go} />
        </div>
      </${Fragment}>`} />
    <div class="apane-scroll"><div class="apane-body">
      <p class="dnote" style="color:var(--fg)">新的预设文件。工作目录留空就是通用预设，填上就是那个项目专用的。带记忆就是长期 Agent。</p>
      ${seed !== null && html`<div class="callout">复制自一个已有的预设：工具、模型、提示词都带过来了。<b>记忆工具和记忆库名故意留空</b>：复制出来的预设不会和原来共用一个库。</div>`}
      <label class="field aname">显示名（只在界面上用，可以不填）<input class="input" type="text" value=${name} placeholder=${form.idFinal || "例如 渲染"} maxlength="24" onInput=${(/** @type {any} */ e) => setName(e.currentTarget.value)} /></label>
      <${PresetFields} form=${form} app=${app} wide placeholder="my-project" promptHint="这个预设的 Agent 是做什么的" />
      <${CheckStrip} ok=${false} text=${extra.ok ? null : extra.error} label="input" />
    </div></div>
    <div class="asave-bar">
      <span class="cmdline">${`写入 ${presetPath(form.idFinal || "<ID>")}`}</span>
      <div class="asave-act">
        <${Pill} size="sm" label="取消" onClick=${onCancel} />
        <${Pill} size="sm" kind="accent" icon="arrow" label=${busy ? "建立中" : "创建"} disabled=${!can} onClick=${go} />
      </div>
    </div>
  </${Fragment}>`;
}

/**
 * 谁在用它：进程和项目槽位，点一下跳到那个进程或项目。
 * @param {{ app: import("../app.js").App, item: PresetItem }} p
 */
function Refs({ app, item }) {
  const empty = item.procs.length === 0 && item.slots.length === 0;
  return html`<section class="aref-box" aria-label="谁在用它">
    <div class="aref-h"><span class="kicker">谁在用它</span><span class="label dim">REFERENCES</span><span class="sep"></span><span class="dnote">${`${item.procs.length} 进程 · ${item.slots.length} 槽位`}</span></div>
    ${empty && html`<p class="dnote">还没有进程用它，也没有项目槽位记着它。</p>`}
    <ul class="aref-list">
      ${item.procs.map((e) => html`<li key=${e.id}>
        <${Lamp} phase=${e.self.phase.tag} />
        <button type="button" class="link aref-name" onClick=${() => app.focusProcess(e.id)}>${e.name} <span class="mono dim">${e.id}</span></button>
        <span class="dnote mono aref-meta">${e.workdir ?? "总管"}${e.memoryNs === null ? "" : ` · ${e.memoryNs}`} · ${e.status === "running" ? "在跑" : e.status === "error" ? "出错" : "空闲"}</span>
      </li>`)}
      ${item.slots.map((a) => html`<li key=${`slot:${a.workdir}:${a.memory}`}>
        <span class="tag line">槽位</span>
        <button type="button" class="link aref-name" onClick=${() => app.focusProject(pathKey(a.workdir))}>${a.name ?? a.workdir}</button>
        <span class="dnote mono aref-meta">${a.workdir} · ${a.memory}</span>
      </li>`)}
    </ul>
  </section>`;
}
