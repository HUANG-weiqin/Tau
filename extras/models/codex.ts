// openai-codex 的模型列表（D119）：用 ChatGPT 登录拉后端的 `/codex/models`，生成模型补充文件 ~/.tau/models/openai-codex.json。
// 内核只读这个文件，不懂 Codex。规则见 .knowledge/kb-extras.md 的“Codex 的模型列表”。
// 用法：node codex.ts [--file <auth.json>] [--dir <模型文件目录>]。退出码：0 成功（或没登录，什么都没做）；1 失败；2 用法错误。
// 失败（网络、非 2xx、不是 JSON、没有可用的模型）一律不碰旧文件。令牌和账号号码不进任何输出和文件。不导入 src/。
import { readFileSync } from "node:fs";
import type { Api, Model, Models } from "@earendil-works/pi-ai";
import { builtinModels, getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import { fileCredentials } from "../auth/store.ts";
import { deriveThinking, message, obj, posInt, runCli, str, strings, writeList } from "./copilot.ts";
import type { Deps, RefreshOptions, RefreshResult } from "./copilot.ts";
import { isObj } from "./file.ts";

type Obj = Record<string, unknown>;

export const PROVIDER = "openai-codex";
/** 问 Codex CLI 的最新版本号：服务器按 `client_version` 过滤名单，版本低就少给或一个都不给。 */
export const NPM_LATEST_URL = "https://registry.npmjs.org/@openai/codex/latest";
/** npm 问不到、也没有成功过时用的版本号。 */
export const FALLBACK_CLIENT_VERSION = "0.177.3";
/** pi-ai 目录是空的时候才用；平时用目录条目的 `baseUrl`。 */
const DEFAULT_BASE = "https://chatgpt.com/backend-api";
const FETCH_TIMEOUT_MS = 20_000;
const USAGE = "用法：node codex.ts [--file <auth.json>] [--dir <模型文件目录>]   （默认 ~/.tau/auth.json 和 ~/.tau/models）";

/** ChatGPT 账号号码在 access token（JWT）第二段里。取不到返回 `undefined`。 */
export function accountId(token: string): string | undefined {
  const parts = token.split(".");
  if (parts.length !== 3) return undefined;
  try {
    const payload: unknown = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8"));
    return str(obj(obj(payload)["https://api.openai.com/auth"]).chatgpt_account_id);
  } catch {
    return undefined;
  }
}

/** 列在名单里的模型（`visibility` 是 `list`、有 `slug`），按 `priority` 升序，没有的排后面。没有 `models` 数组算响应不对，抛错。 */
export function selectModels(raw: unknown): Obj[] {
  const models = obj(raw).models;
  if (!Array.isArray(models)) throw new Error("响应里没有 models 数组");
  const rank = (m: Obj): number => (typeof m.priority === "number" ? m.priority : Number.MAX_VALUE);
  return models.filter((m): m is Obj => isObj(m) && m.visibility === "list" && str(m.slug) !== undefined).sort((a, b) => rank(a) - rank(b));
}

const suffix = (id: string): string => id.slice(id.lastIndexOf("-") + 1);

/** 新模型照哪个目录条目：名单里第一个目录里有、末段同名（`-sol`、`-astra`）的；没有就第一个目录里有的；再没有就目录最后一个。 */
function template(slug: string, listed: readonly Obj[], catalog: readonly Model<Api>[]): Model<Api> | undefined {
  const known = listed.flatMap((m) => catalog.find((c) => c.id === m.slug) ?? []);
  return known.find((c) => suffix(c.id) === suffix(slug)) ?? known[0] ?? catalog.at(-1);
}

/** 名单里的一个模型生成一个条目。`listed` 是整份名单（选模板用）。目录外、没有窗口或没有模板的返回 `undefined`。 */
export function buildEntry(item: Obj, listed: readonly Obj[], catalog: readonly Model<Api>[]): Obj | undefined {
  const id = str(item.slug);
  if (id === undefined) return undefined;
  const window = posInt(item.context_window) ?? posInt(item.max_context_window);
  const modalities = strings(item.input_modalities);
  const input = modalities.includes("text") ? (modalities.includes("image") ? ["text", "image"] : ["text"]) : undefined;

  const same = catalog.find((m) => m.id === id);
  if (same) {
    const e = structuredClone(same) as unknown as Obj;
    if (window !== undefined) e.contextWindow = window;
    if (input) e.input = input;
    return e;
  }

  const tpl = template(id, listed, catalog);
  if (!tpl || window === undefined) return undefined;
  const levels = Array.isArray(item.supported_reasoning_levels) ? item.supported_reasoning_levels : [];
  const th = deriveThinking("openai-responses", tpl, { reasoning_effort: levels.map((l) => obj(l).effort) });
  if (item.supports_reasoning_effort_updates === true) th.compat.supportsMidConvoEffort = true;
  else delete th.compat.supportsMidConvoEffort;
  const e: Obj = {
    id,
    name: str(item.display_name) ?? id,
    api: tpl.api,
    provider: PROVIDER,
    baseUrl: tpl.baseUrl,
    reasoning: th.reasoning,
    input: input ?? ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: window,
    maxTokens: tpl.maxTokens,
    type: "chat",
  };
  if (Object.keys(th.compat).length > 0) e.compat = th.compat;
  if (th.map) e.thinkingLevelMap = th.map;
  const limits = (tpl as unknown as Obj).inputLimits;
  if (input?.includes("image") && limits !== undefined) e.inputLimits = structuredClone(limits);
  return e;
}

// ---------- 版本号 ----------

const isVersion = (v: unknown): v is string => typeof v === "string" && /^\d+\.\d+\.\d+$/.test(v);

async function latestVersion(get: typeof fetch, timeoutMs: number): Promise<string | undefined> {
  try {
    const res = await get(NPM_LATEST_URL, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(timeoutMs) });
    const v = res.ok ? obj(await res.json()).version : undefined;
    return isVersion(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

/** 状态文件里上次成功用过的版本号。 */
function usedVersion(stateFile: string): string | undefined {
  try {
    const v = obj(JSON.parse(readFileSync(stateFile, "utf8"))).clientVersion;
    return isVersion(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

// ---------- 刷新 ----------

/** 不抛错：什么结果都在返回值里。失败时旧文件原样。 */
export async function refreshCodex(opts: RefreshOptions): Promise<RefreshResult> {
  // 出错信息可能引用请求头（例如“这个请求头的值不合法”），所以拿到令牌以后，每条失败原因都先抹掉它。
  const secrets: string[] = [];
  const fail = (why: string): RefreshResult => ({ kind: "failed", summary: `刷新 OpenAI Codex 的模型列表失败：${secrets.reduce((s, x) => s.replaceAll(x, "***"), why)}。旧文件没动。` });
  const get = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? FETCH_TIMEOUT_MS;
  try {
    const catalog = opts.catalog ?? (getBuiltinModels(PROVIDER) as unknown as Model<Api>[]);
    const models = opts.models ?? builtinModels({ credentials: fileCredentials(opts.authFile) });
    let auth: Awaited<ReturnType<Models["getAuth"]>>;
    try {
      // 令牌快过期时 pi-ai 在这里刷新，持凭据文件的锁。
      auth = await models.getAuth(PROVIDER);
    } catch (e) {
      // 只说最外层：cause 里可能是刷新令牌的响应原文。
      return fail(`取不到凭据（${message(e)}）`);
    }
    const token = auth?.auth.apiKey;
    if (!token) return { kind: "skipped", summary: "没登录 OpenAI Codex，什么都没做。" };
    secrets.push(token);
    const account = accountId(token);
    if (account === undefined) return fail("令牌里取不到 ChatGPT 账号号码");
    secrets.push(account);

    const version = (await latestVersion(get, timeoutMs)) ?? usedVersion(opts.stateFile) ?? FALLBACK_CLIENT_VERSION;
    const base = (catalog[0]?.baseUrl ?? DEFAULT_BASE).replace(/\/+$/, "");
    let text: string;
    try {
      const res = await get(`${base}/codex/models?client_version=${version}`, {
        headers: { Accept: "application/json", Authorization: `Bearer ${token}`, "chatgpt-account-id": account, originator: "pi" },
        // 地址只来自 pi-ai 的目录：不跟响应给的跳转。
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) return fail(`HTTP ${res.status}`);
      text = await res.text();
    } catch (e) {
      return fail(`请求出错（${message(e)}）`);
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return fail("响应不是 JSON"); // V8 的报错会引用响应原文，不带
    }
    const listed = selectModels(raw);

    const written = await writeList(PROVIDER, listed.map((item) => buildEntry(item, listed, catalog)), opts, { clientVersion: version });
    if (!written) return fail(`没有可用的模型（client_version ${version}）`);
    const { fresh, kept } = written;
    const fromCatalog = fresh.filter((e) => catalog.some((m) => m.id === e.id)).length;
    return { kind: "ok", summary: `OpenAI Codex 的模型列表已更新：${fresh.length + kept} 个（pi-ai 目录里有的 ${fromCatalog} 个，按元数据生成 ${fresh.length - fromCatalog} 个，保留上次的 ${kept} 个）。` };
  } catch (e) {
    return fail(message(e));
  }
}

// ---------- 命令行 ----------

export const main = (argv: readonly string[], deps: Deps = {}): Promise<number> => runCli(argv, deps, { usage: USAGE, provider: PROVIDER, refresh: refreshCodex });

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
