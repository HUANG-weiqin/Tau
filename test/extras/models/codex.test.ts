// extras/models/codex.ts（D119）：从 ChatGPT 后端的 `/codex/models` 生成 openai-codex 的模型补充文件。响应是自己编的合成数据。
// 不联网：假凭据（假 JWT）、假 fetch、临时目录。
import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import { FALLBACK_CLIENT_VERSION, NPM_LATEST_URL, accountId, buildEntry, main, refreshCodex, selectModels } from "../../../extras/models/codex.ts";
import { GRACE_MS, readLastSuccess } from "../../../extras/models/copilot.ts";
import type { RefreshOptions } from "../../../extras/models/copilot.ts";
import { readModelFile } from "../../../extras/models/file.ts";

type Obj = Record<string, any>;
const catalog = getBuiltinModels("openai-codex") as unknown as Model<Api>[];
const byId = (id: string): Model<Api> => catalog.find((m) => m.id === id)!;

/** 假的 access token。payload 里有让 base64url 出现 `-`、`_` 的字符；签名段带 SECRET，方便查泄漏。 */
const jwt = (payload: unknown, sig = "SIG-SECRET"): string => `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.${sig}`;
const TOKEN = jwt({ pad: ">>>???~~~", "https://api.openai.com/auth": { chatgpt_account_id: "acct-ID-123" } });
const LEAK = /SECRET|acct-ID|eyJ/;

/** 一个 `models` 条目，字段照真实响应的形状。 */
function model(slug: string, over: Obj = {}): Obj {
  return {
    slug,
    display_name: `Name ${slug}`,
    visibility: "list",
    priority: 10,
    context_window: 272_000,
    max_context_window: 872_000,
    input_modalities: ["text", "image"],
    supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }, { effort: "high" }],
    supports_reasoning_effort_updates: true,
    ...over,
  };
}
const efforts = (...list: string[]) => ({ supported_reasoning_levels: list.map((effort) => ({ effort, description: "x" })) });

/** 合成目录：看得出模板是谁。 */
const tpl = (id: string, maxTokens: number): Model<Api> =>
  ({ id, name: id, api: "openai-codex-responses", provider: "openai-codex", baseUrl: `https://${id}.example.test`, reasoning: true, input: ["text", "image"], cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 }, contextWindow: 1000, maxTokens, compat: { marker: id, supportsMidConvoEffort: true }, inputLimits: { marker: id }, type: "chat" }) as unknown as Model<Api>;
const fake = [tpl("a-astra", 11), tpl("b-sol", 22), tpl("c-luna", 33)];

// ---------- 账号号码 ----------

test("账号号码：从 JWT 第二段取，认 base64url；不是三段、不是 JSON、没有这个声明都是取不到", () => {
  assert.equal(accountId(TOKEN), "acct-ID-123");
  assert.match(TOKEN.split(".")[1]!, /[-_]/, "样本里确实有 base64url 的字符");
  for (const bad of ["", "abc", "a.b", "a.b.c.d", "a.!!!.c", jwt({}), jwt({ "https://api.openai.com/auth": {} }), jwt({ "https://api.openai.com/auth": { chatgpt_account_id: 5 } }), jwt({ "https://api.openai.com/auth": { chatgpt_account_id: "" } }), jwt(null)]) assert.equal(accountId(bad), undefined, bad);
});

// ---------- 选哪些 ----------

test("选：只取 visibility 是 list、有字符串 slug 的，按 priority 升序，没有 priority 的排后面", () => {
  const models = [
    model("none", { priority: undefined }),
    model("late", { priority: 9 }),
    model("hidden", { visibility: "hide", priority: 0 }),
    model("novis", { visibility: undefined }),
    model("early", { priority: 1 }),
    { ...model("x"), slug: 7 },
    { ...model("x"), slug: "" },
    null,
    "junk",
    model("also-none", { priority: "high" }),
    model("mid", { priority: 3 }),
  ];
  assert.deepEqual(selectModels({ models }).map((m) => m.slug), ["early", "mid", "late", "none", "also-none"]);
});

test("选：没有 models 数组算响应不对", () => {
  for (const bad of [null, [], {}, { models: {} }, { models: "x" }, { data: [] }, "x"]) assert.throws(() => selectModels(bad), /models/);
});

