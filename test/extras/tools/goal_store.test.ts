// 目标文件（D123）：读写、锁、md、固定文字，和挂进会话（真的测试服务、临时管道和临时家目录，不碰 ~/.tau）。
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai";
import { sqliteMemory } from "../../../src/memory/kv.ts";
import { serve } from "../../../src/server/serve.ts";
import type { Service } from "../../../src/server/serve.ts";
import { talk } from "../../../extras/tools/client.ts";
import {
  GOAL_LETTER_TAIL,
  KIND_ZH,
  MD_MAX_BYTES,
  mdRule,
  RESUME_MAX_BYTES,
  attachGoal,
  continueLetter,
  detachForeign,
  detachGoal,
  emptyGoal,
  endLetter,
  goalDir,
  goalJsonPath,
  goalLetter,
  goalMdPath,
  readGoal,
  renderGoalMd,
  updateGoal,
} from "../../../extras/tools/goal_store.ts";
import type { Goal } from "../../../extras/tools/goal_store.ts";

const STORE_URL = pathToFileURL(join(import.meta.dirname, "..", "..", "..", "extras", "tools", "goal_store.ts")).href;

let dir = "";
let home = "";
let work = "";
let pipe = "";
let svc: Service;
let savedProfile: string | undefined;
let seq = 0;

before(async () => {
  for (const k of Object.keys(process.env)) if (k.toUpperCase().startsWith("TAU_")) delete process.env[k];
  dir = mkdtempSync(join(tmpdir(), "tau-goal-"));
  home = join(dir, "home");
  work = join(dir, "work");
  mkdirSync(join(home, ".tau", "presets"), { recursive: true });
  mkdirSync(join(home, ".tau", "tools"), { recursive: true });
  mkdirSync(work);
  savedProfile = process.env.USERPROFILE;
  process.env.USERPROFILE = home;
  pipe = `\\\\.\\pipe\\tau-test-goal-${process.pid}-${Math.random().toString(16).slice(2)}`;
  const faux = fauxProvider({ models: [{ id: "m", contextWindow: 200_000 }] });
  faux.setResponses(Array.from({ length: 200 }, () => () => fauxAssistantMessage(fauxText("好"))));
  const models = createModels();
  models.setProvider(faux.provider);
  const model = `${faux.getModel().provider}/m`;
  writeFileSync(join(work, "base.md"), "基础说明");
  writeFileSync(join(home, ".tau", "presets", "t.md"), `---\nworkdir: ${work}\nmodel: ${model}\ntools: bash\ncontext: ${join(work, "base.md")}\n---\n你是测试助手。\n`);
  svc = await serve({ pipe, dbPath: join(dir, "tau.db"), presetsDir: join(home, ".tau", "presets"), toolsDir: join(home, ".tau", "tools"), models, memory: sqliteMemory });
});

after(async () => {
  await svc.close();
  if (savedProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = savedProfile;
  rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 });
});

const newId = (): string => `g${process.pid}x${seq++}`;
const bytes = (s: string): number => Buffer.byteLength(s, "utf8");
const goal = (over: Partial<Goal> = {}): Goal => ({ ...emptyGoal(), text: "把测试跑通", by: "user", at: 1000, status: "run", ...over });

