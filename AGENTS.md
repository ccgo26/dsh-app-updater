# AGENTS.md — dsh-app-updater

面向在本仓库工作的 AI agent。**只写自动化检查抓不到的东西**。

关于代码的事实（有哪些路由、哪些设置键、默认值、reason 枚举、文件清单、轮询间隔）
一律不写在这里 —— 它们在 `test/contract.mjs` 与 `test/docs.mjs` 里有断言，读代码或跑测试即可。
往本文件加「事实」会被 `test/docs.mjs` 的体积预算与漂移检查卡住。

## 命令

```bash
npm test                    # 五套：unit / render / deny / contract / docs（约 5 秒）
npm run release:check       # 发版前置断言；非 0 不能发
```

改完任何 `lib/` 或文档，跑 `npm test`。它比读文档快，而且不会骗你。

## 判断类约束（机器判不了，必须知道）

1. **文档不许复述代码。** 想加一句「路由有这几个」之前，先问：这条能不能写成断言？
   能，就写进 `test/contract.mjs`；不能（比如「为什么 Edge 要走自带更新服务」），才写进
   `CONTRACT.md`。这条规则本身就是本仓库对「文档」的定义。

2. **失败要不撒谎。** 所有「检查有没有新版 / 更新有没有生效」的路径，失败必须报失败，
   不许退化成「已是最新」或「成功」。`check-update` 网络异常返回 `ok:false` 而不是
   `hasUpdate:false`；复核读不到版本返回 `unverifiable` 而不是 `ok`。这条判断在
   `test/unit.mjs` 与 `test/render.mjs` 里有部分断言，但新增路径时要自己守。

3. **不确定的语义不猜。** 读不到版本就显示「未知」，不要用 0 或空串冒充。
   纯构建号型 cask（`5071136`）与语义版本不可比，逐字相等才算同一版本 —— 见 CHANGELOG 1.5.3。

4. **改契约就改断言，不要改文档措辞绕过。** 新增路由 / 设置键 / reason 时，
   先把常量加进 `test/contract.mjs`，再让实现通过它。反过来（先改文档让测试过）会把
   测试变成橡皮图章。

5. **平台专属设置不跨平台落盘。** 新增的 Windows-only / macOS-only 设置必须进
   `PLATFORM_ONLY_SETTINGS`（`lib/state.js`），否则 `/settings` 会把另一平台用不到的键
   写进 `state.json` 并回传给前端。

6. **不要为了通过测试而弱化测试。** 如果某条断言确实过时，删它要在 PR 说明里讲清
   「为什么这条规则不再成立」，而不是顺手放宽。

## 不要动的东西

- `test/fixture-*.txt` / `fixture-installer-git.yaml`：真实 `winget list` / `brew` 输出快照，
  是解析器的地面真值。要更新就贴一份真实输出，不要手改数字。
- `package.json` 的 `dsh` 段与 `cordis.patch.yml`：宿主挂载契约，`test/contract.mjs` 守着。
- 提交历史里的 `1.3.x` / `1.4.x` 故事情节：那是事故记录，删除会丢掉「为什么代码长这样」。