// ---------- 目录里有的模型 ----------

test("目录里有同 id：拷目录条目，只改窗口和能不能看图，不动 pi-ai 的对象", () => {
  const t = byId("gpt-6.1-sol");
  const e = buildEntry(model("gpt-6.1-sol", { context_window: 333_000, input_modalities: ["text"], display_name: "Other", supports_reasoning_effort_updates: false, ...efforts("low") }), [], catalog)!;
  assert.deepEqual({ ...e, contextWindow: t.contextWindow, input: t.input }, JSON.parse(JSON.stringify(t)));
  assert.equal(e.contextWindow, 333_000);
  assert.deepEqual(e.input, ["text"]);
  assert.notEqual(e, t);
  assert.equal(byId("gpt-6.1-sol").contextWindow, t.contextWindow);
});

test("目录里有同 id：窗口没有 context_window 用 max_context_window，都没有保留目录的；input_modalities 里没有 text 就不改", () => {
  const w = (over: Obj) => buildEntry(model("gpt-6.1-sol", over), [], catalog)!;
  assert.equal(w({ context_window: undefined }).contextWindow, 872_000);
  assert.equal(w({ context_window: -5, max_context_window: 600_000 }).contextWindow, 600_000);
  assert.equal(w({ context_window: undefined, max_context_window: undefined }).contextWindow, byId("gpt-6.1-sol").contextWindow);
  assert.deepEqual(w({ input_modalities: ["image"] }).input, byId("gpt-6.1-sol").input);
  assert.deepEqual(w({ input_modalities: undefined }).input, byId("gpt-6.1-sol").input);
  assert.deepEqual(w({ input_modalities: ["image", "audio", "text"] }).input, ["text", "image"]);
});

// ---------- 目录外的新模型 ----------

test("新模型的模板：列表里第一个目录里有、末段同名的；没有同名的取第一个目录里有的；一个都没有取目录最后一个", () => {
  const listed = [model("gpt-9-nova"), model("b-sol"), model("c-luna"), model("a-astra")];
  const marker = (slug: string, list = listed) => (buildEntry(model(slug), list, fake)!.compat as Obj).marker;
  assert.equal(marker("gpt-9-luna"), "c-luna", "末段同名优先于顺序");
  assert.equal(marker("gpt-9-astra"), "a-astra");
  assert.equal(marker("gpt-9-terra"), "b-sol", "没有同名：第一个目录里有的");
  assert.equal(marker("gpt-9-luna", [model("gpt-9-nova")]), "c-luna", "列表里一个目录的都没有：目录最后一个（这里恰好是 c-luna）");
  assert.equal(marker("gpt-9-astra", []), "c-luna", "目录最后一个");
  assert.equal(buildEntry(model("gpt-9-sol"), listed, []), undefined, "没有目录就没有模板");
});

