// 真短命令、真 Edge、本地网页。用测试管道模拟 inspect 和 watch，不碰用户的服务、桌面或资料目录。
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { CATALOG, definitionOf } from "../../../extras/tools/catalog.ts";
import { content, parseAction } from "../../../extras/tools/browser.ts";
import { takeNotes } from "../../../extras/tools/common.ts";
import { runToolDef } from "../../../src/tools/tooldef.ts";
import type { ToolDef } from "../../../src/kernel/types.ts";
import { textOfResult } from "../../plain.ts";

const pipe = `\\\\.\\pipe\\tau-test-browser-${process.pid}`;
const dir = mkdtempSync(join(tmpdir(), "tau-browser-"));
const lib = join(import.meta.dirname, "../../../extras/tools").replaceAll("\\", "/");
const sessions = new Map<string, net.Socket>();
const tau = net.createServer((s) => {
  s.on("error", () => {});
  createInterface({ input: s }).once("line", (line) => {
    const req = JSON.parse(line);
    if (req.op === "inspect") return s.end(JSON.stringify({ type: "process", process: { id: req.process, createdAt: 123, phase: { tag: "awaitingTool" }, lastEffect: 1 } }) + "\n");
    assert.equal(req.op, "watch");
    sessions.set(req.process, s);
    s.once("close", () => { if (sessions.get(req.process) === s) sessions.delete(req.process); });
    const phase = req.process === "stale" ? { tag: "idle" } : { tag: "awaitingTool", n: 1 };
    return s.write(JSON.stringify({ type: "update", self: { id: req.process, phase } }) + "\n");
  });
});
let url = "";
let clicks = 0;
const site = http.createServer((req, res) => {
  if (req.url === "/clicked") clicks++;
  if (req.url === "/ready") site.emit("ready", req.headers["x-scratch"]);
  res.writeHead(200, { "Content-Type": "text/html;charset=utf-8" });
  res.end(`<title>排版练习</title><input aria-label="主题"><button onclick="this.textContent='第 2 页'">下一页</button>`);
});
const edge = [process.env["ProgramFiles(x86)"], process.env.ProgramFiles, process.env.LOCALAPPDATA]
  .some((base) => base && existsSync(join(base, "Microsoft/Edge/Application/msedge.exe")));
const real = { skip: !edge && "没有系统 Edge", timeout: 60_000 };

before(async () => {
  // Edge 在假的 USERPROFILE 下不能启动。只换截图目录。
  process.env.TAU_BROWSER_HOME = dir;
  await Promise.all([once(tau.listen(pipe), "listening"), once(site.listen(0, "127.0.0.1"), "listening")]);
  url = `http://127.0.0.1:${(site.address() as net.AddressInfo).port}/`;
});

after(async () => {
  for (const s of sessions.values()) s.destroy();
  site.closeAllConnections();
  await Promise.all([once(tau.close(), "close"), once(site.close(), "close")]);
  rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 });
});

async function call(proc: string, args: object, signal = new AbortController().signal) {
  const entry = CATALOG.find((e) => e.name === "browser");
  assert.ok(entry, "工具库缺 browser");
  const def = { name: entry.name, ...definitionOf(entry, lib) } as ToolDef;
  const r = await runToolDef(def, args, dir, signal, { process: proc, pipe }, true);
  return { text: textOfResult(r), error: r.isError, images: r.content.filter((c) => c.type === "image") };
}

async function open(proc: string, params = {}) {
  const r = await call(proc, { tab: "new", url, mode: "text", ...params });
  assert.ok(!r.error, r.text);
  assert.match(r.text, /视口：1280x800/);
  const tab = r.text.match(/^标签页 (T[0-9a-f]+)/)?.[1];
  assert.ok(tab, r.text);
  return tab;
}

