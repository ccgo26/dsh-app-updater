# 更新日志

## [1.5.7] — 2026-12-27

### 适配：DSH 0.4.x —— 安装闸门从「拒绝」变成「接受」

**现场**：本机 DSH 桌面端已升级到 `0.4.0-rc.1`（npm `@deepseek-ai/dsh` 的 `next` tag），
profile 里的 `dsh-app-updater@1.5.6` 在 `list_bundles` 中报 `incompatible-version`：
`engines.dsh` 是 `>=0.1.5-rc.1 <0.2.0-0 || >=0.2.0-rc.2 <0.4.0-0`，
上界 `<0.4.0-0` 把 `0.4.0-rc.1` 也拦在门外。

**修法**：把 0.2+ 子句的上界从 `<0.4.0-0` 放到 `<0.5.0-0`，覆盖 `0.4.0-alpha.x`、
`0.4.0-rc.1` 及后续 `0.4.x`；下界与 0.1/0.2 两条旧版本线不动。
逐条核对安装版 `docs/upgrade-guide` 从 `v0.3.0-rc.1` 到 `v0.4.0-alpha.3` 的全部条目，
并直接读了 `0.4.0-rc.1` 的宿主与客户端源码；本插件依赖的三条面都还在：

| 依赖面 | 0.4.0-rc.1 状态 |
|---|---|
| `ctx.inject(["webServer"])` + `webServer.register` | 保留；`WebRoute` 的 `auth` 与 `handler(req, res, peer)` 签名不变（`dsh-host-webserver/src/index.ts`） |
| `connection.admit(request)` 准入 | 保留（`dsh-client-connection/src/rpc-host.ts`） |
| 客户端 `settings.section` slot | 保留（`dsh-client-ui-settings/client/contract/slots.ts`） |

另：`package.json` 的 `dsh.client.inject` 仍列着 `@deepseek-ai/dsh-client-runtime`（该包止步于
`0.1.1-rc.2`，0.4.0 安装包里已没有它）；客户端加载器对不在图里的 `inject` 项直接跳过
（`dsh-client-modules/src/client/system.ts`），不影响加载，本次不动清单。

**测试**：`test/contract.mjs` 的版本线断言加入 `0.4.0-alpha.1`、`0.4.0-alpha.3`、`0.4.0-rc.1`、
`0.4.0`、`0.4.5`；原来「必须拦住 0.4.0-rc.1」的断言改为拦住下一条未适配主线 `0.5.0-rc.1`。
`npm test` 五套与 `npm run release:check` 全绿。

## [1.5.6] — 2026-12-15

### 修复：macOS 上点「全部更新」后，界面永远停在「准备中 0%」

**现场**（macOS 27 / Apple Silicon / Homebrew 7.0.21）：设置 → 应用更新点
「全部更新」，12 个应用，界面从第 1 分钟到第 11 分钟一直是

```
[准备中]  0/12  正在准备…  0%
```

用户看到的是「卡死了」。但查下去，`state.json` 里这个任务其实是
`running: true`、`startedAt` 是 11 分钟前、`results` 一条都没有；
而 `~/Library/Caches/Homebrew/downloads/*.incomplete` 一直在长大
（Firefox 从 131 MB 涨到 149 MB，腾讯会议的包已经下完）。
**后台在正常干活，是进度没人报。**

等它跑完再回头看，更能说明问题：

```json
{"running": false, "total": 12, "done": 12, "phase": "prepare", "percent": 0}
```

12 个应用全部处理完（10 个成功、2 个如实报错），进度字段却还是
`prepare / 0` —— 从按下按钮到任务结束，这两个值**一次都没有被写过**。

**根因**：1.5.1 那套「下载 45% + 安装 55%」的加权进度模型，被写在了
`runUpdates` 的 **Windows 分支内部**，macOS 分支走了完全独立的一条路：

```js
// lib/engine.js 的 runMacosUpdates，旧实现全程只有这一种上报
onProgress({ running: true, total: queue.length, done: index - 1, current: token });
```

一个 `phase` 都不带、一个 `percent` 都不带。而 `store.state.update` 在
`startUpdate` 里被初始化成 `phase: "prepare" / percent: 0`，此后**再没有人覆盖它**。
界面照着这两个字段渲染徽标与百分比，于是永远显示「准备中 0%」。
`done` 也只在安装阶段才涨，而预下载（实测占总时长八成以上）连 `done` 都不动。

**改法**

- **把进度模型提到两个分支之外**（`createProgressReporter`），Windows 与
  macOS 共用一份。分支里再也不能各写一套 —— 这次缺陷就是这么来的。
  新增断言直接钉住「整个文件只允许出现一次 `ITEM_DOWNLOAD_WEIGHT`」。
- **macOS 预下载接入真实字节进度**。`brew fetch` 不吐字节数，但它把数据写进
  一个路径可算的缓存文件（`brew --cache --cask <token>`），下载中是同名
  `.incomplete`。实测缓存名正是 `sha256(url)--<basename>`：

  ```
  printf '%s' '<cask url>' | shasum -a 256
  → d2666caee40a59055e3653399a4aecb3d4e14d14e826d628ae67adf5bf0744c2
  brew --cache --cask firefox
  → …/d2666caee40a59055e3653399a4aecb3d4e14d14e826d628ae67adf5bf0744c2--Firefox 162.0.dmg
  ```

  所以每秒读一次文件大小即可，不必自己算哈希。总长度用一次 HEAD 取
  `Content-Length`，给百分比当分母。
- **macOS 安装阶段**全部改走 `beginInstall` / `finishInstall`，每个分支
  （mas / pkg 直装 / brew upgrade / 各类跳过）都带上 `phase: "install"`
  与 `installIndex`，副行能显示「第 N / M 个」。收尾走 `finishAll`，
  显式置 `done` / `100%`。
- **下载失败项也把下载权重走满**，否则总进度永远停在 97% 之类的位置。

**过程中发现并修掉的两个自身缺陷**

