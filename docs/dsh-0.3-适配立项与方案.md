# DSH 0.3 适配 —— 立项与前期准备方案

> 状态：**已立项（2026-12-16），当前不升级**，等 DSH 0.3 正式版（或明确决定升级）再启动实施。
> 本文是适配的权威方案与实证记录；进度看板见 [TODO.md](../TODO.md) 第 14 项，设计论证总纲见 [PLAN.md](../PLAN.md) §10。

## 1. 目标与非目标

- **目标**：在不破坏 0.2.x 支持的前提下，让插件在 DSH 0.3.x 上可验证（门禁全绿）、可运行（真机复核通过）、可发布（基线登记 + 文档）。
- **非目标（本次立项不做）**：不升级本机宿主；不改写路径 / 事件格式 / 投影契约；不引入新依赖；不顺带做其它功能。

## 2. 事实依据（0.2.2-rc.5 vs 0.3.0-rc.2 实测）

### 2.1 版本与环境

| 项 | 本机 0.2.2-rc.5 | 0.3.0-rc.2 |
|---|---|---|
| 发布形态 | 稳定 | 预发布（0.3.0-alpha.1 12-11 / rc.1 12-12 / rc.2 12-14；截至立项日无正式 0.3.0） |
| `@deepseek-ai/cordis` | 4.1.0 | 4.2.1 |
| `@deepseek-ai/schemastery` | 3.19.0 | 3.20.1 |
| Node 最低要求 | — | 24.22.3 / 26.13.1（宿主内置 24.21.0 不满足；桌面端 0.3.0 自带新运行时） |

### 2.2 对插件有影响的变更

| # | 变更 | 对插件的影响 |
|---|---|---|
| C1 | `dsh-session` 拆成纯定义包（types / 常量 / 校验）；`Session`、`SessionStore`、`appendPluginRecord`、`pluginRecordOf` 移到新包 `dsh-session-store` | 插件运行时通过 `ctx.sessions` 服务调用，**不受影响**；但 `tests/`、`scripts/verify-host.mjs`、`scripts/repair-sessions.mjs` 直接按旧包引用 → 必须适配 |
| C2 | `Session.fromRestore(id, events, header, offset, mode, projections)` → `Session.fromData(data, { mode, projections })`；`Session.create` 移除 | 插件运行时不用这两个；`repair-sessions.mjs` 冷恢复冒烟、`verify-host` 的 `judgeLiveSessionProjectionSource` 正则、测试夹具需改 |
| C3 | `dsh-session` 的 `./surface`、`./fork` 子路径导出移除（只剩 `.` / `./types` / `./src/*` / `./package.json`） | 插件不用；但社区插件 `dsh-better-sidebar@0.33.0` 因此硬伤（见 §7） |
| C4 | WebServer 路由新增 `WebRoute.auth`，**默认 `'required'`**（Token 插件的浏览器会话 cookie；来源检查 Host/Origin 仍在） | 插件 3 条 `/api/reply-forge-v3/*` 路由未声明 auth → 默认走认证；同源 fetch 自动带 cookie，理论上通过，**需真机验证**（401 则需显式声明策略；不可简单 `anonymous`，0.3.0 支持 Web 远程访问） |
| C5 | 可选 SQLite 会话存储（`dsh-session-persistence-sqlite`，默认仍 JSONL） | 用户若手动启用 SQLite，插件直接读写 `session.vN.jsonl.zstd` 的落盘路径 / 修复脚本 / 血统路由失效 → 文档注明限制（或落盘入口检测给明确错误） |
| C6 | 前端大重构：React 19、ChatView / MarkdownText / FenceCodeBlock 重构（代码块组件迁到 `dsh-client-ui-primitives`）、可选 Web 插件 JS/样式隔离 | 关键 DOM 钩子字符串与主题令牌实测仍在（见 §2.3）；正文 DOM 形状与 `classify` 块级判定需真机复核；插件不请求隔离默认走 Main，若将来启用隔离则 `document.head` 注入与 `body[data-ds-dark-theme]` 全局选择器可能失效 |
| C7 | Cordis 4.0.0-rc.12+（`ctx.emit()` 聚合抛错、HMR 限制等）；`agent-loop` 工厂 / 声明式 `agents` 配置移除；工具扩展改 Native/PTC 注册表；`ctx.deepseekAuth` 等 | 插件只用 `apply/inject/ctx` 服务访问（`webServer`、`sessions`），不 emit 自定义事件、不用 agent-loop/工具/鉴权 → 无关 |
| C8 | 0.3.0 `dsh-plugin-manager` 兼容判定：`evaluatePluginCompatibility`（`engines.dsh` 优先，否则 `@deepseek-ai/dsh*` peer；semver `includePrerelease: true`），不满足则启动/安装拒绝加载；可在 profile `compatibility.json` 写精确 `name@version: ["<runtime>"]` 豁免 | 插件当前**无** `engines.dsh` / `@deepseek-ai/dsh*` peer → 判定放行；后续若加声明需按此规则写 |

