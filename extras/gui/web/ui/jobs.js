// 任务的界面（D117）：任务坞、详情栏的“任务”页、结束任务的两步确认。查看器在 `jobview.js`。
// 数据都从 `app.jobs` 来（`app.js` 的 `jobTable`）：事实在 `lib/jobs.js`，这里不解析消息、不按工具名猜。
import { html, Tex, Stats, Sec, Note, pad2, useEffect, useRef, useState } from "./common.js";
import { commandFirstLine, ENDED_MAX, jobCounts, jobElapsed, jobFailed, jobOutputText, outcomeLabel, pageRows, projectJobs, runningRows, stateLabel } from "../lib/jobs.js";
import { lastLines } from "../lib/joblog.js";
import { formatBytes, formatClock, formatElapsed } from "../lib/format.js";
import { tailLines } from "../lib/stream.js";

/**
 * 一个任务现在跑了多久（毫秒）。已放手的从投影算，等待中的从进程开始这次调用算（`self.since`，没有就从调用所在的消息算），结束的取通知给的用时；算不出是 null。
 * @param {import("../app.js").App} app @param {string} id @param {import("../lib/jobs.js").JobRow} row
 */
export function rowElapsed(app, id, row) {
  const e = app.entryOf(id);
  const since = row.state === "waiting" ? (e?.self.since ?? null) : null;
  return jobElapsed(row, { now: app.now, seenAt: app.store.procs[id]?.seenAt ?? null, waitingSince: row.state === "waiting" && e ? app.describe(e).since : null, startedAt: since === null ? null : app.clock(since) });
}

/**
 * “多久前有过输出”的文字。磁盘清单的时间是服务那台机器的时钟，换成页面时钟再比：`app.clock`。
 * @param {import("../app.js").App} app @param {import("../lib/jobs.js").JobRow} row
 */
export function rowOutputAgo(app, row) {
  return jobOutputText(row, row.mtime === null ? null : app.now - app.clock(row.mtime));
}

/**
 * 声明这里要显示在跑任务的末尾预览：挂载时开始读（每 2 秒），卸载时撤销。没人声明就不读。
 * 命令条、任务页都要先调它。`on` 为假时不声明（这一处暂时用不上预览）。
 * @param {import("../app.js").App} app
 * @param {boolean} [on]
 */
export function useJobTails(app, on = true) {
  useEffect(() => (on ? app.watchJobTails() : undefined), [on]);
}

/**
 * 在跑任务的最后几行输出：等待中的先看命令边跑边写的实时输出，没有就看文件末尾；已放手的看文件末尾。
 * @param {import("../app.js").App} app @param {string} id @param {import("../lib/jobs.js").JobRow} row @param {number} n 要几行
 * @returns {string[]}
 */
export function jobTail(app, id, row, n) {
  const live = row.state === "waiting" ? app.streamOutput(id) : "";
  if (live !== "") return lastLines(tailLines(live, n * 4).text, n);
  return lastLines(app.jobs.tails[row.n] ?? "", n);
}

/**
 * 结束任务的键，两步确认：点一下变成“确认结束”，3 秒不点还原；再点才发 `job_stop`。
 * 只对已放手的任务有效。已经在结束中的写“结束中”，不能点。
 * `variant`：`bay` 任务坞里的小键，`card` 任务页卡片底下的链接，`bar` 查看器工具条里的键。
 * @param {{ app: import("../app.js").App, process: string, row: import("../lib/jobs.js").JobRow, variant?: "bay" | "card" | "bar" }} p
 */
