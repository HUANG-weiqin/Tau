// 把 index.html 压成单文件 goal.single.html：真样式和 mock.css 内联，mock.js 内联，
// Archivo 和 JetBrains Mono 只留 latin 子集并转 base64。思源黑体太大，不内联，靠系统字体兜底（微软雅黑 / 苹方）。
// 用法：node docs/design/mock/goal/build.mjs
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const dir = dirname(fileURLToPath(import.meta.url));
const read = (p) => readFileSync(p, "utf8");
let page = read(resolve(dir, "index.html"));

/** 字体样式：只留 latin 子集，url(...) 换成 data URI。 */
function fontCss(file) {
  const css = read(file);
  const base = dirname(file);
  const blocks = css.split(/(?=\/\* [\w-]+ \*\/)/).filter((b) => /-latin-(wdth|wght)-normal \*\//.test(b));
  return blocks
    .map((b) => b.replace(/url\((\.\/files\/[^)]+\.woff2)\)/g, (_, rel) => `url(data:font/woff2;base64,${readFileSync(resolve(base, rel)).toString("base64")})`))
    .join("\n");
}

let inlined = 0;
page = page.replace(/<link rel="stylesheet" href="([^"]+)">\r?\n?/g, (_, href) => {
  const file = resolve(dir, href);
  if (href.includes("noto-sans-sc")) return ""; // 不内联
  inlined++;
  if (href.includes("@fontsource-variable")) return `<style>\n${fontCss(file)}\n</style>\n`;
  return `<style>\n${read(file)}\n</style>\n`;
});
page = page.replace(/<script src="mock\.js"><\/script>/, () => `<script>\n${read(resolve(dir, "mock.js")).replace(/<\/script>/gi, "<\\/script>")}\n</script>`);
page = page.replace(/<!-- 字体：[\s\S]*?-->\n?/, "<!-- 单文件：字体只内联了 latin 子集，中文走系统字体 -->\n");
page = page.replace(/<!-- 真样式。[\s\S]*?-->\n?/, "");

if (/<link rel="stylesheet"/.test(page) || /src="mock\.js"/.test(page)) throw new Error("还有没内联的引用");
const out = resolve(dir, "goal.single.html");
writeFileSync(out, page);
console.log(`ok：内联 ${inlined} 个样式文件，${(Buffer.byteLength(page) / 1024).toFixed(0)} KB → ${out}`);
