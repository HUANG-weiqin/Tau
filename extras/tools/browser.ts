// browser 的短命令。只在没连上时拉起宿主；连上以后不重发，连一次就可能已经点了一次。
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { ConnectError, talk } from "./client.ts";
import { Fail, readArgs, refuseUnknown, run, takeArgs, takeNotes, tauEnv } from "./common.ts";
import type { VisitArgs } from "./browser_page.ts";

export type Action = { kind: "list" } | { kind: "close"; tab: string } | ({ kind: "visit"; tab?: string } & VisitArgs);
export type Reply = { text: string; error?: boolean; image?: string };
export const missing = (tab: string): Reply => ({ error: true, text: `标签页 ${tab} 已失效或不属于本进程。没有执行操作。用 browser {} 查看还开着的标签页。` });
export const empty: Reply = { text: "没有打开的标签页。用 tab: \"new\" 加 url 新建。" };

export function parseAction(raw: Record<string, unknown>): Action {
  const { args, unknown } = takeArgs("browser", raw);
  refuseUnknown("browser", unknown, "没有操作页面。去掉多余的参数再调会真的执行。只查看时只给标签页编号。");
  const { url, tab, mode = tab === undefined ? "both" : "text", run, viewport, close } = args;
  if (!Object.keys(args).length) return { kind: "list" };
  if (tab !== undefined && (typeof tab !== "string" || !/^(new|T[0-9a-f]{12})$/.test(tab))) throw new Fail('tab 写 "new" 或返回的完整标签页编号。用 browser {} 查编号。');
  if (close !== undefined && typeof close !== "boolean") throw new Fail("close 要写 true 或 false。");
  if (close) {
    if (!tab || tab === "new" || Object.keys(args).length !== 2) throw new Fail("关闭时只给 tab 编号和 close: true。没有操作页面。");
    return { kind: "close", tab };
  }
  if (url === undefined && (!tab || tab === "new")) throw new Fail('打开页面要给 url。要接着操作，用 tab 写标签页编号。');
  if (url !== undefined && (typeof url !== "string" || !URL.canParse(url) || !["http:", "https:", "file:"].includes(new URL(url).protocol))) throw new Fail("url 要写完整的 http、https 或 file 网址。");
  if (mode !== "text" && mode !== "image" && mode !== "both") throw new Fail("mode 要写 text、image 或 both。");
  if (run !== undefined && (typeof run !== "string" || !run.trim())) throw new Fail("run 要写异步 JavaScript 函数体。不操作就省略。");
  if (viewport !== undefined && (!Array.isArray(viewport) || viewport.length !== 2 || !viewport.every((n) => Number.isInteger(n) && n >= 1 && n <= 2000))) throw new Fail("viewport 写 [宽,高]，两项都是 1 到 2000 的整数。");
  return { kind: "visit", tab, url, mode, run, viewport: viewport as VisitArgs["viewport"] };
}

// 同一服务允许删掉进程后重新用这个 ID。不能把上个进程留下的页面交给它。
async function address() {
  const { proc, pipe } = tauEnv();
  let born: number | undefined;
  let effect: number | undefined;
  await talk(pipe, { op: "inspect", process: proc }, (r) => {
    if (r.type === "process" && r.process.id === proc && r.process.phase.tag === "awaitingTool") {
      born = r.process.createdAt;
      effect = r.process.lastEffect;
    }
    return true;
  });
  if (!Number.isSafeInteger(born) || effect === undefined) throw new Fail("当前进程不在等工具，未执行浏览器操作。");
  const key = createHash("sha256").update(JSON.stringify([pipe, proc, born])).digest("hex");
  return { pipe: `\\\\.\\pipe\\tau-browser-${key}`, effect };
}

async function ask(action: Action): Promise<Reply> {
  const { pipe, effect } = await address();
  const deadline = Date.now() + 15_000;
  let launched = false;
  for (;;) {
    let reply: Reply | undefined;
    try {
      await talk(pipe, { action, effect, cwd: process.cwd() }, (r) => { reply = r; return true; });
      if (reply) return reply;
      throw new Error("没有收到回复");
    } catch (e) {
      if (!(e instanceof ConnectError)) throw new Fail(`浏览器中断，标签页可能已失效。操作结果未知，不要直接重做。${e}`);
      if (action.kind === "list") return empty;
      if (action.tab && action.tab !== "new") return missing(action.tab);
      if (!launched) {
        launched = true;
        // Windows 的 detached 不断父子链。等中间一层退出再交请求，否则第一次停止会连清理临时资料的宿主一起杀掉。
        const r = spawnSync(process.execPath, [import.meta.filename, "--launch", pipe], { stdio: "ignore", windowsHide: true, timeout: 5000 });
        if (r.status !== 0) throw new Fail(`无法启动浏览器宿主，未操作页面。${r.error?.message ?? ""}`);
      }
      if (Date.now() > deadline) throw new Fail("浏览器宿主没有启动，未操作页面。请检查 extras 依赖和 tau 服务。");
      await delay(50);
    }
  }
}

// 内核先限制标准输出，再解析 JSON。引号、控制字符转义后也得放得下。
export function content(text: string, image?: string): string {
  const encode = (s: string) => JSON.stringify([{ type: "text", text: s }, ...(image ? [{ type: "image", path: image }] : [])]);
  let out = encode(text);
  while (Buffer.byteLength(out) > 30 * 1024) {
    if (!text.length) return content("操作可能已生效。截图路径太长，未返回图片。不要重复操作。");
    text = text.slice(0, Math.floor(text.length * 0.8));
    out = encode(`${text}\n…（已截断）`);
  }
  return out;
}

if (import.meta.main && process.argv[2] === "--launch") {
  spawn(process.execPath, [join(import.meta.dirname, "browser_host.ts"), process.argv[3]!], {
    cwd: import.meta.dirname, stdio: "ignore", windowsHide: true, detached: true,
  }).unref();
} else if (import.meta.main) run(async () => {
  const action = parseAction(await readArgs());
  const reply = await ask(action);
  if (reply.error) throw new Fail(reply.text);
  const notes = takeNotes();
  process.stdout.write(content(reply.text + (notes ? `\n${notes}` : ""), reply.image));
});
