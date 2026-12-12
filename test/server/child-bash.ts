// kill.test.ts 的子进程之二：在命名管道上跑真的服务，模型是 faux：还没有助手消息（第一次调模型）就调 bash（命令在环境变量 CHILD_COMMAND 里），
// 之后的回复都是一句话。用法：node test/server/child-bash.ts <pipe> <dbPath> <presetsDir>
// 父进程用 taskkill 硬杀它，所以这里没有任何退出处理。
import "../home.ts";
import { join } from "node:path";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { FauxResponseFactory } from "@earendil-works/pi-ai";
import { sqliteMemory } from "../../src/memory/kv.ts";
import { serve } from "../../src/server/serve.ts";

const [pipe, dbPath, presetsDir] = process.argv.slice(2);
if (!pipe || !dbPath || !presetsDir) throw new Error("用法：child-bash.ts <pipe> <dbPath> <presetsDir>");

const faux = fauxProvider({ models: [{ id: "m", contextWindow: 200_000 }] });
const reply: FauxResponseFactory = (context) =>
  !context.messages.some((m) => m.role === "assistant" || m.role === "toolResult") ? fauxAssistantMessage([fauxToolCall("bash", { command: process.env.CHILD_COMMAND ?? "true", timeout: 60 }, { id: "b1" })], { stopReason: "toolUse" }) : fauxAssistantMessage(fauxText(`收到，共 ${context.messages.length} 条消息。`));
faux.setResponses(Array.from({ length: 1000 }, () => reply));
const models = createModels();
models.setProvider(faux.provider);

await serve({ pipe, dbPath, presetsDir, toolsDir: join(presetsDir, "..", "tools"), models, memory: sqliteMemory });

// 保险：父进程死了（标准输入关闭）就退出，不留下孤儿服务。
process.stdin.on("close", () => process.exit(0));
process.stdin.resume();