export function StopKey({ app, process, row, variant = "bay" }) {
  const [armed, setArmed] = useState(false);
  const timer = useRef(/** @type {any} */ (0));
  useEffect(() => () => clearTimeout(timer.current), []);
  // 任务号换了（组件复用）或已经在结束了：还原。
  useEffect(() => {
    clearTimeout(timer.current);
    setArmed(false);
  }, [row.n, row.state]);
  const cls = variant === "bay" ? "jb-kill" : variant === "card" ? "link k" : "jk k-warn";
  if (row.state === "stopping") return html`<button type="button" class=${`${cls} stopping`} disabled title="已经要求结束，等它退出">结束中</button>`;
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
    app.stopJob(process, row.n).catch(() => {});
  };
  return html`<button type="button" class=${`${cls}${armed ? " armed" : ""}`} aria-label=${armed ? `确认结束任务 ${row.n}` : `结束任务 ${row.n}`} title=${armed ? "再点一下就结束它（3 秒内）" : "结束这个任务"} onClick=${click}>${armed ? "确认结束" : variant === "bay" ? "结束" : "结束任务"}</button>`;
}

/* ------------------------------------------------------------------ 任务坞 */

/** 一块：任务号、命令、状态、跑了多久、多久前有过输出。点它打开查看器。 */
function Bay({ app, id, row }) {
  const waiting = row.state === "waiting";
  const el = rowElapsed(app, id, row);
  const out = rowOutputAgo(app, row);
  const first = commandFirstLine(row.command);
  const tag = stateLabel(row.state);
  return html`<div class=${`jbay ${waiting ? "w" : "h"} in`} role="listitem">
    <button type="button" class="jb-hit" aria-label=${`任务 ${row.n}：${first}，${tag}，看输出`} onClick=${(/** @type {Event} */ ev) => app.openJob(id, row.n, /** @type {HTMLElement} */ (ev.currentTarget))}></button>
    <span class="jb-bar" aria-hidden="true"></span>
    <div class="jb-no" aria-hidden="true"><span class="label">JOB</span><span class="num">${row.n}</span></div>
    <div class="jb-tx">
      <span class="jb-cmd mono ell" title=${row.command ?? ""}>${first === "" ? "（命令不详）" : first}</span>
      <span class="jb-meta">
        <span class=${`jb-tag ${waiting ? "w" : "h"}`}>${tag}</span>
        ${el !== null && html`<span class="mono jb-time"><i aria-hidden="true"></i><b>${formatElapsed(el)}</b></span>`}
        ${out !== "" && html`<span class="jb-out ell">${out}</span>`}
      </span>
    </div>
    <div class="jb-act">${waiting ? html`<span class="jb-hint" title="模型正在等它。要结束它，用铭牌上的“停止”：这一轮停下，命令一起结束。">停止这一轮可结束</span>` : html`<${StopKey} app=${app} process=${id} row=${row} variant="bay" />`}</div>
  </div>`;
}

/**
 * 写信框上方的任务坞：聚焦的进程有等待中、已放手、结束中的任务时才出现。进程空闲但还有任务在跑时它照样在。
 * @param {{ app: import("../app.js").App, e: import("../lib/derive.js").Entry }} p
 */
export function JobDock({ app, e }) {
  const rows = app.jobs.process === e.id ? runningRows(app.jobs.rows) : [];
  if (rows.length === 0) return null;
  const c = app.jobs.counts;
  return html`<section class="jdock" aria-label="任务坞">
    <div class="jd-grid">
      <div class="jd-side">
        <${Tex} kind="tx-dots-d" mask="linear-gradient(180deg, transparent 10%, #000 100%)" />
        <div class="dk-lbl"><span class="dk-letter">TASKS</span><span class="dk-tick" aria-hidden="true"></span></div>
        <div class="jd-cnt">
          <span class="num jd-big on">${pad2(c.running)}</span>
          <span class="jd-sub"><b>在跑</b><span class="mono">等待 ${c.waiting} · 放手 ${c.released}</span></span>
        </div>
      </div>
      <div class="jd-bays" role="list" aria-label="在跑的任务">${rows.map((r) => html`<${Bay} key=${r.n} app=${app} id=${e.id} row=${r} />`)}</div>
    </div>
  </section>`;
}

/* ------------------------------------------------------------------ 详情栏的“任务”页 */

/** @param {string[]} lines */
function Pre({ lines }) {
  if (lines.length === 0) return html`<p class="jc-none">还没有输出</p>`;
  return html`<pre class="jc-pre mono">${lines.join("\n")}</pre>`;
}

