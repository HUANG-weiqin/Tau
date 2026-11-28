// 工具定义页：左栏三节切换 + 常驻的 MCP 中转状态卡，右栏暗面工台画那一节（01 已装、02 工具库、03 MCP）。
// 读数和两个小节（useToolsData、ToolsInstalled、ToolsLibrary）也在这个文件里：工具定义只有这一处入口。
import { html, Pill, Plate, Fragment, useState, useEffect, useRef } from "./common.js";
import * as api from "../api.js";
import { McpSection } from "./mcp.js";
import { groupByServer, idleText } from "../lib/mcp.js";

/** @typedef {"installed" | "library" | "mcp"} ToolSec */

const SECS = /** @type {const} */ ([
  ["installed", "01", "已装的定义", "INSTALLED"],
  ["library", "02", "工具库", "LIBRARY"],
  ["mcp", "03", "MCP", "SERVERS"],
]);

/** @param {unknown} e */
const msg = (e) => (e instanceof Error ? e.message : String(e));

/**
 * 中转的状态卡：左栏底部常驻，手动刷新。桥只查，不拉起。
 */
function RelayCard() {
  const [status, setStatus] = useState(/** @type {any} */ (null));
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  // 卸载以后请求才回来：不再 setState。
  const alive = useRef(true);
  useEffect(
    () => () => {
      alive.current = false;
    },
    [],
  );
  const read = () => {
    setBusy(true);
    api.mcpStatus().then(
      (r) => {
        if (!alive.current) return;
        setStatus(r);
        setErr("");
        setBusy(false);
      },
      (e) => {
        if (!alive.current) return;
        setErr(msg(e));
        setBusy(false);
      },
    );
  };
  useEffect(() => void read(), []);
  const instances = status?.instances ?? [];
  return html`<section class="arel" aria-label="MCP 中转状态">
    <div class="arel-h">
      <span class="kicker">MCP 中转</span>
      <span class=${`dot ${status?.running === true ? "on" : ""}`} aria-hidden="true"></span>
      <span class="sep"></span>
      <button type="button" class="link" disabled=${busy} onClick=${read}>${busy ? "刷新中" : "刷新"}</button>
    </div>
    ${err !== ""
      ? html`<span class="dnote mono arel-t">${err}</span>`
      : status === null
        ? html`<span class="dnote arel-t">正在看…</span>`
        : status.running !== true
          ? html`<span class="dnote arel-t">没在跑。第一次调用 MCP 工具时自动起来。</span>`
          : html`<span class="dnote arel-t">在跑（PID ${status.pid}），${instances.length} 个实例${instances.length === 0 ? "" : "："}</span>
              ${instances.map(
                (/** @type {any} */ i, /** @type {number} */ n) =>
                  html`<span class="dnote mono arel-i" key=${n}>${i.process} · ${i.server} · 空闲 ${idleText(i.idleMs)}${i.busy > 0 ? ` · ${i.busy} 个在跑` : ""}${i.dead === true ? " · 已退出" : ""}</span>`,
              )}`}
  </section>`;
}

/**
 * 工具定义页。
 * @param {{ app: import("../app.js").App }} p
 */
