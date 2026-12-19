// 根组件：把连接、数据、聚焦、弹窗和键盘接在一起。其它模块只拿到下面的 `app`。
import { render } from "preact";
import { html, Pill, useEffect, useState, TipLayer, MenuLayer } from "./ui/common.js";
import * as api from "./api.js";
import { createConn, createHistoryReader, createPeeker } from "./conn.js";
import { emptyStore, reduce, textShown, streamingText, streamingLive, streamingOutput, childCounts } from "./lib/store.js";
import { emptyHistory, segmentMessages, lastTimestamp, applyPushed, pushPreview, requestOlder, shownMessages } from "./lib/history.js";
import { buildEntries, buildProjects, railSections, projectView, chiefCurrent, attention, seenFromInspect } from "./lib/derive.js";
import { describeNow, phaseStartedAt, HANDOFF_LETTER } from "./lib/messages.js";
import { processTitle } from "./lib/titles.js";
import { needsInspect } from "./lib/session.js";
import { stopOrder } from "./lib/order.js";
import { formatDuration } from "./lib/format.js";
import { jobTable, jobCounts, NO_CALL } from "./lib/jobs.js";
import { createJobsData } from "./jobsdata.js";
import { createGoalsData } from "./goalsdata.js";
import { briefOf, stopToast } from "./lib/goal.js";
import { carryTab, tabMax, PROC_TAB } from "./lib/tabs.js";
import * as gs from "./lib/state.js";
import { formatHash, parseHash } from "./lib/route.js";
import { Rail } from "./ui/rail.js";
import { ProcList, railIds } from "./ui/list.js";
import { ProcessView } from "./ui/process.js";
import { Inspector } from "./ui/inspector.js";
import { ProjectView } from "./ui/project.js";
import { ChiefDialog } from "./ui/chief.js";
import { ProjectsDialog } from "./ui/projects.js";
import { CleanDialog } from "./ui/clean.js";
import { NewProcDialog } from "./ui/newproc.js";
import { OpenProjDialog } from "./ui/openproj.js";
import { SessionDialog } from "./ui/session.js";
import { SwitchModelDialog } from "./ui/switchmodel.js";
import { MemoryDialog } from "./ui/memory.js";
import { DiffDialog } from "./ui/diff.js";
import { SettingsDialog } from "./ui/settings.js";
import { PresetsPage } from "./ui/presets-page.js";
import { MemoriesPage } from "./ui/memories-page.js";
import { ToolsPage } from "./ui/tools-page.js";
import { Notifier } from "./ui/notify.js";
import { toggleGoalMode, focusCompose, editGoal } from "./ui/compose.js";
import { pushRecent } from "./lib/models.js";
import { ConfirmLayer, confirmOpen } from "./ui/remove.js";
import { ServiceBanner, StartServiceButton } from "./ui/banner.js";