### 2.3 运行时接口核对（实测仍成立）

对 0.3.0-rc.2 源码逐项对照 + 实跑 `verify-host`（`DSH_APP_ROOT` 指向隔离安装）：

- `verify-host` 结果：**PASS 7 / WARN 11 / FAIL 7**（FAIL 全为自检/测试代码的包引用过时；**ignorable 套件 29/29 通过**，投影注册面 PASS，持久化闸门正负对照 PASS，读侧双类型接受 PASS，KNOWN_SESSION_EVENT_TYPES 65 项含 `assistant/message`、`system/message`）。
- 仍成立：`SessionStore.registerMessageProjection`（服务名 `sessions`，返回 disposer）；`SessionMessageProjection` 形状 `{ type, project(event, context) }`；`Session.append` 未知事件直通（`validateSessionEventData` 只校验已知类型）；ignorable 闸门逻辑一字未变；jsonl 后端 `JsonlBackendTracker`（writers Map / adopt / claimWrite / flushAll）与 `JsonlSessionHandle`（access / persistContiguous / enqueueLive / drainLive）结构同 0.2.2；会话格式仍 v4、默认 zstd、文件名仍 `session.vN.jsonl.zstd`；`Session.surface / eventAt / seq / append / deriveEventMessage` 都在；`webServer.register({ kind:'exact', path, handler })` 签名同（新增可选 `auth`）；`dsh.bundle.patch` 与 `dsh.client`（`platform: web`、`inject: ['slots']`）加载方式仍支持。
- 客户端仍成立：`ctx.sessions`（`ClientSessions`）、`ProjectionValueStore.faceOf('inbox')`、`pendingSubmissions`、`getSnapshot()`；DOM 钩子 `main.conversation`、`data-composer-input`、`userRow`（产物类名仍形如 `Sixlwa_userRow`，`[class*="userRow"]` 可匹配）、`data-submission-echo`、`md-code-block`、`data-code-block-banner`、`data-code-block-content`；主题 `data-ds-dark-theme`、`--dsw-alias-bg-overlay`、`--dsw-alias-label-primary`。
- 宿主冷读限制（BUG-7 根因）依旧：`currentSessionMessageProjections` 仍硬编码 `[imageOffloadProjection]`，插件投影进不去冷读 → 覆盖表兜底继续是唯一方案。

## 3. 适配工作项（W1–W8）

