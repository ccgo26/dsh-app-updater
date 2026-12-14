/**
 * macOS 应用清单：把「本机装了哪些应用」真正列出来。
 *
 * 为什么需要这个模块：1.3.x 的 macOS 扫描只读了 `brew list --cask`，也就是
 * **只有通过 Homebrew 装过的应用才会出现在列表里**。一台正常使用的 Mac 上，
 * 绝大多数应用是拖 DMG 装的，于是 `brew list --cask` 返回空 → 界面显示
 * 「未检测到任何已安装应用」。这不是「没有应用」，而是**没有枚举应用**。
 *
 * 现在的做法：
 *  1. 枚举标准应用目录里的 `.app`（/Applications、/System/Applications 及其
 *     Utilities 子目录、~/Applications），从每个 bundle 的 Info.plist 读版本；
 *  2. 用 Homebrew 的 cask 目录（formulae.brew.sh，缓存一天）把 `.app` 反向匹配到
 *     cask token，从而知道**官网最新版本**；
 *  3. 只有「确实由 Homebrew 管理」的应用才标记为可一键更新 —— 其余应用如实列出，
 *     但标注为不可由本插件更新，绝不假装能更新。
 *
 * 这里只做「读」，不改动任何东西；所有命令都是绝对路径 + 参数数组，不经 shell。
 */

