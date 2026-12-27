/**
 * 契约的可执行版本。
 *
 * 这份测试替代了 CONTRACT.md 里「路由清单 / 写接口闸门 / settings 键 / reason 枚举 /
 * 轮询间隔 / 结果字段」这些**读代码就能知道**的散文。散文会过期，断言不会：
 * 任何一处与 lib/ 不一致，这里直接红。
 *
 * 运行：node test/contract.mjs
 */

import http from "node:http";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { readFileSync } from "node:fs";

const here = dirname(fileURLToPath(import.meta.url));
/* 测试必须用隔离的 DSH_HOME：绝不能继承调用者环境里的真实 ~/.dsh。
   历史上这里是 `process.env.DSH_HOME || ...`，而本机 shell 恰好导出了 DSH_HOME=/Users/ccgo/.dsh，
   于是测试读写的是**用户真实数据目录** —— 断言可能假绿，还会污染真实 state.json
   （实测写进了测试专用的 checkUpdateTimeoutMs）。现在无条件指向仓库内的 .test-home。 */
process.env.DSH_HOME = join(here, "..", ".test-home");
process.env.DSH_APP_UPDATER_ALLOW_LEGACY_LOOPBACK = "1";

const { default: plugin } = await import("../lib/index.js");
const { defaultSettings, settingAppliesTo } = await import("../lib/state.js");
const { PACKAGE_NAME } = await import("../lib/plugin-version.js");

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
function group(name) {
  console.log(`\n${name}`);
}

/** 起一个假宿主，拿回真实注册的路由表。 */
function mount() {
  const routes = [];
  const webServer = {
    register(spec) {
      routes.push(spec);
      return () => {};
    },
  };
  const ctx = {
    effect(fn) {
      const dispose = fn();
      return () => {
        if (typeof dispose === "function") dispose();
      };
    },
    inject(deps, fn) {
      fn({ webServer });
    },
  };
  plugin.apply(ctx);
  return routes;
}

const routes = mount();
const paths = routes.map((r) => r.path).sort();

/* ------------------------------------------------------------------ *
 * 1. 路由清单：单一事实来源
 * ------------------------------------------------------------------ */
group("路由清单（宿主真实注册的路径）");

/**
 * 这份清单是**契约本身**，不是文档的转述。加路由必须同时加到这里 ——
 * 这样「文档漏写一条路由」和「路由写错前缀」都会在 CI 里变成红。
 */
const EXPECTED_ROUTES = [
  "/dsh-app-updater/apps.json",
  "/dsh-app-updater/cancel",
  "/dsh-app-updater/check-update",
  "/dsh-app-updater/health.json",
  "/dsh-app-updater/open-downloads",
  "/dsh-app-updater/scan",
  "/dsh-app-updater/self-update",
  "/dsh-app-updater/settings",
  "/dsh-app-updater/state.json",
  "/dsh-app-updater/update",
];

ok(paths.length === EXPECTED_ROUTES.length, `路由条数 ${paths.length}`, { actual: paths });
ok(
  JSON.stringify(paths) === JSON.stringify(EXPECTED_ROUTES),
  "路由集合与契约常量逐字相同",
  { missing: EXPECTED_ROUTES.filter((p) => !paths.includes(p)), extra: paths.filter((p) => !EXPECTED_ROUTES.includes(p)) }
);
ok(
  routes.every((r) => r.kind === "exact"),
  "所有路由 kind=exact（前缀匹配会让 /state.json.bak 之类误命中）"
);
ok(
  routes.every((r) => typeof r.handler === "function"),
  "所有路由都挂了 handler"
);
ok(
  routes.every((r) => r.auth === "anonymous" || r.auth === "required"),
  "auth 只有 required / anonymous 两个取值"
);

/* ------------------------------------------------------------------ *
 * 2. 写接口闸门：method / confirm / csrfToken
 * ------------------------------------------------------------------ */
group("写接口闸门");

