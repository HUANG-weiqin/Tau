// 任务查看器：盖住主区，看一个任务的完整输出（docs/design/gui.md 7.16）。
// 读文件的状态机在 `lib/jobreader.js`（窗口、往前读、丢远的一头、什么时候停）；这里只管画：
// 虚拟滚动（每行一样高，只画看得见的那些行）、搜索、小地图、底栏、键盘。键盘和焦点照 `ui/mermaid.js` 的全屏查看器。
import { useMemo } from "preact/hooks";
import * as api from "../api.js";
import { html, Tex, useEffect, useLayoutEffect, useRef, useState, copyText, useFlash } from "./common.js";
import { confirmOpen } from "./remove.js";
import { StopKey, rowElapsed, rowOutputAgo } from "./jobs.js";
import { createJobReader, scrolledToTop } from "../lib/jobreader.js";
import { errorLines, KEEP_MAX, minimap, searchLines, stripControl, virtualRange, windowFacts, windowLines } from "../lib/joblog.js";
import { jobStatus } from "../lib/jobs.js";
import { formatBytes, formatClock, formatElapsed } from "../lib/format.js";

/** 每行的高度。要和 css 的 `.vl` 一致。 */
const ROW = 20;
/** 正文上下各留的空白（在滚动区里，跟着滚）。 */
const TOP_PAD = 8;
const BOTTOM_PAD = 28;
/** 行号那一栏的宽度；没从文件开头读起时不写行号，栏收窄。 */
const GUT_NUM = 66;
const GUT_NONE = 18;
/** 长度按等宽字的列数算，宽字符（中日韩、全角）算两列。 */
const WIDE = /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹯＀-｠￠-￦]/g;

/** 任务输出文件的位置，写给人看的（D117 定的）。 @param {string} id @param {number | null} createdAt @param {number} n */
export function jobFilePath(id, createdAt, n) {
  return `~/.tau/extras/shell/${id}.${createdAt ?? "?"}/${n}.log`;
}

/** @param {readonly string[]} lines 最宽的一行占多少列。 */
function maxCols(lines) {
  let m = 0;
  for (const l of lines) {
    let c = l.length;
    if (c > 0 && /[^\x00-\x7f]/.test(l)) c += l.match(WIDE)?.length ?? 0;
    if (c > m) m = c;
  }
  return m;
}

/** @param {number} ms */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * @param {{ app: import("../app.js").App, e: import("../lib/derive.js").Entry, n: number }} p
 */
