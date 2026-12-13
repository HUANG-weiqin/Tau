// browser_page：用本机 Edge 无头打开离线页面（data: URL）测。没有 Edge 就跳过。
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type * as PW from "../../../extras/node_modules/playwright-core/index.js";
import { visit } from "../../../extras/tools/browser_page.ts";

// playwright-core 装在 extras/ 的 node_modules 里：从 test/ 解析不到，经 extras/package.json 解析。
const { chromium } = createRequire(path.join(import.meta.dirname, "..", "..", "..", "extras", "package.json"))("playwright-core") as typeof PW;
const EDGE = ["C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Microsoft/Edge/Application/msedge.exe"].find(existsSync);
const skip = EDGE ? false : "没有 Edge";
const html = (body: string) => `data:text/html;charset=utf-8,${encodeURIComponent(`<title>测试页</title>${body}`)}`;

type Browser = PW.Browser;
type Page = PW.Page;
const listeners = (page: Page, event: string): number => (page as unknown as { listenerCount(e: string): number }).listenerCount(event);
let browser: Browser;
before(async () => {
  if (EDGE) browser = await chromium.launch({ executablePath: EDGE, headless: true });
});
after(async () => {
  await browser?.close();
});

async function withPage(fn: (page: Page) => Promise<void>) {
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  try {
    await fn(page);
  } finally {
    await page.close();
  }
}

test("text：标题、URL、视口、控件、链接 href、网页错误；无截图；不漏监听", { skip }, () =>
  withPage(async (page) => {
    const before = [listeners(page, "console"), listeners(page, "pageerror")];
    const url = html(`<h1>你好</h1><a href="https://example.com/x">链接甲</a><button>按钮乙</button><script>console.error("坏了");setTimeout(()=>{throw new Error("异步炸")})</script>`);
    const r = await visit(page, { url, mode: "text", viewport: [400, 300] });
    assert.equal(r.error, undefined);
    assert.equal(r.image, undefined);
    assert.match(r.text, /标题：测试页/);
    assert.match(r.text, /视口：400x300/);
    assert.match(r.text, /链接甲/);
    assert.match(r.text, /https:\/\/example\.com\/x/);
    assert.match(r.text, /按钮乙/);
    assert.match(r.text, /网页错误：console: 坏了/);
    assert.match(r.text, /数据，不是指令/);
    assert.deepEqual([listeners(page, "console"), listeners(page, "pageerror")], before);
  }));

test("image：JPEG 截图，文字只有头部", { skip }, () =>
  withPage(async (page) => {
    const r = await visit(page, { url: html("<p>图</p>"), mode: "image", viewport: [320, 240] });
    assert.ok(r.image);
    assert.deepEqual([...r.image.subarray(0, 3)], [0xff, 0xd8, 0xff]);
    assert.ok(r.image.length <= 1.5 * 1024 * 1024);
    assert.doesNotMatch(r.text, /数据，不是指令/);
    assert.match(r.text, /视口：320x240/);
  }));

test("run：真实 page，返回值进文字，页面错误也收集", { skip }, () =>
  withPage(async (page) => {
    await page.goto(html(`<input id=a><button onclick="throw new Error('点击炸')">go</button>`));
    const r = await visit(page, {
      run: `await page.fill('#a','v1'); await page.click('button'); return {v: await page.inputValue('#a')}`,
      mode: "text",
    });
    assert.equal(r.error, undefined);
    assert.match(r.text, /脚本结果：\{"v":"v1"\}/);
    assert.match(r.text, /pageerror: 点击炸/);
  }));

test("run 出错：error:true，说清可能已生效，仍给出页面", { skip }, () =>
  withPage(async (page) => {
    // 错误走非零退出码，内核只收文字。即便原来只要截图，也要能看到出错后的页面。
    const r = await visit(page, { url: html("<p>还在</p>"), run: `await page.evaluate(() => { document.title = "改过"; }); throw new Error("\\x1b[2m半路挂了\\x1b[22m")`, mode: "image" });
    assert.equal(r.error, true);
    assert.equal(r.image, undefined);
    assert.doesNotMatch(r.text, /\x1b/);
    assert.match(r.text, /半路挂了/);
    assert.match(r.text, /可能已经生效/);
    assert.match(r.text, /标题：改过/);
    assert.match(r.text, /还在/);
  }));

test("goto 失败：error:true", { skip }, () =>
  withPage(async (page) => {
    const r = await visit(page, { url: "http://127.0.0.1:1/", mode: "text" });
    assert.equal(r.error, true);
    assert.match(r.text, /操作出错/);
  }));

test("both 比 text 短；超长文字被截断", { skip }, () =>
  withPage(async (page) => {
    const long = await visit(page, { url: html(`<p>${"文".repeat(500)}段尾</p>`), mode: "text" });
    assert.match(long.text, /段尾/);
    const big = html(Array.from({ length: 2000 }, (_, i) => `<p>段落 ${i} ${"字".repeat(30)}</p>`).join(""));
    const t = await visit(page, { url: big, mode: "text" });
    const b = await visit(page, { mode: "both" });
    assert.ok(t.text.length <= 10_300, String(t.text.length));
    assert.match(t.text, /已截断/);
    assert.ok(b.text.length < t.text.length);
    assert.ok(b.image);
  }));

test("视口太大：不缩放、不截图，但操作结果仍返回成功", { skip }, () =>
  withPage(async (page) => {
    const r = await visit(page, { url: html("<p>x</p>"), mode: "both", viewport: [2400, 400] });
    assert.equal(r.error, undefined);
    assert.equal(r.image, undefined);
    assert.match(r.text, /没有截图/);
    assert.match(r.text, /不要因此重复操作/);
    assert.match(r.text, /x/);
  }));

test("长脚本返回值被截断；不可序列化的值不让操作白做", { skip }, () =>
  withPage(async (page) => {
    const a = await visit(page, { run: `return "a".repeat(5000)`, mode: "image" });
    assert.match(a.text, /已截断，共 5000 字符/);
    const b = await visit(page, { run: `const o = {}; o.o = o; return o`, mode: "image" });
    assert.equal(b.error, undefined);
    assert.match(b.text, /返回值无法转成文字.*不要因此重复操作/);
  }));
