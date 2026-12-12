// D119 桥这一边：openai-codex 有补充文件时列表就是文件；两家的后台刷新各自独立。不联网。
import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import { createBridge } from "../../../extras/gui/bridge/server.ts";
import type { BridgeOptions } from "../../../extras/gui/bridge/server.ts";
import { STALE_MS } from "../../../extras/gui/bridge/refresh.ts";
import { entry } from "../../modelfile-suite.ts";

type Obj = Record<string, any>;

const oauth = { type: "oauth", access: "A-SECRET", refresh: "R-SECRET", expires: 1 };
const own = (id: string) => entry(id, { provider: "openai-codex", api: "openai-codex-responses" });
const pipe = () => `\\\\.\\pipe\\tau-test-gui-codex-${process.pid}-${Math.random().toString(16).slice(2)}`;
const never = () => new Promise<never>(() => {});

function home(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "tau-gui-codex-"));
  const at = join(dir, "home");
  mkdirSync(join(at, "models"), { recursive: true });
  mkdirSync(join(at, "extras", "models"), { recursive: true });
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return {
    at,
    auth: (all: Obj) => writeFileSync(join(at, "auth.json"), JSON.stringify(all)),
    state: (provider: string, lastSuccess: number) => writeFileSync(join(at, "extras", "models", `${provider}.json`), JSON.stringify({ lastSuccess, seen: {} })),
  };
}

async function open(t: TestContext, at: string, opts: Partial<BridgeOptions>) {
  const bridge = await createBridge({ port: 0, home: at, pipe: pipe(), ...opts });
  t.after(() => bridge.close());
  return async (): Promise<Obj[]> => {
    const r = await fetch(`http://127.0.0.1:${bridge.port}/api/models`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    assert.equal(r.status, 200);
    return ((await r.json()) as Obj).providers as Obj[];
  };
}

test("openai-codex 有可用的补充文件：只列文件里的（目录里别的不列）；没有或不合格就照目录", async (t) => {
  const h = home(t);
  const models = await open(t, h.at, { codexRefresh: never, copilotRefresh: never });
  const codex = async () => (await models()).find((p) => p.id === "openai-codex")!.models.map((m: Obj) => m.id);
  const all = getBuiltinModels("openai-codex").map((m) => m.id);
  assert.deepEqual(await codex(), all, "没有文件");
  const file = join(h.at, "models", "openai-codex.json");
  writeFileSync(file, JSON.stringify({ models: [own("gpt-99-astra"), own(all[0]!)] }));
  assert.deepEqual(await codex(), ["gpt-99-astra", all[0]], "恰好是文件里的");
  writeFileSync(file, "garbage");
  assert.deepEqual(await codex(), all);
});

test("桥启动：两家各自看有没有登录；只登录了 codex 就只刷新 codex", async (t) => {
  const h = home(t);
  h.auth({ "openai-codex": oauth });
  let codex = 0;
  let copilot = 0;
  await open(t, h.at, { codexRefresh: async () => (codex++, never()), copilotRefresh: async () => (copilot++, never()) });
  await sleep(50);
  assert.deepEqual([codex, copilot], [1, 0]);
});

test("/api/models：codex 看自己的状态文件，超过 6 小时才刷新；两家互不挡", async (t) => {
  const h = home(t);
  let codex = 0;
  let copilot = 0;
  const models = await open(t, h.at, { codexRefresh: async () => (codex++, never()), copilotRefresh: async () => (copilot++, { kind: "ok", summary: "" }) });
  await models();
  assert.deepEqual([codex, copilot], [0, 0], "都没登录");
  h.auth({ "openai-codex": oauth, "github-copilot": oauth });
  h.state("openai-codex", Date.now() - 60_000);
  h.state("github-copilot", Date.now() - STALE_MS - 60_000);
  await models();
  assert.deepEqual([codex, copilot], [0, 1], "codex 刚成功过，copilot 旧了");
  h.state("openai-codex", Date.now() - STALE_MS - 60_000);
  h.state("github-copilot", Date.now());
  await models();
  await models();
  assert.deepEqual([codex, copilot], [1, 1], "codex 旧了刷新一次，没完也不再起");
});