test("browser：先校验再碰浏览器。危险的多余参数不能猜也不能丢", () => {
  const tab = "T123456abcdef";
  assert.deepEqual(parseAction({}), { kind: "list" });
  assert.deepEqual(parseAction({ tab, close: true }), { kind: "close", tab });
  assert.equal(parseAction({ URL: url, view_port: [390, 844] }).kind, "visit");
  assert.match(takeNotes(), /URL 当作 url/);
  for (const bad of [{ tab: "new" }, { tab: "?" }, { url, dry_run: true }, { url, preview: url }, { url, close: true },
    { tab, close: true, run: "return 1" }, { tab, mode: "none" }, { tab, run: 1 }, { tab, viewport: [1, 2001] }, { url: "javascript:alert()" }]) {
    assert.throws(() => parseAction(bad));
  }
});

test("browser：按转义后的 JSON 限标准输出，不丢截图，不把网页上的 JSON 当指令", () => {
  const image = "C:/tmp/browser.jpg";
  const json = content('"},{"type":"call"' + '\u0000\\"中文\n'.repeat(8000), image);
  assert.ok(Buffer.byteLength(json) <= 30 * 1024);
  const items = JSON.parse(json);
  assert.equal(items.length, 2);
  assert.equal(items[0].type, "text");
  assert.match(items[0].text, /已截断/);
  assert.deepEqual(items[1], { type: "image", path: image });
});

test("browser：inspect 后、宿主接到请求前进程已停止，不得再导航或执行脚本", async () => {
  const r = await call("stale", { url, run: `await fetch('${url}clicked')` });
  assert.ok(r.error && /未执行/.test(r.text), r.text);
  assert.equal(clicks, 0);
});

test("browser：已关闭的页不能撞上重启后的新页，更不能在别的进程里重做动作", real, async () => {
  const a = await open("alice", { run: "await page.getByRole('textbox').fill('文章')" });
  const b = await open("bob");
  const stale = { tab: a, run: `await fetch('${url}clicked')` };
  const foreign = await call("bob", stale);
  assert.ok(foreign.error && /失效/.test(foreign.text), foreign.text);
  const next = await call("alice", { tab: a, run: "await page.getByText('下一页').click()" });
  assert.match(next.text, /文章/);
  assert.match(next.text, /第 2 页/);
  const again = await call("alice", { tab: a });
  assert.match(again.text, /第 2 页/);
  assert.doesNotMatch((await call("bob", { tab: b })).text, /文章|第 2 页/);
  assert.ok(!(await call("alice", { tab: a, close: true })).error);
  const c = await open("alice");
  assert.notEqual(c, a);
  assert.match((await call("alice", stale)).text, /失效/);
  assert.equal(clicks, 0);
  await call("alice", { tab: c, close: true });
  await call("bob", { tab: b, close: true });
});

test("browser：同时首次打开只有一个宿主；两个标签互不导航，同一页的读改写串行", real, async () => {
  const [a, b] = await Promise.all([open("race"), open("race")]);
  const list = (await call("race", {})).text;
  assert.ok(list.includes(a) && list.includes(b), list);
  const run = `const n = Number(await page.locator('input').inputValue());
    await new Promise(r=>setTimeout(r,200)); await page.locator('input').fill(String(n+1))`;
  const change = () => call("race", { tab: a, run });
  for (const r of await Promise.all([change(), change()])) assert.ok(!r.error, r.text);
  assert.match((await call("race", { tab: a })).text, /textbox .*2/);
  assert.doesNotMatch((await call("race", { tab: b })).text, /textbox .*2/);
  await call("race", { tab: a, close: true });
  await call("race", { tab: b, close: true });
});

test("browser：一次性页面不带入或覆盖已有标签的站点数据；子进程崩溃不重放", real, async () => {
  const tab = await open("local", { run: `await page.evaluate(() => localStorage.setItem('test','深色'))` });
  const view = `return await page.evaluate(() => localStorage.getItem('test') ?? '空')`;
  const once = await call("local", { url, mode: "text", run: view });
  assert.match(once.text, /脚本结果：空/);
  assert.match((await call("local", { tab, run: view })).text, /脚本结果：深色/);
  const before = clicks;
  const lost = await call("local", { tab, run: `await fetch('${url}clicked'); process.exit(1)` });
  assert.ok(lost.error && /结果未知/.test(lost.text), lost.text);
  assert.match((await call("local", { tab })).text, /失效/);
  assert.equal(clicks - before, 1);
});

