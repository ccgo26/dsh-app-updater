/**
 * 文档一致性测试：把「文档说的事」变成会失败的断言。
 *
 * 为什么需要它：CONTRACT.md / README.md / RELEASING.md 里大量句子是**关于代码的事实**
 * （有哪些路由、有哪些设置键、默认值是什么、有哪些文件）。这类句子由人维护必然漂移，
 * 而漂移不会出声 —— 实测在本仓库已经漂了四处：
 *   - README 路由表漏了 check-update / self-update
 *   - README 文件表漏了 mas.js / multipart.js / pkg-install.js
 *   - README 设置表漏了 5 个键
 *   - CONTRACT 的 reason 枚举漏了 store-current / store-needs-sudo
 *
 * 与其要求「写文档的人别忘」，不如让忘记变成红。
 *
 * **不检查判断类内容**（为什么不做官网直下、为什么 --adopt 不能升级、为什么准入不重复认证）。
 * 那些机器判不了，只能靠评审。本文件只覆盖能判的。
 *
 * 文档被整体删除时，与它相关的断言**跳过**而不是失败 —— 本测试守的是
 * 「文档与代码不一致」，不是「每份文档都必须存在」。仓库可以有意删掉整份文档。
 *
 * 运行：node test/docs.mjs
 */

import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { readFileSync, readdirSync } from "node:fs";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");

let checks = 0;
let failures = 0;
function ok(cond, label, extra) {
  checks += 1;
  if (cond) console.log(`  ✓ ${label}`);
  else {
    failures += 1;
    console.log(`  ✗ ${label}${extra === undefined ? "" : ` — ${JSON.stringify(extra)}`}`);
  }
}
function skip(label) {
  checks += 1;
  console.log(`  · ${label}`);
}
function group(name) {
  console.log(`\n${name}`);
}

const read = (p) => readFileSync(join(root, p), "utf8");
function exists(p) {
  try {
    readFileSync(join(root, p));
    return true;
  } catch {
    return false;
  }
}

/** 抽 markdown 表格的数据行（跳过表头分隔线）。 */
function tableRows(md, headingPredicate) {
  const lines = md.split("\n");
  let start = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (/^#+\s/.test(lines[i]) && headingPredicate(lines[i])) {
      start = i;
      break;
    }
  }
  if (start === -1) return [];
  const rows = [];
  let seenTable = false;
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^#+\s/.test(line) && seenTable) break;
    if (!line.startsWith("|")) continue;
    seenTable = true;
    if (/^\|\s*:?-{2,}/.test(line)) continue;
    const cells = line
      .replace(/^\|/, "")
      .replace(/\|\s*$/, "")
      .split("|")
      .map((c) => c.trim());
    if (cells.every((c) => /^-+$/.test(c) || c === "")) continue;
    rows.push(cells);
  }
  return rows;
}

const pkg = JSON.parse(read("package.json"));
const defaults = (await import("../lib/state.js")).defaultSettings();

const HAS_README = exists("README.md");
/* README.en.md 是英文镜像：它同样会被 agent 读，同样会漂。历史上它**完全没被校验**，
   实测已漂：设置表 9 键 vs 代码 15 键、路由表 8 条 vs 实际 10 条。这里把它一并纳管。 */
const HAS_README_EN = exists("README.en.md");
const HAS_CONTRACT = exists("CONTRACT.md");
/* RELEASING.md 可以放在根目录或 docs/（它已下沉到 docs/，因为它只服务发版任务，
   不该占根目录与 agent 上下文）。两处都找，找到就用。 */
const RELEASING_PATH = ["docs/RELEASING.md", "RELEASING.md"].find(exists) || "docs/RELEASING.md";
const HAS_RELEASING = exists(RELEASING_PATH);

const readme = HAS_README ? read("README.md") : "";
const readmeEn = HAS_README_EN ? read("README.en.md") : "";
const contract = HAS_CONTRACT ? read("CONTRACT.md") : "";
const releasing = HAS_RELEASING ? read(RELEASING_PATH) : "";