import { readdir, readFile, writeFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

import { runProcess } from "./proc.js";
import { dataDir } from "./state.js";
import { masHasUpdate } from "./mas.js";
import { isNewer, looksLikeVersion } from "./version.js";

/** macOS 放应用的标准目录（约定：这些目录第一层就是 `.app`）。 */
export function applicationDirs(home = homedir()) {
  // 这些是 macOS 的 POSIX 路径，用字符串拼接而不是 path.join：
  // join 在 Windows 上会产出反斜杠，跨平台跑单测时就对不上了。
  const h = String(home || "").replace(/\/+$/, "");
  return [
    "/Applications",
    "/Applications/Utilities",
    "/System/Applications",
    "/System/Applications/Utilities",
    `${h}/Applications`,
  ];
}

/**
 * 1.3.18：判断一个「Homebrew 记账里有、但标准目录里没找到 .app」的 cask 是不是
 * **孤儿安装**（brew 记录还在，磁盘上的应用已被删/移走）。
 *
 * 背景：`brew upgrade --cask <token>` 在卸载旧版阶段要备份 cask 声明的 .app
 * （Homebrew `cask/artifact/moved.rb` 的 `move_back`），文件不存在就抛
 * `CaskError: It seems the App source '...' is not there.`。本机实测 thunder 就是
 * 这种状态：`brew list --cask` 报 5.80.8.66675，但 `/Applications/Thunder.app`
 * 不在、Caskroom 版本目录是空的。旧版 `buildMacosItems` 的兜底分支把这类 cask
 * 也列成「可一键更新」，于是「勾得动、点下去必然失败」。
 *
 * 判定口径（**只认声明了 .app 的 cask**，字体 / 命令行 cask 不在此列）：
 *  - 有显式 `target` 绝对路径 → 以这些路径为准，全部不存在即孤儿；
 *  - 只有 `appNames` → 在 `applicationDirs()` 里按文件名找，全找不到即孤儿；
 *  - 两者都没有 → 不是孤儿（字体 / 命令行 / 纯 pkg cask，保持原行为）。
 *
 * 纯函数，不碰文件系统（`existsSync` 由调用方注入），方便跨平台单测。
 *
 * @param {object} entry parseCaskCatalog 里的条目（byToken.get(token)）
 * @param {(p:string)=>boolean} [exists] 文件存在判定，默认 existsSync
 * @returns {{orphan:boolean, missingPaths:string[]}}
 */
export function caskAppMissing(entry, exists = existsSync) {
  if (!entry || typeof entry !== "object") return { orphan: false, missingPaths: [] };
  const targets = Array.isArray(entry.appTargets) ? entry.appTargets.filter((p) => /\.app$/i.test(String(p))) : [];
  const names = Array.isArray(entry.appNames) ? entry.appNames.filter((n) => /\.app$/i.test(String(n))) : [];
  let candidates = [];
  if (targets.length) {
    candidates = targets.map(String);
  } else if (names.length) {
    // 用字符串拼接保持 POSIX 路径，跨平台单测不会因 path.join 出反斜杠而失真
    for (const dir of applicationDirs()) {
      for (const name of names) candidates.push(`${String(dir).replace(/\/+$/, "")}/${String(name)}`);
    }
  } else {
    return { orphan: false, missingPaths: [] }; // 没声明 .app：不是孤儿（字体/命令行 cask）
  }
  const missingPaths = candidates.filter((p) => !exists(p));
  // 所有候选路径都不存在才算孤儿；有一个在就说明 app 还在（可能装在别的目录）
  return { orphan: missingPaths.length === candidates.length, missingPaths };
}

/**
 * 可选的「扩展应用目录」候选集：默认扫描**不**包含它们（避免改变扫描结果与性能），
 * 仅供未来 `scanAppBundles({ dirs })` 显式传入以覆盖装在别处的应用。
 * 存在性由调用方判断（listAppBundles 会自动跳过读不到的目录）。
 */
export function extraApplicationDirs(home = homedir()) {
  // 与 applicationDirs 一致：用 / 拼接而不是 path.join，跨平台跑单测才对得上
  const h = String(home || "").replace(/\/+$/, "");
  return [
    "/Users/Shared/Applications",
    `${h}/.local/share/Applications`,
    `${h}/opt/Applications`,
  ];
}

/** cask 目录的缓存文件（放插件自己的数据目录，不碰宿主配置）。 */
export function catalogCachePath(dir) {
  return join(dir || dataDir(), "cask-catalog.json");
}

const CATALOG_URL = "https://formulae.brew.sh/api/cask.json";

/**
 * cask 目录的下载地址，参与并发竞速。
 *
 * 为什么不止一个：`formulae.brew.sh` 在国内网络下常常只有 20~30 KB/s（实测 19 MB 的
 * cask.json 跑 120 秒只下到 0.5 MB），而旧实现只给它一次 120 秒的机会 —— 于是每次扫描
 * 都白等两分钟、最后拿不到目录，所有应用都算不出「可更新」。镜像站同样内容几秒就能下完，
 * 所以官方地址仍然排第一，谁先下完用谁。
 *
 * 为什么**不**放阿里云：`mirrors.aliyun.com/homebrew/homebrew-bottles/api/cask.json` 是一份
 * 冻结在 2025-05-22 的旧快照（13.7 MB，其余三源 19.3 MB；用 `isNewer` 全量比对有 2908 个
 * cask 版本落后官方、1257 个缺失）。它结构同构、不会报错，只会让「已是最新」的结论悄悄变错 ——
 * 而阿里云是国内最快的源，竞速里几乎总是它先返回，等于稳定拿到最旧的数据。
 * 宁可少一个源，也不要一个又快又错的源。
 */
const CATALOG_URLS = [
  CATALOG_URL,
  "https://mirrors.tuna.tsinghua.edu.cn/homebrew-bottles/api/cask.json",
  "https://mirrors.ustc.edu.cn/homebrew-bottles/api/cask.json",
];

/** 单个地址的超时：一个慢线路不该把整次扫描卡住好几分钟。 */
const CATALOG_FETCH_TIMEOUT_S = 60;
const CATALOG_TTL_MS = 24 * 60 * 60 * 1000;
/** 抓不到新目录时，已经过期的缓存最多还能用这么久（旧数据也比没有强）。 */
const CATALOG_STALE_MAX_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * 从 cask 目录 JSON 建索引：
 *  - byApp：`.app` 文件名（小写）→ 条目**数组**，用来「从已装应用反查 cask」；
 *  - byToken：cask token → 条目，用来「从已装 cask 正查最新版本」。
 *
 * 一个 .app 可能被多个 cask 声明（例如 `iterm2` 与 `iterm2@nightly` 都装
 * `iTerm.app`），只留最后一个会让匹配随目录顺序漂移 —— 所以这里保留全部候选，
 * 由 pickCask 按「已装 > 非 nightly/非弃用 > token 精确匹配」挑选。
 *
 * @param {any} list formulae.brew.sh/api/cask.json 的内容
 */
export function parseCaskCatalog(list) {
  const byApp = new Map();
  const byToken = new Map();
  const addCandidate = (appName, entry) => {
    const key = String(appName).toLowerCase();
    const bucket = byApp.get(key);
    if (bucket) bucket.push(entry);
    else byApp.set(key, [entry]);
  };
  for (const c of Array.isArray(list) ? list : []) {
    if (!c || typeof c !== "object" || !c.token) continue;
    const appNames = [];
    /* 1.3.18：同时记下 cask 声明的 .app 目标路径，供「孤儿 cask」判定用。
       Homebrew 的 cask artifact 有两种写法：
         { app: ["Thunder.app"] }                          → 默认落到 /Applications
         { app: ["Thunder.app"], target: "/Applications/Thunder.app" } → 显式绝对路径
       target 可能是字符串或数组；只收 .app 结尾的绝对路径，其余交给 appNames 兜底。 */
    const appTargets = [];
    for (const art of Array.isArray(c.artifacts) ? c.artifacts : []) {
      if (!art || typeof art !== "object") continue;
      for (const raw of Array.isArray(art.app) ? art.app : []) {
        // 形如 "$APPDIR/Foo.app" 或 "Foo.app"，只取最后一段
        const base = String(raw).split("/").pop();
        if (base && /\.app$/i.test(base)) appNames.push(base);
      }
      const rawTargets = Array.isArray(art.target) ? art.target : [art.target];
      for (const t of rawTargets) {
        const target = String(t == null ? "" : t).trim();
        if (target.startsWith("/") && /\.app$/i.test(target)) appTargets.push(target);
      }
    }
    /* cask 用 .pkg 安装器 → 装它要走 sudo，后台进程没终端装不了。
       在扫描阶段就把这个事实记下来，界面能提前提示，用户不必点了才失败。 */
    let needsSudo = false;
    for (const art of Array.isArray(c.artifacts) ? c.artifacts : []) {
      if (!art || typeof art !== "object") continue;
      if (art.pkg || art.pkgutil || art.installer) {
        needsSudo = true;
        break;
      }
    }
    const entry = {
      token: String(c.token),
      version: String(c.version == null ? "" : c.version).trim(),
      name: Array.isArray(c.name) && c.name.length ? String(c.name[0]) : String(c.token),
      appNames,
      appTargets,
      deprecated: Boolean(c.deprecated),
      disabled: Boolean(c.disabled),
      autoUpdates: Boolean(c.auto_updates),
      needsSudo,
    };
    byToken.set(entry.token, entry);
    for (const appName of appNames) addCandidate(appName, entry);
  }
  return { byApp, byToken };
}

/** token 里的变体后缀（iterm2@nightly → iterm2），用于排序时优先主 cask。 */
function baseToken(token) {
  return String(token || "").split("@")[0];
}

/**
 * 版本串归一：取逗号前的主段，再砍掉 `_` / `+` 之后的构建号/后缀。
 *
 * 与 engine.js 复核侧（更新成功后比对「brew 记录版本 vs 磁盘版本」）的本地
 * `mainVersion` 语义**完全一致**：`String(v||"").split(",")[0].split(/[_+]/)[0].trim()`。
 * 提升为公共导出，让扫描侧（splitCaskVersion）与复核侧共用同一口径，
 * 避免两处各自实现、日后漂移（§6 坑 41）。engine.js 会改为 import 复用本函数。
 */
export function mainVersionOf(raw) {
  return String(raw || "").split(",")[0].split(/[_+]/)[0].trim();
}

/**
 * 这个 cask 的 `version` 是不是**纯构建号**（整串只有一个数字，没有点号/逗号）？
 *
 * 1.5.3 现场：`android-file-transfer` 的 cask version 是 `5071136`，磁盘的
 * `CFBundleShortVersionString` 是 `1.0.12`。两者根本不在同一个编号体系里 ——
 * 旧逻辑把 `5071136` 当成「语义版本」去和 `1.0.12` 比，`isNewer` 恒为真，
 * 于是**已经是最新**的应用被列成「有新版本」；`brew upgrade` 空转 0.3 秒后，
 * 复核又用同一套错误比较，把「本来就没得升」报成「更新未生效」。
 *
 * 正确的口径：这类版本号只是构建号/日期号（5071136、20260930、4215），
 * 与磁盘的语义主版本之间**不可比**。判定「有没有新版」只认 Homebrew 自己
 * 记录的已装版本（`brew list --cask --versions`）与目录版本**逐字相同**与否。
 *
 * 判据要排除 `4,2023.07`（alisama / pagico 系）这种「逗号后才是真版本」的写法，
 * 也要排除 `2609-356,3c,5d`（dolphin@dev）这种带逗号多段的写法 —— 它们的主段
 * 虽短，但整串包含其它版本信息，仍走原来的 splitCaskVersion 判据。
 *
 * @param {string} raw cask 的 version
 * @returns {boolean} true = 纯构建号/日期号，不可与磁盘语义版本比较
 */
export function isBuildOnlyVersion(raw) {
  const whole = String(raw == null ? "" : raw).trim();
  if (!whole) return false;
  // 先剥掉 `-hash` 尾巴（fiji 20261123-0817、wezterm 20240203-110809,5046fc22 系）
  const noHash = whole.replace(/-[a-z0-9]+$/i, "");
  return /^\d+$/.test(noHash);
}

/**
 * 两个 cask 版本串是否「同一个版本」（只比逗号前的主段，逐字）。
 *
 * 纯构建号版本（5071136）唯一可靠的比较方式就是逐字相等 —— 数值大小没有意义
 * （5071136 与 6012456 之间不存在「谁更新」的语义关系，只有 Homebrew 说了算）。
 */
export function sameCaskVersion(a, b) {
  const x = String(a == null ? "" : a).split(",")[0].trim();
  const y = String(b == null ? "" : b).split(",")[0].trim();
  return Boolean(x) && x === y;
}

/**
 * cask 版本串 → 磁盘版本：Homebrew 的 cask `version` 是「主版本 + 构建号」的拼接，
 * 而磁盘上分成了 CFBundleShortVersionString（主版本）与 CFBundleVersion（构建号）。
 *
 * 本机实测（这组数据是判定「有没有新版」的关键）：
 *
 * | cask version            | 磁盘 short | 磁盘 bundle |
 * |-------------------------|-----------|------------|
 * | 2.189.0.55910           | 2.189.0   | 55910      |
 * | 3.47.2.407,8f7920…      | 3.47.2    | 407        |
 * | 5.80.8.66675            | 5.80.8    | 66675      |
 * | 4.2.0.16,270352         | 4.2.0     | 270352     |
 * | 5.0.13.95049            | 5.0.13    | 95049      |
 *
 * 拿 `2.189.0.55910` 直接和 `2.189.0` 比，第 4 段会被当成「更高的版本」，
 * 于是**已经是最新**的 8 个应用全被误报成「有新版本」——这正是用户看到的
 * 「8 个可更新，但点下去装完还是老样子」。正确做法：把 cask 的末段当构建号，
 * 与磁盘的 CFBundleVersion 对上才算同一版；对不上才是真的新版本。
 *
 * 1.5.5 事故（**这是「检测不到可用更新」的根因**）：
 * 上一版靠 `hasTrailingHash`（`/,\d+$/`，即「末尾有逗号 + 纯数字」）来断定
 * 「末段是构建号」。这个启发式在带逗号的版本串上是**反的**：
 *
 * | cask version              | 旧代码切分        | 正确主版本     | 后果 |
 * |---------------------------|------------------|---------------|------|
 * | `9.0.15,60835758`         | short=9.0        | 9.0.15        | 钉钉 9.0.10→9.0.15 被判「已是最新」 |
 * | `12.1.30313,0024.31300027`| short=12.1       | 12.1.30313    | WPS 29697→30313 被判「已是最新」 |
 * | `3.9.0,573639681`         | short=3.9        | 3.9.0         | 汽水音乐被吞 |
 * | `0.1.6425`                | short=0.1        | 0.1.6425      | magpie 被吞 |
 *
 * 全目录 7924 个 cask 里 833 个带逗号，其中 **423 个被切错**。切短后的 short
 * 比磁盘主版本「更小」，`isSameOrNewerThan` 于是走进「磁盘主版本更新 → 无需更新」
 * 分支直接返回 true，真实更新被静默吞掉。
 *
 * 修正后的判据（**不再猜字符串形状，改用磁盘事实反推**）：
 *   ① 主版本里带 `_` / `+` 的是另一种结构（QQ `7.0.0_260812_01`），保留原处理；
 *   ② 若磁盘 CFBundleShortVersionString 的数字段是 first 的**严格前缀**，
 *      说明多出来的那些段就是构建号（微信 4.2.0.16 ↔ 磁盘 4.2.0）；
 *   ③ 否则只有当末段能与磁盘 CFBundleVersion 对上时，才把它当构建号
 *      （qqlive 2.189.0.55910 ↔ 磁盘 bundle 55910）；
 *   ④ 都对不上就是**主版本本身**（wpsoffice 12.1.30313 的 30313 不是构建号）。
 *
 * 调用方一定要把 `installed` 传进来 —— 不传时只能退回纯字符串启发式，
 * 而那正是本次事故的来源（仅为兼容旧调用方与既有断言而保留）。
 *
 * @param {string} raw cask 的 version
 * @param {{version?:string, bundleVersion?:string}} [installed] 磁盘上的实际版本
 * @returns {{short:string, build:string}} 从 cask 串拆出的主版本与构建号
 */
export function splitCaskVersion(raw, installed) {
  // 只取「逗号前主段」（与 engine 复核侧的 mainVersionOf 同源的那一部分），
  // **不**沿用 mainVersionOf 的「砍 _/+ 后缀」：cask 版本里的下划线构建段
  // （QQ 7.0.0_260812_01）还要参与下面的「末段构建号」识别，砍掉会让 build 变空、
  // short 被改写，从而破坏 1.3.13 修「8 个已是最新被误报有更新」的判据。
  // 扫描侧（拆 short+build）与复核侧（只取可比较主段）本就是不同用途，各自独立实现。
  const whole = String(raw == null ? "" : raw).trim();
  const first = whole.split(",")[0].trim();
  if (!first) return { short: "", build: "" };

  /* 逗号后各段：Homebrew 用它们承载 build / revision（4.2.0.16,270352 的 270352）。
     它们同时也是「末段是构建号」的证据之一，所以先取出来备用。 */
  const tailSegs = whole
    .split(",")
    .slice(1)
    .map((s) => s.trim())
    .filter(Boolean);

  /* ① 含 `_` / `+` 的 first 是「主版本 + 内部构建串」（QQ 7.0.0_260812_01）。
     整体就是主版本，末段不能再拆 —— 拆了会把 7.0.0 与 260812_01 混为一谈。 */
  if (/[_+]/.test(first)) return { short: first, build: "" };

  /* 用正则从**末尾**识别构建号，而不是按分隔符切割 —— 真实的 cask 写法有四种：
       2.189.0.55910                 构建号在最后一个点段
       3.47.2.407                    同上（407 只有 3 位也算）
       5.9.3.42398134-d4692421       构建号后接 -哈希
       4.2.0.16,270352               构建号 16 很小，靠逗号后的 270352 才认得出
     共同点：构建号总是**紧跟在完整语义版本之后**。所以先剥掉可能的 -,hash 尾巴，
     再从末尾尝试「主版本保留 2~4 段 + 末尾段当构建号」的各种切法。 */

  // 去掉 -哈希 尾巴（WorkBuddy 系）；保留前面的数字构建号
  const noHash = first.replace(/-[a-z0-9]+$/i, "");
  const nums = noHash.split(/[.]/).filter((x) => /^\d+$/.test(x));
  if (!nums.length) return { short: first, build: "" };

  /* 磁盘 CFBundleVersion：这个应用「自己声明的构建号」，是判定构建号最硬的证据。 */
  const diskBundle = String((installed && installed.bundleVersion) || "").trim();

  /* ② 磁盘短版本是 first 的严格数字段前缀 → 多出来的段是构建号。
     「严格前缀」还不是充分条件：微信用 `4.2.1.98` 而磁盘 short 是 `4.2.1`，
     那个 `98` 是真实的第 4 段子版本（brew 记录 4.2.1.9 → 4.2.1.98 是真升级），
     不是构建号。区分依据是**形状**：构建号是一大坨数字（16 / 405 / 55910 /
     45538627），子版本是小整数（98 / 12 / 9）。所以额外段必须「单段且像构建号」
     才当构建号，否则整体算主版本（宁可报出更新，也不要静默吞掉）。 */
  const diskNums = versionsToNums(installed && installed.version);
  /* nums 是字符串段（来自 split），diskNums 是数字段 —— 比较前统一成数字，
     否则 `4 !== "4"` 恒成立，前缀判定永远返回 false（这个类型坑踩过一次）。 */
  const numsAsNum = nums.map((n) => Number.parseInt(n, 10));
  if (diskNums.length && diskNums.length < nums.length && isNumPrefix(diskNums, numsAsNum)) {
    const extra = nums.slice(diskNums.length);
    /* 「单段 + 像构建号」是弱证据；更强的是「磁盘 bundle 恰好等于逗号后的段」——
       微信用 `4.2.0.16,270352`，磁盘 short 4.2.0 / bundle 270352，那个 16 确实是
       构建号（真主版本只有 4.2.0）。反例微信 `4.2.1.98,270690` 的磁盘 bundle 是
       270604 ≠ 270690，说明逗号后的段变了、98 是真实的第 4 段子版本 —— 那是真升级，
       不能被砍掉。 */
    const extraIsBuild =
      extra.length === 1 &&
      (looksLikeBuildNumber(extra[0]) ||
        (Boolean(diskBundle) && tailSegs.some((s) => s === diskBundle)));
    if (extraIsBuild) return { short: diskNums.join("."), build: extra[0] };
  }

  if (nums.length <= 2) return { short: noHash, build: "" };

  const last = Number(nums[nums.length - 1]);
  const restArr = nums.slice(0, -1);
  const restMax = Math.max(...restArr.map(Number));

  /* ③ 末段能与磁盘 CFBundleVersion 对上 → 它就是构建号。
     磁盘 bundle 是「这个应用自己的构建号」，比任何数值启发式都可靠：
       qqlive 2.189.0.55910 ↔ bundle 55910  → 是构建号
       wpsoffice 12.1.30313 ↔ bundle 29697  → 不是构建号（30313 是主版本）
     这是修掉「423 个 cask 被切错」的关键一步。 */
  const lastStr = nums[nums.length - 1];
  /* bundle 写法有两种真实形态：整段相等（55910），或点分嵌在别处
     （Android File Transfer 的 1.0.507.1136 含 5071136 的拆分形式）。 */
  const bundleMatchesLast =
    Boolean(diskBundle) &&
    /* 单字符末段（Firefox 的 `162.0`）绝不能拿来和 bundle `16126.11.30` 做后缀
       匹配 —— `'16126.11.30'.endsWith('0')` 为真，会把主版本 162.0 砍成 162，
       于是「162.0 vs 磁盘 161.0.1」被判成已是最新（又一类静默漏报）。
       构建号至少 3 位（407）才算。 */
    lastStr.length >= 3 &&
    (diskBundle === lastStr ||
      diskBundle.replace(/[^0-9]/g, "").endsWith(lastStr) ||
      diskBundle.split(/[.\s,]+/).includes(lastStr));
  /* 逗号后的段也是构建号候选（4.2.0.16,270352 的 270352） */
  const tailMatchesDisk =
    Boolean(diskBundle) && tailSegs.some((s) => s === diskBundle || s.includes(diskBundle));

  /* ④ 没有磁盘证据时，退回原来的数值启发式（仅用于兼容无 installed 的旧调用方）。
     注意：**不再**因为「末尾有逗号 + 数字」就强行切末段 —— 那正是事故来源。 */
  const numericHint =
    (last > restMax && (last >= 100 || lastStr.length >= 4)) || lastStr.length >= 4;

  const isBuild = bundleMatchesLast || (tailMatchesDisk && numericHint) || (!diskBundle && numericHint);

  if (!isBuild) return { short: noHash, build: "" };
  return { short: restArr.join("."), build: lastStr };
}

/**
 * 这个数字段像不像「构建号」，而不是语义版本里的一段子版本？
 *
 * 真实数据的分界（本机 cask 目录 7924 条 + brew 记录）：
 *   构建号：405（腾讯会议 3.49.4.405）、55910、45538627、95149（企业微信 5.0.16.95149）
 *   子版本：98（微信 4.2.1.98）、12（4.2.1.12）、9（4.2.1.9）
 * 只看数值太小（98 < 100）会把子版本误当构建号，4.2.1.98 被砍成 4.2.1，
 * 与磁盘 4.2.1 相等 → 真升级被静默吞掉。所以门槛取 100 / 4 位。
 *
 * 16 这种小构建号（微信 4.2.0.16）靠更强的证据进来，即「磁盘 bundle 恰好等于
 * 该段」（见 splitCaskVersion ③），不依赖本函数的阈值。
 */
function looksLikeBuildNumber(seg) {
  const s = String(seg == null ? "" : seg);
  if (!/^\d+$/.test(s)) return false;
  return Number(s) >= 100 || s.length >= 4;
}

/** 版本串 → 数字段数组（1.2.3 → [1,2,3]）；无法解析返回 []。 */
function versionsToNums(raw) {
  const text = String(raw == null ? "" : raw).trim();
  if (!text) return [];
  const head = text.replace(/^[><=~^]+\s*/, "").replace(/^(?:version|ver)\s*[.:]?\s*|^v(?=\d)/i, "").trim();
  const m = head.match(/^\d+(?:\.\d+)*/);
  if (!m) return [];
  return m[0].split(".").map((n) => Number.parseInt(n, 10)).filter((n) => Number.isFinite(n));
}

/** short 是否是 full 的数字段前缀（允许相等，段数必须 ≤）。 */
function isNumPrefix(short, full) {
  if (!short.length || short.length > full.length) return false;
  for (let i = 0; i < short.length; i += 1) {
    if (short[i] !== full[i]) return false;
  }
  return true;
}

/**
 * cask 目录版本是否真的比 Homebrew **记录的已装版本**更新。
 *
 * 这是 1.5.5 引入的主判据，替代「拿磁盘 plist 猜构建号」的旧做法：
 *   - brew 记录的串与目录 version 同一编号体系，可以直接比（微信 4.2.1.9 → 4.2.1.98）；
 *   - 磁盘 CFBundleShortVersionString 常缺第 4 段（只写 4.2.1），拿它比会丢掉真升级；
 *   - brew 自己 `outdated` 用的也是这套比较，两边结论因此一致，
 *     不会出现「插件说有新版、brew upgrade 却空转」。
 *
 * 纯构建号版本（5071136）只认逐字相等：它们之间不存在「谁更新」的语义。
 *
 * @param {string} target 目录里的 cask version
 * @param {string} base   `brew list --cask --versions` 记录的已装 version
 * @returns {boolean} true = 目录里确实更新
 */
export function caskVersionIsNewer(target, base) {
  const t = String(target == null ? "" : target).trim();
  const b = String(base == null ? "" : base).trim();
  if (!t || !b) return false;
  /* 任一侧是纯构建号：只能逐字比，数值大小没有意义。 */
  if (isBuildOnlyVersion(t) || isBuildOnlyVersion(b)) return !sameCaskVersion(t, b);
  /* 只比「逗号前主段」：逗号后是同一版本的附属编号，混进来会互相干扰
     （4.2.0.16,270352 与 4.2.0.16,270690 是同一个主版本）。 */
  const tMain = t.split(",")[0].trim();
  const bMain = b.split(",")[0].trim();
  if (!looksLikeVersion(tMain) || !looksLikeVersion(bMain)) return !sameCaskVersion(t, b);
  return isNewer(tMain, bMain);
}

/**
 * 「**主版本**是否更新」—— 构建号上的差异不算更新。
 *
 * 用于回答「本机 Homebrew 认的元数据是否落后于目录」（`brewMetadataStale`）：
 * 那个判断只在主版本真的落后时才该成立，因为主版本相同时 `brew upgrade` 自己
 * 会把构建号升上去，拦下来只会误伤。
 *
 * 与 `caskVersionIsNewer` 的区别（这是本次事故的关键，别混用）：
 *   caskVersionIsNewer("2.190.0.55939", "2.190.0.55924") → true  （构建号变了，确实要升）
 *   caskMainIsNewer   ("2.190.0.55939", "2.190.0.55924") → false （主版本没变，不算滞后）
 *
 * 判据不靠「猜哪一段是构建号」，而是看结构：
 *   - 逐段比较，第一处不同即为结论（前面几段才是主版本层级）；
 *   - 一方是另一方的前缀时（2.190.0 vs 2.190.0.55924），**不算**更新 ——
 *     多出来的段就是构建号/子版本，主版本相同。
 *   这条正好同时满足两个方向：`2.191.0.55939` vs `2.190.0.55924`（第 2 段就不同 → 更新）
 *   与 `2.190.0.55939` vs `2.190.0.55924`（前缀关系 → 不算更新）。
 *
 * @param {string} target 目录里的 cask version
 * @param {string} base   brew 记录的已装 version
 * @returns {boolean} true = 主版本确实更新
 */
export function caskMainIsNewer(target, base) {
  const t = String(target == null ? "" : target).trim();
  const b = String(base == null ? "" : base).trim();
  if (!t || !b) return false;
  if (isBuildOnlyVersion(t) || isBuildOnlyVersion(b)) return !sameCaskVersion(t, b);
  /* 一律只取逗号前主段：逗号后段是附属编号，不参与主版本比较。 */
  const tn = versionsToNums(t.split(",")[0].trim());
  const bn = versionsToNums(b.split(",")[0].trim());
  if (!tn.length || !bn.length) return false;
  const len = Math.min(tn.length, bn.length);
  for (let i = 0; i < len; i += 1) {
    if (tn[i] === bn[i]) continue;
    /* 关键：差异出在**末段、且两侧段数都够多、且末段像构建号**时，
       那只是构建号不同，主版本没变。
       实测样本 `2.190.0.55939` vs `2.190.0.55924`：第 4 段都是大坨数字（构建号），
       属于同一主版本 2.190.0 —— brew upgrade 自己会处理，本函数必须返回 false，
       否则会把正常更新误判成「元数据未同步」并提前跳过。
       而 `2.191.0.55939` vs `2.190.0.55924` 差异发生在第 2 段（191 vs 190），
       那才是真的主版本落后。

       「段数够多」这个条件不能省：`2.884` vs `2.883` 只有 2 段，884 虽然够大
       但它是真版本号（等价于旧实现里 `nums.length <= 2` 就直接返回、不拆构建号
       的那条早退分支）。`9.0.15` 这种 3 段的同理 —— 15 是子版本不是构建号。 */
    const isLastSeg = i === len - 1;
    const enoughSegs = tn.length >= 4 && bn.length >= 4;
    if (isLastSeg && enoughSegs && looksLikeBuildNumber(tn[i]) && looksLikeBuildNumber(bn[i])) {
      return false;
    }
    /* 其余情况：第一处不同即为结论，目录更大才算更新。 */
    return tn[i] > bn[i];
  }
  /* 共同前缀完全相同：段数一样 = 同一主版本；一方更长 = 多出来的是构建号/子版本，
     主版本仍然相同，不算「主版本更新」。 */
  return false;
}

/**
 * 磁盘上的这个应用，是否已经等于（或新于）cask 记录的那一版？
 *
 * 综合 short 与 bundle 两个字段判断，避免把构建号当成新版本（见 splitCaskVersion）。
 *
 * @param {{short:string,build:string}} target cask 拆出来的目标版本
 * @param {{version:string,bundleVersion:string}} installed 磁盘上的实际版本
 * @returns {boolean} true = 已是这一版（无需更新）
 */
export function isSameOrNewerThan({ target, installed }) {
  const short = String((installed && installed.version) || "").trim();
  const build = String((installed && installed.bundleVersion) || "").trim();
  if (!target || !target.short) return false;
  if (!looksLikeVersion(short)) return false;

  // 1) 主版本短版本必须对得上（cask 的 short 就是主版本）
  if (isNewer(target.short, short)) return false; // 磁盘主版本更旧 → 需要更新
  if (isNewer(short, target.short)) return true; // 磁盘主版本更新 → 无需更新

  // 2) 主版本相同：再看构建号能否对上
  if (target.build && build) {
    const bNumeric = /^\d+$/.test(build);
    const tNumeric = /^\d+$/.test(target.build);
    if (bNumeric && tNumeric) {
      // 两边都是纯数字：按数值比较（55910 vs 55910、407 vs 407）
      return Number(build) >= Number(target.build);
    }
    /* 磁盘的 CFBundleVersion 不是数字时（WorkBuddy 写作 5.9.3，与 short 相同），
       不能用它去对 cask 的 42398134。这种情况说明这个 app 的 bundle 号并不承载
       构建信息 —— 主版本已经相同，就认为是最新（宁可少报一次更新，
       也不要反复提示「有新版本」却怎么也升不上去）。 */
    return true;
  }
  // 3) cask 没给构建号，或磁盘读不到构建号：主版本相同即可认为是最新
  return true;
}

/**
 * 从 cask 目录索引建一个「.app → cask」匹配器。
 *
 * 独立成函数是因为现在有**两个**调用方：`buildMacosItems`（组装列表）与
 * `scanMacos`（先判断某应用是否由 Homebrew 管理，从而决定要不要去查它的官网
 * Sparkle 更新源）。两边必须用同一套匹配规则，否则会出现「扫描时认为是非 Homebrew
 * 应用、于是去查了官网，组装时又匹配成 Homebrew 管理」的自相矛盾。
 */
export function createCaskMatcher({ byApp = new Map(), byToken = new Map(), brews = new Map() } = {}) {
  const brewByName = new Map();
  for (const token of brews.keys()) brewByName.set(normalizeAppKey(token), token);

  return (app) => {
    const direct = byApp.get(String(app.bundleName || "").toLowerCase());
    if (direct && direct.length) {
      return pickCask(direct, { appName: app.name, bundleName: app.bundleName, brews });
    }
    const key = normalizeAppKey(app.name || app.bundleName);
    /* 中文应用名（爱奇艺、企业微信、哔哩哔哩…）归一化后是**空串**：normalizeAppKey
       只保留 [a-z0-9]。旧实现拿空串继续往下比，`normalizeAppKey(entry.token) === ""`
       对第一个纯符号声明的 cask 恒成立，于是「爱奇艺」被错配成 `alipay-key-tool`
       （支付宝开放平台密钥工具），publisher 与 --adopt 命令一起变成错的。
       空串不是有效 key，直接放弃逐 token 比对。 */
    if (!key) return null;
    for (const entry of byToken.values()) {
      if (normalizeAppKey(entry.token) === key) return entry;
      for (const appName of entry.appNames) {
        if (normalizeAppKey(appName) === key) return entry;
      }
    }
    const token = brewByName.get(key);
    if (token) return { token, version: "", name: token, appNames: [] };
    return null;
  };
}

/**
 * 在多个候选 cask 里挑出最可能是「这个 .app 对应的那个 cask」。
 *
 * 优先级（越靠前越优先）：
 *  1. 已安装（token 出现在 brews 里）—— 已装的就是用户实际在用的那个；
 *  2. 非 deprecated / disabled；
 *  3. 主 token（不带 @nightly 这类变体后缀）；
 *  4. token 与应用名/应用文件名归一化后相等。
 */
export function pickCask(candidates, { appName, bundleName, brews = new Map() } = {}) {
  if (!Array.isArray(candidates) || !candidates.length) return null;
  const keys = new Set([normalizeAppKey(appName), normalizeAppKey(bundleName)].filter(Boolean));
  const score = (entry) => {
    let s = 0;
    if (brews.has(entry.token)) s += 100;
    if (!entry.deprecated && !entry.disabled) s += 10;
    if (entry.token === baseToken(entry.token)) s += 5;
    if (keys.has(normalizeAppKey(entry.token))) s += 3;
    for (const n of entry.appNames) if (keys.has(normalizeAppKey(n))) s += 1;
    return s;
  };
  let best = candidates[0];
  let bestScore = score(best);
  for (const candidate of candidates.slice(1)) {
    const s = score(candidate);
    if (s > bestScore) {
      best = candidate;
      bestScore = s;
    }
  }
  return best;
}

/** 名字归一化：去掉 .app、空格与标点，只留字母数字，用于 token ↔ 应用名兜底匹配。 */
export function normalizeAppKey(name) {
  return String(name || "")
    .replace(/\.app$/i, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
}

/**
 * 在标准应用目录里找 `.app`（不进入 bundle 内部，避免把框架当应用）。
 * @returns {Promise<string[]>} 绝对路径，已去重
 */
export async function listAppBundles(dirs, depth = 1) {
  const found = [];
  const seen = new Set();
  const walk = async (dir, level) => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return; // 目录不存在 / 无权限：跳过，不影响其它目录
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (/\.app$/i.test(entry.name)) {
        if (!seen.has(full)) {
          seen.add(full);
          found.push(full);
        }
        continue;
      }
      if (level > 0 && (entry.isDirectory() || entry.isSymbolicLink())) {
        await walk(full, level - 1);
      }
    }
  };
  for (const dir of dirs) await walk(dir, depth);
  return found;
}