export function ToolsPage({ app }) {
  const t = useToolsData(app);
  const sec = /** @type {ToolSec} */ (app.assetView?.sec ?? "installed");
  const installedN = t.data === null ? 0 : t.installed.length;
  const libraryN = t.data === null ? 0 : t.library.length;
  // “01 已装的定义”数的是行（MCP 一个服务器算一行），和顶部总数一个口径。
  const countOf = (/** @type {ToolSec} */ k) => (k === "installed" ? t.rows : k === "library" ? libraryN : t.mcpGroups.length);
  const section = SECS.find(([k]) => k === sec) ?? SECS[0];

  return html`<${Fragment}>
    <aside class="alist tools" aria-label="工具定义分节">
      <div class="alist-top">
        <div class="alist-head">
          <div class="alist-t"><span class="alist-h">工具定义</span><span class="label dim">TOOLS</span></div>
          <span class="alist-n num">${String(t.rows).padStart(2, "0")}</span>
        </div>
        <div class="asecs" role="group" aria-label="分节">
          ${SECS.map(([k, n, label, en]) => html`<button type="button" key=${k} class="asec" aria-current=${sec === k ? "page" : undefined} onClick=${() => app.openTools(k)}>
            <span class="num asec-n">${n}</span>
            <span class="asec-t"><b>${label}</b><span class="label dim">${en}</span></span>
            <span class="mono asec-c">${countOf(k)}</span>
          </button>`)}
        </div>
      </div>
      <div class="alist-foot">
        <${RelayCard} />
        <p class="dnote alist-note">定义装在 <span class="mono">~/.tau/tools/</span>。会话出生时读进快照：新会话用新的，已有会话在“改这个会话”里重读，换段时生效。</p>
      </div>
    </aside>
    <div class="apane tools" aria-label="工具定义详情">
      <${Plate}
        tag="工具定义"
        title=${`${section[2]}`}
        sub=${section[3]}
        tags=${/** @type {[string, string][]} */ ([
          ["目录", "~/.tau/tools"],
          ["已装", `${installedN} 个定义${t.mcpGroups.length > 0 ? `（${t.mcpGroups.length} 个 MCP 服务器）` : ""}`],
          ["工具库", `${libraryN} 个`],
        ])}
        actions=${html`<${Fragment}>
          <div class="plate-act-row"><${Pill} size="sm" label="重新读取" icon="arrow" onClick=${() => void t.refresh()} /></div>
        </${Fragment}>`} />
      <div class="apane-scroll"><div class="apane-body">
        ${t.err !== "" && html`<div class="callout warn" role="alert">读不到工具定义：${t.err}</div>`}
        ${sec === "installed" && html`<${ToolsInstalled} app=${app} t=${t} />`}
        ${sec === "library" && html`<${ToolsLibrary} app=${app} t=${t} />`}
        ${sec === "mcp" && html`<${McpSection} app=${app} installed=${t.installed} onChanged=${t.refresh} hideRelay />`}
        <p class="dnote">要用哪个定义，在预设的工具里勾选。MCP 生成的定义不逐个列：一个服务器一个开关。</p>
      </div></div>
    </div>
  </${Fragment}>`;
}

// 工具定义：读数、01 已装的定义、02 工具库。全页工台（本文件）用的就是这一份逻辑和这一套卡。
// 删和覆盖都在行里二次确认。工具定义的内容在会话出生时读进快照：新出生的会话用新的，已有的会话在“改这个会话”里重读。
// 01 里 MCP 生成的定义不逐个列：一个服务器一行，默认折着，删是整个服务器一起删。

/** @typedef {{ name: string, description?: string, params?: string[], timeout?: number, output?: string, command?: string, error?: string, usedBy: string[], mcp?: { server: string, tool: string } }} Installed */
/** @typedef {{ name: string, description: string, params: string[], timeout: number, output: string, command: string, status: "none" | "installed" | "differs" }} Library */

const STATUS = { none: ["line", "未安装"], installed: ["acc", "已安装"], differs: ["warn", "和库里不同"] };

/** 一行的头：名字和几个小标记。 @param {{ name: string, children?: any }} p */
function Head({ name, children }) {
  return html`<div class="td-h"><b class="mono">${name}</b>${children}</div>`;
}

/**
 * 工具定义的读数和动作：已装的定义、工具库、装/删/覆盖，以及等确认的那一个是哪个。
 * 全页工台只挂一份，切换分节时不重读。
 * @param {import("../app.js").App} app
 */