/**
 * 页面上所有模块拿到的唯一对象 `app`。每次渲染重新生成，只读；改东西调用下面的动作。
 *
 * @typedef {import("./lib/types.js").Self} Self
 * @typedef {import("./lib/types.js").Message} Message
 * @typedef {import("./lib/types.js").GuiState} GuiState
 * @typedef {import("./lib/types.js").PresetInfo} PresetInfo
 * @typedef {import("./lib/derive.js").Entry} Entry
 * @typedef {import("./lib/derive.js").Project} Project
 * @typedef {{ kind: "presets" | "memories" | "tools", id?: string | null, isNew?: boolean, ns?: string | null, sec?: "installed" | "library" | "mcp" | null }} AssetView
 * @typedef {import("./lib/history.js").History} History
 *
 * 数据（只读）
 * @typedef {object} AppData
 * @property {number} now 页面的当前时刻（毫秒），每秒更新一次。所有“多久以前”都用它算。
 * @property {number} skew 服务时钟减页面时钟。服务给的消息时间戳减去它，才是页面时钟的时刻。`clock(ts)` 已经算好。
 * @property {"connecting" | "online" | "offline"} status 和服务的连接。
 * @property {import("./lib/store.js").Store} store `lib/store` 的状态：`store.procs[id].self` 是进程视图。
 * @property {Record<string, PresetInfo>} presets 预设文件，按预设 ID 查。读不懂的 `ok: false`。
 * @property {PresetInfo[]} presetList 预设文件，列表。
 * @property {import("./lib/mcp.js").InstalledDef[] | null} defs 已装的工具定义（`/api/tools` 的 installed）。整页读一次：工具标签靠它把同一个 MCP 服务器的定义折成一个。还没读到、或读不到时是 null（标签原样逐个列）。
 * @property {GuiState} gui 界面数据（`~/.tau/extras/gui/state.json`）。改它用 `setGui` 和 `lib/state.js` 的补丁函数。
 * @property {{ providers: import("./lib/models.js").CatalogProvider[], auth: { ok: true } | { ok: false, error: string } } | null} models 模型目录（供应商、模型、key 状态）。没读到前是 null。key 状态在打开相关弹窗时重读。
 * @property {string | null} modelsError 模型目录读不到的原因。
 * @property {boolean} ready 界面数据和预设都读到了。
 * @property {boolean} procsReady 连着服务，并且收到过进程表。没到之前，“某个预设没有进程”不可信。
 * @property {Entry[]} entries 全部进程（含总管的），已按预设分好类：`kind` 是 `chief | team | temp | unknown`，`status` 是 `running | error | idle | fresh`。
 * @property {Record<string, Entry>} byId 同上，按进程 ID 查。
 * @property {Record<string, number>} lastAt 进程最后动静的时刻（页面时钟）。没读到的进程没有。
 * @property {Record<string, number>} children 每个进程开的进程个数（含空闲的）。
 * @property {Project[]} projects 全部项目（总管不在内）。
 * @property {ReturnType<typeof railSections>} rail 窄条的分段。
 * @property {{ id: string, preset: string, kind: "error" | "unmerged", detail: string }[]} attention “待你看”里不需要 git 的部分：出错的进程。
 * @property {Readonly<Record<string, import("./lib/goal.js").GoalSummary>>} goals 进程 ID → 目标摘要（没有目标文件的进程没有这一项）。`lib/goal.js` 的 `briefOf` 算进程栏和铭牌用的摘要。
 * @property {boolean} goalsReady 第一次读摘要有了结果。
 * @property {boolean} goalsSettled 摘要不比收到的最新 `update` 旧（通知判断目标还在不在进行，见 `lib/notify.js` 的 `trackResults`）。
 * @property {import("./lib/goal.js").GoalFile | null | undefined} goalFile 聚焦进程的整份目标：`undefined` 还没读到，`null` 没有。结束卡用 `withGoalEnd` 插进消息流。
 * @property {Entry | null} chiefEntry 总管的当前进程。
 * @property {"process" | "project" | "none"} focusKind 现在聚焦的是进程、项目，还是什么都没有（还没有项目）。
 * @property {Entry | null} focused 聚焦的进程。聚焦项目时是 null。
 * @property {string | null} focusedId 聚焦的进程 ID。进程可能还没出现在 `byId`（刚建好）。
 * @property {Project | null} project 进程栏现在显示的项目（聚焦进程时是它所在的项目）。
 * @property {import("./lib/derive.js").ProjectView | null} view 进程栏的内容（筛选和搜索后）。
 * @property {"presets" | "memories" | "tools" | null} viewKind 打开着的全局资产页（预设、记忆库、工具），没开是 null。
 * @property {AssetView | null} assetView 资产页选中了什么：`id` 是预设 ID，`ns` 是记忆库名，`sec` 是工具页的分节，`isNew` 是新建态。
 * @property {"all" | "running" | "error"} filter 进程栏的筛选。
 * @property {string} query 进程栏的搜索词。
 * @property {number} tab 详情栏现在的选项卡（`lib/tabs.js`）。聚焦进程时 0 概况、1 目标、2 改动、3 任务；聚焦项目时 0 概况、1 分支、2 任务。
 * @property {JobsView} jobs 聚焦进程的任务表（`lib/jobs.js` 的 `jobTable`）。聚焦的不是进程时 `process` 是 null，`rows` 是空的。
 * @property {{ process: string, n: number } | null} jobView 任务查看器现在看的是哪个进程的哪个任务。换了聚焦的进程它就是 null。
 * @property {{ process: string, seq: number, id: string } | null} goto 等着消息流去办的“跳到调用”：哪个进程、调用所在的助手消息在段里的序号、调用 id。消息流办完（滚过去，或找不到弹提示）就用 `clearGoto` 清掉。
 * @property {{ name: string, rect: { left: number, top: number, right: number, bottom: number } | null, props: any } | null} dialog 打开着的弹窗：`chief | newproc | openproj | projects | clean | settings | session | switchmodel | memory | diff`。`props` 是打开时传的。
 *
 * 聚焦进程的任务数据。`rows`：任务表，号从大到小；`counts`：`jobCounts` 的结果；`loaded`：磁盘清单读到过了（没读到时等待中的和已结束的行还不全）；
 * `createdAt`：进程的创建时刻（任务目录名里的那一段），算不出是 null；`tails`：任务号 → 输出文件末尾的一截原文，只在有人声明要显示时（`watchJobTails`）才读。
 * @typedef {{ process: string | null, rows: import("./lib/jobs.js").JobRow[], counts: ReturnType<typeof jobCounts>, loaded: boolean, createdAt: number | null, tails: Readonly<Record<number, string>> }} JobsView
 *
 * 读取（函数）
 * @typedef {object} AppReaders
 * @property {(ts: number) => number} clock 服务时间戳换成页面时钟。
 * @property {(id: string) => History} history 这个进程的消息缓存（按段）。没读的是空的。
 * @property {(id: string, segment: number) => void} readOlder 读前一段或重试。
 * @property {(id: string) => import("./lib/history.js").Preview | undefined} preview 聚焦时先读到的当前段末尾；整段读到就没有了。
 * @property {(id: string) => readonly Message[]} messages 这个进程当前段的消息。被 `follow` 的是整段；其它的只有末尾几条。
 * @property {(id: string) => string} streamText 模型正在写的文字（只在等模型时有）。
 * @property {(id: string) => import("./lib/stream.js").Live | null} streamLive 这一次调用流式推来的正文、思考、工具调用参数（只在等模型时有）。
 * @property {(id: string) => string} streamOutput 命令边跑边写的输出（只在等工具时有，D88）。
 * @property {(id: string) => { title: string, note?: string, known: boolean }} titleOf 进程的标题。
 * @property {(e: Entry) => { label: string, tool: string, since: number | null, dur: string, doing: string, endedText: string }} describe 进程此刻在做什么：阶段名（空闲时是上一轮的结束原因）、等工具时的工具名、阶段开始的时刻、已经多久、最后一步的摘要。
 * @property {(id: string) => Entry | null} entryOf
 * @property {(path: string) => Project | null} projectOf 路径对应的项目。
 *
 * 动作（都返回 Promise，出错抛错；页面已经弹了提示，调用方不必再提示）
 * @typedef {object} AppActions
 * @property {(id: string) => void} focusProcess
 * @property {(key: string | null) => void} focusProject 项目的 `key`。传 null 回到默认项目。
 * @property {(id: string) => void} follow 让这个进程的完整历史被读到并保持更新。聚焦的进程自动 follow。
 * @property {(id: string, text: string, images?: string[]) => Promise<void>} send 寄信。界面寄过信的常驻进程成为当前进程。
 * @property {(id: string) => Promise<void>} handoff 换段：寄一封换段信（`send` 带 `handoff`）。段里已有助手消息才生效，见 `canHandoff`。
 * @property {(id: string, body: { fields: Record<string, unknown> } | { revert: true }) => Promise<{ pending: boolean }>} reconfigure 改这个进程的会话快照（`reconfigure`，D71）：`fields` 只带变了的，去掉的发 `null`；`revert` 放弃待换配置。成功后重读它的快照。服务回错误时抛错，什么都没改；不弹提示，由调用方写在弹窗里。
 * @property {(lines: any[]) => void} noteInspect 把读到的 `inspect` 结果并进会话快照（段尺的刻线、归类、工具、模型都跟着更新）。
 * @property {(preset: string, text: string, opts?: string[] | { images?: string[], workdir?: string, memory?: string | null, name?: string }) => Promise<string>} start 建进程，回进程 ID。`opts` 是对象时给工作目录（通用预设要用）、记忆库（`null` 卸下记忆，不写就按预设的）和显示名；也可以还是旧的图片数组。记进 `mine`，挂了记忆库的成为那个库的当前进程（D112），还在这个项目里记一个槽位，并聚焦它。
 * @property {(id: string, before?: number, preset?: string, opts?: { workdir?: string, memory?: string | null }) => Promise<string>} fork 分叉，回新进程 ID。`before` 是当前段里一条用户消息的段内序号；不给就复制整个当前段（源进程必须空闲）。`preset` 是换角色：新进程用这个预设（读文件现在的样子）；`opts` 顶掉工作目录、换记忆库（`null` 卸下记忆）。
 * @property {(id: string) => Promise<void>} stop 停这一轮。
 * @property {(project: Project) => Promise<void>} stopAll 停项目里所有在跑的进程，子孙先停，反复做到都空闲为止。
 * @property {(id: string) => Promise<void>} remove 删一个空闲进程。被拒绝时抛错，原因是服务给的；不弹提示，由调用方写在确认框里。
 * @property {() => Promise<number>} sweep 清没人引用的图片，回删掉的个数。
 * @property {(patch: Record<string, unknown> | ((g: GuiState) => Record<string, unknown>)) => Promise<void>} setGui 改界面数据：顶层键整个覆盖。先改页面里的，再写文件。补丁用 `lib/state.js` 的函数算。传函数时，写之前先读文件里的最新状态再算，别的页面改过的不会被盖掉。
 * @property {(process: string, n: number, opener?: HTMLElement | null) => void} openJob 打开任务查看器（要聚焦的不是这个进程就先聚焦它）。`opener` 是点的那个键，关闭以后焦点回到它。
 * @property {() => void} closeJob 关闭任务查看器，焦点回到打开它的键。
 * @property {(callSeq: number | null, callId: string | null) => void} gotoCall 关掉任务查看器，滚到启动任务的那条调用并闪一下。参数取自任务表的一行（`callSeq`、`callId`）。折在“中间还有 n 条消息”里的先展开；跳转时停掉跟随末尾。调用不在已读的消息里（在前面的段里）时只弹一句提示。
 * @property {() => void} clearGoto 消息流办完了“跳到调用”，清掉它。
 * @property {(process: string, n: number) => Promise<void>} stopJob 结束一个已放手的任务（`job_stop`）。不弹确认：两步确认在 `ui/jobs.js` 的 `StopKey` 里。
 * @property {() => () => void} watchJobTails 声明有一处要显示在跑任务的末尾预览，回的函数撤销声明；没有声明就不读。`ui/jobs.js` 的 `useJobTails` 包着它。
 * @property {() => Promise<void>} reloadPresets 重读预设文件。
 * @property {() => Promise<void>} reloadDefs 重读已装的工具定义（工具定义弹窗装完、删完以后调）。
 * @property {(p: Record<string, unknown>) => Promise<void>} createPreset 建预设文件，成功后重读预设。
 * @property {(p: Record<string, unknown>) => Promise<import("./lib/types.js").PresetInfo>} updatePreset 改预设文件（只发变了的字段，`id` 必带），成功后重读预设，回改完读到的样子。读不出时服务改回旧文件，抛错，原因是 `check` 的原文；不弹提示，由调用方写在弹窗里。
 * @property {() => Promise<void>} reloadModels 重读模型目录和 key 状态。
 * @property {(ref: string) => Promise<void>} rememberModel 把这个模型记进“最近用过”。
 * @property {(id: string) => Promise<void>} deletePreset 删预设文件，成功后重读预设。失败抛错，不弹提示，由调用方写在确认框里。
 * @property {() => Promise<string | null>} pickFolder 系统选文件夹的对话框。
 * @property {(hash: string) => Promise<string | null>} blob 一张图片的 data URL。
 * @property {(opts?: { id?: string | null, isNew?: boolean }) => void} openPresets 打开预设管理页，写进地址栏。可以顺手选中一个预设或直接进新建态。
 * @property {(ns?: string | null) => void} openMemories 打开记忆库管理页，写进地址栏。可以顺手选中一个库。
 * @property {(sec?: "installed" | "library" | "mcp" | null) => void} openTools 打开工具定义页，写进地址栏。可以顺手切到某一节。
 * @property {() => void} closeAssetView 关掉资产页，回到保留着的项目现场。
 * @property {(fn: ((proceed: () => void) => boolean) | null) => void} setLeaveGuard 注册离页拦截：资产页有没保存的改动时，自己弹确认条并返回 true，导航先暂停；传 null 摘掉。
 * @property {(name: string, anchor?: Element | null, props?: any) => void} openDialog 打开弹窗，贴着 `anchor`（不给就用约定的按钮）。
 * @property {() => void} closeDialog
 * @property {(n: number) => void} setTab
 * @property {(f: "all" | "running" | "error") => void} setFilter
 * @property {(q: string) => void} setQuery
 * @property {(path: string) => Promise<void>} pin 钉住项目。
 * @property {(path: string) => Promise<void>} unpin
 * @property {(path: string, delta: number) => Promise<void>} movePinned 在钉住的顺序里挪一格。
 * @property {(from: string, to: string) => Promise<void>} reorderPinned 把 `from` 项目挪到 `to` 项目的位置。
 * @property {(key: string, pid: string) => Promise<void>} makeCurrent 把 `pid` 设成这个长期 Agent 的当前进程。`key` 是记忆库名（没有记忆的进程用预设 ID，D112）。
 * @property {(id: string, text: string) => Promise<void>} goalSet 给进程设目标（`/api/goal/set`，算用户设的），成功后立刻重读目标。没挂进会话时弹提示。
 * @property {(id: string) => Promise<void>} goalEnd 结束目标（种类是“你结束的”）。
 * @property {(id: string) => Promise<void>} goalResume 已结束的目标接着跑（寄一封续跑信）。
 * @property {(id: string) => Promise<void>} goalClear 收起目标条（目标文件从会话的 `context` 里拿掉）。
 * @property {(id: string, text?: string) => void} goalEdit 写信框拨到设目标；给了 `text` 就填进去（“改”、“改成我的”）。
 * @property {(id: string) => void} goalReply 聚焦写信框，拨回寄信（“去回话”）。
 * @property {(text: string) => void} toast 底下弹一句提示。
 * @typedef {AppData & AppReaders & AppActions} App
 */