/* ------------------------------------------------------------------ *
 * 1. README 接口表 == 真实注册的路由
 * ------------------------------------------------------------------ */
group("README「接口（宿主半身）」表");

if (!HAS_README) {
  skip("README 不存在，跳过接口表检查");
} else {
  const ifaceRows = tableRows(readme, (h) => h.includes("接口"));
  ok(ifaceRows.length > 0, "找到接口表", { rows: ifaceRows.length });

  const documentedRoutes = ifaceRows
    .filter((r) => /^(GET|POST)$/.test(r[0]))
    .map((r) => ({ method: r[0], path: r[1].replace(/`/g, "") }));

  /* 真实路由：不 mock 宿主，直接读 index.js 里的 register("...") 调用。 */
  const indexSource = read("lib/index.js");
  const registeredPaths = [...indexSource.matchAll(/register\("([^"]+)"/g)].map((m) => `/dsh-app-updater${m[1]}`);
  const WRITE = ["/scan", "/update", "/cancel", "/settings", "/open-downloads", "/self-update"];
  const realRoutes = registeredPaths.map((p) => ({
    method: WRITE.includes(p.replace("/dsh-app-updater", "")) ? "POST" : "GET",
    path: p,
  }));

  const docSet = documentedRoutes.map((r) => `${r.method} ${r.path}`).sort();
  const realSet = realRoutes.map((r) => `${r.method} ${r.path}`).sort();

  ok(JSON.stringify(docSet) === JSON.stringify(realSet), "文档路由表与 index.js 逐条相同", {
    missingFromDoc: realSet.filter((r) => !docSet.includes(r)),
    staleInDoc: docSet.filter((r) => !realSet.includes(r)),
  });
  ok(
    documentedRoutes.every((r) => r.path.startsWith("/dsh-app-updater/")),
    "所有文档路由都在插件前缀下"
  );
}

/* ------------------------------------------------------------------ *
 * 2. README 设置表 == defaultSettings()
 * ------------------------------------------------------------------ */
group("README「设置项」表");

if (!HAS_README) {
  skip("README 不存在，跳过设置表检查");
} else {
  const settingRows = tableRows(readme, (h) => h.includes("设置项"));
  const documentedKeys = settingRows
    .map((r) => (r[0] || "").replace(/`/g, ""))
    .filter((k) => /^[a-zA-Z][a-zA-Z0-9]*$/.test(k));

  const realKeys = Object.keys(defaults).sort();
  ok([...documentedKeys].sort().join() === realKeys.join(), "设置表键集合 == defaultSettings() 键集合", {
    missingFromDoc: realKeys.filter((k) => !documentedKeys.includes(k)),
    staleInDoc: documentedKeys.filter((k) => !realKeys.includes(k)),
  });

  /* 默认值列必须与代码一致（true / false / 空 / 数字）。 */
  const valueDrift = [];
  for (const row of settingRows) {
    const key = (row[0] || "").replace(/`/g, "");
    if (!(key in defaults)) continue;
    const claimed = (row[1] || "").replace(/`/g, "").trim();
    const actual = defaults[key];
    const asText = actual === "" ? "空" : String(actual);
    if (claimed !== asText) valueDrift.push({ key, documented: claimed, actual });
  }
  ok(valueDrift.length === 0, "设置表「默认」列与代码默认值一致", valueDrift);
}

/* ------------------------------------------------------------------ *
 * 3. README「文件」表 == lib/ 实际文件
 * ------------------------------------------------------------------ */
group("README「文件」表");

if (!HAS_README) {
  skip("README 不存在，跳过文件表检查");
} else {
  const fileRows = tableRows(readme, (h) => h.trim() === "## 文件");
  const documentedLib = fileRows
    .map((r) => (r[0] || "").replace(/`/g, ""))
    .filter((f) => f.startsWith("lib/") && f.endsWith(".js"))
    .map((f) => f.replace("lib/", ""));

  const actualLib = readdirSync(join(root, "lib"))
    .filter((f) => f.endsWith(".js"))
    .sort();

  ok([...documentedLib].sort().join() === actualLib.join(), "文件表 lib/*.js 与磁盘逐字相同（新增模块必须写进表）", {
    missingFromDoc: actualLib.filter((f) => !documentedLib.includes(f)),
    staleInDoc: documentedLib.filter((f) => !actualLib.includes(f)),
  });
}

/* ------------------------------------------------------------------ *
 * 4. CONTRACT.md 的 reason 枚举 == REASON_TEXT 键表
 * ------------------------------------------------------------------ */
group("CONTRACT.md reason 枚举");

const clientSource = read("lib/client.js");
const reasonTextBlock = clientSource.match(/const REASON_TEXT = \{([\s\S]*?)\n    \};/);
const reasonKeys = [...(reasonTextBlock ? reasonTextBlock[1] : "").matchAll(/^\s*"?([a-z][a-z-]*)"?\s*:/gm)]
  .map((m) => m[1])
  .sort();

if (!HAS_CONTRACT) {
  skip("CONTRACT.md 不存在，跳过 reason 枚举检查");
} else {
  /* CONTRACT 现在只说「reason 取值域由 REASON_TEXT 唯一确定」，不再逐条抄一遍。
     所以这里断言的是**它有没有把这件事说清楚**，而不是抄得全不全：
     文档必须点名 REASON_TEXT 这个真实来源，否则读者无从核对。 */
  ok(
    /REASON_TEXT/.test(contract),
    "CONTRACT 把 reason 取值域指向 REASON_TEXT（唯一来源），而不是自己抄一份"
  );
  ok(
    !/null \|\s*"not-in-catalog"/.test(contract),
    "CONTRACT 里没有手抄的 reason 枚举块（抄了就会漂，历史上漏过 2 个值）"
  );
  /* 唯一来源本身必须存在且非空 */
  ok(reasonKeys.length >= 10, `REASON_TEXT 覆盖 ${reasonKeys.length} 个 reason`, reasonKeys);
}

/* ------------------------------------------------------------------ *
 * 4.6 「哪些设置在面板里可改」必须与 client.js 的 TOGGLES 一致
 * ------------------------------------------------------------------ */
group("面板可改项 vs 文档");

/* 面板只有布尔开关 + downloadDir 一个文本框，没有数值输入。
   文档若声称「都能在面板改」，用户会去找一个不存在的控件。 */
const clientSrc = read("lib/client.js");
const toggleBlock = clientSrc.slice(
  clientSrc.indexOf("const TOGGLES = ["),
  clientSrc.indexOf("];", clientSrc.indexOf("const TOGGLES = ["))
);
const panelKeys = new Set([...toggleBlock.matchAll(/key:\s*"([a-zA-Z]+)"/g)].map((m) => m[1]));
panelKeys.add("downloadDir"); /* 独立文本框 */

const apiOnly = Object.keys(defaults).filter((k) => !panelKeys.has(k)).sort();
ok(panelKeys.size >= 10, `面板可改项 ${panelKeys.size} 个（含 downloadDir）`, [...panelKeys].sort());

/**
 * 光在文档任意位置出现键名不算数 —— 表格里本来就有全部键名。
 * 真正要断言的是：那句「这些只能走 API」的说明里把 apiOnly 列全了。
 * 否则用户看到表格会以为界面上有对应控件（其实没有）。
 */
for (const [doc, text] of [["README.md", readme], ["README.en.md", readmeEn]]) {
  if (!text) continue;
  /* 抓「只能走 API / API-only」那句话所在的段落 */
  const m = text.match(/[^\n]*(只能走 API|API-only)[\s\S]{0,600}?(?:\n\s*\n|```)/);
  if (!m) {
    ok(false, `${doc} 有「只能走 API」的说明`);
    continue;
  }
  const para = m[0];
  const missing = apiOnly.filter((k) => !para.includes(k));
  ok(missing.length === 0, `${doc} 的「只能走 API」说明列全了这些键`, { apiOnly, missing, para: para.slice(0, 160) });
}

/* ------------------------------------------------------------------ *
 * 5. 版本一致性（无论文档是否齐全都要查）
 * ------------------------------------------------------------------ */
group("版本一致性");

const changelog = read("CHANGELOG.md");
const clTop = changelog.match(/^## \[([0-9]+\.[0-9]+\.[0-9]+)\]/m);
ok(Boolean(clTop), "CHANGELOG 顶部有 `## [x.y.z]` 标题");
if (clTop) ok(clTop[1] === pkg.version, `CHANGELOG 顶部版本 ${clTop[1]} == package.json ${pkg.version}`);

/* 只有一类版本号是**必须**真实的：安装 / 自更新命令里显式 pin 的版本。
   历史小节的「1.3.16 性能」是合法引用，不该被这条规则误伤。 */
const releasedVersions = new Set([...changelog.matchAll(/^##? \[?([0-9]+\.[0-9]+\.[0-9]+)\]?/gm)].map((m) => m[1]));
const badPins = [];
for (const [file, text] of [
  ["README.md", readme],
  [RELEASING_PATH, releasing],
]) {
  for (const m of text.matchAll(/dsh-app-updater@(<[^>]+>|[0-9]+\.[0-9]+\.[0-9]+)/g)) {
    const v = m[1];
    if (v.startsWith("<")) continue;
    if (releasedVersions.has(v) || v === pkg.version) continue;
    badPins.push(`${file}: dsh-app-updater@${v}`);
  }
}
ok(badPins.length === 0, "文档里可复制的安装命令 pin 的版本都真实存在", badPins);

/* ------------------------------------------------------------------ *
 * 6. 文档里引用的文件路径都存在
 * ------------------------------------------------------------------ */
group("文档引用的路径");

const presentDocs = ["README.md", "README.en.md", "CONTRACT.md", RELEASING_PATH].filter(exists);
const missingPaths = [];
for (const doc of presentDocs) {
  for (const m of read(doc).matchAll(/`(lib\/[a-z-]+\.js|test\/[a-z-]+\.mjs|\.github\/workflows\/[a-z-]+\.yml)`/g)) {
    try {
      readFileSync(join(root, m[1]));
    } catch {
      missingPaths.push({ doc, rel: m[1] });
    }
  }
}
ok(missingPaths.length === 0, "文档里引用的 lib/ test/ workflow 路径都真实存在", missingPaths);

/* ------------------------------------------------------------------ *
 * 7. 禁止在文档里硬编码测试项数
 * ------------------------------------------------------------------ */
group("禁止硬编码测试项数");

/**
 * 项数每次新增断言都会变，写进文档必然过期（历史上写过 153/51/12、36/32，全是旧值）。
 * 正确写法是「以 npm test 输出为准」。这条规则机器可判，不必靠评审记住。
 */
const countPattern = /(\d+)\s*\/\s*(\d+)\s*(?:项|个)?(?:断言|测试|全部通过)/;
const hardcoded = [];
for (const doc of presentDocs) {
  for (const line of read(doc).split("\n")) {
    if (countPattern.test(line) && !/以\s*`?npm test`?\s*(?:的)?实际输出为准/.test(line)) {
      hardcoded.push({ doc, line: line.trim().slice(0, 90) });
    }
  }
}
ok(hardcoded.length === 0, "文档里没有硬编码的测试项数（必须写「以 npm test 实际输出为准」）", hardcoded);

/* ------------------------------------------------------------------ *
 * 8. RELEASING 教的命令 == CI 真正执行的命令
 * ------------------------------------------------------------------ */
group("RELEASING 与 CI 一致");

const workflow = read(".github/workflows/release.yml");
/* 只看真实 run 行：注释里会解释「为什么不能传 --provenance」，不该被判为违规。 */
const workflowRuns = workflow
  .split("\n")
  .filter((l) => !/^\s*#/.test(l))
  .join("\n");

if (!HAS_RELEASING) {
  skip("RELEASING.md 不存在，跳过与 CI 的一致性检查");
} else {
  ok(/git tag/.test(releasing), "RELEASING 描述了打 tag 发版");
  ok(/tags:\s*\n\s*-\s*"v\*"/.test(workflow), "workflow 由 v* tag 触发（与 RELEASING 一致）");
  ok(workflowRuns.includes("npm test"), "workflow 跑 npm test（与 RELEASING 的「三套测试必须全绿」一致）");
  ok(workflowRuns.includes("npm publish"), "workflow 执行 npm publish");
  ok(!/npm publish[^\n]*--provenance/.test(workflowRuns), "workflow 的 npm publish 不带 --provenance（OIDC 下自动生成）");
  ok(!/registry-url:/.test(workflowRuns), "workflow 不设 registry-url（会写入空 _authToken 抢占 OIDC）");
  /* 1.5.5：OIDC 失效时不能让发版单点卡死。
     v1.5.5 现场：前 6 步全过，只在 npm publish 报 ENEEDAUTH，而 npm 侧
     Trusted Publishing 只能网页人工修（npm trust 拒绝绕过 2FA 的 token）。
     所以 workflow 必须保留「没有 secret 走 OIDC / 有 secret 走临时 .npmrc」两条通道。
     断言它**两条都在**，避免日后有人「简化」成只剩一条。 */
  ok(/secrets\.NPM_TOKEN/.test(workflow), "workflow 读取 NPM_TOKEN secret（回退通道入口）");
  ok(/NPM_CONFIG_USERCONFIG/.test(workflow), "回退通道用 NPM_CONFIG_USERCONFIG 注入，不改全局 .npmrc");
  /* 断言的是**结果**而不是实现手段：无论用 trap 还是显式 rm，发布结束后那份
     含 _authToken 的临时文件都必须消失。写成 `rm -f "$NPMRC"` 这种形状即可覆盖，
     不锁死某一种写法（1.5.5 从 trap 改显式 rm 时这条就误报过一次）。 */
  ok(
    /rm -f "\$NPMRC"/.test(workflow) || /trap[^\n]*rm -f/.test(workflow),
    "临时的 .npmrc 一定会被删除（凭据不留在 runner 上）",
  );
  ok(/npm publish --access public/.test(workflow), "两条通道最终都调用同一句 npm publish");
  ok(/dsh-app-updater\.tgz/.test(releasing), "RELEASING 写明资产名 dsh-app-updater.tgz（不带版本号）");
  ok(/grep -qx 'dsh-app-updater\.tgz'/.test(workflow), "workflow 里有资产名断言（与 RELEASING 第 4 节一致）");
}

/* ------------------------------------------------------------------ *
 * 9. 文档体积预算：不得无人看管地膨胀
 * ------------------------------------------------------------------ */
group("文档体积预算");

/**
 * 预算是**硬上限**，防止文档再次长回来。超了只有两条路：删内容，或有意识地调高
 * 并在这里留一句为什么 —— 后者本身就是一次评审。
 */
const DOC_BUDGET = {
  "README.md": 30700,
  "README.en.md": 17250,
  "CONTRACT.md": 13500,
  [RELEASING_PATH]: 10000,
};
for (const [doc, limit] of Object.entries(DOC_BUDGET)) {
  if (!exists(doc)) {
    skip(`${doc} 不存在`);
    continue;
  }
  const bytes = readFileSync(join(root, doc)).length;
  ok(bytes <= limit, `${doc} ${bytes} ≤ ${limit} 字节`);
}

console.log(`\n${failures === 0 ? "全部通过" : "存在失败"}：${checks - failures}/${checks}`);
process.exit(failures === 0 ? 0 : 1);
