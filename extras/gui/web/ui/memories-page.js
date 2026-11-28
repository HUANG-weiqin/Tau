// 记忆库管理页：左栏库列表（筛选、搜索、新建），右栏暗面工台（容量、挂载关系、行内批量、键值工作台）。
// 写入马上进库；进程提示词里挂的是开段时的索引，换段或新开进程才更新。
import { html, Icon, Lamp, Pill, Plate, Fragment, useState, useEffect, useRef, useCallback, pad2, copyText, useFlash, useShellDetail } from "./common.js";
import * as api from "../api.js";
import { pathKey } from "../lib/state.js";
import { memoryNsOk } from "../lib/models.js";
import {
  MEMORY_VIEW_MAX_BYTES, afterConflict, batchDeleteOps, buildVaults, dayOf, deleteOp, editDirty, editError, editOf, filterEntries, filterVaults, interpretWrite, isLong, isTmpKey, migrateAgents, migrateOps, newEdit, overText, preview, setOp, sortEntries, utf8Bytes, vaultCounts, viewBytes,
} from "../lib/memory.js";

/** @typedef {import("../lib/memory.js").Entry} Entry */
/** @typedef {import("../lib/memory.js").Edit} Edit */
/** @typedef {import("../lib/memory.js").VaultSummary} Vault */
/** @typedef {import("../lib/memory.js").VaultFilter} VaultFilter */
/** @typedef {{ warn: boolean, text: string }} Notice */

const FILTERS = /** @type {const} */ ([
  ["all", "全部"],
  ["mounted", "挂载中"],
  ["orphan", "未挂载"],
]);
const ENTRY_FILTERS = /** @type {const} */ ([
  ["all", "全部"],
  ["long", "长期"],
  ["tmp", "tmp.*"],
]);

/** @param {unknown} e */
const msg = (e) => (e instanceof Error ? e.message : String(e));

/** 领地目录（D98）：带记忆的 Agent 自己的那块。 @param {string} ns */
const homePath = (ns) => `~/.tau/extras/home/${ns}/`;

/** 元素第一次出现时拿焦点，之后重渲染不抢。 @param {HTMLElement | null} el */
function focusOnce(el) {
  if (el && !el.dataset["f"]) {
    el.dataset["f"] = "1";
    el.focus();
  }
}

/**
 * 记忆库页。
 * @param {{ app: import("../app.js").App }} p
 */