/** 用 plutil 读 Info.plist（macOS 自带，binary plist 也能转 JSON）。 */
async function readInfoPlist(appPath) {
  const plist = join(appPath, "Contents", "Info.plist");
  const res = await runProcess("/usr/bin/plutil", ["-convert", "json", "-o", "-", plist], { timeoutMs: 15000 });
  if (!res.ok) return null;
  try {
    return JSON.parse(res.stdout);
  } catch {
    return null;
  }
}

/**
 * 读一个 `.app` 的元信息。
 * @returns {Promise<{path:string,bundleName:string,name:string,version:string,bundleId:string,appStore:boolean,system:boolean}>}
 */
export async function readAppBundle(appPath) {
  // macOS 上路径一定用 /，但单测在 Windows 上跑，两种分隔符都要能取到最后一段
  const bundleName = String(appPath).split(/[\\/]/).filter(Boolean).pop() || String(appPath);
  const info = {
    path: appPath,
    bundleName,
    name: bundleName.replace(/\.app$/i, ""),
    version: "",
    bundleId: "",
    appStore: existsSync(join(appPath, "Contents", "_MASReceipt", "receipt")),
    system: appPath.startsWith("/System/"),
  };
  const plist = await readInfoPlist(appPath);
  if (plist) {
    const short = plist.CFBundleShortVersionString;
    const bundle = plist.CFBundleVersion;
    info.version = String(short || bundle || "").trim();
    /* 构建号也要留着：Homebrew 的 cask version 是「主版本.构建号」的拼接写法
       （微信 cask=4.2.0.16,270352，磁盘 short=4.2.0 / bundle=270352）。
       判断「有没有新版」时，必须能拿 bundle 去对上 cask 串里那段构建号，
       否则 4.2.0 永远比不上 4.2.0.16，会把「已经是最新」错报成「有新版本」。 */
    info.bundleVersion = String(bundle == null ? "" : bundle).trim();
    info.bundleId = String(plist.CFBundleIdentifier || "").trim();
    const display = plist.CFBundleDisplayName || plist.CFBundleName;
    if (display) info.name = String(display).trim();
  }
  if (!info.version) {
    // plutil 失败时的兜底：defaults 直接读单个键
    const res = await runProcess(
      "/usr/bin/defaults",
      ["read", join(appPath, "Contents", "Info"), "CFBundleShortVersionString"],
      { timeoutMs: 15000 }
    );
    if (res.ok) info.version = res.stdout.trim();
  }
  return info;
}