/* ------------------------------------------------------------------ 状态 */

/** 页面的全部状态。只在这里改，改完 `schedule()`（不带参数；只有流式文字片段可以 `schedule(true)`，见 schedule 上的说明）。 */
const S = {
  store: emptyStore(),
  /** @type {Record<string, History>} */
  hist: {},
  /** 聚焦时先读到的当前段末尾，整段读到就丢掉（lib/history.js 的 `alignPreview`）。 @type {Record<string, import("./lib/history.js").Preview>} */
  preview: {},
  /** @type {Record<string, { segment: number, total: number, msgs: Message[], lastAt: number | null }>} */
  peek: {},
  /** @type {Record<string, PresetInfo>} */
  presets: {},
  /** @type {PresetInfo[]} */
  presetList: [],
  /** 已装的工具定义（`/api/tools` 的 installed）。整页读一次，装完删完再读。 @type {import("./lib/mcp.js").InstalledDef[] | null} */
  defs: null,
  /** 进程的会话快照（`inspect` 的 `preset`），进程 ID → 界面要的几项。`reconfigure` 能改它，所以每次读到 `inspect` 都换掉旧的。 @type {Record<string, import("./lib/types.js").Frozen>} */
  snaps: {},
  /** 这次连上以后读过全部快照。 */
  snapsReady: false,
  /** @type {import("./app.js").App["models"]} */
  models: null,
  /** @type {string | null} */
  modelsError: null,
  gui: gs.normalizeState({}),
  guiReady: false,
  presetsReady: false,
  /** @type {"connecting" | "online" | "offline"} */
  status: "connecting",
  statusMsg: "",
  skew: 0,
  now: Date.now(),
  /** @type {{ proc: string | null, proj: string | null }} */
  route: { proc: null, proj: null },
  /** 打开着的全局资产页。null 就是项目调度台。 @type {import("./app.js").App["assetView"]} */
  view: null,
  /** @type {string[]} */
  followed: [],
  /** 这个页面见过的进程 ID。 @type {Set<string>} */
  ever: new Set(),
  /** 第一次拿到进程表后，界面数据里没人认的 ID 都清掉。 */
  firstPrune: false,
  gotPs: false,
  /** 这次连上以后收到过进程表。断开就清掉：重连后、新进程表到之前，旧表里没有别处新建的进程。 */
  psFresh: false,
  /** 界面数据写失败后，这个时刻之前不再自动写（清理）。 */
  guiFailUntil: 0,
  /** @type {"all" | "running" | "error"} */
  filter: "all",
  query: "",
  tab: 0,
  /** @type {{ name: string, rect: any, props: any } | null} */
  dialog: null,
  /** 任务查看器：看的是哪个进程的哪个任务。 @type {{ process: string, n: number } | null} */
  jobView: null,
  /** 等着消息流去办的“跳到调用”。 @type {{ process: string, seq: number, id: string } | null} */
  goto: null,
  /** @type {{ text: string, id: number } | null} */
  toastMsg: null,
};

let queued = false;
/** 上次画完以后，S 有没有被不带参数的 schedule() 标脏。 */
let dirty = true;
/** 上次算出的 app 和外围三栏的 vnode；textOnly 重画时原样复用（Preact 见同一个 vnode 就跳过子树）。 @type {{ app: App, entries: any[], rail: any, list: any, insp: any } | null} */
let SIDE = null;
/** @type {() => void} */
let bump = () => {};
/**
 * 合并到下一帧重画。不带参数：app 和外围三栏（Rail、ProcList、Inspector）都重算。
 * `textOnly` 只给流式文字片段（onReply 的 text 分支）：复用上一份 app 和三栏的 vnode，
 * 所以那三栏和 compute() 不许读 store.text。S 的其它改动一律调不带参数的 schedule()。
 * @param {boolean} [textOnly]
 */
function schedule(textOnly = false) {
  if (!textOnly) dirty = true;
  if (queued) return;
  queued = true;
  // 页面在后台时 rAF 不跑，用定时器兜底：谁先到谁渲染。
  const go = () => {
    if (!queued) return;
    queued = false;
    bump();
  };
  requestAnimationFrame(go);
  setTimeout(go, 200);
}

/** @param {string} text */
function toast(text) {
  const id = Date.now();
  S.toastMsg = { text, id };
  schedule();
  setTimeout(() => {
    if (S.toastMsg && S.toastMsg.id === id) {
      S.toastMsg = null;
      schedule();
    }
  }, 4500);
}

/**
 * 总管那个进程按哪个键记（D112）：挂了记忆库是库名，没有是预设 ID。没有总管是 null。
 * 流式文字要不要重画看它（`lib/store.js` 的 `textShown`）。
 */
function chiefKeyNow() {
  const chief = S.gui.chief;
  if (!chief) return null;
  for (const p of Object.values(S.store.procs)) if (p.self.preset === chief || p.self.memory === chief) return p.self.memory ?? p.self.preset;
  return chief;
}

/** 预设现在读成的记忆库名（D112）：读不出、或者不带记忆，是空串。 @param {string} preset */
function memoryNsOfPreset(preset) {
  const p = S.presets[preset];
  return p && p.ok ? (p.memoryNs ?? (p.memory ? p.id : "")) : "";
}

/** @template T @param {Promise<T>} p @returns {Promise<T>} */
function loud(p) {
  p.catch((e) => toast(e instanceof Error ? e.message : String(e)));
  return p;
}

/* ------------------------------------------------------------------ 界面数据的写入 */

let writeChain = Promise.resolve();
let writing = 0;
/** @param {Record<string, unknown> | ((g: import("./lib/types.js").GuiState) => Record<string, unknown>)} arg */
function setGui(arg) {
  const fn = typeof arg === "function" ? arg : () => arg;
  S.gui = { ...S.gui, ...fn(S.gui) };
  schedule();
  writing++;
  const job = writeChain
    .then(async () => {
      // 先读文件里的最新状态再算补丁，别的页面（手机和桌面同时开着）改过的不会被盖掉。
      const fresh = gs.normalizeState(await api.getState());
      const patch = fn(fresh);
      if (Object.keys(patch).length === 0) return;
      const saved = await api.setState(patch);
      if (writing === 1) {
        S.gui = gs.normalizeState(saved);
        schedule();
      }
    })
    .then(
      () => {
        writing--;
      },
      (e) => {
        writing--;
        S.guiFailUntil = Date.now() + 30000;
        toast(`界面数据没写进去：${e instanceof Error ? e.message : e}`);
        return refreshGui();
      },
    );
  writeChain = job;
  return job;
}

/** 重读界面数据。有写入在排队时不读，免得冲掉乐观的改动。 */
function refreshGui() {
  if (writing > 0) return Promise.resolve();
  return api.getState().then(
    (st) => {
      if (writing > 0) return;
      S.gui = gs.normalizeState(st);
      schedule();
    },
    () => {},
  );
}

