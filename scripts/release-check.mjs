#!/usr/bin/env node
/**
 * 发版前检查的可执行版本。
 *
 * RELEASING.md 的「4.5 发版检查清单」原来是一串要人照着敲的命令，其中每一条都能
 * 自动跑。这些命令写进文档只会漂移（而且容易漏抄一步），做成脚本后：
 *
 *   npm run release:check          # 只读检查，任何时候都能跑
 *   npm run release:check -- --tag # 额外校验 HEAD 已在远端（打 tag 前必须过）
 *
 * 退出码非 0 表示不能发版。CI 的 release.yml 复用了同样的判据。
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");

let failures = 0;
function pass(msg) {
  console.log(`  ✓ ${msg}`);
}
function fail(msg, detail) {
  failures += 1;
  console.log(`  ✗ ${msg}${detail ? ` — ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`);
}
function group(name) {
  console.log(`\n${name}`);
}

function sh(cmd, args, opts = {}) {
  try {
    return execFileSync(cmd, args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...opts }).trim();
  } catch (err) {
    /* execFileSync 的 err.stdout/ph 里才有真正的失败原因；err.message 只是命令行。 */
    const out = `${err.stdout || ""}${err.stderr || ""}`.trim();
    return { error: out || err.message };
  }
}

const wantTag = process.argv.includes("--tag");
/**
 * CI 模式：流水线里 `npm test` 已经跑过五套测试、检出目录天然干净，
 * 再跑一遍只是白等。只保留 CI 特有的判据（版本一致、包内容、文档版本引用）。
 */
const ciMode = process.argv.includes("--ci");

/* ------------------------------------------------------------------ *
 * 1. 版本三处一致
 * ------------------------------------------------------------------ */
group("版本一致性（package.json / CHANGELOG / tag）");

const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const changelog = readFileSync(join(root, "CHANGELOG.md"), "utf8");