const WRITE_PATHS = [
  "/dsh-app-updater/scan",
  "/dsh-app-updater/update",
  "/dsh-app-updater/cancel",
  "/dsh-app-updater/settings",
  "/dsh-app-updater/open-downloads",
  "/dsh-app-updater/self-update",
];
const READ_PATHS = paths.filter((p) => !WRITE_PATHS.includes(p));

ok(
  READ_PATHS.length === 4 && WRITE_PATHS.length === 6,
  "读写路由划分：4 读 / 6 写",
  { read: READ_PATHS, write: WRITE_PATHS }
);

/** 起一个带真实 HTTP 的服务，逐条打请求。 */
function serve(routeList) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const route = routeList.find((r) => r.path === url.pathname);
    if (!route) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "no route" }));
      return;
    }
    Promise.resolve(route.handler(req, res)).catch((err) => {
      if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: String((err && err.message) || err) }));
    });
  });
  return server;
}

const server = serve(routes);
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;

const stateRes = await (await fetch(base + "/dsh-app-updater/state.json")).json();
const csrfToken = stateRes.csrfToken;
ok(typeof csrfToken === "string" && csrfToken.length > 0, "state.json 下发 csrfToken（写接口的前置条件）");

for (const p of WRITE_PATHS) {
  const short = p.replace("/dsh-app-updater", "");
  const get = await fetch(base + p, { method: "GET" });
  ok(get.status === 405, `${short} 用 GET → 405（method 校验在 handler 里，不靠宿主分发）`);

  const noConfirm = await fetch(base + p, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ csrfToken }),
  });
  ok([400, 403].includes(noConfirm.status), `${short} 缺 confirm:true → ${noConfirm.status}`);

  const noCsrf = await fetch(base + p, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ confirm: true }),
  });
  ok(noCsrf.status === 403, `${short} 缺 csrfToken → 403`);
}

/* 唯一一条「带全闸门应当被接受」的路由：只读语义的 settings 不写盘风险最低 */
const accepted = await fetch(base + "/dsh-app-updater/settings", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ confirm: true, csrfToken, settings: {} }),
});
ok(accepted.status === 200, "confirm + csrfToken 齐备 → 200（闸门不是无条件拒绝）", accepted.status);

/* ------------------------------------------------------------------ *
 * 3. settings：默认值 + 平台裁剪
 * ------------------------------------------------------------------ */
group("settings 契约");

const defaults = defaultSettings();
const DEFAULT_KEYS = Object.keys(defaults).sort();

/**
 * 白名单也是契约：/settings 只接受这些键，新增设置项必须在这里显式登记，
 * 否则用户无法把它关掉（历史上 useSelfUpdater 就漏过）。
 */
const EXPECTED_SETTING_KEYS = [
  "autoElevate",
  "checkOfficialSources",
  "downloadDir",
  "downloadThreads",
  "dryRun",
  "hashFallbackUpgrade",
  "includeRegistryOnly",
  "includeStoreApps",
  "includeUnmanagedApps",
  "keepInstallers",
  "matchSystemArch",
  "useMas",
  "useMultiThreadDownload",
  "useSelfUpdater",
  "useWingetDownload",
].sort();

ok(
  JSON.stringify(DEFAULT_KEYS) === JSON.stringify(EXPECTED_SETTING_KEYS),
  "defaultSettings() 键集合与契约常量逐字相同",
  { missing: EXPECTED_SETTING_KEYS.filter((k) => !DEFAULT_KEYS.includes(k)), extra: DEFAULT_KEYS.filter((k) => !EXPECTED_SETTING_KEYS.includes(k)) }
);

const normalized = await (await fetch(base + "/dsh-app-updater/settings", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ confirm: true, csrfToken, settings: { ...defaults } }),
})).json();
ok(normalized.ok === true, "全量 settings 往返成功");