/** 枚举并读取全部已安装应用（并发有限，避免一次开几百个进程）。 */
export async function scanAppBundles({ dirs, log, concurrency = 8 } = {}) {
  const paths = await listAppBundles(dirs || applicationDirs());
  const out = [];
  let index = 0;
  const worker = async () => {
    while (index < paths.length) {
      const current = paths[index];
      index += 1;
      try {
        out.push(await readAppBundle(current));
      } catch {
        /* 单个 bundle 读不出来不影响其它应用 */
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, paths.length || 1) }, worker));
  if (log) log("info", `在应用目录里找到 ${out.length} 个 .app`);
  return out;
}

/**
 * 读缓存的 cask 目录。
 * @param {string} file 缓存文件
 * @param {number} [now] 当前时间
 * @param {{ allowStale?: boolean }} [opts] allowStale：TTL 过了也接受（用于网络抓取失败时兜底）
 * @returns {Promise<Array|null>} 目录条目；不可用时为 null（返回形状保持不变）
 */
export async function readCatalogCache(file, now = Date.now(), opts = {}) {
  try {
    const raw = JSON.parse(await readFile(file, "utf8"));
    /* 兼容旧缓存：早期只写 {fetchedAt, list}，没有 source/count。
       这里只认 fetchedAt + list，缺的元数据交给 readCatalogCacheMeta 兜底，
       不让老缓存因为少了字段就整体失效。 */
    if (!raw || typeof raw.fetchedAt !== "number") return null;
    const age = now - raw.fetchedAt;
    if (age > (opts.allowStale ? CATALOG_STALE_MAX_MS : CATALOG_TTL_MS)) return null;
    return Array.isArray(raw.list) && raw.list.length ? raw.list : null;
  } catch {
    return null;
  }
}

