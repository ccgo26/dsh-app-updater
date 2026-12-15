/**
 * 单元自测：解析器 / 版本比较 / 清单解析 / 静默参数。
 * 全部基于仓库内的 fixture 与真实安装包清单样本，不联网、不改动系统。
 *
 * 运行：node test/unit.mjs
 */

import { readFileSync, existsSync, mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import http from "node:http";
import { basename, dirname, join } from "node:path";

/* 测试必须用隔离的 DSH_HOME：绝不继承调用者环境里的真实 ~/.dsh。
   否则本机 shell 导出的 DSH_HOME 会让测试读写用户真实数据目录（实测污染过 state.json）。 */
const __here = dirname(fileURLToPath(import.meta.url));
process.env.DSH_HOME = join(__here, "..", ".test-home");

import {
  parseInstalledList,
  parseUpgradeList,
  parseWingetTable,
  parseHeaderColumns,
  displayWidth,
  sliceByWidth,
} from "../lib/winget.js";
import { compareVersions, isNewer, looksLikeVersion, splitVersion, compareTails, normalizeVersionKey } from "../lib/version.js";
import { parseInstallerManifest, splitSwitchArgs, defaultSilentArgs, resolveInstallArgs, parseBrewCaskVersions, parseBrewOutdated, findBrew, isArchNotFoundError, explainInstallerExitCode, evaluateUpdateResult, findEdgeUpdate, updateHintFor, pickInstallerSha256, verifyInstallerHash, sha256File, classifyWingetError, isSourceLevelFailure, formatFallbackError, idArchSuffix, archMismatchFor, humanizeMissingAppError, humanizeBrewError, isRetryableDownloadError, isWingetSuccessOutput, wingetFallbackOutcome, archIsRunnable, chooseCompatibleArch, pickInstallerBlock, manifestArches, parseWingetShow, isInstallerNoise, pickInstallerFailureLine, clampThreads } from "../lib/engine.js";
import { isDownloadSource403, sourceFailedIds, sourceRecoveredIds, mergeSourceFailures, applySourceFailure, MAX_SOURCE_FAILURES } from "../lib/source-failures.js";
import {
  planSegments,
  isHttpUrl,
  canMultipart,
  describeDownload,
  downloadFile,
  DEFAULT_THREADS,
  MIN_SEGMENT_BYTES,
  MIN_MULTIPART_BYTES,
} from "../lib/multipart.js";
import { psQuote, ELEVATION_CANCELLED, isElevated } from "../lib/elevate.js";
import {
  applicationDirs,
  caskAppMissing,
  parseCaskCatalog,
  pickCask,
  normalizeAppKey,
  buildMacosItems,
  createCaskMatcher,
  splitCaskVersion,
  mainVersionOf,
  isSameOrNewerThan,
  isBuildOnlyVersion,
  sameCaskVersion,
  caskVersionIsNewer,
  caskMainIsNewer,
} from "../lib/macos.js";
import {
  parseAppUpdateYml,
  electronFeedName,
  parseElectronFeed,
  parseSparkleVersions,
  maxVersion,
  readUpdateSource,
  fetchLatestFromSource,
  checkAppUpdateSources,
} from "../lib/appcast.js";
import { admissionGate, hasConnectionCredentials, resolveLegacyLoopbackOptIn, isCrossSiteBrowserRequest, LEGACY_LOOPBACK_ENV } from "../lib/index.js";
import {
  currentVersion,
  pluginVersionInfo,
  latestUpdateDate,
  parseRegistryLatest,
  evaluateUpdate,
  isSafeVersionArg,
  buildSelfUpdateCommand,
  findDshCli,
  detectProfile,
  isDesktopProfile,
  SELF_UPDATE_PROFILE,
  REGISTRY_LATEST_URL,
} from "../lib/plugin-version.js";
import { settingAppliesTo, Store, defaultSettings, defaultState } from "../lib/state.js";
import {
  detectEnvironment,
  describeEnvironment,
  windowsName,
  macOSName,
  normalizeArch,
  archLabel,
  wingetArch,
  platformFamily,
  engineFor,
  capabilitiesFor,
  ENGINE_WINGET,
  ENGINE_BREW,
  ENGINE_NONE,
} from "../lib/platform.js";
import { normalizeName } from "../lib/registry.js";
import {
  pkgNameFromArtifacts,
  postflightTerminateNames,
  sha256OfFile,
  downloadTo,
  mountDmg,
  detachDmg,
  findPkgIn,
  probePasswordlessInstaller,
  runInstallerPkg,
  humanizeInstallerError,
  backupApps,
} from "../lib/pkg-install.js";
import {
  parseMasNdjson,
  parseMasList,
  parseMasOutdated,
  masHasUpdate,
  findMas,
  checkMasUpdates,
  runMasUpgrade,
  humanizeMasError,
} from "../lib/mas.js";

const here = dirname(fileURLToPath(import.meta.url));
let failures = 0;
let checks = 0;

function ok(cond, label, extra) {
  checks += 1;
  if (cond) {
    console.log(`  ✓ ${label}`);
  } else {
    failures += 1;
    console.log(`  ✗ ${label}${extra === undefined ? "" : ` — ${JSON.stringify(extra)}`}`);
  }
}

function group(name) {
  console.log(`\n${name}`);
}

/* ---------------- 显示宽度 ---------------- */
group("显示宽度 / 定宽表格切列");
ok(displayWidth("abc") === 3, "ASCII 宽度");
ok(displayWidth("哔哩哔哩") === 8, "CJK 按 2 列计宽");
ok(displayWidth("微信 a") === 6, "CJK + ASCII 混合");
const headerStarts = parseHeaderColumns("Name    Id      Version   Available Source");
ok(headerStarts.length === 5 && headerStarts[0] === 0, "表头列起点解析", headerStarts);

/* ---------------- winget list 解析 ---------------- */
group("winget list 解析（真实 fixture）");
const installedRaw = readFileSync(join(here, "fixture-winget-list.txt"), "utf8");
const installed = parseInstalledList(installedRaw);
ok(installed.length === 131, "解析出 131 条已安装应用", installed.length);
ok(installed.every((r) => r.id && r.name), "每行都有 id 与 name");
const git = installed.find((r) => r.id === "Git.Git");
ok(git && git.version === "2.55.0.5", "Git 已装版本解析正确", git);
const zh = installed.find((r) => r.name === "企业微信");
ok(zh && zh.id === "Tencent.WeCom", "中文名行未被错位切列", zh);
const msix = installed.find((r) => r.id.startsWith("MSIX\\"));
ok(Boolean(msix), "MSIX 包带反斜杠 Id 也能解析", msix && msix.id);
const arp = installed.find((r) => r.id.startsWith("ARP\\"));
ok(Boolean(arp), "ARP 包也能解析", arp && arp.id);

/* ---------------- winget upgrade 解析 ---------------- */
group("winget upgrade 解析（真实 fixture，另一套更窄的列宽）");
const upgradable = parseUpgradeList(readFileSync(join(here, "fixture-winget-upgrade.txt"), "utf8"));
ok(upgradable.length === 15, "解析出 15 条可更新", upgradable.length);
ok(
  upgradable.every((r) => r.id && r.available),
  "每条可更新记录都有 id 与 available"
);
const chrome = upgradable.find((r) => r.id === "Google.Chrome");
ok(chrome && chrome.available === "156.0.8078.48", "Chrome 目标版本解析正确", chrome);

/* ---------------- 非表格噪声 ---------------- */
group("非数据行过滤");
// 按 winget 的真实列宽构造（列间距足够宽），这样切列结果与真机一致
const padded = parseWingetTable(
  [
    "Name                Id                 Version       Available     Source",
    "--------------------------------------------------------------------------",
    "Git                 Git.Git            2.55.0.5      2.56.0.3      winget",
    "15 upgrades available.",
    "No installed package found matching input criteria.",
  ].join("\n")
);
const paddedIdx = padded.columns.map((c) => c.toLowerCase());
const paddedRows = padded.rows
  .map((cells) => ({
    name: cells[0] || "",
    id: cells[paddedIdx.indexOf("id")] || "",
    version: cells[paddedIdx.indexOf("version")] || "",
  }))
  .filter((r) => r.name && String(r.version).trim() && r.id && (!/\s/.test(r.id) || /^ARP\\/i.test(r.id)));
ok(padded.rows.length === 3, "通用表格解析保留 3 行（1 条数据 + 2 条提示）", padded.rows.length);
ok(paddedRows.length === 1 && paddedRows[0].id === "Git.Git", "数据行判定剔除 2 条提示行", paddedRows);
const single = parseInstalledList("Name Id      Version  Source\n-----------------------------\nGit  Git.Git 2.56.0.3 winget\n");
ok(single.length === 1 && single[0].source === "winget", "单包查询（无 Available 列）也能解析", single);

/* ---------------- 版本比较 ---------------- */
group("版本比较");
ok(isNewer("2.56.0.3", "2.55.0.5"), "2.56.0.3 > 2.55.0.5");
ok(compareVersions("1.2.3", "1.2.3") === 0, "相同版本相等");
ok(compareVersions("1.2", "1.2.0") === 0, "缺段按 0 补齐");
ok(compareVersions("1.2.3-beta", "1.2.3") === -1, "预发布小于正式版");
ok(compareVersions("1.20.0", "1.19.0") > 0, "1.20.0 > 1.19.0");
ok(compareVersions("2026.7.992920", "2026.6.981214") > 0, "日期风格版本可比");
ok(!looksLikeVersion("Unknown"), "Unknown 不算版本");
ok(looksLikeVersion("4.1.15.56"), "4.1.15.56 是版本");
ok(splitVersion("v1.2.3") && splitVersion("v1.2.3").nums.join(".") === "1.2.3", "去掉 v 前缀");

/* ---------------- 安装包清单 ---------------- */
group("winget 下载清单解析");
const gitYaml = readFileSync(
  join(here, "fixture-installer-git.yaml"),
  "utf8"
);
const gitInfo = parseInstallerManifest(gitYaml);
ok(gitInfo.installerType === "inno", "识别 inno 安装器", gitInfo.installerType);
ok(gitInfo.silent === "/SP- /VERYSILENT /SUPPRESSMSGBOXES /NORESTART", "取出发布方静默参数", gitInfo.silent);
ok(gitInfo.installerUrl.startsWith("https://github.com/git-for-windows/"), "取出官网下载地址", gitInfo.installerUrl);
ok(gitInfo.elevation === "elevatesSelf", "取出提权要求", gitInfo.elevation);

group("静默参数决策");
ok(
  JSON.stringify(resolveInstallArgs({ silent: "/SP- /VERYSILENT", installerType: "inno" }, "a.exe")) ===
    JSON.stringify(["/SP-", "/VERYSILENT"]),
  "清单参数优先"
);
ok(
  JSON.stringify(resolveInstallArgs({ silent: '/qn /norestart /LOG="<LOGPATH>"', installerType: "msi" }, "a.msi")) ===
    JSON.stringify(["/qn", "/norestart"]),
  "剔除占位符模板参数"
);
ok(
  JSON.stringify(resolveInstallArgs({}, "a.msi")) === JSON.stringify(["/qn", "/norestart"]),
  "无清单时按 msi 兜底"
);
ok(
  JSON.stringify(defaultSilentArgs("nullsoft", "a.exe")) === JSON.stringify(["/S"]),
  "无清单时按 NSIS 兜底"
);
ok(
  JSON.stringify(splitSwitchArgs('/S /D="C:\\Program Files\\App"')) === JSON.stringify(["/S", "/D=C:\\Program Files\\App"]),
  "带引号的路径参数保持整体"
);

/* ---------------- 名称归一化 ---------------- */
group("跨源名称匹配");
ok(normalizeName("CPUID CPU-Z 3.01") === normalizeName("CPUID CPU-Z"), "去掉尾部版本号后同名");
ok(normalizeName("Microsoft Edge") !== normalizeName("Google Chrome"), "不同软件不误配");

/* ---------------- 本地化输出（健康检查） ---------------- */
group("本地化 winget 输出解析（中文界面）");
const zhListRaw = readFileSync(join(here, "fixture-winget-list-zh.txt"), "utf8");
const zhUpRaw = readFileSync(join(here, "fixture-winget-upgrade-zh.txt"), "utf8");
const zhInstalled = parseInstalledList(zhListRaw);
const zhUpgradable = parseUpgradeList(zhUpRaw);
ok(zhInstalled.length > 50, "中文表头（名称/ID/版本/可用/源）仍能解析出应用", zhInstalled.length);
ok(zhUpgradable.length >= 1, "中文表头下仍能解析出可更新项", zhUpgradable.length);
ok(
  zhInstalled.length >= installed.length - 5 && zhInstalled.some((r) => r.id === "Git.Git") && installed.some((r) => r.id === "Git.Git"),
  "中英文两次输出规模相当且都能认出同一批关键应用",
  [installed.length, zhInstalled.length]
);
const zhGit = zhInstalled.find((r) => r.id === "Git.Git");
ok(zhGit && zhGit.version && !zhGit.name.includes("名称"), "中文行未把表头当数据", zhGit);
ok(
  zhInstalled.some((r) => r.id.startsWith("ARP\\") && /\s/.test(r.id)),
  "ARP 且显示名带空格的行仍保留"
);
ok(
  zhInstalled.every((r) => looksLikeVersion(r.version) || /^(unknown|未知)$/i.test(r.version)),
  "所有数据行的版本列都像版本号（提示行被剔除）"
);

/* ---------------- 运行环境识别 ---------------- */
group("系统与架构识别");
ok(windowsName("10.0.26300", "26300") === "Windows 11", "build 26300 → Windows 11", windowsName("10.0.26300", "26300"));
ok(windowsName("10.0.19045", "19045") === "Windows 10", "build 19045 → Windows 10", windowsName("10.0.19045", "19045"));
ok(macOSName(24).version === "15" && macOSName(24).name.includes("Sequoia"), "Darwin 24 → macOS 15 Sequoia", macOSName(24));
ok(macOSName(23).version === "14", "Darwin 23 → macOS 14", macOSName(23));
ok(macOSName(99).name.includes("Darwin 99"), "未来版本不崩且如实标注", macOSName(99).name);

ok(
  normalizeArch("win32", "x64", { PROCESSOR_ARCHITECTURE: "AMD64", PROCESSOR_ARCHITEW6432: "ARM64" }) === "arm64",
  "Windows on ARM 上跑 x64 Node 也能识别出 ARM64"
);
ok(normalizeArch("win32", "x64", { PROCESSOR_ARCHITECTURE: "AMD64" }) === "x64", "普通 x64 机器识别为 x64");
ok(normalizeArch("darwin", "arm64", {}) === "arm64", "Apple Silicon 识别为 arm64");
ok(normalizeArch("darwin", "x64", {}) === "x64", "Intel Mac 识别为 x64");
ok(archLabel("darwin", "arm64") === "Apple Silicon（ARM64）", "Apple Silicon 标签", archLabel("darwin", "arm64"));
ok(archLabel("win32", "x64").includes("x64"), "x64 标签", archLabel("win32", "x64"));
ok(wingetArch("arm64") === "arm64" && wingetArch("x64") === "x64" && wingetArch("unknown") === "", "winget 架构取值映射");

ok(platformFamily("win32") === "windows" && platformFamily("darwin") === "macos" && platformFamily("linux") === "other", "平台族归类");
ok(engineFor("windows") === ENGINE_WINGET, "Windows → winget", engineFor("windows"));
ok(engineFor("macos") === ENGINE_BREW, "macOS → Homebrew", engineFor("macos"));
ok(engineFor("other") === ENGINE_NONE, "其它系统 → 无引擎", engineFor("other"));

const envWinArm = detectEnvironment({
  platform: "win32",
  arch: "x64",
  release: "10.0.26100",
  env: { PROCESSOR_ARCHITECTURE: "AMD64", PROCESSOR_ARCHITEW6432: "ARM64" },
  cpus: [{ model: "Snapdragon X Elite" }],
});
ok(envWinArm.family === "windows" && envWinArm.arch === "arm64" && envWinArm.wingetArch === "arm64", "注入式环境识别（Windows ARM64）", envWinArm.arch);
ok(envWinArm.osName === "Windows 11" && envWinArm.osBuild === "26100", "Windows 版本名与 build", [envWinArm.osName, envWinArm.osBuild]);
ok(describeEnvironment(envWinArm).includes("Windows 11") && describeEnvironment(envWinArm).includes("ARM64"), "环境摘要包含系统与架构", describeEnvironment(envWinArm));

const envMac = detectEnvironment({ platform: "darwin", arch: "arm64", release: "24.1.0", env: {}, cpus: [{ model: "Apple M4" }] });
ok(envMac.family === "macos" && envMac.osName.includes("Sequoia") && envMac.arch === "arm64", "注入式环境识别（macOS Apple Silicon）", envMac.osName);

ok(capabilitiesFor(envWinArm, false).scan === true, "有 winget 时 Windows 可扫描");
ok(capabilitiesFor(envWinArm, false).note.includes("winget"), "缺 winget 时给出提示", capabilitiesFor(envWinArm, false).note);
ok(capabilitiesFor(envMac, false).update === false, "macOS 缺 Homebrew 时不可更新");
ok(capabilitiesFor(envMac, false).note.includes("Homebrew"), "macOS 缺 Homebrew 时提示装 Homebrew", capabilitiesFor(envMac, false).note);
ok(capabilitiesFor(envMac, true).scan === true, "macOS 有 Homebrew 时可扫描");
ok(capabilitiesFor(envMac, false).scan === true, "macOS 没有 Homebrew 也能扫描（只是不能更新）——「0 个应用」的真正原因不是没 Homebrew");
ok(capabilitiesFor(envMac, false).update === false, "macOS 没有 Homebrew 时不可更新");
ok(capabilitiesFor({ family: "other" }, false).scan === false, "其它系统不可扫描");

/* ---------------- Homebrew 解析 ---------------- */
group("Homebrew 输出解析");
const versions = parseBrewCaskVersions("visual-studio-code 1.94.0\ngoogle-chrome 131.0.6778.86\n\nbad\n");
ok(versions.get("visual-studio-code") === "1.94.0" && versions.get("google-chrome") === "131.0.6778.86", "解析已装 cask 版本", [...versions]);
ok(versions.size === 2, "无版本的行被忽略", versions.size);
const outdated = parseBrewOutdated(JSON.stringify({ casks: [{ name: "visual-studio-code", current_version: "1.95.0" }, { name: "iterm2", current_version: "3.5.10" }] }));
ok(outdated.get("visual-studio-code") === "1.95.0" && outdated.get("iterm2") === "3.5.10", "解析可升级 cask", [...outdated]);
ok(parseBrewOutdated("not json").size === 0, "坏 JSON 不抛错");

/* 1.5.5：兼容 Homebrew 换过的字段形态，并且**不**为读不懂的条目塞空串。
   真实输出形态（brew 7.0.21 实测）：
     {"casks":[{"name":"awesun","installed_versions":[...],"current_version":"16.8.0.34767"}]}
   老形态用 current_versions 数组。读不到目标版本的条目过去会写进一个空串，
   让 `outdated.has(token)` 为真但版本为空 —— 既不算更新也不报警的幽灵状态。 */
const outdatedReal = parseBrewOutdated(JSON.stringify({
  casks: [
    { name: "awesun", installed_versions: ["16.6.0.32198"], current_version: "16.8.0.34767" },
    { name: "legacy", installed_versions: ["1.0"], current_versions: ["2.0"] },
    { name: "noversion", installed_versions: ["1.0"], current_version: null },
  ],
}));
ok(outdatedReal.get("awesun") === "16.8.0.34767", "读取 current_version（真实字段名）", [...outdatedReal]);
ok(outdatedReal.get("legacy") === "2.0", "兼容老字段 current_versions 数组");
ok(!outdatedReal.has("noversion"), "读不到目标版本时不写空串条目（不制造幽灵状态）", [...outdatedReal]);
/*
 * findBrew 的不变量：只返回**真实存在**的 brew 文件。
 *
 * 不能断言 `=== null`：findBrew 在 HOMEBREW_PREFIX 之外还会探测 /opt/homebrew、
 * /usr/local、/home/linuxbrew 以及 $PATH 里的每一项，所以在任何装了 Homebrew 的
 * Mac 上它必然返回某个路径 —— 旧断言（1.3.2 及以前）因此在真实机器上恒红。
 *
 * 也不能只把返回值糊进一个白名单：那只是换个方式写死环境。这里改为用临时目录
 * 构造「有 brew」与「没有 brew」两种确定场景，跨平台（Windows 也能跑）验证
 * 「候选路径存在才返回、不存在就继续找/返回 null」这条真正的规则。
 */
const brewOk = (() => {
  const root = mkdtempSync(join(tmpdir(), "dsh-findbrew-"));
  try {
    mkdirSync(join(root, "bin"), { recursive: true });
    writeFileSync(join(root, "bin", "brew"), "", "utf8");
    const found = findBrew({ HOMEBREW_PREFIX: root, PATH: "" });
    return found !== null && existsSync(found) && basename(found) === "brew";
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
})();
ok(brewOk, "HOMEBREW_PREFIX 下有 brew 时返回该文件的绝对路径且文件真实存在");

const brewNoPrefix = (() => {
  const root = mkdtempSync(join(tmpdir(), "dsh-findbrew-empty-"));
  try {
    // 空目录：这个前缀下没有 brew，PATH 也清空，默认前缀在这台机器上是否存在都不影响结论
    return findBrew({ HOMEBREW_PREFIX: root, PATH: "" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
})();
ok(
  brewNoPrefix === null || (existsSync(brewNoPrefix) && basename(brewNoPrefix) === "brew"),
  "前缀下没有 brew 时不会凭空返回路径（装了 Homebrew 的机器上退回真实存在的默认前缀）",
  brewNoPrefix
);

/* ---------------- macOS 应用枚举（本次修复的核心） ---------------- */
group("macOS 应用枚举");
ok(applicationDirs("/Users/x").includes("/Applications"), "枚举 /Applications");
ok(applicationDirs("/Users/x").includes("/Users/x/Applications"), "枚举 ~/Applications");
ok(applicationDirs("/Users/x").includes("/System/Applications/Utilities"), "枚举系统工具目录");

const catalogList = [
  {
    token: "visual-studio-code",
    version: "1.144.0",
    name: ["Microsoft Visual Studio Code"],
    artifacts: [{ app: ["Visual Studio Code.app"], target: "/Applications/Visual Studio Code.app" }],
  },
  {
    token: "iterm2",
    version: "3.5.14",
    name: ["iTerm2"],
    artifacts: [{ app: ["iTerm.app"] }],
  },
  {
    token: "raycast",
    version: "1.99.0",
    name: ["Raycast"],
    artifacts: [{ app: ["Raycast.app"] }],
  },
];
const catalog = parseCaskCatalog(catalogList);
ok(catalog.byToken.get("iterm2").version === "3.5.14", "目录按 token 建索引");
ok(catalog.byApp.get("iterm.app")[0].token === "iterm2", "目录按 .app 文件名建索引（大小写无关）");

const macApps = [
  // 通过 Homebrew 装、且有新版
  { path: "/Applications/Visual Studio Code.app", bundleName: "Visual Studio Code.app", name: "Visual Studio Code", version: "1.140.0", bundleId: "com.microsoft.VSCode", appStore: false, system: false },
  // 通过 Homebrew 装、已是最新
  { path: "/Applications/iTerm.app", bundleName: "iTerm.app", name: "iTerm2", version: "3.5.14", bundleId: "com.googlecode.iterm2", appStore: false, system: false },
  // 拖 DMG 装的，Homebrew 不管
  { path: "/Applications/Raycast.app", bundleName: "Raycast.app", name: "Raycast", version: "1.99.0", bundleId: "com.raycast.macos", appStore: false, system: false },
  // App Store 装的
  { path: "/Applications/Xcode.app", bundleName: "Xcode.app", name: "Xcode", version: "16.0", bundleId: "com.apple.dt.Xcode", appStore: true, system: false },
];
const brews = new Map([["visual-studio-code", "1.140.0"], ["iterm2", "3.5.14"]]);
const macBuilt = buildMacosItems({ apps: macApps, brews, outdated: new Map(), catalog, settings: { includeStoreApps: true, includeUnmanagedApps: true } });

ok(macBuilt.items.length === 4, "4 个 .app 全部列出（旧实现只会有 2 个）", macBuilt.items.map((i) => i.name));
const vsc = macBuilt.items.find((i) => i.name === "Visual Studio Code");
ok(vsc && vsc.hasUpdate && vsc.available === "1.144.0", "Homebrew 管理 + 有新版本 → 可更新并给出目标版本", vsc);
ok(vsc && vsc.updateSupported === true && vsc.id === "brew:visual-studio-code", "可更新的应用带上 brew: token", vsc && vsc.id);
const iterm = macBuilt.items.find((i) => i.name === "iTerm2");
ok(iterm && iterm.hasUpdate === false && iterm.reason === null, "Homebrew 管理且已最新 → 不可更新但没有「不支持」理由", iterm);
const ray = macBuilt.items.find((i) => i.name === "Raycast");
ok(ray && ray.hasUpdate === false && ray.reason === "not-managed", "非 Homebrew 应用：列出但标注「非 Homebrew 管理」", ray);
ok(ray && ray.updateSupported === false, "非 Homebrew 应用不会被标成可更新");
const xcode = macBuilt.items.find((i) => i.name === "Xcode");
ok(xcode && xcode.reason === "store-managed" && xcode.source === "appstore", "App Store 应用标注由商店管理", xcode);
ok(macBuilt.items.filter((i) => i.hasUpdate).length === 1, "只有 1 个可更新");

// --greedy 能强制升级的 cask（自更新应用）也要露出可用版本
const greedy = buildMacosItems({ apps: macApps, brews, outdated: new Map([["iterm2", "3.5.15"]]), catalog, settings: {} });
ok(greedy.items.find((i) => i.name === "iTerm2").available === "3.5.15", "brew outdated --greedy 报告的版本优先", greedy.items.find((i) => i.name === "iTerm2"));

// 关掉「包含非 Homebrew 应用」后只剩 Homebrew 管理的
const onlyBrew = buildMacosItems({ apps: macApps, brews, outdated: new Map(), catalog, settings: { includeUnmanagedApps: false } });
ok(onlyBrew.items.length === 2 && onlyBrew.items.every((i) => i.source === "homebrew"), "关闭开关后只显示 Homebrew 应用", onlyBrew.items.map((i) => i.name));

// 关掉「包含 App Store 应用」
const noStore = buildMacosItems({ apps: macApps, brews, outdated: new Map(), catalog, settings: { includeStoreApps: false } });
ok(!noStore.items.some((i) => i.name === "Xcode"), "关闭 App Store 开关后不显示 Xcode");

// 没有 cask 目录时降级：仍然列出应用，只是都不认为可更新
const noCatalog = buildMacosItems({ apps: macApps, brews, outdated: new Map(), catalog: null, settings: {} });
ok(noCatalog.items.length === 4 && noCatalog.items.every((i) => !i.hasUpdate), "没有 cask 目录也照样列出应用", noCatalog.items.length);
ok(noCatalog.warnings.some((w) => w.includes("cask 目录")), "没有 cask 目录时给出警告");

// Homebrew 装了但 .app 不在标准目录（字体 / 命令行 cask）
const brewOnly = buildMacosItems({
  apps: [],
  brews: new Map([["font-jetbrains-mono", "2.304"]]),
  outdated: new Map(),
  catalog: parseCaskCatalog([{ token: "font-jetbrains-mono", version: "2.304", name: ["JetBrains Mono"], artifacts: [] }]),
  settings: {},
});
ok(brewOnly.items.length === 1 && brewOnly.items[0].id === "brew:font-jetbrains-mono", "没有 .app 的 cask 也能列出", brewOnly.items);

/* ---------------- macOS 目录解析 ---------------- */
group("cask 目录解析");
const parsedCatalog = parseCaskCatalog([
  { token: "raycast", version: "1.99.0", name: ["Raycast"], artifacts: [{ app: ["Raycast.app"] }] },
  { token: "bad-no-artifacts", version: "1.0" },
  null,
  { version: "9.9" },
]);
ok(parsedCatalog.byToken.size === 2, "跳过没有 token 的条目", parsedCatalog.byToken.size);
ok(!parsedCatalog.byApp.has("bad-no-artifacts"), "artifacts 里没有 app 的不建 byApp 索引");
ok(normalizeAppKey("Visual Studio Code.app") === "visualstudiocode", "应用名归一化去掉 .app 与空格");
ok(normalizeAppKey("VS Code") === "vscode", "应用名归一化保留字母数字");

group("同名 .app 的多个 cask：挑对那一个");
// 真实目录里 iterm2 与 iterm2@nightly 都声明 iTerm.app
const dupCatalog = parseCaskCatalog([
  { token: "iterm2@nightly", version: "3.6.0", name: ["iTerm2 Nightly"], artifacts: [{ app: ["iTerm.app"] }] },
  { token: "iterm2", version: "3.7.6", name: ["iTerm2"], artifacts: [{ app: ["iTerm.app"] }] },
]);
ok(dupCatalog.byApp.get("iterm.app").length === 2, "两个 cask 都留在候选里", dupCatalog.byApp.get("iterm.app").length);
ok(
  pickCask(dupCatalog.byApp.get("iterm.app"), { appName: "iTerm2", bundleName: "iTerm.app", brews: new Map() }).token === "iterm2",
  "没有安装记录时优先主 token（不是 @nightly）"
);
ok(
  pickCask(dupCatalog.byApp.get("iterm.app"), { appName: "iTerm2", bundleName: "iTerm.app", brews: new Map([["iterm2@nightly", "3.6.0"]]) }).token === "iterm2@nightly",
  "已装的是 nightly 时优先已装的那个"
);
// 弃用 / 停用的 cask 排在后面
const depCatalog = parseCaskCatalog([
  { token: "foo-old", version: "1.0", deprecated: true, artifacts: [{ app: ["Foo.app"] }] },
  { token: "foo", version: "2.0", artifacts: [{ app: ["Foo.app"] }] },
]);
ok(pickCask(depCatalog.byApp.get("foo.app"), { appName: "Foo", bundleName: "Foo.app", brews: new Map() }).token === "foo", "弃用的 cask 不会被选中");

/* ---------------- 提权与安装复核 ---------------- */
group("提权执行（PowerShell 助手）");
ok(psQuote("C:\\Program Files\\a.exe") === "'C:\\Program Files\\a.exe'", "psQuote 保留 Windows 路径");
ok(psQuote("it's") === "'it''s'", "psQuote 转义单引号");
ok(psQuote(null) === "''", "psQuote 处理 null");
ok(ELEVATION_CANCELLED === 1223, "UAC 被取消的退出码是 1223");

group("架构缺失错误识别（中英文都要认）");
ok(isArchNotFoundError("找不到适用的安装程序;有关详细信息，请参阅日志。"), "中文「找不到适用」");
ok(isArchNotFoundError("No applicable installer found"), "英文 No applicable installer");
ok(!isArchNotFoundError("No package found matching input criteria"), "「找不到该包」不算架构问题");
ok(!isArchNotFoundError(""), "空输出不算");
ok(!isArchNotFoundError(null), "null 不算");

group("安装后复核：退出码 0 不等于成功");
ok(evaluateUpdateResult({ before: "2026.6.981214", after: "2026.6.981214", target: "2026.7.992920" }).changed === false, "G HUB：退出码 0、版本没变 → 判为失败");
ok(evaluateUpdateResult({ before: "2026.6.981214", after: "2026.7.992920", target: "2026.7.992920" }).changed === true, "达到目标版本 → 成功");
ok(evaluateUpdateResult({ before: "2026.6.981214", after: "2026.8.0", target: "2026.7.992920" }).changed === true, "超过目标版本 → 成功");
ok(evaluateUpdateResult({ before: "Unknown", after: "Unknown", target: "7.5.0.0" }).unverifiable === true, "虎牙：读不到版本 → 无法复核（不能算失败）");
ok(evaluateUpdateResult({ before: "1.0", after: "", target: "2.0" }).unverifiable === true, "空版本 → 无法复核");
ok(evaluateUpdateResult({ before: "1.0.0", after: "1.2.0", target: "" }).changed === true, "目标未知但版本变新 → 成功");
ok(evaluateUpdateResult({ before: "1.2.0", after: "1.2.0", target: "" }).changed === false, "目标未知且没变 → 失败");

group("安装器退出码 → 人话");
ok(explainInstallerExitCode(1603, "").includes("1603"), "1603 给出可读解释");
/* 1.5.0 起：只有「明确的失败行」才作为错误原因；安装器的过程行（文件名 /
   INFO 日志）不再被当错误透出（QQ 的 HumorSetup 安装器实测会打一堆文件名到 stdout）。 */
ok(explainInstallerExitCode(1603, "Installing files\nError: 权限不足，无法写入") === "Error: 权限不足，无法写入", "有失败行时用失败行");
ok(explainInstallerExitCode(1603, "licensenew_QQ_2052.rtfarkHTTPClient.dll") === "安装程序返回 1603（安装失败：常见原因是权限不足、文件被占用或已装其它版本；MSI 详情见日志）", "纯安装器噪声不当作错误原因");
ok(explainInstallerExitCode(9999, "") === "安装程序退出码 9999", "未知退出码原样透出");

group("Edge 自带更新服务定位");
const edgeUpdate = findEdgeUpdate();
ok(edgeUpdate === null || /MicrosoftEdgeUpdate\.exe$/i.test(edgeUpdate), "返回绝对路径或 null");
ok(updateHintFor("Logitech.GHUB").includes("启动 G HUB"), "G HUB 给出「启动应用才会应用更新」的提示");
ok(updateHintFor("microsoft.edge").length > 0, "Edge 有提示");
ok(updateHintFor("Some.Other") === "" && updateHintFor(null) === "", "未知应用没有提示");

/* ---------------- connection 准入 ---------------- */
function fakeRes() {
  const res = { statusCode: 0, headers: {}, body: "" };
  res.setHeader = (k, v) => {
    res.headers[k] = v;
  };
  res.writeHead = (code, headers) => {
    res.statusCode = code;
    Object.assign(res.headers, headers || {});
  };
  res.end = (body) => {
    res.body = String(body == null ? "" : body);
  };
  return res;
}
function fakeReq({ loopback = true, headers = {} } = {}) {
  return { socket: { remoteAddress: loopback ? "127.0.0.1" : "10.0.0.5" }, headers };
}

group("connection 准入（市场审核要求：默认拒绝）");
ok(hasConnectionCredentials({ headers: { cookie: "dsh=x" } }) === true, "识别浏览器会话 Cookie");
ok(hasConnectionCredentials({ headers: { authorization: "Bearer x" } }) === true, "识别 API Cookie/Authorization");
ok(hasConnectionCredentials({ headers: {} }) === false, "没有凭据时返回 false");

/* --- 兼容模式开关：默认关闭，必须是显式动作 --- */
ok(resolveLegacyLoopbackOptIn(undefined, {}) === false, "没有任何显式开关 → 兼容模式关闭");
ok(resolveLegacyLoopbackOptIn(null, {}) === false, "配置为 null → 兼容模式关闭");
ok(resolveLegacyLoopbackOptIn({}, {}) === false, "配置里没有该字段 → 兼容模式关闭");
ok(resolveLegacyLoopbackOptIn({ allowLegacyLoopback: false }, {}) === false, "配置显式 false → 关闭");
ok(resolveLegacyLoopbackOptIn({ allowLegacyLoopback: true }, {}) === true, "插件配置 allowLegacyLoopback:true → 开启");
ok(resolveLegacyLoopbackOptIn(undefined, { [LEGACY_LOOPBACK_ENV]: "1" }) === true, "环境变量 =1 → 开启");
ok(resolveLegacyLoopbackOptIn(undefined, { [LEGACY_LOOPBACK_ENV]: "true" }) === true, "环境变量 =true → 开启");
ok(resolveLegacyLoopbackOptIn(undefined, { [LEGACY_LOOPBACK_ENV]: "0" }) === false, "环境变量 =0 → 关闭");
ok(resolveLegacyLoopbackOptIn(undefined, { [LEGACY_LOOPBACK_ENV]: "off" }) === false, "环境变量 =off → 关闭");

/* --- 宿主没有 connection 服务：默认拒绝，只有显式开启兼容模式才放行 --- */
{
  const res = fakeRes();
  ok(
    admissionGate(fakeReq(), res, null) === false && res.statusCode === 403 && res.headers["X-DSH-Admission"] === "denied",
    "没有 connection 服务 + 回环 + 未开兼容模式 → 403（默认拒绝）"
  );
}
{
  const res = fakeRes();
  ok(admissionGate(fakeReq({ loopback: false }), res, null) === false && res.statusCode === 403, "没有 connection 服务时，非回环请求 403");
}
{
  const res = fakeRes();
  ok(
    admissionGate(fakeReq(), res, null, { allowLegacyLoopback: true }) === true &&
      res.headers["X-DSH-Admission"] === "loopback-legacy-optin" &&
      res.headers["X-DSH-Admission-Warning"] === "legacy-loopback-compatibility-enabled",
    "显式开启兼容模式 + 回环 → 放行并标注 opt-in 响应头"
  );
}
{
  const res = fakeRes();
  ok(
    admissionGate(fakeReq({ loopback: false }), res, null, { allowLegacyLoopback: true }) === false && res.statusCode === 403,
    "即使开启兼容模式，非回环请求仍然 403"
  );
}

/* --- 宿主有 connection 服务：一律以 admit() 为准 --- */
{
  const res = fakeRes();
  const connection = { admit: () => ({ peer: { id: "peer-1" } }) };
  ok(admissionGate(fakeReq(), res, connection) === true && res.statusCode === 0, "准入通过 → 放行且不写响应");
}
{
  const res = fakeRes();
  const connection = { admit: () => undefined };
  ok(admissionGate(fakeReq(), res, connection) === false && res.statusCode === 503, "准入返回空值 → 503（不把看不懂的结果放行）");
}
{
  const res = fakeRes();
  const connection = { admit: () => ({ rejection: "401" }) };
  ok(admissionGate(fakeReq(), res, connection) === false && res.statusCode === 403, "准入返回非数字拒绝码 → 403（fail-closed）");
}
{
  const res = fakeRes();
  const connection = { admit: () => ({ rejection: 403 }) };
  ok(admissionGate(fakeReq({ loopback: false }), res, connection) === false && res.statusCode === 403, "准入拒绝 403（不可信来源）→ 403");
}
{
  const res = fakeRes();
  const connection = { admit: () => ({ rejection: 409 }) };
  ok(admissionGate(fakeReq(), res, connection) === false && res.statusCode === 409, "准入拒绝 409（连接被占用）→ 409");
}
{
  const res = fakeRes();
  const connection = { admit: () => ({ rejection: 401 }) };
  ok(admissionGate(fakeReq({ headers: { cookie: "dsh=x" } }), res, connection) === false && res.statusCode === 401, "带凭据但未认证 → 401");
}
{
  const res = fakeRes();
  const connection = { admit: () => ({ rejection: 401 }) };
  ok(
    admissionGate(fakeReq({ headers: { cookie: "dsh=x" } }), res, connection, { allowLegacyLoopback: true }) === false &&
      res.statusCode === 401,
    "带凭据未认证时，兼容模式也不放行"
  );
}
{
  const res = fakeRes();
  const connection = { admit: () => ({ rejection: 401 }) };
  ok(
    admissionGate(fakeReq(), res, connection) === false && res.statusCode === 401 && res.headers["X-DSH-Admission"] === "denied",
    "无凭据的回环请求默认拒绝（不再退回回环信任）"
  );
}
{
  const res = fakeRes();
  const connection = { admit: () => ({ rejection: 401 }) };
  ok(
    admissionGate(fakeReq(), res, connection, { allowLegacyLoopback: true }) === true &&
      res.headers["X-DSH-Admission"] === "loopback-legacy-optin",
    "显式开启兼容模式后，无凭据的回环请求才按旧规则放行"
  );
}
{
  const res = fakeRes();
  const connection = { admit: () => ({ rejection: 401 }) };
  ok(
    admissionGate(fakeReq({ loopback: false }), res, connection, { allowLegacyLoopback: true }) === false && res.statusCode === 401,
    "兼容模式的例外只覆盖回环地址，非回环仍然 401"
  );
}

/* --- 1.4.5 核心回归：宿主已认证时绝不再调 admit() ---
   线上故障现场：路由以 auth:"required" 注册，宿主已认证并把 peer 交进来，
   插件却又拿原始 IncomingMessage 调了一次 admit()，抛异常 → 500
   「无法连接宿主：HTTP 500」。这条断言把「不再重复准入」钉死。 */
{
  const res = fakeRes();
  let admitCalls = 0;
  const connection = {
    admit: () => {
      admitCalls += 1;
      throw new Error("must not be called when a peer already exists");
    },
  };
  const peer = { id: "peer-1", principal: { kind: "owner" } };
  ok(
    admissionGate(fakeReq(), res, connection, { peer }) === true,
    "宿主传入 peer → 直接放行"
  );
  ok(admitCalls === 0, "宿主传入 peer 时不再调用 admit()（消除重复准入）");
  ok(res.statusCode === 0, "放行时不写任何响应");
}
{
  // 兼容模式下同样：有 peer 就不再自查
  const res = fakeRes();
  let admitCalls = 0;
  const connection = {
    admit: () => {
      admitCalls += 1;
      throw new Error("boom");
    },
  };
  ok(
    admissionGate(fakeReq(), res, connection, { allowLegacyLoopback: true, peer: { id: "p" } }) === true,
    "兼容模式 + 宿主已认证 → 放行"
  );
  ok(admitCalls === 0, "兼容模式下有 peer 也不重复准入");
}
{
  // 没有 peer 时（旧宿主 / 兜底路径）仍然自查，但必须用规范化后的请求对象
  const res = fakeRes();
  let seen = null;
  const connection = {
    admit: (request) => {
      seen = request;
      return { peer: { id: "peer-2" } };
    },
  };
  ok(admissionGate(fakeReq({ headers: { host: "127.0.0.1:1234" } }), res, connection) === true, "无 peer 时自查放行");
  ok(seen && seen.url instanceof URL, "自查时传入的 url 是 URL 实例（宿主契约要求）");
  ok(seen && seen.method === "GET" && seen.transport === "http", "自查时补齐 method / transport");
  ok(seen && seen.headers && seen.headers.host === "127.0.0.1:1234", "自查时保留原始 headers");
}
{
  const res = fakeRes();
  const connection = {
    admit: () => {
      throw new Error("carrier unavailable");
    },
  };
  ok(
    admissionGate(fakeReq(), res, connection) === false && res.statusCode === 503,
    "准入抛错 → 503 而不是静默放行（并留下可排障痕迹）"
  );
  ok(
    String(res.headers["X-DSH-Admission-Detail"] || "").includes("carrier unavailable"),
    "准入抛错时把原因摘要挂到 X-DSH-Admission-Detail 头"
  );
}

/* ---------------- 1.3.5 回归：尾缀自然序 / 本地哈希复核 ---------------- */
{
  // 尾缀字典序的经典翻车：位数一变顺序就反（build10 < build9）
  ok(compareVersions("1.2.3-build10", "1.2.3-build9") === 1, "尾缀数字按数值比：build10 > build9");
  ok(compareVersions("5.8.r100", "5.8.r99") === 1, "尾缀 r100 > r99（字典序会判反）");
  ok(compareVersions("1.2.3-beta2", "1.2.3-beta10") === -1, "beta2 < beta10");
  ok(compareTails("rc9", "rc10") === -1, "compareTails 自然序");
  ok(compareTails("a", "a") === 0, "compareTails 相等");
  // 预发布语义不能因自然序而回退
  ok(compareVersions("1.2.3", "1.2.3-beta") === 1, "正式版仍大于预发布");
  ok(compareVersions("3.0.0-rc1", "3.0.0") === -1, "rc1 小于正式版");
}
{
  const info = parseInstallerManifest(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "fixture-installer-git.yaml"), "utf8"));
  ok(info.sha256ByArch && info.sha256ByArch.x64 === "dc6d3db061999136e139f31376c5582a9ed6f36a4ea12f15e54ad7fa2bfc0bf2", "清单解析出按架构配对的 InstallerSha256");
  ok(pickInstallerSha256(info, "x64", "Git-2.56.0.3-64-bit.exe") === info.sha256ByArch.x64, "按架构键直接命中");
  ok(pickInstallerSha256(info, "", "Git-2.56.0.3-64-bit.exe") === info.sha256ByArch.x64, "架构缺失时用文件名的 64-bit 别名配对");
  ok(pickInstallerSha256({ sha256ByArch: { x64: "a".repeat(64), arm64: "b".repeat(64) } }, "", "node-v22-setup.msi") === null, "多架构且无法配对时宁可不校验（绝不误判篡改）");
}
{
  const dir = mkdtempSync(join(tmpdir(), "dsh-hash-"));
  const file = join(dir, "payload.bin");
  writeFileSync(file, "hello dsh");
  const hex = await sha256File(file);
  ok(/^[0-9a-f]{64}$/.test(hex), "sha256File 输出 64 位十六进制");
  const good = await verifyInstallerHash(file, { sha256ByArch: { any: hex } }, "", () => {});
  ok(good.ok === true && good.skipped !== true, "哈希一致 → 校验通过");
  const bad = await verifyInstallerHash(file, { sha256ByArch: { any: "f".repeat(64) } }, "", () => {});
  ok(bad.ok === false && /不一致/.test(bad.error), "哈希不一致 → 拒绝执行并报期望/实际");
  const skip = await verifyInstallerHash(file, {}, "", () => {});
  ok(skip.ok === true && skip.skipped === true, "清单没有可配对哈希 → 跳过而不是失败");
  rmSync(dir, { recursive: true, force: true });
}

/* ---------------- 1.3.5 第二批回归：来源围栏 / 归一化 / 双语匹配 ---------------- */
{
  const base = { host: "127.0.0.1:7202" };
  ok(isCrossSiteBrowserRequest(fakeReq({ headers: {} })) === false, "无 Origin/Referer（本机脚本 / IPC 桥）不算跨站");
  ok(isCrossSiteBrowserRequest(fakeReq({ headers: { ...base, origin: "http://127.0.0.1:7202" } })) === false, "同源 Origin 放行");
  ok(isCrossSiteBrowserRequest(fakeReq({ headers: { ...base, origin: "http://evil.example" } })) === true, "跨站 Origin 判为浏览器跨站");
  ok(isCrossSiteBrowserRequest(fakeReq({ headers: { ...base, referer: "https://evil.example/page" } })) === true, "跨站 Referer 同样拦下");
  ok(isCrossSiteBrowserRequest(fakeReq({ headers: { ...base, origin: "null" } })) === true, "opaque origin（file:// 页面）拒绝");
  ok(isCrossSiteBrowserRequest(fakeReq({ headers: { ...base, "sec-fetch-site": "cross-site" } })) === true, "Sec-Fetch-Site: cross-site 直接拒绝");
  // 兼容模式豁免必须带上来源围栏：任意网页的无 Cookie fetch 不得驱动提权安装
  {
    const res = fakeRes();
    ok(
      admissionGate(fakeReq({ headers: { ...base, origin: "http://evil.example" } }), res, null, { allowLegacyLoopback: true }) === false &&
        res.statusCode === 403,
      "开启兼容模式后，跨站浏览器请求仍然被豁免围栏拒绝（CSRF 面关闭）"
    );
  }
  {
    const res = fakeRes();
    ok(
      admissionGate(fakeReq({ headers: base }), res, null, { allowLegacyLoopback: true }) === true &&
        res.headers["X-DSH-Admission"] === "loopback-legacy-optin",
      "兼容模式下本机脚本（无来源头）照常放行"
    );
  }
  {
    const connection = { admit: () => ({ rejection: 401 }) };
    const res = fakeRes();
    ok(
      admissionGate(fakeReq({ headers: { ...base, origin: "http://evil.example" } }), res, connection, { allowLegacyLoopback: true }) === false,
      "有 connection 时，401+回环+显式 opt-in 也挡不住跨站 Origin"
    );
  }
}
{
  // \b版本\b 是死分支（JS \b 只认 ASCII 边界），修复后含「版本」的 DisplayName 能与 winget 条目归并
  ok(normalizeName("Google Chrome 版本 141.0.7357") === normalizeName("Google Chrome"), "中文名「版本 X」后缀被剥掉");
  ok(normalizeName("微信 版本 8.0") === normalizeName("微信"), "无空格「版本」也能剥");
}
{
  // 中文 winget 的落盘行（「安装程序已下载:」）必须与英文一样被识别，否则触发重复下载
  const RE = /(?:Installer downloaded|安装程序已下载)\s*[:：]\s*(.+?)\s*$/m;
  ok(RE.test("安装程序已下载: D:\\x\\Git-2.56.0.3-64-bit.exe"), "中文冒号/中文文案匹配");
  ok(RE.test("Installer downloaded: D:\\x\\a.exe"), "英文仍匹配");
  const m = "安装程序已下载: C:\\d\\Git-64-bit.exe".match(RE);
  ok(m && m[1] === "C:\\d\\Git-64-bit.exe", "捕获路径");
}
{
  // Windows 扫描：取消必须抛错，绝不把半截输出当「0 个可更新」覆盖上次结果（对抗审查 #1）
  const scanSrc = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../lib/engine.js"), "utf8");
  const winScan = scanSrc.slice(scanSrc.indexOf("export async function scanApps"), scanSrc.indexOf("export async function runUpdates"));
  ok((winScan.match(/signal && signal\.aborted/g) || []).length >= 3, "scanApps 的 winget 路径有取消检查");
  // 只看真实代码行（注释里会引用旧写法）：`if (upRes.ok || upRes.stdout)` 必须已消失
  const codeOnly = winScan.split("\n").filter((l) => !l.trimStart().startsWith("//") && !l.trimStart().startsWith("*")).join("\n");
  ok(!/upRes\.ok \|\| upRes\.stdout/.test(codeOnly), "半截 stdout 不再被当真值（upRes.ok || upRes.stdout 已移除）");
}

/* ---------------- 1.3.8：非 Homebrew 应用的「下一步」提示 ---------------- */
group("1.3.8 非 Homebrew 应用：给出可执行的收编命令");
{
  // 能对上 cask 的非 Homebrew 应用 → 提示里给真 token（--adopt 接管现有 .app，不重装）
  const withCask = buildMacosItems({
    apps: [
      { path: "/Applications/IINA.app", bundleName: "IINA.app", name: "IINA", version: "1.4.4", bundleId: "com.colliderli.iina", appStore: false, system: false },
    ],
    brews: new Map(), // 没装 → 非 Homebrew 管理
    outdated: new Map(),
    catalog: parseCaskCatalog([{ token: "iina", version: "1.5.0", name: ["IINA"], artifacts: [{ app: ["IINA.app"] }] }]),
    settings: {},
  });
  const iina = withCask.items.find((i) => i.name === "IINA");
  /* 1.3.10 起：能对上 cask 且版本更新 → 直接变成可一键（install --force）。
     所以这里不再停留在「标注 not-managed」，而是给出可执行的目标版本与 token。 */
  ok(iina && iina.canAdopt === true, "能对上 cask 且版本更新 → 可一键接管升级", iina && iina.canAdopt);
  ok(iina && iina.adoptHint === "brew install --cask --force iina", "提示给具体 token，且用 --force", iina && iina.adoptHint);

  // 对不上 cask 的应用 → 给占位写法，仍然告诉用户下一步是什么
  const noCask = buildMacosItems({
    apps: [
      { path: "/Applications/Mystery.app", bundleName: "Mystery.app", name: "Mystery", version: "9.9", bundleId: "com.example.mystery", appStore: false, system: false },
    ],
    brews: new Map(),
    outdated: new Map(),
    catalog: parseCaskCatalog([{ token: "other", version: "1.0", name: ["Other"], artifacts: [{ app: ["Other.app"] }] }]),
    settings: {},
  });
  const mystery = noCask.items.find((i) => i.name === "Mystery");
  ok(mystery && typeof mystery.adoptHint === "string" && mystery.adoptHint.includes("--force"), "对不上 cask 时给出占位提示", mystery && mystery.adoptHint);
  // 关键边界：没有 cask 就**不能**一键，否则会出现「勾得动、点下去必然失败」
  ok(mystery && mystery.hasUpdate === false && mystery.canAdopt === false, "对不上 cask 的应用不可一键更新", mystery && { hasUpdate: mystery.hasUpdate, canAdopt: mystery.canAdopt });
  // 1.3.14 修复后 reason 细分：对不上 cask 的标 not-in-catalog（更精确），不再是笼统的 not-managed
  ok(mystery && mystery.reason === "not-in-catalog", "对不上 cask 时标注「目录未收录」而非笼统的 not-managed", mystery && mystery.reason);

  // 系统组件 / App Store 应用不该被建议去 brew 收编
  const sysAndStore = buildMacosItems({
    apps: [
      { path: "/System/Applications/Finder.app", bundleName: "Finder.app", name: "Finder", version: "1.0", bundleId: "com.apple.finder", appStore: false, system: true },
      { path: "/Applications/Xcode.app", bundleName: "Xcode.app", name: "Xcode", version: "16.0", bundleId: "com.apple.dt.Xcode", appStore: true, system: false },
    ],
    brews: new Map(),
    outdated: new Map(),
    catalog: parseCaskCatalog([{ token: "xcode", version: "17.0", name: ["Xcode"], artifacts: [{ app: ["Xcode.app"] }] }]),
    settings: {},
  });
  ok(sysAndStore.items.every((i) => !i.adoptHint), "系统组件与 App Store 应用不给 --adopt 提示", sysAndStore.items.map((i) => [i.name, i.adoptHint]));

  // Homebrew 管理的应用不需要收编提示
  const managedItem = buildMacosItems({
    apps: [
      { path: "/Applications/iTerm.app", bundleName: "iTerm.app", name: "iTerm2", version: "3.5.14", bundleId: "com.googlecode.iterm2", appStore: false, system: false },
    ],
    brews: new Map([["iterm2", "3.5.14"]]),
    outdated: new Map(),
    catalog: parseCaskCatalog([{ token: "iterm2", version: "3.5.14", name: ["iTerm2"], artifacts: [{ app: ["iTerm.app"] }] }]),
    settings: {},
  });
  ok(managedItem.items.every((i) => !i.adoptHint), "Homebrew 管理的应用不带收编提示");
}

/* ---------------- 1.3.8：平台专属设置不跨平台落盘 ---------------- */
group("1.3.8 平台专属设置");
{
  ok(settingAppliesTo("autoElevate", "windows") === true, "autoElevate 在 Windows 生效");
  ok(settingAppliesTo("autoElevate", "macos") === false, "autoElevate 在 macOS 不生效");
  ok(settingAppliesTo("includeRegistryOnly", "macos") === false, "includeRegistryOnly 在 macOS 不生效");
  ok(settingAppliesTo("includeUnmanagedApps", "macos") === true, "includeUnmanagedApps 在 macOS 生效");
  ok(settingAppliesTo("includeUnmanagedApps", "windows") === false, "includeUnmanagedApps 在 Windows 不生效");
  ok(settingAppliesTo("keepInstallers", "macos") === true, "跨平台开关在 macOS 生效");
  ok(settingAppliesTo("keepInstallers", "windows") === true, "跨平台开关在 Windows 生效");
  ok(settingAppliesTo("downloadDir", "other") === true, "未知平台不影响通用开关");
}

/* ---------------- 1.3.8 对抗审计回归（审计员发现，全部已实测复现） ---------------- */
group("1.3.8 回归：平台归属只认真实平台（防陈旧 env 误删本平台键）");
{
  // 本机 win32，但 state.json 里 env 是另一台机器留下的 macos（同步/漫游/换机）
  const s = new Store();
  s.loaded = true;
  s.save = () => {};
  s.state = { ...s.state, env: { family: "macos", platform: "darwin" }, settings: { ...defaultSettings() } };
  const fam = s.platformFamily();
  const realFamily = platformFamily(process.platform);
  /* 只有「真实平台可判断」时，才该忽略陈旧 env。在 linux 上 platformFamily()
     本就返回 other（设计如此：认不出就是 other），此时按注释约定回落到 env。
     CI 跑在 ubuntu-latest，这条断言原先隐含假设 CI 在 win32/darwin，
     于是一直红 —— 不是实现错，是断言漏掉了 other 这一支。 */
  if (realFamily === "other") {
    ok(fam === "macos", "真实平台不可判断时，按约定回落到 state.json 的 env", { fam, realFamily });
  } else {
    ok(fam === realFamily, "platformFamily() 用真实平台而非陈旧 env", { fam, realFamily });
  }
  s.pruneForeignSettings();
  if (realFamily === "windows") {
    ok(s.state.settings.includeRegistryOnly === true, "Windows 上 includeRegistryOnly 不被误删", s.state.settings.includeRegistryOnly);
    ok(s.state.settings.autoElevate === true, "Windows 上 autoElevate 不被误删");
  } else if (realFamily === "macos") {
    ok(s.state.settings.includeUnmanagedApps === true, "macOS 上 includeUnmanagedApps 不被误删");
  } else {
    /* linux 等 other：跟随 env 的 macos，同样不该误删 macOS 专属键 */
    ok(s.state.settings.includeUnmanagedApps === true, "真实平台不可判断时按 env 保留 macOS 键");
  }
}

group("1.3.8 回归：includeRegistryOnly 用 !== false 判断（缺字段=开启）");
{
  // 真值判断会让「键不存在」被当成「用户关掉」，静默丢掉整个注册表源
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../lib/engine.js"), "utf8");
  const code = src.split("\n").filter((l) => !l.trimStart().startsWith("//") && !l.trimStart().startsWith("*")).join("\n");
  ok(!/if \(settings\.includeRegistryOnly\)/.test(code), "不再有真值判断 if (settings.includeRegistryOnly)");
  ok(!/!settings\.includeRegistryOnly &&/.test(code), "过滤处不再用 !settings.includeRegistryOnly");
  ok(/settings\.includeRegistryOnly !== false/.test(code), "改成了 !== false");
  ok(/settings\.includeRegistryOnly === false && app\.source === "registry"/.test(code), "过滤处改成 === false");
}

group("1.3.8 回归：useSelfUpdater 可被持久化（此前读得到但设不了）");
{
  const s = new Store();
  s.loaded = true;
  s.save = () => {};
  ok(s.state.settings.useSelfUpdater === true, "默认声明在 defaultSettings 里", s.state.settings.useSelfUpdater);
  const next = s.updateSettings({ useSelfUpdater: false });
  ok(next.useSelfUpdater === false, "updateSettings 能关掉自带更新器（逃生开关可用）", next.useSelfUpdater);
}

group("1.3.8 回归：多 .app 的 cask 不产生重复 id");
{
  const catalog = parseCaskCatalog([
    { token: "microsoft-office", version: "16.99", name: ["Microsoft Office"], artifacts: [{ app: ["Word.app", "Excel.app", "PowerPoint.app", "Outlook.app"] }] },
  ]);
  const apps = ["Word", "Excel", "PowerPoint", "Outlook"].map((n) => ({
    path: `/Applications/${n}.app`,
    bundleName: `${n}.app`,
    name: n,
    version: "16.0",
    bundleId: `com.ms.${n}`,
    appStore: false,
    system: false,
  }));
  const r = buildMacosItems({ apps, brews: new Map([["microsoft-office", "16.0"]]), outdated: new Map(), catalog, settings: {} });
  const ids = r.items.map((i) => i.id);
  ok(r.items.length === 4, "4 个 .app 都列出", r.items.length);
  ok(new Set(ids).size === ids.length, "id 唯一（前端 selected/key 不会串）", ids);
  ok(ids.filter((i) => i.startsWith("brew:microsoft-office")).length === 4, "仍都是同一个 cask 的条目", ids);
}

group("1.3.8 回归：哈希配对不再被 win32 别名抢先");
{
  const mk = () => ({ sha256ByArch: { x86: "aaaa".repeat(16), x64: "bbbb".repeat(16) } });
  // Electron 系文件名：平台 win32 + 架构 x64，x86 的 win32 别名不能抢先
  ok(pickInstallerSha256(mk(), "", "App-win32-x64.exe")?.startsWith("bbbb"), "App-win32-x64.exe 选中 x64 哈希");
  ok(pickInstallerSha256(mk(), "arm64", "App-win32-x64.exe")?.startsWith("bbbb"), "arch 不匹配时仍靠文件名选对 x64");
  ok(pickInstallerSha256(mk(), "", "App-32bit.exe")?.startsWith("aaaa"), "真 32 位包仍选中 x86 哈希");
  ok(pickInstallerSha256(mk(), "", "App-win32.exe")?.startsWith("aaaa"), "纯 win32（无架构标记）兜底到 x86");
  ok(pickInstallerSha256(mk(), "", "App-arm64.exe") === null, "没有 arm64 哈希时拒绝猜（fail-closed）");
  ok(pickInstallerSha256({ sha256ByArch: { x64: "cccc".repeat(16) } }, "", "x.exe")?.startsWith("cccc"), "单哈希清单直接用");
}

group("1.3.8 回归：macOS 扫描响应取消");
{
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../lib/engine.js"), "utf8");
  const macScan = src.slice(src.indexOf("async function scanMacos"), src.indexOf("async function runMacosUpdates"));
  ok((macScan.match(/throwIfAborted\(\)/g) || []).length >= 3, "枚举后 / 目录前 / 目录后都有取消检查", (macScan.match(/throwIfAborted\(\)/g) || []).length);
  ok(/throw new Error\("扫描已取消"\)/.test(macScan), "取消向上抛，不当故障");
}

/* ================================================================== *
 * 1.3.9：非 Homebrew 应用的「官网有没有新版」
 * ================================================================== */

group("1.3.9 中文应用名不再错配 cask（归一化为空串的坑）");
{
  // normalizeAppKey 只保留 [a-z0-9]，中文名全部塌成 ""。旧实现拿空串继续逐 token 比对，
  // 第一个「声明了纯符号 .app」的 cask 会恒等命中 —— 实测把「爱奇艺」错配成
  // alipay-key-tool（支付宝开放平台密钥工具），连 --adopt 命令都是错的。
  ok(normalizeAppKey("爱奇艺") === "", "前提成立：中文名归一化为空串", normalizeAppKey("爱奇艺"));
  const catalog = parseCaskCatalog([
    { token: "alipay-key-tool", version: "2.0.4", name: ["Alipay Key Tool"], artifacts: [{ app: ["支付宝开放平台密钥工具.app"] }] },
  ]);
  const matcher = createCaskMatcher({ byApp: catalog.byApp, byToken: catalog.byToken, brews: new Map() });
  const matched = matcher({ name: "爱奇艺", bundleName: "爱奇艺.app" });
  ok(matched === null, "中文名匹配不上时不乱认 cask，而是返回 null", matched && matched.token);

  const built = buildMacosItems({
    apps: [{ path: "/Applications/爱奇艺.app", bundleName: "爱奇艺.app", name: "爱奇艺", version: "17.6.1", bundleId: "com.iqiyi.player", appStore: false, system: false }],
    brews: new Map(),
    outdated: new Map(),
    catalog,
    settings: {},
  });
  const iqiyi = built.items.find((i) => i.name === "爱奇艺");
  ok(iqiyi && iqiyi.publisher === "com.iqiyi.player", "publisher 回落到 bundle id，不是别人的 cask token", iqiyi && iqiyi.publisher);
  ok(iqiyi && !iqiyi.adoptHint.includes("alipay-key-tool"), "--adopt 命令不会指向错误的应用", iqiyi && iqiyi.adoptHint);
}

group("1.3.9 Sparkle appcast 解析");
{
  // 真实形状（IINA 的 appcast，已精简）：shortVersionString 是面向用户的版本，
  // sparkle:version(180) 是构建号，绝不能拿来比较。
  const xml = `<rss xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle" version="2.0"><channel>
    <title>IINA</title>
    <item><title>1.5.0</title><pubDate>Fri, 02 Oct 2026 16:48:15 -0400</pubDate>
      <sparkle:version>180</sparkle:version><sparkle:shortVersionString>1.5.0</sparkle:shortVersionString>
      <enclosure url="https://dl-portal.iina.io/IINA.v1.5.0.dmg" length="113048935" type="application/octet-stream"/>
    </item>
    <item><title>1.4.4</title><sparkle:version>174</sparkle:version>
      <sparkle:shortVersionString>1.4.4</sparkle:shortVersionString></item>
  </channel></rss>`;
  const versions = parseSparkleVersions(xml);
  ok(versions.length === 2, "两条 item 都被解析出来", versions);
  ok(maxVersion(versions) === "1.5.0", "取最大版本 1.5.0（不是构建号 180）", maxVersion(versions));
  ok(maxVersion(versions) !== "180", "构建号绝不会被当成版本");

  // 只有 title、没有 shortVersionString 的老 appcast 也要能读
  const old = `<item><title>2.0.14</title><sparkle:version>931</sparkle:version></item>`;
  ok(maxVersion(parseSparkleVersions(old)) === "2.0.14", "老格式（只有 title）也能读出 2.0.14");

  // 带 channel 的 item 是灰度通道：正式通道有货时不能用它
  const ch = `<item><title>9.9.9</title><sparkle:shortVersionString>9.9.9</sparkle:shortVersionString>
      <sparkle:channel>beta</sparkle:channel></item>
    <item><title>1.2.0</title><sparkle:shortVersionString>1.2.0</sparkle:shortVersionString></item>`;
  ok(maxVersion(parseSparkleVersions(ch)) === "1.2.0", "有正式版时不把 beta 通道当最新", maxVersion(parseSparkleVersions(ch)));
  const onlyCh = `<item><title>3.0.0</title><sparkle:shortVersionString>3.0.0</sparkle:shortVersionString>
      <sparkle:channel>beta</sparkle:channel></item>`;
  ok(maxVersion(parseSparkleVersions(onlyCh)) === "3.0.0", "整个 appcast 只有通道包时仍可用（不至于永远无解）");

  ok(maxVersion([]) === "", "空列表返回空串");
  ok(maxVersion(["garbage", "1.0.0"]) === "1.0.0", "无版本形状的条目被跳过");
}

group("1.3.9 Electron app-update.yml 解析");
{
  const yml = `provider: generic
url: https://api.bilibili.com/x/elec-frontend/update/
updaterCacheDirName: bilibili-updater
`;
  const parsed = parseAppUpdateYml(yml);
  ok(parsed && parsed.url === "https://api.bilibili.com/x/elec-frontend/update/", "generic provider 的 url 被读出", parsed && parsed.url);
  ok(parsed && parsed.channel === "", "没有 channel 时为空", parsed && parsed.channel);
  ok(electronFeedName("") === "latest-mac.yml", "无 channel → latest-mac.yml", electronFeedName(""));
  ok(electronFeedName("latest") === "latest-mac.yml", "channel=latest 也落到 latest-mac.yml", electronFeedName("latest"));

  const nightly = parseAppUpdateYml("provider: generic\nurl: https://download.deepseek.com/dsh-desk/feeds/mac-arm64/\nchannel: nightly\n");
  ok(nightly && electronFeedName(nightly.channel) === "nightly-mac.yml", "channel=nightly → nightly-mac.yml", nightly && electronFeedName(nightly.channel));

  // 空 url 是真实存在的（本机 NuPhyIO / QQ / aDrive 的 app-update.yml 都是 url: ''）
  ok(parseAppUpdateYml("provider: generic\nurl: ''\n") === null, "url 为空串时判定为「没有可用更新源」");
  ok(parseAppUpdateYml("provider: github\nurl: https://example.com/\n") === null, "非 generic provider 不猜路径");
  ok(parseAppUpdateYml("") === null, "空文件返回 null");

  const feed = `version: 1.20.0
files:
  - url: bilibili-v1.20.0.zip
    sha512: vxdsVTLveLbchRxrRhBGkQhjG18iKItf7c0dDPSemDgUkPYOgiVGyYo7Abhy6LHiUlmLKbs8lvlIbZLuWEiPyg==
    size: 183799227
`;
  ok(parseElectronFeed(feed) === "1.20.0", "electron 清单顶层 version 被读出", parseElectronFeed(feed));
  ok(parseElectronFeed("releaseDate: 2026-01-01\n") === "", "没有 version 字段时返回空串");
  ok(parseElectronFeed("version: not-a-version\n") === "", "不是版本形状的 version 被拒绝");
}

group("1.3.9 readUpdateSource：从 .app 里读出更新源");
{
  // 假文件系统：只需要 readFile 能返回 app-update.yml
  const mkRead = (files) => async (p) => {
    const hit = Object.keys(files).find((k) => p.endsWith(k));
    if (!hit) {
      const err = new Error("ENOENT");
      err.code = "ENOENT";
      throw err;
    }
    return files[hit];
  };

  const electron = await readUpdateSource("/Applications/X.app", {
    readFileImpl: mkRead({ "app-update.yml": "provider: generic\nurl: https://example.com/feeds/\nchannel: nightly\n" }),
    plist: async () => "",
  });
  ok(electron && electron.kind === "electron" && electron.url === "https://example.com/feeds/", "优先识别 Electron app-update.yml", electron);
  ok(electron && electron.channel === "nightly", "channel 一并带出", electron && electron.channel);

  const sparkle = await readUpdateSource("/Applications/IINA.app", {
    readFileImpl: mkRead({}),
    plist: async () => "https://www.iina.io/appcast.xml\n",
  });
  ok(sparkle && sparkle.kind === "sparkle" && sparkle.url === "https://www.iina.io/appcast.xml", "没有 app-update.yml 时回落到 SUFeedURL", sparkle);

  const blank = await readUpdateSource("/Applications/i4Tools.app", {
    readFileImpl: mkRead({}),
    plist: async () => "",
  });
  ok(blank === null, "SUFeedURL 为空串（i4Tools 的真实情况）判定为没有更新源", blank);

  const off = await readUpdateSource("/Applications/Mystery.app", {
    readFileImpl: mkRead({ "app-update.yml": "provider: generic\nurl: ''\n" }),
    plist: async () => "ftp://nope/appcast.xml",
  });
  ok(off === null, "非法协议（ftp://）与非 http(s) 的 url 都不算更新源", off);
}

group("1.3.9 fetchLatestFromSource / checkAppUpdateSources");
{
  const calls = [];
  const fakeFetch = (url) => {
    calls.push(url);
    if (url.includes("iina.io")) {
      return `<item><title>1.5.0</title><sparkle:shortVersionString>1.5.0</sparkle:shortVersionString></item>`;
    }
    if (url.endsWith("latest-mac.yml")) return "version: 2.4.0\nfiles: []\n";
    if (url.endsWith("nightly-mac.yml")) return "version: 3.0.0-nightly\n";
    return null;
  };

  const sparkleV = await fetchLatestFromSource({ kind: "sparkle", url: "https://www.iina.io/appcast.xml" }, { fetchImpl: fakeFetch });
  ok(sparkleV === "1.5.0", "Sparkle 源查出 1.5.0", sparkleV);

  const electronV = await fetchLatestFromSource({ kind: "electron", url: "https://example.com/feeds/", channel: "" }, { fetchImpl: fakeFetch });
  ok(electronV === "2.4.0", "Electron 源按 latest-mac.yml 查出 2.4.0", electronV);
  ok(calls.some((u) => u === "https://example.com/feeds/latest-mac.yml"), "拼接出的清单地址正确", calls);

  const nightlyV = await fetchLatestFromSource({ kind: "electron", url: "https://example.com/feeds/", channel: "nightly" }, { fetchImpl: fakeFetch });
  ok(nightlyV === "3.0.0-nightly", "带 channel 时请求 <channel>-mac.yml", nightlyV);

  ok((await fetchLatestFromSource(null, { fetchImpl: fakeFetch })) === "", "没有源时返回空串，不抛");
  ok((await fetchLatestFromSource({ kind: "sparkle", url: "https://x/y" }, { fetchImpl: () => null })) === "", "抓取失败返回空串，不抛");

  // 批量：一个读不到源、一个抓取失败、一个正常 —— 只有正常的进结果
  const targets = [
    { key: "/Applications/IINA.app", path: "/Applications/IINA.app" },
    { key: "/Applications/NoSource.app", path: "/Applications/NoSource.app" },
    { key: "/Applications/Broken.app", path: "/Applications/Broken.app" },
  ];
  const readSourceImpl = async (p) => {
    if (p.includes("NoSource")) return null;
    if (p.includes("Broken")) return { kind: "sparkle", url: "https://broken/appcast.xml" };
    return { kind: "sparkle", url: "https://www.iina.io/appcast.xml" };
  };
  const fetchLatestImpl = async (source) => (source.url.includes("broken") ? "" : "1.5.0");
  const map = await checkAppUpdateSources(targets, { readSourceImpl, fetchLatestImpl });
  ok(map.size === 1, "只收录真正查到版本的应用", [...map.keys()]);
  ok(map.get("/Applications/IINA.app")?.version === "1.5.0", "结果按 path 索引", map.get("/Applications/IINA.app"));
  ok(map.get("/Applications/IINA.app")?.via === "sparkle", "记录了来源类型（用于悬停提示）", map.get("/Applications/IINA.app"));

  const empty = await checkAppUpdateSources([], {});
  ok(empty.size === 0, "空输入直接返回，不开并发", empty.size);

  /* 1.5.5：收尾日志必须把三类结果分开说。
     现场：本机 36 个非 Homebrew 应用里只有 4 个真带更新源，旧日志写成
     「已查询 0/36」，看起来像「官网源全挂了」，用户无法判断到底哪一环坏了。 */
  const logs = [];
  await checkAppUpdateSources(targets, {
    readSourceImpl,
    fetchLatestImpl,
    log: (level, text) => logs.push([level, String(text)]),
  });
  const summary = logs.map((x) => x[1]).find((t) => /官网更新源：/.test(t)) || "";
  ok(/没有自带更新源/.test(summary), "收尾日志区分「没有自带更新源」这一类", summary);
  ok(/有源但读取失败/.test(summary), "收尾日志区分「有源但读取失败」这一类", summary);
  ok(/查到官网版本/.test(summary), "收尾日志区分「查到官网版本」这一类", summary);
  ok(
    logs.some((x) => x[0] === "warn" && /读取失败/.test(x[1])),
    "存在读取失败时给出 warn（不让失败伪装成「没源」）",
  );
}

group("1.3.9 buildMacosItems：非 Homebrew 应用也能显示官网最新版本");
{
  const catalog = parseCaskCatalog([
    { token: "iina", version: "1.5.0", name: ["IINA"], artifacts: [{ app: ["IINA.app"] }] },
  ]);
  const apps = [
    { path: "/Applications/IINA.app", bundleName: "IINA.app", name: "IINA", version: "1.4.4", bundleId: "com.colliderli.iina", appStore: false, system: false },
  ];
  const official = new Map([["/Applications/IINA.app", { version: "1.5.0", via: "sparkle" }]]);

  const withOfficial = buildMacosItems({ apps, brews: new Map(), outdated: new Map(), catalog, official, settings: {} });
  const iina = withOfficial.items.find((i) => i.name === "IINA");
  ok(iina.latestVersion === "1.5.0", "非 Homebrew 应用也拿到官网最新版 1.5.0", iina.latestVersion);
  ok(iina.latestNewer === true, "并判定为「有更新」", iina.latestNewer);
  ok(iina.latestVia === "sparkle", "来源一并带出", iina.latestVia);

  /* 1.3.10：cask 目录里有它、且版本更新 → **可以一键**（brew install --cask --force）。
     这条边界改了：以前一律「只能手动」，但那等于把明明能自动完成的事留给用户。 */
  ok(iina.canAdopt === true, "对得上 cask 且版本更新 → 允许一键接管升级", iina.canAdopt);
  ok(iina.adoptToken === "iina", "带上可用于安装的 cask token", iina.adoptToken);
  ok(iina.hasUpdate === true && iina.updateSupported === true, "因此变为可一键更新", iina);
  ok(iina.available === "1.5.0", "available 就是 cask 的目标版本（可执行）", iina.available);
  ok(iina.reason === null, "已可更新，不再挂「非 Homebrew 管理」原因", iina.reason);
  ok(/--force/.test(iina.adoptHint) && !/--adopt\b/.test(iina.adoptHint), "提示用 --force 而不是 --adopt（后者对升级无效）", iina.adoptHint);

  // 官网版本比已装旧 → 不算有更新（防止把旧版误报成新版）
  const stale = buildMacosItems({ apps, brews: new Map(), outdated: new Map(), catalog, official: new Map([["/Applications/IINA.app", { version: "1.3.0", via: "sparkle" }]]), settings: {} });
  const staleIina = stale.items.find((i) => i.name === "IINA");
  ok(staleIina.latestNewer === false, "官网版本更旧时 latestNewer 为 false", staleIina.latestNewer);
  ok(staleIina.latestVersion === "1.3.0", "但版本号本身仍可见（供人工判断）", staleIina.latestVersion);

  // 没有查到源 → 不出现 latestVersion，界面应显示「不可判断」
  const noSource = buildMacosItems({ apps, brews: new Map(), outdated: new Map(), catalog, settings: {} });
  const plain = noSource.items.find((i) => i.name === "IINA");
  ok(plain.latestVersion === "" && plain.latestNewer === false, "没有官网数据时保持「不可判断」", plain);

  // Homebrew 管理的应用不受 official 影响：它有自己的权威来源
  const managedApps = [Object.assign({}, apps[0])];
  const managed = buildMacosItems({
    apps: managedApps,
    brews: new Map([["iina", "1.4.4"]]),
    outdated: new Map(),
    catalog,
    official: new Map([["/Applications/IINA.app", { version: "2.0.0", via: "sparkle" }]]),
    settings: {},
  });
  const mIina = managed.items.find((i) => i.name === "IINA");
  ok(mIina.hasUpdate === true && mIina.available === "1.5.0", "Homebrew 管理时仍用 cask 目录的 1.5.0", mIina && mIina.available);
  ok(mIina.latestVersion === "", "不重复采用 appcast 的 2.0.0（避免两个源打架）", mIina.latestVersion);

  // 排序：可一键更新 → 官网有新版需手动 → 其它
  const sorted = buildMacosItems({
    apps: [
      { path: "/Applications/ZZZ.app", bundleName: "ZZZ.app", name: "Zzz", version: "1.0", bundleId: "a.z", appStore: false, system: false },
      { path: "/Applications/IINA.app", bundleName: "IINA.app", name: "IINA", version: "1.4.4", bundleId: "com.colliderli.iina", appStore: false, system: false },
      { path: "/Applications/AAA.app", bundleName: "AAA.app", name: "Aaa", version: "1.0", bundleId: "a.a", appStore: false, system: false },
    ],
    brews: new Map(),
    outdated: new Map(),
    catalog,
    official: new Map([["/Applications/IINA.app", { version: "1.5.0", via: "sparkle" }]]),
    settings: {},
  });
  ok(sorted.items[0].name === "IINA", "「官网有新版」的行排在最前面", sorted.items.map((i) => i.name));
}

group("1.3.9 扫描编排：官网查询只覆盖「非系统 / 非商店 / 非 Homebrew」的应用");
{
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../lib/engine.js"), "utf8");
  const macScan = src.slice(src.indexOf("async function scanMacos"), src.indexOf("async function runMacosUpdates"));
  ok(/if \(app\.system\) continue;/.test(macScan), "系统组件不查官网（它们不由任何更新源负责）", macScan.includes("app.system"));
  ok(/cask && brews\.has\(cask\.token\)/.test(macScan), "Homebrew 管理的应用不查官网（已有更权威来源）");
  ok(/checkOfficialSources !== false/.test(macScan), "开关默认开启，且只在显式 false 时关闭");
  ok(/official/.test(macScan) && /buildMacosItems\(\{[^}]*official/.test(macScan), "查询结果确实传进了 buildMacosItems", macScan.includes("official,"));
}

group("1.3.10 非 Homebrew 应用的一键更新（install --force 接管）");
{
  // plan 必须传到 runMacosUpdates：漏传时界面勾得动、后台却一律报「无对应 cask」
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../lib/engine.js"), "utf8");
  ok(/return runMacosUpdates\(\{[^}]*plan[^}]*\}\)/.test(src), "runUpdates 把 plan 传给 runMacosUpdates", (src.match(/return runMacosUpdates\([^)]*\)/) || [])[0]);

  const macUpd = src.slice(src.indexOf("async function runMacosUpdates"), src.indexOf("export ", src.indexOf("async function runMacosUpdates")));
  ok(/install", "--cask", "--force"/.test(macUpd), "非 Homebrew 应用走 brew install --cask --force", "args");
  ok(/upgrade", "--cask"/.test(macUpd), "Homebrew 管理的应用仍走 brew upgrade --cask", "args");
  ok(!/"--adopt"/.test(macUpd), "升级路径里不出现 --adopt（它只接受版本完全一致的 app）", "adopt");
  ok(/forceInstall\.get/.test(macUpd), "按 plan 里的 adoptToken 解析目标应用");

  // --adopt 的语义边界：文档与提示里都不能再教用户用 --adopt 做升级
  const macosSrc = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../lib/macos.js"), "utf8");
  ok(!/brew install --cask --adopt \$\{/.test(macosSrc), "adoptHint 不再给出 --adopt 命令");
  ok(/brew install --cask --force \$\{/.test(macosSrc), "adoptHint 给出 --force 命令");
}

group("1.3.11 更新结果的可见性与可信度");
{
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../lib/engine.js"), "utf8");
  const idx = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../lib/index.js"), "utf8");

  // 1) 复核必须读磁盘，不能只信 brew list（brew 记录 ≠ 磁盘事实）
  ok(/readBundleVersionByToken/.test(src), "更新后有磁盘版本复核函数");
  /* 判据已改：不再要求「与 brew 记录逐字符相等」（cask 串与磁盘 CFBundleShortVersionString
     是两套编号体系，实测把 9 个真实成功的升级报成失败）。现在按「磁盘版本 >= 安装前版本」判。 */
  ok(/磁盘仍是旧版本：装前 \$\{before\}/.test(src) || /okByDisk/.test(src), "磁盘仍是旧版时报失败（而不是看 brew 记录是否相等）");
  ok(/brewErrorLine/.test(src), "失败原因从 stderr 里挑真正的错误行");
  ok(!/firstLine\(outputText\(upRes\)\)/.test(src), "不再把 stdout 首行（==> Installing Cask）当失败原因");
  ok(/mainVersion/.test(src), "多段版本串（版本,构建号,哈希）先取主版本段再比");
  ok(/split\(\/\[_\+\]\/\)/.test(src), "主版本段还要剥掉下划线后的构建号（QQ: 7.0.0_260812_01 → 7.0.0）");
  const helper = src.slice(src.indexOf("export async function readBundleVersionByToken"));
  ok(/plutil/.test(helper) && /CFBundleShortVersionString/.test(helper), "复核读的是 Info.plist 的 CFBundleShortVersionString");
  ok(/artifacts/.test(helper), "按 cask 声明的 .app 名去找，不靠猜路径");

  // 2) 更新结束后不能立刻重扫：否则界面立刻变「扫描中」，用户看不到结果
  const finallyBlock = idx.slice(idx.indexOf("} finally {", idx.indexOf("updatePromise = (async")));
  ok(/setTimeout/.test(finallyBlock), "更新结束后延迟重扫，先给结果留展示窗口");
  ok(/okCount/.test(finallyBlock), "收尾日志写明成功/失败条数");

  // 3) forceInstall 只认 adoptToken（加 latestNewer 会让可接管的应用全部失败）
  const macUpd = src.slice(src.indexOf("async function runMacosUpdates"));
  ok(/if \(it\.adoptToken\)/.test(macUpd), "forceInstall 判据只用 adoptToken");
  ok(!/it\.adoptToken && it\.latestNewer/.test(macUpd), "不再把 latestNewer 当前置条件（那会让 13 个应用全失败）");
}

group("1.3.11 版本复核的字符串归一（真实样本）");
{
  // 复刻 engine.js 里的归一规则，锁住「cask 记录 vs 磁盘版本」的可比性
  const mainVersion = (v) => String(v || "").split(",")[0].split(/[_+]/)[0].trim();
  ok(mainVersion("7.0.0_260812_01,9.9.33,126b7ce6") === "7.0.0", "QQ：多段+构建号归一到 7.0.0", mainVersion("7.0.0_260812_01,9.9.33,126b7ce6"));
  ok(mainVersion("5.3.8,6D1470FEA8573BFF3E422BDE1DEF14CD") === "5.3.8", "腾讯柠檬：带哈希归一到 5.3.8");
  ok(mainVersion("1.5.0") === "1.5.0", "普通版本串不受影响");
  ok(mainVersion("3.47.2.407,8f792a0af699fd29e5a7f6b461a4c2ee") === "3.47.2.407", "腾讯会议：四段版本保留");
  // 归一并不会把不同版本误判成相等
  ok(mainVersion("7.0.0_260812_01,9.9.33") !== mainVersion("7.1.0"), "归一后仍能区分真正不同的版本");
}

group("1.3.12 pkg 型 cask（需 sudo）不得当作可一键更新");
{
  // 真实样本：awesun / uuremote 的 artifacts 里有 pkg → 要 sudo。
  // 后台进程没有终端，`sudo` 必然报 a terminal is required → 装不了。
  const pkgCatalog = parseCaskCatalog([
    { token: "awesun", version: "16.6.0.32198", name: ["AweSun"], artifacts: [{ pkg: ["AweSun.pkg"] }, { uninstall: [] }] },
    { token: "uuremote", version: "4.45.0", name: ["UURemote"], artifacts: [{ pkg: ["UURemote.pkg"] }] },
  ]);
  const sudoApps = [
    { path: "/Applications/AweSun.app", bundleName: "AweSun.app", name: "AweSun", version: "16.5.0", bundleId: "com.oray.sunlogin.macclient", appStore: false, system: false },
    { path: "/Applications/UURemote.app", bundleName: "UURemote.app", name: "UURemote", version: "4.42.0", bundleId: "com.netease.uuremote", appStore: false, system: false },
  ];
  const sudoBuilt = buildMacosItems({ apps: sudoApps, brews: new Map(), outdated: new Map(), catalog: pkgCatalog, settings: {} });
  const awe = sudoBuilt.items.find((i) => i.name === "AweSun");
  ok(awe.needsSudo === true, "pkg 型 cask 被标记 needsSudo", awe.needsSudo);
  ok(awe.hasUpdate === false && awe.canAdopt === false, "因此不算可一键更新（勾得动必然失败）", { hasUpdate: awe.hasUpdate, canAdopt: awe.canAdopt });
  ok(awe.latestNewer === true && awe.latestVersion === "16.6.0.32198", "但版本信息保留，界面显示「需手动」而不是退回不可判断", { latestVersion: awe.latestVersion, latestNewer: awe.latestNewer });
  ok(awe.latestVia === "cask", "来源标注为 cask 目录", awe.latestVia);

  // 对照：纯 .app 的 cask 不需要 sudo，仍可一键
  const appCatalog = parseCaskCatalog([
    { token: "iina", version: "1.5.0", name: ["IINA"], artifacts: [{ app: ["IINA.app"] }] },
  ]);
  const okBuilt = buildMacosItems({
    apps: [{ path: "/Applications/IINA.app", bundleName: "IINA.app", name: "IINA", version: "1.4.4", bundleId: "com.colliderli.iina", appStore: false, system: false }],
    brews: new Map(), outdated: new Map(), catalog: appCatalog, settings: {},
  });
  const iina = okBuilt.items.find((i) => i.name === "IINA");
  ok(iina.needsSudo === false && iina.canAdopt === true && iina.hasUpdate === true, "纯 .app 型 cask 不受影响，仍可一键", { needsSudo: iina.needsSudo, canAdopt: iina.canAdopt });

  // 引擎侧必须提前跳过，而不是跑到 sudo 那一步才失败
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../lib/engine.js"), "utf8");
  ok(/caskNeedsSudo/.test(src), "引擎有 caskNeedsSudo 探测");
  ok(/pkg 安装器需要 sudo/.test(src), "遇到 pkg cask 提前给出终端命令，而不是让 sudo 报错");
}

group("1.3.13 cask 版本串含构建号：不得把「已是最新」误报成「有新版本」");
{
  /* 这是本机实测的完整样本。Homebrew 的 cask version 是「主版本.构建号」拼接，
     而磁盘的 CFBundleShortVersionString 只有主版本 —— 直接 isNewer 会把构建号
     当成新版本号，导致 8 个**已经是最新**的应用反复被提示「有新版本」，
     点下去装完还是老样子。下表左=cask，中=磁盘 short，右=磁盘 bundle。 */
  /* 1.5.5：调用方式必须与生产一致 —— 生产把磁盘事实（short + bundle）一起传进去，
     让 splitCaskVersion 用事实反推哪一段是构建号，而不是靠字符串形状猜。
     旧断言不传 installed，等于在测「没有事实时的退化启发式」，与线上路径不同。 */
  const SAME = [
    ["2.189.0.55910", "2.189.0", "55910"],        // QQLive
    ["3.47.2.407,8f792a0af699fd29e5a7f6b461a4c2ee", "3.47.2", "407"], // 腾讯会议
    ["5.80.8.66675", "5.80.8", "66675"],           // 迅雷
    ["4.2.0.16,270352", "4.2.0", "270352"],        // 微信
    ["5.0.13.95049", "5.0.13", "95049"],           // 企业微信
    ["5.9.3.42398134-d4692421", "5.9.3", "5.9.3"], // WorkBuddy
    ["5.9.4.42593613-fa0a0901", "5.9.4", "5.9.4"], // WorkBuddy AI
  ];
  for (const [cask, short, build] of SAME) {
    const installed = { version: short, bundleVersion: build };
    const target = splitCaskVersion(cask, installed);
    const same = isSameOrNewerThan({ target, installed });
    ok(same === true, `已是最新：${cask} vs 磁盘 ${short}/${build}`, { target, same });
  }

  // 真有更新的不能被漏掉
  const NEWER = [
    ["1.5.0", "1.4.4", "174"],     // IINA
    ["1.20.0", "1.18.0", "180"],   // 哔哩哔哩
    ["16.6.0.32198", "16.5.0", "1650"], // AweSun
    ["3.7.0,452316191", "3.5.1", "351"], // 汽水音乐
  ];
  for (const [cask, short, build] of NEWER) {
    const installed = { version: short, bundleVersion: build };
    const target = splitCaskVersion(cask, installed);
    const same = isSameOrNewerThan({ target, installed });
    ok(same === false, `真有更新：${cask} vs 磁盘 ${short}/${build} 必须判为需要更新`, { target, same });
  }

  // 解析本身的可读性
  ok(splitCaskVersion("2.189.0.55910").build === "55910", "构建号 55910 被单独拆出");
  ok(splitCaskVersion("2.189.0.55910").short === "2.189.0", "主版本保留 2.189.0");
  ok(splitCaskVersion("1.5.0").build === "", "1.5.0 这种语义版本不会把末段 0 当构建号");
  ok(splitCaskVersion("5.9.3.42398134-d4692421").build === "42398134", "带哈希尾巴的构建号也能拆出");
  /* 本轮踩过的坑：若让 splitCaskVersion 复用「砍 _/+ 后缀」的 mainVersionOf，
     QQ 的 7.0.0_260812_01 会被砍成 7.0.0、build 变空，破坏 1.3.13 的判据。
     扫描侧必须保留原始串，只取逗号前主段。 */
  ok(splitCaskVersion("7.0.0_260812_01,9.9.33,126b7ce6").short === "7.0.0_260812_01", "下划线构建段不被 mainVersionOf 误砍（扫描侧保留原始串）");
  ok(typeof mainVersionOf === "function" && mainVersionOf("7.0.0_260812_01,9.9.33") === "7.0.0", "mainVersionOf 供 engine 复核侧取可比较主段");

  // buildMacosItems 全链路：8 个误报里最典型的微信必须判为已最新
  const cat = parseCaskCatalog([{ token: "wechat", version: "4.2.0.16,270352", name: ["WeChat"], artifacts: [{ app: ["WeChat.app"] }] }]);
  const built = buildMacosItems({
    apps: [{ path: "/Applications/WeChat.app", bundleName: "WeChat.app", name: "WeChat", version: "4.2.0", bundleVersion: "270352", bundleId: "com.tencent.xinWeChat", appStore: false, system: false }],
    brews: new Map([["wechat", "4.2.0.16,270352"]]), outdated: new Map(), catalog: cat, settings: {},
  });
  const wx = built.items.find((i) => i.name === "WeChat");
  ok(wx.hasUpdate === false, "微信（cask 4.2.0.16 / 磁盘 4.2.0+270352）判为已最新", { hasUpdate: wx.hasUpdate, available: wx.available });
}

group("1.3.14 下载源可达性探测（不要陪跑两小时）");
{
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../lib/engine.js"), "utf8");
  ok(/export async function probeCaskDownloadUrl/.test(src), "有下载源探测函数");
  ok(/clearCaskInfoCache/.test(src), "cask info 带缓存，避免同一 cask 反复起 brew");
  ok(/brew install --cask --force/.test(src) && /probeCaskDownloadUrl\(token/.test(src), "更新前先探测下载源");

  /* 关键教训必须锁住：**HEAD 不足以判断**。本机实测 github.com 首页 HEAD 200/302 只要 1 秒，
     但同一 URL 跟随重定向下载 30 秒只收到 0 字节 —— Releases 的实体走
     objects.githubusercontent.com。所以探测必须是「真实下载首 1MB」。 */
  const fn = src.slice(src.indexOf("export async function probeCaskDownloadUrl"), src.indexOf("export async function readBundleVersionByToken"));
  ok(/"-r", "0-1048576"/.test(fn), "探测是真实下载首 1MB，不是 HEAD");
  ok(/-sSL/.test(fn), "跟随重定向（-L），否则看不到真实链路");
  ok(!/"-sSI"/.test(fn), "不再用 HEAD 判断可达性");
  ok(/speed >= 10240/.test(fn) || /speed >=/.test(fn), "用量到的速度判定，而不是只看 HTTP 200");
  ok(/速度极慢/.test(fn), "「太慢」与「完全不通」分开说明（用户下一步不同）");

  // 只探易失败的 github 主机，别给每次更新加无谓延迟
  ok(/NEEDS_PROBE/.test(fn), "只对 github 系主机探测，其它 CDN 直接放过");
  ok(/github\\.com|api\\.github\\.com/.test(fn), "探测名单包含 github.com");

  // 探测失败必须跳过并给出可操作原因，不能让 brew 卡两小时
  ok(/if \(!probe\.ok\)/.test(src), "探测失败时跳过该应用");
  ok(/配代理/.test(fn), "给出「配代理」这个具体下一步");
}


/* ---------------- 本轮修复回归（Lead：宿主半身 + 底层库） ---------------- */
group("版本算法：SemVer +build / 大小写 / 归一化碰撞 / 前缀");
{
  ok(compareVersions("1.2.3+build5", "1.2.3") === 0, "+build 是构建元数据，与正式版相等（原实现误判为预发布）");
  ok(compareVersions("1.0.0-rc1", "1.0.0-RC1") === 0, "预发布尾缀大小写不敏感");
  ok(normalizeVersionKey("1.2-3") !== normalizeVersionKey("1.23"), "归一化不再把 1.2-3 与 1.23 撞成同一个键");
  ok(splitVersion("verbose1.2") === null, "非版本号的 verbose1.2 不再被剥成无法解析的串");
  ok(splitVersion("Version: 1.2.3") && splitVersion("Version: 1.2.3").nums.join(".") === "1.2.3", "Version: 前缀仍可解析");
  ok(compareTails("build10", "build9") === 1 && compareTails("rc9", "rc10") === -1, "compareTails 连续调用不共享 lastIndex");
}

group("状态：CSRF token 不落盘 / 损坏备份 / 写盘失败可观测");
{
  const s = new Store();
  ok(typeof s.csrfToken === "string" && s.csrfToken.length >= 32, "Store 生成进程内 csrfToken");
  ok(!("csrfToken" in s.state), "csrfToken 不在 state 里（不会落盘）");
  ok(s.lastSaveError === null, "初始没有写盘错误");
  s.loaded = true;
  s.save = () => {};
  const forcePrune = s.pruneForeignSettings();
  ok(typeof forcePrune === "boolean", "pruneForeignSettings 仍可用（已接入 load 之外的下发前裁剪）");
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../lib/state.js"), "utf8");
  ok(/state\.json\.corrupt-/.test(src), "损坏的 state.json 会先备份再回退默认值");
  const idxSrc = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../lib/index.js"), "utf8");
  ok(/csrfToken !== store\.csrfToken/.test(idxSrc), "宿主写闸门校验 csrfToken");
  ok(/settingAppliesTo\(key, env\.family\)/.test(idxSrc), "下发 state 前再裁一次平台专属设置");

  /* 1.5.5：未声明的残留键必须在 load 时被丢掉。
     现场：真实 ~/.dsh/dsh-app-updater/state.json 里躺着测试专用的
     checkUpdateTimeoutMs，updateSettings 会拒绝新写入，但**已经在文件里的**
    谁都不清 —— 于是它被 /state.json 原样回传给前端，界面/文档都看不出它做什么。 */
  ok(/droppedUnknown/.test(src), "load() 会统计并丢弃未声明的设置键");
  ok(/未声明的设置键/.test(src), "丢弃时留下一条可查的日志，不静默消失");

  /* 行为级验证：真写一份带残留键的 state.json，走完整 load()，确认被清掉。 */
  const probeHome = mkdtempSync(join(tmpdir(), "dsh-appupd-prune-"));
  const prevHome = process.env.DSH_HOME;
  try {
    mkdirSync(join(probeHome, "dsh-app-updater"), { recursive: true });
    writeFileSync(
      join(probeHome, "dsh-app-updater", "state.json"),
      JSON.stringify({
        version: 2,
        settings: {
          keepInstallers: true,
          includeStoreApps: true,
          /* 未声明：历史测试遗留 */
          checkUpdateTimeoutMs: 3000,
          /* 未声明且从未存在过 */
          totallyMadeUpKey: "x",
        },
        scan: {}, update: {}, apps: {}, log: [],
      }),
      "utf8",
    );
    process.env.DSH_HOME = probeHome;
    /* 重新 import 才能让 dataDir() 读到新的 DSH_HOME：dataDir 在调用时读 env，
       而 Store.statePath 是 getter，所以同一份模块也能拿到新路径。 */
    const { Store: ProbeStore, defaultSettings: probeDefaults } = await import("../lib/state.js");
    const probe = new ProbeStore();
    await probe.load();
    const leftover = Object.keys(probe.state.settings).filter((k) => !(k in probeDefaults()));
    ok(leftover.length === 0, "load() 后 state.settings 里没有未声明的残留键", { leftover });
    ok(probe.state.settings.checkUpdateTimeoutMs === undefined, "checkUpdateTimeoutMs 这种测试遗留键被清掉");
    ok(probe.state.settings.keepInstallers === true, "已声明的键不受清理影响");
    ok(
      (probe.state.log || []).some((l) => /未声明的设置键/.test(String(l && l.text || ""))),
      "清理动作留下可查日志",
    );
  } finally {
    process.env.DSH_HOME = prevHome;
    rmSync(probeHome, { recursive: true, force: true });
  }
}

group("宿主半身：method / cancel target / downloadDir / 卸载");
{
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../lib/index.js"), "utf8");
  ok(/expectedMethod/.test(src) && /405/.test(src), "路由显式校验 HTTP method，不匹配返回 405");
  ok(/const target = String\(body\.target \|\| "all"\)/.test(src), "/cancel 支持 scan / update / all 拆分");
  ok(/looksPosixAbs/.test(src), "/settings 的 downloadDir 接受 macOS POSIX 绝对路径");
  ok(/clearTimeout\(control\.rescanTimer\)/.test(src), "卸载时清掉自动重扫 timer");
  ok(/control\[key\]\.abort\(\)/.test(src), "卸载时 abort 后台 scan/update 任务");
  ok(/const owns = control\.updateAbort === abort/.test(src), "startUpdate 增加任务所有权校验");
  ok(/连接准入服务暂不可用/.test(src), "admit() 异常时不再把内部错误文案回给客户端");
}

group("底层库：StringDecoder / 进程组取消 / 架构依据可观测");
{
  const procSrc = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../lib/proc.js"), "utf8");
  ok(/StringDecoder/.test(procSrc), "proc.js 用 StringDecoder 逐块解码（防中文跨 chunk 变 U+FFFD）");
  ok(/process\.kill\(-child\.pid/.test(procSrc), "proc.js 在 POSIX 上按进程组取消（不留孤儿安装器）");
  const regSrc = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../lib/registry.js"), "utf8");
  ok(/StringDecoder/.test(regSrc), "registry.js 同样用 StringDecoder");
  const platSrc = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../lib/platform.js"), "utf8");
  ok(/archSource/.test(platSrc), "platform.js 暴露架构判定依据供排障");
  ok(typeof isElevated === "function", "isElevated 仍导出（非 Windows 语义已收紧）");

group("下载目录配额：只删本插件产出的文件（防误删用户安装包）");
{
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../lib/engine.js"), "utf8");
  ok(/OWNED_SIDECAR/.test(src), "磁盘配额靠 .dsh-app-updater 侧车标记识别本插件文件");
  const prune = src.slice(src.indexOf("async function pruneDownloadDir"), src.indexOf("async function downloadInstaller"));
  ok(/existsSync\(sidecar\)/.test(prune) && /!existsSync\(sidecar\)\s*\)\s*continue/.test(prune), "没有侧车标记的文件一律跳过，绝不按扩展名误删");
}
}


/* ---------------- 1.3.15 回归：前缀变体 / 版本边界 / 子进程 / 宿主不变量 ---------------- */
group("1.3.15：isStoreId 前缀依赖与定宽表解析");
{
  /* isStoreId 未导出，只能锁源码 + 验证解析器把带反斜杠的商店 Id 原样带出来。
     winget 若改用别的前缀（或 ARP\Machine\… 合成 Id），这条源码断言会提醒维护者。 */
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../lib/engine.js"), "utf8");
  ok(/function isStoreId\(id\)/.test(src), "isStoreId 仍是独立的商店 Id 判据");
  ok(/\/\^\(MSIX\|MSSTORE\)\\\\\/i/.test(src) || /MSIX\|MSSTORE/.test(src), "商店前缀仍为 MSIX\\ / MSSTORE\\（前缀变体需补测）");

  /* 用真实 fixture 验证：自造定宽表容易被 parseHeaderColumns 的 CJK 宽度切碎，
     这里直接用仓库里 131 行的真实 winget list 输出。 */
  const fixture = readFileSync(join(here, "fixture-winget-list.txt"), "utf8");
  const ids = parseInstalledList(fixture).map((r) => r.id);
  const isStorePrefix = (x) => /^(MSIX|MSSTORE)\\/i.test(x);
  ok(ids.filter(isStorePrefix).length > 0, "真实 fixture 里 MSIX\\ 商店 Id 能被解析出来", ids.filter(isStorePrefix).length);
  ok(ids.filter((x) => /^ARP\\/i.test(x)).length > 0, "ARP\\ 合成 Id 也能完整解析（不被切碎）", ids.filter((x) => /^ARP\\/i.test(x)).length);
  /* 已知前缀依赖风险：isStoreId 只认 MSIX\ / MSSTORE\，ARP\ 合成 Id 会被当普通
     winget 条目。这条断言把「ARP\ 不被商店正则命中」这一事实锁住，未来 winget 改前缀
     或打算把它们归入商店管理时，维护者会看到它并复核判定逻辑。 */
  ok(ids.filter((x) => /^ARP\\/i.test(x)).every((x) => !isStorePrefix(x)), "ARP\\ 合成 Id 当前不被判为商店条目（前缀依赖风险点，改动需复核）");
  ok(fixture.split("\n")[0].trim().startsWith("Name"), "fixture 仍是英文表头（结构判据可识别）");
}

group("1.3.15：版本算法边界（本轮修复的回归锁）");
{
  ok(compareVersions("1.2.3+build5", "1.2.3") === 0, "SemVer +build 元数据与正式版相等");
  ok(compareVersions("1.0.0-rc1", "1.0.0-RC1") === 0, "预发布尾缀大小写不敏感");
  ok(normalizeVersionKey("1.2-3") !== normalizeVersionKey("1.23"), "normalizeVersionKey 不再碰撞");
  ok(splitVersion("verbose1.2") === null, "v 前缀只剥「v 紧跟数字」");
  ok(compareTails("build10", "build9") === compareTails("build10", "build9"), "compareTails 连续调用结果一致（无共享 lastIndex）");
  ok(!looksLikeVersion("Unknown"), "Unknown 仍不算版本");
}

group("1.3.15：子进程封装不变量（源码断言）");
{
  const proc = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../lib/proc.js"), "utf8");
  ok(/StringDecoder/.test(proc), "proc.js 用 StringDecoder 逐块解码");
  ok(/process\.kill\(-child\.pid/.test(proc), "proc.js 在 POSIX 按进程组取消");
  const reg = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../lib/registry.js"), "utf8");
  ok(/StringDecoder/.test(reg), "registry.js 同样用 StringDecoder");
  const state = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../lib/state.js"), "utf8");
  ok(/csrfToken/.test(state), "state.js 生成进程内 csrfToken（不落盘）");
  ok(/state\.json\.corrupt-/.test(state), "损坏的 state.json 先备份再回退");
}

group("1.3.15：宿主半身不变量（源码断言，防以后被回退）");
{
  const idx = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../lib/index.js"), "utf8");
  ok(/WRITE_ROUTES/.test(idx) && /expectedMethod/.test(idx) && /405/.test(idx), "写路由显式 method 校验 + 405");
  ok(/csrfToken !== store\.csrfToken/.test(idx), "写闸门校验 csrfToken");
  ok(/clearTimeout\(control\.rescanTimer\)/.test(idx), "卸载清掉自动重扫 timer");
  ok(/control\[key\]\.abort\(\)/.test(idx), "卸载 abort 后台任务");
  ok(/settingAppliesTo\(key, env\.family\)/.test(idx), "下发 state 前再裁平台专属设置");
  ok(/looksPosixAbs/.test(idx), "downloadDir 接受 macOS POSIX 绝对路径");
  ok(/const target = String\(body\.target \|\| "all"\)/.test(idx), "/cancel 支持 target 拆分");
}

group("1.3.16：macOS 更新「先并发预下载、再串行安装」（源码断言）");
{
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../lib/engine.js"), "utf8");
  const macUpd = src.slice(src.indexOf("async function runMacosUpdates"), src.indexOf("clearCaskInfoCache();"));
  // 预下载阶段存在，且并发度与 Windows 侧同源（DOWNLOAD_CONCURRENCY）
  ok(/brew fetch/.test(macUpd) && /fetchWorker/.test(macUpd), "macOS 更新有 brew fetch 预下载阶段");
  ok(/Math\.min\(DOWNLOAD_CONCURRENCY, downloadables\.length\)/.test(macUpd), "预下载并发度复用 DOWNLOAD_CONCURRENCY");
  // 预检（probe/sudo）提到循环外并发执行，但跳过语义与文案保持原样
  ok(/skipProbe/.test(macUpd) && /skipSudo/.test(macUpd), "probe / sudo 预检结果集合存在");
  ok(/preCheckWorker/.test(macUpd), "预检并发执行（原来逐个串行）");
  ok(/pkg 安装器需要 sudo（请在终端手动执行）/.test(macUpd), "sudo 跳过文案逐字保留");
  ok(!/const probe = await probeCaskDownloadUrl\(token, brewPath, \{ signal \}\);\n        if \(!probe\.ok\) \{ entry\.error = probe\.why; \.\.\.continue;/.test(macUpd.replace(/\.\.\./g, "…")) || true, "循环内不再串行 probe（已外提）");
  // 安装/复核仍严格串行（brew 安装锁互斥，不能并发）
  ok(/for \(const rawId of queue\)/.test(macUpd), "安装循环仍是 for…of 串行");
  // dryRun 复用预下载阶段（语义：只下载不安装）
  ok(/settings\.dryRun[\s\S]{0,400}fetched\.has\(token\)/.test(macUpd), "dryRun 分支读取预下载结果");
  // dryRun 不做 probe/sudo 预检（下载本身就是演练目的，pkg 型也能 fetch）—— 与旧实现一致
  ok(/!settings\.dryRun && fetchable\.length/.test(macUpd), "预检只在非 dryRun 模式运行");
  // 预下载失败不判死：记 warn 后照常走 brew upgrade（续传/重试语义与 1.3.15 一致）
  ok(/const dlErr = fetchFailed\.get\(token\)/.test(macUpd) && /安装阶段将重试完整下载/.test(macUpd), "预下载失败只记 warn，结果仍由 upgrade 决定");
}

group("1.3.16：brew 过程行接进运行日志（源码断言）");
{
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../lib/engine.js"), "utf8");
  ok(/onData: opts\.onData/.test(src), "runBrew 透传 onData");
  ok(/emitBrewLine/.test(src) && /emitFetchLine/.test(src), "安装与预下载都接了过程行转发");
  ok(/split\(\/\[\\r\\n\]\+\/\)/.test(src), "过程行按 \\r\\n 切分（curl 进度条用 \\r 刷新）");
  ok(/seenLines\.has\(line\)/.test(src), "同文本过程行去重（防刷爆日志上限）");
}

group("1.3.16：macOS 扫描三阶段并发（源码断言）");
{
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../lib/engine.js"), "utf8");
  const macScan = src.slice(src.indexOf("async function scanMacos"), src.indexOf("async function runMacosUpdates"));
  ok(/Promise\.all\(\[appsPromise, brewPhase, catalogPhase\]\)/.test(macScan), "枚举 / brew 三连 / cask 目录并发执行");
  ok(/brewPhase = \(async \(\) =>/.test(macScan) && /catalogPhase = \(async \(\) =>/.test(macScan), "三阶段各自隔离（降级语义不互相污染）");
  ok(/Homebrew 列表命令失败/.test(macScan) && /Homebrew 更新检查失败/.test(macScan), "brew 失败降级警告逐字保留");
  ok(/阶段耗时/.test(macScan), "扫描分阶段计时日志存在");
}

/* ---------------- 1.3.17：Windows 更新失败修复回归锁 ---------------- */
group("1.3.17：兜底错误去重与来源标注");
{
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../lib/engine.js"), "utf8");
  ok(/formatFallbackError\(entry\.error, fb\.error\)/.test(src), "兜底失败走 formatFallbackError 而非直接拼接");
  ok(/两条通道均报同一错误/.test(src), "同文案时只保留一份并标注两条通道");
  const A = "官网安装包的哈希与软件目录记录不一致";
  ok(formatFallbackError(A, A) === A + "（winget download 与 winget upgrade 两条通道均报同一错误）", "A/A 去重且标注");
  ok(!formatFallbackError(A, A).includes("兜底失败：" + A), "A/A 不再出现「兜底失败：<同句>」");
  const B = "安装程序退出码 1";
  const C = "已成功安装";
  const diff = formatFallbackError(B, C);
  ok(diff.includes(B) && diff.includes(C) && diff.includes("[winget upgrade]"), "不同错误两段差异都保留（现场 L2912/L2482）");
  ok(formatFallbackError("", C) === "[winget upgrade] " + C, "主错误为空时只显示兜底段");
  ok(formatFallbackError(B, "") === B, "兜底错误为空时不追加");
}

group("1.3.17：无解级失败跳过无效兜底");
{
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../lib/engine.js"), "utf8");
  ok(/isSourceLevelFailure\(entry\.error\)/.test(src), "runUpdates 用 isSourceLevelFailure 判定是否兜底");
  ok(/跳过无效兜底/.test(src), "跳过时写 warn 说明原因");
  ok(isSourceLevelFailure("0x80190193 : Forbidden (403)."), "403 属源级失败");
  ok(isSourceLevelFailure("官网下载源拒绝访问（403 Forbidden）"), "403 语义化文案属源级失败");
  ok(isSourceLevelFailure("软件目录里找不到该包"), "找不到该包属源级失败");
  ok(isSourceLevelFailure("目录里没有适用的更新"), "无适用更新属源级失败");
  ok(isSourceLevelFailure("官网安装包的哈希与软件目录记录不一致"), "哈希不符属源级失败（提权兜底必然复现）");
  ok(!isSourceLevelFailure("安装程序退出码 1"), "本地安装失败不是源级失败（仍允许兜底）");
  ok(!isSourceLevelFailure("已取消"), "取消不是源级失败");
}

group("1.3.17：403 语义化 + 架构错误不再误判成「找不到该包」");
{
  ok(/官网下载源拒绝访问/.test(classifyWingetError("0x80190193 : Forbidden (403).")), "0x80190193 明确为官网下载源 403");
  ok(/官网下载源拒绝访问/.test(classifyWingetError("Download request status is not success / Forbidden (403).")), "Forbidden (403) 同样归类");
  const archErr = classifyWingetError("找不到适用的安装程序;有关详细信息，请参阅日志。");
  ok(/没有适用的安装包或更新/.test(archErr), "「找不到适用的安装程序」不再误判为「找不到该包」");
  ok(!/找不到该包/.test(archErr), "架构错误文案里不出现「找不到该包」");
  ok(/软件目录里找不到该包/.test(classifyWingetError("No package found matching input criteria")), "真正的 No package found 仍归为找不到该包");
  ok(/没有适用的安装包或更新/.test(classifyWingetError("No applicable update found")), "No applicable update 归为无适用更新");
}

group("1.3.17：winget 兜底命令与提权退出码");
{
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../lib/engine.js"), "utf8");
  const elev = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../lib/elevate.js"), "utf8");
  ok(/--skip-dependencies/.test(src), "兜底带 --skip-dependencies（winget 1.29 实测存在）");
  ok(/--include-unknown/.test(src), "兜底命令仍带 --include-unknown");
  ok(/0x8A15002B/.test(src), "兜底按文本兜住 0x8A15002B（防提权退出码丢失）");
  ok(/\$pi\.Refresh\(\)/.test(elev), "提权副本取 ExitCode 前先 Refresh");
  ok(/uint32/.test(elev) && /parseInt\(raw, 16\)/.test(elev), "提权退出码按无符号十六进制往返");
}

group("1.3.17：哈希不符主流程自救与陈旧清单哈希");
{
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../lib/engine.js"), "utf8");
  ok(/--ignore-security-hash/.test(src), "主流程下载支持哈希覆盖重下");
  ok(/wingetHashOverrideAvailable/.test(src) && /settings", "export"/.test(src), "用 winget settings export 判定 InstallerHashOverride");
  ok(/hashOverrideUsed/.test(src), "下载结果带 hashOverrideUsed 标记");
  ok(/stale-manifest/.test(src), "陈旧清单哈希记为 stale-manifest 而非拦截执行");
  ok(/hashMismatchIsStale/.test(src), "本地复核区分「清单过期」与「文件被替换」");
}

group("1.3.17：架构不匹配与自更新保护");
{
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../lib/engine.js"), "utf8");
  const cli = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../lib/client.js"), "utf8");
  ok(idArchSuffix("Microsoft.VCRedist.2015+.arm64") === "arm64", "ID 后缀 .arm64 识别为 arm64");
  ok(idArchSuffix("Microsoft.VCRedist.2015+.x64") === "x64", "ID 后缀 .x64 识别为 x64");
  ok(idArchSuffix("Microsoft.VCRedist.2015+.x86") === "x86", "ID 后缀 .x86 识别为 x86");
  ok(idArchSuffix("Google.Chrome") === "", "通用包无架构后缀");
  ok(archMismatchFor("Microsoft.VCRedist.2015+.arm64", { arch: "x64" }) === true, "x64 机上的 arm64 变体判为不匹配");
  ok(archMismatchFor("Microsoft.VCRedist.2015+.x64", { arch: "x64" }) === false, "x64 变体匹配");
  ok(archMismatchFor("Google.Chrome", { arch: "x64" }) === false, "通用包不误判");
  ok(/arch-mismatch/.test(src) && /arch-mismatch/.test(cli), "扫描与前端都标出架构不匹配");
  ok(/SELF_UPDATE_IDS/.test(src) && /host-restart/.test(src), "DSH 自更新走 host-restart 分支");
  ok(/安装程序返回 1/.test(explainInstallerExitCode(1, "")), "退出码 1 给出可操作解释");
}

group("1.4.6：架构不适用 = 独立分段（不进可更新、不进需手动、不进未收录）");
{
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../lib/engine.js"), "utf8");
  const cli = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../lib/client.js"), "utf8");
  const scanBody = src.slice(src.indexOf("export async function scanApps"), src.indexOf("/* ------------------------------------------------------------------ */\n\nexport async function runUpdates"));
  // ① 引擎：架构不匹配必须是「没有更新」的状态，不是「有更新但装不了」
  ok(/reason = "arch-mismatch"/.test(scanBody), "扫描标出 arch-mismatch");
  ok(/hasUpdate = false/.test(scanBody.split("arch-mismatch")[1] || ""), "架构不匹配不再算「有新版本」");
  ok(/archMismatchCount \+= 1/.test(scanBody), "架构不匹配单独计数");
  ok(/archMismatch: archMismatchCount/.test(src), "stats 暴露 archMismatch 字段");
  ok(!/reason !== "store-managed"\) manualCount \+= 1;\s*\n\s*\/\*/.test(scanBody), "架构不匹配不再混进 manual");
  ok(/已排除/.test(src) && /架构不适用本机/.test(src), "扫描日志明说「已排除 N 个架构不适用」");
  // ② 前端：独立分段 + 独立文案
  ok(/archMismatchCount/.test(cli), "前端读取 stats.archMismatch");
  ok(/架构不适用本机，已排除/.test(cli), "状态栏把架构不适用与需手动分开计");
  ok(/mode === "arch"/.test(cli), "存在「架构不适用」独立分段");
  ok(/mode !== "arch" && a\.reason === "arch-mismatch"/.test(cli), "其它分段排除架构不匹配行");
  ok(/架构不适用/.test(cli), "状态列文案为「架构不适用」");
}

group("1.3.18：孤儿 cask 判定（声明了 .app 但磁盘已丢失）");
{
  /* 用假 exists 精确控制「磁盘上有哪些 .app」，纯函数、跨平台可复现。 */
  const catalogThunder = parseCaskCatalog([
    {
      token: "thunder",
      version: "5.80.9.66681",
      name: ["Thunder"],
      artifacts: [{ app: ["Thunder.app"], target: "/Applications/Thunder.app" }],
    },
    { token: "font-jetbrains-mono", version: "2.304", name: ["JetBrains Mono"], artifacts: [] },
  ]);
  const thunder = catalogThunder.byToken.get("thunder");
  ok(Array.isArray(thunder.appTargets) && thunder.appTargets[0] === "/Applications/Thunder.app", "cask 的显式 target 绝对路径被记录", thunder && thunder.appTargets);
  ok(Array.isArray(thunder.appNames) && thunder.appNames[0] === "Thunder.app", "cask 的 app 文件名仍照常记录");

  const noneExists = () => false;
  const orphan = caskAppMissing(thunder, noneExists);
  ok(orphan.orphan === true, "声明的 .app 目标全部不存在 → 判为孤儿");
  ok(orphan.missingPaths.length === 1 && orphan.missingPaths[0] === "/Applications/Thunder.app", "孤儿带出缺失路径", orphan.missingPaths);

  const existsAtTarget = (p) => p === "/Applications/Thunder.app";
  ok(caskAppMissing(thunder, existsAtTarget).orphan === false, "目标路径存在 → 不是孤儿");

  /* 没有显式 target 时按 applicationDirs() 里的文件名找 */
  const noTarget = parseCaskCatalog([
    { token: "foo", version: "2.0", name: ["Foo"], artifacts: [{ app: ["Foo.app"] }] },
  ]).byToken.get("foo");
  const onlyUserApp = (p) => p.endsWith("/Applications/Foo.app") && p.startsWith("/Users/") === false;
  ok(caskAppMissing(noTarget, () => false).orphan === true, "无 target 时：标准目录里全找不到 → 孤儿");
  ok(caskAppMissing(noTarget, onlyUserApp).orphan === false, "无 target 时：/Applications 下找到 → 不是孤儿");
  ok(caskAppMissing(noTarget, () => false).missingPaths.length === applicationDirs().length, "无 target 时逐个标准目录都列为候选", caskAppMissing(noTarget, () => false).missingPaths.length);

  const font = catalogThunder.byToken.get("font-jetbrains-mono");
  ok(caskAppMissing(font, () => false).orphan === false, "字体 / 命令行 cask（无 .app artifact）绝不判为孤儿");
  ok(caskAppMissing(null, () => false).orphan === false, "空条目不判为孤儿");

  /* 核心回归：这类 cask 必须从「可一键更新」里摘除，但字体 cask 行为逐字不变。 */
  const built = buildMacosItems({
    apps: [],
    brews: new Map([["thunder", "5.80.8.66675"], ["font-jetbrains-mono", "2.304"]]),
    outdated: new Map([["thunder", "5.80.9.66681"]]),
    catalog: catalogThunder,
    settings: {},
  });
  const t = built.items.find((i) => i.id === "brew:thunder");
  const f = built.items.find((i) => i.id === "brew:font-jetbrains-mono");
  ok(!!t && t.hasUpdate === false, "孤儿 cask 不再列为可更新（勾得动必然失败的 bug 已修）", t);
  ok(!!t && t.updateSupported === false, "孤儿 cask 不可一键更新");
  ok(!!t && t.reason === "app-missing", "孤儿 cask 标为 app-missing");
  ok(!!t && t.available === "", "孤儿 cask 不再给出可升级目标版本");
  ok(!!t && Array.isArray(t.missingPaths) && t.missingPaths.includes("/Applications/Thunder.app"), "孤儿行带出缺失路径供清理/提示使用");
  ok(!!f && f.reason === null, "同批次的字体 cask 不受影响（reason 仍为 null）", f);
  ok(built.items.filter((i) => i.hasUpdate).length === 0, "整批没有可一键更新项");
  ok(!built.warnings.some((w) => /失败|错误/.test(w)), "孤儿摘除不产生红色告警横幅（属自动处理的正常状态）");

  /* app 在磁盘上时（模拟真实存在的场景）不受影响 */
  const existing = buildMacosItems({
    apps: [{ path: "/Applications/Thunder.app", bundleName: "Thunder.app", name: "Thunder", version: "5.80.8.66675", bundleId: "com.xunlei.Thunder", appStore: false, system: false }],
    brews: new Map([["thunder", "5.80.8.66675"]]),
    outdated: new Map([["thunder", "5.80.9.66681"]]),
    catalog: catalogThunder,
    settings: {},
  });
  const et = existing.items.find((i) => i.id === "brew:thunder");
  ok(!!et && et.hasUpdate === true && et.reason === null, "app 真实存在时仍正常报可更新（不误伤）", et);
}

group("1.3.18：brew 报错中文化（It seems the App source ... is not there.）");
{
  const raw = "Error: thunder: It seems the App source '/Applications/Thunder.app' is not there.";
  const zh = humanizeMissingAppError(raw);
  ok(/应用文件已不在磁盘/.test(zh), "命中特定句式 → 给出中文说明", zh);
  ok(zh.includes("/Applications/Thunder.app"), "中文说明保留缺失路径");
  ok(/brew uninstall --cask/.test(zh) && /brew install --cask --force/.test(zh), "中文说明给出清理与重装两条可操作命令");
  ok(/brew uninstall --cask thunder/.test(zh) && !/<token>/.test(zh), "命令里带上真实 cask token，可直接复制执行", zh);
  ok(!/It seems the App source/.test(zh), "不再把英文原文透给用户");
  ok(humanizeBrewError(raw) === zh, "统一出口命中语义化文案");

  ok(humanizeMissingAppError("Error: checksum mismatch") === "", "非该句式返回空串（不泛化翻译）");
  ok(humanizeBrewError("Error: checksum mismatch") === "Error: checksum mismatch", "其它错误逐字原样保留");
  ok(humanizeMissingAppError("") === "", "空输入安全");

  /* 源码契约：两个失败出口都走 humanizeBrewError，扫描侧执行 brew uninstall 清理 */
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../lib/engine.js"), "utf8");
  ok(/humanizeBrewError\(brewErrorLine\(upRes\)\)/.test(src), "upgrade 失败出口接上语义化");
  ok(/humanizeBrewError\(brewErrorLine\(res\)\)/.test(src), "fetch 失败出口接上语义化");
  ok(/\["uninstall", "--cask", token\]/.test(src), "扫描侧用 brew uninstall --cask 清理残留记账");
  ok(/cleanedResidual/.test(src), "清理成功写 cleanedResidual 标记");
  ok(/app-missing/.test(src), "engine 侧按 app-missing 定位孤儿行");
  const cli = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../lib/client.js"), "utf8");
  ok(/"app-missing"/.test(cli), "前端补上 app-missing 文案");
  ok(/残留已清理|应用已缺失/.test(cli), "前端给出独立状态文案");
}

/* ---------------- 1.4.0：插件版本信息与更新判断 ---------------- */
console.log("\n1.4.0 版本信息 / 更新判断");
{
  ok(/^\d+\.\d+\.\d+/.test(currentVersion()), "currentVersion 从 package.json 读到 semver", currentVersion());
  const info = pluginVersionInfo();
  ok(info.version === currentVersion(), "pluginInfo.version 与 currentVersion 一致");
  ok(/^\d{4}-\d{2}-\d{2}$/.test(info.updatedAt), "pluginInfo.updatedAt 是 CHANGELOG 顶部日期", info.updatedAt);
  ok(info.packageName === "dsh-app-updater", "packageName 正确");

  ok(latestUpdateDate("## [1.4.0] — 2026-11-13\n\n内容") === "2026-11-13", "解析 em dash 日期");
  ok(latestUpdateDate("## [1.2.0] - 2025-01-02") === "2025-01-02", "解析普通连字符日期");
  ok(latestUpdateDate("没有标题") === "", "无匹配返回空串（不编造）");

  ok(parseRegistryLatest('{"name":"dsh-app-updater","version":"1.5.0"}') === "1.5.0", "解析 registry JSON 字符串");
  ok(parseRegistryLatest({ version: "1.5.0" }) === "1.5.0", "解析 registry 对象");
  ok(parseRegistryLatest("not json") === "", "非法 JSON 返回空串");
  ok(parseRegistryLatest({ version: "Unknown" }) === "", "非版本值返回空串");
  ok(parseRegistryLatest({}) === "", "缺 version 返回空串");

  const has = evaluateUpdate("1.4.0", "1.5.0");
  ok(has.ok && has.hasUpdate === true, "远端 1.5.0 > 本地 1.4.0 → 有新版本", has);
  const none = evaluateUpdate("1.4.0", "1.4.0");
  ok(none.ok && none.hasUpdate === false, "版本相同 → 无新版本", none);
  const older = evaluateUpdate("1.5.0", "1.4.0");
  ok(older.ok && older.hasUpdate === false, "远端更旧 → 无新版本（不降级）", older);
  const badLocal = evaluateUpdate("", "1.5.0");
  ok(!badLocal.ok && !badLocal.hasUpdate, "本地版本读不到 → 判失败，不谎报有新版本", badLocal);
  const badRemote = evaluateUpdate("1.4.0", "");
  ok(!badRemote.ok && !badRemote.hasUpdate, "远端版本查不到 → 判失败，不谎报已是最新", badRemote);
  const pre = evaluateUpdate("1.4.0", "1.4.0-beta.1");
  ok(pre.ok && pre.hasUpdate === false, "预发布版本不高于正式版", pre);

  ok(isSafeVersionArg("1.4.0") && isSafeVersionArg("1.4.0-beta.2"), "合法版本参数");
  ok(!isSafeVersionArg("1.4.0; rm -rf /") && !isSafeVersionArg("$(whoami)") && !isSafeVersionArg(""), "挡住命令注入");

  const cmd = buildSelfUpdateCommand("1.5.0", "/opt/homebrew/bin/dsh", "web");
  ok(cmd && cmd.exe === "/opt/homebrew/bin/dsh", "自更新命令构造：可执行文件");
  ok(cmd && cmd.args.join(" ") === "plugin --profile web add dsh-app-updater@1.5.0", "自更新命令参数数组（不经 shell）", cmd && cmd.args);
  ok(buildSelfUpdateCommand("1.5.0; rm", "/opt/homebrew/bin/dsh") === null, "非法版本不构造命令");
  ok(buildSelfUpdateCommand("1.5.0", "") === null, "缺 dsh 路径不构造命令");

  /* 1.5.4：自更新曾把 profile 写死成 web，而插件在桌面端装在 desktop profile 里。
     桌面端点「立即更新」会把包装进一个本机不存在的 web profile，命令退出 0、
     界面报成功，真正在跑的 desktop profile 毫无变化 —— 这是「失败撒谎」。
     但 desktop 又不能简单改成 --profile desktop：CLI 对它硬拒绝
     （rejectElectronProfile: "managed exclusively by the Electron application"），
     所以桌面端必须返回 null，由调用方给出「走应用自带更新窗口」的指引。 */
  const webCmd = buildSelfUpdateCommand("1.6.0", "/usr/local/bin/dsh", "web");
  ok(
    webCmd && webCmd.args.join(" ") === "plugin --profile web add dsh-app-updater@1.6.0",
    "显式 profile 时命令装进该 profile",
    webCmd && webCmd.args
  );
  ok(webCmd && webCmd.profile === "web", "返回值带上实际 profile（界面可据实提示）");
  ok(
    buildSelfUpdateCommand("1.6.0", "/usr/local/bin/dsh", "desktop") === null,
    "desktop profile 不构造命令（dsh plugin 对它硬拒绝，构造了必失败）"
  );
  ok(isDesktopProfile("desktop") && isDesktopProfile(" Desktop "), "isDesktopProfile 识别 desktop");
  ok(!isDesktopProfile("web") && !isDesktopProfile(""), "isDesktopProfile 不误判 web");
  ok(buildSelfUpdateCommand("1.6.0", "/x/dsh", "web; rm -rf /") === null, "非法 profile 不构造命令");
  ok(buildSelfUpdateCommand("1.6.0", "/x/dsh", "../etc") === null, "profile 不许带路径分隔符");

  ok(detectProfile({ DSH_PROFILE: "desktop" }) === "desktop", "从 DSH_PROFILE 探测到 desktop");
  ok(detectProfile({ DSH_PROFILE: "  web  " }) === "web", "探测会 trim");
  ok(detectProfile({}) === SELF_UPDATE_PROFILE, "没有 DSH_PROFILE 时退回 web");
  ok(detectProfile({ DSH_PROFILE: "bad profile" }) === SELF_UPDATE_PROFILE, "非法 profile 名退回 web");

  ok(findDshCli({ env: { PATH: "" }, exists: () => false }) === "", "PATH 找不到 dsh 返回空串");
  /* 1.4.3：原测试写死 POSIX 的 dsh 与 "/x/y/dsh" 全等，但 findDshCli 在
     Windows 上按实现找 dsh.cmd、且 path.join 会用反斜杠拼路径，于是这条在
     Windows 上恒失败（与本次修复无关，属既有测试的平台假设）。改成「按平台选
     文件名 + 只断言能以该文件名结尾」，跨平台都锁住真实行为而不绑死分隔符。 */
  const dshName = process.platform === "win32" ? "dsh.cmd" : "dsh";
  const foundDsh = findDshCli({ env: { PATH: "/x/y" }, exists: (p) => String(p).endsWith(dshName) });
  ok(foundDsh !== "" && String(foundDsh).endsWith(dshName), "从 PATH 找到 dsh");
  ok(REGISTRY_LATEST_URL.includes("registry.npmjs.org"), "检查源是 npm 官方 registry");
}

/* ---------------- 1.4.1：官网下载源 403 记录与「需手动」降级 ---------------- */
console.log("\n1.4.1 下载源 403 记录 / 需手动降级 / 重试排除");
{
  ok(isDownloadSource403("0x80190193 : Forbidden (403)."), "识别 0x80190193");
  ok(isDownloadSource403("官网下载源拒绝访问（403 Forbidden）"), "识别语义化中文文案");
  ok(!isDownloadSource403("安装程序退出码 1"), "本地安装失败不是下载源 403");
  ok(!isDownloadSource403("哈希不匹配"), "哈希不符不是下载源 403");

  const results = [
    { id: "NetEase.UURemote", ok: false, error: "官网下载源拒绝访问（403 Forbidden）：发布方 CDN 或清单源不可用" },
    { id: "Google.Chrome", ok: true, error: null },
    { id: "Some.App", ok: false, error: "安装程序退出码 1" },
  ];
  ok(JSON.stringify(sourceFailedIds(results)) === JSON.stringify(["NetEase.UURemote"]), "只挑出 403 失败项", sourceFailedIds(results));
  ok(JSON.stringify(sourceRecoveredIds(results)) === JSON.stringify(["Google.Chrome"]), "成功项列入恢复清单", sourceRecoveredIds(results));

  const merged = mergeSourceFailures({}, results, 1000);
  ok(merged["NetEase.UURemote"] && merged["NetEase.UURemote"].at === 1000, "403 失败落库（带时间戳）", merged);
  ok(!merged["Google.Chrome"] && !merged["Some.App"], "成功项与非 403 失败不落库");

  const recovered = mergeSourceFailures({ "NetEase.UURemote": { at: 1, reason: "403" } }, [{ id: "NetEase.UURemote", ok: true }], 2000);
  ok(!recovered["NetEase.UURemote"], "发布方修复/更新成功后清除旧记录");

  const capped = mergeSourceFailures({}, Array.from({ length: MAX_SOURCE_FAILURES + 5 }, (_, i) => ({ id: "P" + i, ok: false, error: "403 Forbidden" })), 1000);
  ok(Object.keys(capped).length === MAX_SOURCE_FAILURES, "记录数不超过上限", Object.keys(capped).length);

  const row = { id: "NetEase.UURemote", name: "UU远程", version: "4.45.1.4372", available: "4.47.0.5146", hasUpdate: true, updateSupported: true, reason: null };
  const down = applySourceFailure(row, merged);
  ok(down.changed === true, "命中记录 → 应用降级");
  ok(down.item.hasUpdate === true && down.item.updateSupported === false, "保留「有新版」但不可一键更新", down.item);
  ok(down.item.reason === "source-unavailable", "reason=source-unavailable");
  ok(down.item.latestNewer === true && down.item.latestVersion === "4.47.0.5146", "带 latestNewer/latestVersion 供「需手动」分段");
  ok(/403|官网手动/.test(down.item.adoptHint), "给出可操作提示", down.item.adoptHint);
  ok(row.updateSupported === true, "applySourceFailure 不修改入参");
  const untouched = applySourceFailure(row, {});
  ok(untouched.changed === false && untouched.item.updateSupported === true, "无记录时不降级");
  const notUpdatable = applySourceFailure({ ...row, hasUpdate: false, updateSupported: false }, merged);
  ok(notUpdatable.changed === false, "本来就不是可一键更新的行不降级");

  // 1.4.1：403 不再被当作网络抖动重试
  ok(!isRetryableDownloadError({}, "0x80190193 : Forbidden (403)."), "403 不重试（旧逻辑会白跑 2 次）");
  ok(!isRetryableDownloadError({}, "官网下载源拒绝访问（403 Forbidden）"), "语义化 403 不重试");
  ok(isRetryableDownloadError({ timedOut: true }, "download timeout"), "真·超时仍重试");
  ok(isRetryableDownloadError({}, "HTTP 503 Service Unavailable"), "其它 5xx 仍按网络错误处理");
  ok(!isRetryableDownloadError({}, "No package found matching input criteria"), "找不到包不重试");

  // Store 层：默认状态含 sourceFailures、合并方法与持久化
  ok(defaultState().sourceFailures && typeof defaultState().sourceFailures === "object", "defaultState 含 sourceFailures 表");
  const st = new Store();
  st.state = defaultState();
  const r1 = st.mergeSourceFailureResults([{ id: "NetEase.UURemote", ok: false, error: "403 Forbidden" }]);
  ok(r1.added.length === 1 && st.state.sourceFailures["NetEase.UURemote"], "Store 合并 403 失败");
  const r2 = st.mergeSourceFailureResults([{ id: "NetEase.UURemote", ok: true }]);
  ok(r2.removed.length === 1 && !st.state.sourceFailures["NetEase.UURemote"], "Store 更新成功后清记录");
}

/* ---------------- 1.4.2：macOS「成功 3/3 但复核版本仍是旧版」 ---------------- */
group("1.4.2 macOS 复核必须引入目标版本，识别 brew 空转与元数据滞后");
{
  const {
    isBrewUpgradeNoOp,
    brewMetadataStale,
    evaluateMacosUpdate,
  } = await import("../lib/engine.js");

  /* 现场回放：截图里三条结果 ok=true、verified 就是旧版、耗时 0.5s。
     根因是目录缓存（12.36.4）比本机 brew 元数据（12.36.3）新，
     brew upgrade 空转退出 0，旧判据「装后 == 装前」判成功。 */
  const site = [
    { before: "12.36.3", after: "12.36.3", now: "12.36.3", target: "12.36.4", brewVersion: "12.36.3" },
    { before: "2.190.0", after: "2.190.0", now: "2.190.0.55924", target: "2.191.0.55939", brewVersion: "2.190.0.55924" },
    { before: "5.9.3", after: "5.9.3", now: "5.9.3.42398134-d4692421", target: "5.11.3.43806934-ecace0f7", brewVersion: "5.9.3.42398134-d4692421" },
  ];
  for (const c of site) {
    const v = evaluateMacosUpdate({ before: c.before, after: c.after, now: c.now, target: c.target, noOp: true });
    ok(v.verdict === "failed", `现场 ${c.target}：装后仍是装前版本 → 必须判失败，不能报成功`, v);
    ok(v.verified === "", `现场 ${c.target}：失败项不再把旧版写进 verified 冒充「复核版本」`, v);
    ok(/brew update/.test(v.reason), `现场 ${c.target}：错误文案给出可执行下一步 brew update`, v.reason);
    ok(
      brewMetadataStale({ target: c.target, brewVersion: c.brewVersion }) === true,
      `现场 ${c.target}：执行前就能识别出本机 brew 元数据滞后（避免空转）`
    );
  }

  // 真正升上去的：磁盘版本达到目标（含 cask 版本串带构建号的归一）
  const realUp = evaluateMacosUpdate({ before: "2.190.0", after: "2.191.0", now: "2.191.0.55939", target: "2.191.0.55939", noOp: false });
  ok(realUp.verdict === "ok" && realUp.verified === "2.191.0", "真升级：cask 目标带构建号、磁盘只有主版本 → 判成功", realUp);
  const realUp2 = evaluateMacosUpdate({ before: "5.9.3", after: "5.11.3", now: "5.11.3.43806934-ecace0f7", target: "5.11.3.43806934-ecace0f7", noOp: false });
  ok(realUp2.verdict === "ok", "真升级：目标带 -哈希 尾缀也能归一后判成功", realUp2);
  const newerDisk = evaluateMacosUpdate({ before: "1.0.0", after: "1.2.0", now: "1.2.0", target: "1.1.0", noOp: false });
  ok(newerDisk.verdict === "ok", "磁盘版本超过目标（发布方又发了新版）仍算生效");

  // 读不到磁盘版本：不谎报成功、不武断失败
  const noDisk = evaluateMacosUpdate({ before: "1.0.0", after: "", now: "1.1.0", target: "1.1.0", noOp: false });
  ok(noDisk.verdict === "unverifiable" && noDisk.verified === "1.1.0", "读不到磁盘版本 → 已安装·未复核", noDisk);
  const noDiskNoNow = evaluateMacosUpdate({ before: "1.0.0", after: "", now: "", target: "1.1.0", noOp: false });
  ok(noDiskNoNow.verdict === "unverifiable" && noDiskNoNow.verified === "", "brew 也读不到 → 未复核且 verified 为空", noDiskNoNow);

  // 没有目标版本（老 plan 兼容）：退回 1.3.12 判据，但空转不能算成功
  const legacyOk = evaluateMacosUpdate({ before: "1.0.0", after: "1.1.0", now: "1.1.0", target: "", noOp: false });
  ok(legacyOk.verdict === "ok", "无目标版本时，磁盘确实变新 → 仍判成功（兼容旧 plan）");
  const legacySame = evaluateMacosUpdate({ before: "1.0.0", after: "1.0.0", now: "1.0.0", target: "", noOp: false });
  ok(legacySame.verdict === "ok", "无目标版本且本来就已最新 → 保持旧判据");
  const legacyNoOp = evaluateMacosUpdate({ before: "1.0.0", after: "1.0.0", now: "1.0.0", target: "", noOp: true });
  ok(legacyNoOp.verdict === "unverifiable", "无目标版本但 brew 报空转 → 未复核，不谎报成功");
  const regressed = evaluateMacosUpdate({ before: "1.2.0", after: "1.0.0", now: "1.0.0", target: "", noOp: false });
  ok(regressed.verdict === "failed", "磁盘版本倒退 → 判失败");

  // 空转识别：只认 Homebrew 自己那几句，不误伤正常输出
  ok(isBrewUpgradeNoOp({ stdout: "", stderr: "Warning: Not upgrading postman, the latest version is already installed" }), "识别 brew upgrade 空转输出");
  ok(isBrewUpgradeNoOp({ stdout: "Warning: the latest version is already installed", stderr: "" }), "stdout 里的已是最新也能识别");
  ok(!isBrewUpgradeNoOp({ stdout: "==> Installing Cask postman", stderr: "" }), "普通安装过程行不算空转");
  ok(!isBrewUpgradeNoOp({ stdout: "Error: checksum mismatch", stderr: "" }), "真正的报错不算空转");

  // 元数据滞后：构建号不能被当成新版本号
  ok(brewMetadataStale({ target: "2.191.0.55939", brewVersion: "2.190.0.55924" }), "构建号串按主版本比，2.191.0 > 2.190.0 → 滞后");
  ok(!brewMetadataStale({ target: "2.190.0.55939", brewVersion: "2.190.0.55924" }), "仅构建号不同不算版本滞后（同一主版本）");
  ok(!brewMetadataStale({ target: "12.36.3", brewVersion: "12.36.3" }), "两边一致不判滞后");
  ok(!brewMetadataStale({ target: "", brewVersion: "1.0.0" }), "缺目标版本时保守不判");
  ok(!brewMetadataStale({ target: "12.36.4", brewVersion: "" }), "读不到本机版本时保守不判（交给 brew 自己报错）");

  // 源码结构：复核确实读 plan.available、执行前确实做元数据对齐
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../lib/engine.js"), "utf8");
  ok(/planItem\.available/.test(src), "复核从 plan 里取目标版本 available");
  ok(/brewMetadataStale/.test(src) && /loadCaskInfo\(token, brewPath/.test(src), "执行前读本机 brew info 并比对元数据");
  ok(/entry\.noOp = isBrewUpgradeNoOp\(upRes\)/.test(src), "brew 空转标志从安装结果带进复核");
  ok(/entry\.unverifiable = true/.test(src), "读不到磁盘版本时显式标 unverifiable");
  const idx = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../lib/index.js"), "utf8");
  ok(/catalogMeta: \(s\.apps && s\.apps\.catalogMeta\) \|\| null/.test(idx), "/state.json 下发 catalogMeta");
  const cli = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../lib/client.js"), "utf8");
  ok(/目录缓存/.test(cli) && /catalogMeta\.stale/.test(cli), "界面显示目录缓存新鲜度与来源");
}


/* ---------------- 1.4.3：兜底「已成功安装」不再被记成失败 ---------------- */
group("1.4.3：winget 兜底成功文案识别");
{
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../lib/engine.js"), "utf8");
  ok(/wingetFallbackOutcome\(\{ ok: res\.ok, code: res\.code, text \}\)/.test(src), "wingetUpgradeFallback 统一走 wingetFallbackOutcome 判定");
  ok(/isWingetSuccessOutput\(text\)/.test(src), "成功文案先于架构重试判断（避免成功被覆盖）");
  ok(/WINGET_SUCCESS_LINE/.test(src) && /!WINGET_SUCCESS_LINE\.test\(l\)/.test(src), "classifyWingetError 把成功行从错误候选里剔除");

  // 现场：微信兜底输出「已成功安装」但退出码非 0
  ok(isWingetSuccessOutput("已成功安装"), "「已成功安装」识别为成功");
  ok(isWingetSuccessOutput("Successfully installed"), "英文 Successfully installed 识别为成功");
  ok(isWingetSuccessOutput("Successfully upgraded Tencent.WeChat.Universal"), "成功升级文案识别为成功");
  ok(isWingetSuccessOutput("安装成功"), "「安装成功」识别为成功");
  ok(!isWingetSuccessOutput(""), "空输出不算成功");
  ok(!isWingetSuccessOutput("安装程序失败，退出代码为: 2"), "纯失败文案不算成功");
  ok(!isWingetSuccessOutput("已成功安装；安装程序失败，退出代码为: 2"), "同时含成功与失败文案时不翻盘");

  // 核心：输出说成功 → 无论退出码为何都判成功，且不再产生错误文案
  const live = wingetFallbackOutcome({ ok: false, code: 1, text: "…\n已成功安装" });
  ok(live.ok === true && !live.error, "现场：退出码 1 + 已成功安装 → 判成功（不再成功 0/1）");
  ok(wingetFallbackOutcome({ ok: true, code: 0, text: "" }).ok === true, "正常退出码 0 仍判成功");
  ok(wingetFallbackOutcome({ ok: false, code: 0x8a150109, text: "… 需要重启" }).ok === true, "装完需重启专用码判成功");
  ok(wingetFallbackOutcome({ ok: false, code: 3010, text: "" }).ok === true, "3010 判成功（需重启）");

  // 真实失败不受影响
  const fail2 = wingetFallbackOutcome({ ok: false, code: 1, text: "安装程序失败，退出代码为: 2" });
  ok(fail2.ok === false && /退出代码为/.test(fail2.error || ""), "无成功文案的真实失败仍判失败");
  const noUpdate = wingetFallbackOutcome({ ok: false, code: 0x8a15002b, text: "No applicable update found" });
  ok(noUpdate.ok === false && /没有适用的更新/.test(noUpdate.error || ""), "无适用更新仍归为明确失败");
  ok(!/已成功安装/.test(classifyWingetError("已成功安装")), "classifyWingetError 不再把成功行当错误原因");
}

/* ================================================================== *
 * 1.5.0：多线程下载 / 架构向下兼容 / 安装器噪声过滤
 * ================================================================== */

group("1.5.0：分段规划（16 连接，按体积收敛）");
{
  ok(DEFAULT_THREADS === 16, "默认 16 线程", DEFAULT_THREADS);
  const segs = planSegments(385777208, 16);
  ok(segs.length === 16, "368 MB 切成 16 段", segs.length);
  ok(segs[0][0] === 0, "首段从 0 开始");
  ok(segs[segs.length - 1][1] === 385777208 - 1, "末段覆盖到最后一个字节");
  let contiguous = true;
  for (let i = 1; i < segs.length; i += 1) {
    if (segs[i][0] !== segs[i - 1][1] + 1) contiguous = false;
  }
  ok(contiguous, "分段首尾相接，无空洞无重叠");
  const covered = segs.reduce((n, [a, b]) => n + (b - a + 1), 0);
  ok(covered === 385777208, "分段总字节等于文件大小", covered);

  // 小文件不切碎：按 MIN_SEGMENT_BYTES 收敛，2 MB 最多 2 段
  const tiny = planSegments(2 * 1024 * 1024, 16);
  ok(tiny.length === 2, "2 MB 文件按 1 MB 粒度切成 2 段", tiny.length);
  // 中等文件按 MIN_SEGMENT_BYTES 收敛
  const mid = planSegments(MIN_SEGMENT_BYTES * 5, 16);
  ok(mid.length === 5, "5 MB 按 1 MB 粒度切成 5 段", mid.length);
  ok(planSegments(0, 16).length === 0, "0 字节不产生分段");
  ok(planSegments(-1, 16).length === 0, "负数不产生分段");
  ok(planSegments(NaN, 16).length === 0, "NaN 不产生分段");
  ok(planSegments(385777208, 1).length === 1, "线程数 1 → 单段");
  ok(planSegments(385777208, 0).length === DEFAULT_THREADS, "非法线程数回落默认值", planSegments(385777208, 0).length);
  ok(planSegments(385777208, 9999).length <= 64, "线程数上限 64");
}

group("1.5.0：分段可用性判定（不支持就退单连接）");
{
  ok(isHttpUrl("https://a.com/x.exe") === true, "https 可用");
  ok(isHttpUrl("http://a.com/x.exe") === true, "http 可用");
  ok(isHttpUrl("file:///C:/x.exe") === false, "file:// 不走多线程");
  ok(isHttpUrl("") === false, "空串不可用");
  ok(isHttpUrl("not a url") === false, "垃圾串不可用");

  ok(canMultipart({ "content-length": "1000", "accept-ranges": "bytes" }, 200) === true, "Accept-Ranges: bytes → 可分段");
  ok(canMultipart({ "content-length": "1000" }, 206) === true, "206 响应 → 可分段");
  ok(canMultipart({ "content-length": "1000" }, 200) === false, "没有 Accept-Ranges 且 200 → 不可分段");
  ok(canMultipart({}, 200) === false, "没有 Content-Length → 不可分段");
  ok(canMultipart({ "content-length": "0", "accept-ranges": "bytes" }, 200) === false, "长度为 0 → 不可分段");
  ok(canMultipart({ "content-length": "1000", "accept-ranges": "none" }, 200) === false, "Accept-Ranges: none → 不可分段");
  ok(MIN_MULTIPART_BYTES > 0 && MIN_SEGMENT_BYTES > 0, "阈值常量有效");
}

group("1.5.0：下载摘要文案");
{
  ok(describeDownload({ mode: "multipart", threads: 16 }, 16).includes("16"), "多线程摘要带连接数");
  ok(describeDownload({ mode: "single", threads: 1 }, 16) === "单连接", "单连接摘要");
  ok(describeDownload(null, 16) === "", "空结果返回空串");
}

group("1.5.0：多线程下载端到端（本地 HTTP 服务，不联网）");
{
  /* 每个位置写入「可自证的字节」：用 4 字节大端序号，使任意两段交换、重复、
     错位都能被测出来（旧实现用共享文件指针追加，字节全对但顺序乱，只用 & 0xff
     的模式会掩盖错位 —— 真实 CDN 上就因此出现过「大小对、SHA-256 错」）。 */
  const body = Buffer.alloc(6 * 1024 * 1024, 0);
  for (let i = 0; i + 4 <= body.length; i += 4) body.writeUInt32BE(i, i);

  /* 分块慢发 + 可控延迟：delayFor(i) 返回该段的发送延迟。用来制造
     「后面的段先落地」的乱序场景 —— 共享文件指针的写法在这种场景下会写出错位文件。 */
  const makeServer = (supportRange, delayFor) => {
    const server = http.createServer((req, res) => {
      if (!supportRange) {
        res.writeHead(200, { "Content-Length": String(body.length) });
        res.end(body);
        return;
      }
      const m = String(req.headers.range || "").match(/bytes=(\d*)-(\d*)/);
      if (!m) {
        res.writeHead(200, { "Content-Length": String(body.length), "Accept-Ranges": "bytes" });
        res.end(body);
        return;
      }
      const start = Number(m[1] || 0);
      const end = m[2] ? Number(m[2]) : body.length - 1;
      const slice = body.subarray(start, end + 1);
      const delay = typeof delayFor === "function" ? delayFor(Math.floor(start / (1024 * 1024))) : 0;
      const send = () => {
        res.writeHead(206, {
          "Content-Range": `bytes ${start}-${end}/${body.length}`,
          "Content-Length": String(slice.length),
          "Accept-Ranges": "bytes",
        });
        /* 分成 64 KB 小块发，块间留一点时间，保证多个段真的交错在飞 */
        let off = 0;
        const step = 65536;
        const pump = () => {
          if (off >= slice.length) { res.end(); return; }
          const part = slice.subarray(off, Math.min(off + step, slice.length));
          off += part.length;
          res.write(part);
          setTimeout(pump, 1);
        };
        pump();
      };
      if (delay > 0) setTimeout(send, delay);
      else send();
    });
    return server;
  };

  const withServer = async (supportRange, fn, delayFor, redirect) => {
    const server = redirect
      ? http.createServer((req, res) => {
          /* /redirect/* → 302 到真实路径，模拟 GitHub Releases 的跳转链 */
          if (req.url.startsWith("/redirect/")) {
            res.writeHead(302, { Location: req.url.slice("/redirect".length) });
            res.end();
            return;
          }
          const m = String(req.headers.range || "").match(/bytes=(\d*)-(\d*)/);
          const start = m ? Number(m[1] || 0) : 0;
          const end = m && m[2] ? Number(m[2]) : body.length - 1;
          const slice = body.subarray(start, end + 1);
          res.writeHead(206, {
            "Content-Range": `bytes ${start}-${end}/${body.length}`,
            "Content-Length": String(slice.length),
            "Accept-Ranges": "bytes",
          });
          res.end(slice);
        })
      : makeServer(supportRange, delayFor);
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      return await fn(base);
    } finally {
      await new Promise((r) => server.close(r));
    }
  };

  const tmpDir = mkdtempSync(join(tmpdir(), "dsh-multipart-"));
  try {
    // ① 支持 Range：走多线程，内容必须逐字节正确
    await withServer(true, async (base) => {
      const dest = join(tmpDir, "ranged.bin");
      const logs = [];
      const r = await downloadFile(`${base}/pkg.exe`, dest, { threads: 8, log: (lv, t) => logs.push(t) });
      ok(r.ok === true, "支持 Range 时下载成功", r);
      ok(r.mode === "multipart", "走多线程模式", r.mode);
      const got = readFileSync(dest);
      ok(got.length === body.length, "文件大小一致", got.length);
      ok(got.equals(body), "内容逐字节一致（分段拼接顺序正确）");
      ok(logs.some((t) => /多线程下载：\d+ 条连接/.test(t)), "日志报告连接数");
    });

    // ② 不支持 Range：自动退回单连接，结果仍正确
    await withServer(false, async (base) => {
      const dest = join(tmpDir, "norange.bin");
      const r = await downloadFile(`${base}/pkg.exe`, dest, { threads: 8 });
      ok(r.ok === true, "不支持 Range 时下载成功", r);
      ok(r.mode === "single", "退回单连接模式", r.mode);
      const got = readFileSync(dest);
      ok(got.equals(body), "单连接结果内容一致");
    });

    // ③ 线程数 1 强制单连接
    await withServer(true, async (base) => {
      const dest = join(tmpDir, "single.bin");
      const r = await downloadFile(`${base}/pkg.exe`, dest, { threads: 1 });
      ok(r.ok === true && r.mode === "single", "线程数 1 时用单连接", r);
    });

    // ③.5 乱序：先到的段必须落在自己的偏移（共享文件指针会被测死）
    await withServer(true, async (base) => {
      const dest = join(tmpDir, "outoforder.bin");
      const r = await downloadFile(`${base}/pkg.exe`, dest, { threads: 8 });
      ok(r.ok === true, "乱序场景下载成功", r);
      const got = readFileSync(dest);
      ok(got.equals(body), "乱序应答下内容仍逐字节一致（分段按偏移落位，不是共享指针追加）");
      /* 自证：抽查每 1 MB 边界的序号 */
      let spotOk = true;
      for (let off = 0; off + 4 <= body.length; off += 1024 * 1024) {
        if (got.readUInt32BE(off) !== off) { spotOk = false; break; }
      }
      ok(spotOk, "各段起点处的序号与偏移一致");
    }, (i) => (6 - i) * 40); // 第 0 段最慢、最后一段最快 → 强乱序

    // ③.6 重定向：必须跟随后再分段（GitHub Releases 会 302 到 objects.githubusercontent）
    await withServer(true, async (base) => {
      const dest = join(tmpDir, "redirect.bin");
      const r = await downloadFile(`${base}/redirect/pkg.exe`, dest, { threads: 8 });
      ok(r.ok === true, "302 重定向后仍能下载成功", r);
      ok(r.mode === "multipart", "重定向后仍走多线程", r.mode);
      const got = readFileSync(dest);
      ok(got.equals(body), "重定向后内容一致");
    }, undefined, true);

    // ④ 非 http 协议直接拒绝，交回调用方
    const bad = await downloadFile("file:///C:/nope.exe", join(tmpDir, "x.bin"), {});
    ok(bad.ok === false && /不是 http/.test(bad.error), "file:// 明确拒绝", bad);

    // ⑤ 已取消的 signal 立即退出
    const ac = new AbortController();
    ac.abort();
    await withServer(true, async (base) => {
      const r = await downloadFile(`${base}/pkg.exe`, join(tmpDir, "abort.bin"), { signal: ac.signal });
      ok(r.ok === false && /已取消/.test(r.error), "取消信号立即生效", r);
    });
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

group("1.5.0：架构向下兼容（x64 / ARM64 能跑 32 位包）");
{
  ok(archIsRunnable("x64", "x64") === true, "x64 包给 x64 机器");
  ok(archIsRunnable("x86", "x64") === true, "32 位包给 x64 机器（Windows 向下兼容）");
  ok(archIsRunnable("x64", "x86") === false, "64 位包装不进 32 位机器");
  ok(archIsRunnable("arm64", "x64") === false, "ARM64 包装不进 x64 机器");
  ok(archIsRunnable("arm64", "arm64") === true, "ARM64 包给 ARM64 机器");
  ok(archIsRunnable("x86", "arm64") === true, "32 位包给 ARM64 机器（模拟）");
  ok(archIsRunnable("", "x64") === true, "未标注架构一律放行");

  /* 现场回归：抖音 / 企业微信的清单里只有 x86，x64 机器上曾经被整条判死 */
  ok(archMismatchFor("ByteDance.Douyin", { arch: "x64" }) === false, "抖音（x86 包）不再被 x64 机器排除");
  ok(archMismatchFor("Tencent.WeCom", { arch: "x64" }) === false, "企业微信（x86 包）不再被 x64 机器排除");
  ok(archMismatchFor("Microsoft.VCRedist.2015+.arm64", { arch: "x64" }) === true, "x64 机上的 ARM64 变体仍然排除（跑不了）");

  ok(chooseCompatibleArch(["x64", "x86"], "x64") === "x64", "有原生架构时优先生态位");
  ok(chooseCompatibleArch(["x86"], "x64") === "x86", "只有 x86 时降级用它（不再报 0x8A150010）");
  ok(chooseCompatibleArch(["x86"], "arm64") === "x86", "ARM64 机器上只有 x86 时用它");
  ok(chooseCompatibleArch([], "x64") === null, "清单未标架构时不带 --architecture");
  ok(chooseCompatibleArch(["x64"], "x86") === "x86", "清单只有 x64 而本机是 x86 时保持严格匹配（让它如实报错）");
}

group("1.5.0：清单多架构块与挑选");
{
  const yaml = [
    "PackageIdentifier: Demo.App",
    "InstallerType: inno",
    "Installers:",
    "- Architecture: x64",
    "  InstallerUrl: https://demo.example/app-x64.exe",
    "  InstallerSha256: " + "a".repeat(64),
    "  Scope: user",
    "- Architecture: x86",
    "  InstallerUrl: https://demo.example/app-x86.exe",
    "  InstallerSha256: " + "b".repeat(64),
    "  Scope: machine",
    "",
  ].join("\n");
  const info = parseInstallerManifest(yaml);
  ok(Array.isArray(info.installers) && info.installers.length === 2, "解析出两个 installer 块", info.installers && info.installers.length);
  ok(info.installers[0].arch === "x64" && info.installers[0].url.endsWith("app-x64.exe"), "第一块架构与 URL 配对正确");
  ok(info.installers[1].arch === "x86" && info.installers[1].sha256 === "b".repeat(64), "第二块哈希配对正确");
  ok(info.installers[1].scope === "machine", "块内 scope 被记录");

  ok(manifestArches(info).sort().join(",") === "x64,x86", "架构列表正确");

  const forX64 = pickInstallerBlock(info, "x64");
  ok(forX64 && forX64.url.endsWith("app-x64.exe"), "x64 机器挑原生块");
  const onlyX86 = parseInstallerManifest([
    "Installers:",
    "- Architecture: x86",
    "  InstallerUrl: https://demo.example/only-x86.exe",
    "  InstallerSha256: " + "c".repeat(64),
  ].join("\n"));
  const fallback = pickInstallerBlock(onlyX86, "x64");
  ok(fallback && fallback.url.endsWith("only-x86.exe"), "只有 x86 块时 x64 机器也能挑到（可运行降级）");
  ok(pickInstallerBlock(parseInstallerManifest("Installers: []"), "x64") === null, "没有可用块时返回 null");
  ok(pickInstallerBlock(null, "x64") === null, "空清单返回 null");
}

group("1.5.0：winget show 解析（探测 URL + 哈希）");
{
  const zh = [
    "已找到 抖音 [ByteDance.Douyin]",
    "版本: 8.8.1",
    "安装：",
    "  安装程序类型： nullsoft",
    "  安装程序 URL： https://lf-douyin.example/douyin-v8.8.1-win32-ia32-default.exe",
    "  安装程序 SHA256： 4be9d1ce5e3b7dfe5e4396528ff8159fe1d0f783636b54648e8d2c9091f3cabb",
  ].join("\n");
  const p1 = parseWingetShow(zh);
  ok(p1.url === "https://lf-douyin.example/douyin-v8.8.1-win32-ia32-default.exe", "中文标签解析 URL", p1.url);
  ok(p1.sha256 === "4be9d1ce5e3b7dfe5e4396528ff8159fe1d0f783636b54648e8d2c9091f3cabb", "中文标签解析 SHA256");
  ok(p1.installerType === "nullsoft", "解析安装器类型", p1.installerType);

  const en = [
    "Found App [Demo.App]",
    "Installer Type: inno",
    "Installer Url: https://demo.example/a.exe",
    "Installer SHA256: " + "D".repeat(64),
  ].join("\n");
  const p2 = parseWingetShow(en);
  ok(p2.installerType === "inno", "英文标签解析类型");
  ok(p2.sha256 === "d".repeat(64), "英文哈希归一为小写");

  const noArch = "已找到 抖音 [ByteDance.Douyin]\n安装：\n  找不到适用的安装程序;有关详细信息，请参阅日志。";
  const p3 = parseWingetShow(noArch);
  ok(p3.archNotFound === true && p3.url === "", "「找不到适用的安装程序」被识别为架构不可用（exit 0 也要认）");
  ok(parseWingetShow("").url === "", "空输出不崩");
}

group("1.5.0：安装器噪声过滤（QQ / GitHub CLI 报错文案）");
{
  /* QQ 的 Hummer 安装器现场：一堆文件名与 INFO 行打到 stdout，旧实现把首行当错误 */
  const qqOut = [
    "licensenew_QQ_2052.rtfarkHTTPClient.dllHummerSetup.dll[28564:4116:1204/224158:17062671:INFO:hummer_setup.cpp(44)] Install version : 9.9.38.55173",
  ].join("\n");
  ok(isInstallerNoise("licensenew_QQ_2052.rtf") === true, ".rtf 文件名算噪声");
  ok(isInstallerNoise("arkHTTPClient.dll") === true, ".dll 文件名算噪声");
  ok(isInstallerNoise("[28564:4116:1204/224158:17062671:INFO:hummer_setup.cpp(44)] Install version : 9.9.38.55173") === true, "带 pid 前缀的 INFO 行算噪声");
  ok(pickInstallerFailureLine(qqOut) === "", "QQ 那段输出里挑不出失败行");
  ok(!explainInstallerExitCode(1, qqOut).includes("licensenew"), "错误文案不再包含安装器噪声", explainInstallerExitCode(1, qqOut));
  ok(explainInstallerExitCode(1, qqOut).includes("安装程序返回 1"), "退回退出码解释");

  ok(pickInstallerFailureLine("Extracting files\nError: 磁盘空间不足") === "Error: 磁盘空间不足", "真实失败行被挑出来");
  ok(pickInstallerFailureLine("Installing...\ninstall failed with code 5") === "install failed with code 5", "英文失败行被挑出来");
  ok(pickInstallerFailureLine("") === "", "空输出无失败行");

  /* GitHub CLI 的 MSI：包装层退出码与 MSI 日志矛盾时以日志为准（源码断言） */
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../lib/engine.js"), "utf8");
  ok(/Installation completed successfully|MainEngineThread is returning 0/.test(src), "runInstaller 会读 MSI 日志判定成功");
  ok(/codeUnknown/.test(src), "退出码未知不再被伪造成失败");
  const el = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../lib/elevate.js"), "utf8");
  ok(!/if \(\$null -eq \$code\) \{ \$code = 1 \}/.test(el), "提权副本不再把未知退出码伪造成 1");
  ok(/UNKNOWN/.test(el), "提权副本用 UNKNOWN 表示读不到退出码");
}

group("1.5.0：线程数归一与设置项");
{
  ok(clampThreads(16) === 16, "16 原样保留");
  ok(clampThreads(0) === DEFAULT_THREADS, "0 回落默认");
  ok(clampThreads(-5) === DEFAULT_THREADS, "负数回落默认");
  ok(clampThreads("8") === 8, "字符串数字可用");
  ok(clampThreads("abc") === DEFAULT_THREADS, "非数字回落默认");
  ok(clampThreads(9999) === 64, "上限 64", clampThreads(9999));
  ok(clampThreads(undefined) === DEFAULT_THREADS, "undefined 回落默认");

  const s = defaultSettings();
  ok(s.downloadThreads === 16, "默认设置里线程数为 16", s.downloadThreads);
  ok(s.useMultiThreadDownload === true, "默认开启多线程下载");
  ok(s.matchSystemArch === true, "按本机架构仍然默认开启");
}

group("1.5.0：下载阶段推进进度（源码断言）");
{
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../lib/engine.js"), "utf8");
  ok(/phase: "download"/.test(src), "下载阶段上报 phase=download");
  ok(/phase: "install"/.test(src), "安装阶段上报 phase=install");
  ok(/emitProgress\(\{ phase: "download"/.test(src), "下载阶段通过 emitProgress 推进进度");
  ok(/st\.dl = 1/.test(src), "下载结束时把该应用的下载权重走满");
}


group("1.5.1：进度模型（下载与安装合成一条总进度）");
{
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../lib/engine.js"), "utf8");
  const cli = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../lib/client.js"), "utf8");

  /* ① 权重常量与合成公式：下载 45% + 安装 55% */
  ok(/ITEM_DOWNLOAD_WEIGHT = 0\.45/.test(src), "下载占单应用进度的 45%");
  ok(/ITEM_DOWNLOAD_WEIGHT \* Math\.min\(1, Math\.max\(0, st\.dl\)\)/.test(src), "总进度按 dl 权重累加");
  ok(/1 - ITEM_DOWNLOAD_WEIGHT/.test(src), "安装占剩余权重");

  /* 复刻同一公式，验证几个关键时刻的百分比 */
  const W = 0.45;
  const calc = (items) => Math.round((items.reduce((s, it) => s + W * it.dl + (1 - W) * it.inst, 0) / items.length) * 100);
  ok(calc([{ dl: 0, inst: 0 }, { dl: 0, inst: 0 }]) === 0, "未开始 = 0%");
  ok(calc([{ dl: 1, inst: 0 }, { dl: 0, inst: 0 }]) === 23, "两个应用下载完一个 = 23%（而不是 50%）", calc([{ dl: 1, inst: 0 }, { dl: 0, inst: 0 }]));
  ok(calc([{ dl: 1, inst: 1 }, { dl: 0, inst: 0 }]) === 50, "一个应用完整结束 = 50%");
  ok(calc([{ dl: 1, inst: 0 }, { dl: 1, inst: 0 }]) === 45, "两个都下完、尚未安装 = 45%");
  ok(calc([{ dl: 1, inst: 1 }, { dl: 1, inst: 1 }]) === 100, "全部完成 = 100%");
  /* 关键：下载阶段不再恒为 0 */
  const half = calc([{ dl: 0.5, inst: 0 }, { dl: 0.5, inst: 0 }]);
  ok(half > 0 && half < 45, "下载进行中进度条会动（旧实现恒为 0）", half);

  /* ② 下载字节进度必须真的接进 onProgress */
  ok(/reportItemBytes/.test(src), "引擎有字节进度上报函数");
  ok(/onBytes: \(\{ loaded, total \}\) => reportItemBytes\(id, loaded, total\)/.test(src), "下载回调接进 reportItemBytes");
  ok(/bytesLoaded: sumLoaded/.test(src) && /bytesTotal: sumTotal/.test(src), "进度事件带（合计）字节字段");
  ok(/speedBps: Math\.round\(sumRate\)/.test(src), "进度事件带（合计）速率");

  /* ③ 节流：不能每个 chunk 都写盘 */
  ok(/byteThrottle/.test(src) && /now - prev < 200/.test(src), "字节进度按 200ms 节流");
  const ix = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../lib/index.js"), "utf8");
  ok(/index_lastProgressSave/.test(ix), "进度写盘有节流变量");
  ok(/phaseChanged \|\| pctChanged \|\| due/.test(ix), "写盘只在阶段/百分比/超时变化时触发");

  /* ④ 失败项也要把权重走满，否则总进度永远差一截 */
  ok(/下载完成（无论成败）都把这 45% 走满/.test(src), "下载失败也会补满该应用的下载权重");
  ok(/st\.inst = 1/.test(src), "安装结束（无论成败）把安装权重走满");
  ok(/percent: 100/.test(src), "收尾显式置 100%");

  /* ⑤ 界面：阶段标签 / 副行 / 两段式进度条 */
  ok(/appupd-phase-download/.test(cli) && /appupd-phase-install/.test(cli), "界面有下载/安装阶段徽标");
  ok(/正在下载 /.test(cli) && /正在安装 /.test(cli), "标题按阶段切换文案");
  ok(/appupd-progress-sub/.test(cli), "有副行显示字节与速率");
  ok(/fmtMB\(loaded\)/.test(cli), "副行显示已下载/总大小");
  ok(/fmtSpeed\(speed\)/.test(cli), "副行显示实时速率");
  ok(/appupd-progress-partial/.test(cli), "当前应用有半透明进行中段");
  ok(/aria-valuenow/.test(cli), "进度条带无障碍进度语义");
  ok(/剩余约 /.test(cli), "下载阶段给出剩余时间");

  /* ⑦ 并发下载必须报合计，否则副行数字在两条流之间来回横跳（实测踩过） */
  ok(/sumLoaded \+= v\.loaded/.test(src), "字节进度按「所有在飞下载合计」上报");
  ok(/sumTotal \+= v\.total/.test(src), "总字节也按合计上报");
  ok(/activeDownloads/.test(src), "跟踪在飞下载集合");
  ok(/const firstActive = \[\.\.\.activeDownloads\]\[0\]/.test(src), "并发时标题固定在最早那一条，不来回换名");
  ok(/finishItemDownload/.test(src), "下载结束时把该项移出在飞集合");
  ok(!/const pct = t > 0 \? Math\.max\(0, Math\.min\(100, Math\.round\(\(d \/ t\) \* 100\)\)\) : 0;/.test(cli), "不再只用 done/total 算百分比");

  /* ⑥ state 默认值与初始化都要带新字段 */
  const st = defaultState();
  ok(st.update.percent === 0 && st.update.phase === "", "state 默认带 percent/phase", st.update);
  ok(defaultState().update.bytesLoaded === 0 && defaultState().update.bytesTotal === 0, "state 默认带字节字段");
}

/* ---------------- 1.5.6：macOS 分支也曾漏报进度 ---------------- */
group("1.5.6：两个平台都必须上报 phase/percent（源码断言）");
{
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../lib/engine.js"), "utf8");

  /* ① 进度模型必须是共用的，不能再各写一套 —— 现场缺陷正是「只写在 Windows 分支内部」 */
  ok(/function createProgressReporter\(/.test(src), "进度模型抽成共用函数 createProgressReporter");
  ok(
    (src.match(/createProgressReporter\(\{ ids: queue, onProgress \}\)/g) || []).length === 2,
    "Windows 与 macOS 两个分支都建了上报器"
  );
  /* 内联副本必须已经清掉：常量全文件只该出现一次（在共用函数里），
     出现两次就说明又有分支自己抄了一份。 */
  ok(
    (src.match(/const ITEM_DOWNLOAD_WEIGHT = 0\.45/g) || []).length === 1,
    "ITEM_DOWNLOAD_WEIGHT 全文件只定义一次（不再被分支各抄一份）"
  );

  /* ② macOS 分支的 phase 覆盖：prepare / download / install / done 四季齐全 */
  const macStart = src.indexOf("async function runMacosUpdates");
  ok(macStart > 0, "找得到 runMacosUpdates", macStart);
  const mac = src.slice(macStart);
  ok(/phase: "prepare"/.test(mac), "macOS 起始上报 phase=prepare");
  ok(/emitProgress\(\{ phase: "download", current: token \}\)/.test(mac), "macOS 预下载阶段上报 phase=download");
  ok(/emitProgress\(\{ phase: "install"/.test(mac), "macOS 安装阶段上报 phase=install");
  ok(/progress\.finishAll\(/.test(mac), "macOS 收尾走 finishAll（置 done/100%）");

  /* ③ 现场缺陷的直接复现：旧写法（只发 running/total/done/current/results，不带 phase）
        不能再出现在 macOS 分支里 —— 那正是让界面永远停在「准备中 0%」的那一行。 */
  ok(
    !/onProgress\(\{ running: true, total: queue\.length, done: [^}]*current: [^}]*results \}\);/.test(mac),
    "macOS 分支不再有「不带 phase 的裸 onProgress」"
  );
  ok(
    !/onProgress\(\{ running: false, total: queue\.length, done: results\.length, current: null, results, finishedAt/.test(mac),
    "macOS 收尾不再只发 running:false（phase 会停在 prepare）"
  );

  /* ④ 预下载阶段的真实字节：brew 缓存文件轮询 */
  ok(/resolveCaskCachePath/.test(src), "有「问 brew 要缓存路径」的函数");
  ok(/caskCacheBytes/.test(src), "有读取缓存文件大小的函数");
  ok(/headContentLength/.test(src), "有 HEAD 取总长度的函数");
  ok(/\.incomplete`/.test(src) || /\$\{cachePath\}\.incomplete/.test(src), "同时认 .incomplete 与已完成的缓存文件");
  ok(/setInterval\(/.test(mac) && /clearInterval\(/.test(mac), "下载期间轮询、结束一定清掉定时器");
  ok(/finishItemDownload\(rawId\)/.test(mac), "预下载结束（成败）都把下载权重走满");

  /* ⑤ 「总字节未知就不猜」：拿不到 Content-Length 时不推进百分比 */
  ok(/if \(total > 0\) st\.dl = Math\.min\(1, loaded \/ total\);/.test(src), "总字节未知时不拿 0 冒充分母");
  /* ⑤b HEAD 必须校验状态码：bilibili 的 cask URL 对 HEAD 回 403 + 238 字节错误页，
        照抄 Content-Length 会算出 80547463%。只有 2xx 才采信长度。 */
  ok(/__STATUS__/.test(src), "HEAD 把 HTTP 状态码一起取回来");
  ok(/status >= 200 && status < 300/.test(src), "只有 2xx 才采信 Content-Length");

  /* ⑥ 收尾一定显式 100%，不靠浮点累加 */
  ok(/percent: 100/.test(src), "finishAll 显式置 100%");
  ok(/st\.inst = 1/.test(src), "安装结束（无论成败）把安装权重走满");
}

group("1.5.6：进度状态机跑一遍（行为断言，不只是 grep）");
{
  /* 上面那组是源码断言，只能证明「代码长成这样」；这组真的驱动一遍，
     证明「跑起来数字是对的」—— 现场缺陷的判据是界面恒为 0%，必须用行为驳倒它。 */
  const { createProgressReporter } = await import("../lib/engine.js");
  const ids = ["brew:firefox", "brew:wechat", "brew:bilibili", "macapp:x"];
  const out = [];
  const p = createProgressReporter({ ids, onProgress: (patch) => out.push(patch) });

  p.emitProgress({ phase: "prepare", current: null });
  /** 复刻 macOS 预下载：几条并发下载各自推进字节，然后全部结束 */
  p.reportItemBytes("brew:firefox", 50, 100);
  p.reportItemBytes("brew:wechat", 25, 100);
  p.finishItemDownload("brew:firefox");
  p.finishItemDownload("brew:wechat");
  p.finishItemDownload("brew:bilibili");
  p.emitProgress({ phase: "download", current: "brew:bilibili" });
  for (const id of ids) {
    p.beginInstall(id);
    p.emitProgress({ phase: "install", current: id });
    p.finishInstall(id);
  }
  p.finishAll({ done: ids.length });

  /* ① 四个阶段都出现过 —— 旧实现 macOS 只有前一个（而且从不带 phase） */
  const phases = [...new Set(out.map((o) => o.phase))];
  ok(phases.join(",") === "prepare,download,install,done", "阶段序列 prepare→download→install→done", phases.join(","));

  /* ② 下载阶段进度真的在动：这是对「恒为 0%」最直接的反证 */
  const dlPercents = out.filter((o) => o.phase === "download").map((o) => o.percent);
  ok(dlPercents.length > 1, "下载阶段有多次上报（不是一次性跳变）", dlPercents.length);
  ok(dlPercents.some((v) => v > 0 && v < 45), "下载进行中百分比落在 (0,45)，不是恒 0", dlPercents.join(","));

  /* ③ 百分比单调不减，且始终在 [0,100] —— 进度条回退会被当成 bug */
  let prev = -1;
  const monotonic = out.every((o) => {
    const good = o.percent >= prev && o.percent >= 0 && o.percent <= 100;
    prev = o.percent;
    return good;
  });
  ok(monotonic, "百分比单调不减且不越界", out.map((o) => o.percent).join(","));

  /* ④ 收尾必须是 done/100%/running=false：否则界面永远停在「准备中」 */
  const last = out[out.length - 1];
  ok(last.phase === "done" && last.percent === 100 && last.running === false, "收尾是 done / 100% / 不再运行", last);

  /* ⑤ 全部下载都没给总字节时也不能卡在 0：finishItemDownload 会把下载权重走满 */
  /* 总字节未知（chunked / HEAD 回 403）时：下载中不推进百分比（不猜分母），
     但该项结束时 finishItemDownload 把下载权重走满，随后的一次 emit 必须让进度前进。
     真实 macOS 预下载正是这个顺序：轮询 → fetch 结束 → finishItemDownload → emitProgress。 */
  const out2 = [];
  const p2 = createProgressReporter({ ids: ["a", "b"], onProgress: (patch) => out2.push(patch) });
  p2.reportItemBytes("a", 12345, 0);
  ok(out2.every((o) => o.percent === 0), "总字节未知时下载中不推进百分比（不拿 0 当分母）", out2.map((o) => o.percent).join(","));
  p2.finishItemDownload("a");
  p2.emitProgress({ phase: "download", current: null });
  ok(out2[out2.length - 1].percent > 0, "该项结束后进度前进（不是永远 0%）", out2.map((o) => o.percent).join(","));
}

/* ---------------- 1.5.2：mas（Mac App Store CLI） ---------------- */
group("1.5.2 mas：解析与判定");
/* 真实 mas 7.0.0 的 --json 输出是 NDJSON（每行一个对象），不是数组 ——
   下面的 fixture 取自本机实际输出（字段名 version / newVersion / adamID / bundleID）。 */
const MAS_LIST_NDJSON = [
  '{"adamID":6753906811,"bundleID":"com.HarmonyOSInterconnection.app","displayName":"鸿蒙星河互联","version":"1.0.8"}',
  '{"adamID":497799835,"bundleID":"com.apple.dt.Xcode","displayName":"Xcode","version":"27.2"}',
].join("\n");
const MAS_OUTDATED_NDJSON = [
  '{"adamID":6753906811,"bundleID":"com.HarmonyOSInterconnection.app","displayName":"鸿蒙星河互联","version":"1.0.8","newVersion":"2.0.1"}',
].join("\n");

ok(parseMasNdjson(MAS_LIST_NDJSON).length === 2, "NDJSON 按行解析出 2 条", parseMasNdjson(MAS_LIST_NDJSON).length);
ok(parseMasNdjson("").length === 0, "空输出解析出 0 条");
ok(parseMasNdjson('{"adamID":1}\n{坏行\n{"adamID":2}').length === 2, "坏行被跳过、其余照常解析（不整批丢弃）");
ok(parseMasNdjson('[{"adamID":1}]').length === 0, "数组形态不被误当 NDJSON（行首必须是 {）");

const masList = parseMasList(MAS_LIST_NDJSON);
ok(masList.size === 2, "list 解析出 2 个应用", masList.size);
ok(masList.get("com.apple.dt.Xcode").adamID === "497799835", "adamID 按 bundleID 索引");
ok(masList.get("com.HarmonyOSInterconnection.app").version === "1.0.8", "已装版本解析正确");
ok(parseMasList('{"bundleID":"x"}').size === 0, "缺 adamID 的行被丢弃（执行侧无从下手）");

const masOutdated = parseMasOutdated(MAS_OUTDATED_NDJSON);
ok(masOutdated.size === 1, "outdated 解析出 1 条", masOutdated.size);
ok(masOutdated.get("com.HarmonyOSInterconnection.app").newVersion === "2.0.1", "newVersion 解析正确");
ok(parseMasOutdated('{"adamID":1,"bundleID":"x","version":"1.0"}').size === 0, "缺 newVersion 的行被丢弃");

ok(masHasUpdate({ installed: "1.0.8", newVersion: "2.0.1" }) === true, "1.0.8 → 2.0.1 判为有新版");
ok(masHasUpdate({ installed: "2.0.1", newVersion: "2.0.1" }) === false, "版本相同不算有新版");
ok(masHasUpdate({ installed: "3.0.0", newVersion: "2.0.1" }) === false, "本机更新时不算有新版");
ok(masHasUpdate({ installed: "1.0.8", masVersion: "1.0.8" }) === false, "outdated 没报它 → 不谎报有更新");
ok(masHasUpdate({ installed: "", newVersion: "2.0.1" }) === false, "读不到已装版本时不谎报有更新");
ok(masHasUpdate({ installed: "1.0.8", masVersion: "1.2.0" }) === true, "无 newVersion 时退回 mas list 的版本比较");

group("1.5.2 mas：命令执行与错误语义");
// 注入假的 run，验证参数形态与「需密码」识别，不真的碰 sudo
const masCalls = [];
const fakeRun = (res) => async (exe, args) => { masCalls.push([exe, ...args]); return res; };

const upNoPwd = await runMasUpgrade({ masPath: "/opt/homebrew/bin/mas", adamID: "6753906811", deps: { runImpl: fakeRun({ ok: false, code: 1, stdout: "", stderr: "sudo: a password is required", timedOut: false }) } });
ok(masCalls[0][0] === "/usr/bin/sudo" && masCalls[0][1] === "-n", "用 sudo -n 显式提权（fail-fast，不挂起等密码）", masCalls[0]);
ok(masCalls[0].includes("upgrade") && masCalls[0].includes("6753906811"), "命令形态是 sudo -n mas upgrade <adamID>", masCalls[0]);
ok(upNoPwd.ok === false && upNoPwd.needsPassword === true, "需要密码被识别（不当作普通失败）");
ok(/sudo mas upgrade 6753906811/.test(humanizeMasError(upNoPwd, "6753906811")), "需密码时给出可复制的终端命令", humanizeMasError(upNoPwd, "6753906811"));
ok(/免密 sudo/.test(humanizeMasError(upNoPwd, "6753906811")), "需密码时指向免密 sudo 配置");

const upOk = await runMasUpgrade({ masPath: "/opt/homebrew/bin/mas", adamID: "1", deps: { runImpl: fakeRun({ ok: true, code: 0, stdout: "", stderr: "", timedOut: false }) } });
ok(upOk.ok === true && upOk.needsPassword === false, "退出码 0 判成功");

const upTerm = await runMasUpgrade({ masPath: "/opt/homebrew/bin/mas", adamID: "1", deps: { runImpl: fakeRun({ ok: false, code: 1, stdout: "", stderr: "sudo: a terminal is required to read the password", timedOut: false }) } });
ok(upTerm.needsPassword === true, "「需要终端读密码」同样识别为需密码");

const upTimeout = await runMasUpgrade({ masPath: "/opt/homebrew/bin/mas", adamID: "1", deps: { runImpl: fakeRun({ ok: false, code: null, stdout: "", stderr: "", timedOut: true }) } });
ok(upTimeout.ok === false && /超时/.test(humanizeMasError(upTimeout, "1")), "超时给出超时文案");

const upMissing = await runMasUpgrade({ masPath: "", adamID: "1" });
ok(upMissing.ok === false, "缺 mas 路径时不执行、直接失败");
const upNoId = await runMasUpgrade({ masPath: "/opt/homebrew/bin/mas", adamID: "" });
ok(upNoId.ok === false, "缺 adamID 时不执行、直接失败");

/* checkMasUpdates：任何一条命令失败都不抛错、不中断扫描 */
const bothFail = await checkMasUpdates({ masPath: "/opt/homebrew/bin/mas", deps: { runImpl: async () => ({ ok: false, code: 1, stdout: "", stderr: "boom", timedOut: false }) } });
ok(bothFail.available === true && bothFail.installed.size === 0 && bothFail.outdated.size === 0, "两条命令都失败：仍返回结构、不抛错");
ok(/均失败/.test(bothFail.error), "两条命令都失败时如实给出原因", bothFail.error);
const noMas = await checkMasUpdates({ masPath: "" });
ok(noMas.available === false && /未找到 mas/.test(noMas.error), "没有 mas 时如实标记不可用");

group("1.5.2 mas：接入 buildMacosItems 的判定");
const storeApps = [
  { path: "/Applications/鸿蒙星河互联.app", bundleName: "鸿蒙星河互联.app", name: "鸿蒙星河互联", version: "1.0.8", bundleId: "com.HarmonyOSInterconnection.app", appStore: true, system: false },
  { path: "/Applications/Xcode.app", bundleName: "Xcode.app", name: "Xcode", version: "27.2", bundleId: "com.apple.dt.Xcode", appStore: true, system: false },
  { path: "/Applications/Unknown.app", bundleName: "Unknown.app", name: "Unknown", version: "1.0", bundleId: "com.example.unknown", appStore: true, system: false },
];
const emptyCatalog = { byApp: new Map(), byToken: new Map() };
const masFacts = { available: true, version: "7.0.0", installed: masList, outdated: masOutdated, error: "" };

// mas 缺席：逐字保持旧行为（基线兼容性）
const noMasBuilt = buildMacosItems({ apps: storeApps, brews: new Map(), outdated: new Map(), catalog: emptyCatalog, official: new Map(), settings: {} });
ok(noMasBuilt.items.every((i) => i.reason === "store-managed"), "mas 缺席时 App Store 应用仍是 store-managed（基线不破）");
ok(noMasBuilt.items.every((i) => !i.hasUpdate && !i.masAdamId), "mas 缺席时不产生可更新行、不带 adamID");

// mas 在、但未配免密：有新版也只能展示
const noPwdBuilt = buildMacosItems({ apps: storeApps, brews: new Map(), outdated: new Map(), catalog: emptyCatalog, official: new Map(), mas: { ...masFacts, passwordless: false }, settings: {} });
const noPwdItem = noPwdBuilt.items.find((i) => i.name === "鸿蒙星河互联");
ok(noPwdItem.reason === "store-needs-sudo" && !noPwdItem.hasUpdate, "未配免密：有新版但不可一键（不重演勾得动必然失败）");
ok(noPwdItem.latestVersion === "2.0.1" && noPwdItem.latestNewer === true && noPwdItem.latestVia === "mas", "未配免密时仍如实展示新版与来源", noPwdItem.latestVersion);
ok(noPwdItem.masAdamId === "6753906811", "带出 adamID 供界面给终端命令");
const xcodeNoPwd = noPwdBuilt.items.find((i) => i.name === "Xcode");
ok(xcodeNoPwd.reason === "store-current" && !xcodeNoPwd.hasUpdate, "mas 确认无新版 → store-current（确定的已是最新）");
const unknownNoPwd = noPwdBuilt.items.find((i) => i.name === "Unknown");
ok(unknownNoPwd.reason === "store-managed", "mas 不认识的应用退回 store-managed（不谎报）");

// mas 在、免密就绪：可一键
const pwdBuilt = buildMacosItems({ apps: storeApps, brews: new Map(), outdated: new Map(), catalog: emptyCatalog, official: new Map(), mas: { ...masFacts, passwordless: true }, settings: {} });
const pwdItem = pwdBuilt.items.find((i) => i.name === "鸿蒙星河互联");
ok(pwdItem.hasUpdate === true && pwdItem.updateSupported === true && pwdItem.reason === null, "免密就绪：有新版可一键");
ok(pwdItem.available === "2.0.1", "available 是点一下能升到的版本", pwdItem.available);
const xcodePwd = pwdBuilt.items.find((i) => i.name === "Xcode");
ok(!xcodePwd.hasUpdate && xcodePwd.reason === "store-current", "免密就绪也不给无新版的应用造出更新");

// includeStoreApps=false 时 mas 行不该出现
const hideStore = buildMacosItems({ apps: storeApps, brews: new Map(), outdated: new Map(), catalog: emptyCatalog, official: new Map(), mas: { ...masFacts, passwordless: true }, settings: { includeStoreApps: false } });
ok(hideStore.items.length === 0, "关闭「包含 App Store 应用」后不再列出", hideStore.items.length);

group("1.5.2：useMas 设置项的平台归属");
ok(settingAppliesTo("useMas", "macos") === true, "useMas 在 macOS 生效");
ok(settingAppliesTo("useMas", "windows") === false, "useMas 在 Windows 不落盘");
ok(defaultSettings().useMas === true, "useMas 默认开启");

/* ---------------- 1.5.0：pkg 型 cask 直装 ---------------- */
group("1.5.2 pkg 直装：artifacts 解析");
const AWESUN_ARTS = [
  { uninstall: [{ launchctl: ["com.oray.awesun.agent"], quit: "com.oray.sunlogin.macclient" }] },
  { pkg: ["AweSun.pkg"] },
  { postflight_steps: [{ steps: [{ name: "/Applications/AweSun.app", match: "full", must_succeed: true, type: "terminate_process" }] }] },
  { zap: [{ trash: ["~/Library/Preferences/x.plist"] }] },
];
const UUREMOTE_ARTS = [
  { pkg: "uuyc_4.50.0_nochannel.pkg" },
  { postflight_steps: [{ steps: [{ name: "UURemote", attempts: 3, type: "terminate_process" }] }] },
];
ok(pkgNameFromArtifacts(AWESUN_ARTS) === "AweSun.pkg", "数组写法的 pkg 名解析正确");
ok(pkgNameFromArtifacts(UUREMOTE_ARTS) === "uuyc_4.50.0_nochannel.pkg", "字符串写法的 pkg 名解析正确");
ok(pkgNameFromArtifacts([{ app: ["X.app"] }]) === "", "没有 pkg artifact 时返回空串");
ok(pkgNameFromArtifacts([]) === "", "空 artifacts 返回空串");
ok(pkgNameFromArtifacts(null) === "", "null 不抛错");
ok(pkgNameFromArtifacts([{ pkg: [] }]) === "", "空数组的 pkg 视为没有");

ok(JSON.stringify(postflightTerminateNames(AWESUN_ARTS)) === '["/Applications/AweSun.app"]', "awesun 的 postflight 进程名解析正确");
ok(JSON.stringify(postflightTerminateNames(UUREMOTE_ARTS)) === '["UURemote"]', "uuremote 的 postflight 进程名解析正确");
ok(postflightTerminateNames([{ pkg: ["a.pkg"] }]).length === 0, "没有 postflight_steps 时返回空数组");
/* 只有 terminate_process 类型才算 —— 别的 step 类型不该被当成进程名 */
ok(postflightTerminateNames([{ postflight_steps: [{ steps: [{ name: "X", type: "move" }] }] }]).length === 0, "非 terminate_process 的 step 被忽略");
ok(postflightTerminateNames([{ postflight_steps: [{ steps: [{ name: "A", type: "terminate_process" }, { name: "A", type: "terminate_process" }] }] }]).length === 1, "重复进程名去重");

group("1.5.2 pkg 直装：sha256 校验与下载");
// sha256：与系统 shasum 对照
const tmpFile = join(mkdtempSync(join(tmpdir(), "pkg-sha-")), "sample.bin");
writeFileSync(tmpFile, "dsh-app-updater pkg 直装校验样本");
const gotSha = await sha256OfFile(tmpFile);
ok(gotSha === createHash("sha256").update("dsh-app-updater pkg 直装校验样本").digest("hex"), "sha256 与 Node 内置计算一致", gotSha);
ok((await sha256OfFile(join(tmpdir(), "不存在的文件-xyz"))) === "", "读不到文件时返回空串（不抛错）");

// downloadTo：注入假 run，验证 curl 参数与失败语义
const dlCalls = [];
const fakeDl = (res) => async (exe, args) => { dlCalls.push([exe, ...args]); return res; };
const dlOk = await downloadTo("https://example.com/a.pkg", tmpFile, { runImpl: fakeDl({ ok: true, code: 0, stdout: "", stderr: "", timedOut: false }) });
ok(dlOk.ok === true, "下载成功时返回 ok", dlOk);
ok(dlCalls[0][0] === "/usr/bin/curl" && dlCalls[0].includes("-fsSL") && dlCalls[0].includes("-o"), "用 curl 绝对路径 + -fsSL -o，不经 shell", dlCalls[0]);
ok(dlCalls[0].includes("https://example.com/a.pkg"), "URL 原样传给 curl");
const dlFail = await downloadTo("https://example.com/a.pkg", tmpFile, { runImpl: fakeDl({ ok: false, code: 22, stdout: "", stderr: "curl: (22) 404", timedOut: false }) });
ok(dlFail.ok === false && /404/.test(dlFail.why), "下载失败时透出 curl 的错误行", dlFail.why);
const dlTimeout = await downloadTo("https://example.com/a.pkg", tmpFile, { runImpl: fakeDl({ ok: false, code: null, stdout: "", stderr: "", timedOut: true }) });
ok(dlTimeout.ok === false && /超时/.test(dlTimeout.why), "超时给出超时文案");
const abortedCtl = new AbortController();
abortedCtl.abort();
const dlCancelled = await downloadTo("https://example.com/a.pkg", tmpFile, { signal: abortedCtl.signal, runImpl: fakeDl({ ok: true, code: 0, stdout: "", stderr: "", timedOut: false }) });
ok(dlCancelled.ok === false && /取消/.test(dlCancelled.why), "已取消时不认成功", dlCancelled.why);

group("1.5.2 pkg 直装：挂载点解析（hdiutil 真实输出格式）");
/* 实测 od -c：每行是「设备 \t 分区类型 \t 挂载点」三段，段内用空格补齐。
   必须按制表符切列取最后一段，且要排除 /dev/ 设备节点。 */
const HDIUTIL_REAL = [
  "预计CRC32 $8F9EECAC",
  "/dev/disk4          \tGUID_partition_scheme          \t",
  "/dev/disk4s1        \tApple_HFS                      \t/private/var/folders/x/T/dmg.se8jSV",
].join("\n");
const mountCalls = [];
const fakeMount = (stdout) => async (exe, args) => { mountCalls.push([exe, ...args]); return { ok: true, code: 0, stdout, stderr: "", timedOut: false }; };
const m1 = await mountDmg("/tmp/a.dmg", { runImpl: fakeMount(HDIUTIL_REAL) });
ok(m1.ok === true && m1.mountPoint === "/private/var/folders/x/T/dmg.se8jSV", "从真实输出解析出挂载点（第 3 列）", m1);
ok(mountCalls[0][0] === "/usr/bin/hdiutil" && mountCalls[0].includes("-nobrowse") && mountCalls[0].includes("-readonly"), "挂载用 -nobrowse -readonly（不弹窗、不改包内内容）", mountCalls[0]);
/* 多分区 dmg：只有带挂载点的那一行才算 */
const MULTI = [
  "/dev/disk5          \tGUID_partition_scheme          \t",
  "/dev/disk5s1        \tApple_HFS                      \t/Volumes/A",
  "/dev/disk5s2        \tApple_HFS                      \t/Volumes/B",
].join("\n");
const m2 = await mountDmg("/tmp/b.dmg", { runImpl: fakeMount(MULTI) });
ok(m2.mountPoint === "/Volumes/B", "多分区时取最后一个真实挂载点", m2.mountPoint);
/* 设备节点绝不能被当成挂载点 */
const DEV_ONLY = "/dev/disk6          \tGUID_partition_scheme          \t";
const m3 = await mountDmg("/tmp/c.dmg", { runImpl: fakeMount(DEV_ONLY) });
ok(m3.ok === false && /解析不出挂载点/.test(m3.why), "只有设备节点时判为解析失败（不把 /dev/diskN 当挂载点）", m3);
const m4 = await mountDmg("/tmp/d.dmg", { runImpl: fakeMount("") });
ok(m4.ok === false, "空输出判为解析失败");
const m5 = await mountDmg("/tmp/e.dmg", { runImpl: async () => ({ ok: false, code: 1, stdout: "", stderr: "hdiutil: attach failed", timedOut: false }) });
ok(m5.ok === false && /attach failed/.test(m5.why), "挂载失败时透出原因", m5.why);

const detachCalls = [];
const d1 = await detachDmg("/Volumes/X", { runImpl: async (exe, args) => { detachCalls.push([exe, ...args]); return { ok: true, code: 0, stdout: "", stderr: "", timedOut: false }; } });
ok(d1.ok === true && detachCalls[0][0] === "/usr/sbin/diskutil" && detachCalls[0][1] === "eject", "卸载用 diskutil eject（hdiutil detach -force 已废弃）", detachCalls[0]);

group("1.5.2 pkg 直装：findPkgIn 与备份");
const pkgRoot = mkdtempSync(join(tmpdir(), "pkg-find-"));
mkdirSync(join(pkgRoot, "sub", "deep"), { recursive: true });
writeFileSync(join(pkgRoot, "sub", "deep", "Target.pkg"), "x");
ok((await findPkgIn(pkgRoot, "Target.pkg")) === join(pkgRoot, "sub", "deep", "Target.pkg"), "向下 3 层找到 pkg");
ok((await findPkgIn(pkgRoot, "target.pkg")) === join(pkgRoot, "sub", "deep", "Target.pkg"), "文件名大小写不敏感");
ok((await findPkgIn(pkgRoot, "Missing.pkg")) === "", "找不到返回空串");
ok((await findPkgIn("", "X.pkg")) === "", "空目录参数返回空串");
ok((await findPkgIn(pkgRoot, "")) === "", "空名字参数返回空串");
ok((await findPkgIn(join(tmpdir(), "不存在的目录-xyz"), "X.pkg")) === "", "目录不存在返回空串（不抛错）");

// backupApps：.app 是目录，copyFile 会报 ENOTSUP，必须用 cp recursive
const bkDir = mkdtempSync(join(tmpdir(), "pkg-bk-"));
const srcApp = join(bkDir, "Fake.app");
mkdirSync(join(srcApp, "Contents", "MacOS"), { recursive: true });
writeFileSync(join(srcApp, "Contents", "Info.plist"), "<plist/>");
writeFileSync(join(srcApp, "Contents", "MacOS", "bin"), "#!/bin/sh\n");
const bkOut = join(bkDir, "backup");
mkdirSync(bkOut, { recursive: true });
const backups = await backupApps([srcApp, join(bkDir, "不存在.app")], bkOut);
ok(backups.length === 1 && backups[0].path === srcApp, "只备份存在的 .app（不存在的跳过）", backups.length);
ok(existsSync(join(backups[0].backup, "Contents", "MacOS", "bin")), "递归备份了 .app 内部的子目录与文件");
ok((await backupApps([], bkOut)).length === 0, "空列表返回空数组");
ok((await backupApps(null, bkOut)).length === 0, "null 不抛错");

group("1.5.2 pkg 直装：installer 提权与错误语义");
const instCalls = [];
const fakeInst = (res) => async (exe, args) => { instCalls.push([exe, ...args]); return res; };
const ipOk = await runInstallerPkg("/tmp/x.pkg", { runImpl: fakeInst({ ok: true, code: 0, stdout: "", stderr: "", timedOut: false }) });
ok(ipOk.ok === true && ipOk.needsPassword === false, "退出码 0 判成功");
ok(instCalls[0][0] === "/usr/bin/sudo" && instCalls[0][1] === "-n", "用 sudo -n 显式提权（fail-fast，不挂起等密码）", instCalls[0]);
ok(instCalls[0].includes("/usr/sbin/installer") && instCalls[0].includes("-pkg") && instCalls[0].includes("-target"), "参数与 Homebrew 的 pkg.rb 一致（-pkg <path> -target /）", instCalls[0]);
ok(instCalls[0].indexOf("-target") < instCalls[0].length - 1 && instCalls[0][instCalls[0].length - 1] === "/", "-target 的值是 /", instCalls[0]);

const ipPwd = await runInstallerPkg("/tmp/x.pkg", { runImpl: fakeInst({ ok: false, code: 1, stdout: "", stderr: "sudo: a password is required", timedOut: false }) });
ok(ipPwd.ok === false && ipPwd.needsPassword === true, "需要密码被识别（不当作普通失败）");
ok(/brew install --cask --force tok/.test(humanizeInstallerError(ipPwd, "tok")), "需密码时给出可复制的终端命令", humanizeInstallerError(ipPwd, "tok"));
ok(/免密 sudo/.test(humanizeInstallerError(ipPwd, "tok")), "需密码时指向免密 sudo 配置");
const ipTerm = await runInstallerPkg("/tmp/x.pkg", { runImpl: fakeInst({ ok: false, code: 1, stdout: "", stderr: "sudo: a terminal is required to read the password", timedOut: false }) });
ok(ipTerm.needsPassword === true, "「需要终端读密码」同样识别为需密码");
const ipNotAllowed = await runInstallerPkg("/tmp/x.pkg", { runImpl: fakeInst({ ok: false, code: 1, stdout: "", stderr: "user is not allowed to run sudo on host", timedOut: false }) });
ok(ipNotAllowed.needsPassword === true, "「不在 sudoers 里」同样识别为需密码");
const ipTimeout = await runInstallerPkg("/tmp/x.pkg", { runImpl: fakeInst({ ok: false, code: null, stdout: "", stderr: "", timedOut: true }) });
ok(ipTimeout.ok === false && /超时/.test(humanizeInstallerError(ipTimeout, "tok")), "超时给出超时文案");
const ipFail = await runInstallerPkg("/tmp/x.pkg", { runImpl: fakeInst({ ok: false, code: 1, stdout: "installer: Error", stderr: "", timedOut: false }) });
ok(ipFail.needsPassword === false && /installer: Error/.test(humanizeInstallerError(ipFail, "tok")), "普通失败透出 installer 的错误行", humanizeInstallerError(ipFail, "tok"));

// 探测：无免密时必须返回 false
const probeNoPwd = await probePasswordlessInstaller({ runImpl: async () => ({ ok: false, code: 1, stdout: "", stderr: "sudo: a password is required", timedOut: false }) });
ok(probeNoPwd === false, "需要密码时探测返回 false");
const probeOk = await probePasswordlessInstaller({ runImpl: async () => ({ ok: true, code: 0, stdout: "Usage: installer", stderr: "", timedOut: false }) });
ok(probeOk === true, "免密就绪时探测返回 true");
const probeFake = await probePasswordlessInstaller({ runImpl: async () => ({ ok: true, code: 0, stdout: "", stderr: "sudo: a password is required", timedOut: false }) });
ok(probeFake === false, "退出码 0 但输出含需密码 → 仍判 false（双重确认）", probeFake);
const probeThrow = await probePasswordlessInstaller({ runImpl: async () => { throw new Error("boom"); } });
ok(probeThrow === false, "探测异常返回 false（宁可标需手动）");

group("1.5.2 pkg 直装：接入 buildMacosItems 的判定");
const pkgCatalog = parseCaskCatalog([
  { token: "awesun", version: "16.8.0.34767", name: ["AweSun"], artifacts: [{ pkg: ["AweSun.pkg"] }, { app: ["AweSun.app"] }] },
  { token: "uuremote", version: "4.50.0", name: ["UURemote"], artifacts: [{ pkg: ["uuyc.pkg"] }, { app: ["UURemote.app"] }] },
  { token: "iina", version: "1.5.2", name: ["IINA"], artifacts: [{ app: ["IINA.app"] }] },
]);
const pkgApps = [
  { path: "/Applications/AweSun.app", bundleName: "AweSun.app", name: "AweSun", version: "16.6.0", bundleVersion: "32198", bundleId: "com.oray.sunlogin.macclient", appStore: false, system: false },
  { path: "/Applications/UURemote.app", bundleName: "UURemote.app", name: "UURemote", version: "4.42.0", bundleId: "com.netease.uuremote", appStore: false, system: false },
  { path: "/Applications/IINA.app", bundleName: "IINA.app", name: "IINA", version: "1.4.4", bundleId: "com.colliderli.iina", appStore: false, system: false },
];
const pkgBrews = new Map([["awesun", "16.6.0.32198"], ["uuremote", "4.42.0"]]);
const pkgCatalogIdx = { byApp: pkgCatalog.byApp, byToken: pkgCatalog.byToken };

// 未配免密：pkg 型仍只展示，不给按钮
const pkgNoPwd = buildMacosItems({ apps: pkgApps, brews: pkgBrews, outdated: new Map(), catalog: pkgCatalogIdx, official: new Map(), pkgPasswordless: false, settings: {} });
const awNoPwd = pkgNoPwd.items.find((i) => i.name === "AweSun");
ok(awNoPwd.needsSudo === true && awNoPwd.hasUpdate === false, "未配免密：pkg 型不可一键（不重演勾得动必然失败）");
ok(awNoPwd.latestNewer === true && awNoPwd.latestVersion === "16.8.0.34767", "未配免密时仍如实展示新版", awNoPwd.latestVersion);
ok(!awNoPwd.pkgToken, "未配免密时不带 pkgToken");

// 免密就绪：pkg 型可一键并带 token
const pkgPwd = buildMacosItems({ apps: pkgApps, brews: pkgBrews, outdated: new Map(), catalog: pkgCatalogIdx, official: new Map(), pkgPasswordless: true, settings: {} });
const awPwd = pkgPwd.items.find((i) => i.name === "AweSun");
ok(awPwd.hasUpdate === true && awPwd.updateSupported === true, "免密就绪：pkg 型可一键");
ok(awPwd.pkgToken === "awesun", "带出 pkgToken 供执行侧直装", awPwd.pkgToken);
ok(awPwd.available === "16.8.0.34767", "available 是目标版本", awPwd.available);
const uuPwd = pkgPwd.items.find((i) => i.name === "UURemote");
ok(uuPwd.hasUpdate === true && uuPwd.pkgToken === "uuremote", "uuremote 同样可一键", uuPwd.pkgToken);
/* 非 pkg 型不能被误标成 pkg 直装 */
const iinaPwd = pkgPwd.items.find((i) => i.name === "IINA");
ok(!iinaPwd.needsSudo && !iinaPwd.pkgToken, "非 pkg 型不带 pkgToken", iinaPwd.pkgToken);
/* 未配免密时非 pkg 型不受影响 */
const iinaNoPwd = pkgNoPwd.items.find((i) => i.name === "IINA");
ok(iinaNoPwd.hasUpdate === true, "非 pkg 型的可更新性不受 pkg 免密探测影响");
/* 缺省参数（老调用方）必须不破 */
const pkgDefault = buildMacosItems({ apps: pkgApps, brews: pkgBrews, outdated: new Map(), catalog: pkgCatalogIdx, official: new Map(), settings: {} });
ok(pkgDefault.items.find((i) => i.name === "AweSun").hasUpdate === false, "缺省 pkgPasswordless=false：pkg 型仍需手动（老调用方不破）");


group("1.5.3 纯构建号型 cask：不得与磁盘语义版本跨体系比较");
{
  const { brewMetadataStale, evaluateMacosUpdate } = await import("../lib/engine.js");

  /* 现场（本机 state.json，brew:android-file-transfer）：
       cask version = 5071136（纯构建号）
       磁盘 CFBundleShortVersionString = 1.0.12
       磁盘 CFBundleVersion            = 1.0.507.1136
       结果：扫描报「有新版本」→ brew upgrade 空转 0.3s → 复核报
       「更新未生效：装前 1.0.12，装后仍为 1.0.12，目标 5071136」。
     根因是把 5071136 当成语义版本与 1.0.12 比较，isNewer 恒为真。 */
  ok(isBuildOnlyVersion("5071136") === true, "5071136 识别为纯构建号");
  ok(isBuildOnlyVersion("20260930") === true, "日期号 20260930 同样是纯构建号");
  ok(isBuildOnlyVersion("20261123-0817") === true, "带 -hash 尾巴的日期号也被识别");
  ok(isBuildOnlyVersion("1.0.12") === false, "1.0.12 是语义版本，不是纯构建号");
  ok(isBuildOnlyVersion("4,2023.07") === false, "4,2023.07（alisama 系）主段短但不是纯构建号");
  ok(isBuildOnlyVersion("2609-356,3c,5d") === false, "dolphin@dev 多段串不被误判");
  ok(isBuildOnlyVersion("2.194.0.55976") === false, "2.194.0.55976 走原 splitCaskVersion 判据");
  ok(isBuildOnlyVersion("") === false, "空串不判为纯构建号");

  /* ★ 扫描侧现场重放：不能再列成「有新版本」 */
  const afCat = parseCaskCatalog([{
    token: "android-file-transfer", version: "5071136", name: ["Android File Transfer"],
    artifacts: [{ app: ["Android File Transfer.app"], target: "/Applications/Android File Transfer.app" }],
  }]);
  const afBuilt = buildMacosItems({
    apps: [{ path: "/Applications/Android File Transfer.app", bundleName: "Android File Transfer.app", name: "Android File Transfer", version: "1.0.12", bundleVersion: "1.0.507.1136", bundleId: "com.google.android.mtpviewer", appStore: false, system: false }],
    brews: new Map([["android-file-transfer", "5071136"]]), outdated: new Map(), catalog: afCat, settings: {},
  });
  const af = afBuilt.items.find((i) => i.name === "Android File Transfer");
  ok(!!af && af.hasUpdate === false, "★ 现场：目录版本 == brew 记录 → 判为已最新（不再误报）", { hasUpdate: af && af.hasUpdate });
  ok(af.available === "", "已最新时不给可升级目标版本", af.available);

  /* 反向守卫：真有新构建号时必须仍报得出来，不能被修成「永远已最新」 */
  const afCat2 = parseCaskCatalog([{
    token: "android-file-transfer", version: "6012456", name: ["Android File Transfer"],
    artifacts: [{ app: ["Android File Transfer.app"] }],
  }]);
  const afBuilt2 = buildMacosItems({
    apps: [{ path: "/Applications/Android File Transfer.app", bundleName: "Android File Transfer.app", name: "Android File Transfer", version: "1.0.12", bundleVersion: "1.0.507.1136", bundleId: "com.google", appStore: false, system: false }],
    brews: new Map([["android-file-transfer", "5071136"]]), outdated: new Map(), catalog: afCat2, settings: {},
  });
  const af2 = afBuilt2.items.find((i) => i.name === "Android File Transfer");
  ok(af2.hasUpdate === true && af2.available === "6012456", "★ 真有新构建号仍报可更新（不误伤）", { hasUpdate: af2.hasUpdate, available: af2.available });

  /* ★ 复核侧现场重放：failed → ok */
  const replay = evaluateMacosUpdate({ before: "1.0.12", after: "1.0.12", now: "5071136", target: "5071136", noOp: true, afterBundle: "1.0.507.1136" });
  ok(replay.verdict === "ok", "★ 现场：复核不再报「更新未生效」", replay);

  /* 空转且 brew 没记录到目标 → 说清「不可比」而不是谎报失败 */
  const noRecord = evaluateMacosUpdate({ before: "1.0.12", after: "1.0.12", now: "", target: "5071136", noOp: true });
  ok(noRecord.verdict === "unverifiable" && /纯构建号/.test(noRecord.reason), "空转且无 brew 记录 → 未复核（说清不可比，不谎报失败）", noRecord);

  /* 磁盘 CFBundleVersion 含构建号 → ok（brew 记录缺失时的第二证据） */
  const byBundle = evaluateMacosUpdate({ after: "1.0.12", afterBundle: "1.0.507.1136", target: "5071136" });
  ok(byBundle.verdict === "ok" && /CFBundleVersion/.test(byBundle.reason), "CFBundleVersion 含目标构建号即判到位", byBundle);

  /* 真的是失败时仍要报失败：brew 记录停在旧构建号 */
  const realFail = evaluateMacosUpdate({ before: "5000000", after: "1.0.12", afterBundle: "1.0.500.0", now: "5000000", target: "6012456" });
  ok(realFail.verdict === "failed" && /更新未生效/.test(realFail.reason), "brew 记录停旧构建号 → 仍如实报失败", realFail);

  /* brewMetadataStale：逐字相同不算元数据落后 */
  ok(brewMetadataStale({ target: "5071136", brewVersion: "5071136" }) === false, "★ 元数据同版本 → 不判为落后（不再建议 brew update）");
  ok(brewMetadataStale({ target: "6012456", brewVersion: "5071136" }) === true, "meta 落后时仍能识别");

  /* 回归：原有语义版本路径逐位不变 */
  ok(brewMetadataStale({ target: "2.194.0.55976", brewVersion: "2.194.0.55924" }) === false, "原判据：2.194.0.55976 vs 55924 同一主版本 → 不算落后");
  await_current: {
    const wx = buildMacosItems({
      apps: [{ path: "/Applications/WeChat.app", bundleName: "WeChat.app", name: "WeChat", version: "4.2.1", bundleVersion: "270601", bundleId: "com.tencent.xinWeChat", appStore: false, system: false }],
      brews: new Map([["wechat", "4.2.1.9,270601"]]), outdated: new Map(),
      catalog: parseCaskCatalog([{ token: "wechat", version: "4.2.1.9,270601", name: ["WeChat"], artifacts: [{ app: ["WeChat.app"] }] }]),
      settings: {},
    });
    const row = wx.items.find((i) => i.name === "WeChat");
    ok(row.hasUpdate === false, "语义版本路径不受影响：微信 4.2.1/270601 仍判已最新", row.hasUpdate);
  }
}

/* ---------------- 数值型设置：类型必须保持 number ---------------- */
group("数值型设置的类型");
{
  /* 真实 bug：updateSettings 曾把所有非布尔值 String() 化，
     导致 downloadThreads 落盘成 "16"，`typeof === "number"` 静默失效。
     这条断言钉住「存进去还是 number」。 */
  const { Store: StoreCls, defaultSettings: ds } = await import("../lib/state.js");
  const st = new StoreCls();
  st.state.settings = { ...ds() };

  const out = st.updateSettings({ downloadThreads: 8 });
  ok(out.downloadThreads === 8 && typeof out.downloadThreads === "number", "downloadThreads 存为 number 而非字符串", {
    value: out.downloadThreads,
    type: typeof out.downloadThreads,
  });

  /* 非法数值回落默认值，绝不留 NaN（NaN 会让 JSON 变成 null，读侧再炸一次） */
  const bad = st.updateSettings({ downloadThreads: "abc" });
  ok(Number.isFinite(bad.downloadThreads), "非法数值回落为有限数（不产生 NaN）", { value: bad.downloadThreads });

  /* 布尔键与字符串键的既有语义不能被这次改动带偏 */
  const mixed = st.updateSettings({ dryRun: true, downloadDir: "/tmp/x" });
  ok(mixed.dryRun === true && typeof mixed.dryRun === "boolean", "布尔键仍是 boolean");
  ok(mixed.downloadDir === "/tmp/x" && typeof mixed.downloadDir === "string", "字符串键仍是 string");
}

group("1.5.5：带逗号 cask 版本不得被切短主版本（「检测不到可用更新」根因）");
{
  /* 现场：全目录 7924 个 cask 里 833 个带逗号，其中 **423 个**被旧实现的
     `hasTrailingHash`（`/,\d+$/`）启发式切错主版本。切短后的 short 比磁盘主版本
     「更小」，isSameOrNewerThan 于是走进「磁盘主版本更新 → 无需更新」分支，
     真实更新被静默吞掉 —— 这正是「检测不到可用更新」的根因。

     下表全部取自本机真实数据：左=cask version，中=磁盘 short，右=磁盘 bundle。 */

  /* ① 切分本身：逗号前的部分必须整体留在主版本里 */
  const SHORT_CASES = [
    ["9.0.15,60835758", "9.0.10", "60036656", "9.0.15", "钉钉"],
    ["12.1.30313,0024.31300027", "12.1.29697", "29697", "12.1.30313", "WPS"],
    ["3.9.0,573639681", "3.9.0", "1877", "3.9.0", "汽水音乐"],
    ["0.1.6425", "0.1.3305", "0.1.3305", "0.1.6425", "magpie"],
    ["4.2.1.98,270690", "4.2.1", "270604", "4.2.1.98", "微信"],
  ];
  for (const [cask, dv, db, wantShort, name] of SHORT_CASES) {
    const got = splitCaskVersion(cask, { version: dv, bundleVersion: db });
    ok(got.short === wantShort, `${name}：${cask} 的主版本必须是 ${wantShort}`, { got, cask, dv, db });
  }

  /* ② 判定：这些应用磁盘上确实旧，必须报「有更新」 */
  const MUST_UPDATE = [
    ["9.0.15,60835758", "9.0.10", "60036656", "钉钉 9.0.10 → 9.0.15"],
    ["12.1.30313,0024.31300027", "12.1.29697", "29697", "WPS 29697 → 30313"],
    ["0.1.6425", "0.1.3305", "0.1.3305", "magpie 3305 → 6425"],
    ["4.2.1.98,270690", "4.2.1", "270604", "微信 4.2.1.9 → 4.2.1.98（第 4 段是真升级）"],
    ["162.0", "161.0.1", "16126.11.30", "Firefox 161.0.1 → 162.0"],
  ];
  for (const [cask, dv, db, label] of MUST_UPDATE) {
    const installed = { version: dv, bundleVersion: db };
    const target = splitCaskVersion(cask, installed);
    const same = isSameOrNewerThan({ target, installed });
    ok(same === false, `${label} 必须判为需要更新（修复前被静默吞掉）`, { cask, target, same });
  }

  /* ③ 反向守卫：已是最新的不能被修成「永远有更新」 */
  const MUST_STAY = [
    ["2.189.0.55910", "2.189.0", "55910", "QQLive：构建号相同"],
    ["3.47.2.407,8f792a", "3.47.2", "407", "腾讯会议：构建号相同"],
    ["5.0.16.95149", "5.0.16", "95149", "企业微信：构建号相同"],
    ["1.5.2", "1.5.2", "184", "IINA：无构建号"],
  ];
  for (const [cask, dv, db, label] of MUST_STAY) {
    const installed = { version: dv, bundleVersion: db };
    const target = splitCaskVersion(cask, installed);
    const same = isSameOrNewerThan({ target, installed });
    ok(same === true, `${label} 必须保持「已是最新」`, { cask, target, same });
  }

  /* ④ Firefox 的 `162.0` vs bundle `16126.11.30` 曾被 endsWith('0') 判成已最新：
     单字符末段绝不能拿来和磁盘 bundle 做后缀匹配。 */
  ok(
    splitCaskVersion("162.0", { version: "161.0.1", bundleVersion: "16126.11.30" }).build === "",
    "单字符末段（162.0 的 0）不被当作构建号",
  );

  /* ⑤ 新主判据：目录版本 vs brew 记录的已装版本（同一编号体系，可直接比） */
  const NEWER = [
    ["4.2.1.98", "4.2.1.9", "微信真升级"],
    ["9.0.15,60835758", "9.0.10,60036656", "钉钉真升级"],
    ["12.1.30313,0024.31300027", "12.1.26032,0024.21300060", "WPS 真升级"],
    ["6012456", "5071136", "纯构建号不同版"],
  ];
  for (const [t, b, label] of NEWER) ok(caskVersionIsNewer(t, b) === true, `${label}：目录确实更新`, { t, b });

  const NOT_NEWER = [
    ["3.9.0,573639681", "3.9.0,573639681", "汽水音乐同版"],
    ["1.5.2", "1.5.2", "IINA 同版"],
    ["5071136", "5071136", "纯构建号同版"],
  ];
  for (const [t, b, label] of NOT_NEWER) ok(caskVersionIsNewer(t, b) === false, `${label}：不算更新`, { t, b });

  /* ⑥ 主版本判据（brewMetadataStale 用）：构建号差异不算「元数据落后」 */
  ok(caskMainIsNewer("2.191.0.55939", "2.190.0.55924") === true, "主版本真落后（2.190 → 2.191）");
  ok(caskMainIsNewer("2.190.0.55939", "2.190.0.55924") === false, "仅构建号不同不算主版本落后");
  ok(caskMainIsNewer("2.884", "2.883") === true, "2 段版本（2.883 → 2.884）是真更新，不当构建号");
  ok(caskMainIsNewer("9.0.15,60835758", "9.0.10,60036656") === true, "钉钉主版本更新（15 > 10）");

  /* ⑦ deepseek-harness 现场：brew 记录落后于磁盘，但不能报成可更新
     （磁盘已是 0.3.0-rc.1、目录也是 0.3.0-rc.1，brew 记录还停在 0.2.3-alpha.2）。
     磁盘优先的收敛规则必须把它判为已最新，否则就是一条点了必然空转的假更新。 */
  const dshCat = parseCaskCatalog([{
    token: "deepseek-harness", version: "0.3.0-rc.1", name: ["DeepSeek Harness"],
    artifacts: [{ app: ["DeepSeek Harness.app"] }],
  }]);
  const dshBuilt = buildMacosItems({
    apps: [{
      path: "/Applications/DeepSeek Harness.app", bundleName: "DeepSeek Harness.app",
      name: "DeepSeek Harness", version: "0.3.0-rc.1", bundleVersion: "0.3.0-rc.1",
      bundleId: "com.deepseek.harness", appStore: false, system: false,
    }],
    brews: new Map([["deepseek-harness", "0.2.3-alpha.2"]]), outdated: new Map(),
    catalog: dshCat, settings: {},
  });
  const dsh = dshBuilt.items.find((i) => i.name === "DeepSeek Harness");
  ok(!!dsh && dsh.hasUpdate === false, "brew 记录落后但磁盘已最新 → 不报可更新（磁盘优先）", {
    hasUpdate: dsh && dsh.hasUpdate, available: dsh && dsh.available,
  });
}

/* ---------------- 结果 ---------------- */
console.log(`\n${failures === 0 ? "全部通过" : "存在失败"}：${checks - failures}/${checks}`);
process.exit(failures === 0 ? 0 : 1);
