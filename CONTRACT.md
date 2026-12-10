# dsh-app-updater 契约（宿主 ↔ 客户端）

插件 id：`dsh-app-updater`　显示名：应用更新（App Updater）

> **这份文档只写机器判不了的东西**：为什么这样设计、哪些语义不能从代码读出来。
> 凡是「有哪些路由 / 哪些设置键 / 哪些 reason 值 / 谁的默认值是什么 / 轮询多少毫秒」
> 这类关于代码的事实，一律由 `test/contract.mjs` 与 `test/docs.mjs` 断言，
> 文档不再复述 —— 复述必然漂移（已经漂过：reason 枚举漏了 `store-current` 与
> `store-needs-sudo`，README 路由表漏了两条路由）。
>
> 想知道当前有哪些路由，跑 `node test/contract.mjs` 看输出，或读 `lib/index.js`。
> 改代码不改这里不会出事；改**语义**不更新这里，评审会问。

## 文件布局

模块职责的单一来源是 `README.md` 的「文件」表，由 `test/docs.mjs` 校验它与 `lib/` 逐字一致。
这里只留一句：宿主半身是 `lib/index.js`（`package.json` 的 `main` / `exports`），
浏览器半身是 `lib/client.js`（`exports["./client"]`），挂载走 `cordis.patch.yml`。

## 运行环境与引擎

- 引擎选择：Windows → `winget`；macOS → `homebrew`；其它 → `none`（扫描/更新接口返回 400）。
- 架构匹配：`settings.matchSystemArch !== false` 时，Windows 侧把 `env.wingetArch` 传给
  `winget download/upgrade --architecture`。**清单里没有该架构的包时按失败处理，不退回自动匹配** ——
  自动匹配会让 winget 挑清单里的任意架构（历史上真的把 ARM64 包装到 x64 机器上），
  与「只更新适用于本机架构的版本」冲突。macOS 侧由 Homebrew 决定 cask 架构。
- 提权（`lib/elevate.js`）：`settings.autoElevate !== false` 且当前进程没有管理员令牌时，
  安装类命令（安装包本体、`winget upgrade` 兜底）交给 `Start-Process -Verb RunAs` 的提权副本
  执行，退出码与输出写进临时文件后读回；`cancelled` 表示 UAC 被取消（1223）。
  读类命令（`winget list` / `upgrade --include-unknown` / `--version`）不提权。
- **复核为什么必须存在**：安装后必须用「安装前版本 / 安装后版本 / 目标版本」判断是否真的生效，
  退出码 0 不算成功 —— 机器级安装包在未提权时会**静默退出 0 却什么都没装**。
  `update.results[].installOk` 记录安装器自身是否报成功，`verified` 记录复核时读到的版本。
  这两个字段分开，是因为「安装器说成功」和「真的生效」是两件独立的事，合并了就没法排障。
- **Edge 为什么要特殊路径**：winget 目录里的 `Microsoft.Edge` 是企业版 MSI，与本机消费版
  安装技术不匹配（`0x8A15008E`），winget 会直接拒绝。所以改走 `MicrosoftEdgeUpdate.exe /ua`，
  再由复核轮询确认版本就位。

## 宿主 HTTP 路由

路由清单、method、`kind: "exact"`、写接口的 `confirm` / `csrfToken` 闸门与各错误码，
全部由 `test/contract.mjs` 与 `test/deny.mjs` 断言。这里只留三条**从代码读不出的判断**：

**① 准入以宿主为准，不要重复认证**（1.4.5 的教训）：宿主在分发到 handler 之前已经跑过
`webserver/authorize`，认证通过时把 `peer` 作为第三个参数交进来。拿到 `peer` 即视为已认证，
插件**不要**再自己调一次 `admit()` —— 那次重复调用在真实宿主里会抛异常，用户看到的是
「无法连接宿主：HTTP 500」，而根因跟连接毫无关系。只有在**没拿到 `peer`** 的兜底场景
（旧宿主 / 宿主没跑 auth）才走一次规范化后的 `admit()` 自查。

**② 默认拒绝，兼容模式必须显式开启**：宿主没有 `connection` 服务时，不能因为
「请求来自回环地址」就放行 —— 任何本机进程都能从回环发起请求，那等于没有准入。
必须由用户显式开启兼容模式（`allowLegacyLoopback: true` 或
`DSH_APP_UPDATER_ALLOW_LEGACY_LOOPBACK=1`），并在响应头里标明走的是这条降级路径
（`X-DSH-Admission: loopback-legacy-optin` + `X-DSH-Admission-Warning`），
让排障时一眼看出「当前没有真准入」。

