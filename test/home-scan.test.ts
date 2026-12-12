// 会跑真 bash 或起服务的测试文件，都要把 home 指到临时目录：任务文件写在 <home>\.tau\extras\shell（D117），
// 跑完也不删，不指的话就写进真的 ~/.tau。满足其一：导入 test/home.ts，或者自己给 USERPROFILE 赋值。
// 只扫导入语句：直接或间接（经 createActions、serve、jobhost、bash、jobs）会碰任务目录的文件。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const root = import.meta.dirname;
const RUNS = /\bfrom\s+["'][^"']*(?:executor\/actions|server\/serve|tools\/bash|tools\/jobs|executor\/jobhost)\.ts["']/;
const SAFE = /import\s+["'](?:\.\.\/)*home\.ts["']|USERPROFILE\s*=/;

test("导入了 actions、serve、bash、jobs、jobhost 的测试文件都把 home 指到了临时目录", () => {
  const offenders: string[] = [];
  let runners = 0;
  for (const rel of readdirSync(root, { recursive: true, encoding: "utf8" })) {
    if (!rel.endsWith(".ts") || path.basename(rel) === "home.ts" || path.basename(rel) === path.basename(import.meta.filename)) continue;
    const text = readFileSync(path.join(root, rel), "utf8");
    if (!RUNS.test(text)) continue;
    runners++;
    if (!SAFE.test(text)) offenders.push(rel.replaceAll("\\", "/"));
  }
  assert.ok(runners >= 10, `只找到 ${runners} 个文件，规则可能失效了`);
  assert.deepEqual(offenders, [], "这些文件会写进真的 ~/.tau：加 import \"../home.ts\"（路径按目录层数）");
});