/** 标题攒一下再写，一次写一批。 */
/** @type {Record<string, string>} */
let pendingTitles = {};
let titleTimer = 0;
/** @param {string} id @param {string | null} title */
function noteTitle(id, title) {
  if (title === null) return;
  pendingTitles[id] = title;
  if (titleTimer) return;
  titleTimer = window.setTimeout(() => {
    titleTimer = 0;
    const batch = pendingTitles;
    pendingTitles = {};
    setGui((g) => ({ titles: { ...g.titles, ...batch } }));
  }, 400);
}

/* ------------------------------------------------------------------ 读历史 */

const reader = createHistoryReader({
  getSelf: (id) => S.store.procs[id]?.self,
  getHist: (id) => S.hist[id],
  setHist: (id, h) => {
    S.hist[id] = h;
    const pv = S.preview[id];
    if (pv && (h.segs[pv.segment]?.msgs.length ?? 0) >= pv.start + pv.msgs.length) delete S.preview[id];
    schedule();
  },
  getPreview: (id) => S.preview[id],
  setPreview: (id, v) => {
    S.preview[id] = v;
    schedule();
  },
});

const peeker = createPeeker({
  onPeek: (id, v) => {
    S.peek[id] = v;
    schedule();
  },
  onTitle: noteTitle,
});

/** @param {string} id */
function follow(id) {
  const next = [id, ...S.followed.filter((x) => x !== id)];
  // 被挤出去的进程不再保持更新，旧缓存也删掉，免得显示停在被挤出的那一刻。
  for (const old of next.slice(8)) {
    delete S.hist[old];
    delete S.preview[old];
  }
  S.followed = next.slice(0, 8);
  reader.follow(id);
}

/**
 * watch 推来的追加消息：并进缓存（只有被 follow 的进程有缓存），也并进别的进程的末尾几条。
 * 并不进去的（漏了、没读过）不管：缓存比 self.messages 少，reader 到时候用 history 补。
 * @param {any} r
 */
function onPushed(r) {
  const self = S.store.procs[r.process]?.self;
  if (!self) return;
  const h = S.hist[r.process];
  if (h) S.hist[r.process] = applyPushed(h, self, r);
  const pv = S.preview[r.process];
  if (pv) S.preview[r.process] = pushPreview(pv, r);
  peeker.push(r.process, r);
  schedule();
}

/** @param {any} r */
function onReply(r) {
  if (r.type === "message" && typeof r.process === "string") return onPushed(r);
  const now = Date.now();
  // 删的是正在看的进程时，主区回到它的项目。先在进程还在表里时算出项目。
  const home = r.type === "removed" && S.route.proc === r.process ? buildEntries(S.store.procs, S.gui, S.snaps).entries.find((e) => e.id === r.process)?.workdir : undefined;
  if (r.type === "ps" && r.processes[0]) S.skew = r.processes[0].now - now;
  const before = r.type === "update" ? S.store.procs[r.self.id]?.self : undefined;
  S.store = reduce(S.store, r, now);
  // 流式片段一个 token 一条：只有读它的界面（聚焦的进程、开着的总管弹窗）才重画。
  if (r.type === "text") {
    // 资产页盖着项目调度台时，聚焦进程的流式文字看不见：不重画。
    if (textShown(S.store, r.process, { focused: S.view !== null ? null : S.route.proc, chiefPreset: S.dialog?.name === "chief" ? chiefKeyNow() : null })) schedule(true);
    return;
  }
  if (r.type === "ps") {
    if (!S.gotPs) S.firstPrune = true;
    S.gotPs = true;
    S.psFresh = true;
    jobsData.notePs(r.processes);
    goalsData.refresh();
    for (const p of r.processes) S.ever.add(p.self.id);
    for (const id of Object.keys(S.hist)) if (!S.store.procs[id]) delete S.hist[id];
    for (const id of Object.keys(S.preview)) if (!S.store.procs[id]) delete S.preview[id];
    for (const p of r.processes) onSelf(p.self, 0);
    loadSnaps(null);
    const want = S.route.proc;
    if (want && !S.store.procs[want]) setRoute({ proc: null });
  } else if (r.type === "update") {
    S.ever.add(r.self.id);
    goalsData.noteUpdate(r.self.id);
    // 同一次推送里紧跟着有这次追加的消息：等一等，推来的接得上就不读 history。
    onSelf(r.self, PUSH_GRACE);
    // 第一次见，或者模型、段号、待换配置变了（`reconfigure` 或换段采用了待换的快照）：重读快照。
    if (S.snapsReady && (!S.snaps[r.self.id] || needsInspect(before, r.self))) loadSnaps(r.self.id, true);
  }
  else if (r.type === "removed") {
    jobsData.forget(r.process);
    delete S.snaps[r.process];
    delete S.hist[r.process];
    delete S.preview[r.process];
    delete S.peek[r.process];
    peeker.forget(r.process);
    S.followed = S.followed.filter((x) => x !== r.process);
    if (S.route.proc === r.process) setRoute({ proc: null, proj: home ? gs.pathKey(home) : S.route.proj });
  }
  schedule();
}

/** 正在单独读快照的进程 ID。 @type {Set<string>} */
const snapAsked = new Set();
/** 读的时候又有人要求重读的进程 ID：这一次读完再读一次。 @type {Set<string>} */
const snapDirty = new Set();

/**
 * 读进程记录里的会话快照（`inspect`）。`id` 为 null 读全部，并把不在表里的丢掉；否则只读这一个。
 * `reconfigure` 能改快照，所以不是读一次就算：`force` 为真时，正在读的这一次读完以后再读一遍。
 * @param {string | null} id
 * @param {boolean} [force]
 */
async function loadSnaps(id, force = false) {
  if (id !== null) {
    if (snapAsked.has(id)) {
      if (force) snapDirty.add(id);
      return;
    }
    snapAsked.add(id);
  }
  try {
    const rs = await api.tauAll(id === null ? { op: "inspect" } : { op: "inspect", process: id });
    /** @type {Record<string, import("./lib/types.js").Frozen>} */
    const got = {};
    for (const x of rs) {
      const f = seenFromInspect(x);
      if (f) got[x.process.id] = f;
    }
    S.snaps = id === null ? Object.fromEntries(Object.entries({ ...S.snaps, ...got }).filter(([k]) => S.store.procs[k])) : { ...S.snaps, ...got };
    if (id === null) S.snapsReady = true;
  } catch (e) {
    if (id === null) toast(`读不到进程的会话快照：${e instanceof Error ? e.message : e}`);
  }
  if (id !== null) {
    snapAsked.delete(id);
    if (snapDirty.delete(id)) loadSnaps(id, true);
  }
  // 读全部的时候新建的进程可能没在里面：补上。
  else for (const k of Object.keys(S.store.procs)) if (!S.snaps[k]) loadSnaps(k);
  schedule();
}

/** 别处读到的 `inspect`（概况页的轮询）并进会话快照：变了才换，没变不触发渲染。 @param {any[]} lines */
function noteInspect(lines) {
  let next = S.snaps;
  for (const x of lines) {
    const id = x?.type === "process" ? x.process?.id : undefined;
    const f = typeof id === "string" && S.store.procs[id] ? seenFromInspect(x) : null;
    if (f && typeof id === "string" && JSON.stringify(next[id]) !== JSON.stringify(f)) next = { ...next, [id]: f };
  }
  if (next === S.snaps) return;
  S.snaps = next;
  schedule();
}

/** 收到 update 以后等多久再决定要不要读 history，毫秒。watch 带 messages: true，追加的消息和 update 同一次推来。 */
const PUSH_GRACE = 250;

/** @param {Self} self @param {number} grace */
function onSelf(self, grace) {
  peeker.note(self, grace);
  if (S.followed.includes(self.id)) reader.follow(self.id, grace);
}

/* ------------------------------------------------------------------ 路由：聚焦的进程或项目，写进地址栏的 # */

/** 地址栏里的 `#` 换成 `S` 的两块路由。 @param {string} hash */
function routeOf(hash) {
  const h = parseHash(hash);
  return { route: { proc: h.proc, proj: h.proj }, view: h.view === null ? null : { kind: h.view, id: h.id, isNew: h.isNew, ns: h.ns, sec: h.sec }, hash: h };
}

function writeHash() {
  const next = formatHash({ route: S.route, view: S.view, dialog: S.dialog, hashDialogs: HASH_DIALOGS });
  try {
    history.replaceState(null, "", next === "" ? location.pathname + location.search : next);
  } catch {
    // 地址栏改不了就算了。
  }
}