test("新模型：名字用 display_name；接口、地址、输出上限、兼容开关照模板；价格全 0；能看图才拷模板的 inputLimits", () => {
  const listed = [model("b-sol")];
  const e = buildEntry(model("gpt-9-sol", { display_name: "GPT 9 Sol" }), listed, fake)!;
  assert.equal(e.id, "gpt-9-sol");
  assert.equal(e.name, "GPT 9 Sol");
  assert.equal(e.api, "openai-codex-responses");
  assert.equal(e.provider, "openai-codex");
  assert.equal(e.type, "chat");
  assert.equal(e.baseUrl, "https://b-sol.example.test");
  assert.equal(e.maxTokens, 22);
  assert.equal(e.contextWindow, 272_000);
  assert.deepEqual(e.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  assert.deepEqual(e.input, ["text", "image"]);
  assert.deepEqual(e.inputLimits, { marker: "b-sol" });
  assert.equal(buildEntry(model("gpt-9-sol", { display_name: undefined }), listed, fake)!.name, "gpt-9-sol");
  for (const mods of [["text"], ["image"], undefined]) {
    const text = buildEntry(model("gpt-9-sol", { input_modalities: mods }), listed, fake)!;
    assert.deepEqual(text.input, ["text"], JSON.stringify(mods));
    assert.equal(text.inputLimits, undefined);
  }
});

test("新模型：响应里给的地址、接口、价格都不认", () => {
  const e = buildEntry(model("gpt-9-sol", { baseUrl: "https://evil.example", base_url: "https://evil.example", api: "x", cost: { input: 9 }, max_output_tokens: 7, compat: { x: 1 } }), [model("b-sol")], fake)!;
  assert.equal(e.baseUrl, "https://b-sol.example.test");
  assert.equal(e.api, "openai-codex-responses");
  assert.equal(e.maxTokens, 22);
  assert.doesNotMatch(JSON.stringify(e), /evil/);
});

test("新模型：窗口用 context_window，没有用 max_context_window，都没有就不要这一个", () => {
  const listed = [model("b-sol")];
  assert.equal(buildEntry(model("gpt-9-sol", { context_window: undefined }), listed, fake)!.contextWindow, 872_000);
  assert.equal(buildEntry(model("gpt-9-sol", { context_window: undefined, max_context_window: undefined }), listed, fake), undefined);
  assert.equal(buildEntry(model("gpt-9-sol", { context_window: "big", max_context_window: 0 }), listed, fake), undefined);
});

test("新模型的思考：拿 gpt-6.3-astra 的元数据当目录外的新模型，推出的映射和兼容开关和目录里的一样", () => {
  const real = byId("gpt-6.3-astra");
  const without = catalog.filter((m) => m.id !== real.id);
  const item = model(real.id, efforts("low", "medium", "high", "xhigh", "max", "ultra", "persistent"));
  const e = buildEntry(item, [item, model("gpt-6.2-astra")], without)!;
  assert.equal(e.reasoning, true);
  assert.deepEqual(e.thinkingLevelMap, real.thinkingLevelMap);
  assert.deepEqual(e.compat, real.compat);
  assert.equal(e.maxTokens, real.maxTokens);
  assert.equal(e.api, real.api);
  assert.equal(e.baseUrl, real.baseUrl);
});

test("新模型的思考：supportsMidConvoEffort 只看 supports_reasoning_effort_updates；none 才能关；没有级别就不是推理模型", () => {
  const listed = [model("b-sol")];
  const build = (over: Obj) => buildEntry(model("gpt-9-sol", over), listed, fake)!;
  assert.equal((build({}).compat as Obj).supportsMidConvoEffort, true);
  for (const flag of [false, undefined, "true"]) {
    const compat = build({ supports_reasoning_effort_updates: flag }).compat as Obj;
    assert.equal("supportsMidConvoEffort" in compat, false, String(flag));
    assert.equal(compat.marker, "b-sol", "别的开关还在");
  }
  assert.equal((build(efforts("none", "low", "high")).thinkingLevelMap as Obj).off, "none");
  assert.equal((build(efforts("low", "high")).thinkingLevelMap as Obj).off, null);
  for (const over of [efforts(), { supported_reasoning_levels: undefined }, { supported_reasoning_levels: [null, {}, { effort: 3 }] }]) {
    const e = build(over);
    assert.equal(e.reasoning, false);
    assert.equal(e.thinkingLevelMap, undefined);
  }
});

// ---------- 刷新 ----------

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "tau-codex-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const modelsDir = join(dir, "models");
  const stateFile = join(dir, "extras", "models", "openai-codex.json");
  const file = join(modelsDir, "openai-codex.json");
  const calls: { url: string; init: RequestInit }[] = [];
  let npm: () => Response | Promise<Response> = () => Response.json({ version: "0.180.0" });
  const list = [model("gpt-9.9-astra", { priority: 1 }), model("gpt-6-sol", { priority: 2, context_window: 111_000 }), model("gpt-reserve", { visibility: "hide", priority: 3 })];
  let respond: () => Response | Promise<Response> = () => Response.json({ models: list });
  let clock = Date.UTC(2026, 10, 24);
  let auth: { auth: { apiKey?: string; baseUrl?: string } } | undefined = { auth: { apiKey: TOKEN } };
  const opts: RefreshOptions = {
    authFile: join(dir, "auth.json"),
    modelsDir,
    stateFile,
    models: { getAuth: async () => auth as never },
    fetch: (async (url: unknown, init?: RequestInit) => {
      calls.push({ url: String(url), init: init! });
      return String(url) === NPM_LATEST_URL ? npm() : respond();
    }) as typeof fetch,
    now: () => clock,
  };
  return {
    dir, modelsDir, stateFile, file, calls, opts,
    npm: (f: () => Response | Promise<Response>) => (npm = f),
    respond: (f: () => Response | Promise<Response>) => (respond = f),
    json: (models: unknown[]) => (respond = () => Response.json({ models })),
    tick: (ms: number) => (clock += ms),
    login: (a: typeof auth) => (auth = a),
    read: () => JSON.parse(readFileSync(file, "utf8")) as Obj,
    state: () => JSON.parse(readFileSync(stateFile, "utf8")) as Obj,
    /** 最近一次 `/codex/models` 请求带的 client_version。 */
    version: () => new URL(calls.filter((c) => c.url !== NPM_LATEST_URL).at(-1)!.url).searchParams.get("client_version"),
  };
}

