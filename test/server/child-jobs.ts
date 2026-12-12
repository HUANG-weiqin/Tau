// jobs-soak.test.ts 的子进程：在命名管道上跑真的服务，模型是 faux。
// 回复由用户消息驱动：看最后一条助手消息之后的用户消息，每行 `CMD <json>`（{ command, timeout }）出一个 bash 调用，同一条助手消息里放完；
// 找不到 CMD 行（刚收到工具结果或通知）就回一句话。用法：node test/server/child-jobs.ts <pipe> <dbPath> <presetsDir>
// 父进程用 taskkill /PID 硬杀它（不带 /T），所以这里没有任何退出处理。
import "../home.ts";
import { join } from "node:path";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { FauxResponseFactory } from "@earendil-works/pi-ai";
import { sqliteMemory } from "../../src/memory/kv.ts";
import { serve } from "../../src/server/serve.ts";

const [pipe, dbPath, presetsDir] = process.argv.slice(2);
if (!pipe || !dbPath || !presetsDir) throw new Error("用法：child-jobs.ts <pipe> <dbPath> <presetsDir>");

const faux = fauxProvider({ models: [{ id: "m", contextWindow: 200_000 }] });

const reply: FauxResponseFactory = (context) => {
  const { messages } = context;
  const last = messages.findLastIndex((m) => m.role === "assistant");
  const text = messages
    .slice(last + 1)
    .flatMap((m) => (m.role === "user" ? [typeof m.content === "string" ? m.content : m.content.map((c) => (c.type === "text" ? c.text : "")).join("")] : []))
    .join("\n");
  const calls = [...text.matchAll(/^CMD (.*)$/gm)].map((m, i) => fauxToolCall("bash", JSON.parse(m[1]!) as { command: string; timeout: number }, { id: `c${messages.length}-${i}` }));
  return calls.length > 0 ? fauxAssistantMessage(calls, { stopReason: "toolUse" }) : fauxAssistantMessage(fauxText(`收到，共 ${messages.length} 条消息。`));
};
// faux 在调用开始时就从队列里取走一步，几个进程会同时调用，所以一次放足。
faux.setResponses(Array.from({ length: 100_000 }, () => reply));
const models = createModels();
models.setProvider(faux.provider);

await serve({ pipe, dbPath, presetsDir, toolsDir: join(presetsDir, "..", "tools"), models, memory: sqliteMemory });

// 保险：父进程死了（标准输入关闭）就退出，不留下孤儿服务。
process.stdin.on("close", () => process.exit(0));
process.stdin.resume();