export function useToolsData(app) {
  const [data, setData] = useState(/** @type {{ installed: Installed[], library: Library[] } | null} */ (null));
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  /** 等着确认的动作：删一个定义、删一个 MCP 服务器、覆盖库里的定义。 */
  const [ask, setAsk] = useState(/** @type {{ kind: "remove" | "replace", name: string } | { kind: "removeServer", server: string, names: string[] } | null} */ (null));
  /** 点开看了工具名的 MCP 服务器。默认折着。 */
  const [openSrv, setOpenSrv] = useState(/** @type {string[]} */ ([]));
  const alive = useRef(true);
  useEffect(
    () => () => {
      alive.current = false;
    },
    [],
  );

  const load = async () => {
    try {
      const r = await api.tools();
      if (alive.current) {
        setData({ installed: r.installed ?? [], library: r.library ?? [] });
        setErr("");
      }
    } catch (e) {
      if (alive.current) setErr(msg(e));
    }
  };
  useEffect(() => void load(), []);

  /** 装完、删完以后：重读这一页，再让全页的工具标签重读 `/api/tools`。 */
  const refresh = async () => {
    await load();
    await app.reloadDefs();
  };

  /** @param {() => Promise<unknown>} f */
  const act = async (f) => {
    setBusy(true);
    setAsk(null);
    try {
      await f();
      setErr("");
    } catch (e) {
      if (alive.current) setErr(msg(e));
    }
    await refresh();
    if (alive.current) setBusy(false);
  };

  const installed = data?.installed ?? [];
  const library = data?.library ?? [];
  // MCP 生成的定义按服务器折成一行；别的（库里的、手写的）一行一个。
  const { groups: mcpGroups, others } = groupByServer(installed);
  /** 一个服务器算一个，不数它的定义。 */
  const rows = mcpGroups.length + others.length;
  return { data, err, busy, act, refresh, ask, setAsk, openSrv, setOpenSrv, installed, library, mcpGroups, others, rows };
}

/** @typedef {ReturnType<typeof useToolsData>} ToolsData */

/**
 * 01 已装的定义：MCP 服务器折成一行，其余一行一个。删除前在行里确认；被预设用到的不能删。
 * @param {{ app: import("../app.js").App, t: ToolsData }} p
 */
export function ToolsInstalled({ app, t }) {
  const { installed, mcpGroups, others, ask, setAsk, busy, act, openSrv, setOpenSrv } = t;
  /** 一个定义一行的动作：删除的确认。 @param {Installed} def */
  const defAct = (def) =>
    html`${ask !== null && ask.kind === "remove" && ask.name === def.name
      ? html`<div class="td-ask"><span>删了找不回。</span><span class="row2"><${Pill} size="sm" kind="warn" label="删除" disabled=${busy} onClick=${() => act(() => api.removeTool(def.name))} /><${Pill} size="sm" label="取消" onClick=${() => setAsk(null)} /></span></div>`
      : def.usedBy.length > 0
        ? html`<span class="dnote">有预设在用，不能删</span>`
        : html`<button type="button" class="link" disabled=${busy} onClick=${() => setAsk({ kind: "remove", name: def.name })}>删除</button>`}`;
  /**
   * 一个 MCP 服务器一行：名字、MCP 标签、几个工具、几个预设在用（用到它的预设取并集），点开看工具名。
   * 删是整个服务器一起删；有任何一个定义被预设用到就不给删。
   * @param {{ server: string, defs: Installed[] }} g
   */
  const serverRow = (g) => {
    const used = [...new Set(g.defs.flatMap((d) => d.usedBy))];
    const open = openSrv.includes(g.server);
    const names = g.defs.map((d) => d.name);
    const asking = ask !== null && ask.kind === "removeServer" && ask.server === g.server;
    return html`<li class=${`td-row ${used.length > 0 ? "used" : ""}`} key=${`mcp:${g.server}`}>
      <div class="td-main">
        <${Head} name=${g.server}>
          <span class="tag acc">MCP</span>
          <span class="tag line">${g.defs.length} 个工具</span>
          ${used.length > 0 && html`<span class="tag acc" title=${`预设：${used.join("、")}`}>${used.length} 个预设在用</span>`}
          <button type="button" class="link" aria-expanded=${open} onClick=${() => setOpenSrv(open ? openSrv.filter((x) => x !== g.server) : [...openSrv, g.server])}>${open ? "收起工具名" : "工具名"}</button>
        </${Head}>
        ${open && html`<div class="td-m mono">${names.join("、")}</div>`}
        ${used.length > 0 && html`<div class="td-m">用到它的预设：${used.join("、")}</div>`}
      </div>
      <div class="td-act">
        ${asking
          ? html`<div class="td-ask"><span>删掉这个服务器的 ${g.defs.length} 个定义，删了找不回。</span><span class="row2"><${Pill} size="sm" kind="warn" label="删除" disabled=${busy} onClick=${() => act(async () => { for (const n of names) await api.removeTool(n); })} /><${Pill} size="sm" label="取消" onClick=${() => setAsk(null)} /></span></div>`
          : used.length > 0
            ? html`<span class="dnote">有预设在用，不能删</span>`
            : html`<button type="button" class="link" disabled=${busy} onClick=${() => setAsk({ kind: "removeServer", server: g.server, names })}>删除</button>`}
      </div>
    </li>`;
  };
  /** 一个不是 MCP 的定义一行。 @param {Installed} def */
  const defRow = (def) => html`<li class=${`td-row ${def.error !== undefined ? "bad" : def.usedBy.length > 0 ? "used" : ""}`} key=${def.name}>
      <div class="td-main">
        <${Head} name=${def.name}>
          ${def.error !== undefined && html`<span class="tag warn">读不出</span>`}
          ${def.timeout !== undefined && html`<span class="tag line">${def.timeout} 秒</span>`}
          ${def.output !== undefined && html`<span class="tag line">${def.output}</span>`}
          ${def.usedBy.length > 0 && html`<span class="tag acc" title=${`预设：${def.usedBy.join("、")}`}>${def.usedBy.length} 个预设在用</span>`}
        </${Head}>
        <p class=${`td-d ${def.error !== undefined ? "bad" : ""}`}>${def.error ?? (def.description === "" ? "（没有说明）" : def.description)}</p>
        ${def.params !== undefined && def.params.length > 0 && html`<div class="td-m mono">参数：${def.params.join("、")}</div>`}
        ${def.command !== undefined && html`<div class="td-m mono" title=${def.command}>${def.command.length > 140 ? `${def.command.slice(0, 140)}…` : def.command}</div>`}
        ${def.usedBy.length > 0 && html`<div class="td-m">用到它的预设：${def.usedBy.join("、")}</div>`}
      </div>
      <div class="td-act">${defAct(def)}</div>
    </li>`;

  if (t.data === null) return html`<p class="dnote">${t.err !== "" ? "" : "正在读…"}</p>`;
  if (installed.length === 0) return html`<p class="dnote">tools 目录里还没有工具定义。从“02 工具库”装，或者在项目的 MCP 里装。</p>`;
  return html`<ul class="td-list wide" aria-label="已装的工具定义">
    ${mcpGroups.map(serverRow)}
    ${others.map(defRow)}
  </ul>`;
}