describe("读写和锁", () => {
  test("没有文件、坏 json、形状不对：readGoal 返回 null，不抛", async () => {
    const id = newId();
    assert.equal(readGoal(id), null);
    mkdirSync(goalDir(), { recursive: true });
    writeFileSync(goalJsonPath(id), "{坏了");
    assert.equal(readGoal(id), null);
    writeFileSync(goalJsonPath(id), JSON.stringify({ steps: "x" }));
    assert.equal(readGoal(id), null);
    writeFileSync(goalJsonPath(id), JSON.stringify({ steps: [{ text: "a", status: "wat" }], resumes: [], idleRuns: 0 }));
    assert.equal(readGoal(id), null);
    writeFileSync(goalJsonPath(id), JSON.stringify({ text: "只有一半", steps: [], resumes: [], idleRuns: 0 }));
    assert.equal(readGoal(id), null);
    writeFileSync(goalJsonPath(id), "[]");
    assert.equal(readGoal(id), null);
    assert.throws(() => readGoal("../x"), /不是合法的进程 ID/);
  });

  test("json 坏了：updateGoal 的 fn 拿到 null，写完以后读得回来", async () => {
    const id = newId();
    mkdirSync(goalDir(), { recursive: true });
    writeFileSync(goalJsonPath(id), "{坏了");
    let seen: Goal | null | undefined;
    await updateGoal(id, (cur) => {
      seen = cur;
      return goal();
    });
    assert.equal(seen, null);
    assert.equal(readGoal(id)?.text, "把测试跑通");
  });

  test("只有清单没有目标也能存", async () => {
    const id = newId();
    await updateGoal(id, () => ({ ...emptyGoal(), steps: [{ text: "读代码", status: "now" }] }));
    const g = readGoal(id);
    assert.equal(g?.text, undefined);
    assert.deepEqual(g?.steps, [{ text: "读代码", status: "now" }]);
    assert.match(readFileSync(goalMdPath(id), "utf8"), /读代码/);
  });

  test("fn 返回 null：删掉 json 和 md，锁也放了", async () => {
    const id = newId();
    await updateGoal(id, () => goal());
    assert.ok(existsSync(goalJsonPath(id)) && existsSync(goalMdPath(id)));
    await updateGoal(id, () => null);
    assert.equal(existsSync(goalJsonPath(id)), false);
    assert.equal(existsSync(goalMdPath(id)), false);
    assert.equal(existsSync(join(goalDir(), `${id}.lock`)), false);
  });

  test("fn 抛错：锁放掉，json 不变", async () => {
    const id = newId();
    await updateGoal(id, () => goal());
    await assert.rejects(updateGoal(id, () => { throw new Error("炸了"); }), /炸了/);
    assert.equal(existsSync(join(goalDir(), `${id}.lock`)), false);
    assert.equal(readGoal(id)?.text, "把测试跑通");
  });

  test("同进程里两个写者同时改：两项都在", async () => {
    const id = newId();
    const add = (text: string) => updateGoal(id, (cur) => ({ ...(cur ?? goal()), steps: [...(cur?.steps ?? []), { text, status: "todo" as const }] }));
    await Promise.all(Array.from({ length: 12 }, (_, i) => add(`步${i}`)));
    assert.deepEqual(readGoal(id)?.steps.map((s) => s.text).sort(), Array.from({ length: 12 }, (_, i) => `步${i}`).sort());
  });

  test("两个子进程同时改：两项都在", async () => {
    const id = newId();
    const code = (tag: string) =>
      `import { updateGoal } from ${JSON.stringify(STORE_URL)};
for (let i = 0; i < 8; i++) await updateGoal(${JSON.stringify(id)}, (cur) => ({ steps: [...(cur?.steps ?? []), { text: "${tag}" + i, status: "todo" }], resumes: [], idleRuns: 0 }));`;
    const run = (tag: string) =>
      new Promise<void>((resolve, reject) => {
        const c = spawn(process.execPath, ["--input-type=module", "-e", code(tag)], { env: { ...process.env, USERPROFILE: home }, stdio: ["ignore", "ignore", "pipe"] });
        let err = "";
        c.stderr.on("data", (d) => (err += d));
        c.on("exit", (n) => (n === 0 ? resolve() : reject(new Error(`子进程退出码 ${n}：${err}`))));
      });
    await Promise.all([run("a"), run("b")]);
    const texts = readGoal(id)?.steps.map((s) => s.text) ?? [];
    assert.equal(texts.length, 16);
    for (const tag of ["a", "b"]) for (let i = 0; i < 8; i++) assert.ok(texts.includes(`${tag}${i}`), `${tag}${i}`);
  });

  test("锁没过期：等到放掉再写；锁超过 10 秒算失效，删掉再抢", async () => {
    const id = newId();
    mkdirSync(goalDir(), { recursive: true });
    const lock = join(goalDir(), `${id}.lock`);
    writeFileSync(lock, "");
    let done = false;
    const p = updateGoal(id, () => goal()).then(() => (done = true));
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(done, false, "新锁还在，要等");
    rmSync(lock);
    await p;
    assert.equal(readGoal(id)?.text, "把测试跑通");

    writeFileSync(lock, "");
    const old = new Date(Date.now() - 11_000);
    utimesSync(lock, old, old);
    await updateGoal(id, (cur) => ({ ...cur!, text: "旧锁之后" }));
    assert.equal(readGoal(id)?.text, "旧锁之后");
    assert.equal(existsSync(lock), false);
  });

  test("只有残留的临时文件：读不受影响，写照常", async () => {
    const id = newId();
    await updateGoal(id, () => goal());
    writeFileSync(`${goalJsonPath(id)}.tmp-1-ab`, "{写了一半");
    writeFileSync(`${goalMdPath(id)}.tmp-1-ab`, "# 半截");
    assert.equal(readGoal(id)?.text, "把测试跑通");
    const only = newId();
    mkdirSync(goalDir(), { recursive: true });
    writeFileSync(`${goalJsonPath(only)}.tmp-1-ab`, JSON.stringify(goal()));
    assert.equal(readGoal(only), null);
    await updateGoal(only, (cur) => {
      assert.equal(cur, null);
      return goal({ text: "新的" });
    });
    assert.equal(readGoal(only)?.text, "新的");
    assert.equal(readdirSync(goalDir()).filter((f) => f.startsWith(`${only}.`) && f.includes(".tmp-") && !f.includes(".tmp-1-ab")).length, 0, "没有留下自己的临时文件");
  });
});