const unknown = await (await fetch(base + "/dsh-app-updater/settings", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ confirm: true, csrfToken, settings: { notARealKey: 1 } }),
})).json();
ok(
  unknown.ok === false || Object.keys(unknown.settings || {}).every((k) => k !== "notARealKey"),
  "未知键被拒绝或被裁剪（不会静默写进 state.json）",
  unknown
);

/* 平台专属键：在不属于它的平台上必须不落盘 */
const PLATFORM_ONLY = {
  autoElevate: "windows",
  hashFallbackUpgrade: "windows",
  includeRegistryOnly: "windows",
  includeUnmanagedApps: "macos",
  checkOfficialSources: "macos",
  useMas: "macos",
};
for (const [key, family] of Object.entries(PLATFORM_ONLY)) {
  ok(settingAppliesTo(key, family) === true, `${key} 在 ${family} 上生效`);
  const other = family === "windows" ? "macos" : "windows";
  ok(settingAppliesTo(key, other) === false, `${key} 在 ${other} 上不生效（不落盘）`);
}
ok(settingAppliesTo("includeStoreApps", "windows") === true && settingAppliesTo("includeStoreApps", "macos") === true, "includeStoreApps 两个平台通用");
ok(settingAppliesTo("dryRun", "windows") === true && settingAppliesTo("dryRun", "macos") === true, "dryRun 两个平台通用");

/* ------------------------------------------------------------------ *
 * 4. reason 枚举：文档里逐条解释的那些字符串
 * ------------------------------------------------------------------ */
group("reason 枚举");

/**
 * `reason` 是**下发到前端的 API 契约**：客户端按字符串查 REASON_TEXT 渲染文案。
 * 所以真正的枚举就是 REASON_TEXT 的键表 —— 从这里反推，而不是手抄一份到文档里
 * （手抄的那份已经与代码漂移过：漏了 up-to-date / store-current）。
 */
const clientForReasons = readFileSync(join(here, "..", "lib", "client.js"), "utf8");
const reasonTextBlock = clientForReasons.match(/const REASON_TEXT = \{([\s\S]*?)\n    \};/);
ok(Boolean(reasonTextBlock), "client.js 里能找到 REASON_TEXT 字典");

const REASON_TEXT_KEYS = [...(reasonTextBlock ? reasonTextBlock[1] : "").matchAll(/^\s*"?([a-z][a-z-]*)"?\s*:/gm)]
  .map((m) => m[1])
  .sort();

ok(REASON_TEXT_KEYS.length >= 10, `REASON_TEXT 至少覆盖 10 个 reason（实际 ${REASON_TEXT_KEYS.length}）`, REASON_TEXT_KEYS);

/** 服务端真正会写进 `items[].reason` 的取值，只扫赋值点，不扫日志文案。 */
const assignmentSource = ["engine.js", "macos.js", "source-failures.js"]
  .map((f) => readFileSync(join(here, "..", "lib", f), "utf8"))
  .join("\n");

/**
 * `reason` 这个字段名在 lib/ 里被复用，扫赋值点要跳过三种噪声：
 *   - 复核结论的 `{verdict, reason}`（散文，不外泄给客户端）→ 跳过带 verdict 的行
 *   - JSDoc 的 `@returns {… reason: string}`
 *   - 同一行里 `typeof v === "object"` / `source === "registry"` 这类比较字面量
 */
const SOURCE_VALUES = new Set(
  [...assignmentSource.matchAll(/\bsource\s*[:=]\s*"([a-z-]+)"/g)].map((m) => m[1])
);

const assignedReasons = new Set();
for (const line of assignmentSource.split("\n")) {
  if (!/\breason\s*[:=]/.test(line)) continue;
  if (/\bverdict\b|@returns|@param|typeof/.test(line)) continue;
  /* 只取真正的赋值字面量：reason: "x" 或 reason = "x"，且不是 === 比较 */
  for (const m of line.matchAll(/\breason\s*[:=]\s*"([a-z][a-z-]*)"/g)) {
    if (!SOURCE_VALUES.has(m[1])) assignedReasons.add(m[1]);
  }
  /* 三元赋值：reason = cond ? "a" : "b" —— 只取 ? 之后的字面量，
     条件里可能就有 `app.source === "registry"` 这种比较。 */
  const q = line.indexOf("?");
  if (q !== -1 && /\breason\s*=/.test(line.slice(0, q))) {
    for (const m of line.slice(q).matchAll(/"([a-z][a-z-]*)"/g)) {
      if (!SOURCE_VALUES.has(m[1])) assignedReasons.add(m[1]);
    }
  }
}