/** 一张任务卡。在跑的写输出的最后 2 行；结束的写结束的时刻、用时、输出大小。 */
function Card({ app, id, row }) {
  const running = row.state !== "ended";
  const el = rowElapsed(app, id, row);
  const failed = jobFailed(row);
  const stopped = row.outcome?.status === "stopped";
  const kind = running ? "run" : failed || stopped ? "bad" : "ok";
  const tag = running ? stateLabel(row.state) : outcomeLabel(row.outcome) || "已结束";
  const watching = app.jobView?.process === id && app.jobView.n === row.n;
  const gone = !row.hasFile;
  const state =
    row.state === "waiting"
      ? "模型停在这条调用上，等它出结果。结束后直接回到那条调用，没有通知。"
      : row.state === "released"
        ? "已放手：模型接着在做别的事。结束时进程会收到一条通知。"
        : row.state === "stopping"
          ? "已经要求结束，等它退出。"
          : [row.mtime !== null ? `结束于 ${formatClock(app.clock(row.mtime))}` : "", row.ms !== null ? `用时 ${formatElapsed(row.ms)}` : "", row.size !== null ? formatBytes(row.size) : ""].filter(Boolean).join(" · ");
  const out = rowOutputAgo(app, row);
  return html`<li class=${`jcard ${kind}${watching ? " watching" : ""}`}>
    <span class=${`jc-bar${running ? " pulse" : ""}`} aria-hidden="true"></span>
    <div class="jc-h"><span class="num jc-no">${row.n}</span><span class=${`jc-tag${row.state === "waiting" ? " solid" : ""}`}>${tag}</span>${el !== null && html`<span class="mono jc-time">${formatElapsed(el)}</span>`}</div>
    ${row.command !== null && html`<div class="mono jc-cmd ell" title=${row.command}>${commandFirstLine(row.command)}</div>`}
    <p class="jc-state">${state}${running && out !== "" ? ` ${out}。` : ""}</p>
    ${running && html`<${Pre} lines=${jobTail(app, id, row, 2)} />`}
    <div class="jc-f">
      <button type="button" class="link" disabled=${gone} title=${gone ? "输出文件不在了" : "在查看器里看完整输出"} onClick=${(/** @type {Event} */ ev) => app.openJob(id, row.n, /** @type {HTMLElement} */ (ev.currentTarget))}>${gone ? "输出文件不在了" : "看输出"}</button>
      ${row.state === "released" || row.state === "stopping" ? html`<${StopKey} app=${app} process=${id} row=${row} variant="card" />` : null}
    </div>
  </li>`;
}