/**
 * 只读缓存的「来源 / 新鲜度」元数据，不返回目录本身，也不改 readCatalogCache。
 * 供界面或告警判断「这条『已是最新』的结论依据的是哪个源、多旧的数据」。
 * 兼容旧格式：缺 source → "unknown"，缺 count → list.length。
 * @returns {Promise<{source:string, fetchedAt:number, count:number, ageMs:number, stale:boolean}|null>}
 */
export async function readCatalogCacheMeta(file, now = Date.now()) {
  try {
    const raw = JSON.parse(await readFile(file, "utf8"));
    if (!raw || typeof raw.fetchedAt !== "number" || !Array.isArray(raw.list)) return null;
    const ageMs = now - raw.fetchedAt;
    return {
      source: typeof raw.source === "string" && raw.source ? raw.source : "unknown",
      fetchedAt: raw.fetchedAt,
      count: Number.isFinite(raw.count) ? raw.count : raw.list.length,
      ageMs,
      // stale：超过 TTL 但在 30 天兜底窗口内仍会被 readCatalogCache(allowStale) 采用
      stale: ageMs > CATALOG_TTL_MS,
    };
  } catch {
    return null;
  }
}

/**
 * 抓取 cask 目录并写缓存。
 *
 * 顺序：新鲜缓存 → 官方地址 → 镜像 → 过期缓存兜底 → null（调用方降级，不中断扫描）。
 * 每个地址单独限时，绝不因为一条慢线路让整次扫描等上十几分钟。
 */