const unrenderable = [...assignedReasons].filter((r) => !REASON_TEXT_KEYS.includes(r) && r !== "up-to-date");
ok(
  unrenderable.length === 0,
  "服务端赋值的每个 reason 都有对应文案（否则界面上是一条没有说明的行）",
  { unrenderable, assignedReasons: [...assignedReasons].sort() }
);

/** 僵尸枚举：REASON_TEXT 有文案，但代码里永远产生不出来 —— 只允许 pinned（预留）。 */
const ALLOWED_DORMANT = ["pinned"];
const dormant = REASON_TEXT_KEYS.filter((r) => !assignedReasons.has(r) && !ALLOWED_DORMANT.includes(r));
ok(dormant.length === 0, "REASON_TEXT 里没有僵尸键（预留项必须显式登记在 ALLOWED_DORMANT）", { dormant });

/* ------------------------------------------------------------------ *
 * 5. 轮询间隔：文档写错过的数字
 * ------------------------------------------------------------------ */
group("客户端轮询间隔");

const clientSource = readFileSync(join(here, "..", "lib", "client.js"), "utf8");
const busy = clientSource.match(/POLL_BUSY_MS\s*=\s*(\d+)/);
const idle = clientSource.match(/POLL_IDLE_MS\s*=\s*(\d+)/);
ok(busy && busy[1] === "900", "忙时轮询 900ms", busy && busy[1]);
ok(idle && idle[1] === "5000", "空闲轮询 5000ms", idle && idle[1]);

/* ------------------------------------------------------------------ *
 * 6. 包元数据：安装/自更新命令依赖的字段
 * ------------------------------------------------------------------ */
group("包元数据");

const pkg = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8"));
ok(pkg.main === "./lib/index.js", "main 指向宿主半身");
ok(pkg.exports["."] === "./lib/index.js", "exports['.'] 指向宿主半身");
ok(pkg.exports["./client"] === "./lib/client.js", "exports['./client'] 指向浏览器半身");
ok(pkg.exports["./cordis.patch.yml"] === "./cordis.patch.yml", "cordis.patch.yml 可被宿主解析");
ok(pkg.dsh.bundle.patch === "./cordis.patch.yml", "dsh.bundle.patch 指向 patch 文件");
ok(pkg.dsh.client.platform === "web", "dsh.client.platform = web");

const requiredInFiles = ["lib", "test", "cordis.patch.yml", "icon.svg", "README.md", "CONTRACT.md", "docs/RELEASING.md"];
const missingFiles = requiredInFiles.filter((f) => !pkg.files.includes(f));
ok(missingFiles.length === 0, "files 覆盖 lib/test 与三份契约文档", { missingFiles });

ok(PACKAGE_NAME === pkg.name, "plugin-version 的 PACKAGE_NAME 与 package.json 一致");
ok(pkg.repository.url.includes(pkg.name), "repository.url 与包名一致（市场 sourceUrl 依赖它）");

/* engines.dsh 是安装闸门：宿主按 semver.satisfies(v, range, {includePrerelease:true})
   判定（dsh-app-boot 的 unmetRequirements）。这条规则此前无人守，于是 0.3.0-rc.1
   发布后插件仍是「版本不兼容」—— 前端一切正常，只在装的那一刻被拒。
   这里断言的是「范围对每条 DSH 版本线的判定结果」，不是范围字符串本身。

   仓库是零依赖，不引 semver；只实现 engines.dsh 真实用到的形态
   （`||` 连接的若干 `>=X` / `<Y` 子句），比较交给 lib/version.js。
   该判定器已与真实 semver 的 includePrerelease 结果逐条交叉验证过。 */