**③ 写操作要有两道闸，不是一道**：`confirm: true` 防误触，`csrfToken` 防跨站。
只留 `confirm` 没用 —— 兼容模式下无凭据的跨站脚本照样能带上 `confirm: true`
驱动「下载 + 提权静默安装」。

### GET /dsh-app-updater/state.json

```jsonc
{
  "ok": true,
  "platform": "win32",
  "env": { "platform": "win32", "family": "windows", "osName": "Windows 11", "osVersion": "10.0.26300", "osBuild": "26300", "arch": "x64", "archLabel": "x64（AMD64）", "wingetArch": "x64", "cpuModel": "13th Gen Intel(R) Core(TM) i7-13700K", "cpuCount": 24 },
  "envSummary": "Windows 11（build 26300） · x64（AMD64）",
  "engine": { "id": "winget", "available": true, "version": "1.29.380" },
  "capabilities": { "scan": true, "update": true, "checkVersions": true, "storeAppsIncluded": true, "note": "" },
  "winget": { "available": true, "version": "v1.29.380", "path": "C:\\...\\winget.exe" },
  "phase": "idle",                 // idle | scanning | updating
  "scan": { "running": false, "startedAt": 0, "finishedAt": 0, "error": null },
  "update": { "running": false, "total": 0, "done": 0, "current": null, "error": null },
  "apps": { "scannedAt": 0, "stats": { "total": 0, "upgradable": 0, "unsupported": 0 }, "items": [], "engine": "winget" },
  "log": [ { "at": 0, "level": "info|warn|error|success", "text": "..." } ],
  // settings 的完整键表与默认值**不在这里抄**（抄必然漂移，历史上这份示例就漏了
  // useMas / downloadThreads / useMultiThreadDownload）。以 defaultSettings() 为准，
  // 键集合由 test/contract.mjs 断言。
  "settings": { /* 见 lib/state.js defaultSettings()，15 个键，按平台裁剪后下发 */ },
  // 写接口必须带回的 CSRF token（进程内生成、不落盘）；saveError 为最近一次写盘失败原因
  "csrfToken": "<hex>", "saveError": null,
  // 准入现状，供界面与复核确认当前走哪条路径（默认 "deny" 不会出现在能读到响应的地方）
  "admission": { "mode": "connection|connection+loopback-legacy|loopback-legacy-optin|deny", "service": true, "allowLegacyLoopback": false, "warning": null },
  // 1.4.0 起：底部版本信息区数据源（只读）。version 来自 package.json，
  // updatedAt 来自 CHANGELOG.md 顶部日期，浏览器不直接 require
  "pluginInfo": { "version": "<package.json version>", "updatedAt": "<CHANGELOG 顶部日期>", "packageName": "dsh-app-updater" },
  // 1.4.1：被记下「官网下载源 403」的应用个数（只下发计数，不暴露内部记录表）
  "sourceFailureCount": 0
}
```

`apps.items[]`（单条应用）：

```jsonc
{
  "id": "Google.Chrome",            // winget id；注册表项 "reg:<key>"；macOS 由 Homebrew 管理的是 "brew:<cask token>"，其余 "macapp:<bundle id>"
  "name": "Google Chrome",
  "version": "155.0.8059.85",       // 已安装版本，未知时 ""
  "available": "156.0.8078.48",     // 可升级到的版本，无更新时 ""
  "publisher": "Google LLC",
  "source": "winget",               // winget | msstore | registry | homebrew | appstore | app
  "installLocation": "C:\\Program Files\\Google\\Chrome\\Application",
  "hasUpdate": true,
  "updateSupported": true,          // 本插件能否驱动更新
  "reason": null,                   // null | "not-in-catalog" | "not-managed" | "unknown-version" | "pinned" | "store-managed" | "store-needs-sudo" | "store-current" | "system-component" | "arch-mismatch" | "app-missing" | "source-unavailable"
  // 1.4.1：reason="source-unavailable" 的行额外带（上次更新时官网下载源返回 403）：
  "latestNewer": true,             // 让它落进「需手动」分段并被「未收录」排除
  "latestVersion": "4.47.0.5146",
  "latestVia": "source-failure",
  "adoptHint": "发布方下载源返回 403……请等待发布方修复，或到官网手动下载新版安装",
  "sourceFailedAt": 1794563752223
  "kind": "cask",                   // null（Windows 行与未识别）| "cask" | "app"。注意：exe/msi/msix/inno
                                    // 属于另一个字段 installerType，不是这里
  // 1.3.18 起，仅 `reason: "app-missing"` 的行额外带：
  "missingPaths": ["/Applications/Thunder.app"],  // 磁盘上找不到、但 cask 声明过的 .app 路径
  "cleanedResidual": true          // 可选：本次扫描是否已自动清掉 Homebrew 残留记账
}
```