1. **HEAD 的 403 错误页被当成包大小。** 第一版直接采信 `Content-Length`，
   而 bilibili 的 cask URL 对 HEAD 回 `403` + 238 字节 HTML，于是
   「已下载 191 MB / 总长 238 字节」算出 **80547463%**。改为把 HTTP 状态码
   一起取回、**只有 2xx 才采信长度**；非 2xx 一律当「未知」，退回
   「只报已下载字节、不推进百分比」。
2. **总字节未知时不能拿 0 当分母。** postman 的下载地址是 chunked 传输、
   压根没有 `Content-Length`（实测 HEAD 200 但无该头）。旧写法会把
   `dl` 直接算成 0 或 1，进度条要么不动要么瞬间跳满。改为
   `if (total > 0)` 才更新比例，未知时保持已有进度、只报字节。

**验证**

- 实机跑过三个真实 cask：`firefox` / `wechat` / `anydesk` 的
  「缓存文件大小」与 HEAD 取到的总长**逐字节相等**（168943932 / 523594295 /
  26894345）；`bilibili`（HEAD 403）与 `postman`（chunked）正确降级为「总长未知」。
- 新增行为断言：真的驱动一遍状态机，断言阶段序列是
  `prepare → download → install → done`、百分比单调不减且落在 `[0,100]`、
  下载进行中会落在 `(0,45)` 区间（**直接反证「恒为 0%」**）、
  收尾是 `done / 100% / running:false`。
- 两条回归断言都做过「把代码改回缺陷写法，确认测试会红」的反向验证：
  退回裸 `onProgress` → 「macOS 起始上报 phase=prepare」红；
  在分支里插回一份 `ITEM_DOWNLOAD_WEIGHT` → 「只定义一次」红。

### 兼容性

- `state.update` 的字段语义不变（`phase / percent / bytesLoaded / bytesTotal /
  speedBps / installIndex` 都还是老名字），老前端无需改动。
- 本轮改的是**上报**，不改任何「装了什么、成没成功」的判定：
  macOS 的复核逻辑（`evaluateMacosUpdate`）、pkg 直装的 sha256 校验、
  mas 的升级路径都原样未动。
- `createProgressReporter` 已导出，供测试驱动；生产路径仍只在两个分支内部调用。

## [1.5.5] — 2026-12-14

### 修复：「检测中…」之后检测不到可用更新 —— 带逗号的 cask 版本被切短主版本

**现场**：设置 → 应用更新页点「刷新检测」，扫描跑完却看不到应有的更新；
另外状态栏长期停在「共 0 个应用 · 扫描中…」，与磁盘上的扫描结果对不上。

**根因**（`lib/macos.js` 的 `splitCaskVersion`）：它要把 cask 的
`version`（主版本 + 构建号拼接）拆成「主版本 / 构建号」，好和磁盘的
`CFBundleShortVersionString` 比。旧实现用了一条**反向**的启发式：

```js
const hasTrailingHash = /,[0-9]+$/.test(raw);   // 「末尾逗号 + 纯数字」
// 命中就认为末段是构建号，把它从主版本里切走
```

Homebrew 恰恰用「逗号后跟数字」表示 **build/revision**（`4.2.0.16,270352`），
而不是表示「逗号前那段是构建号」。于是**只要版本串带逗号，逗号前主段的
最后一段就被误切走**：

| cask version | 旧代码切出的主版本 | 正确主版本 | 后果 |
|---|---|---|---|
| `9.0.15,60835758` | `9.0` | `9.0.15` | 钉钉 9.0.10→9.0.15 被判「已是最新」 |
| `12.1.30313,0024.31300027` | `12.1` | `12.1.30313` | WPS 29697→30313 被判「已是最新」 |
| `3.9.0,573639681` | `3.9` | `3.9.0` | 汽水音乐被静默吞掉 |
| `0.1.6425` | `0.1` | `0.1.6425` | magpie 被静默吞掉 |

切短后的主版本比磁盘的「更小」，`isSameOrNewerThan` 随即走进
「磁盘主版本更新 → 无需更新」分支直接返回 `true`。**影响面**：本机 cask 目录
7924 个条目里 833 个带逗号，其中 **423 个被切错**。

**修法**：不再靠字符串形状猜，改用磁盘事实反推，并引入一条不依赖启发式的主判据
（`caskVersionIsNewer`：拿目录版本直接和 `brew list --cask --versions` 记录的
已装版本比 —— 两者是同一编号体系，本来就可以直接比）。

`splitCaskVersion(raw, installed)` 现在的判据顺序：

1. 主版本带 `_` / `+`（QQ `7.0.0_260812_01`）→ 整体就是主版本，不再拆；
2. 磁盘短版本是 cask 主段的严格前缀，且多出的段「像构建号」→ 多出的段是构建号
   （微信 `4.2.0.16` ↔ 磁盘 `4.2.0`）；
3. 末段能与磁盘 `CFBundleVersion` 对上 → 末段是构建号（qqlive `2.189.0.55910`）；
4. 都对不上 → 它就是主版本本身（wpsoffice 的 `30313` 不是构建号）。

同时收紧了两个边界：

- **单字符末段不参与 bundle 后缀匹配**。`162.0` 的 `0` 曾被
  `'16126.11.30'.endsWith('0')` 命中，把 Firefox 的主版本砍成 `162`，
  于是「162.0 vs 磁盘 161.0.1」被判成已是最新（又一类静默漏报）。
- **磁盘优先的收敛规则**：只看 brew 记录会造出假更新（本机 `deepseek-harness`
  的 brew 记录停在 `0.2.3-alpha.2`，而磁盘已是 `0.3.0-rc.1`）；只看磁盘 plist
  会漏掉第 4 段的真升级。现在磁盘能给出确定结论时以磁盘为准，磁盘不可比时退回
  brew 记录，两个方向都不再单点失效。

