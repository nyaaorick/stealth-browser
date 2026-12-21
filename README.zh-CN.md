<div align="center">

<img src="./assets/icon.png" width="92" alt="Stealth Pilot" />

# Stealth Pilot

**面向 AI Agent 的 macOS 原生浏览器引擎与菜单栏控制台 —— 让未经修改的官方正版 Google Chrome 运行在离屏虚拟显示器上，支持 ScreenCaptureKit 零注入实时预览、一键人工接管与空闲 0 MB 休眠。**

[![Release](https://img.shields.io/github/v/release/nyaaorick/stealth-browser?style=flat-square&color=FF703D&labelColor=1B2029)](https://github.com/nyaaorick/stealth-browser/releases/latest)
[![Apple Notarized](https://img.shields.io/badge/Apple-Notarized%20%26%20Stapled-1B2029?style=flat-square&labelColor=1B2029&color=1B2029)](https://github.com/nyaaorick/stealth-browser/releases/latest)
[![Homebrew Cask](https://img.shields.io/badge/Homebrew-Cask-FF703D?style=flat-square&labelColor=1B2029)](https://github.com/nyaaorick/homebrew-tap)
[![Platform](https://img.shields.io/badge/macOS-Apple%20Silicon-1B2029?style=flat-square&labelColor=1B2029)](https://github.com/nyaaorick/stealth-browser/releases/latest)
[![Engine](https://img.shields.io/badge/Engine-Genuine%20Chrome-1B2029?style=flat-square&labelColor=1B2029)](#核心架构)
[![License](https://img.shields.io/badge/License-MIT-1B2029?style=flat-square&labelColor=1B2029)](./LICENSE)
[![Stars](https://img.shields.io/github/stars/nyaaorick/stealth-browser?style=flat-square&color=1B2029&labelColor=1B2029)](https://github.com/nyaaorick/stealth-browser/stargazers)

[下载 macOS DMG](https://github.com/nyaaorick/stealth-browser/releases/latest) · [Homebrew Cask](https://github.com/nyaaorick/homebrew-tap) · [官网](https://nyaaorick.github.io/stealth-browser/?lang=zh) · [快速上手](#快速上手) · [接入 AI Agent](#接入-ai-agent) · [核心架构](#核心架构) · [English](./README.md)

<br />

<img src="./assets/demo.gif" width="820" alt="Stealth Pilot CLI 与菜单栏演示" />

</div>

---

## 为什么选择 Stealth Pilot？

传统浏览器自动化方案通常存在明显短板：**Headless 无头模式**容易触发风控指纹、缺失完整 WebGL / Passkey 能力且不可见；**普通有头模式**频繁弹窗抢焦点，打断你的正常办公；**云端浏览器 SaaS** 则有延迟、按量计费以及本地凭据安全顾虑。

**Stealth Pilot (`sb`)** 将**未经修改的官方正版 Google Chrome**（团队签名 `EQHXZ8M8AV`，完整保留 `embedded.provisionprofile` 与 Widevine CDM）运行在共享的 macOS 离屏 `CGVirtualDisplay`（`1440×900@2x`，Display P3）上——纯本地运行、零 UA/JS 伪造脚本、空闲自动休眠降至 0 MB 内存。

| 能力对比 | Stealth Pilot | Headless Playwright / Puppeteer | 云端浏览器 SaaS |
| --- | --- | --- | --- |
| **浏览器内核与渲染** | 原版 Google Chrome + Metal Display P3 (`DPR=2`) | Headless Shell / 裁剪参数 / 软件渲染 | 远端容器 Chrome |
| **桌面干扰与抢焦点** | 零弹窗——停驻在离屏 `CGVirtualDisplay` | 无界面或直接在桌面弹窗抢焦点 | 仅远端 |
| **实时画面监控** | 被动 `ScreenCaptureKit` 菜单栏 / 悬浮窗（0 CDP 附加） | 手动截图或打开 DevTools | WebRTC / VNC 推流 |
| **Passkeys、Touch ID 与媒体权限** | 原生 iCloud 钥匙串、Touch ID (`uvpaa`)、麦克风与摄像头 | 钥匙串不可用或被 mock | 无本地 Touch ID / iCloud |
| **人工接管（2FA / 验证码）** | 一键 **Show on Desktop** 或 **虚屏内直接接管** | 需重启有头模式或写额外逻辑 | 远程中继延迟高 |
| **多账号与地域环境隔离** | 严格隔离 `profiles/<name>/` + 出口 IP 时区 / WebRTC 同步 | 需自行维护 `userDataDir` | 按会话计费 |
| **空闲占用与隐私** | 自动保存标签页并退出至 **0 MB 内存** · 100% 本地 MIT | 常驻 Node / Chromium 进程 | 托管在第三方服务器 |

---

## 快速上手

### 方式一：Homebrew Cask 安装（推荐）

一行命令自动安装 **`Stealth Pilot.app`** 并链接 **`sb`** 命令行工具：

```sh
brew install --cask nyaaorick/tap/stealth-pilot
```

从 `/Applications` 打开 **Stealth Pilot**，在右上角 **齿轮菜单** 安装内核（或直接执行 `sb` 命令）即可自动从 Google Omaha / Release 镜像拉取并 SHA-256 校验官方原版 Google Chrome（`EQHXZ8M8AV`）。应用内置 **Sparkle 2** 自动更新（**齿轮菜单 → Check for Updates…**）。

```sh
sb open https://example.com
sb snapshot --max-chars 1500
sb show          # 一键把窗口拉回主屏幕，完成 2FA / Passkey 验证
sb hide          # 交还给离屏虚拟显示器并恢复自动化
sb stop          # 保存标签页并彻底退出至 0 MB 内存
```

### 方式二：直接下载 macOS DMG

1. 从 [**GitHub Releases**](https://github.com/nyaaorick/stealth-browser/releases/latest) 下载最新版 DMG（`Stealth-Pilot-*-arm64.dmg` / `Stealth Pilot.dmg`）。
2. 将 **`Stealth Pilot.app`** 拖入 `/Applications` 并启动菜单栏图标。
3. 点击右上角 **齿轮菜单** → **Install sb CLI** 安装 `/usr/local/bin/sb`。

> **提示：** `Stealth Pilot.app` 与安装包均已使用 Developer ID（`3K364SBQT3`）与 Hardened Runtime 签名，并通过 Apple 官方公证与 Stapled 票据封装（Gatekeeper 开箱即用，无需手动移除隔离属性），同时内置 Sparkle Ed25519 更新验签。

### 方式三：源码构建与开发

需要 macOS Apple Silicon（`darwin/arm64`）、**Node.js >= 20**、**Xcode Command Line Tools**（`clang`、`swiftc`）以及 `/Applications/Google Chrome.app`。

```sh
git clone https://github.com/nyaaorick/stealth-browser.git
cd stealth-browser
npm install
npm run sync-chrome -- --force   # 同步本机原版 Google Chrome.app 到 browser/kernel/engine.noindex/
npm run doctor
```

---

## 接入 AI Agent

`sb` 专为 **Claude Code**、**Codex**、**Cursor**、**OpenCode**、**Antigravity** 等编程与 Computer-Use Agent 设计。将下面几行加入你的 `CLAUDE.md` 或 `AGENTS.md` 即可开箱使用：

```markdown
## Browser Automation (`sb`)
- 使用 `sb open <url>` 打开网页（自动在离屏虚拟显示器懒启动正版 Chrome）。
- 使用 `sb snapshot --max-chars 1500`、`sb text <selector>` 或 `sb screenshot ./shot.png` 读取页面内容。
- 使用 `sb click <selector>`、`sb fill <selector> <value>`、`sb type`、`sb press <key>` 交互。
- 遇到 2FA、登录或 Passkey 时运行 `sb show` 交由人工处理，完成后运行 `sb hide`。
- 任务结束后运行 `sb stop`（或 `sb stop --all`）保存标签页并释放全部内存。
```

菜单栏监控面板会自动识别并显示当前调用方（`Claude Code`、`Codex`、`Antigravity`、`Cursor`、`OpenCode` 或终端 Shell），支持 **Show on Desktop** 与 **Take Over on Virtual Display**，并在人工接管期间阻止 Agent 误操作。

---

## 核心架构

```mermaid
flowchart LR
  Agents["AI Agents 与 CLI<br/>Claude Code · Codex · Cursor · sb"] -->|"Unix Socket NDJSON RPC"| Daemon["Profile 守护进程<br/>src/daemon.mjs（空闲自动休眠）"]
  Daemon -->|"租用虚拟显示器与内存配额"| Coord["资源协调器<br/>src/coordinator.mjs + vdisplay"]
  Daemon -->|"patchright-core（无 Runtime.enable 泄露）"| Chrome["原版 Google Chrome<br/>EQHXZ8M8AV · Metal Display P3"]
  Guard["原生引擎守卫<br/>kqueue 看门狗 + flock"] -.->|"清理孤儿进程并还原宿主 Plist"| Chrome
  App["Stealth Pilot.app<br/>SwiftUI 菜单栏 + 悬浮监控窗"] -->|"ScreenCaptureKit（0 CDP 附加）"| Chrome
```

- **双纯净有头模式（无 Headless、零 UA/JS 注入）**：默认在离屏 `CGVirtualDisplay`（`1440×900@2x`，Display P3，60 Hz）中以真实有头模式运行，保留 Metal WebGL、Retina `DPR=2` 与真实窗口几何尺寸（`inner < outer`）而不抢焦点；传入 `--visible` / `visible: true` 可直接在主桌面打开。已彻底移除 Headless 与旧版 JS 伪装层。
- **完整保留 Chrome Passkeys、音视频权限与宿主隔离**：保留 Apple iCloud 钥匙串 / 密码、本地 Touch ID（`uvpaa`）、Google Cloud Passkeys / Chrome 同步以及 macOS 麦克风 / 摄像头 TCC 权限；同时通过事务日志恢复宿主 `com.google.Chrome` `LastRunAppBundlePath`、隔离 Crashpad（`BREAKPAD_DUMP_LOCATION`）并过滤环境变量（绝不泄露 Shell API Key）。
- **SwiftUI 悬浮 ScreenCaptureKit 监控窗与虚屏接管**：使用严格绑定 Profile Chrome PID 与内核路径的 `SCContentFilter` 进行被动预览（零 CDP 附加），支持固定悬浮窗、**Show on Desktop** 桌面接管以及 **Take Over on Virtual Display**（在预览窗口内直接映射鼠键并自动处理 Cadence/ABC 输入法切换）。
- **共享虚拟显示池与跨 Profile 内存管家**：`src/coordinator.mjs` 让多个并发 Profile 共享同一块 HiDPI Display P3 虚拟显示器（规避 Apple Silicon 虚拟屏数量上限），并实时统计 Chrome 进程树物理内存（`SB_MAX_TOTAL_RAM_MB`，默认 `4096`）：超过 80% 自动挂起最旧空闲 Profile 的干净后台标签，超过 95% 自动落盘并休眠，所有 Profile 休眠后进程全部清零。
- **两级低内存标签生命周期与 0 MB 空闲休眠**：默认最多保持 2 个活跃渲染标签（`SB_MAX_ACTIVE_TABS`），超出的干净标签自动保存滚动位置、同源 `sessionStorage` 与非密码表单草稿后挂起（保护登录态、媒体播放、未保存弹窗和置顶标签）；3 分钟无操作自动保存 `0600` `session-tabs.json` 并退出到 0 RAM。
- **严格 Profile 级账号隔离与网络 Geo/WebRTC 同步**：每个 Profile 独立维护 `user-data-chrome/`、`vault.json`（密码 + TOTP）、软件 `passkeys.json`、`geo-state.json`、`session-tabs.json`、`crashpad/` 与 `downloads/`。`geoMode: auto` 会在启动或 `sb geo sync` 时通过该 Profile 的代理链路探测出口 IP，跨主页面与 Worker 原生注入对应时区和地理位置，并强制启用 `webrtc.ip_handling_policy = disable_non_proxied_udp`。

---

## 命令与接口文档

<details>
<summary><strong>完整 CLI 命令参考（<code>sb</code>）</strong></summary>

```sh
# 诊断 Chrome 内核哈希、代码签名、provisioning profile、engine-guard、策略、宿主 plist 与虚拟显示器
sb doctor

# 运行浏览器内置指纹、Passkey、Widevine 与反自动化检测套件（默认离屏有头模式）
sb doctor --fingerprint --strict          # 完整本地 + 远端检测站验证
sb doctor --fingerprint --local --strict  # 仅本地检测

# 查看状态（不会自动唤醒休眠中的守护进程或浏览器）
sb status

# 导航与页面读取（首条命令按需懒启动守护进程 + 虚拟显示器 + 原版 Chrome）
sb open https://example.com
sb snapshot --max-chars 1500
sb text "h1"
sb html "main"

# 显式以离屏虚屏模式或桌面可见模式启动
sb start
sb start --visible

# 标签页管理与手动内存回收
sb new-tab https://example.com
sb tabs
sb switch 0
sb pin 0
sb unpin 0
sb trim --keep 1
sb close-tab 1

# 页面交互、JS 执行、Cookie 与截图
sb click "a"
sb fill "input[name='q']" "hello world"
sb type "textarea" "agent input"
sb press Enter
sb wait 500
sb eval "navigator.userAgentData.brands"
sb cookies
sb screenshot ./page.png --full

# 终端实时预览（ANSI TrueColor 或 Kitty 图形协议）
sb watch --fps 6 --proto ansi

# 人工接管（移至主桌面或归还离屏虚拟显示器）
sb show
sb hide
sb open-external https://example.com

# 智能登录、本地加密凭据库（支持 Apple 密码 / Chrome CSV / TOTP）与软件 Passkeys
sb login --user me@example.com --pass "secret" --totp-secret JBSWY3DPEHPK3PXP --save
sb login                          # 零参数自动读取当前 Profile 凭据库 / 软件 Passkey 登录
sb vault import ./passwords.csv   # 导入 Apple 密码 / Chrome / 1Password / Bitwarden CSV
sb vault list
sb vault totp example.com
sb passkey enroll
sb passkey list

# 优雅关闭 Chrome、释放共享虚拟显示器租约、还原宿主 plist 并退出守护进程（0 RAM）
sb stop
sb stop --all
```

</details>

<details>
<summary><strong>多 Profile 并发控制、批量 RPC 与 Geo 管理</strong></summary>

```sh
sb -p work open https://example.com          # 定向单个 Profile，不修改默认激活项
SB_PROFILE_NAME=work sb status               # 通过环境变量指定 Profile

sb -p a,b,c start                            # 并发控制多个 Profile（最多 4 并发冷启动 / 8 并发 RPC）
sb --profiles a,b,c tabs
sb --all-running status                      # 仅查询运行中的 Profile，不唤醒休眠实例
sb -p a,b screenshot './shot-{profile}.png'

sb ps                                        # 实时面板：PID、Chrome 内存、标签数、状态、Geo、调用方、URL
sb ps --json                                 # 包含共享 Coordinator / 虚拟显示器开销
```

```sh
sb profile list
sb profile create work --tz America/New_York --locale en-US --window-size 1440x900 --theme-color '#2A6FDB' --notes "Work"
sb profile create jp-shop --proxy http://user:pass@127.0.0.1:8080 --geo auto --locale ja-JP --download-dir ~/Downloads/jp
sb profile ensure ci-bot --geo off            # 幂等创建，不启动 Chrome
sb profile use work
sb -p jp-shop open https://example.com
sb profile update jp-shop --proxy none --theme-color none --pref browser.show_home_button=true
sb profile clone work work-staging            # 默认仅克隆配置
sb profile clone work work-copy --include-secrets --include-browser-state
sb profile rm work-staging

sb -p jp-shop geo status                      # 查看当前模式、区域、时区与出口 IP（不触发网络探测）
sb -p jp-shop geo sync                        # 重新探测并同步出口地理位置
sb -p jp-shop geo grant https://maps.example.com
sb -p jp-shop geo revoke https://maps.example.com
```

</details>

<details>
<summary><strong>环境变量配置</strong></summary>

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `SB_HOME` | `~/Library/Application Support/StealthBrowser`（打包版）/ `./runtime`（开发版） | 自定义可写数据根目录 |
| `SB_SOCKET_DIR` | `/tmp/sb-<uid>`（打包版）/ `<SB_HOME>/profiles`（开发版） | 自定义 Unix Socket 目录（需小于 104 字节） |
| `SB_IDLE_TIMEOUT_MS` | `180000`（3 分钟） | 空闲超时后保存标签页（`0600`）并退出至 0 RAM |
| `SB_MAX_ACTIVE_TABS` | `2` | 最多同时保持活跃的 Chrome 标签页渲染进程数 |
| `SB_PROFILE_NAME` | 当前默认 Profile（`default`） | 覆盖目标 Profile 名称 |
| `SB_MAX_TOTAL_RAM_MB` | `4096` | 跨 Profile Chrome 总内存预算（80% 触发修剪，95% 触发休眠） |
| `SB_VDISPLAY_SIZE` | `1440x900` | 共享虚拟显示器尺寸（需要更大窗口时可调高） |
| `SB_MAX_VDISPLAYS` | `2` | 虚拟显示池上限（第二块屏在 Apple Silicon 上可能失去 Display P3） |
| `SB_WATCH_PROTO` | `ansi` | `sb watch` 默认终端渲染协议（`ansi` 或 `kitty`） |

</details>

<details>
<summary><strong>Node.js API</strong></summary>

```js
import {
  launch,
  browserInfo,
  createBackgroundTab,
  showBrowserWindow,
  hideBrowserWindow,
  closeBrowserGracefully,
} from './index.mjs';

// 默认在共享离屏 macOS CGVirtualDisplay 上启动有头原版 Chrome（传入 { visible: true } 可直接显示在主屏幕）
const ctx = await launch('./runtime/profiles/default/user-data-chrome');
console.log(browserInfo());

const bgTab = await createBackgroundTab(ctx, 'https://example.com/');
console.log(await bgTab.title());

await showBrowserWindow(ctx);
await hideBrowserWindow(ctx);
await closeBrowserGracefully(ctx);
```

</details>

<details>
<summary><strong>构建、测试与 DMG 打包</strong></summary>

```sh
# 下载并校验 Sparkle 2 框架与签名工具
npm run sparkle:fetch

# 同步并校验原版 Chrome 内核
npm run sync-chrome
npm run sync-chrome:check

# 运行隔离性、凭据迁移、批量 RPC / sb ps、共享显示池 + 看门狗容灾、Geo 路由与内存管家测试
npm test

# 构建 Stealth Pilot.app（内嵌 Sparkle.framework）、由内而外签名前端壳并保留 Chrome 原生签名、运行严格指纹验收并打包 DMG
/usr/local/bin/sb stop --all || true; pkill -x StealthBrowser || true
npm run build:dmg

# 首次配置 Apple 公证凭证后，一条命令完成构建、Apple 公证、Sparkle 签名、Release 发布与 Homebrew Tap 同步：
xcrun notarytool store-credentials "StealthBrowser-Notary" --apple-id "<apple-id>" --team-id "3K364SBQT3"
npm run release:macos -- --notarize --publish
```

</details>

---

## 贡献与安全

欢迎提交 Issue 与 Pull Request，详情请阅读 [CONTRIBUTING.md](./CONTRIBUTING.md) 与 [SECURITY.md](./SECURITY.md)。

> **免责声明：** 本项目仅限用于**个人技术研究、浏览器自动化测试与经授权的测试场景**。请勿用于违反目标网站服务条款、绕过安全控制或未授权自动化操作，使用风险由使用者自行承担。

基于 [MIT License](./LICENSE) 开源。