`reason` 里的 `not-managed` 是 macOS 专用：应用在标准目录里枚举到了，但不是由 Homebrew 管理
（拖 DMG / 手动安装），所以能列出、不能一键更新。`source` 的 `app` / `appstore` 同理只出现在
macOS。macOS 的扫描范围是 `/Applications`、`/Applications/Utilities`、`/System/Applications`
（及其 `Utilities`）与 `~/Applications`；装在别处的应用不在范围内。

`reason: "app-missing"`（1.3.18）：Homebrew 仍记着这个 cask，但 cask 声明的 `.app` 在磁盘上
已全部不存在（用户删掉 / 移走了应用）。`brew upgrade` 会在卸载旧版阶段报
`It seems the App source '...' is not there.` 并失败，因此这类行**不再**标为可更新
（`hasUpdate=false`、`updateSupported=false`、`available=""`），扫描时另尝试用
`brew uninstall --cask <token>` 自动清理残留记账（尽力而为，失败不影响扫描结果）。
字体 / 命令行等没有 `.app` artifact 的 cask 不受此判定影响。

### POST /dsh-app-updater/scan

body `{ "confirm": true, "force": true }` → `{ "ok": true, "started": true }`（异步；结果看 state.json / apps.json）

### GET /dsh-app-updater/apps.json

`{ "ok": true, "scannedAt": 0, "stats": {...}, "items": [App...], "warnings": ["..."] }`

### GET /dsh-app-updater/check-update（1.4.0，只读）

检查**插件自身**在 npm 上是否有新版本。宿主请求
`https://registry.npmjs.org/dsh-app-updater/latest`（Node 内置 `fetch` + 12s 超时），
取 `version` 后用 `lib/version.js` 的 `isNewer()` 与 `package.json` 的 `version` 比对。

```jsonc
// 成功
{ "ok": true, "currentVersion": "1.4.0", "latestVersion": "1.5.0", "hasUpdate": true }
// 成功且无新版本
{ "ok": true, "currentVersion": "1.4.0", "latestVersion": "1.4.0", "hasUpdate": false }
// 失败（网络异常 / 非 2xx / 解析不出版本 / 本地版本读不到）
{ "ok": false, "error": "检查更新失败：..." }
```

失败一律 `ok:false`，**不谎报「已是最新」**；界面据此给失败提示并允许重试。

### POST /dsh-app-updater/self-update（1.4.0，写路由）

body `{ "confirm": true, "csrfToken": "<来自 state.json>", "target": "1.5.0" }`。
过与其它写接口相同的 `confirm` / `csrfToken` / `method=POST` 闸门。宿主二次裁决：
`target` 必须过 semver 白名单（挡命令注入）且严格新于当前版本，否则不执行安装。

- 有新版本且执行成功 → `{ "ok": true, "message": "已更新到 v...", "targetVersion": "1.5.0", ... }`
- `target` 不新于当前版本 → `{ "ok": true, "alreadyCurrent": true, "message": "当前已是最新版本，无需更新" }`
- 非法 `target` → `400 { "ok": false, "error": "目标版本号不合法" }`
- 找不到 `dsh` / 执行失败 / 超时 → `{ "ok": false, "error": "更新失败：..." }`（不卡死按钮）

执行的是 `dsh plugin --profile web add dsh-app-updater@<target>`（参数数组、不经 shell，
`lib/proc.js` 带 180s 超时与进程组取消）。`--profile web` 与 README 的安装命令一致。

### POST /dsh-app-updater/update