/** 聚焦进程的任务页：顶上三个数，在跑和已结束两段。 @param {{ app: import("../app.js").App }} p */
function ProcJobs({ app }) {
  useJobTails(app);
  const id = app.focusedId;
  if (id === null) return html`<${Note}>没有聚焦的进程。<//>`;
  const j = app.jobs;
  const rows = j.process === id ? pageRows(j.rows, j.loaded) : [];
  const c = jobCounts(rows);
  const run = runningRows(rows);
  const ended = rows.filter((r) => r.state === "ended");
  const shown = ended.slice(0, ENDED_MAX);
  return html`<div class="ipage">
    <${Stats}
      items=${[
        { en: "RUNNING", label: "在跑", value: c.running, hot: c.running > 0 },
        { en: "ENDED", label: "已结束", value: c.ended },
        { en: "FAILED", label: "失败", value: c.failed, warn: c.failed > 0 },
      ]}
    />
    <div class="ibody">
      <${Note}>bash 启动的每条命令都是一个任务，完整输出在一个文件里，留 7 天。<span class="fg">等待中</span>：模型停在这条调用上。<span class="fg">已放手</span>：模型接着干别的，任务照跑。<//>
      <section class="isection">
        <${Sec} zh="在跑" en="RUNNING" right=${c.running} />
        ${run.length === 0 ? html`<${Note}>没有在跑的任务。<//>` : html`<ul class="jlist">${run.map((r) => html`<${Card} key=${r.n} app=${app} id=${id} row=${r} />`)}</ul>`}
      </section>
      <section class="isection">
        <${Sec} zh="已结束" en="ENDED" right=${ended.length > shown.length ? `${shown.length}/${ended.length}` : ended.length} />
        ${!j.loaded ? html`<${Note}>读取中…<//>` : shown.length === 0 ? html`<${Note}>没有已结束的任务。<//>` : html`<ul class="jlist">${shown.map((r) => html`<${Card} key=${r.n} app=${app} id=${id} row=${r} />`)}</ul>`}
      </section>
    </div>
  </div>`;
}

/** 聚焦项目的任务页：各进程已放手、还在跑的任务，只读投影。点一行，聚焦那个进程并打开查看器。 @param {{ app: import("../app.js").App }} p */
function ProjJobs({ app }) {
  const entries = app.project?.entries ?? [];
  const list = projectJobs(entries.map((e) => e.self));
  const procs = new Set(list.map((j) => j.process)).size;
  const stopping = list.filter((j) => j.stopping).length;
  return html`<div class="ipage">
    <${Stats}
      items=${[
        { en: "RUNNING", label: "在跑", value: list.length, hot: list.length > 0 },
        { en: "PROCS", label: "进程", value: procs },
        { en: "ENDING", label: "结束中", value: stopping },
      ]}
    />
    <div class="ibody">
      <${Note}>这里只列已放手、还在跑的任务，来自进程的投影。等待中的和已结束的在各个进程自己的任务页里看。<//>
      <section class="isection">
        <${Sec} zh="在跑" en="RUNNING" right=${list.length} />
        ${list.length === 0
          ? html`<${Note}>这个项目里没有已放手的任务。<//>`
          : html`<ul class="jlist">${list.map((j) => {
              const en = app.entryOf(j.process);
              const seen = app.store.procs[j.process]?.seenAt ?? null;
              const el = j.age + (seen === null ? 0 : Math.max(0, app.now - seen));
              return html`<li key=${`${j.process}:${j.n}`}>
                <button type="button" class=${`pj-row${j.stopping ? " stopping" : ""}`} onClick=${(/** @type {Event} */ ev) => app.openJob(j.process, j.n, /** @type {HTMLElement} */ (ev.currentTarget))} aria-label=${`进程 ${en?.name ?? j.process} 的任务 ${j.n}：${commandFirstLine(j.command)}，看输出`}>
                  <span class="jc-bar pulse" aria-hidden="true"></span>
                  <span class="num pj-no">${j.n}</span>
                  <span class="pj-tx">
                    <span class="pj-who"><b>${en?.name ?? j.process}</b><span class="mono dim">${j.process}</span>${j.stopping && html`<span class="jc-tag">结束中</span>`}</span>
                    <span class="mono pj-cmd ell" title=${j.command}>${commandFirstLine(j.command)}</span>
                  </span>
                  <span class="mono pj-t">${formatElapsed(el)}</span>
                </button>
              </li>`;
            })}</ul>`}
      </section>
    </div>
  </div>`;
}

/** 详情栏的“任务”页：聚焦进程看它的任务，聚焦项目看项目里在跑的。 @param {{ app: import("../app.js").App }} p */
export function JobsPage({ app }) {
  if (app.focusKind === "process") return html`<${ProcJobs} app=${app} />`;
  if (app.focusKind === "project") return html`<${ProjJobs} app=${app} />`;
  return html`<${Note}>还没有项目，先打开一个。<//>`;
}

/** 选项卡上的小计数：在跑的任务数，从投影算，不读磁盘（所以不含等待中的那一条）。 @param {import("../app.js").App} app */
export function jobTabCount(app) {
  if (app.focusKind === "process") return app.focused?.self.jobs?.length ?? 0;
  if (app.focusKind === "project") return projectJobs((app.project?.entries ?? []).map((e) => e.self)).length;
  return 0;
}