**效果**（本机同一份数据，同一套扫描）：可一键更新由 **8** 项变为 **11** 项，
找回钉钉 → 需手动、WPS 29697→30313、magpie 3305→6425、微信 4.2.1→4.2.1.98；
同时**去掉**两条假更新（`deepseek-harness`、企业微信 —— 二者磁盘已是最新，
旧版把它们列成可更新，点下去必然空转）。

### 修复：复核侧复用同一套被切短的主版本，会把可执行的更新提前跳过

`brewMetadataStale`（判断「本机 Homebrew 元数据是否落后于目录」）和
`evaluateMacosUpdate`（装后复核）原来都调 `splitCaskVersion(...).short`，
于是同一个切短错误在这里二次发作：`wpsoffice 12.1.30313` 被砍成 `12.1`、
钉钉 `9.0.15` 被砍成 `9.0`，前者导致「元数据未同步，跳过」的误判，
后者导致装后复核把成功报成「更新未生效」。

新增 `caskMainIsNewer`：只在**主版本**落后时才算滞后，构建号差异
（`2.190.0.55939` vs `2.190.0.55924`）一律不算 —— 那种情况 `brew upgrade`
自己会升上去，拦下来只会误伤。判据是「逐段比较，第一处不同即结论；
差异出在末段且两侧段数都够多、末段像构建号时，视为构建号差异」。

### 修复：`brew outdated` 读不懂的条目被写进空串，成了无人可查的幽灵状态

`parseBrewOutdated` 对读不到目标版本的条目会 `set(token, "")`：
`outdated.has(token)` 为真，但 `if (forced)` 为假 —— 既不算更新、也不报警。
现在这类条目直接跳过，并让调用方把差额如实报出来：
「Homebrew 报告 N 个 cask 有新版本，但其中 M 个读不出目标版本」。
同时补齐 Homebrew 换过的两套字段形态（`current_version` / `current_versions`）。

### 修复：官网更新源的进度日志把「没有源」和「查询失败」混成一句「0/36」

非 Homebrew 应用的官网源查询日志原来写成 `已查询 0/36`。但本机 36 个目标里
只有 4 个应用真带 Sparkle appcast / Electron app-update.yml ——
绝大多数应用压根没有这个文件，那不是故障。现在分成三类如实统计：
「N 个查到官网版本 / M 个没有自带更新源（正常）/ K 个有源但读取失败」，
并只在真的存在失败时给一条 warn。

### 修复：`state.json` 里未声明的设置键永久残留并回传给前端

真实 `~/.dsh/dsh-app-updater/state.json` 里躺着测试专用的 `checkUpdateTimeoutMs`：
`updateSettings` 会拒绝**新写入**未声明的键，但**已经躺在文件里的**谁都不清，
于是它被 `/state.json` 原样下发，界面与文档都看不出它做什么。
`load()` 现在会丢弃所有不在 `defaultSettings()` 里的键，并留一条日志说明丢了哪些
（不静默消失）。平台专属键的裁剪逻辑逐位不变。

### 修复：版本列被哈希尾巴占满，看不到「能升到哪一版」

cask 的 `available` 常带提交哈希（Microsoft Edge 的
`159.0.4402.55,fbca0922-9e63-4dc1-8060-76d4e588a8ff` 有 50 字符），窄列里只看得到
前半截。界面改为只显示主版本，完整串放进 `title` 悬停可查；
**裁剪只用于展示**，判定与传给后端的值一律仍是原始串。

### 修复：CI 自动发版被 npm 侧 OIDC 单点卡死 —— 加回退通道

**现场**：v1.5.5 的 CI 前 6 步（测试 / 版本一致性 / 打包 / 建 GitHub Release /
资产名断言）全部通过，只在最后一步 `npm publish` 报 `ENEEDAUTH`。

排查排除了代码侧的全部嫌疑：npm 11.21.3、node 22.23.5 都满足 OIDC 的硬要求；
`.npmrc` 没有静态凭据残留；`setup-node` 也没设 `registry-url`。
问题在 npm 侧的 Trusted Publishing 绑定没生效 —— 而且**这条不能靠 CLI 修**：

```
$ npm trust github dsh-app-updater --file release.yml --repo ccgo26/dsh-app-updater --allow-publish
403 … "Granular access tokens that bypass two-factor authentication may not perform this action"
```

账户级操作必须真过 2FA，持有「绕过 2FA」的 GAT 做不了
（<https://gh.io/npm-gat-bypass2fa-deprecation>）。也就是说它只能在网页人工修。

**修法**：不让发版依赖单点。`Publish to npm` 按顺序走两条通道：

| 顺序 | 条件 | 行为 |
|---|---|---|
| ① OIDC | 没有 `NPM_TOKEN` secret | `npm publish` 靠 GitHub OIDC 换票，provenance 自动生成 |
| ② 回退 | secret 已配置 | token 写进 `$RUNNER_TEMP` 的临时 `.npmrc`，用 `NPM_CONFIG_USERCONFIG` 注入，命令结束由 `trap` 删除 |

顺带守住两条既有硬约束（`test/docs.mjs` 有断言）：仍**不设** `registry-url`
（否则会写一行空 `_authToken` 抢在 OIDC 之前认证），也**不传** `--provenance`。

**代价要说清楚**：经回退通道发布的版本**没有 provenance 证明**
（`/-/npm/v1/attestations/dsh-app-updater@<version>` 返回 404，1.5.4 与 1.5.5 都是
这种情况，因为二者都是手动发的基础包）。修好 Trusted Publishing 后执行
`gh secret delete NPM_TOKEN` 即可回到纯 OIDC 路径并恢复来源可追溯。

## [1.5.4] — 2026-12-12

### 适配：DSH 0.3.x —— 安装闸门从「拒绝」变成「接受」

**现场**：本机 DSH 桌面端已跑到 `0.2.3-alpha.2`，npm 上 `next` 是 `0.3.0-rc.1`，
而 `engines.dsh` 的上界还是 `<0.3.0-0`。

这条范围是**安装闸门**，不是文档里的说明：宿主按
`semver.satisfies(runtime, range, { includePrerelease: true })` 判定，
不满足就返回 `incompatible-version`，插件根本装不上、也激活不了。