group("engines.dsh 覆盖的 DSH 版本线");

const { compareVersions } = await import("../lib/version.js");
const dshRange = pkg.engines && pkg.engines.dsh;

/** 把 ">=A <B || >=C" 拆成子句；每个子句是 [下界, 上界) 形式的约束列表。 */
function rangeAccepts(range, version) {
  const clauses = String(range).split("||");
  for (const clause of clauses) {
    const constraints = clause.trim().split(/\s+/).filter(Boolean);
    if (constraints.length === 0) continue;
    const all = constraints.every((c) => {
      const m = /^(>=|>|<=|<|=)?\s*(.+)$/.exec(c);
      if (!m) return false;
      const op = m[1] || "=";
      const bound = m[2].trim();
      const cmp = compareVersions(String(version).trim(), bound);
      if (op === ">=") return cmp >= 0;
      if (op === ">") return cmp > 0;
      if (op === "<=") return cmp <= 0;
      if (op === "<") return cmp < 0;
      return cmp === 0;
    });
    if (all) return true;
  }
  return false;
}

const accepts = (v) => rangeAccepts(dshRange, v);

ok(typeof dshRange === "string" && dshRange.trim() !== "", "engines.dsh 是非空字符串", dshRange);
/* 每条已发布的版本线都要能装：alpha / rc / 正式版都算 */
for (const v of [
  "0.1.5-rc.1",
  "0.2.0-rc.2",
  "0.2.2-rc.5",
  "0.2.3-alpha.2",
  "0.2.3-alpha.4",
  "0.3.0-alpha.1",
  "0.3.0-rc.1",
  "0.3.0",
  "0.3.5",
  "0.4.0-alpha.1",
  "0.4.0-alpha.3",
  "0.4.0-rc.1",
  "0.4.0",
  "0.4.5",
]) {
  ok(accepts(v), `engines.dsh 接受 DSH ${v}`);
}
/* 未经验证的下一条主线必须被拦住 —— 否则等于声明「未来版本也支持」 */
ok(!accepts("0.5.0-rc.1"), "engines.dsh 拦住未适配的 0.5.0-rc.1");

/* ------------------------------------------------------------------ *
 * 7. 测试入口：npm test 必须真的跑全部套件
 * ------------------------------------------------------------------ */
group("测试入口");

const scripts = pkg.scripts.test;
/**
 * 套件名单**从 package.json 派生**，不在这里手抄。
 * 手抄会漂：仓库从三套长到五套时，断言本身停在「三套」，于是它校验的是一个过期事实
 * —— 拿过期值对过期值，永远绿。
 */
const declaredSuites = [...scripts.matchAll(/node\s+(test\/[a-z-]+\.mjs)/g)].map((m) => m[1]);

for (const suite of declaredSuites) {
  ok(Boolean(suite) && readFileSync(join(here, "..", suite), "utf8").length > 0, `npm test 声明的 ${suite} 真实存在`);
}
ok(declaredSuites.length >= 5, `npm test 至少跑 5 套（实际 ${declaredSuites.length} 套）`, declaredSuites);
ok(!scripts.includes("test/harness.mjs"), "test/harness.mjs 不在 npm test 里（无断言，不计分）");

/* 文档里说的套数必须与 package.json 一致 —— 别再出现「文档写三套、实际五套」 */
group("文档与套数");