/** @param {Partial<typeof S.route>} patch */
function setRoute(patch) {
  S.route = { ...S.route, ...patch };
  writeHash();
  schedule();
}

/**
 * 离页拦截：注册了的资产页（预设页）有没保存的改动时，自己弹行内确认条并返回 true，
 * 导航就先不动；用户点“放弃并切换”时才由它执行 `proceed`。
 * @type {((proceed: () => void) => boolean) | null}
 */
let leaveGuard = null;

/** 走一趟离页拦截再导航。 @param {() => void} run */
function guardedNav(run) {
  if (leaveGuard !== null && leaveGuard(run)) return;
  run();
}

/** 换资产页（null 是回到项目调度台）：写进地址栏，重画。 @param {AssetView | null} view */
function setView(view) {
  S.view = view;
  writeHash();
  schedule();
}

/* ------------------------------------------------------------------ 推导 */

/** 最近一次渲染算出来的东西，给动作用。 @type {App | null} */
let LAST = null;

/** @param {string} id @returns {readonly Message[]} */
function messagesOf(id) {
  const self = S.store.procs[id]?.self;
  const h = S.hist[id];
  if (self && h && S.followed.includes(id) && h.followed === self.segment && (h.segs[self.segment]?.msgs.length ?? 0) > 0) return segmentMessages(h, self.segment);
  const p = S.peek[id];
  return p && self && p.segment === self.segment ? p.msgs : [];
}

/** 聚焦进程的任务数据：磁盘清单和末尾预览（`jobsdata.js`）。变了才重画。 */
const jobsData = createJobsData({
  list: api.jobList,
  read: api.jobRead,
  ps: async () => (await api.tauAll({ op: "ps" })).find((r) => r.type === "ps")?.processes ?? [],
  changed: () => schedule(),
});
/** 目标数据：全部进程的摘要和聚焦进程的整份目标（`goalsdata.js`，D123）。变了才重画。 */
const goalsData = createGoalsData({ list: api.goalList, get: api.goalGet, changed: () => schedule() });
/** 打开任务查看器的那个键。关闭以后焦点回到它。 @type {HTMLElement | null} */
let jobOpener = null;
/** @type {JobsView} */
const NO_JOBS = { process: null, rows: [], counts: jobCounts([]), loaded: false, createdAt: null, tails: {} };
/** 上次算出的任务表和它的依据：依据没变就复用，不每次渲染都重算。 @type {{ id: string, sig: unknown[], value: JobsView } | null} */
let jobsMemo = null;

/** @param {string | null} id 聚焦的进程 @returns {JobsView} */
function jobsOf(id) {
  const self = id ? S.store.procs[id]?.self : undefined;
  if (!id || !self) return NO_JOBS;
  const { msgs, base } = shownMessages(S.hist[id] ?? emptyHistory(), S.preview[id], self.segment);
  const disk = jobsData.disk();
  const tails = jobsData.tails();
  const ph = self.phase;
  const sig = [JSON.stringify(self.jobs ?? []), ph.tag, ph.tag === "awaitingTool" ? ph.n : null, msgs, base, disk, tails];
  if (jobsMemo && jobsMemo.id === id && jobsMemo.sig.length === sig.length && jobsMemo.sig.every((x, i) => x === sig[i])) return jobsMemo.value;
  const rows = jobTable(self, disk, msgs, base);
  const value = { process: id, rows, counts: jobCounts(rows), loaded: disk !== null, createdAt: jobsData.createdAt(id), tails };
  jobsMemo = { id, sig, value };
  return value;
}

/** @param {any} ended */
function endedText(ended) {
  if (ended === undefined) return "";
  if (ended === "done") return "正常结束";
  if (ended === "stepLimit") return "步数用完";
  if (ended === "stopped") return "被停止";
  return "出错";
}