`<0.3.0-0` 的含义比看上去窄：它把 `0.3.0-alpha.1`、`0.3.0-rc.1`、`0.3.0` 全部拒掉。
也就是说 0.3 一发布，这个插件在所有新版本上都装不上 —— 而前端一切正常，
只在安装那一步被拒，最不容易在开发时发现。

**修法**：上界放到 `<0.4.0-0`，覆盖 `0.3.0-0` 到 `0.3.x` 全部版本；下界与 0.2 线不动。
逐条核对过 0.3.0-rc.1 的 upgrade-guide（`v0.2.3-alpha.2` 到 `v0.3.0-alpha.1` 共 70 余项破坏性变更），
本插件只依赖两条宿主面，两条都还在：

| 依赖面 | 0.3.0-rc.1 状态 |
|---|---|
| `ctx.inject(["webServer"])` + `webServer.register` | 保留（`dsh-web-app` 的 `inject` 仍是 `["webServer"]`） |
| 客户端 `settings.section` slot | 保留，注册形态完全一致 |

所以浏览器半身与宿主半身**无需改代码**，这次只是把闸门开对。

### 修复：桌面端「立即更新」装进一个不存在的 profile，还报成功

**根因**：自更新命令写死了 `--profile web`。但插件在桌面端装在 `desktop` profile 里，
桌面端点「立即更新」时执行的是 `dsh plugin --profile web add …`：

- 命令退出码 0（web profile 在本机根本不存在，pnpm 自己把它建了出来）；
- 界面报「已更新到 vX」；
- 真正在跑的 `desktop` profile 一个字节都没变，用户看到的还是旧版本。

这正是本仓库明令禁止的「失败撒谎」。

**修法**：新增 `detectProfile()`，按宿主注入的 `DSH_PROFILE` 探测真实 profile，
读不到才退回 `web`；`buildSelfUpdateCommand()` 改为按探测结果拼命令。

这里有个反直觉的坑：**不能**简单把 `web` 换成 `desktop`。`dsh plugin` 对 desktop 是硬拒绝——

```
error: profile "desktop" is managed exclusively by the Electron application
```

所以桌面端 `buildSelfUpdateCommand()` 返回 `null`，`/self-update` 据此返回
`needsDesktopUpdate: true` 并说明「请用打开更新窗口更新应用本体，插件随应用一起更新」，
而不是拼一条注定失败的命令再报成功。

### 契约：`engines.dsh` 从此有断言守着

这条规则此前**没有任何测试**，所以 0.3.0-rc.1 发布了也没人发现装不上。
`test/contract.mjs` 新增 11 条断言：9 个已发布版本必须被接受、0.4.0-rc.1 必须被拦住。

断言的是「范围对每个版本的判定结果」，不是范围字符串本身 —— 改范围可以被检查，
但绕不过语义。仓库零依赖，判定器用 `lib/version.js` 的比较原语实现，
并已与真实 `semver` 的 `includePrerelease` 结果逐条交叉验证（19 个版本，0 处不一致）。

### 修复：CI 在 Linux 上一直红着的那条断言

`platformFamily()` 的断言假设 CI 跑在 Windows/macOS：

```js
ok(fam === realFamily, "platformFamily() 用真实平台而非陈旧 env");
```

但 CI 是 `ubuntu-latest`，`platformFamily("linux")` 按设计返回 `other`，
此时实现会**故意**回落到 `state.json` 里的 env（这正是它注释里写明的约定）。
于是这条在 Linux 上恒失败 —— 而本机是 macOS，永远看不到。

不是实现错，是断言漏了 `other` 这一支。改成按真实平台分三支断言：
`windows` / `macos` 忽略陈旧 env、`other` 按约定回落，
并用注入 `process.platform` 的方式在本机逐个验证过（三个分支全过）。

同一类问题还有第二处：`test/deny.mjs` 用 `/scan` 当载体验「过了 CSRF 闸门后写请求被接受」，
而 `/scan` 前面还有 `platformGuard`，Linux 上先被拒：
`当前系统 linux 暂不支持（本插件面向 Windows 与 macOS）`。
它验的是 CSRF 语义，不该夹带平台假设 —— 改用 `/cancel`（同属写接口、同样过闸门、与平台无关），
语义不变，并在模拟 `process.platform = "linux"` 下实跑确认 28/28 通过。

这两条都与本次适配无关，但它们挡着发版：`release.yml` 的第一道闸就是 `npm test`。

## [1.5.3] — 2026-12-08

### 修复：纯构建号型 cask 被永久误报「有新版本」，点更新后又误报「更新未生效」

**现场**（本机截图，`brew:android-file-transfer`）：

```
上次更新：成功 0 / 1（1 个失败）
Android File Transfer — 更新未生效：装前 1.0.12，装后仍为 1.0.12，目标 5071136
```

**根因**：这个 cask 的 `version` 是 `5071136` —— 一个**纯构建号**，不含语义主版本。
而磁盘上有两个版本字段：

| 字段 | 值 |
|---|---|
| `CFBundleShortVersionString`（主版本） | `1.0.12` |
| `CFBundleVersion`（构建号） | `1.0.507.1136` |
| cask `version` / `brew list` 记录 | `5071136` |

`5071136` 与 `1.0.12` **不在同一个编号体系里**，两者之间不存在「谁更新」的语义。
旧实现把它当语义版本直接比，`isNewer(5071136, 1.0.12)` 恒为真，于是：

1. 扫描报「有新版本」→ 用户勾选更新；
2. `brew upgrade` 读到自己记录的版本已经等于目录版本，**空转 0.3 秒退出 0**
   （打印 `Warning: Not upgrading ..., the latest version is already installed`）；
3. 复核又用同一套错位比较，得出「装后仍是 1.0.12、没达到 5071136」→ 报**失败**。

结果是一个修不掉的红点：无论点多少次都是「失败」，而应用其实一直是最新的。
同一类问题在 cask 目录里有 **111 个**（62 个带 `.app`），包括 `sublime-text`（4215）、
`cinebench`（2026）、`mailmate`（5673）、`wezterm`（20240203-110809）等。