export function JobViewer({ app, e, n }) {
  const id = e.id;
  const rows = app.jobs.rows;
  const row = rows.find((x) => x.n === n) ?? null;
  const createdAt = app.jobs.createdAt;
  const [, setTick] = useState(0);
  const [q, setQ] = useState("");
  const [hit, setHit] = useState(0);
  const [cmdOpen, setCmdOpen] = useState(false);
  const [mapH, setMapH] = useState(0);
  const [copyLabel, flashCopy] = useFlash("复制");
  const [pathLabel, flashPath] = useFlash("复制路径");
  const root = useRef(/** @type {HTMLElement | null} */ (null));
  const scroller = useRef(/** @type {HTMLElement | null} */ (null));
  const input = useRef(/** @type {HTMLInputElement | null} */ (null));
  const canvas = useRef(/** @type {HTMLCanvasElement | null} */ (null));
  const mapBox = useRef(/** @type {HTMLElement | null} */ (null));
  /** 不进渲染的可变状态：滚到哪、跟没跟、字宽。 */
  const R = useRef({ top: 0, vh: 600, follow: true, seen: 0, charW: 7.5, lines: 0, olderBusy: false, copying: false, dead: false });
  const r = R.current;
  const live = useRef({ app, row, createdAt, q });
  live.current = { app, row, createdAt, q };
  const bump = () => {
    if (!r.dead) setTick((t) => t + 1);
  };
  useEffect(
    () => () => {
      r.dead = true;
    },
    [],
  );

  const reader = useRef(/** @type {ReturnType<typeof createJobReader> | null} */ (null));
  if (reader.current === null) {
    reader.current = createJobReader({
      read: (range) => api.jobRead(id, /** @type {number} */ (live.current.createdAt), n, range),
      onChange: () => {
        const sh = reader.current?.takeShift() ?? 0;
        // 前面多了或少了几行：眼前的内容不能跳。
        if (sh !== 0) {
          r.top = Math.max(0, r.top + sh * ROW);
          r.seen += sh;
        }
        bump();
      },
      // 超过上限要丢一头：跟着末尾时丢开头；否则看眼前离哪头近。
      anchor: () => (r.follow || r.top + r.vh / 2 - TOP_PAD > (r.lines * ROW) / 2 ? "tail" : "head"),
      ended: () => live.current.row?.state === "ended",
      following: () => r.follow,
    });
  }
  const rd = /** @type {NonNullable<typeof reader.current>} */ (reader.current);
  const st = rd.get();
  const facts = windowFacts(st.win);
  const done = rd.done();

  // 窗口变了才重算行、出错行、最宽的一行；滚动只改要画的范围。
  const lm = useMemo(() => {
    const { lines, more } = windowLines(st.win);
    return { lines, more, errs: errorLines(lines), cols: maxCols(lines) };
  }, [st.win]);
  r.lines = lm.lines.length;
  const hits = useMemo(() => searchLines(lm.lines, q), [lm, q]);
  const byLine = useMemo(() => {
    /** @type {Map<number, [{ line: number, start: number, end: number }, number][]>} */
    const m = new Map();
    hits.forEach((h, k) => {
      const a = m.get(h.line);
      if (a) a.push([h, k]);
      else m.set(h.line, [[h, k]]);
    });
    return m;
  }, [hits]);
  const errSet = useMemo(() => new Set(lm.errs), [lm]);
  const cur = hits.length > 0 ? Math.min(hit, hits.length - 1) : -1;

  const total = lm.lines.length;
  const sheetH = TOP_PAD + total * ROW + BOTTOM_PAD;
  const bottomTop = Math.max(0, sheetH - r.vh);
  const following = r.follow && !st.tailDropped;
  if (following) {
    r.top = bottomTop;
    r.seen = total;
  }
  const range = virtualRange({ scrollTop: r.top - TOP_PAD, viewport: r.vh, rowHeight: ROW, total, overscan: 8 });
  const gut = facts.fromStart ? GUT_NUM : GUT_NONE;
  const firstVisible = Math.max(0, Math.floor((r.top - TOP_PAD) / ROW));
  const lastVisible = Math.min(total, Math.ceil((r.top - TOP_PAD + r.vh) / ROW));

  /** 滚到这个位置（滚动区的 scrollTop）；到了底就重新跟着。 @param {number} t */
  const goTop = (t) => {
    r.top = Math.max(0, Math.min(t, bottomTop));
    r.follow = r.top >= bottomTop - 6 && !rd.get().tailDropped;
    bump();
  };
  const stickEnd = () => {
    if (rd.get().tailDropped) {
      // 末尾被丢了：回到末尾，重新读。
      r.follow = true;
      void rd.open();
      return;
    }
    r.follow = true;
    bump();
  };
  /** 把某一处命中移到眼前。 @param {number} k */
  const reveal = (k) => {
    const h = hits[k];
    if (!h) return;
    setHit(k);
    r.follow = false;
    r.top = Math.max(0, Math.min(h.line * ROW + TOP_PAD - r.vh / 2, bottomTop));
    const el = scroller.current;
    if (el) {
      const x = gut + h.start * r.charW;
      if (x < el.scrollLeft + gut || x > el.scrollLeft + el.clientWidth - 120) el.scrollLeft = Math.max(0, x - el.clientWidth / 3);
    }
    bump();
  };
  /** @param {number} dir */
  const step = (dir) => {
    if (hits.length === 0) return;
    reveal((cur + dir + hits.length) % hits.length);
  };
  /** @param {string} v */
  const onQuery = (v) => {
    setQ(v);
    const hs = searchLines(lm.lines, v);
    if (hs.length === 0) return;
    // 从眼前往后第一处；后面没有就从头。
    const k = hs.findIndex((h) => h.line >= firstVisible);
    const at = k >= 0 ? k : 0;
    setHit(at);
    const h = /** @type {{ line: number, start: number }} */ (hs[at]);
    r.follow = false;
    r.top = Math.max(0, Math.min(h.line * ROW + TOP_PAD - r.vh / 2, bottomTop));
    bump();
  };

  // 读：先读末尾一块，然后每秒接着读，读完（退出码有了、读到末尾）就不再读。出错的、还没读到的每秒重试。
  useEffect(() => {
    if (createdAt === null) return;
    let alive = true;
    (async () => {
      await rd.open();
      while (alive) {
        await sleep(1000);
        if (!alive || document.hidden) continue;
        const s = rd.get();
        if (s.status === "gone") return;
        if (s.status !== "ok") await rd.open();
        else if (!rd.done()) await rd.poll();
      }
    })();
    return () => {
      alive = false;
    };
  }, [createdAt]);

  // 往回读前一块：只由用户的动作调（往上滚到顶、Home、点“读前面”），渲染本身不触发。
  // 用户要往前看，就不再跟到末尾；读的时候往回读也不会丢末尾（reader 的 following）。
  const readOlder = () => {
    const s = rd.get();
    if (r.olderBusy || s.status !== "ok" || windowFacts(s.win).fromStart) return;
    r.olderBusy = true;
    r.follow = false;
    bump();
    void rd.older().then(() => {
      r.olderBusy = false;
    });
  };

  // 把滚动区的位置对到 r.top；量视口高度和字宽。
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    if (el.clientHeight > 0 && Math.abs(el.clientHeight - r.vh) > 0.5) {
      r.vh = el.clientHeight;
      bump();
    }
    if (Math.abs(el.scrollTop - r.top) > 0.5) el.scrollTop = r.top;
  });
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const c = document.createElement("canvas").getContext("2d");
    if (c) {
      c.font = getComputedStyle(el).font;
      const w = c.measureText("0000000000").width / 10;
      if (w > 0) r.charW = w;
    }
    const ro = new ResizeObserver(() => {
      if (el.clientHeight > 0 && Math.abs(el.clientHeight - r.vh) > 0.5) {
        r.vh = el.clientHeight;
        bump();
      }
      if (mapBox.current) setMapH(mapBox.current.clientHeight);
    });
    ro.observe(el);
    if (mapBox.current) {
      ro.observe(mapBox.current);
      setMapH(mapBox.current.clientHeight);
    }
    el.focus({ preventScroll: true });
    return () => ro.disconnect();
  }, []);

  // 小地图：窗口变了、搜索变了才重画。
  useEffect(() => {
    const cv = canvas.current;
    const box = mapBox.current;
    if (!cv || !box) return;
    const W = box.clientWidth;
    const H = box.clientHeight;
    if (!W || !H) return;
    const dpr = window.devicePixelRatio || 1;
    if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) {
      cv.width = Math.round(W * dpr);
      cv.height = Math.round(H * dpr);
    }
    const c = cv.getContext("2d");
    if (!c) return;
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, W, H);
    const css = getComputedStyle(document.documentElement);
    const color = (/** @type {string} */ k) => css.getPropertyValue(k).trim();
    const cells = minimap(lm.lines, H, { errors: lm.errs, hits });
    if (cells.length === 0) return;
    const ch = H / cells.length;
    cells.forEach((cell, i) => {
      const y = i * ch;
      const h = Math.max(1, ch - 0.5);
      if (cell.width === 0 && !cell.error && !cell.hit) return;
      if (cell.hit) {
        c.fillStyle = color("--acc");
        c.globalAlpha = 1;
        c.fillRect(0, y, W, Math.max(2, h));
      } else if (cell.error) {
        c.fillStyle = color("--warn");
        c.globalAlpha = 1;
        c.fillRect(2, y, W - 4, Math.max(2, h));
      } else {
        c.fillStyle = color("--fg2");
        c.globalAlpha = 0.5;
        c.fillRect(4, y, 4 + cell.width * (W - 10), h);
      }
    });
    c.globalAlpha = 1;
  }, [lm, hits, mapH]);

  // 键盘归查看器：窗口上抢先收下，不让页面的快捷键也动。弹窗开着时让给弹窗。
  const L = useRef({ step, stickEnd, goTop, readOlder, q, bottomTop });
  L.current = { step, stickEnd, goTop, readOlder, q, bottomTop };
  useEffect(() => {
    const focusFind = () => {
      input.current?.focus();
      input.current?.select();
    };
    const onKey = (/** @type {KeyboardEvent} */ ev) => {
      if (live.current.app.dialog || confirmOpen()) return;
      // 别处的输入框（进程栏的搜索、详情栏的输入）里打的键，不归查看器：不处理、不拦。
      const tg = ev.target instanceof HTMLElement ? ev.target : null;
      if (tg && !root.current?.contains(tg) && (tg.tagName === "INPUT" || tg.tagName === "TEXTAREA" || tg.tagName === "SELECT" || tg.isContentEditable)) return;
      // 右键菜单开着，Esc 先给它关。
      if (ev.key === "Escape" && document.querySelector(".menu[role=menu]")) return;
      ev.stopPropagation();
      const root_ = root.current;
      if (ev.key === "Tab" && root_) {
        const f = /** @type {HTMLElement[]} */ ([...root_.querySelectorAll("button, input, [tabindex]:not([tabindex='-1'])")]).filter((x) => !x.hasAttribute("disabled") && !x.hidden);
        const first = f[0];
        const last = f[f.length - 1];
        if (first && last) {
          if (ev.shiftKey && (document.activeElement === first || document.activeElement === root_)) {
            ev.preventDefault();
            last.focus();
          } else if (!ev.shiftKey && document.activeElement === last) {
            ev.preventDefault();
            first.focus();
          }
        }
        return;
      }
      if (ev.key === "Escape") {
        ev.preventDefault();
        // 搜索框里有字，先清字；再按才关。
        if (live.current.q !== "") setQ("");
        else live.current.app.closeJob();
        return;
      }
      if ((ev.ctrlKey || ev.metaKey) && !ev.altKey && ev.key.toLowerCase() === "f") {
        ev.preventDefault();
        focusFind();
        return;
      }
      // 带修饰键的留给浏览器。
      if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
      if (ev.target === input.current) {
        if (ev.key === "Enter" && !ev.isComposing) {
          ev.preventDefault();
          L.current.step(ev.shiftKey ? -1 : 1);
        }
        return;
      }
      if (ev.key === "/") {
        ev.preventDefault();
        focusFind();
      } else if (ev.key === "End") {
        ev.preventDefault();
        L.current.stickEnd();
      } else if (ev.key === "Home") {
        ev.preventDefault();
        L.current.goTop(0);
        L.current.readOlder();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  /** @param {Event} ev */
  const onScroll = (ev) => {
    const el = /** @type {HTMLElement} */ (ev.currentTarget);
    const t = el.scrollTop;
    // 程序自己放的位置回来的那一下，不理。
    if (Math.abs(t - r.top) < 0.5) return;
    const up = t < r.top;
    const toTop = scrolledToTop(r.top, t, ROW * 3);
    r.top = t;
    if (toTop) readOlder();
    const atBottom = el.scrollHeight - t - el.clientHeight < 6;
    if (atBottom && !rd.get().tailDropped) r.follow = true;
    else if (up) r.follow = false;
    bump();
  };

  /** @param {PointerEvent} ev */
  const mapJump = (ev) => {
    const b = /** @type {HTMLElement} */ (ev.currentTarget).getBoundingClientRect();
    const y = Math.min(1, Math.max(0, (ev.clientY - b.top) / b.height));
    goTop(y * sheetH - r.vh / 2);
  };

  const copyAll = async () => {
    if (r.copying) return;
    r.copying = true;
    flashCopy("读取中");
    try {
      const text = await rd.all();
      flashCopy(text !== null && (await copyText(stripControl(text))) ? "已复制" : "复制失败");
    } catch {
      flashCopy("复制失败");
    }
    r.copying = false;
  };
  const path = jobFilePath(id, createdAt, n);
  const size = st.win.size ?? row?.size ?? null;
  const tooBig = size !== null && size > KEEP_MAX;
  const status = row ? jobStatus(row) : { kind: "end", text: "没有这个任务的记录" };
  const elapsed = row ? rowElapsed(app, id, row) : null;
  const ago = row ? rowOutputAgo(app, row) : "";
  const command = row?.command ?? "";
  const longCmd = command.split("\n").length > 2 || command.length > 160;
  const sub = !row
    ? "输出文件还能读，但进程记录里已经没有它"
    : row.state === "waiting"
      ? "模型停在这条调用上，等它出结果"
      : row.state === "released"
        ? "已放手，模型在做别的事"
        : row.state === "stopping"
          ? "已经要求结束，等它退出"
          : row.mtime !== null
            ? `最后写入于 ${formatClock(app.clock(row.mtime))}`
            : "";
  const count = q === "" ? "" : hits.length === 0 ? "没有" : `${facts.fromStart && facts.atEnd ? "" : "已读部分 "}${cur + 1}/${hits.length}`;
  const newCount = !following ? Math.max(0, total - r.seen) : 0;

  /** @type {any[]} */
  const body = [];
  for (let i = range.start; i < range.end; i++) {
    const text = lm.lines[i] ?? "";
    const marks = byLine.get(i);
    /** @type {any[]} */
    let parts = [text === "" ? " " : text];
    if (marks && text !== "") {
      parts = [];
      let pos = 0;
      for (const [h, k] of marks) {
        if (h.start > pos) parts.push(text.slice(pos, h.start));
        parts.push(html`<mark class=${`hit${k === cur ? " hit-now" : ""}`}>${text.slice(h.start, h.end)}</mark>`);
        pos = h.end;
      }
      if (pos < text.length) parts.push(text.slice(pos));
    }
    const more = lm.more[i] ?? 0;
    body.push(html`<div class=${`vl${errSet.has(i) ? " er" : ""}`} key=${i}>${facts.fromStart ? html`<span class="vn">${i + 1}</span>` : html`<span class="vn"></span>`}<span class="vx">${parts}${more > 0 ? html`<span class="vm"> …还有 ${more} 字</span>` : ""}</span></div>`);
  }

  const mapFrameTop = sheetH > 0 ? (r.top / sheetH) * mapH : 0;
  const mapFrameH = sheetH > 0 ? Math.min(mapH, (r.vh / sheetH) * mapH) : mapH;
  const errCount = lm.errs.length;

  return html`<section class="jv" data-jv role="dialog" aria-modal="true" aria-label=${`任务 ${n} 的输出`} tabindex="-1" ref=${root}>
    <div class="jv-bar">
      <div class="jv-g l">
        <span class="jv-t">JOB VIEWER</span>
        <div class="jv-find">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--fg2)" stroke-width="2.6" stroke-linecap="square" aria-hidden="true"><path d="M15.5 15.5L21 21"/><circle cx="10.5" cy="10.5" r="6.5"/></svg>
          <input ref=${input} class="jv-in" type="text" placeholder="搜索（/）" autocomplete="off" spellcheck=${false} aria-label="搜索已读的输出" value=${q} onInput=${(/** @type {any} */ ev) => onQuery(ev.currentTarget.value)} />
          <span class=${`jv-count mono${count === "没有" ? " none" : ""}`} aria-live="polite">${count}</span>
          <button type="button" class="jk" aria-label="上一处" title="上一处 Shift+Enter" disabled=${hits.length === 0} onClick=${() => step(-1)}>↑</button>
          <button type="button" class="jk" aria-label="下一处" title="下一处 Enter" disabled=${hits.length === 0} onClick=${() => step(1)}>↓</button>
        </div>
      </div>
      <div class="jv-g r">
        <button type="button" class="toggle" aria-pressed=${following} disabled=${done && following} title=${st.tailDropped ? "末尾被丢掉了，点它回到末尾重新读" : "新输出来了就跟到末尾；往上滚会自动停"} onClick=${() => { if (following) { r.follow = false; bump(); } else stickEnd(); }}>跟到末尾</button>
        <button type="button" class="jk" disabled=${tooBig} title="复制整个输出文件" onClick=${copyAll}>${tooBig ? "太大，复制路径" : copyLabel}</button>
        <button type="button" class="jk" title="复制输出文件的路径" onClick=${async () => flashPath((await copyText(path)) ? "已复制" : "复制失败")}>${pathLabel}</button>
        <button type="button" class="jk" disabled=${!row || row.callSeq === null} title=${row && row.callSeq !== null ? "关掉查看器，跳到启动它的那条调用" : "这条调用不在已读的消息里"} onClick=${() => row && app.gotoCall(row.callSeq, row.callId)}>调用</button>
        ${row && (row.state === "released" || row.state === "stopping") && html`<${StopKey} app=${app} process=${id} row=${row} variant="bar" />`}
        <button type="button" class="closer" title="关闭 Esc" onClick=${() => app.closeJob()}>关闭</button>
      </div>
    </div>
    <header class="jv-head">
      <${Tex} kind="tx-grid-d2" mask="linear-gradient(90deg, transparent 20%, #000 100%)" />
      <${Tex} kind="tx-hatch-d" mask="linear-gradient(90deg, transparent 55%, #000 100%)" />
      <div class="jv-no"><span class="label" aria-hidden="true">JOB</span><span class="num" aria-label=${`任务 ${n}`}>${n}</span></div>
      <div class="jv-cmd">
        ${command !== "" && html`<pre class=${cmdOpen ? "open" : ""}>${command}</pre>`}
        ${longCmd && html`<button type="button" class="link jv-more" aria-expanded=${cmdOpen} onClick=${() => setCmdOpen(!cmdOpen)}>${cmdOpen ? "收起命令" : "展开命令"}</button>`}
        <dl class="ichips">
          ${elapsed !== null && html`<div><dt>${row && row.state !== "ended" ? "已跑" : "用时"}</dt><dd class="mono">${formatElapsed(elapsed)}</dd></div>`}
          ${size !== null && html`<div><dt>输出</dt><dd class="mono">${formatBytes(size)}</dd></div>`}
        </dl>
      </div>
      <div class="jv-state"><div class=${`jv-lamp ${status.kind}`} role="status"><i></i><span>${status.text}</span></div>${sub !== "" && html`<small>${sub}</small>`}</div>
    </header>
    <div class="jv-main">
      <div class="jv-wrap">
        <div class="jv-out" ref=${scroller} tabindex="0" role="log" aria-label="任务的完整输出" onScroll=${onScroll} onWheel=${(/** @type {WheelEvent} */ ev) => { if (ev.deltaY < 0 && r.top < ROW * 3) readOlder(); else if (ev.deltaY < 0 && r.follow) { r.follow = false; bump(); } }}>
          ${st.status === "gone"
            ? html`<p class="jv-msg">输出文件不在了。任务文件留 7 天。</p>`
            : st.status === "error"
              ? html`<p class="jv-msg warn">读不到输出：${st.error}。每秒重试。</p>`
              : st.status === "loading"
                ? html`<p class="jv-msg">${createdAt === null ? "正在找这个进程的任务目录…" : "正在读取…"}</p>`
                : total === 0
                  ? html`<p class="jv-msg">还没有输出。</p>`
                  : html`${!facts.fromStart && total * ROW < r.vh && html`<button type="button" class="link jv-older" onClick=${readOlder}>前面还有 ${formatBytes(facts.before)}，点这里读</button>`}<div class="jv-sheet" style=${`padding-top:${range.padTop + TOP_PAD}px;padding-bottom:${range.padBottom + BOTTOM_PAD}px;width:calc(${gut}px + ${lm.cols}ch + 40px)`}>${body}</div>`}
        </div>
        ${newCount > 0 && html`<button type="button" class="jump" onClick=${stickEnd}>有新输出 <span class="mono">+${newCount}</span></button>`}
      </div>
      <div class="jv-map" aria-label="输出小地图">
        <div class="jv-map-h"><span class="label">MAP</span><span class="mono">${errCount > 0 ? `ERR ${errCount}` : ""}</span></div>
        <div class="jv-map-c" ref=${mapBox} title="点一下或拖动，正文跳到那里" onPointerDown=${(/** @type {PointerEvent} */ ev) => { /** @type {HTMLElement} */ (ev.currentTarget).setPointerCapture?.(ev.pointerId); mapJump(ev); }} onPointerMove=${(/** @type {PointerEvent} */ ev) => { if (ev.buttons & 1) mapJump(ev); }}>
          <canvas ref=${canvas}></canvas>
          ${total > 0 && html`<span class="jv-map-f" style=${`top:${mapFrameTop}px;height:${mapFrameH}px`}></span>`}
        </div>
      </div>
    </div>
    <footer class="jv-foot mono">
      ${ago !== "" && html`<span>${ago}</span>`}
      <span>已读 <b>${total}</b> 行</span>
      ${total > 0 && html`<span>${facts.fromStart ? "视野" : "已读部分的"} <b>${firstVisible + 1}–${Math.max(firstVisible + 1, lastVisible)}</b></span>`}
      ${!facts.fromStart && html`<span>前面还有 <b>${formatBytes(facts.before)}</b> 没读</span>`}
      ${facts.after !== null && facts.after > 0 && html`<span>${st.tailDropped ? "后面" : "文件末尾"}还有 <b>${formatBytes(facts.after)}</b> 没读</span>`}
      <span class="jv-path" title=${path}>${path}</span>
    </footer>
  </section>`;
}