function compute() {
  const now = S.now;
  const procs = S.store.procs;
  const { entries } = buildEntries(procs, S.gui, S.snaps);
  /** @type {Record<string, number>} */
  const lastAt = {};
  for (const [id, p] of Object.entries(S.peek)) if (p.lastAt !== null) lastAt[id] = p.lastAt - S.skew;
  for (const [id, h] of Object.entries(S.hist)) {
    const self = procs[id]?.self;
    if (!self) continue;
    const t = lastTimestamp(h, self.segment);
    if (t !== null) lastAt[id] = Math.max(lastAt[id] ?? 0, t - S.skew);
  }
  /** @type {Record<string, Entry>} */
  const byId = Object.fromEntries(entries.map((e) => [e.id, e]));
  const projects = buildProjects(entries, S.gui, S.presets, lastAt);
  const rail = railSections(projects, entries, S.gui);
  const titleOf = (/** @type {string} */ id) => processTitle(id, S.gui);

  const focusedId = S.route.proc;
  const focused = focusedId ? (byId[focusedId] ?? null) : null;
  /** @type {Project | null} */
  let project = null;
  if (focused && focused.kind !== "chief" && focused.workdir !== null) project = projects.find((p) => p.key === gs.pathKey(focused.workdir ?? "")) ?? null;
  if (!project && S.route.proj) project = projects.find((p) => p.key === S.route.proj) ?? null;
  if (!project) project = rail.pinned[0] ?? rail.active[0] ?? rail.rest[0] ?? projects[0] ?? null;
  const focusKind = focusedId ? "process" : project ? "project" : "none";
  const view = project ? projectView(project, { state: S.gui, lastAt, clientNow: now, filter: S.filter, query: S.query, titleOf: (id) => titleOf(id).title }) : null;
  const chiefEntry = chiefCurrent(entries, S.gui, lastAt);

  /** @type {App} */
  const app = {
    now,
    skew: S.skew,
    status: S.status,
    store: S.store,
    presets: S.presets,
    presetList: S.presetList,
    defs: S.defs,
    gui: S.gui,
    models: S.models,
    modelsError: S.modelsError,
    ready: S.guiReady && S.presetsReady && S.snapsReady,
    procsReady: S.psFresh && S.status === "online",
    entries,
    byId,
    lastAt,
    children: childCounts(S.store),
    projects,
    rail,
    attention: attention(entries, { lastAt, clientNow: now }),
    goals: goalsData.summaries(),
    goalsReady: goalsData.loaded(),
    goalsSettled: goalsData.settled(),
    goalFile: goalsData.goal(focusedId),
    chiefEntry,
    focusKind,
    focused,
    focusedId,
    project,
    view,
    viewKind: S.view?.kind ?? null,
    assetView: S.view,
    filter: S.filter,
    query: S.query,
    tab: S.tab,
    jobs: jobsOf(focusedId),
    jobView: S.jobView !== null && S.jobView.process === focusedId ? S.jobView : null,
    goto: S.goto,
    dialog: S.dialog,

    clock: (ts) => ts - S.skew,
    history: (id) => S.hist[id] ?? emptyHistory(),
    readOlder: (id, segment) => {
      const h = S.hist[id];
      if (!h) return;
      S.hist[id] = requestOlder(h, segment);
      reader.follow(id);
    },
    preview: (id) => S.preview[id],
    messages: messagesOf,
    streamText: (id) => streamingText(S.store, id),
    streamLive: (id) => streamingLive(S.store, id),
    streamOutput: (id) => streamingOutput(S.store, id),
    titleOf,
    describe: (e) => {
      const msgs = messagesOf(e.id);
      const tag = e.self.phase.tag;
      const at = phaseStartedAt(msgs, tag);
      const since = at !== null ? at - S.skew : (lastAt[e.id] ?? e.segmentStartedAt ?? e.createdAt);
      const dur = formatDuration(now - since);
      const ended = e.self.phase.tag === "idle" ? e.self.phase.ended : undefined;
      /** @type {string} */
      let tool = "";
      if (tag === "awaitingTool") {
        for (let i = msgs.length - 1; i >= 0; i--) {
          const m = msgs[i];
          if (m?.role !== "assistant") continue;
          const calls = m.content.filter((b) => b.type === "toolCall");
          tool = /** @type {any} */ (calls[calls.length - 1])?.name ?? "";
          break;
        }
      }
      const label = tag === "awaitingModel" ? (e.self.phase.tag === "awaitingModel" && e.self.phase.purpose === "handoff" ? "写交接说明" : "等模型") : tag === "awaitingTool" ? "等工具" : "空闲";
      return { label, tool, since, dur, get doing() { return describeNow(msgs); }, endedText: endedText(ended) };
    },
    entryOf: (id) => byId[id] ?? null,
    projectOf: (path) => projects.find((p) => p.key === gs.pathKey(path)) ?? null,

    focusProcess: (id) =>
      guardedNav(() => {
        follow(id);
        const keep = byId[id]?.kind === "chief" ? (project?.key ?? null) : null;
        S.tab = carryTab(S.tab, S.route.proc !== null ? "process" : "project", "process");
        // 从资产页点过来的：立刻切回项目调度台，现场（进程、项目）原样留着。
        S.view = null;
        setRoute({ proc: id, proj: keep });
      }),
    focusProject: (key) =>
      guardedNav(() => {
        if (key !== (project?.key ?? null)) S.query = "";
        S.tab = carryTab(S.tab, S.route.proc !== null ? "process" : "project", "project");
        S.view = null;
        setRoute({ proc: null, proj: key });
      }),
    follow,
    send: (id, text, images) =>
      loud(
        (async () => {
          await api.tauCommand({ op: "send", process: id, text, ...(images && images.length ? { images } : {}) });
          const e = byId[id];
          // 当前进程按记忆库记（D112）：同一个库里的几个预设共用一个键。
          if (e && e.kind === "team" && e.memoryNs !== null && S.gui.current[e.memoryNs] !== id) await setGui((g) => gs.setCurrent(g, e.memoryNs ?? "", id));
        })(),
      ),
    handoff: (id) => loud(api.tauCommand({ op: "send", process: id, text: HANDOFF_LETTER, handoff: true }).then(() => {})),
    reconfigure: async (id, body) => {
      const r = await api.reconfigure(id, body);
      // 不等推送：自己改完马上读一遍，界面（归类、段尺的刻线、模型）跟着变。
      loadSnaps(id, true);
      return r;
    },
    noteInspect,
    start: (preset, text, optsOrImages) => {
      // 旧写法直接给一组图片；新写法是对象，带上工作目录、记忆库和显示名（D112）。
      const o = Array.isArray(optsOrImages) ? { images: optsOrImages } : (optsOrImages ?? {});
      const images = o.images;
      return loud(
        (async () => {
          const r = await api.tauCommand({
            op: "start",
            preset,
            text,
            ...(images && images.length ? { images } : {}),
            ...(o.workdir ? { workdir: o.workdir } : {}),
            // 空串是“没写库名”，不是卸下记忆：卸下记忆只能发 `null`。
            ...(o.memory === undefined ? {} : { memory: o.memory === null ? null : o.memory.trim() || null }),
          });
          const pid = r.process ?? "";
          if (!pid) throw new Error("服务没有回进程 ID");
          // 有效记忆库：`null` 就是不带记忆；没写就看预设。
          const ns = o.memory === null ? "" : o.memory !== undefined ? o.memory.trim() : memoryNsOfPreset(preset);
          const name = (o.name ?? "").trim();
          // 槽位记在哪个项目：调用方给的工作目录，没有就用预设文件写的。
          const dir = o.workdir ?? (S.presets[preset]?.ok ? /** @type {any} */ (S.presets[preset]).workdir : "");
          await setGui((g) => ({
            ...gs.addMine(g, pid),
            ...(ns === "" ? {} : gs.setCurrent(g, ns, pid)),
            // 长期 Agent 的槽位：进程都删光了，团队行和一键新建入口还要在。
            ...(ns === "" || dir === "" ? {} : gs.upsertAgent(g, { workdir: dir, memory: ns, preset, ...(name === "" ? {} : { name }) })),
            ...(ns !== "" && name !== "" ? { names: { ...g.names, [ns]: name } } : {}),
          }));
          follow(pid);
          // 从预设页点“开新进程”来的：建好了就切回项目调度台，别停在资产页。
          S.view = null;
          setRoute({ proc: pid, proj: null });
          return pid;
        })(),
      );
    },
    fork: (id, before, preset, opts) => {
      const o = opts ?? {};
      return loud(
        (async () => {
          const r = await api.tauCommand({
            op: "fork",
            process: id,
            ...(before !== undefined ? { before } : {}),
            ...(preset !== undefined ? { preset } : {}),
            ...(o.workdir ? { workdir: o.workdir } : {}),
            ...(o.memory === undefined ? {} : { memory: o.memory }),
          });
          const pid = r.process ?? "";
          if (!pid) throw new Error("服务没有回进程 ID");
          const src = byId[id];
          // 新进程的有效记忆库：给了就按给的，否则跟着新预设；换了预设又没给就跟着源进程。
          const ns = o.memory !== undefined ? (o.memory ?? "").trim() : preset !== undefined ? memoryNsOfPreset(preset) : (src?.memoryNs ?? "");
          await setGui((g) => ({ ...gs.addFork(g, pid, id), ...(ns === "" ? {} : gs.setCurrent(g, ns, pid)) }));
          follow(pid);
          S.view = null;
          setRoute({ proc: pid, proj: null });
          return pid;
        })(),
      );
    },
    stop: (id) => loud(api.tauCommand({ op: "stop", process: id }).then(() => {})),
    stopAll: (proj) =>
      loud(
        (async () => {
          for (let round = 0; round < 12; round++) {
            // 每一轮都按项目路径重新算成员：停的过程中新冒出来的子进程也要停。
            const ents = buildEntries(S.store.procs, S.gui, S.snaps).entries.filter((e) => e.workdir !== null && gs.pathKey(e.workdir) === proj.key);
            const order = stopOrder(ents);
            if (order.length === 0) return;
            for (const id of order) {
              if (!S.store.procs[id]) continue;
              await api.tauCommand({ op: "stop", process: id });
            }
            await new Promise((r) => setTimeout(r, 400));
          }
        })(),
      ),
    remove: async (id) => {
      await api.tauCommand({ op: "remove", process: id });
    },
    sweep: () => loud(api.tauAll({ op: "sweep" }).then((rs) => rs.find((r) => r.type === "swept")?.blobs ?? 0)),
    setGui,
    openJob: (process, n, opener) => {
      jobOpener = opener ?? null;
      S.jobView = { process, n };
      if (S.route.proc !== process) app.focusProcess(process);
      schedule();
    },
    closeJob: () => {
      const back = jobOpener;
      jobOpener = null;
      if (S.jobView === null) return;
      S.jobView = null;
      schedule();
      if (back) setTimeout(() => back.isConnected && back.focus({ preventScroll: true }), 0);
    },
    gotoCall: (callSeq, callId) => {
      app.closeJob();
      const process = S.route.proc;
      if (callSeq === null || callId === null || process === null) {
        toast(NO_CALL);
        return;
      }
      S.goto = { process, seq: callSeq, id: callId };
      schedule();
    },
    clearGoto: () => {
      S.goto = null;
    },
    stopJob: (process, n) => loud(api.jobStop(process, n).then(() => jobsData.poll())),
    watchJobTails: () => jobsData.wantTails(),
    reloadPresets,
    reloadDefs,
    createPreset: (p) =>
      loud(
        api.createPreset(p).then(async () => {
          await reloadPresets();
          // 建的时候不查；建好以后读一遍，起不来就当场说原因。
          const made = S.presets[String(p["id"])];
          if (made && !made.ok) toast(`预设建好了，但现在起不来：${made.error}`);
        }),
      ),
    updatePreset: async (p) => {
      const info = await api.updatePreset(p);
      await reloadPresets();
      return info;
    },
    reloadModels,
    rememberModel: (ref) => setGui((g) => ({ recentModels: pushRecent(g.recentModels, ref) })),
    deletePreset: async (id) => {
      await api.deletePreset(id);
      await reloadPresets();
    },
    pickFolder: () => loud(api.pickFolder()),
    blob: api.blobUrl,
    openPresets: (opts) =>
      guardedNav(() => {
        setView({ kind: "presets", id: opts?.id ?? null, isNew: opts?.isNew === true });
        // 进来先重读：预设文件可能刚在编辑器里改过。
        reloadPresets();
        reloadModels();
      }),
    openMemories: (ns) => guardedNav(() => setView({ kind: "memories", ns: ns ?? null })),
    openTools: (sec) =>
      guardedNav(() => {
        setView({ kind: "tools", sec: sec ?? "installed" });
        reloadDefs();
      }),
    closeAssetView: () => guardedNav(() => setView(null)),
    setLeaveGuard: (fn) => {
      leaveGuard = fn;
    },
    openDialog,
    closeDialog: () => {
      S.dialog = null;
      writeHash();
      schedule();
    },
    setTab: (n) => {
      S.tab = Math.max(0, Math.min(tabMax(focusKind), n));
      schedule();
    },
    setFilter: (f) => {
      S.filter = f;
      schedule();
    },
    setQuery: (q) => {
      S.query = q;
      schedule();
    },
    pin: (p) => setGui((g) => gs.pinFolder(g, p)),
    unpin: (p) => setGui((g) => gs.unpinFolder(g, p)),
    movePinned: (p, d) => setGui((g) => gs.movePinned(g, p, d)),
    reorderPinned: (from, to) => {
      return setGui((g) => {
        const a = g.pinned.findIndex((x) => gs.pathKey(x) === gs.pathKey(from));
        const b = g.pinned.findIndex((x) => gs.pathKey(x) === gs.pathKey(to));
        if (a < 0 || b < 0 || a === b) return {};
        const next = g.pinned.slice();
        const [it] = next.splice(a, 1);
        if (it !== undefined) next.splice(b, 0, it);
        return { pinned: next };
      });
    },
    makeCurrent: (preset, pid) => setGui((g) => gs.setCurrent(g, preset, pid)),
    goalSet: (id, text) =>
      loud(
        api.goalSet(id, text).then((r) => {
          goalsData.touch();
          if (r.warn) toast(`目标设好了，但没挂进会话：${r.warn}`);
        }),
      ),
    goalEnd: (id) => loud(api.goalEnd(id).then(() => goalsData.touch())),
    goalResume: (id) =>
      loud(
        api.goalResume(id).then((r) => {
          goalsData.touch();
          if (r.warn) toast(`续跑信寄出了，但目标没挂进会话：${r.warn}`);
        }),
      ),
    goalClear: (id) => loud(api.goalClear(id).then(() => goalsData.touch())),
    goalEdit: (id, text) => editGoal(id, text),
    goalReply: (id) => focusCompose(id),
    toast,
  };
  return { app, entries };
}