**修法**：新增 `isBuildOnlyVersion()` 识别「整串只有一个数字」的版本；
这类版本与磁盘语义版本**不可比**，判定一律只认逐字相等。

- 扫描侧（`buildMacosItems`）：纯构建号版本只比「cask 目录版本 == brew 记录的已装版本」，
  逐字相同即已是最新；不同才报可更新。**不再调用** `isSameOrNewerThan` 跨体系比较。
- 复核侧（`evaluateMacosUpdate`）：目标为纯构建号时，只接受两种确定性证据 ——
  ① brew 记录的版本逐字等于目标；② 磁盘 `CFBundleVersion` 里含该构建号
  （`1.0.507.1136` 的构建号被点号拆成 `507`/`1136`，按「去点号后以目标结尾」匹配）。
  两者都无时降级为「已安装·未复核」并说清原因，**不再谎报失败**。
- 预检侧（`brewMetadataStale`）：纯构建号只问是否逐字相同，
  不再因为 `isNewer(5071136, 1.0.12)` 恒真而误报「本机 Homebrew 元数据未同步，请执行 brew update」。

**新增 19 条单测**覆盖现场回放与反向守卫（真有新构建号时必须仍报得出来），
`unit.mjs` 873/873、`render.mjs` 147/147、`deny.mjs` 28/28 全过。

**真机 A/B 验证**（本机 119 个 `.app` / 20 个 cask）：

| | 可一键更新 | Android File Transfer |
|---|---|---|
| 修复前 | 1 个 | `hasUpdate=true`，目标 `5071136`（误报） |
| 修复后 | 0 个 | `hasUpdate=false`（正确，本机就是最新版） |

其余 19 个 cask 的判定逐位不变 —— 没有把「真有更新」一起吃掉。

## [1.5.2] — 2026-12-08

### 新增：pkg 型 cask 直装（带官方 sha256 校验）

**问题**：`brew install --cask` 对 pkg 型 cask（awesun、uuremote）会调
`/usr/bin/sudo /usr/sbin/installer -pkg`，后台进程没有终端、sudo 读不到密码，
所以这类应用只能显示「需手动」。

**做法**：插件自己执行同一条 `installer` 命令，但走完整的校验链：

1. 从 cask 目录读 `url` 与**官方 `sha256`**；
2. 下载（pkg 可能直接在 URL 里，也可能藏在 `.dmg` 内 —— 后者先 `hdiutil` 挂载再取出）；
3. **校验 sha256**，不一致就拒绝安装；
4. 备份现有 `.app`（`cp --recursive`；`copyFile` 对 `.app` 目录会报 `ENOTSUP`）；
5. `sudo -n installer -pkg <pkg> -target /`（参数与 Homebrew `cask/artifact/pkg.rb` 一致）；
6. 执行 cask 的 `postflight_steps`（pkg 的 postinstall 会自己拉起应用，装完关掉它）；
7. 读磁盘版本复核；失败时还原备份，`finally` 卸载 dmg 并清理临时目录。

**可执行性仍取决于免密 sudo**：扫描期用 `sudo -n installer -help` 探测（与执行同一
命令形态、无副作用）。没配免密时该行仍标「需手动」—— 不重演「勾得动、点下去必然失败」。

**实测**：下载 uuyc pkg 8.1s、awesun dmg 15.3s，sha256 均与 brew 官方值**逐位一致**；
awesun 的 dmg 内成功定位 `AweSun.pkg`。修掉两个 bug：挂载点解析原按「最后一个以 /
开头的字段」取，多分区 dmg 会取错（改为按制表符切列取第 3 列，并排除 `/dev/` 设备
节点）；卸载原用已废弃的 `hdiutil detach -force`（改用 `diskutil eject force`）。

**新增 61 条单测**（artifacts 解析 / sha256 / 下载 / 挂载点解析 / findPkgIn / 备份 /
installer 提权语义 / `buildMacosItems` 接入），`unit.mjs` 711/711 全过。

### 调研结论：不做「官网直下安装包」

用户要求为 16 个无 cask 应用做官网直装。用浏览器自动化拿到真实下载地址后实测：

| 应用 | 实测结果 |
|---|---|
| ToDesk | 官方包能下载能挂载，但 dmg 内是 `ToDesk_Installer.app`（`com.todesk.downloader`）—— **GUI 下载器**，`--help` 无输出、无 `silent`/`quiet` 参数，必须用户交互 |
| ToDesk（curl 直接抓） | 返回**混淆的 JS 反爬脚本**（含 `EO_Bot_Ssid`），不是安装包 |
| DeepSeek | `~/Applications/Edge Apps.localized/DeepSeek.app` —— **Edge 里的 PWA**，没有安装包概念 |
| i4Tools / Quark / DevEco | 猜测 URL 全部 404 / 403 / 连接失败；官网 JS 动态渲染 |

官网直装**没有通用解法**：封装方式各异（GUI 下载器 / 私有安装器 / PWA / 动态签名 URL），
且普遍**没有可核对的校验和** —— 无法保证下载到的是未被篡改的包。可靠路径是纳入
Homebrew（社区 cask 或自己提 PR），之后走插件现有通道并享受 sha256 校验。

### 新增：App Store 应用用 mas 比较并更新（不再一律「系统负责」）

**问题**：macOS 侧把 App Store 应用一律标成「系统负责」，理由是「由 App Store 自己
负责升级」。但 **App Store 的自动更新默认是关的**（系统设置 → App Store → 自动更新），
这些应用会长期停在旧版本，而插件一句「不负责比较」了事 —— 用户既看不到有新版，
也没有任何一键途径。