| 项 | 范围 | 改法要点 | 验收 |
|---|---|---|---|
| W1 | `tests/host-pkg.mjs` | 新增按版本/按包解析：0.2.x 从 `dsh-session` 取 `Session`/`SessionStore`；0.3.x 从 `dsh-session-store` 取；保留 `DSH_APP_ROOT` / `host-paths.local.json` 解析与 `findHostPackage` 兼容 | 两个宿主上 4 个门控套件都能定位到包 |
| W2 | `tests/projection.test.mjs`、`persistence.test.mjs`、`ignorable.test.mjs`、`migration-rename.test.mjs` | 夹具按 W1 取类；`Session.fromRestore` → `Session.fromData`；`Session.create` 用法替换为 `Session.fromData` 或最小构造；`persistence-jsonl` 导出形状（命名导出 `{ apply, name, Config }`，无 default）兼容；`appendPluginRecord` 兼容函数形态 | 4 套在 0.2.2-rc.5 与 0.3.0 上全绿 |
| W3 | `scripts/verify-host.mjs` | ① `dsh-session 导出面` 检查按宿主版本分流（0.2.x 旧期望；0.3.x 检查 `dsh-session-store` 的 `Session`/`SessionStore`/`appendPluginRecord`/`pluginRecordOf` + `dsh-session` 的 `KNOWN_SESSION_EVENT_TYPES`/`SessionId`/`SessionLogOffset`）；② `judgeLiveSessionProjectionSource` 识别 `Session.fromData(data, { mode, projections: this.projections })`；③ plugin 记录 API 兼容函数形态（`typeof store.appendPluginRecord === 'function'`）；④ 保持 T0–T3 四层与退出码语义（FAIL→1、仅 WARN→0） | 0.2.2-rc.5 与 0.3.0 均 **FAIL 0** |
| W4 | `scripts/repair-sessions.mjs` | 冷恢复冒烟 `Session.fromRestore(...)` → 按宿主版本走 `Session.fromData(...)` | 修复脚本在 0.3.0 宿主可跑 |
| W5 | `server/routes.mjs`（路由 auth）+ 真机 | 0.3.0 上真机验证 3 条路由的同源 fetch 是否带 cookie 通过；不通过则给路由显式声明 `auth`（优先保持 `required`+cookie；`anonymous` 只作最后手段并评估远程访问风险） | 0.3.0 桌面端编辑器读写正常 |
| W6 | 文档（README / 使用说明） | 注明 SQLite 会话存储开启时落盘路径 / 修复 / 血统不适用（默认 JSONL 不受影响）；可选：落盘入口检测并给明确错误码 | 文档口径一致 |
| W7 | 前端真机复核 | 0.3.0 桌面端深色/浅色：编辑器三处布局、写入伪造（在线/落盘）、刷新显示、目标切换、历史版本、代码块消息的「伪造」按钮（`md-code-block` 豁免） | 真机逐项通过 |
| W8 | 基线 / 版本 / 发布 | `host-baseline.json` 登记 0.3.0 known-good（版本形态匹配 + `hostProtocolVersion`）；CHANGELOG/README/使用说明；版本号按发布循环定（建议 minor，如 3.5.0） | 发布循环全部门禁通过 |

## 4. 兼容策略

- **双版本共存**：0.2.x 与 0.3.x 同时支持；以能力探测（包解析 / 接口形状）为主，不硬编码宿主版本号。
- **不动契约**：patch 事件类型（`reply-forge/patch` 与 `plugin:reply-forge/patch`）、投影形状、会话格式 v4、ignorable 语义全部不变。
- **不引入新依赖**；适配代码全部在测试 / 自检 / 修复脚本与必要的最小运行时分支内。
- **独立分支 + PR**，不合并就不影响 0.2.x 主线。

## 5. 验收标准（DoD）

1. **0.2.2-rc.5**：`build-client --check` OK、`lint-flat` 0/0、17 套 425 项全绿、`verify-host` PASS 0 FAIL。
2. **0.3.0-rc.2（隔离安装）**：同样四道门禁全绿（`verify-host` 0 FAIL，4 个宿主门控套件在 0.3.0 上全绿）。
3. **真机**：0.3.0 桌面端按 W7 逐项通过；路由 auth 结论落档。
4. **文档**：CHANGELOG / README（中英）/ 使用说明 / SQLite 限制同步；`host-baseline.json` 登记完成。