/**
 * 02 工具库：装、更新（覆盖前确认）。
 * @param {{ app: import("../app.js").App, t: ToolsData }} p
 */
export function ToolsLibrary({ app, t }) {
  const { library, ask, setAsk, busy, act } = t;
  if (t.data === null) return html`<p class="dnote">正在读…</p>`;
  if (library.length === 0) return html`<p class="dnote">工具库是空的。</p>`;
  return html`<ul class="td-list wide" aria-label="工具库">
    ${library.map((def) => {
      const [tone, label] = STATUS[def.status];
      return html`<li class=${`td-row ${def.status}`} key=${def.name}>
        <div class="td-main">
          <${Head} name=${def.name}>
            <span class=${`tag ${tone}`}>${label}</span>
            <span class="tag line">${def.timeout} 秒</span>
          </${Head}>
          <p class="td-d">${def.description}</p>
          <div class="td-m mono">参数：${def.params.join("、")}</div>
        </div>
        <div class="td-act">
          ${def.status === "none"
            ? html`<${Pill} size="sm" kind="accent" label="安装" disabled=${busy} onClick=${() => act(() => api.installTool(def.name))} />`
            : def.status === "differs"
              ? ask?.kind === "replace" && ask.name === def.name
                ? html`<div class="td-ask"><span>覆盖 ${def.name}.json，里面改过的内容会丢。</span><span class="row2"><${Pill} size="sm" kind="warn" label="覆盖" disabled=${busy} onClick=${() => act(() => api.installTool(def.name, true))} /><${Pill} size="sm" label="取消" onClick=${() => setAsk(null)} /></span></div>`
                : html`<${Pill} size="sm" label="更新" disabled=${busy} onClick=${() => setAsk({ kind: "replace", name: def.name })} />`
              : html`<span class="dnote">已是库里的样子</span>`}
        </div>
      </li>`;
    })}
  </ul>`;
}