/* 弹窗的锚点：约定的按钮。 */
const ANCHORS = { chief: "btn-chief", newproc: "btn-newproc", openproj: "btn-open", projects: "btn-all", clean: "btn-clean", settings: "btn-settings" };
/** 写进地址栏 hash 的弹窗。别的弹窗要靠打开时传的东西，刷新以后还原不了。 */
const HASH_DIALOGS = ["chief", "newproc", "openproj", "projects", "clean", "settings", "memory"];

/** @param {string} name @param {Element | null} [anchor] @param {any} [props] */
function openDialog(name, anchor, props) {
  const el = anchor ?? document.getElementById(/** @type {any} */ (ANCHORS)[name] ?? "") ?? null;
  const r = el ? el.getBoundingClientRect() : null;
  if (name === "newproc" || name === "openproj") reloadPresets();
  // 这几个弹窗显示 key 状态：打开时重读，pi 里改了就是新的。
  if (["session", "switchmodel", "settings"].includes(name)) reloadModels();
  S.dialog = { name, rect: r ? { left: r.left, top: r.top, right: r.right, bottom: r.bottom } : null, props: props ?? null };
  writeHash();
  schedule();
}

async function reloadModels() {
  try {
    const r = await api.models();
    S.models = { providers: r.providers ?? [], auth: r.auth ?? { ok: true } };
    S.modelsError = null;
  } catch (e) {
    S.modelsError = e instanceof Error ? e.message : String(e);
  }
  schedule();
}

async function reloadPresets() {
  try {
    const list = await api.presets();
    S.presetList = list;
    S.presets = Object.fromEntries(list.map((p) => [p.id, p]));
    S.presetsReady = true;
    schedule();
  } catch (e) {
    toast(`读不到预设：${e instanceof Error ? e.message : e}`);
  }
}

/**
 * 读已装的工具定义。工具标签（项目概况的预设行、聚焦进程的概况）靠它把同一个 MCP 服务器的定义折成一个。
 * 读不到就不折：`S.defs` 一直是 null，标签原样逐个列。
 */
async function reloadDefs() {
  try {
    const r = await api.tools();
    S.defs = r.installed ?? [];
  } catch {
    // 读不到就不折，不弹提示：工具标签退回逐个列。
  }
  schedule();
}

/* ------------------------------------------------------------------ 键盘 */

let lastStopKey = 0;
/** 地址栏里带着的弹窗：等数据读到、按钮就位以后再开。 @type {string | null} */
let pendingDlg = null;
/** 地址栏里带着的记忆页的 ns。 @type {string | null} */
let pendingNs = null;

/** @param {KeyboardEvent} e @param {App} app */
function onKey(e, app) {
  const t = /** @type {HTMLElement | null} */ (e.target);
  const typing = !!t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable);
  if (app.dialog || confirmOpen()) return; // 弹窗自己处理 Esc 和 Tab。
  if (e.key === "Escape") {
    if (typing) /** @type {HTMLElement} */ (t).blur();
    return;
  }
  // Alt+P / Alt+M / Alt+T：开全局资产页（预设、记忆库、工具）。停在同一页时再按一次回项目现场。输入时不抢。
  // Alt+G：写信框在“寄信”和“设目标”之间拨档。输入时也管用。
  if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.key.toLowerCase() === "g" && app.focused && app.assetView === null) {
    e.preventDefault();
    toggleGoalMode(app.focused.id);
    return;
  }
  if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && !typing) {
    const k = e.key.toLowerCase();
    const kind = k === "p" ? "presets" : k === "m" ? "memories" : k === "t" ? "tools" : null;
    if (kind !== null) {
      e.preventDefault();
      if (app.viewKind === kind) app.closeAssetView();
      else if (k === "p") app.openPresets();
      else if (k === "m") app.openMemories();
      else app.openTools();
      return;
    }
  }
  if (e.altKey && !e.ctrlKey && !e.metaKey && /^[0-9]$/.test(e.key)) {
    e.preventDefault();
    if (e.key === "0") return app.openDialog("projects");
    const p = app.rail.pinned[Number(e.key) - 1];
    if (p) app.focusProject(p.key);
    return;
  }
  if (e.altKey && e.shiftKey && (e.key === "ArrowUp" || e.key === "ArrowDown") && app.project && app.project.pinnedIndex >= 0) {
    e.preventDefault();
    app.movePinned(app.project.path, e.key === "ArrowUp" ? -1 : 1);
    return;
  }
  if (e.altKey && !e.shiftKey && (e.key === "ArrowUp" || e.key === "ArrowDown") && app.view && app.assetView === null) {
    e.preventDefault();
    const ids = railIds(app.view, app.gui, app.query);
    const i = app.focusedId ? ids.indexOf(app.focusedId) : -1;
    const n = ids[Math.max(0, Math.min(ids.length - 1, i + (e.key === "ArrowUp" ? -1 : 1)))];
    if (n) app.focusProcess(n);
    return;
  }
  // 资产页盖着项目调度台：看不见的详情栏选项卡和聚焦进程都不盲动。
  if (e.ctrlKey && !e.altKey && /^[1-4]$/.test(e.key) && app.assetView === null) {
    e.preventDefault();
    // 项目只有三页：Ctrl+4 不动。
    if (Number(e.key) - 1 <= tabMax(app.focusKind)) app.setTab(Number(e.key) - 1);
    return;
  }
  if (e.ctrlKey && !e.altKey && e.key.toLowerCase() === "n") {
    e.preventDefault();
    app.openDialog("newproc");
    return;
  }
  if (e.ctrlKey && !e.altKey && e.key === ",") {
    e.preventDefault();
    app.openDialog("settings");
    return;
  }
  if (e.ctrlKey && !e.altKey && e.key.toLowerCase() === "k") {
    e.preventDefault();
    app.openDialog("chief");
    return;
  }
  if (e.ctrlKey && e.key === "." && app.focused && app.assetView === null) {
    e.preventDefault();
    const now = Date.now();
    if (now - lastStopKey < 700) {
      lastStopKey = 0;
      if (app.focused.status === "running") app.stop(app.focused.id);
    } else {
      lastStopKey = now;
      app.toast(stopToast(briefOf(app.goals[app.focused.id])));
    }
    return;
  }
  if (e.key === "/" && !typing && !e.ctrlKey && !e.altKey) {
    const el = document.getElementById("compose-input");
    if (el) {
      e.preventDefault();
      el.focus();
    }
  }
}

/* ------------------------------------------------------------------ 根组件 */

