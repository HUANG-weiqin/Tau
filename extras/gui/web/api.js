// 页面和桥之间的请求。所有接口都是 POST；线协议的回复是一行一个 JSON。

/** 桥回的错误：带中文原因。 */
export class ApiError extends Error {
  /** 桥回的 HTTP 状态；没连上时没有。 @type {number | undefined} */
  status;
}

/**
 * @param {string} path
 * @param {unknown} body
 * @returns {Promise<any>}
 */
export async function post(path, body = {}) {
  let res;
  try {
    res = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  } catch {
    throw new ApiError("连不上桥");
  }
  const text = await res.text();
  /** @type {any} */
  let json = null;
  try {
    json = text === "" ? {} : JSON.parse(text);
  } catch {
    // 不是 JSON，当没有内容。
  }
  if (!res.ok) throw Object.assign(new ApiError(json && typeof json.error === "string" ? json.error : `请求失败（${res.status}）`), { status: res.status });
  return json ?? {};
}

/**
 * 发一条线协议请求，逐行读回复。`onReply` 返回 true 就断开（例如拿到回执）。
 * 返回时连接已经结束。`signal` 中止也算结束，不抛错。
 * @param {Record<string, unknown>} request
 * @param {(reply: any) => boolean | void} onReply
 * @param {AbortSignal} [signal]
 * @returns {Promise<void>}
 */
export async function tauStream(request, onReply, signal) {
  const ctl = new AbortController();
  const stop = () => ctl.abort();
  signal?.addEventListener("abort", stop);
  try {
    let res;
    try {
      res = await fetch("/api/tau", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(request), signal: ctl.signal });
    } catch (e) {
      if (ctl.signal.aborted) return;
      throw new ApiError("连不上桥");
    }
    if (!res.ok || !res.body) {
      let msg = `请求失败（${res.status}）`;
      try {
        const j = await res.json();
        if (j && typeof j.error === "string") msg = j.error;
      } catch {
        // 用默认原因。
      }
      throw new ApiError(msg);
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    for (;;) {
      let chunk;
      try {
        chunk = await reader.read();
      } catch (e) {
        if (ctl.signal.aborted) return;
        throw new ApiError("连接断了");
      }
      if (chunk.done) break;
      buf += dec.decode(chunk.value, { stream: true });
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line === "") continue;
        let reply;
        try {
          reply = JSON.parse(line);
        } catch {
          continue;
        }
        if (onReply(reply) === true) {
          ctl.abort();
          return;
        }
      }
    }
  } finally {
    signal?.removeEventListener("abort", stop);
  }
}

const TERMINAL = new Set(["ps", "inspected", "swept", "blob", "memory", "namespaces", "memory_written", "memory_rejected", "error"]);

/**
 * 发一条请求，收齐回复，收到结束行就断开。
 * @param {Record<string, unknown>} request
 * @returns {Promise<any[]>}
 */
export async function tauAll(request) {
  /** @type {any[]} */
  const out = [];
  await tauStream(request, (r) => {
    out.push(r);
    // 收到结束行就断开，不等管道关闭。这些行服务发完就 end()，不会作为中间行出现（src/server/serve.ts）。
    return TERMINAL.has(r.type);
  });
  const err = out.find((r) => r.type === "error");
  if (err) throw new ApiError(err.message);
  return out;
}

/**
 * 发一条命令（start、send、fork、stop 等），拿到回执就断开。回执是 { type: "receipt", process }。
 * stop、remove、prune 等的回执也一样；sweep 的回执是 `swept`，reconfigure 的是 `reconfigured`（带 `pending`）。出错抛错。
 * @param {Record<string, unknown>} request
 * @returns {Promise<{ process?: string, pending?: boolean }>}
 */
export async function tauCommand(request) {
  /** @type {any} */
  let receipt = null;
  /** @type {any} */
  let error = null;
  await tauStream(request, (r) => {
    if (r.type === "receipt" || r.type === "swept" || r.type === "reconfigured") {
      receipt = r;
      return true;
    }
    if (r.type === "error") {
      error = r;
      return true;
    }
    return false;
  });
  if (error) throw new ApiError(error.message);
  if (!receipt) throw new ApiError("服务没有回执");
  return receipt;
}

/**
 * 改一个进程的会话快照（D71）。`body` 是 `{ fields }` 或 `{ revert: true }`。回执的 `pending` 是处理以后这个进程有没有待换配置。
 * 出错（服务回 `error`）抛错，什么都没改，所以调用方不用回滚。
 * @param {string} process
 * @param {{ fields: Record<string, unknown> } | { revert: true }} body
 * @returns {Promise<{ pending: boolean }>}
 */