for (const doc of ["README.md", "docs/RELEASING.md"]) {
  const p = join(here, "..", doc);
  let text = "";
  try {
    text = readFileSync(p, "utf8");
  } catch {
    console.log(`  · ${doc} 不存在，跳过`);
    continue;
  }
  /* 只抓「三套 / 四套 / 五套…测试」这种套数说法 */
  const claims = [...text.matchAll(/([一二三四五六七八九十]|\d+)\s*套(?:测试)?/g)].map((m) => m[0]);
  const CN = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
  const wrong = claims.filter((c) => {
    const raw = c.match(/^([一二三四五六七八九十]|\d+)/)[1];
    const n = CN[raw] !== undefined ? CN[raw] : Number(raw);
    return n !== declaredSuites.length;
  });
  ok(wrong.length === 0, `${doc} 里的「套数」与 package.json 一致（应为 ${declaredSuites.length} 套）`, { wrong, claims });
}

/* ------------------------------------------------------------------ *
 * 8. 语义断言：文档曾教错行为的地方，现在由代码形态守着
 * ------------------------------------------------------------------ */
group("语义断言");

/**
 * 这三条来自一次真实审计：文档写了「清单缺该架构时自动退回自动匹配」，
 * 而代码（engine.js 1.4.6）明确**不再**退回，理由是会装错架构。
 * 文档教错行为比文档过期更严重 —— 它会让人按错的语义改代码。
 */

/* (a) 架构不可用时不退回自动匹配 */
const engineSource = readFileSync(join(here, "..", "lib", "engine.js"), "utf8");
ok(
  /isArchNotFoundError\(text\)/.test(engineSource) && /archUnavailable: true/.test(engineSource),
  "架构包缺失走 archUnavailable 失败路径"
);
ok(
  !/archUnavailable[\s\S]{0,400}?currentFlag\s*=\s*"auto"/.test(engineSource),
  "架构不可用后不会把 currentFlag 改成 auto（不退回自动匹配）"
);

/* (b) item.kind 的取值域 */
const macosSource = readFileSync(join(here, "..", "lib", "macos.js"), "utf8");
const kindValues = new Set();
for (const src of [engineSource, macosSource]) {
  for (const m of src.matchAll(/\bkind\s*:\s*(null|"([a-z]+)")/g)) {
    kindValues.add(m[1] === "null" ? null : m[2]);
  }
}
const KIND_DOMAIN = [null, "cask", "app"];
const badKinds = [...kindValues].filter((k) => !KIND_DOMAIN.includes(k));
ok(badKinds.length === 0, "item.kind 取值域 ⊆ {null, cask, app}（exe/msi/msix/inno 是 installerType）", {
  badKinds,
  found: [...kindValues],
});

/* (c) installerType 与 kind 是两个不同字段，别混 */
ok(/installerType/.test(engineSource), "engine.js 里存在独立的 installerType 字段");

/* ------------------------------------------------------------------ *
 * 8.4 state.json / apps.json 的顶层字段表
 * ------------------------------------------------------------------ */
group("state.json 顶层字段");

/**
 * CONTRACT.md 曾用 2.3KB 的 jsonc 示例复述这张字段表 —— 复述必然漂移
 * （实测示例漏了 catalogMeta，还写死了 pluginInfo 的版本号）。
 * 这里改成对**真实响应**断言，文档只留字段语义与判断。
 */
const stKeys = Object.keys(stateRes).sort();
const EXPECTED_STATE_KEYS = [
  "admission", "apps", "capabilities", "catalogMeta", "csrfToken", "downloadDir",
  "engine", "env", "envSummary", "log", "ok", "phase", "platform",
  "pluginInfo", "saveError", "scan", "settings", "sourceFailureCount", "update", "winget",
].sort();

ok(
  stKeys.join() === EXPECTED_STATE_KEYS.join(),
  "state.json 顶层字段 == 契约常量（加减字段必须显式登记）",
  {
    missing: EXPECTED_STATE_KEYS.filter((k) => !stKeys.includes(k)),
    extra: stKeys.filter((k) => !EXPECTED_STATE_KEYS.includes(k)),
  }
);

const appsBody = await (await fetch(base + "/dsh-app-updater/apps.json")).json();
ok(
  Object.keys(appsBody).sort().join() === ["items", "ok", "scannedAt", "stats", "warnings"].join(),
  "apps.json 顶层字段固定为 items/ok/scannedAt/stats/warnings",
  { actual: Object.keys(appsBody).sort() }
);