export function MemoriesPage({ app }) {
  const ns = app.assetView?.ns ?? null;
  const [namespaces, setNamespaces] = useState(/** @type {string[]} */ ([]));
  /** 这一回刚新建的空库：服务还没把它们算进 `namespaces`。 */
  const [extraNs, setExtraNs] = useState(/** @type {string[]} */ ([]));
  const [nsErr, setNsErr] = useState(/** @type {string | null} */ (null));
  const [filter, setFilter] = useState(/** @type {VaultFilter} */ ("all"));
  const [query, setQuery] = useState("");
  const [entries, setEntries] = useState(/** @type {Entry[] | null} */ (null));
  const [loadErr, setLoadErr] = useState(/** @type {string | null} */ (null));
  const [nonce, setNonce] = useState(0);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState(/** @type {Notice | null} */ (null));
  /** 展开着的行内批量面板：清 tmp、清空库、复制/搬家。 */
  const [batch, setBatch] = useState(/** @type {"tmp" | "purge" | "migrate" | null} */ (null));
  const [edit, setEdit] = useState(/** @type {Edit | null} */ (null));
  const [asking, setAsking] = useState(/** @type {string | null} */ (null));
  /** 清空库的二次确认。 */
  const [purgeAsk, setPurgeAsk] = useState(false);
  const [open, setOpen] = useState(/** @type {Set<string>} */ (new Set()));
  const [keyQuery, setKeyQuery] = useState("");
  const [keyFilter, setKeyFilter] = useState(/** @type {"all" | "long" | "tmp"} */ ("all"));
  /** 新建库的输入条。 */
  const [fresh, setFresh] = useState(false);
  const [newNs, setNewNs] = useState("");
  const [newName, setNewName] = useState("");
  const [newErr, setNewErr] = useState("");
  /** 就地改名。 */
  const [renaming, setRenaming] = useState(false);
  const [nameDraft, setNameDraft] = useState("");
  const alive = useRef(true);
  /** 新建的库打开时自动展开“加一条”；别的入口进来不展开。 */
  const wantNewEdit = useRef(false);
  useEffect(
    () => () => {
      alive.current = false;
    },
    [],
  );

  const loadNs = useCallback(() => {
    api.memoryNamespaces().then(
      (list) => {
        if (!alive.current) return;
        setNamespaces(list);
        setNsErr(null);
      },
      (e) => alive.current && setNsErr(msg(e)),
    );
  }, []);

  useEffect(() => {
    loadNs();
    // 兄弟进程随时在写：回到这个页面时重读库列表，也重读当前库的键（正在写的草稿不动）。
    const onFocus = () => {
      loadNs();
      if (ns !== null) setNonce((n) => n + 1);
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [loadNs, ns]);

  // 切库：旧库的编辑、确认、批量、筛选、搜索全部复位，别让上一个库的状态漏过来。
  useEffect(() => {
    setEntries(null);
    setLoadErr(null);
    setRenaming(false);
    setNameDraft("");
    setPurgeAsk(false);
    setAsking(null);
    setOpen(new Set());
    setKeyQuery("");
    setKeyFilter("all");
    setBatch(null);
    setNotice(null);
    if (wantNewEdit.current) {
      wantNewEdit.current = false;
      setEdit(newEdit());
    } else setEdit(null);
  }, [ns]);

  // 选中的库变了就重读它的键。
  useEffect(() => {
    if (ns === null) return;
    let live = true;
    api.memoryRead(ns).then(
      (got) => {
        if (!live) return;
        setEntries(sortEntries(got));
        setLoadErr(null);
      },
      (e) => live && setLoadErr(msg(e)),
    );
    return () => {
      live = false;
    };
  }, [ns, nonce]);

  const vaults = buildVaults({ namespaces, entries: app.entries, presets: app.presetList, state: app.gui, extraNs });
  const counts = vaultCounts(vaults);
  const shown = filterVaults(vaults, filter, query);
  const vault = ns === null ? null : (vaults.find((v) => v.ns === ns) ?? { ns, name: app.gui.names[ns] ?? ns, hasData: false, mounted: false, procs: [], slots: [], presetIds: [], workdirs: [] });
  useShellDetail(ns !== null);

  const list = entries ?? [];
  const tmps = list.filter((e) => isTmpKey(e.key));
  const shownKeys = filterEntries(list, keyQuery, keyFilter);
  const bytes = viewBytes(list);
  const pct = Math.min(100, Math.round((bytes / MEMORY_VIEW_MAX_BYTES) * 100));
  const near = pct >= 85;
  const filled = Math.min(10, Math.round(pct / 10));

  /** 收起行内批量面板：二次确认也跟着清掉，绝不能留着上一轮的 `purgeAsk`。 */
  const closeBatch = useCallback(() => {
    setBatch(null);
    setPurgeAsk(false);
  }, []);

  const refresh = useCallback(async () => {
    // 重读以后数据可能变了：清空库的二次确认要重新点一遍。
    setPurgeAsk(false);
    setNonce((n) => n + 1);
    loadNs();
  }, [loadNs]);

  /** 发一批 ops，把回复翻成界面上的样子。 @param {any[]} ops */
  const write = async (ops) => {
    const reply = await api.memoryWrite(ops);
    return interpretWrite(reply);
  };

  /** 写失败时的一句话。 @param {ReturnType<typeof interpretWrite>} o @param {string} what */
  const why = (o, what) => {
    if (o.kind === "over") return overText(o.over, o.bytes);
    if (o.kind === "conflict") return `${what}没成功：有一处和别处撞了，整批回滚，什么都没改。`;
    return "服务的回复读不懂。";
  };

  /** 批量动作跑一趟：整批一个事务，成功就重读。 @param {() => any[]} makeOps @param {string} okText */
  const runBatch = async (makeOps, okText) => {
    if (busy || ns === null) return false;
    setBusy(true);
    setNotice(null);
    try {
      const o = await write(makeOps());
      if (o.kind === "ok") {
        closeBatch();
        setNotice({ warn: false, text: okText });
        await refresh();
        return true;
      }
      setNotice({ warn: true, text: why(o, "这批") });
      // 撞了或超限：整批回滚，数据可能变了，二次确认要重新点。
      setPurgeAsk(false);
      await refresh();
    } catch (e) {
      setNotice({ warn: true, text: `没写进去：${msg(e)}` });
    } finally {
      if (alive.current) setBusy(false);
    }
    return false;
  };

  /** 保存正在编辑的那一条。 */
  const saveEdit = async () => {
    if (ns === null || edit === null || busy) return;
    const bad = editError(edit, list);
    if (bad !== null) {
      setNotice({ warn: true, text: bad });
      return;
    }
    setBusy(true);
    try {
      const o = await write([setOp(ns, edit)]);
      if (o.kind === "ok") {
        setEdit(null);
        setNotice(null);
        await refresh();
      } else if (o.kind === "conflict") {
        setEdit(afterConflict(edit, o.current));
        setNotice({ warn: true, text: o.current ? "别处刚改过，已重读。你写的字还在，对照别处现在的值，再决定保存。" : "别处刚把这个键删了，已重读。你写的字还在，保存会把它重建。" });
        await refresh();
      } else setNotice({ warn: true, text: why(o, "保存") });
    } catch (e) {
      setNotice({ warn: true, text: `没写进去：${msg(e)}` });
    } finally {
      if (alive.current) setBusy(false);
    }
  };

  /** @param {Entry} en */
  const removeEntry = async (en) => {
    if (ns === null || busy) return;
    setBusy(true);
    try {
      const o = await write([deleteOp(ns, en)]);
      if (o.kind === "ok") {
        setAsking(null);
        setNotice(null);
        await refresh();
      } else if (o.kind === "conflict") {
        setAsking(null);
        setNotice({ warn: true, text: "别处刚改过这一条，没删。已重读。" });
        await refresh();
      } else setNotice({ warn: true, text: why(o, "删") });
    } catch (e) {
      setNotice({ warn: true, text: `没删掉：${msg(e)}` });
    } finally {
      if (alive.current) setBusy(false);
    }
  };

  /** 复制 / 搬家。 @param {string} target @param {boolean} move */
  const migrate = async (target, move) => {
    if (ns === null) return;
    const ok = await runBatch(() => migrateOps(ns, target, list, move), move ? `搬到了 ${target}：${list.length} 条。预设文件里的库名不变。` : `复制到 ${target}：${list.length} 条。`);
    if (!ok) return;
    if (move) {
      // 显示名和项目槽位跟着库走：新库已经有显示名就不覆盖。
      // 旧库的显示名留着：预设文件里的 `memory` 字段没改，删了会让预设的显示名退回 ID。
      await app.setGui((g) => {
        const names = { ...g.names };
        if (names[target] === undefined && names[ns] !== undefined) names[target] = names[ns];
        return { names, agents: migrateAgents(g.agents, ns, target) };
      });
      // 只有搬家才换本地记着的空库；复制时旧库还在，不动。
      setExtraNs((xs) => xs.map((x) => (x === ns ? target : x)));
      app.toast("运行中进程的快照仍挂旧库，要切换请在进程概况点「改这个会话」；预设文件里的库名也不变");
    } else app.toast(`已复制到 ${target}（${list.length} 条）`);
    closeBatch();
    app.openMemories(target);
  };

  const createVault = () => {
    const v = newNs.trim();
    if (v === "" || !memoryNsOk(v)) {
      setNewErr("库名不能含空格、斜杠、冒号、.. 或控制字符");
      return;
    }
    if (vaults.some((x) => x.ns === v) || namespaces.includes(v)) {
      setNewErr("这个库已经有了");
      return;
    }
    const named = newName.trim();
    setExtraNs([...extraNs, v]);
    if (named !== "") app.setGui((g) => ({ names: { ...g.names, [v]: named } }));
    setFresh(false);
    setNewNs("");
    setNewName("");
    setNewErr("");
    setNotice(null);
    wantNewEdit.current = true;
    app.openMemories(v);
  };

  /** @param {string} value */
  const saveName = (value) => {
    if (ns === null) return;
    const t = value.trim();
    app.setGui((g) => {
      const names = { ...g.names };
      if (t === "") delete names[ns];
      else names[ns] = t;
      return { names };
    });
    setRenaming(false);
  };

  /** @param {string} key */
  const toggleOpen = (key) =>
    setOpen((s) => {
      const n = new Set(s);
      if (n.has(key)) n.delete(key);
      else n.add(key);
      return n;
    });

  const [copied, flash] = useFlash("复制路径");

  /** @param {Edit} e @param {boolean} isNewRow 编辑器是不是列表最上面那条新的 */
  const EntryEditor = (e, isNewRow) => html`<li class="mem-row editing" key=${isNewRow ? "\u0000new" : e.key}>
    <div class="mem-h">
      ${e.isNew
        ? html`<input class="input mono mem-key" aria-label="键" placeholder="键" value=${e.key} ref=${focusOnce} onInput=${(/** @type {any} */ ev) => setEdit({ ...e, key: ev.currentTarget.value })} />`
        : html`<span class="mono mem-k">${e.key}</span>`}
      ${e.base !== null && html`<span class="mono dim mem-v">版本 ${e.base}</span>`}
    </div>
    <input class="input mem-brief-in" aria-label="摘要" placeholder="摘要：一句话说清这个值是什么" value=${e.brief} onInput=${(/** @type {any} */ ev) => setEdit({ ...e, brief: ev.currentTarget.value })} />
    <div class="dnote mono mem-bytes">${utf8Bytes(e.brief)} 字节</div>
    <textarea class="input mono mem-ta" aria-label="值" rows="8" spellcheck="false" placeholder="值" value=${e.draft} ref=${e.isNew && isNewRow ? undefined : focusOnce} onInput=${(/** @type {any} */ ev) => setEdit({ ...e, draft: ev.currentTarget.value })}></textarea>
    <div class="dnote mono mem-bytes">${utf8Bytes(e.draft)} 字节</div>
    ${e.other &&
    ("gone" in e.other
      ? html`<div class="callout warn" role="status">别处把这个键删了。</div>`
      : html`<div class="callout warn" role="status"><div class="mem-other-h">别处现在的值</div><div class="mem-brief">摘要：${e.other.brief === "" ? html`<span class="dim">（无摘要）</span>` : e.other.brief}</div><pre class="mem-pre">${e.other.value}</pre></div>`)}
    <div class="mem-acts">
      <${Pill} size="sm" label="取消" disabled=${busy} onClick=${() => { setEdit(null); setNotice(null); }} />
      <${Pill} size="sm" kind="accent" icon="check" label=${busy ? "写入中" : e.other ? "仍然保存" : "保存"} disabled=${busy || !editDirty(e)} onClick=${saveEdit} />
    </div>
  </li>`;

  return html`<${Fragment}>
    <aside class="alist" aria-label="记忆库列表">
      <div class="alist-top">
        <div class="alist-head">
          <div class="alist-t"><span class="alist-h">记忆库</span><span class="label dim">MEMORIES</span></div>
          <span class="alist-n num">${pad2(counts.all)}</span>
        </div>
        <div class="alist-act">
          <${Pill} size="sm" kind="accent" icon="plus" label="新建库" onClick=${() => setFresh(!fresh)} />
        </div>
        ${fresh && html`<div class="anew" role="group" aria-label="新建记忆库">
          <input class="input mono" type="text" placeholder="库名，例如 proj" value=${newNs} aria-invalid=${newErr !== ""} onInput=${(/** @type {any} */ e) => { setNewNs(e.currentTarget.value); setNewErr(""); }} />
          <input class="input" type="text" placeholder="显示名（可以不填）" value=${newName} onInput=${(/** @type {any} */ e) => setNewName(e.currentTarget.value)} />
          ${newErr !== "" && html`<span class="dnote anew-err">${newErr}</span>`}
          <div class="anew-act">
            <${Pill} size="sm" kind="accent" label="打开" onClick=${createVault} />
            <${Pill} size="sm" label="取消" onClick=${() => { setFresh(false); setNewErr(""); }} />
          </div>
        </div>`}
        <div class="chips" role="group" aria-label="记忆库筛选">
          ${FILTERS.map(([k, label]) => {
            const n = k === "all" ? counts.all : k === "mounted" ? counts.mounted : counts.orphan;
            return html`<button type="button" key=${k} class="chip" aria-pressed=${filter === k} onClick=${() => setFilter(k)}>
              <span class="chip-l">${label}</span><span class="chip-n mono">${n}</span>
            </button>`;
          })}
        </div>
        <div class="asearch">
          <span class="sbox"><${Icon} name="search" size=${13} sw=${2.6} /><input type="search" value=${query} placeholder="搜库名、显示名、目录" aria-label="搜记忆库" onInput=${(/** @type {any} */ e) => setQuery(e.currentTarget.value)} /></span>
        </div>
      </div>
      <ul class="alist-body" aria-label="记忆库">
        ${shown.length === 0 && html`<li class="alist-empty dnote">没有匹配的记忆库。</li>`}
        ${shown.map((v, i) => {
          const sel = v.ns === ns;
          const mounts = v.procs.length + v.slots.length + v.presetIds.length;
          return html`<li key=${v.ns}>
            <button type="button" class=${`arow ${sel ? "sel" : ""} ${v.mounted ? "" : "loose"}`} aria-current=${sel ? "true" : undefined} onClick=${() => app.openMemories(v.ns)}>
              <span class="arow-n num">${pad2(i + 1)}</span>
              <span class="arow-main">
                <span class="arow-h"><b class="arow-name">${v.name}</b><span class="mono arow-id">${v.ns}</span></span>
                <span class="arow-tags">
                  ${v.mounted ? html`<span class="tag">${`${mounts} 处挂载`}</span>` : html`<span class="tag line loose">未挂载</span>`}
                  ${!v.hasData && html`<span class="tag line">空库</span>`}
                </span>
              </span>
            </button>
          </li>`;
        })}
      </ul>
    </aside>
    <div class="apane" aria-label="记忆库详情">
      ${vault === null
        ? html`<${Fragment}>
            <${Plate} tag="记忆库" title="记忆库 MEMORIES" sub="~/.tau/extras/home" back=${() => app.openMemories(null)} />
            <div class="apane-scroll"><div class="apane-body">
              <p class="dnote" style="color:var(--fg)">从左边选一个库，右边能看它的键值、容量和谁在用它。</p>
              <p class="dnote">记忆库是带版本号的键值存储：进程用 memory 工具读写，界面这一页看和改同一份数据。临时记忆的键以 <span class="mono">tmp.</span> 开头。</p>
              ${nsErr !== null && html`<div class="callout warn" role="alert">读不到记忆库列表：${nsErr}</div>`}
            </div></div>
          </${Fragment}>`
        : html`<${Fragment}>
            <${Plate}
              tag=${vault.mounted ? "挂载中" : "未挂载"}
              title=${renaming
                ? html`<input class="input apane-rename" value=${nameDraft} aria-label="显示名" ref=${focusOnce} onInput=${(/** @type {any} */ e) => setNameDraft(e.currentTarget.value)} onKeyDown=${(/** @type {KeyboardEvent} */ ev) => {
                    if (ev.key === "Enter") saveName(nameDraft);
                    else if (ev.key === "Escape") setRenaming(false);
                  }} />`
                : html`<${Fragment}>${vault.name}<button type="button" class="link plate-ren" onClick=${() => { setNameDraft(vault.name); setRenaming(true); }}>改名</button></${Fragment}>`}
              sub=${vault.ns}
              tags=${/** @type {[string, string][]} */ ([
                ["领地", homePath(vault.ns)],
                ["键", entries === null ? "读取中" : `${list.length} 条`],
                ["临时", `${tmps.length} 条`],
              ])}
              back=${() => app.openMemories(null)}
              right=${html`<div class=${`ctx cap ${near ? "warn" : ""}`}>
                <div class="ctx-l"><b>索引容量</b><span class="mono">${`${bytes} / ${MEMORY_VIEW_MAX_BYTES} B`}</span></div>
                <div class="ctx-n"><span class="num ctx-big">${pct}</span><span class="num ctx-pc">%</span></div>
                <div class=${`ctx-bar ${near ? "w" : ""}`} role="img" aria-label=${`索引 ${pct}%`}>${Array.from({ length: 10 }, (_, i) => html`<span key=${i} class=${i < filled ? "f" : ""}></span>`)}</div>
                <div class="mono ctx-m">${near ? "快到 32 KiB 上限了：先删掉不用的键" : "上限 32 KiB，按渲染后的索引算"}</div>
              </div>`}
              actions=${html`<${Fragment}>
                <div class="plate-act-row">
                  <${Pill} size="sm" kind="accent" icon="plus" label="加一条" disabled=${edit !== null} onClick=${() => { setEdit(newEdit()); setNotice(null); }} />
                  <${Pill} size="sm" icon="copy" label="复制 / 搬家" disabled=${list.length === 0} onClick=${() => (batch === "migrate" ? closeBatch() : (setPurgeAsk(false), setBatch("migrate")))} />
                </div>
                <div class="plate-act-row">
                  <${Pill} size="sm" label=${`清 tmp.*${tmps.length > 0 ? `（${tmps.length}）` : ""}`} disabled=${tmps.length === 0} onClick=${() => (batch === "tmp" ? closeBatch() : (setPurgeAsk(false), setBatch("tmp")))} />
                  <${Pill} size="sm" kind="warn" icon="trash" label="清空库" disabled=${list.length === 0} onClick=${() => (batch === "purge" ? closeBatch() : (setPurgeAsk(false), setBatch("purge")))} />
                </div>
              </${Fragment}>`} />
            <div class="apane-scroll"><div class="apane-body">
              <div class="arow-btns">
                <${Pill} size="sm" label=${copied} onClick=${() => copyText(homePath(vault.ns)).then((ok) => flash(ok ? "已复制" : "没复制成"))} />
                <span class="dnote">进程的提示词里挂的是开段时的索引；换段或新开进程才更新。</span>
              </div>
              ${notice && html`<div class=${`callout ${notice.warn ? "warn" : ""}`} role="alert">${notice.text}</div>`}
              ${loadErr !== null && html`<div class="callout warn" role="alert">读不到这个库：${loadErr}</div>`}
              ${batch !== null && html`<div class="abatch" role="group" aria-label="批量操作">
                <div class="abatch-t">
                  <${Icon} name=${batch === "purge" ? "trash" : "copy"} size=${14} sw=${2.6} />
                  <b>${batch === "tmp" ? "清掉临时记忆" : batch === "purge" ? "清空这个库" : "复制 / 搬到另一个库"}</b>
                  <span class="sep"></span>
                  <button type="button" class="link" onClick=${closeBatch}>收起</button>
                </div>
                ${batch === "tmp" &&
                html`<${Fragment}>
                  <p class="dnote">要删 ${tmps.length} 条：<span class="mono">${tmps.slice(0, 8).map((e) => e.key).join("、")}${tmps.length > 8 ? ` 等 ${tmps.length} 个` : ""}</span>。整批一个事务，删了找不回。</p>
                  <div class="abatch-act">
                    <${Pill} size="sm" kind="warn" icon="trash" label=${busy ? "删除中" : `删这 ${tmps.length} 条`} disabled=${busy} onClick=${() => runBatch(() => batchDeleteOps(vault.ns, tmps), `删了 ${tmps.length} 条临时记忆。`)} />
                  </div>
                </${Fragment}>`}
                ${batch === "purge" &&
                html`<${Fragment}>
                  <p class="dnote">这个库一共 ${list.length} 条，全部删掉。整批一个事务，删了找不回；要留就先复制到别的库。</p>
                  <div class="abatch-act">
                    <${Pill} size="sm" kind="warn" icon="trash" label=${busy ? "删除中" : `清空 ${list.length} 条`} disabled=${busy || !purgeAsk} onClick=${() => runBatch(() => batchDeleteOps(vault.ns, list), `清空了：删了 ${list.length} 条。`)} />
                    <${Pill} size="sm" label=${purgeAsk ? "取消确认" : "还要再确认一次"} onClick=${() => setPurgeAsk(!purgeAsk)} />
                  </div>
                  ${!purgeAsk && html`<p class="dnote">点“还要再确认一次”，删除键才亮。</p>`}
                </${Fragment}>`}
                ${batch === "migrate" && html`<${MigrateForm} busy=${busy} has=${list.length} current=${vault.ns} onGo=${migrate} />`}
              </div>`}
              <section class="aref-box" aria-label="谁在用它">
                <div class="aref-h"><span class="kicker">谁在用它</span><span class="label dim">MOUNTS</span><span class="sep"></span><span class="dnote">${vault.mounted ? "" : "没有进程、槽位或预设用它"}</span></div>
                ${vault.mounted
                  ? html`<ul class="aref-list">
                      ${vault.workdirs.map((w) => html`<li key=${`d:${w}`}><span class="tag line">项目</span><button type="button" class="link aref-name" onClick=${() => app.focusProject(pathKey(w))}>${w}</button></li>`)}
                      ${vault.procs.map((e) => html`<li key=${`p:${e.id}`}><${Lamp} phase=${e.self.phase.tag} /><button type="button" class="link aref-name" onClick=${() => app.focusProcess(e.id)}>${e.name} <span class="mono dim">${e.id}</span></button><span class="dnote mono aref-meta">${e.status === "running" ? "在跑" : e.status === "error" ? "出错" : "空闲"}</span></li>`)}
                      ${vault.presetIds.map((id) => html`<li key=${`s:${id}`}><span class="tag line">预设</span><button type="button" class="link aref-name" onClick=${() => app.openPresets({ id })}>${app.gui.names[id] ?? id} <span class="mono dim">${id}</span></button></li>`)}
                    </ul>`
                  : html`<p class="dnote">没有进程挂着它，也没有槽位或预设默认指向它。这个库现在没人读写：要留就复制走，不要就清空。</p>`}
              </section>
              <section class="akeys" aria-label="键值">
                <div class="akeys-h">
                  <span class="kicker">键值</span><span class="label dim">ENTRIES</span>
                  <span class="chips" role="group" aria-label="键的筛选">
                    ${ENTRY_FILTERS.map(([k, label]) => html`<button type="button" key=${k} class="chip" aria-pressed=${keyFilter === k} onClick=${() => setKeyFilter(k)}><span class="chip-l">${label}</span><span class="chip-n mono">${filterEntries(list, "", k).length}</span></button>`)}
                  </span>
                  <span class="sep"></span>
                  <span class="sbox akeys-search"><${Icon} name="search" size=${13} sw=${2.6} /><input type="search" value=${keyQuery} placeholder="搜键、摘要、值" aria-label="搜键值" onInput=${(/** @type {any} */ e) => setKeyQuery(e.currentTarget.value)} /></span>
                  <${Pill} size="sm" label="刷新" onClick=${() => void refresh()} />
                </div>
                ${entries === null && loadErr === null && html`<p class="dnote">读取中…</p>`}
                ${entries !== null && list.length === 0 && edit === null && html`<p class="dnote">这个库里还没有键。点“加一条”写第一条。</p>`}
                <ul class="mem-list" aria-label="记忆的键值">
                  ${edit && (edit.isNew || !list.some((en) => en.key === edit.key)) && EntryEditor(edit, true)}
                  ${shownKeys.map((en) => {
                    if (edit && !edit.isNew && edit.key === en.key) return EntryEditor(edit, false);
                    const long = isLong(en.value);
                    const expanded = open.has(en.key);
                    const ask = asking === en.key;
                    return html`<li class=${`mem-row ${ask ? "asking" : ""}`} key=${en.key}>
                      <div class="mem-h">
                        <span class="mono mem-k">${en.key}</span>
                        <span class="mono dim mem-v">更新 ${dayOf(en.updated)}</span>
                        <span class="mono dim mem-v">${`${utf8Bytes(en.value)} 字节`}</span>
                        <span class="mono dim mem-v">版本 ${en.version}</span>
                      </div>
                      ${en.brief === "" ? html`<div class="mem-brief dim">（无摘要）</div>` : html`<div class="mem-brief">${en.brief}</div>`}
                      ${long && !expanded ? html`<div class="mem-fold">${preview(en.value)}<span class="dim"> …共 ${utf8Bytes(en.value)} 字节</span></div>` : html`<pre class="mem-pre">${en.value === "" ? "（空）" : en.value}</pre>`}
                      ${ask
                        ? html`<div class="mem-ask" role="alert"><span>删掉“${en.key}”？删了找不回。</span><${Pill} size="sm" label="取消" disabled=${busy} onClick=${() => setAsking(null)} /><${Pill} size="sm" kind="warn" icon="trash" label=${busy ? "删除中" : "删掉"} disabled=${busy} onClick=${() => removeEntry(en)} /></div>`
                        : html`<div class="mem-links">
                            ${long && html`<button type="button" class="link" aria-expanded=${expanded} onClick=${() => toggleOpen(en.key)}>${expanded ? "折起" : "看全文"}</button>`}
                            <button type="button" class="link" disabled=${edit !== null || busy} onClick=${() => { setEdit(editOf(en)); setNotice(null); }}>改</button>
                            <button type="button" class="link" disabled=${edit !== null || busy} onClick=${() => { setAsking(en.key); setNotice(null); }}>删</button>
                          </div>`}
                    </li>`;
                  })}
                </ul>
              </section>
            </div></div>
          </${Fragment}>`}
    </div>
  </${Fragment}>`;
}

/**
 * 复制 / 搬家的小面板：目标库名 + 搬家开关。目标库不能是当前这个，也不能有空格、斜杠、冒号、`..`。
 * @param {{ busy: boolean, has: number, current: string, onGo: (target: string, move: boolean) => void }} p
 */
function MigrateForm({ busy, has, current, onGo }) {
  const [target, setTarget] = useState("");
  const [move, setMove] = useState(false);
  const t = target.trim();
  const bad = t === "" ? "" : !memoryNsOk(t) ? "库名不能含空格、斜杠、冒号、.. 或控制字符" : t === current ? "要搬到别的库：不能是这个库" : "";
  const can = t !== "" && bad === "" && has > 0 && !busy;
  return html`<${Fragment}>
    <p class="dnote">${move ? `搬到别的库：${has} 条复制过去，再把旧库的删掉。新库已经有同名键就整批回滚。` : `复制到别的库：${has} 条原样复制过去，这个库不动。新库已经有同名键就整批回滚。`}</p>
    <div class="abatch-row">
      <input class="input mono" type="text" placeholder="目标库名，例如 proj-2" value=${target} aria-invalid=${bad !== ""} onInput=${(/** @type {any} */ e) => setTarget(e.currentTarget.value)} />
      <label class="abatch-check"><input type="checkbox" checked=${move} onChange=${(/** @type {any} */ e) => setMove(e.currentTarget.checked)} />搬家（同时删旧库并更新显示名和项目槽位）</label>
    </div>
    ${bad !== "" && html`<span class="dnote abatch-err">${bad}</span>`}
    <div class="abatch-act">
      <${Pill} size="sm" kind="accent" icon="arrow" label=${busy ? "执行中" : move ? "搬过去" : "复制过去"} disabled=${!can} onClick=${() => onGo(t, move)} />
    </div>
  </${Fragment}>`;
}