test("刷新：先问 npm 版本号，再拉 <目录的 baseUrl>/codex/models；请求头正好这几个，不跟重定向；写出的文件内核读得了", async (t) => {
  const s = setup(t);
  const r = await refreshCodex(s.opts);
  assert.equal(r.kind, "ok", r.summary);
  assert.deepEqual(s.calls.map((c) => c.url), [NPM_LATEST_URL, `${catalog[0]!.baseUrl}/codex/models?client_version=0.180.0`]);
  assert.equal(NPM_LATEST_URL, "https://registry.npmjs.org/@openai/codex/latest");
  assert.deepEqual(s.calls[0]!.init.headers, { Accept: "application/json" }, "npm 拿不到任何凭据");
  assert.deepEqual(s.calls[1]!.init.headers, { Accept: "application/json", Authorization: `Bearer ${TOKEN}`, "chatgpt-account-id": "acct-ID-123", originator: "pi" });
  assert.equal(s.calls[1]!.init.redirect, "error");
  assert.ok(s.calls.every((c) => c.init.signal instanceof AbortSignal), "两个请求都有超时");
  const doc = s.read();
  assert.deepEqual(doc.models.map((m: Obj) => m.id), ["gpt-9.9-astra", "gpt-6-sol"]);
  assert.equal(doc.generatedAt, "2026-11-24T00:00:00.000Z");
  assert.match(doc.piAiVersion, /^\d+\.\d+\.\d+/);
  const read = readModelFile(s.modelsDir, "openai-codex");
  assert.deepEqual(read.map((m) => m.id), ["gpt-9.9-astra", "gpt-6-sol"]);
  assert.equal(read[1]!.contextWindow, 111_000);
  assert.match(r.summary, /OpenAI Codex.*2 个/);
  assert.doesNotMatch(r.summary + readFileSync(s.stateFile, "utf8") + readFileSync(s.file, "utf8"), LEAK, "令牌和账号号码不进摘要、状态、模型文件");
  assert.equal(readLastSuccess(s.stateFile), Date.UTC(2026, 10, 24));
  assert.equal(s.state().clientVersion, "0.180.0");
  assert.deepEqual(readdirSync(s.modelsDir), ["openai-codex.json"]);
});

test("client_version：npm 拿不到或不是 x.y.z，用状态文件里上次成功用过的；再没有用常量", async (t) => {
  const s = setup(t);
  assert.equal(FALLBACK_CLIENT_VERSION, "0.177.3");
  const bad: [string, () => Response | Promise<Response>][] = [
    ["网络出错", () => Promise.reject(new TypeError("fetch failed"))],
    ["500", () => new Response("x", { status: 500 })],
    ["不是 JSON", () => new Response("<html>")],
    ["没有 version", () => Response.json({})],
    ["带后缀", () => Response.json({ version: "0.181.0-alpha.1" })],
    ["带参数", () => Response.json({ version: "1.2.3&x=1" })],
    ["两段", () => Response.json({ version: "1.2" })],
    ["数字", () => Response.json({ version: 5 })],
  ];
  for (const [name, f] of bad) {
    s.npm(f);
    assert.equal((await refreshCodex(s.opts)).kind, "ok", name);
    assert.equal(s.version(), FALLBACK_CLIENT_VERSION, name);
    rmSync(s.stateFile);
  }
  s.npm(() => Response.json({ version: "0.200.1" }));
  await refreshCodex(s.opts);
  assert.equal(s.state().clientVersion, "0.200.1");
  for (const [name, f] of bad) {
    s.npm(f);
    await refreshCodex(s.opts);
    assert.equal(s.version(), "0.200.1", name);
    assert.equal(s.state().clientVersion, "0.200.1", name);
  }
  // 换账号时的刷新不认旧的见过状态，但版本号和账号无关。
  await refreshCodex({ ...s.opts, forgetSeen: true });
  assert.equal(s.version(), "0.200.1");
  // 状态里的版本号也要是 x.y.z。
  writeFileSync(s.stateFile, JSON.stringify({ clientVersion: "9&x=1", seen: {} }));
  await refreshCodex(s.opts);
  assert.equal(s.version(), FALLBACK_CLIENT_VERSION);
});