export async function reconfigure(process, body) {
  const r = await tauCommand({ op: "reconfigure", process, ...body });
  if (typeof r.pending !== "boolean") throw new ApiError("服务没有回 reconfigure 的回执");
  return { pending: r.pending };
}

/**
 * 读一个进程的原样记录（`inspect`）：会话快照 `preset`、待换配置 `next`、`limits`。没有这个进程时服务回 `error`，抛错。
 * @param {string} process
 * @returns {Promise<any>} `type: "process"` 那一行
 */
export async function inspect(process) {
  const rs = await tauAll({ op: "inspect", process });
  const r = rs.find((x) => x.type === "process");
  if (!r) throw new ApiError("服务没有回这个进程的记录");
  return r;
}

export const presets = () => post("/api/presets", {}).then((r) => /** @type {any[]} */ (r.presets ?? []));
export const createPreset = (/** @type {any} */ p) => post("/api/presets/create", p);
export const updatePreset = (/** @type {Record<string, unknown>} */ p) => post("/api/presets/update", p).then((r) => /** @type {any} */ (r.preset));
export const models = () => post("/api/models", {});
export const deletePreset = (/** @type {string} */ id) => post("/api/presets/delete", { id });
export const getState = () => post("/api/state", {}).then((r) => r.state ?? {});
export const setState = (/** @type {Record<string, unknown>} */ set) => post("/api/state", { set }).then((r) => r.state ?? {});
export const git = (/** @type {string} */ workdir, /** @type {string} */ what, /** @type {string} [file] */ file) => post("/api/git", { workdir, what, ...(file !== undefined ? { file } : {}) });
/**
 * 一个进程的任务（D117）：只看磁盘，按任务号，最多最近 200 个。`createdAt` 是进程的创建时刻，`lib/jobs.js` 的 `jobsCreatedAt` 从投影算。
 * @param {string} process
 * @param {number} createdAt
 * @returns {Promise<{ n: number, size: number, mtime: number, exit: number | null }[]>}
 */
export const jobList = (process, createdAt) => post("/api/job/list", { process, createdAt }).then((r) => r.jobs ?? []);
/**
 * 读任务输出的一段，按字节偏移：`offset` 省略是从头，负数是从末尾往前这么多字节；`limit` 最多 256 KiB。
 * 回的 `offset` 和 `next` 是 `data` 实际的起止字节，拿 `next` 续读，拿 `offset` 往回翻；`data` 不含被切坏的字符。
 * @param {string} process
 * @param {number} createdAt
 * @param {number} n
 * @param {{ offset?: number, limit?: number }} [range]
 * @returns {Promise<{ data: string, offset: number, next: number, size: number, exit: number | null }>}
 */
export const jobRead = (process, createdAt, n, range = {}) => post("/api/job/read", { process, createdAt, n, ...range });
/**
 * 要求结束一个任务。走转发通道的 `job_stop`，回执就是成功；任务不在记录里服务什么都不做。死讯作为通知回到进程。
 * @param {string} process
 * @param {number} job
 */
export const jobStop = (process, job) => tauCommand({ op: "job_stop", process, job });
/** 已装的工具定义和工具库（含安装状态）。 */
export const tools = () => post("/api/tools", {});
export const installTool = (/** @type {string} */ name, /** @type {boolean} */ replace = false) => post("/api/tools/install", { name, ...(replace ? { replace } : {}) });
export const removeTool = (/** @type {string} */ name) => post("/api/tools/remove", { name });
export const pickFolder =() => post("/api/pick-folder", {}).then((r) => /** @type {string | null} */ (r.path ?? null));

/** MCP：项目里的服务器、一个服务器上的工具（生成的，不写盘）、装选中的、中转的状态。 */
export const mcpServers = (/** @type {string} */ workdir) => post("/api/mcp/servers", { workdir });
export const mcpTools = (/** @type {string} */ workdir, /** @type {string} */ server) => post("/api/mcp/tools", { workdir, server });
export const mcpInstall = (/** @type {string} */ workdir, /** @type {string} */ server, /** @type {string[]} */ tools) => post("/api/mcp/install", { workdir, server, tools });
/** relay 的状态。桥只查，不拉起。 */
export const mcpStatus = () => post("/api/mcp/status", {});