describe("md", () => {
  const steps = (n: number, status: "todo" | "now" | "done", len = 80): Goal["steps"] => Array.from({ length: n }, (_, i) => ({ text: `${i}${"步".repeat(len - 1)}`, status }));

  test("一致：目标原文、谁设的、步骤状态、规则都在 md 里，规则是最后一行", async () => {
    const id = newId();
    const g = goal({ by: "model", steps: [{ text: "读代码", status: "done" }, { text: "改代码", status: "now" }, { text: "跑测试", status: "todo" }] });
    await updateGoal(id, () => g);
    const md = readFileSync(goalMdPath(id), "utf8");
    assert.ok(md.includes("把测试跑通") && md.includes("模型") && md.includes("进行中"));
    assert.ok(md.includes("- [x] 读代码") && md.includes("- [>] 改代码") && md.includes("- [ ] 跑测试"));
    assert.equal(md.trimEnd().split("\n").at(-1), mdRule(g));
    assert.equal(md, renderGoalMd(g, goalJsonPath(id)));
  });

  test("最后一行按状态写：进行中、已结束、只有清单", () => {
    const run = renderGoalMd(goal({ steps: [{ text: "甲", status: "todo" }] }), "J");
    assert.equal(run.trimEnd().split("\n").at(-1), "规则：目标没结束，你停下会被续跑。做完了，或有只能由用户定的事，用 goal_end 写理由结束。");
    for (const kind of Object.keys(KIND_ZH) as (keyof typeof KIND_ZH)[]) {
      const md = renderGoalMd(goal({ status: "ended", end: { kind, reason: "r", at: 2 } }), "J");
      assert.equal(md.trimEnd().split("\n").at(-1), `目标已结束（${KIND_ZH[kind]}），不再续跑。`);
    }
    const todo = renderGoalMd({ ...emptyGoal(), steps: [{ text: "甲", status: "now" }] }, "J");
    assert.ok(todo.startsWith("## 你的步骤清单\n"));
    assert.equal(todo.includes("# 目标"), false);
    assert.equal(todo.trimEnd().split("\n").at(-1), "这是你用 todo 写的步骤。");
    assert.ok(todo.includes("- [>] 甲"));
  });

  test("结束了写种类的中文和理由", () => {
    for (const kind of Object.keys(KIND_ZH) as (keyof typeof KIND_ZH)[]) {
      const md = renderGoalMd(goal({ status: "ended", end: { kind, reason: "因为这样", at: 2 } }), "J");
      assert.ok(md.includes(`已结束 · ${KIND_ZH[kind]}`) && md.includes("因为这样"), kind);
    }
  });

  test("600 字目标加 20 步（每步 80 字）：不超过 2 KiB，做完的只写个数，全文指向 json", () => {
    const g = goal({ text: "目".repeat(600), steps: [...steps(8, "done"), { text: "N".repeat(80), status: "now" }, ...steps(11, "todo")] });
    const md = renderGoalMd(g, "E:\\x\\goal\\p.json");
    assert.ok(bytes(md) <= MD_MAX_BYTES, `${bytes(md)} 字节`);
    assert.ok(md.includes("已做完 8 步"));
    assert.ok(md.includes("E:\\x\\goal\\p.json"), "写明全文在哪");
    assert.equal(md.trimEnd().split("\n").at(-1), mdRule(g));
    assert.ok(md.includes("- [>] N"), "进行中的步骤留着");
  });

  test("放得下的不截：做完的步骤只在放不下时才折叠", () => {
    const g = goal({ steps: [{ text: "甲", status: "done" }, { text: "乙", status: "todo" }] });
    const md = renderGoalMd(g, "J");
    assert.ok(md.includes("- [x] 甲") && !md.includes("已做完") && !md.includes("截短"));
  });

  test("只比 2 KiB 多一点：先折叠做完的，不动目标原文", () => {
    const g = goal({ text: "目".repeat(300), steps: [...steps(7, "done", 60), { text: "还要做", status: "todo" }] });
    assert.ok(bytes(renderGoalMd({ ...g, steps: g.steps.map((s) => ({ ...s, status: "todo" as const })) }, "J")) > 0);
    const md = renderGoalMd(g, "J");
    assert.ok(bytes(md) <= MD_MAX_BYTES);
    assert.ok(md.includes("目".repeat(300)) && md.includes("已做完 7 步"));
  });

  test("超长结束理由：截短，md 不超过 2 KiB", () => {
    const g = goal({ text: "目".repeat(600), status: "ended", end: { kind: "blocked", reason: "理".repeat(2000), at: 3 }, steps: steps(20, "todo") });
    const md = renderGoalMd(g, "E:\\x\\goal\\p.json");
    assert.ok(bytes(md) <= MD_MAX_BYTES, `${bytes(md)} 字节`);
    assert.ok(md.includes("已结束 · 需要你") && md.includes("E:\\x\\goal\\p.json"));
  });

  test("表情符号（代理对）不被劈开", () => {
    const md = renderGoalMd(goal({ text: "😀".repeat(900), steps: steps(20, "todo") }), "J");
    assert.ok(bytes(md) <= MD_MAX_BYTES);
    assert.equal(md.includes("\ufffd"), false);
    assert.doesNotMatch(md, /[\ud800-\udbff](?![\udc00-\udfff])/);
  });
});