## 6. 启动条件与触发时机

- DSH 0.3.0 **正式版**发布（或用户明确决定升级/提前适配）。
- 启动时先重跑调研：官方 release notes + 升级指南、npm 最新版本、隔离安装后对最新版跑 `verify-host`（0.3.0 仍是 rc，接口可能再变）。

## 7. 本机已装插件兼容性扫描（前期调研，供升级决策参考，不属本插件适配范围）

扫描对象：`~/.dsh/profiles/desktop/package.json` 的 33 个直接依赖；判定规则 = 0.3.0 `evaluatePluginCompatibility`（见 C8），目标 `0.3.0-rc.2`。

- **会被 0.3.0-rc.2 启动拒绝（11）**：dsh-client-auto-continue@0.23.0、dsh-connect-doubao@0.8.5、dsh-connect-modelscope-token-plan@0.9.0、dsh-cost-meter@1.9.110、dsh-memory-palace@1.8.6、dsh-opencode-free@0.7.0、dsh-openwrite@0.2.42、dsh-ops@0.5.0、dsh-our-free-model@3.0.0、dsh-session-superagent@2.0.123、dshmarket@1.88.0。
- **声明放行但实际出问题**：
  - `dsh-better-sidebar@0.33.0`：`lib/index.js:16` 从 `@deepseek-ai/dsh-session/surface` 导入，0.3.0 已移除该子路径导出 → 加载即 `ERR_PACKAGE_PATH_NOT_EXPORTED`（最坑：rc.2 下引擎判定放行）。
  - `dsh-purge@1.1.91-sr.8`：硬编码 `dsh-desktop-host/lib/cli.js` 路径，0.3.0 已无该包 → 桌面清理功能失效。
