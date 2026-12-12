// D105 最重要的一条：拿 pi-ai 目录里每个 Copilot 聊天模型 M，用 M 自己的字段造一份 `/models` 条目，当作“目录里没有 M”生成条目，
// 再比较 pi-ai 对生成的条目和对 M 本身组出的请求体。差在哪里，要么改生成的规则，要么在 KNOWN 里写明为什么可以接受。
import { test } from "node:test";
import assert from "node:assert/strict";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import type { Api, Model, ThinkingLevel } from "@earendil-works/pi-ai";
import { builtinModels, getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import { buildEntry } from "../../../extras/models/copilot.ts";

type Obj = Record<string, any>;
const catalog = getBuiltinModels("github-copilot") as unknown as Model<Api>[];
const models = builtinModels({ credentials: { read: async () => ({ type: "api_key" as const, key: "k" }), list: async () => [], modify: async () => assert.fail(), delete: async () => assert.fail() } });

/** 用 M 自己的字段造一份 `/models` 条目。 */
function synthesize(m: Model<Api>): Obj {
  const compat = (m.compat ?? {}) as Obj;
  const map = (m.thinkingLevelMap ?? {}) as Obj;
  const levels = getSupportedThinkingLevels(m).filter((l) => l !== "off");
  const noEffort = m.api === "openai-completions" && compat.supportsReasoningEffort === false;
  const efforts = noEffort || !m.reasoning ? [] : [...new Set([...levels.map((l) => (typeof map[l] === "string" ? map[l] : l)), ...(typeof map.off === "string" ? [map.off] : [])])];
  const image = m.input.includes("image");
  return {
    id: m.id,
    name: m.name,
    supported_endpoints: m.api === "anthropic-messages" ? ["/v1/messages", "/chat/completions"] : m.api === "openai-responses" ? ["/responses", "ws:/responses"] : ["/chat/completions"],
    model_picker_enabled: true,
    capabilities: {
      type: "chat",
      limits: { max_prompt_tokens: m.contextWindow, max_output_tokens: m.maxTokens, ...(image ? { vision: { max_prompt_images: 20 } } : {}) },
      supports: { tool_calls: true, streaming: true, vision: image, thinking: m.reasoning, adaptive_thinking: compat.forceAdaptiveThinking === true, ...(efforts.length ? { reasoning_effort: efforts } : {}) },
    },
  };
}

const CTX = { systemPrompt: "sys", messages: [{ role: "user" as const, content: "你好", timestamp: 0 }], tools: [{ name: "t", description: "d", parameters: { type: "object", properties: {} } as never }] };

/** pi-ai 对这个模型组出的请求：地址、请求头（SDK 自己加的除外）、请求体。 */
async function request(model: Model<Api>, reasoning: ThinkingLevel | undefined): Promise<Obj> {
  let seen: Obj | undefined;
  const fetchFn = (async (url: unknown, init?: RequestInit) => {
    // 请求头里 SDK 自己加的（x-stainless-*、user-agent）和每次不同的不比；模型自带的头、授权、版本这些都比。
    const headers = Object.fromEntries([...new Headers(init?.headers)].filter(([k]) => !/^(x-stainless-|user-agent$|x-request-id$)/.test(k)).sort(([a], [b]) => a.localeCompare(b)));
    seen = { url: String(url instanceof Request ? url.url : url), headers, body: JSON.parse(String(init?.body ?? "null")) };
    return new Response("{}", { status: 400 });
  }) as typeof fetch;
  const options: Obj = { apiKey: "k", fetch: fetchFn, maxRetries: 0 };
  if (reasoning) options.reasoning = reasoning;
  await models.streamSimple(model, CTX as never, options as never).result();
  assert.ok(seen, `${model.id} ${reasoning}: 没有发出请求`);
  return seen;
}

/** 两个请求哪里不一样：只列不同的键，值截短。 */
function describe(a: Obj, b: Obj): string {
  const out: string[] = [];
  const walk = (x: any, y: any, at: string): void => {
    if (JSON.stringify(x) === JSON.stringify(y)) return;
    if (x && y && typeof x === "object" && typeof y === "object" && Array.isArray(x) === Array.isArray(y)) for (const k of new Set([...Object.keys(x), ...Object.keys(y)])) walk(x[k], y[k], `${at}.${k}`);
    else out.push(`${at}: ${JSON.stringify(x)?.slice(0, 80)} -> ${JSON.stringify(y)?.slice(0, 80)}`);
  };
  walk(a, b, "");
  return out.join("; ");
}

const TAU_LEVELS: (ThinkingLevel | undefined)[] = [undefined, "minimal", "low", "medium", "high", "xhigh", "max"];

/**
 * 响应里没有、生成不出来的两样，比请求之前对齐成 M 的；别的差别一律算错。
 * 1. 代际开关：这一代模型才支持的写法，生成的条目照同类里最像的那个抄。真遇到的目录外模型比它的模板新，抄过来是对的；
 *    这个测试常常拿新一代去猜旧一代（haiku-4.5 照 haiku-5.5、sonnet-5 照 sonnet-5.5），所以对不上。
 *    不自适应的模型不许带 supportsMidConvoEffort，在下面单独断言。
 * 2. Anthropic 模型能不能关思考（`thinkingLevelMap.off`）：目录里有的关得掉，有的（fable、opus-5.5）关不掉，发给关不掉的会报错。
 *    生成的自适应条目一律当关不掉（`off: null`），不思考时走模型的默认，最坏是多想一点。
 */
const GENERATION = ["supportsMidConvoEffort", "supportsMidConvoSystemMessages", "supportsMidConvoToolChanges", "supportsEagerToolInputStreaming"];
function aligned(gen: Model<Api>, m: Model<Api>): Model<Api> {
  const copy = (into: Obj, from: Obj, key: string): void => {
    if (from[key] === undefined) delete into[key];
    else into[key] = from[key];
  };
  const compat: Obj = { ...(gen.compat as Obj | undefined) };
  for (const key of GENERATION) copy(compat, (m.compat ?? {}) as Obj, key);
  const map: Obj = { ...(gen.thinkingLevelMap as Obj | undefined) };
  if (m.api === "anthropic-messages") copy(map, (m.thinkingLevelMap ?? {}) as Obj, "off");
  return { ...gen, compat, thinkingLevelMap: map } as Model<Api>;
}

test("往返：每个 pi-ai 目录里的 Copilot 聊天模型，当作目录外的新模型生成，发出的请求和目录里的它自己一样", async () => {
  const diffs: string[] = [];
  for (const m of catalog) {
    const rest = catalog.filter((x) => x.id !== m.id);
    const e = buildEntry(synthesize(m), rest);
    assert.ok(e, `${m.id}: 生成不出条目`);
    assert.equal(e.id, m.id);
    const gen = e as unknown as Model<Api>;
    assert.equal(gen.api, m.api, `${m.id}: 接口`);
    if (m.api === "anthropic-messages" && (m.compat as Obj | undefined)?.forceAdaptiveThinking !== true) assert.equal((gen.compat as Obj | undefined)?.supportsMidConvoEffort, undefined, `${m.id}: 不自适应`);
    assert.equal(gen.contextWindow, m.contextWindow);
    assert.equal(gen.maxTokens, m.maxTokens);
    assert.deepEqual(gen.input, m.input);
    const a = new Set(getSupportedThinkingLevels(m)), b = new Set(getSupportedThinkingLevels(gen));
    // 少的只能是 off（不知道能不能关）；多的只能是 minimal（响应不列 minimal，生成的落到 low）。
    assert.deepEqual([...a].filter((l) => !b.has(l) && l !== "off"), [], `${m.id}: 生成的少了级别`);
    assert.deepEqual([...b].filter((l) => !a.has(l) && l !== "minimal"), [], `${m.id}: 生成的多了级别`);
    for (const level of TAU_LEVELS) {
      if (level !== undefined && !a.has(level)) continue; // tau 不会对 M 发它不支持的级别
      const ra = await request(m, level);
      const rb = await request(aligned(gen, m), level);
      try {
        assert.deepEqual(rb, ra);
      } catch {
        diffs.push(`${m.id} @ ${level ?? "none"}: ${describe(ra, rb)}`);
      }
    }
  }
  assert.deepEqual(diffs, [], `请求体有差别：\n${diffs.join("\n")}`);
});