describe("固定文字", () => {
  test("设目标的信：前缀、原文、最后一行固定", () => {
    const s = goalLetter("做完它");
    assert.ok(s.startsWith("【目标】做完它\n"));
    assert.equal(s.split("\n").at(-1), "我不在电脑前。做完了，或有只能由我定的事，用 goal_end 写理由结束。");
    assert.equal(s.split("\n").at(-1), GOAL_LETTER_TAIL);
  });

  test("续跑信：前缀两位补零，不超过 200 字节", () => {
    assert.ok(continueLetter(3, 4, "跑").startsWith("【目标续跑 03】目标没结束，剩 4 步，下一步：跑。接着做；做完了，或有只能由用户定的事，用 goal_end 写理由结束。"));
    assert.ok(continueLetter(12, 1, "x").startsWith("【目标续跑 12】"));
    assert.ok(continueLetter(7, 0).startsWith("【目标续跑 07】目标没结束，接着做；做完了，或有只能由用户定的事，用 goal_end 写理由结束。"), "没有清单不写剩几步");
    assert.equal(continueLetter(7, 0).includes("剩 "), false);
    const thirty = "三".repeat(30);
    const long = continueLetter(5, 9, thirty);
    assert.ok(long.includes(`下一步：${thirty}。`), "30 个汉字不截");
    assert.ok(bytes(long) <= RESUME_MAX_BYTES && !long.includes("\n"));
    for (const [n, left, next] of [[1, 5, undefined], [1, 0, "x"], [99, 20, "下".repeat(80)], [100, 20, "😀".repeat(80)], [5, 3, "a".repeat(500)], [5, 3, ""]] as const) {
      const s = continueLetter(n, left, next);
      assert.ok(bytes(s) <= RESUME_MAX_BYTES, `${bytes(s)} 字节：${s}`);
      assert.ok(s.startsWith("【目标续跑 "));
      assert.ok(s.endsWith("用 goal_end 写理由结束。"));
      assert.equal(s.includes("\n"), false, "只有一行");
    }
    assert.ok(continueLetter(2, 3, "下".repeat(80)).includes("下一步：下"), "next 尽量保留一点");
  });

  test("给父进程的信、种类词表", () => {
    assert.equal(endLetter("done", "全做完了"), "【目标结束 · 完成】全做完了");
    assert.equal(endLetter("blocked", "要你选"), "【目标结束 · 需要你】要你选");
    assert.deepEqual(KIND_ZH, { done: "完成", blocked: "需要你", stuck: "卡住", error: "出错", stopped: "被停止", user: "你结束的" });
  });
});