export async function fetchCaskCatalog({ file, log, warnings, fetchImpl } = {}) {
  const cacheFile = file || catalogCachePath();
  const cached = await readCatalogCache(cacheFile);
  if (cached) return cached;

  /**
   * 并发竞速取目录：官方地址与镜像同时开跑，谁先下完用谁，其余立刻取消。
   *
   * 为什么不用「依次重试」：官方线路实测 25 KB/s，串行等待等于每次扫描先干等
   * 60 秒才知道该换镜像；并发竞速时镜像通常一两秒就返回，用户几乎不感知。
   * 官方地址仍然参与竞速（网络正常时用官方数据，最权威）。
   */
  const run = fetchImpl || (async () => {
    const controllers = [];
    const failures = [];

    const attempt = (url) => new Promise((resolve, reject) => {
      const host = url.replace(/^https?:\/\//, "").split("/")[0];
      const controller = new AbortController();
      controllers.push(controller);
      runProcess(
        "/usr/bin/curl",
        ["-fsSL", "--max-time", String(CATALOG_FETCH_TIMEOUT_S), url],
        { timeoutMs: (CATALOG_FETCH_TIMEOUT_S + 15) * 1000, signal: controller.signal }
      ).then((res) => {
        if (!res.ok) {
          const why = String(res.stderr || "").trim().split("\n")[0] || `curl 退出码 ${res.code}`;
          throw new Error(`${host}: ${why}`);
        }
        const list = JSON.parse(res.stdout);
        if (!Array.isArray(list) || !list.length) throw new Error(`${host}: 内容不是 cask 目录数组`);
        // 胜者带出命中的 host，缓存据此记录「数据来自哪个源」
        resolve({ list, source: host });
      }).catch((err) => reject(new Error(String((err && err.message) || err))));
    });

    try {
      // 全部并发起跑；Promise.any 拿到第一个成功的结果（含来源）。
      const win = await Promise.any(
        CATALOG_URLS.map((url) => attempt(url).catch((err) => {
          failures.push(String((err && err.message) || err));
          throw err;
        }))
      );
      return win;
    } catch {
      throw new Error(failures.join("；") || "所有 cask 目录地址都失败");
    } finally {
      // 无论成败，取消还在跑的下载，避免白白占用带宽。
      for (const controller of controllers) {
        try { controller.abort(); } catch { /* 已结束 */ }
      }
    }
  });

  try {
    const result = await run();
    // 兼容 fetchImpl 注入：旧实现直接返回 list 数组；新竞速返回 {list, source}。
    const isWrapped = result && !Array.isArray(result) && Array.isArray(result.list);
    const list = isWrapped ? result.list : result;
    const source = isWrapped && result.source ? String(result.source) : "unknown";
    if (!Array.isArray(list) || !list.length) throw new Error("cask 目录格式不符合预期");
    try {
      await mkdir(dataDir(), { recursive: true });
      // 缓存带上来源与条数，便于日后判断「这份『已是最新』依据哪个源、是否过旧」
      await writeFile(cacheFile, JSON.stringify({ fetchedAt: Date.now(), source, count: list.length, list }), "utf8");
    } catch {
      /* 缓存写不进去不影响本次扫描 */
    }
    if (log) log("info", `已读取 Homebrew cask 目录（${list.length} 个 cask，来自 ${source}）`);
    return list;
  } catch (err) {
    const message = String((err && err.message) || err);
    // 所有地址都失败时，用过期缓存兜底：版本判断宁可略旧，也好过整屏「无法判断」。
    const stale = await readCatalogCache(cacheFile, Date.now(), { allowStale: true });
    if (stale) {
      // 明确写出「数据来自哪个源、已缓存几天」，避免用户把越来越旧的目录当成最新结论
      const meta = await readCatalogCacheMeta(cacheFile, Date.now());
      const from = (meta && meta.source) || "unknown";
      const days = meta ? Math.max(0, Math.floor(meta.ageMs / (24 * 60 * 60 * 1000))) : 0;
      const text = `读取 Homebrew cask 目录失败，改用本地过期缓存：数据来自 ${from}，已缓存 ${days} 天，版本判断可能滞后（抓取失败：${message}）`;
      if (warnings) warnings.push(text);
      if (log) log("warn", text);
      return stale;
    }
    // 连过期缓存都没有：把「上次来源」也带上，方便定位是哪条线路长期不可用
    const meta = await readCatalogCacheMeta(cacheFile, Date.now());
    const lastFrom = meta && meta.source ? `，上次来源 ${meta.source}` : "";
    if (warnings) warnings.push(`读取 Homebrew cask 目录失败（不影响列出应用，但无法判断是否有新版本${lastFrom}）：${message}`);
    if (log) log("warn", `读取 Homebrew cask 目录失败${lastFrom}：${message}`);
    return null;
  }
}

/**
 * 组装 macOS 应用列表（纯函数，便于单测）。
 *
 * @param {object} input
 * @param {Array} input.apps        已安装的 .app（scanAppBundles 的结果）
 * @param {Map<string,string>} input.brews   已装 cask：token → 已装版本
 * @param {Map<string,string>} input.outdated 可升级 cask：token → 可用版本
 * @param {{byApp:Map,byToken:Map}|null} input.catalog cask 目录索引
 * @param {Map<string,{version:string,via:string}>} [input.official]
 *        「应用自带更新源」查到的官网最新版本：key 是 `.app` 的绝对路径
 *        （见 appcast.js 的 checkAppUpdateSources）。只影响展示，不产生可执行更新。
 * @param {{available:boolean, installed:Map, outdated:Map}|null} [input.mas]
 *        `mas`（Mac App Store CLI）查到的 App Store 应用事实（见 mas.js 的 checkMasUpdates）。
 *        缺省 / available=false 时，App Store 应用保持旧行为（reason="store-managed"，不比较版本）。
 * @param {object} input.settings
 * @returns {{items:Array, warnings:string[]}}
 */
export function buildMacosItems({
  apps = [],
  brews = new Map(),
  outdated = new Map(),
  catalog = null,
  official = new Map(),
  mas = null,
  pkgPasswordless = false,
  settings = {},
}) {
  const warnings = [];
  const items = [];
  const byApp = catalog ? catalog.byApp : new Map();
  const byToken = catalog ? catalog.byToken : new Map();
  /** 已被某个 .app 认领的 cask token，避免重复列出 */
  const claimed = new Set();
  /** 已用过的 item id：一个 cask 可能声明多个 .app，必须保证 id 唯一 */
  const usedIds = new Set();

  // 没有 cask 目录时也能把「已装 cask」和 .app 对上：用 token 名归一化匹配，
  // 否则同一个应用会既作为 .app 出现、又作为 brew 条目再出现一次。
  const matchCask = createCaskMatcher({ byApp, byToken, brews });

  for (const app of apps) {
    // 注意：只有**显式**设为 false 才过滤。settings 缺字段时按默认「包含」处理，
    // 否则单测/老状态文件里缺字段会把应用整批吞掉。
    if (settings.includeStoreApps === false && app.appStore) continue;
    const cask = matchCask(app);
    const managed = Boolean(cask && brews.has(cask.token));
    // 非 Homebrew 管理的应用：默认列出（includeUnmanagedApps），关掉后只看 Homebrew 应用
    if (!managed && settings.includeUnmanagedApps === false) continue;
    if (cask && managed) claimed.add(cask.token);

    const latest = cask && looksLikeVersion(cask.version) ? cask.version : "";
    const forced = managed && outdated.get(cask.token) ? String(outdated.get(cask.token)) : "";

    /* 版本比较的三个来源，优先级从高到低：
       1. `brew outdated --greedy` 报告的版本（Homebrew 自己算的，最权威）；
       2. cask 目录里的版本（Homebrew 管理时可直接用它驱动 `brew upgrade`）；
       3. 应用自带更新源查到的版本（appcast.js，**仅用于展示**，见下方 latestFromApp）。
       前两个只对 managed 生效 —— 非 managed 的应用交给 brew 执行升级没有意义；
       第三个对谁都生效，这正是 1.3.9 要解决的「非 Homebrew 应用查不到更新」。 */
    /* 判断「cask 是否有更低的版本」不能拿 cask 串直接和磁盘比 ——
       cask 的 version 是「主版本.构建号」拼接（QQLive 2.189.0.55910、微信 4.2.0.16,270352），
       磁盘的 CFBundleShortVersionString 只有主版本（2.189.0、4.2.0）。
       直接 isNewer 会把构建号当成新版本号，于是**已经是最新**的应用被反复报「有新版本」
       （本机实测 8 个全中）。改用 isSameOrNewerThan：主版本相同且构建号对上 = 已最新。 */
    /* 1.5.5：判定「目录里这一版算不算更新」时，**优先用 brew 记录的已装版本**作参照，
       磁盘 plist 只在 brew 没有记录时兜底。原因：
         - brew 记录的版本串与目录 version 同一编号体系（微信 4.2.1.9 vs 4.2.1.98），
           可以直接比较，不需要猜哪一段是构建号；
         - 磁盘 CFBundleShortVersionString 常只有前 3 段（4.2.1），第 4 段的子版本
           会被丢掉 —— 1.3.13 与 1.5.5 两次静默漏报都出在这个方向上；
         - brew 自己 `outdated` 用的也是这套比较，本插件与 brew 的结论保持一致，
           不会出现「插件说有新版、brew upgrade 却空转」。
       这一改动让「按磁盘猜构建号」退化成兜底路径，从根上不再依赖字符串启发式。 */
    const brewRecorded = managed ? String(brews.get(cask.token) || "").trim() : "";
    const caskTarget = splitCaskVersion(latest, app);
    /* 磁盘事实与 brew 记录的分工（1.5.5 交叉裁决）：

       两个源各有盲区，单用任何一个都会骗人：
         A) 只看 brew 记录 —— 本机 `deepseek-harness` 是最典型的反例：
            brew 记录 0.2.3-alpha.2（因为最新这版不是它装的、或装完没更新记录），
            而磁盘上 `/Applications/DeepSeek Harness.app` 已经是 0.3.0-rc.1，
            目录里也是 0.3.0-rc.1。只看 brew 会报出一条**假更新**，
            用户点了必然空转（`brew upgrade` 会说 already installed）。
         B) 只看磁盘 plist —— 微信 4.2.1 vs 目录 4.2.1.98：plist 只有前 3 段，
            第 4 段的子版本被丢掉，真升级会被静默吞掉（1.5.5 修的正是这个）。

       收敛规则按「磁盘优先、brew 补位」：
         1) 磁盘能给出确定结论（plist 读得到、版本可比）时**以磁盘为准**
            —— 磁盘是用户实际在用的那份，最贴近事实。本机企业微信就是例子：
            brew 记录停在 5.0.13.95049，磁盘已是 5.0.16/95149 与目录同版，
            此时不该报更新（brew upgrade 会空转到 5.0.13 与磁盘的差里）。
         2) 磁盘读不到 / 不可比（plist 缺失、只剩前 3 段导致判定为已最新但
            brew 明确说目录更新）时，采信 brew 记录 —— 避免 B 类漏报。
       仍保留「任一源说已最新即不下发可更新」的保守方向：假更新点了必然失败，
       代价比偶发漏报更高，冲突时偏向先不动。 */
    const latestVsBrew = brewRecorded ? caskVersionIsNewer(latest, brewRecorded) : null;
    /* 磁盘能否给出**确定**结论：plist 版本可解析，且 cask 主版本可拆出来。 */
    const diskComparable = Boolean(
      latest && caskTarget.short && looksLikeVersion(app.version)
    );
    const latestVsDisk = diskComparable
      ? !isSameOrNewerThan({ target: caskTarget, installed: app })
      : null;
    /* 1.5.3：纯构建号版本（android-file-transfer 5071136、cinebench 2026）与磁盘的
       语义主版本（1.0.12）不在同一编号体系里，**没有可比性**。旧判据把它们硬凑到
       一起比，`isNewer(5071136, 1.0.12)` 恒为真 —— 已经是最新的应用被永久列为
       「有新版本」，点下去必然空转，再被复核报成「更新未生效」。
       这类版本只认 Homebrew 记录的已装版本，逐字相同即已是最新。 */
    const alreadyCurrent = isBuildOnlyVersion(latest)
      ? Boolean(latest && managed && sameCaskVersion(latest, brews.get(cask.token)))
      : /* 磁盘优先（见上方收敛规则）；磁盘不可比时退回 brew 记录。 */
        latestVsDisk !== null
        ? latestVsDisk === false
        : latestVsBrew === false;

    let available = "";
    if (managed) {
      if (forced) available = forced;
      else if (latest && looksLikeVersion(app.version) && !alreadyCurrent) available = latest;
    }

    /* 官网更新源（appcast.js）：只对**非 Homebrew 管理**的应用生效。
       managed 的行已经有 cask 目录这个更权威的来源，不必再去请求一次应用自己的
       appcast（多一次网络请求、还可能两个源对不上）。
       这里的结论**只写进 latestVersion 供展示**，绝不参与 hasUpdate ——
       查到有新版 ≠ 本插件能一键更新。 */
    const fromOfficial = !managed && app.path ? official.get(app.path) : null;
    let latestVersion = fromOfficial && looksLikeVersion(fromOfficial.version) ? fromOfficial.version : "";
    let latestNewer = Boolean(
      latestVersion && looksLikeVersion(app.version) && isNewer(latestVersion, app.version)
    );
    let latestVia = latestVersion ? String(fromOfficial.via || "") : "";

    /* unmanaged 与原判据 `reason === "not-managed"` 完全等价：非 Homebrew 管理、
       且不是系统组件 / App Store 应用。把它单独提出来给 canAdopt / adoptHint 用，
       这样下面把 reason 细分成 not-in-catalog / unknown-version 时，
       「可一键更新集合」逐位不变（1.3.11 的「勾得动、必然失败」绝不重演）。 */
    const unmanaged = Boolean(!managed && !app.system && !app.appStore);
    /* 版本是否可判断：cask 版本、磁盘版本都得是合法版本串，且已做过归一比较。
       读不出 / 不可判断时用 unknown-version 单独标注，便于 client.js 渲染更细的原因。 */
    const versionKnown = Boolean(
      looksLikeVersion(cask && cask.version) && looksLikeVersion(app.version)
    );
    let reason = null;
    if (app.system && !managed) reason = "system-component";
    else if (app.appStore && !managed) reason = "store-managed";
    else if (!managed) reason = !cask ? "not-in-catalog" : !versionKnown ? "unknown-version" : "not-managed";

    /* ---------------------------------------------------------------- *
     * 1.5.0：App Store 应用接上 mas 的真实结论。
     *
     * 旧行为：一律 reason="store-managed" → 界面「系统负责」，不比较版本。
     * 但 App Store 的自动更新默认是关的，这些应用会长期停在旧版本。
     *
     * 现在：mas list / mas outdated **不需要 root**（实测），扫描期就能读到
     * 「有没有新版」。查到新版时把它变成可执行更新（执行侧见 engine.js 的
     * runMasUpgrade）。mas 不可用 / 没读到该应用时，**逐字保持旧行为** ——
     * 不谎报「已是最新」，也不因为 mas 缺席就中断扫描。
     * ---------------------------------------------------------------- */
    const masRow = app.appStore && !managed && mas && mas.available && app.bundleId
      ? (mas.outdated.get(app.bundleId) || mas.installed.get(app.bundleId) || null)
      : null;
    const masNewer = Boolean(
      masRow && masHasUpdate({ installed: app.version, masVersion: mas.installed.get(app.bundleId)?.version, newVersion: mas.outdated.get(app.bundleId)?.newVersion })
    );
    const masAdamId = masRow && masRow.adamID ? String(masRow.adamID) : "";
    /* mas 记不到这个 App Store 应用（例如它是从别处拷进来的）→ 保持旧行为。 */
    if (masNewer && masAdamId) {
      const nextVersion = String((mas.outdated.get(app.bundleId) || {}).newVersion || "");
      available = nextVersion;
      latestVersion = nextVersion;
      latestNewer = true;
      latestVia = "mas";
      /* 免密 sudo 是否已配好由扫描期探测决定（见 engine.js）：没配好时
         执行侧必然失败，所以不能标成可一键 —— 否则重演「勾得动、点下去必然失败」。
         探测由调用方注入（mas.passwordless），这里只消费结论。 */
      if (mas.passwordless === true) reason = null;
      else reason = "store-needs-sudo";
    } else if (masRow && mas.available) {
      /* mas 认识它、且确认没有新版：这是一个**确定的**「已是最新」，不再是「不比较」。 */
      reason = "store-current";
    }

    /* 「非 Homebrew 管理」是 Mac 上最常见的状态（绝大多数应用是拖 DMG 装的）。
       能对上 cask 时，**不必**再让用户自己去终端跑命令：`brew install --cask --force <token>`
       会移除现有 .app 并装上 cask 版本，等价于「接管并升级」，本插件可以直接执行
       （engine.js 的 runMacosUpdates 会按 adoptToken 走 install --force 分支）。
       注意用 --force 而不是 --adopt：adopt 只接受「已有 app 与目标版本完全一致」，
       版本不同会报 "is different from the one being installed"，对升级场景无效
       （实测：IINA 1.4.4 用 --adopt 失败、用 --force 成功升到 1.5.0 并被 brew 接管）。 */
    const adoptToken = cask && cask.token ? String(cask.token) : "";
    /* pkg 型 cask 需要 sudo：后台进程没有终端，装不了。提前算出供 adoptHint
       与 canAuto 共用（它必须在 adoptHint 之前定义，否则 TDZ）。 */
    const needsSudo = Boolean(cask && cask.needsSudo);
    /* 只有「对得上 cask 且 cask 版本确实更新」才可一键接管升级；
       对不上 cask 的应用仍然只能手动，提示里给占位写法。 */
    const caskNewer = Boolean(adoptToken && latest && looksLikeVersion(app.version) && !alreadyCurrent);
    /* canAdopt 只看 cask 目录：它才是「brew install --force 会装成什么版本」的依据。
       不能因为 appcast 也报了新版就否定它 —— 实测 IINA 两个源都报 1.5.0，
       若拿 latestNewer 做前置条件，这条本可一键的更新会被降级成「需手动」。
       判据用 unmanaged（等价于旧的 `reason === "not-managed"`），不随 reason 细分而变。 */
    const canAdopt = Boolean(unmanaged && adoptToken && caskNewer);
    /* pkg 型 cask 需要 sudo：后台进程没有终端读不到密码，装不了。
       给它的收编提示明确写上「需在终端手动执行（需要管理员密码）」，只改文案、
       不改 needsSudo 判定（那是硬限制，别试图绕过）。 */
    const adoptHint =
      unmanaged
        ? needsSudo
          ? `brew install --cask --force ${adoptToken || "<token>"}（需在终端手动执行，需要管理员密码）`
          : adoptToken
            ? `brew install --cask --force ${adoptToken}`
            : "用 brew install --cask --force <token> 接管后可一键更新"
        : "";

    /* hasUpdate：能一键执行的更新。以前只有 Homebrew 管理的才算；现在
       「非 Homebrew 管理但 cask 目录里有更新版」也能一键（走 --force 接管），
       所以它同样计入 -- 但仍需 updateSupported 与之同步，绝不能出现
       「勾得动、点下去必然失败」的组合。 */
    /* needsSudo 已在 adoptToken 之后算出：它**不算**可一键更新 ——
       否则就是「勾得动、点下去必然失败」。界面会以「需手动」显示，并给出终端命令。 */
    /* pkg 型 cask 被 sudo 挡住时，把它从「可一键」降级成「需手动」，
       但版本信息要保留 —— 否则界面就退回「不可判断」，用户又不知道有新版本了。
       这里用 cask 目录的版本兜底到 latestVersion（来源记为 cask）。 */
    if (needsSudo && caskNewer && !latestNewer) {
      latestVersion = latest;
      latestNewer = true;
      latestVia = "cask";
    }
    const canAuto = canAdopt && !needsSudo;
    /* 1.5.0：App Store 应用的可执行性 = mas 查到了新版 **且** 免密 sudo 已就绪。
       两者缺一都只展示（latestNewer=true → 界面「需手动」），不产生可勾选的行。 */
    const masAuto = Boolean(masNewer && masAdamId && mas.passwordless === true);
    /* 1.5.0：pkg 型 cask 现在也能后台自动装了（自己下载 + 校验 cask 的官方 sha256
       + `sudo -n installer -pkg`，见 pkg-install.js）。可执行性同样取决于免密 sudo
       是否就绪 —— 没配好时 installer 必然失败，所以仍标「需手动」，
       绝不给出「勾得动、点下去必然失败」的按钮。 */
    const pkgAuto = Boolean(needsSudo && caskNewer && pkgPasswordless === true);
    const hasUpdate = Boolean((managed && available && !needsSudo) || canAuto || masAuto || pkgAuto);
    const effectiveAvailable = canAuto && !available ? latest : available;
    /* id 必须唯一：前端用 id 当 selected/React key，重复会让「勾一个全勾」、
       stats 重复计数。一个 cask 声明多个 .app 是真实存在的（microsoft-office 声明
       Word/Excel/PowerPoint/Outlook，box-tools、boxy-suite 同理），所以第一个 .app
       沿用 `brew:<token>`，后续的加 bundle 后缀区分。 */
    let id = managed ? `brew:${cask.token}` : `macapp:${app.bundleId || app.bundleName}`;
    if (managed && usedIds.has(id)) {
      const suffix = app.bundleId || app.bundleName || String(items.length);
      id = `brew:${cask.token}#${suffix}`;
      let n = 2;
      while (usedIds.has(id)) id = `brew:${cask.token}#${suffix}~${n++}`;
    }
    usedIds.add(id);
    items.push({
      id,
      name: app.name || app.bundleName,
      version: app.version || "",
      /* available = 「点一下就能升到的版本」。三条来源都会汇到这里：
         既有 Homebrew 管理（brew outdated / cask 目录），也有本插件用
         `brew install --cask --force` 接管升级的情形（canAdopt）。 */
      available: effectiveAvailable,
      /* latestVersion / latestNewer 只表示「官网有更新的版本」这一事实，
         不承诺本插件能升。它们给界面提供「需手动」这类提示，也用于排序。
         与 available 分开是刻意的：把两者混成一个字段，会让
         updateSupported 和 upgradeable 的判断跟着一起错（1.3.9 的教训）。 */
      latestVersion,
      latestNewer,
      latestVia,
      /* 非 Homebrew 应用对应的 cask token：更新时据此走 install --force 分支。
         为空表示「连 cask 都没有」，那种情况下界面不会给出可点按钮。 */
      adoptToken: canAuto ? adoptToken : "",
      canAdopt: canAuto,
      /* 该应用要装的话得走 sudo（pkg 安装器）——界面据此提示「需手动」而非给可点按钮 */
      needsSudo,
      publisher: cask ? `Homebrew cask · ${cask.token}` : app.bundleId || "",
      source: managed ? "homebrew" : app.appStore ? "appstore" : "app",
      installLocation: app.path,
      hasUpdate,
      updateSupported: hasUpdate,
      reason: hasUpdate ? null : reason,
      adoptHint,
      kind: managed ? "cask" : "app",
      /* 1.5.0：App Store 应用的 adamID —— 执行侧据此跑 `mas upgrade <adamID>`。
         只在 mas 确实认识这个应用时才有值，否则执行侧无从下手。 */
      ...(masAdamId ? { masAdamId } : {}),
      /* 1.5.0：pkg 型 cask 可一键直装时带出 token —— 执行侧据此走
         「下载 → 校验 sha256 → sudo -n installer -pkg」而不是 brew install --cask。
         没配免密时不带：那种情况下执行侧必然失败，界面也不给按钮。 */
      ...(pkgAuto ? { pkgToken: adoptToken || (cask && cask.token) || "" } : {}),
    });
  }

  // 通过 Homebrew 装的、但标准目录里没找到 .app 的（字体、命令行 cask 等）也要列出来。
  // 它们本来就由 Homebrew 管理，不受「包含非 Homebrew 应用」开关影响。
  //
  // 1.3.18：这里还要区分「本来就没有 .app 的 cask」与「声明了 .app 但磁盘上已丢失」的
  // **孤儿 cask**。后者 `brew upgrade` 在卸载旧版阶段必然报
  // `It seems the App source '...' is not there.`（moved.rb 的 move_back），旧实现把它
  // 当成普通可更新项列出，造成「勾得动、点下去必然失败」。这类行改为：
  //   hasUpdate=false / updateSupported=false / reason="app-missing"，
  // 并把磁盘缺失路径写进 missingPaths 供界面与自动清理使用。字体 / 命令行 cask
  // （没有 .app artifact）逐字保持原行为，不受影响。
  for (const [token, version] of brews) {
    if (claimed.has(token)) continue;
    const entry = byToken.get(token);
    const forced = outdated.get(token) ? String(outdated.get(token)) : "";
    const latest = entry && looksLikeVersion(entry.version) ? entry.version : "";
    let available = "";
    if (forced) available = forced;
    else if (latest && looksLikeVersion(version) && isNewer(latest, version)) available = latest;

    /* cask 目录不可用时（catalog=null）没有 appTargets/appNames，判定会退化成
       "not orphan"——此时不能凭空摘除可更新项，保持旧行为，让后续清理/错误文案兜底。 */
    const missing = entry ? caskAppMissing(entry) : { orphan: false, missingPaths: [] };
    const orphan = Boolean(entry && missing.orphan);
    const hasUpdate = Boolean(available) && !orphan;
    items.push({
      id: `brew:${token}`,
      name: entry ? entry.name : token,
      version: version || "",
      available: orphan ? "" : available,
      publisher: `Homebrew cask · ${token}`,
      source: "homebrew",
      installLocation: "",
      hasUpdate,
      updateSupported: hasUpdate,
      reason: orphan ? "app-missing" : null,
      /* 磁盘缺失路径：供 engine.js 的自动清理与 client.js 的提示文案使用。
         非孤儿行不带这个字段，state.json 结构对它们不变。 */
      ...(orphan ? { missingPaths: missing.missingPaths } : {}),
      kind: "cask",
    });
  }

  if (!catalog) {
    warnings.push("没有可用的 Homebrew cask 目录：只显示 Homebrew 报告的更新，非 Homebrew 应用无法判断是否有新版本");
  }
  /* 「包含非 Homebrew 应用」被关掉只是用户自己选的过滤条件，不是故障 ——
     不放进 warnings，否则界面会一直挂一条红色告警横幅。 */

  items.sort((a, b) => {
    // 排序：可一键更新 → 官网有新版但需手动 → 其它。让「真的有更新」的阶段排在最前，
    // 而不是混在 110 行里靠搜索找。
    const rank = (i) => (i.hasUpdate ? 0 : i.latestNewer ? 1 : 2);
    const ra = rank(a);
    const rb = rank(b);
    if (ra !== rb) return ra - rb;
    return String(a.name).localeCompare(String(b.name));
  });
  return { items, warnings };
}
