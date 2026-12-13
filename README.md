# stealth-browser

> **免责声明 / Disclaimer**
>
> 本项目**仅用于浏览器自动化技术、浏览器指纹与 Client Hints 机制的学习、研究与合法测试**。
> 请勿将本项目用于违反目标网站服务条款（Terms of Service）、绕过安全防护与反自动化验证、未经授权的访问或任何违法违规用途。使用本项目所产生的一切法律责任与后果均由使用者自行承担。
>
> This project is provided **strictly for educational, research, and authorized testing purposes**. Do not use it to violate any website's Terms of Service, bypass security/anti-bot controls, or perform unauthorized automation. You are solely responsible for how you use this tool.

---

一个轻量的单内核隔离 CLI 浏览器与自动化运行库（v2.0）：

## 核心架构闭环

1. **包内单内核（唯一 >100MB Framework 托管在 GitHub Release，自动精确同步）**：
   - 锁定版本的 Chrome for Testing 159.0.8154.6（playwright rev 1255）随包放在 `./runtime/cft/`，由 `runtime/cft/manifest.json` 单一声明；不扫描本机 Chrome，无 `STEALTH_BROWSER` / `STEALTH_CHROME_PATH` 内核分支；
   - 仅单个超过 GitHub 100MB 限制的 `Google Chrome for Testing Framework`（244.6 MiB，已 adhoc 重签封印）被 `.gitignore` 并以 `.gz`（~109 MiB）托管在本仓库 GitHub Release：`npm install`（`postinstall`）、`git pull`（`.githooks`）、`npm run doctor` 以及首次启动浏览器均会按 `manifest.json` 自动拉取并校验 SHA-256 到精确路径；
   - macOS 离屏虚拟屏助手 `./runtime/bin/vdisplay`（基于 `CGVirtualDisplay`，53KB）**预编译**随包内置，实现**真正有头、硬件 GPU / Retina / P3、不抢焦点也不弹出到主屏**的后台运行模式，不依赖本机 Xcode / clang。
2. **极轻零依赖 CLI → Unix Socket → 懒启动自动休眠 Daemon**：
   - `bin/cli.mjs`（`stealth-browser` / `sb`）仅依赖 Node 内置模块，毫秒级启动；
   - 通过 Unix Socket（`./runtime/daemon.sock`）通信，首次浏览器命令时懒启动 Daemon；
   - 默认闲置 **10 分钟** 自动关闭浏览器（CDP `Browser.close`）、销毁虚拟屏并退出 Daemon，**归 0 RAM**。
3. **`patchright-core` + 极简 CDP 缺口补齐**：
   - 95% 的 Agent / 开发交互由 `patchright-core` 完成（Playwright 兼容 API，与 `playwright-core@1.65.2` 锁定同一 CfT revision 1255，但已修补页面主框架的 `Runtime.enable` 泄露，避免被 `rebrowser-bot-detector` / `deviceandbrowserinfo` 的 CDP-console 检测命中）；
   - CDP 仅补底层缺口：`Target.createTarget({ background: true })` 后台建标签不抢焦点、`Browser.close` 优雅落盘退出、以及浏览器级 `Emulation.setUserAgentOverride` 将 CfT 在主文档 / OOPIF / 弹窗 / DedicatedWorker / SharedWorker / ServiceWorker 全链路对外标识对齐为正常 `Google Chrome`。

## 安装

需要 Node.js >= 20。`npm install` 会安装 `patchright-core`、自动从本仓库 GitHub Release 拉取并校验 `Google Chrome for Testing Framework` 到精确路径，同时启用本地 `.githooks`（确保后续 `git pull` / `git checkout` / `git rebase` 自动同步最新 Release 资产）：

```sh
npm install
npm run doctor
```

如需手动同步或强制校验 Release 资产：

```sh
npm run fetch-cft
```

升级内核时替换 `./runtime/cft/`、更新 `runtime/cft/manifest.json`，然后依次重签并发布新 Release 资产：

```sh
npm run resign
npm run cft:release
```

如需重新编译 `vdisplay`（仅改了 `native/vdisplay.m` 才需要）：

```sh
clang -fobjc-arc -O2 -Wall -framework Foundation -framework CoreGraphics native/vdisplay.m -o runtime/bin/vdisplay
```

## CLI 使用方式

```sh
# 诊断包内 CfT、codesign 封印、vdisplay、patchright-core 与 Daemon 状态（不启动浏览器）
node bin/cli.mjs doctor

# 浏览器内指纹与反爬检测回归（默认虚拟屏有头；--local 跳过远程检测站）
node bin/cli.mjs doctor --fingerprint

# 升级 ./runtime/cft/ 后必须执行一次：重新 adhoc 签名，使 codesign --deep --strict 通过
npm run resign

# 查看状态（不触发懒启动）
node bin/cli.mjs status

# 打开网页（首次执行自动懒启动 Daemon + 虚拟屏 + CfT）
node bin/cli.mjs open https://example.com
node bin/cli.mjs snapshot
node bin/cli.mjs text h1

# 后台新建标签页（CDP Target.createTarget background:true，不抢焦点）
node bin/cli.mjs new-tab https://httpbin.org/headers
node bin/cli.mjs tabs

# 交互与截图
node bin/cli.mjs click "a"
node bin/cli.mjs eval "navigator.userAgentData.brands"
node bin/cli.mjs screenshot ./out.png

# 立即关闭浏览器 + 销毁虚拟屏 + 退出 Daemon（归 0 RAM）
node bin/cli.mjs stop
```

常用环境变量：
- `SB_IDLE_TIMEOUT_MS`：自定义空闲休眠时间（默认 `600000` 即 10 分钟）
- `SB_SOCKET`：自定义 Unix Socket 路径（默认 `./runtime/daemon.sock`）
- `SB_PROFILE`：自定义持久 Profile 目录（默认 `./runtime/profile`）

## 库 API 调用

```js
import { launch, browserInfo, createBackgroundTab, closeBrowserGracefully } from 'stealth-browser';

console.log(browserInfo());

// 默认使用 ./runtime/cft/，macOS 下默认自动启用 ./runtime/bin/vdisplay 后台有头模式
const ctx = await launch('./runtime/profile');
const bgTab = await createBackgroundTab(ctx, 'https://example.com/');
console.log(await bgTab.title());
await closeBrowserGracefully(ctx); // 发送 CDP Browser.close 并自动销毁虚拟屏
```

## License

[MIT](./LICENSE)