const clTop = changelog.match(/^## \[([0-9]+\.[0-9]+\.[0-9]+)\]/m);
if (clTop && clTop[1] === pkg.version) pass(`package.json 与 CHANGELOG 顶部同为 ${pkg.version}`);
else fail("package.json 与 CHANGELOG 顶部版本不一致", { pkg: pkg.version, changelog: clTop && clTop[1] });

/* CHANGELOG 顶部那节必须有内容（空的 Release 说明 gh 会报错） */
const clSection = changelog.split(/^## \[/m)[1] || "";
const clBody = clSection.split("\n").slice(1).join("\n").trim();
if (clBody.length > 40) pass(`CHANGELOG 顶部小节有内容（${clBody.length} 字节）`);
else fail("CHANGELOG 顶部小节为空或过短，Release 说明会是空的");

/* ------------------------------------------------------------------ *
 * 2. 测试全绿（三套 + 契约 + 文档）
 * ------------------------------------------------------------------ */
group("测试");

const suites = ["test/unit.mjs", "test/render.mjs", "test/deny.mjs", "test/contract.mjs", "test/docs.mjs"];
for (const suite of ciMode ? [] : suites) {
  const out = sh(process.execPath, [join(root, suite)]);
  if (typeof out === "string" && /全部通过/.test(out)) pass(suite);
  else if (typeof out === "string" && /存在失败/.test(out)) {
    /* 只摘真正红的那几行，别把整套输出倒出来 */
    const red = out.split("\n").filter((l) => l.includes("✗")).slice(0, 4);
    fail(suite, red.length ? red : "有失败但没打印明细");
  } else {
    fail(suite, typeof out === "string" ? out.split("\n").slice(-3).join(" / ") : out.error);
  }
}
if (ciMode) console.log("  · 跳过测试（CI 里 npm test 已跑过）");

/* ------------------------------------------------------------------ *
 * 3. 工作区干净（不许带着未提交改动发版）
 * ------------------------------------------------------------------ */
group("工作区");

if (ciMode) {
  /* CI 检出的是 tag 本身，没有「未提交改动」这个概念，也不该去比 origin/main。 */
  console.log("  · 跳过（CI 从 tag 检出，工作区由流水线保证）");
} else {
  const status = sh("git", ["status", "--porcelain"]);
  if (typeof status === "string" && status === "") pass("工作区干净");
  else fail("工作区有未提交改动", typeof status === "string" ? status.split("\n").slice(0, 5) : "git status 失败");
}

/* ------------------------------------------------------------------ *
 * 4. HEAD 已在远端（用 GitHub 推送 → 再 npm publish 的纪律）
 * ------------------------------------------------------------------ */
group("远端同步");

if (ciMode) {
  console.log("  · 跳过（CI 由 tag 触发，HEAD 就是 tag 的提交）");
} else if (wantTag) {
  sh("git", ["fetch", "origin", "--quiet"]);
  const head = sh("git", ["rev-parse", "HEAD"]);
  const remote = sh("git", ["rev-parse", "origin/main"]);
  if (typeof head === "string" && typeof remote === "string" && head === remote) pass("HEAD == origin/main（可以打 tag）");
  else fail("HEAD 不在 origin/main 上，先 git push", { head, remote });
} else {
  const ahead = sh("git", ["rev-list", "--count", "origin/main..HEAD"]);
  if (typeof ahead === "string" && ahead === "0") pass("本地没有领先远端的提交");
  else if (typeof ahead === "string") console.log(`  · 本地领先远端 ${ahead} 个提交（打 tag 前记得 push）`);
}

/* ------------------------------------------------------------------ *
 * 5. 包内容断言（市场链接依赖资产名与文件清单）
 * ------------------------------------------------------------------ */
group("包内容");

const files = pkg.files || [];
for (const required of ["lib", "test", "cordis.patch.yml", "README.md", "CONTRACT.md", "docs/RELEASING.md"]) {
  if (files.includes(required)) pass(`files 含 ${required}`);
  else fail(`files 缺 ${required}`);
}

const tgz = sh("npm", ["pack", "--silent", "--dry-run", "--json"]);
if (typeof tgz === "string" && tgz.trim().startsWith("[")) {
  try {
    const parsed = JSON.parse(tgz);
    const count = parsed[0] && parsed[0].entryCount;
    if (typeof count === "number" && count > 10) pass(`npm pack 可产出（${count} 个文件）`);
    else fail("npm pack 产出异常", { count });
  } catch {
    fail("npm pack --dry-run 输出无法解析");
  }
} else {
  fail("npm pack --dry-run 失败", typeof tgz === "string" ? tgz.slice(0, 200) : "命令不可用");
}

/* 资产名规则：README 与市场用 latest/download/dsh-app-updater.tgz，必须不带版本号。
   文档可能被有意删除，所以先判存在再读 —— 无条件 readFileSync 会在那种情况下 ENOENT 崩掉。 */
const readIfExists = (p) => {
  try {
    return readFileSync(join(root, p), "utf8");
  } catch {
    return null;
  }
};

const readmeText = readIfExists("README.md");
if (readmeText === null) {
  console.log("  · README 不存在，跳过资产名链接检查");
} else if (/releases\/latest\/download\/dsh-app-updater\.tgz/.test(readmeText)) {
  pass("README 用的是不带版本号的 latest/download 资产名");
} else {
  fail("README 的下载链接不再指向 dsh-app-updater.tgz");
}

/* ------------------------------------------------------------------ *
 * 6. 文档里可复制的命令 pin 了不存在的版本
 * ------------------------------------------------------------------ */
group("文档里的版本引用");

const released = new Set([...changelog.matchAll(/^##? \[?([0-9]+\.[0-9]+\.[0-9]+)\]?/gm)].map((m) => m[1]));
const badPins = [];
for (const doc of ["README.md", "docs/RELEASING.md"]) {
  const text = readIfExists(doc);
  if (text === null) continue;
  for (const m of text.matchAll(/dsh-app-updater@(<[^>]+>|[0-9]+\.[0-9]+\.[0-9]+)/g)) {
    if (m[1].startsWith("<")) continue;
    if (!released.has(m[1]) && m[1] !== pkg.version) badPins.push(`${doc}: dsh-app-updater@${m[1]}`);
  }
}
if (badPins.length === 0) pass("所有 pin 的具体版本都真实发布过");
else fail("文档 pin 了不存在的版本", badPins);

console.log(`\n${failures === 0 ? "✓ 可以发版" : `✗ 不能发版（${failures} 项未通过）`}`);
process.exit(failures === 0 ? 0 : 1);