/** 填或换一家供应商的 api_key。成功回 { ok, key: KeyStatus }；key 只进这一个请求，不回显。 */
export const setKey = (/** @type {string} */ provider, /** @type {string} */ key) => post("/api/keys/set", { provider, key });
/** 清掉一家供应商的 api_key。成功回 { ok, key: KeyStatus }。 */
export const clearKey = (/** @type {string} */ provider) => post("/api/keys/clear", { provider });

/** @type {Map<string, Promise<string | null>>} */
const blobs = new Map();
/**
 * 一张图片的 data URL。同一张只取一次。
 * @param {string} hash
 * @returns {Promise<string | null>}
 */
export function blobUrl(hash) {
  let p = blobs.get(hash);
  if (!p) {
    p = tauAll({ op: "blob", hash })
      .then((rs) => {
        const b = rs.find((r) => r.type === "blob");
        return b ? `data:${b.mimeType};base64,${b.data}` : null;
      })
      .catch(() => null);
    blobs.set(hash, p);
  }
  return p;
}

/**
 * 读一个 ns 的记忆，按键的字节序。`ns` 过预设 ID 的检查，没有键就是空数组。
 * @param {string} ns
 * @returns {Promise<{ key: string, value: string, brief: string, updated: number, version: number }[]>}
 */
export async function memoryRead(ns) {
  const rs = await tauAll({ op: "memory", ns });
  const r = rs.find((x) => x.type === "memory");
  if (!r) throw new ApiError("服务没有回记忆");
  return r.entries;
}

/**
 * 记忆库名：有键的库，按键的字节序。空库不在里面。
 * @returns {Promise<string[]>}
 */
export async function memoryNamespaces() {
  const rs = await tauAll({ op: "memory" });
  const r = rs.find((x) => x.type === "namespaces");
  if (!r) throw new ApiError("服务没有回记忆库列表");
  return r.ns;
}

/**
 * 写记忆，整批一个事务。回 `memory_written` 或 `memory_rejected`（冲突和超限是正常回复），由 `lib/memory.js` 的 `interpretWrite` 读。
 * @param {Record<string, unknown>[]} ops
 * @returns {Promise<any>}
 */
export async function memoryWrite(ops) {
  const rs = await tauAll({ op: "memory_write", ops });
  const r = rs.find((x) => x.type === "memory_written" || x.type === "memory_rejected");
  if (!r) throw new ApiError("服务没有回写入的结果");
  return r;
}

/**
 * 工作目录里有没有 AGENTS.md，多大。预设表和会话表用它决定“用项目的 AGENTS.md”勾选可不可用、新建时默认勾不勾。
 * @param {string} workdir
 * @returns {Promise<{ exists: boolean, bytes?: number }>}
 */
export const agentsMd = (workdir) => post("/api/agents-md", { workdir });

/** 服务和桥的状态：在不在、启动时间、是不是旧代码、几个进程在跑。 */
export const serviceStatus = () => post("/api/service", {});
/** 重启服务和（或）桥。有进程在跑又没带 force，桥回 409（抛的 ApiError 的 status 是 409）。 */
export const restartService = (/** @type {{ service?: boolean, bridge?: boolean, force?: boolean }} */ o) => post("/api/service/restart", o);

// ---- 目标（D123）。桥读写 `~/.tau/extras/goal/`；形状见 kb-gui 的“POST 接口”。 ----
/** 全部有目标文件的进程的摘要，新设的在前。 @returns {Promise<import("./lib/goal.js").GoalSummary[]>} */
export const goalList = () => post("/api/goal/list", {}).then((r) => r.goals ?? []);
/** 一个进程的整份目标 json，没有是 null。 @param {string} process @returns {Promise<import("./lib/goal.js").GoalFile | null>} */
export const goalGet = (process) => post("/api/goal/get", { process }).then((r) => r.goal ?? null);
/** 设目标，算用户设的。 @param {string} process @param {string} text @returns {Promise<{ ok: true, pending: boolean, warn?: string }>} */
export const goalSet = (process, text) => post("/api/goal/set", { process, text });
/** 结束目标，种类是“你结束的”。 @param {string} process @param {string} [reason] */
export const goalEnd = (process, reason) => post("/api/goal/end", { process, ...(reason === undefined ? {} : { reason }) });
/** 已结束的目标接着跑，寄第 `n` 封续跑信。 @param {string} process @returns {Promise<{ ok: true, n: number, pending: boolean, warn?: string }>} */
export const goalResume = (process) => post("/api/goal/resume", { process });
/** 收起：从会话的 `context` 里拿掉目标文件。 @param {string} process */
export const goalClear = (process) => post("/api/goal/clear", { process });