/* pluginInfo 必须是活的版本号，不能写死（文档示例里曾写死 1.4.1） */
ok(
  stateRes.pluginInfo && stateRes.pluginInfo.version === pkg.version,
  "pluginInfo.version 来自 package.json 而非写死",
  { got: stateRes.pluginInfo && stateRes.pluginInfo.version, want: pkg.version }
);

/* ------------------------------------------------------------------ *
 * 8.5 平台差异：哪些路由只在某个平台真有作用
 * ------------------------------------------------------------------ */
group("平台差异");

/**
 * 文档曾把「打开下载目录」写成通用能力，实际 `openFolder` 只在 win32 执行，
 * macOS 恒返回 `ok:false`。这类「平台差异被文档抹平」的错误，读者会以为是 bug。
 * 这里把平台分支钉住，改实现时若丢了 win32 判断会红。
 */
const indexSrcForPlatform = readFileSync(join(here, "..", "lib", "index.js"), "utf8")
const openDownloadsImpl = indexSrcForPlatform.slice(indexSrcForPlatform.indexOf('register("/open-downloads"'));
const openBody = openDownloadsImpl.slice(0, openDownloadsImpl.indexOf("});", 600));
ok(
  /process\.platform\s*===\s*"win32"/.test(openBody),
  "open-downloads 有显式 win32 判定（其它平台不假装打开成功）"
);
ok(/exists:\s*existsSync\(dir\)/.test(openBody), "open-downloads 回带 exists，供非 Windows 判断目录是否存在");

/* ------------------------------------------------------------------ *
 * 9. 测试隔离：测试绝不能碰调用者的真实 DSH_HOME
 * ------------------------------------------------------------------ */
group("测试隔离");

/**
 * 真实事故：`process.env.DSH_HOME = process.env.DSH_HOME || <repo>/.test-home` 看着无害，
 * 但本机 shell 恰好导出了 `DSH_HOME=/Users/ccgo/.dsh` —— 于是测试读写的是**用户真实数据目录**：
 * 断言可能假绿，而且往真实 state.json 里写了测试专用的键（实测发生过）。
 *
 * 正确做法是**无条件**指向仓库内的隔离目录，不理会外部环境。
 * 这里扫所有测试文件的源码，防止有人再写回 `||` 那种形式。
 */
const testFiles = ["unit.mjs", "render.mjs", "deny.mjs", "contract.mjs", "harness.mjs"];
const offenders = [];
for (const f of testFiles) {
  const src = readFileSync(join(here, f), "utf8");
  if (!/DSH_HOME/.test(src)) {
    offenders.push({ file: f, why: "没有设置 DSH_HOME（会继承调用者环境）" });
    continue;
  }
  /* 禁止任何形式的环境继承：只要 DSH_HOME 的赋值里出现 process.env.DSH_HOME 就违规 */
  for (const line of src.split("\n")) {
    if (/^\s*(?:\/\/|\*)/.test(line)) continue; // 注释
    if (/process\.env\.DSH_HOME\s*=\s*process\.env\.DSH_HOME/.test(line)) {
      offenders.push({ file: f, why: "用外部 DSH_HOME 兜底，会污染真实数据目录", line: line.trim() });
    }
  }
}
ok(offenders.length === 0, "所有测试都隔离 DSH_HOME，不继承调用者环境", offenders);

/* 运行时再验一次：当前进程的 DSH_HOME 必须落在仓库内 */
ok(
  String(process.env.DSH_HOME).includes(".test-home"),
  "本测试进程的 DSH_HOME 指向仓库内 .test-home",
  { actual: process.env.DSH_HOME }
);

server.close();
console.log(`\n${failures === 0 ? "全部通过" : "存在失败"}：${checks - failures}/${checks}`);
process.exit(failures === 0 ? 0 : 1);