function Root() {
  const [, setN] = useState(0);
  bump = () => setN((n) => n + 1);

  useEffect(() => {
    const tick = setInterval(() => {
      S.now = Date.now();
      schedule();
    }, 1000);
    const r0 = routeOf(location.hash);
    const h = r0.hash;
    S.route = r0.route;
    S.view = r0.view;
    if (h.proc) follow(h.proc);
    api.getState().then(
      (s) => {
        S.gui = gs.normalizeState(s);
        S.guiReady = true;
        schedule();
      },
      (e) => toast(`读不到界面数据：${e instanceof Error ? e.message : e}`),
    );
    reloadPresets();
    reloadModels();
    reloadDefs();
    const conn = createConn({
      reply: onReply,
      status: (s, msg) => {
        if (s !== "online") S.psFresh = false;
        // 预设经服务的 check 读：服务不在时读不到，连上了再读。
        if (s === "online" && !S.presetsReady) reloadPresets();
        S.status = s;
        S.statusMsg = msg ?? "";
        schedule();
      },
    });
    const onHash = () => {
      const x = routeOf(location.hash);
      S.route = x.route;
      S.view = x.view;
      if (x.route.proc) follow(x.route.proc);
      schedule();
    };
    const onFocus = () => {
      reloadPresets();
      refreshGui();
      // 别的客户端（命令行、另一个页面）可能改过会话快照。
      if (S.status === "online") loadSnaps(null);
    };
    const onVis = () => {
      if (!document.hidden) refreshGui();
    };
    const resync = setInterval(refreshGui, 30000);
    window.addEventListener("hashchange", onHash);
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVis);
    pendingDlg = h.dlg;
    pendingNs = h.ns;
    jobsData.start();
    goalsData.start();
    return () => {
      jobsData.stop();
      goalsData.stop();
      clearInterval(tick);
      clearInterval(resync);
      document.removeEventListener("visibilitychange", onVis);
      conn.stop();
      window.removeEventListener("hashchange", onHash);
      window.removeEventListener("focus", onFocus);
    };
  }, []);

  if (dirty || !SIDE) {
    const c = compute();
    const asset = c.app.assetView;
    SIDE = {
      app: c.app,
      entries: c.entries,
      rail: html`<${Rail} app=${c.app} />`,
      // 开着资产页时进程栏和详情栏都不画：那两份 vnode 没必要生成。
      list: asset === null ? html`<${ProcList} app=${c.app} />` : null,
      insp: asset === null ? html`<${Inspector} app=${c.app} />` : null,
    };
    dirty = false;
  }
  const { app, entries } = SIDE;
  LAST = app;

  // 已经删掉的进程，清掉界面数据里它们的键，文件才不会越长越大。
  useEffect(() => {
    if (!app.ready || !S.gotPs || Date.now() < S.guiFailUntil) return;
    const live = S.store.procs;
    const first = S.firstPrune;
    const stale = (/** @type {string} */ id) => !live[id] && (first || S.ever.has(id));
    S.firstPrune = false;
    if (Object.keys(gs.prunePatch(S.gui, stale)).length > 0) setGui((g) => gs.prunePatch(g, stale));
  });
  // 临时进程的标题：没缓存的去读第 1 段。
  useEffect(() => {
    if (!app.ready) return;
    for (const e of entries) if (e.kind === "temp" && S.gui.titles[e.id] === undefined) peeker.wantTitle(e.id);
  });
  // 聚焦的进程要读全。
  useEffect(() => {
    if (app.focusedId && app.store.procs[app.focusedId]) follow(app.focusedId);
  }, [app.focusedId, !!(app.focusedId && app.store.procs[app.focusedId])]);
  useEffect(() => {
    if (pendingDlg && app.ready && app.status === "online") {
      const name = pendingDlg;
      const ns = pendingNs;
      pendingDlg = null;
      pendingNs = null;
      // 记忆页没有 ns 就开不了，当没有这个弹窗。
      if (name === "memory") {
        if (ns) setTimeout(() => openDialog(name, undefined, { ns }), 60);
      } else setTimeout(() => openDialog(name), 60);
    }
  });
  // 聚焦进程的任务数据：每次渲染以后告诉它现在的阶段、放手的任务、任务页和查看器开没开（什么时候读见 jobsdata.js）。
  useEffect(() => {
    const id = app.focusedId;
    const rec = id ? S.store.procs[id] : undefined;
    jobsData.sync({ self: rec?.self ?? null, pageOpen: app.assetView === null && app.focusKind === "process" && app.tab === PROC_TAB.jobs, viewing: app.jobView !== null, liveEmpty: id ? streamingOutput(S.store, id) === "" : true });
  });
  // 聚焦进程的目标数据：换了聚焦就读；“目标”页开着时每 2 秒读。
  useEffect(() => {
    goalsData.sync({ id: app.focusedId, pageOpen: app.assetView === null && app.focusKind === "process" && app.tab === PROC_TAB.goal });
  });
  // 换了聚焦的进程，任务查看器关掉。
  useEffect(() => {
    if (S.jobView !== null && S.jobView.process !== app.focusedId) {
      S.jobView = null;
      jobOpener = null;
      schedule();
    }
  });
  // 键盘。
  useEffect(() => {
    const f = (/** @type {KeyboardEvent} */ e) => onKey(e, /** @type {App} */ (LAST));
    window.addEventListener("keydown", f);
    return () => window.removeEventListener("keydown", f);
  }, []);

  const d = app.dialog;
  const close = app.closeDialog;
  const asset = app.assetView;
  const main =
    asset !== null
      ? null
      : app.focusKind === "process"
        ? html`<${ProcessView} key=${app.focusedId} app=${app} />`
        : app.focusKind === "project"
          ? html`<${ProjectView} app=${app} />`
          : html`<${Empty} app=${app} />`;
  const assetPage = asset === null ? null : asset.kind === "presets" ? html`<${PresetsPage} app=${app} />` : asset.kind === "memories" ? html`<${MemoriesPage} app=${app} />` : html`<${ToolsPage} app=${app} />`;

  return html`<div class="shell">
    ${SIDE.rail}
    ${asset !== null
      ? html`<div class="shell-body asset-shell">${assetPage}</div>`
      : html`<div class="shell-body">
          ${SIDE.list}
          <main class="main" aria-label="主区">${main}</main>
          ${SIDE.insp}
        </div>`}
    ${d && d.name === "chief" && html`<${ChiefDialog} app=${app} onClose=${close} />`}
    ${d && d.name === "newproc" && html`<${NewProcDialog} app=${app} onClose=${close} />`}
    ${d && d.name === "openproj" && html`<${OpenProjDialog} app=${app} onClose=${close} />`}
    ${d && d.name === "projects" && html`<${ProjectsDialog} app=${app} onClose=${close} />`}
    ${d && d.name === "clean" && html`<${CleanDialog} app=${app} onClose=${close} />`}
    ${d && d.name === "settings" && html`<${SettingsDialog} app=${app} onClose=${close} />`}
    ${d && d.name === "session" && html`<${SessionDialog} app=${app} onClose=${close} />`}
    ${d && d.name === "switchmodel" && html`<${SwitchModelDialog} app=${app} onClose=${close} />`}
    ${d && d.name === "memory" && html`<${MemoryDialog} app=${app} onClose=${close} />`}
    ${d && d.name === "diff" && html`<${DiffDialog} app=${app} onClose=${close} />`}
    <${ConfirmLayer} app=${app} />
    <${TipLayer} />
    <${Notifier} app=${app} />
    <${MenuLayer} />
    <${ServiceBanner} app=${app} />
    ${app.status !== "online" && html`<div class="conn" role="status">${app.status === "connecting" ? "正在连接 tau 服务…" : html`和 tau 服务断开了：${S.statusMsg}。正在重连 <${StartServiceButton} app=${app} />`}</div>`}
    ${S.toastMsg && html`<div class="toast" role="status" key=${S.toastMsg.id}>${S.toastMsg.text}</div>`}
  </div>`;
}

/** 还没有任何项目。 @param {{ app: App }} p */
function Empty({ app }) {
  if (!app.ready) return html`<div class="pending" aria-busy="true"></div>`;
  return html`<div class="empty">
    <span class="num" style="font-size:96px;color:var(--tx);opacity:.18">00</span>
    <h2>还没有项目</h2>
    <p>项目就是一个文件夹。打开一个文件夹，把它的进程归到一起。</p>
    <${Pill} kind="dark" icon="plus" label="打开项目" onClick=${(/** @type {Event} */ e) => app.openDialog("openproj", /** @type {Element} */ (e.currentTarget))} />
  </div>`;
}

render(html`<${Root} />`, /** @type {HTMLElement} */ (document.getElementById("app")));