describe("挂进会话", () => {
  const base = (): string => join(work, "base.md");

  async function start(): Promise<string> {
    const id = newId();
    const ok = await talk(pipe, { op: "start", preset: "t", text: "你好", id }, (r) => {
      if (r.type === "error") throw new Error(r.message);
      return r.type === "final";
    });
    assert.ok(ok);
    return id;
  }

  async function snapshot(id: string): Promise<{ context: string[]; next?: string[] }> {
    let out: any;
    await talk(pipe, { op: "inspect", process: id }, (r) => {
      if (r.type === "process") out = r.process;
      return r.type === "inspected";
    });
    return { context: out.preset.context ?? [], ...(out.next === undefined ? {} : { next: out.next.context ?? [] }) };
  }

  /** 采用后的 context：有待换的看待换的；新快照和现在的一样时内核不存 next。 */
  async function effective(id: string): Promise<string[]> {
    const s = await snapshot(id);
    return s.next ?? s.context;
  }

  /** 数 reconfigure 请求：包一层 talk 不行（模块函数），所以看结果：changed 是否为 false。 */

  test("段里已有助手消息：挂上进待换配置，md 排第一；再挂一次什么都不发；已在别的位置挪到第一个", async () => {
    const id = await start();
    const md = goalMdPath(id);
    assert.deepEqual(await snapshot(id), { context: [base()] }, "出生时只有预设带的");
    const r1 = await attachGoal(pipe, id, md);
    assert.deepEqual(r1, { changed: true, pending: true });
    assert.deepEqual(await snapshot(id), { context: [base()], next: [md, base()] });

    const r2 = await attachGoal(pipe, id, md.toUpperCase().replace(/\\/g, "/"));
    assert.deepEqual(r2, { changed: false, pending: false }, "已经第一个：路径写法不同也认");
    assert.deepEqual((await snapshot(id)).next, [md, base()]);

    // 把 md 挪到第二个，再挂：回到第一个。
    await talk(pipe, { op: "reconfigure", process: id, fields: { context: [base(), md] } }, (r) => r.type === "reconfigured" || r.type === "error");
    assert.deepEqual((await snapshot(id)).next, [base(), md]);
    const r3 = await attachGoal(pipe, id, md);
    assert.equal(r3.changed, true);
    assert.deepEqual((await snapshot(id)).next, [md, base()]);
  });

  test("拿掉只拿自己的；不在就什么都不发", async () => {
    const id = await start();
    const md = goalMdPath(id);
    await attachGoal(pipe, id, md);
    const r1 = await detachGoal(pipe, id, md);
    assert.equal(r1.changed, true);
    assert.deepEqual(await effective(id), [base()]);
    assert.deepEqual(await detachGoal(pipe, id, md), { changed: false, pending: false });
    assert.deepEqual(await effective(id), [base()]);
    assert.deepEqual(await detachGoal(pipe, id, goalMdPath("other")), { changed: false, pending: false }, "别人的不在里面，也不动");
  });

  test("detachForeign：只拿目标目录下别的进程的 md", async () => {
    const id = await start();
    const mine = goalMdPath(id);
    const other = goalMdPath("kid1");
    const outside = join(work, "g.md");
    await talk(pipe, { op: "reconfigure", process: id, fields: { context: [other, mine, base(), outside, goalMdPath("kid2")] } }, (r) => r.type === "reconfigured" || r.type === "error");
    const r = await detachForeign(pipe, id);
    assert.equal(r.changed, true);
    assert.deepEqual((await snapshot(id)).next, [mine, base(), outside]);
    assert.deepEqual(await detachForeign(pipe, id), { changed: false, pending: false });
  });

  test("空闲、段里没有助手消息：立即生效", async () => {
    const id = await start();
    // fork 到第一条用户消息之前：新进程的段里没有助手消息。
    const kid = newId();
    const forked = await talk(pipe, { op: "fork", process: id, before: 0, id: kid }, (r) => {
      if (r.type === "error") throw new Error(r.message);
      return r.type === "receipt";
    });
    assert.ok(forked);
    const md = goalMdPath(kid);
    const r = await attachGoal(pipe, kid, md);
    assert.deepEqual(r, { changed: true, pending: false });
    assert.deepEqual(await snapshot(kid), { context: [md, base()] });
    assert.deepEqual(await detachGoal(pipe, kid, md), { changed: true, pending: false });
    assert.deepEqual(await snapshot(kid), { context: [base()] });
  });

  test("context 已满 8 项：挂不上，抛能照抄的中文错误；md 已在里面时不算", async () => {
    const id = await start();
    const eight = Array.from({ length: 8 }, (_, i) => join(work, `f${i}.md`));
    await talk(pipe, { op: "reconfigure", process: id, fields: { context: eight } }, (r) => r.type === "reconfigured" || r.type === "error");
    await assert.rejects(attachGoal(pipe, id, goalMdPath(id)), { message: "上下文文件已经有 8 个，挂不上目标文件。先在“改这个会话”里去掉一个，再设目标。" });
    await talk(pipe, { op: "reconfigure", process: id, fields: { context: [...eight.slice(1), goalMdPath(id)] } }, (r) => r.type === "reconfigured" || r.type === "error");
    assert.deepEqual(await attachGoal(pipe, id, goalMdPath(id)), { changed: true, pending: true }, "挪到第一个，不增加项数");
  });

  test("没有这个进程：抛错", async () => {
    await assert.rejects(attachGoal(pipe, "nope", goalMdPath("nope")), /没有这个进程/);
  });
});