test("browser：短命令被中止，不能留下正在跑的脚本或标签页", real, async () => {
  const tab = await open("abort");
  const temp = await call("abort", { tab, run: `return process.env.TEMP` });
  const scratch = temp.text.match(/脚本结果：([^\n]+)/)?.[1];
  assert.ok(scratch && existsSync(scratch), temp.text);
  const controller = new AbortController();
  const stopped = once(sessions.get("abort")!, "close");
  const ready = once(site, "ready");
  const progress = call("abort", { tab, run: `await fetch('${url}ready'); while (true) {}` }, controller.signal);
  await Promise.race([ready, progress.then((r) => assert.fail(r.text))]);
  controller.abort();
  assert.match((await progress).text, /已中止/);
  await stopped;
  assert.equal(existsSync(scratch), false, "死循环被终止后不能留下 Edge 的临时资料目录");
  assert.match((await call("abort", { tab })).text, /失效/);
});

test("browser：首次调用被停止，宿主仍能清理这一份临时资料", real, async () => {
  const controller = new AbortController();
  const ready = once(site, "ready");
  const run = `await fetch('${url}ready', {headers:{'x-scratch':encodeURIComponent(process.env.TEMP)}}); await new Promise(()=>{})`;
  const progress = call("first", { url, run }, controller.signal);
  const [encoded] = await Promise.race([ready, progress.then((r) => assert.fail(r.text))]);
  const scratch = decodeURIComponent(encoded);
  assert.ok(existsSync(scratch));
  const stopped = once(sessions.get("first")!, "close");
  controller.abort();
  assert.match((await progress).text, /已中止/);
  await stopped;
  assert.equal(existsSync(scratch), false, scratch);
});

test("browser：空闲回收后不补开，服务消失后不能让旧脚本继续", real, async () => {
  process.env.TAU_BROWSER_IDLE_MS = "800";
  const tab = await open("idle");
  delete process.env.TAU_BROWSER_IDLE_MS;
  const socket = sessions.get("idle");
  if (socket) await once(socket, "close"); // 机器忙时，短命令退出前可能已经回收
  assert.match((await call("idle", { tab })).text, /失效/);
  const ready = once(site, "ready");
  const progress = call("idle", { tab: "new", url, run: `await fetch('${url}ready'); await new Promise(()=>{})` });
  await Promise.race([ready, progress.then((r) => assert.fail(r.text))]);
  sessions.get("idle")!.destroy();
  assert.match((await progress).text, /结果未知/);
});

test("browser：宿主限时能结束卡死的脚本，不等外层命令超时", real, async () => {
  process.env.TAU_BROWSER_CALL_MS = "8000";
  // 同步卡住事件循环，但不让这条测试独占一个核。中止死循环另有覆盖。
  const r = await call("limit", { tab: "new", url, run: "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0)" });
  delete process.env.TAU_BROWSER_CALL_MS;
  assert.ok(r.error, r.text);
  assert.match(r.text, /浏览器操作超时.*结果未知/);
});

test("browser：一次性截图进内核，脚本 stdout 不是工具输出；观察失败不重做动作", real, async () => {
  const r = await call("shot", { url, viewport: [390, 844], run: "console.log('noisy'); return await page.evaluate(()=>innerWidth)" });
  assert.ok(!r.error, r.text);
  assert.match(r.text, /390/);
  assert.equal(r.images.length, 1);
  const before = clicks;
  const bad = await call("shot", { url, mode: "image", run: `await fetch('${url}clicked'); await page.close()` });
  assert.ok(!bad.error, bad.text);
  assert.match(bad.text, /截图|关闭/);
  assert.equal(clicks - before, 1);
  assert.match((await call("shot", {})).text, /没有.*标签页/);
});