test("刷新：没登录什么都不做；token 里取不到账号号码是失败；两种都不发请求、不写文件", async (t) => {
  const s = setup(t);
  s.login(undefined);
  assert.equal((await refreshCodex(s.opts)).kind, "skipped");
  s.login({ auth: {} });
  assert.equal((await refreshCodex(s.opts)).kind, "skipped");
  for (const token of ["plain-SECRET", jwt({ sub: "SECRET" })]) {
    s.login({ auth: { apiKey: token } });
    const r = await refreshCodex(s.opts);
    assert.equal(r.kind, "failed", token);
    assert.match(r.summary, /账号号码/);
    assert.doesNotMatch(r.summary, LEAK);
  }
  assert.equal(s.calls.length, 0);
  assert.equal(existsSync(s.file), false);
});

test("刷新：取凭据出错是失败，只说最外层的原因（cause 里可能有令牌）", async (t) => {
  const s = setup(t);
  const r = await refreshCodex({ ...s.opts, models: { getAuth: async () => Promise.reject(new Error("OAuth refresh failed for openai-codex", { cause: new Error(`missing fields: ${TOKEN}`) })) } });
  assert.equal(r.kind, "failed");
  assert.match(r.summary, /OAuth refresh failed/);
  assert.doesNotMatch(r.summary, LEAK);
  assert.equal(s.calls.length, 0);
});

test("刷新：失败一律不动旧文件和状态，摘要里没有令牌", async (t) => {
  const s = setup(t);
  assert.equal((await refreshCodex(s.opts)).kind, "ok");
  const file = readFileSync(s.file, "utf8");
  const state = readFileSync(s.stateFile, "utf8");
  const cases: [string, () => Response | Promise<Response>][] = [
    ["网络出错", () => Promise.reject(new TypeError("fetch failed"))],
    ["出错原因里带着请求头", () => Promise.reject(new TypeError(`Headers.append: "Bearer ${TOKEN}" is an invalid header value (acct-ID-123).`))],
    ["500", () => new Response(TOKEN, { status: 500 })],
    ["401", () => new Response("{}", { status: 401 })],
    ["不是 JSON", () => new Response(`${TOKEN} <html>`)],
    ["没有 models", () => Response.json({ data: [] })],
    ["models 是空的", () => Response.json({ models: [] })],
    ["全是隐藏的", () => Response.json({ models: [model("a", { visibility: "hide" })] })],
    ["都生成不出（没有窗口）", () => Response.json({ models: [model("a", { context_window: undefined, max_context_window: undefined })] })],
  ];
  for (const [name, f] of cases) {
    s.respond(f);
    const r = await refreshCodex(s.opts);
    assert.equal(r.kind, "failed", name);
    assert.match(r.summary, /旧文件没动/, name);
    assert.doesNotMatch(r.summary, LEAK, name);
    assert.equal(readFileSync(s.file, "utf8"), file, name);
    assert.equal(readFileSync(s.stateFile, "utf8"), state, name);
  }
  const slow = await refreshCodex({ ...s.opts, fetch: (async (_u: unknown, init?: RequestInit) => new Promise((_, rej) => init!.signal!.addEventListener("abort", () => rej(init!.signal!.reason)))) as never, timeoutMs: 20 });
  assert.equal(slow.kind, "failed", "超时");
  assert.equal(readFileSync(s.file, "utf8"), file);
});

