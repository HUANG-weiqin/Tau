// @ts-check
// 地址栏的路由：读 # 里的参数、算 # 该写什么。纯函数，不碰 location 和 history。

export const ASSET_VIEWS = /** @type {const} */ (["presets", "memories", "tools"]);
export const TOOL_SECS = /** @type {const} */ (["installed", "library", "mcp"]);

/** @typedef {typeof ASSET_VIEWS[number]} AssetView */
/** @typedef {typeof TOOL_SECS[number]} ToolSec */

/**
 * # 里有的一切。`view` 是打开的资产页（预设、记忆库、工具），没有就是 null。
 * `proc`、`proj` 是聚焦的进程和项目；`id`、`isNew`、`ns`、`sec` 是资产页里的选中项；`dlg` 是开着的弹窗。
 * @typedef {{
 *   proc: string | null, proj: string | null, view: AssetView | null,
 *   id: string | null, isNew: boolean, ns: string | null, sec: ToolSec | null, dlg: string | null,
 * }} HashRoute
 */

/** @param {string | null} v @returns {v is AssetView} */
function isView(v) {
  return v === "presets" || v === "memories" || v === "tools";
}

/** @param {string | null} v @returns {v is ToolSec} */
function isSec(v) {
  return v === "installed" || v === "library" || v === "mcp";
}

/** 空串当没有。 @param {string | null} v @returns {string | null} */
function nonEmpty(v) {
  return v === null || v === "" ? null : v;
}

/**
 * 读 `#`。不认识的 `view`、`sec` 当没有；`#dlg=tools`、`#dlg=newpreset` 这样的老链接转成对应的资产页；`#chief` 还是总管弹窗。
 * @param {string} hash 例如 `location.hash`
 * @returns {HashRoute}
 */
export function parseHash(hash) {
  const raw = hash.replace(/^#/, "");
  const q = new URLSearchParams(raw);
  const viewRaw = q.get("view");
  let view = isView(viewRaw) ? viewRaw : null;
  const dlgRaw = q.get("dlg");
  let dlg = nonEmpty(dlgRaw) ?? (raw === "chief" ? "chief" : null);
  // 老链接：工具、新预设原来是弹窗，现在都是一页。
  let isNew = q.get("new") === "1";
  if (view === null && dlg === "tools") {
    view = "tools";
    dlg = null;
  } else if (view === null && dlg === "newpreset") {
    view = "presets";
    isNew = true;
    dlg = null;
  }
  const secRaw = q.get("sec");
  return {
    proc: nonEmpty(q.get("p")),
    proj: nonEmpty(q.get("proj")),
    view,
    id: nonEmpty(q.get("id")),
    isNew,
    ns: nonEmpty(q.get("ns")),
    sec: isSec(secRaw) ? secRaw : null,
    dlg,
  };
}

/**
 * 资产页里选中的是什么。`id` 是预设 ID，`ns` 是记忆库名，`sec` 是工具页的分段。
 * @typedef {{ kind: AssetView, id?: string | null, isNew?: boolean, ns?: string | null, sec?: ToolSec | null }} ViewSpec
 */

/**
 * 地址栏该写什么。空串表示回到没有 `#` 的地址。
 * 开着资产页时只写这一页自己的参数，不带进程和项目：链接干净，能直接贴给别人。
 * 没开资产页时和原来的写法一样：`p` 优先，其次 `proj`，加上能写进 `#` 的弹窗。
 * @param {{
 *   route: { proc: string | null, proj: string | null },
 *   view: ViewSpec | null,
 *   dialog: { name: string, props?: any } | null,
 *   hashDialogs: readonly string[],
 * }} o
 * @returns {string}
 */
export function formatHash(o) {
  const q = new URLSearchParams();
  const dlg = o.dialog !== null && o.hashDialogs.includes(o.dialog.name) ? o.dialog.name : null;
  if (o.view !== null) {
    q.set("view", o.view.kind);
    if (o.view.kind === "presets") {
      if (o.view.isNew === true) q.set("new", "1");
      else if (o.view.id) q.set("id", o.view.id);
    } else if (o.view.kind === "memories") {
      if (o.view.ns) q.set("ns", o.view.ns);
    } else if (o.view.sec) {
      q.set("sec", o.view.sec);
    }
    if (dlg !== null) q.set("dlg", dlg);
  } else {
    if (o.route.proc) q.set("p", o.route.proc);
    else if (o.route.proj) q.set("proj", o.route.proj);
    if (dlg !== null) q.set("dlg", dlg);
    // 记忆弹窗要知道开的是哪个库，写在 ns 里。
    if (o.dialog && o.dialog.name === "memory" && o.dialog.props?.ns) q.set("ns", o.dialog.props.ns);
  }
  const s = q.toString();
  return s === "" ? "" : `#${s}`;
}