// 防止路径工具在别的平台上被误用：这个模块只支持 Windows。
test("目录在家目录的 .tau/extras/goal 下", () => {
  assert.equal(goalDir(), path.join(home, ".tau", "extras", "goal"));
});

describe("告诉过父进程的记号和可选的目录", () => {
  test("end.reported 读得回来；不是 true 就当坏文件", async () => {
    const id = newId();
    const end = { kind: "done" as const, reason: "好", at: 5 };
    await updateGoal(id, () => goal({ status: "ended", end: { ...end, reported: true } }));
    assert.equal(readGoal(id)?.end?.reported, true);
    await updateGoal(id, () => goal({ status: "ended", end }));
    assert.equal("reported" in (readGoal(id)?.end ?? {}), false);
    writeFileSync(goalJsonPath(id), JSON.stringify({ ...goal({ status: "ended" }), end: { ...end, reported: false } }));
    assert.equal(readGoal(id), null);
  });

  test("dir 参数：读写和 md 都落在给的目录，不碰默认目录", async () => {
    const id = newId();
    const other = join(dir, "other-goals");
    await updateGoal(id, () => goal(), other);
    assert.ok(existsSync(goalJsonPath(id, other)) && existsSync(goalMdPath(id, other)));
    assert.equal(existsSync(goalJsonPath(id)), false);
    assert.equal(readGoal(id), null);
    assert.equal(readGoal(id, other)?.text, "把测试跑通");
    assert.equal(await updateGoal(id, () => null, other), null);
    assert.equal(existsSync(goalJsonPath(id, other)), false);
  });
});