body `{ "confirm": true, "csrfToken": "<来自 state.json>", "ids": ["Google.Chrome", "..."] }`
（`mode` 为历史残留字段，宿主不读取；所有写接口一律额外要求 `csrfToken`，见「写操作闸门」。）
→ `{ "ok": true, "started": true, "queued": 3 }`
（macOS 与 Windows 同构的两段式：先并发预下载（macOS 用 `brew fetch --cask` 落
Homebrew 下载缓存、并发度 3；Windows 用 `winget download` 私有目录），再串行
逐条：校验哈希（Windows）→ 静默安装（需要管理员时自动提权）→ 复核版本。
安装仍严格串行（安装锁互斥）。Edge 由 `MicrosoftEdgeUpdate.exe /ua` 处理。
`settings.dryRun` 时只下载、不安装、不复核。）

1.4.1 起，任务收尾会把「官网下载源 403」失败按 id 记进 `state.json` 的
`sourceFailures`（宿主内部，最多 200 条）；下一次扫描读取它，把命中行标为
`reason="source-unavailable"` / 「需手动」（见 `apps.items[]`），不再进「可一键更新」。
该 id 后续更新成功即清除记录、自动恢复。`winget download` 对 403 不再重试。

`update.results[]`（每条一次更新）：

```jsonc
{
  "id": "Microsoft.Edge",
  "ok": false,              // 最终结论：复核不通过就是 false，哪怕安装器报成功
  "installOk": true,        // 安装器自身是否报成功（退出码 0 / winget 成功）
  "error": "安装报告成功，但没有生效：版本没有变化（仍为 156.0.4314.50，目标 156.0.4314.58）",
  "installer": "C:\\...\\Microsoft Edge_156.0.4314.58_Machine_X64_msi_en-US.msi",
  "manifest": "C:\\...\\Microsoft Edge_156.0.4314.58_Machine_X64_msi_en-US.yaml",
  "verified": "156.0.4314.50",   // 复核时读到的已装版本
  "selfUpdater": "edgeupdate",  // 走自带更新服务时存在
  "note": "已交给 Microsoft Edge 更新服务，等待版本就位",
  "durationMs": 33288
}
```

### POST /dsh-app-updater/cancel

body `{ "confirm": true, "csrfToken": "<...>", "target": "scan|update|all" }`（`target` 默认 `"all"`，兼容旧行为）
→ `{ "ok": true, "cancelled": true, "target": "all" }`

> 旧文档写「提权副本是独立进程，取消只会停掉启动器，已经开始的安装会自己跑完」——
> 这是 1.3.5 之前的行为。当前 `lib/elevate.js` 用 `cancel.flag` + 助手脚本 `taskkill /T /F`
> **杀掉整棵提权进程树**；`lib/proc.js` 在 POSIX 上按进程组 kill。取消仍只能停掉「尚未完成」
> 的那一次，已经提交给安装器的动作无法回滚。

### POST /dsh-app-updater/settings

body `{ "confirm": true, "csrfToken": "<...>", "settings": { ... } }` → `{ "ok": true, "settings": {...} }`
（`downloadDir` 接受 Windows 盘符 / UNC **或 macOS 以 `/` 开头的 POSIX 绝对路径**。）

### POST /dsh-app-updater/open-downloads

→ `{ "ok": <bool>, "path": "...", "exists": <bool> }`。

**平台差异**：只有 Windows 会真的打开资源管理器；macOS 上 `openFolder` 不做任何事，
因此 `ok` 为 `false`（`exists` 仍如实反映目录是否存在）。别把它当成「失败」——
目录不存在时 `ok` 也会是 false，两者要靠 `exists` 区分。

## 客户端要求

`exports.inject = ["slots", "locale"]`，注册 `settings.section`（`order: 42`），
只用 `require("react")`、不引其它运行时依赖 —— 这几条由 `test/render.mjs` 的渲染自测覆盖。

以下几件事**测不出来的判断**，改界面时必须守住：

- **版本信息区是单按钮状态机**：`检查更新 → 检查中… → 立即更新 / 已是最新 / 重试 → 更新中… → 检查更新`。
  `hasUpdate` 只在「检查成功且远端版本严格更旧」时为真，是「立即更新」出现的唯一条件。
  进行中必须禁用按钮并阻止重复请求 —— 否则一次卡顿会打出两次 `dsh plugin add`。
- **`installOk` 与 `verified` 必须分开展示**：前者是安装器自己说的，后者是复核读到的。
  把两者合并成「成功/失败」就再也看不出「安装器报成功但没生效」这个最常见的真实故障。
  `unverifiable`（读不到已装版本）必须单列为「已安装·未复核」，不能算成功也不能算失败。
- **来源是状态单元格里的徽章，不是独立列**：多一列会把表格挤到放不下应用名。