**做法**：接入 [`mas`](https://github.com/mas-cli/mas)（Mac App Store CLI）。

- 扫描期并发跑 `mas list --json` 与 `mas outdated --json`（**都不需要 root**，
  实测 0.5s），App Store 应用从此有真实状态：
  - mas 确认无新版 → `store-current`，界面显示**确定的**「已是最新」；
  - mas 报有新版 → 显示可升到的版本（`latestVia: "mas"`）。
- 执行期对这类应用走 `sudo -n mas upgrade <adamID>`（不是 brew）。
- 新增设置项 **「App Store 自动更新（mas）」**（macOS 专属，默认开启），关闭后
  退回旧行为。

**关键边界（不重演「勾得动、点下去必然失败」）**：`mas upgrade` 需要 root（mas 7.0
help 原文 `Requires root privileges to update apps`，内部调 `/usr/bin/sudo`），
而后台进程没有终端、sudo 读不到密码。因此**扫描期就探测免密 sudo 是否就绪**
（`sudo -n mas upgrade --help`：与执行同一命令形态、但 `--help` 无副作用）：

| 免密 sudo | 该行状态 |
|---|---|
| 已就绪 | 「有新版本」，可勾选一键更新 |
| 未配置 | 「需手动」，悬停给可复制的 `sudo mas upgrade <adamID>` |

探测/执行都用 `sudo -n`（non-interactive）：需要密码时**立刻失败**而不是挂起等输入，
所以不会出现「点了没反应」；也**不使用 `sudo -S` 喂密码** —— 插件不处理明文管理员密码。

**实测（本机 macOS 27.2.1 / mas 7.0.0）**：8 个 App Store 应用全部获得真实状态，
其中「鸿蒙星河互联」1.0.8 → 2.0.1 正确显示为有新版；未配免密时如实标为「需手动」。
`mas list` 的 `bundleID` 与插件枚举的 `CFBundleIdentifier` 实测 8/8 全对上。

**兼容性**：mas 不存在、命令失败、或 mas 不认识某个应用时，**逐字保持旧行为**
（`reason="store-managed"`，不比较版本、不谎报「已是最新」），不中断扫描。

**新增 48 条单测**（解析 / 判定 / 命令语义 / `buildMacosItems` 接入 / 设置项平台归属），
`unit.mjs` 650/650 全过；`render.mjs` 的 macOS 开关数断言随之更新为 7。

**文档**：README 新增「1.5.2 起：App Store 应用用 mas 比较并更新」一节，含免密 sudo
的配置命令（写稳定的 `/opt/homebrew/bin/mas` 符号链接路径而非 Cellar 真实路径，
否则 Homebrew 升级 mas 后规则失效）及其安全代价说明。


## [1.5.1] — 2026-12-04

### 进度条：下载与安装都进同一条，不再是「0/2 卡在 50% 不动」

现场（Windows 11 / x64 / winget 1.29.380，更新抖音 + 企业微信）：进度条显示
「1/2 正在处理 Tencent.WeCom 50%」，然后长时间不动。

三个独立的问题叠在一起：

**一、进度条只反映「安装了几个」，不反映「正在下载」。**

旧实现 `percent = done / total`，`done` 只在**装完一个应用**时才 +1。
而下载占总时长的八成以上，那段时间 `done` 一直是 0 → 界面恒为 0%。
安装阶段又一格一格跳，单格里可能等几十秒。所以「1/2 = 50%」不是卡死，
是它真的只能表达「两个里装完了一个」。

**二、下载阶段虽然有字节数据，却没有接到进度条上。**

1.5.0 已经把 `onBytes` 从多线程下载器接了出来，但只用来每 5 秒写一行日志，
没有传给 `onProgress`。界面拿不到 `bytesLoaded / bytesTotal`。

**三、并发下载各报各的，数字会横跳。**

下载是 3 路并发。第一版按「谁最后上报就显示谁」，于是副行的
「8.4 / 13.4 MB」在两个应用的 253 MB 与 653 MB 之间反复跳跃。

### 改法

- **两段加权**：单应用进度 = 下载 45% + 安装 55%，全局 `percent` 是各应用
  完成度的平均值。下载与安装因此自然衔接，不会出现「下载完突然跳一大格」。
- **下载按真实字节推进**：多线程总字节已知，`dl = loaded / total` 线性增长，
  同时上报 `bytesLoaded / bytesTotal / speedBps`。
- **并发取合计**：所有在飞下载的字节相加后上报，数字单调递增，不再横跳；
  标题固定在「最早开始且仍在下载」的那一条，不会来回换名字。
- **失败项也走满权重**：下载失败或安装失败的项，对应的那一段仍然补满，
  否则总进度永远停在 97% 之类的位置，看着像没结束。
- **界面重做**：
  - 阶段徽标：`准备中 / 下载中 / 安装中 / 完成`，下载用蓝、安装用黄；
  - 主条上叠一段半透明「当前这一格正在走」的进度，不再干等；
  - 副行显示 `已下载 / 总大小 · 实时速率 · 剩余时间`，安装阶段显示「第 N / M 个」；
  - 补 `role="progressbar"` 与 `aria-valuenow`，读屏也能读出进度。
- **写盘节流**：字节进度每秒可能上报十几次，`state.json` 只在
  「阶段变化 / 百分比变化 / 距上次 ≥500ms」时才写，内存态始终是最新的。

实测一条完整序列（抖音 253 MB + 企业微信 653 MB，16 线程）：

```
  0%  prepare
  1%  download   22/906 MB   44.7 MB/s
 ...
 45%  download  898/906 MB  109.2 MB/s
 45%  install
 73%  install   done=1/2
100%  install   done=2/2
100%  done
```

### 兼容性

- `state.update` 新增只读字段 `phase / percent / bytesLoaded / bytesTotal / speedBps`，
  老版本缺失时按 0 处理；`ok / error / note` 语义不变。
- 修复过程中自查发现并修掉一个 TDZ 缺陷：进度初始化语句写在了 `const` 声明之前，
  第一次实跑直接抛 `Cannot access 'itemProgress' before initialization`。
## [1.5.0] — 2026-12-04

### 新增：16 线程下载，并对「按本机架构」重新定义

现场（Windows 11 build 26300 / x64 / winget 1.29.380）：点「全部更新」后界面
卡在「0/5 正在准备… 0%」长达八分钟。查下来是两件互不相干的事叠在一起。

**一、慢的根因是 CDN 按连接限速，不是线路。**

| 站点 | 单连接实测 |
|---|---|
| 微信 `dldir1v6.qq.com` | 22 555 KB/s |
| QQ `qqdl.gtimg.cn` | 3 542 KB/s |
| 夸克 `umcdn.quark.cn` | 205 KB/s |

对同一个夸克 URL 并发不同数量的连接：

| 连接数 | 1 | 4 | 8 | 16 |
|---|---|---|---|---|
| 合计 | 205 KB/s | 824 KB/s | 1 449 KB/s | **3 130 KB/s** |
| 单条均值 | 205 | 206 | 181 | 196 |

单条永远卡在 200 KB/s 上下，总数随连接数线性增长 —— 服务端按连接限速。
而 winget 走传递优化（Delivery Optimization）时只开 2 条 CDN 连接
（抓到的 `CdnConnections: 2`），所以 368 MB 只能跑 800 KB/s，用了 8 分 12 秒。

- **新增 `lib/multipart.js`**：按 `Range` 分段并发下载，默认 **16 连接**
  （`DEFAULT_THREADS`），把分段按偏移 `pwrite` 到同一个文件。
  实测 334 MB 的 QQ 安装包 **6.6 秒**下完（约 49 MB/s）。
- **不支持分段就退回单连接**：没有 `Content-Length`、缺少
  `Accept-Ranges: bytes`、或请求了 Range 却回 200 —— 三种情况都判定为
  「下载源不支持多连接」，立刻改走单连接，不重试分段、不白拉流量。
- **只对 http(s) 生效**：`file://` 等协议直接交回 `winget download`。
- **默认 16 线程，可在设置里调整**：新增 `downloadThreads`
  （归一化到 1–64）与开关 `useMultiThreadDownload`。
- **URL 与哈希仍然来自 winget 清单**：多线程只负责搬字节，下载前用
  `winget show` 取官网 URL 与 `InstallerSha256`，落盘后按同一 SHA-256
  复核，安全边界与 `winget download` 等价。

**二、「按本机架构安装包」的判定用错了维度。**

原来按「架构相等」判定，于是 x64 机器上的 32 位包（抖音、企业微信的清单里
只有 x86）被判成「架构不适用」，既不列出也不更新，点更新就报
`0x8A150010 找不到适用的安装程序`。但 Windows 的向下兼容是硬事实：
x64 机器能跑 32 位包。

- **`archIsRunnable(pkgArch, machineArch)`**：x64 → 兼容 x64 / x86；
  ARM64 → 兼容 arm64 / x86 / x64；x86 → 只兼容 x86。不再用「等于」。
- **清单只有降级架构时自动降级**：`winget show` 先按「原生 → 可运行的
  降级（x64 机器上的 x86）→ 不限架构」依次探测，拿到就下载。抖音、企业微信
  不再被严格匹配挡死。
- **仍是严格语义**：「本机跑不了」的架构（x86 机器上的 x64 包、x64 机器上的
  ARM64 包）继续排除，不会拿别的架构凑数。
- 设置项说明改写为「挑选**能运行**的安装包」，不再暗示「必须架构相同」。

**三、两个误报的「更新失败」。**

- **GitHub CLI 2.106.1**：报「安装程序返回 1」，但 MSI 日志里明明白白写着
  `Installation completed successfully` / `MainEngineThread is returning 0`，
  包其实装上了。根因是提权副本拿不到 `Start-Process -PassThru` 的退出码，
  旧代码把它伪造为 1。
  - 提权副本改传 `UNKNOWN`，不再伪造失败；上层遇到「退出码未知」既不判成功
    也不判失败，交给版本复核定结论。
  - `runInstaller` 读 MSI 日志作为权威：日志说成功就按成功处理，不再被包装层
    的退出码带偏。
- **QQ 9.9.38.55173**：报「更新失败：licensenew_QQ_2052.rtfarkHTTPClient.dll
  HummerSetup.dll[…INFO…] Install version : 9.9.38.55173」。那些是腾讯
  Hummer 安装器打到 stdout 的**过程日志**，不是错误。
  - 新增 `isInstallerNoise` / `pickInstallerFailureLine`：过滤文件名列表、
    带 `[pid:tid:…:LEVEL:file(line)]` 前缀的日志行、`Install version` 之类的
    开工提示，只把真正的失败行当错误原因。
  - 退出码 0 但输出里明确写了失败时，也会判失败（不再一律放行）。

**四、进度条不再假装卡死。**

下载阶段的进度没有推给界面，`done` 只在安装完一个应用时才 +1，所以整个
下载期间界面一直显示 `0/5 正在准备… 0%`。现在预下载阶段每完成一个包就上报
一次 `done`，并带 `phase: "download" | "install"`。

### 兼容性

- 新增设置项 `downloadThreads`（默认 16）、`useMultiThreadDownload`（默认开）。
  老 `state.json` 缺字段时按默认值补齐，无需手动迁移。
- 新增只读字段 `update.phase`、下载结果里的 `downloadMode` / `downloadThreads`。
  `ok / error / note` 语义不变。
- macOS 分支行为不变（Homebrew 自己会按架构取 cask）。

### 修复过程中发现并修掉的自身缺陷

第一版多线程实现用共享文件指针 `fh.write(buf)` 写分段，结果**文件大小对、
SHA-256 错** —— 各段按到达顺序追加，而不是落在各自偏移。真实 CDN 上首次
验证就抓到了（334 MB 文件的哈希与清单不符）。改为带 `position` 的 pwrite
后哈希完全一致，并补了一个「服务端故意乱序应答」的回归测试：把写入退化回
共享指针或忽略偏移，测试立即变红。

## [1.4.6] — 2026-12-02

### 修复：架构不适用的条目不再出现在可更新列表

现场：Windows 11 build 26300 / x64 / winget 1.29.380。扫描结果里有两条
`Microsoft.VCRedist.2015+.arm64` / `.x86`，状态列写着「架构不匹配」，同一行
却显示「可升级到 14.52.37029.0」——自相矛盾的展示。

根因：扫描分支保留了 `hasUpdate = true` 和 `available`，只把
`updateSupported` 置为 false。前端据此仍然当作「有新版本」，并把这批行计进
「需手动」，让用户以为点一下能好。

- **扫描口径收紧**（`lib/engine.js`）：ID 架构与本机不符时 `hasUpdate = false`、
  `available` 清空、`reason = "arch-mismatch"`，并附 `archNote` 说明该包只有哪个
  架构。这类行不再计入 `manual`，只在 `stats.archMismatch` 单列。
- **独立筛选分段**（`lib/client.js`）：新增「架构不适用」。四个分段互斥——
  可更新 / 需手动 / 架构不适用 / 未收录；「全部」保留这些行并标注
  「架构不适用」以便审计，勾选框禁用。
- **三道闸门**：`/update` 端点、更新队列、安装包执行前都按同一判据再判一次。
  过期页面或手写请求带过来的架构不匹配条目一律拒收并写日志。
- **禁止跨架构替代**：删除 `winget download` 与 `winget upgrade` 里
  「清单没有本机架构包 → 改为自动匹配」的回退。该路径会让 winget 挑任意架构
  （历史上真的把 ARM64 包装到 x64 机器上）。现在如实失败：
  「软件目录里没有适用于 x64（AMD64）的安装包（已按 --architecture x64 严格匹配，
  不会用其它架构替代）」。
- **统计自洽**：更新结束写 `stats: { ok, failed, skipped, total }`，
  `total = queue.length`（不是请求里的 ids 数）。队列被清空时日志写
  「没有需要更新的应用」，不再出现「成功 0 / 0」。

### 兼容性

- 新增只读字段 `item.archNote`、`stats.archMismatch`（1.4.4 已有）、
  `update.stats`。`ok / error / note` 语义不变，`state.json` 结构不变。
本项目遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [1.4.5] — 2026-11-25

### 修复：设置页「无法连接宿主：HTTP 500」，整个应用更新面板空掉

现场（本机 Apple Silicon / macOS Darwin 27 / Homebrew 7.0.14）：设置 → 应用更新，
右上角显示

```

---

# 附：事故记录（原在 README，为节省 agent 上下文移入此处）

### 官网下载源 403 的应用自动降级（1.4.1）

有些应用的发布方 CDN / winget 清单源会返回 403 Forbidden（实测 `NetEase.UURemote`，
即 UU远程）。`winget download` 与 `winget upgrade` 共用同一个安装包 URL，
换 UA、重试、兜底都会复现，插件侧修不了，但扫描阶段无法预知。

1.4.1 起**按 winget id 记住**这类失败（不硬编码包名）：某次更新报 403 后，
宿主把它写进 `state.json`；下一次扫描该应用显示「需手动」、给出
「等待发布方修复 / 到官网手动下载」提示，不再出现在「仅可更新」里，
也不会被「全部更新」带上（避免点一个必然失败的按钮）。发布方修复后
该应用更新成功即清除记录，自动恢复一键更新。403 也不再被当作网络抖动重试。

### macOS 两源错位不再误报「更新成功」（1.4.2）

1.4.2 之前有个自相矛盾的结果：`上次更新：成功 3 / 3`，明细却显示
「复核版本」仍是旧版、耗时 1 秒，列表里依旧「有新版」。

原因是插件判断「有没有新版」用的 `cask.json` 目录缓存，与真正执行更新的
`brew upgrade --cask` 所读的本机 Homebrew API 缓存**是两份数据**：前者可能已刷新到
新版本，后者刷新失败回退旧缓存，于是 `brew` 打印
`Warning: Not upgrading ..., the latest version is already installed` 空转退出 0。
旧复核只看「装后版本 >= 装前版本」，装后 == 装前恒判成功。

1.4.2 起：

- 复核把扫描时的「可升级到」（目标版本）一起比对，装后没达到目标就**判失败**，
  错误文案给出「装前 / 装后 / 目标」并提示在终端执行 `brew update`；
- 执行前先读本机 `brew info` 版本，与目录目标明显不一致时直接说明
  「本机 Homebrew 元数据未同步」，不再空跑一次；
- 识别 `brew` 的「已是最新」空转输出；读不到磁盘 `.app` 版本时列「已安装·未复核」，
  不再谎报成功；
- 界面在「上次扫描」旁显示 cask 目录缓存的来源与新鲜度（过期标红），
  两源是否错位一眼可查。

---

### Incident (English, moved from README.en.md)

###### macOS: no more false "update succeeded" when two metadata sources disagree (1.4.2)

Before 1.4.2 the UI could show `Last update: 3 / 3 successful` while every row's
"verified version" was still the old one (1 s each) and the list still said a new
version was available.

The plugin's update check uses a cached `cask.json` catalog, while
`brew upgrade --cask` reads Homebrew's own API cache — two separate datasets. The
catalog may already list a new version while Homebrew's cache refresh fails and
falls back to a stale copy, so brew prints
`Warning: Not upgrading ..., the latest version is already installed` and exits 0
without installing anything. The old verifier only checked
"installed version >= previous version", so unchanged == success.

Since 1.4.2:

- The verifier also compares against the scanned target version ("available").
  If the on-disk version did not reach the target, the result is a **failure** with
  "before / after / target" and a hint to run `brew update` in a terminal.
- Before installing, the plugin reads the local `brew info --cask --json=v2`
  version; if it clearly trails the catalog target it reports
  "Homebrew metadata out of sync" instead of running a no-op upgrade.
- Brew's "already installed" no-op output is recognized; results whose on-disk
  `.app` version cannot be read are marked "installed, unverified" instead of
  being reported as success.
- The UI shows the cask catalog cache's origin and age next to "Last scan"
  (highlighted when stale), so a two-source mismatch is visible at a glance.

---