- **rc.2 放行、正式 0.3.0 会拒（3）**：dsh-better-sidebar@0.33.0、dsh-media-desk@2.7.2、@max-null/dsh-chinese-thinking@0.3.1。
- 其余（含本插件 dsh-reply-forge-v3@3.4.2、@local/*、@linxin666/* 等）判定放行；本插件的适配项见 §3。

## 8. 风险与回滚

- 风险：0.3.0 仍是 rc，接口/包结构可能再变（故不提前改运行时）；双形态测试增加维护复杂度；路由 auth 与前端 DOM 存在真机不确定性；SQLite / 隔离开关为宿主可选能力。
- 回滚：适配走独立分支/PR，未合并前主线零影响；若 0.3.0 正式版变更超预期，保留 0.2.x 支持不降级。

## 9. 复现与证据路径（本机，非仓库资产）

- 隔离安装：`%TEMP%\dsh030`（`npm install @deepseek-ai/dsh@0.3.0-rc.2 --registry https://registry.npmmirror.com --ignore-scripts`，398 包）。
- 源码对照：`%TEMP%\dsh030pkgs\<pkg>`（逐包 tarball 解压，与 `E:/game/DeepSeekHarness/resources/app/dsh/node_modules/@deepseek-ai` 对照）。
- 0.3.0 实跑：`DSH_APP_ROOT=%TEMP%\dsh030 node scripts/verify-host.mjs`。
- 插件扫描脚本：`%TEMP%\dsh030pkgs\scan-plugins.mjs`、`precise-scan.mjs`、`judge.mjs`。

## 10. 前期准备执行记录（2026-12-16，分支 `feat/dsh-0.3-compat-prep`，未合并）

按「先立项、不升级、前期工作做好」的要求，完成了两件可选前期工作：

1. **W1–W4 双形态适配代码（已写出并跑通 0.2.2-rc.5 门禁）**
   - 新增 `tests/host-session-kit.mjs`：按「宿主有没有 `dsh-session-store` 包」探测形态
     （legacy 0.2.x / split 0.3.x），统一提供会话构造（`makeMemorySession` /
     `restoreSession`）与持久化栈装配（`installStack` / `preparePersistedSession`）。
   - 改造 `tests/projection.test.mjs`、`tests/migration-rename.test.mjs`、
     `tests/persistence.test.mjs`、`scripts/verify-host.mjs`、`scripts/repair-sessions.mjs`。
   - `scripts/verify-host.mjs`：导出面检查合并双形态来源；`judgeLiveSessionProjectionSource`
     识别 `Session.fromRestore` 与 `Session.fromData`（0.3.x 形态）；
     套件 `verify-host.test.mjs` 21 → 23 项（新增 0.3.x 形态 PASS/FAIL 用例）。
   - 0.2.2-rc.5 全量门禁：`build-client --check` OK、`lint-flat` 0 ERROR / 0 WARN、
     18 套 / 443 项全过、`verify-host` PASS 18 / WARN 9 / FAIL 0。
   - 0.3.0-rc.2 隔离实测（补全 `koffi` 后）：18 套 443 项全过 + `verify-host`
     PASS 16 / WARN 9 / FAIL 0（WARN 全是版本基线漂移，等正式版登记基线）。
     T1 契约面 split 形态全 PASS：导出面（合并 `dsh-session` + `dsh-session-store`）、
     会话构造（`checkSessionLog` + `ArraySessionData` + `Session.fromData`）、投影注册、
     活会话投影来源（识别 `Session.fromData(... { projections: this.projections })`）；
     4 个宿主门控套件 projection 18 / persistence 5 / ignorable 29 /
     migration-rename 5 全过。注：首次实测时 `persistence` 5 项失败是隔离目录缺
     `koffi`（Windows durable rename 依赖，npm 安装超时未装全）导致落盘失败，属环境
     不全而非适配代码问题；补装后复测通过。

2. **兼容性扫描脚本收进 `scripts/check-host-compat.mjs`**
   - 判定规则对齐宿主 `dsh-app-boot` 的 `evaluatePluginCompatibility`：`engines.dsh`
     优先（字符串或 `{ dsh: range }`），否则 `peerDependencies` 里 `@deepseek-ai/dsh`
     与 `@deepseek-ai/dsh-*`；`semver.satisfies(..., { includePrerelease: true })`；
     `compatibility.json` 豁免。
   - 可选静态导入扫描（`--dsh-root` / `--host-packages`）：目标宿主缺失包（仅完整索引时
     提示）、`exports` 已移除子路径（fail）、`dsh-session` 缺失导出符号（fail）、
     0.3.x 已移除的 `Session.create` / `fromRestore` 调用（fail，split 形态才启用）。
   - 参数：`--profile` / `--target` / `--dsh-root` / `--host-packages` / `--only` /
     `--json` / `--verbose`；退出码 1 = 有插件会挂。
   - 本机实测：0.2.2-rc.5 → 38 个依赖全兼容、0 必挂（8 个 `dsh-client-ui-primitives`
     缺失提示，非阻塞）；0.3.0-rc.2 → 不兼容 11 个、必挂静态风险 1 个
     （dsh-better-sidebar 导入 `@deepseek-ai/dsh-session/surface`），与手工精确扫描一致。
   - 配套单测 `tests/check-host-compat.test.mjs` 16 项（判定规则、exports/符号解析、
     豁免、静态扫描、CLI 冒烟；本机无 semver 时版本判定用例自动 SKIP）。

3. **下一步（等 0.3.0 正式版）**
   - 用正式版隔离安装/提取树跑 `verify-host` + 4 个门控套件 + `check-host-compat --target 0.3.0`；
   - 做路由 auth 真机验证、SQLite 限制说明、前端 DOM 复核（W5–W8）；
   - 全部通过后合并 `feat/dsh-0.3-compat-prep` 并登记 `host-baseline.json`。