test("刷新：写不了是失败，不抛错", async (t) => {
  const s = setup(t);
  writeFileSync(s.modelsDir, "i am a file");
  assert.equal((await refreshCodex(s.opts)).kind, "failed");
});

test("刷新：生成出来不合格的条目不写，别的照写", async (t) => {
  const s = setup(t);
  s.json([model("bad\nid"), model("good")]);
  const r = await refreshCodex(s.opts);
  assert.equal(r.kind, "ok", r.summary);
  assert.deepEqual(s.read().models.map((m: Obj) => m.id), ["good"]);
});

test("宽限：这次没出现、7 天内见过的照留；超过就丢；forgetSeen 不认旧的", async (t) => {
  const s = setup(t);
  s.json([model("a", { priority: 1 }), model("b", { priority: 2 })]);
  await refreshCodex(s.opts);
  s.tick(GRACE_MS);
  s.json([model("a", { context_window: 1000 })]);
  const r = await refreshCodex(s.opts);
  assert.deepEqual(s.read().models.map((m: Obj) => [m.id, m.contextWindow]), [["a", 1000], ["b", 272_000]]);
  assert.match(r.summary, /保留上次的 1 个/);
  s.tick(1);
  await refreshCodex(s.opts);
  assert.deepEqual(s.read().models.map((m: Obj) => m.id), ["a"]);
  s.json([model("new-account")]);
  await refreshCodex({ ...s.opts, forgetSeen: true });
  assert.deepEqual(s.read().models.map((m: Obj) => m.id), ["new-account"]);
  assert.deepEqual(Object.keys(s.state().seen), ["new-account"]);
});

// ---------- 命令行 ----------

test("命令行：退出码和路径同 copilot.ts，状态文件是 openai-codex.json", async () => {
  const run = async (argv: string[], result?: { kind: "ok" | "skipped" | "failed"; summary: string }) => {
    const out: string[] = [], err: string[] = [], seen: RefreshOptions[] = [];
    const code = await main(argv, { out: (s) => out.push(s), err: (s) => err.push(s), refresh: async (o) => (seen.push(o), result ?? { kind: "ok", summary: "好" }) });
    return { code, out: out.join(""), err: err.join(""), seen };
  };
  const ok = await run(["--file", join("x", "home", "auth.json")]);
  assert.equal(ok.code, 0);
  assert.equal(ok.out, "好\n");
  assert.match(ok.seen[0]!.authFile, /home[\\/]auth\.json$/);
  assert.match(ok.seen[0]!.modelsDir, /home[\\/]models$/);
  assert.match(ok.seen[0]!.stateFile, /home[\\/]extras[\\/]models[\\/]openai-codex\.json$/);
  assert.match((await run(["--file", "a/auth.json", "--dir", "d/m"])).seen[0]!.modelsDir, /d[\\/]m$/);
  assert.equal((await run(["--file", "a/auth.json"], { kind: "skipped", summary: "没登录" })).code, 0);
  const bad = await run(["--file", "a/auth.json"], { kind: "failed", summary: "坏了" });
  assert.equal(bad.code, 1);
  assert.equal(bad.err, "坏了\n");
  for (const argv of [["--nope"], ["extra"], ["--file"]]) {
    const u = await run(argv);
    assert.equal(u.code, 2, argv.join(" "));
    assert.match(u.err, /用法.*codex\.ts/);
    assert.equal(u.seen.length, 0);
  }
});

test("刷新：默认用凭据文件里的 OAuth 登录（getAuth 读同一个文件）", async (t) => {
  const s = setup(t);
  mkdirSync(s.dir, { recursive: true });
  writeFileSync(s.opts.authFile, JSON.stringify({ "openai-codex": { type: "oauth", access: TOKEN, refresh: "R-SECRET", expires: Date.now() + 3_600_000 } }));
  const { models: _fake, ...opts } = s.opts;
  const r = await refreshCodex(opts);
  assert.equal(r.kind, "ok", r.summary);
  assert.equal((s.calls[1]!.init.headers as Obj).Authorization, `Bearer ${TOKEN}`);
});
