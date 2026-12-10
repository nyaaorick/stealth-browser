# stealth-browser

> **免责声明 / Disclaimer**
>
> 本项目**仅用于浏览器自动化技术、浏览器指纹与 Client Hints 机制的学习、研究与合法测试**。
> 请勿将本项目用于违反目标网站服务条款（Terms of Service）、绕过安全防护与反自动化验证、未经授权的访问或任何违法违规用途。使用本项目所产生的一切法律责任与后果均由使用者自行承担。
>
> This project is provided **strictly for educational, research, and authorized testing purposes**. Do not use it to violate any website's Terms of Service, bypass security/anti-bot controls, or perform unauthorized automation. You are solely responsible for how you use this tool.

---

一个轻量的 Playwright Chromium **Host-faithful** 启动封装（优先沿用本机真实 GPU / 屏幕 / 色彩空间 / 系统行为，只做去自动化痕迹与信号自洽），返回原生 Playwright `BrowserContext`。

## 特性

- **内核自动选择（跨平台）**：默认优先检测本机桌面版 Google Chrome（支持 macOS / Linux / Windows，也支持 macOS `.app` 路径），未找到时回退到 Playwright 托管的完整版 Chrome for Testing（避免落入 `chrome-headless-shell`）。
- **Host-faithful 启动参数精简**：
  - 通过 `ignoreDefaultArgs` 精确剔除会引入指纹差异的 Playwright 默认开关（`--disable-popup-blocking`、`--force-color-profile=srgb`、`--disable-field-trial-config`、`--disable-component-update`、`--disable-default-apps`、`--enable-unsafe-swiftshader`、以及真 Chrome 下的扩展禁用开关），保留原生弹窗拦截、Display P3 色域、硬件 WebGL 与 Widevine CDM；
  - 将 Playwright 的 16 项 `--disable-features` 精简为仅保留 Playwright 稳定性必需的 4 项核心开关，恢复 Chrome 原生 `ThirdPartyStoragePartitioning`、`HttpsUpgrades` 等行为；
  - macOS 下默认开启 `chromiumSandbox: true`（去除真 Chrome 的 `--no-sandbox` 警告条）。
- **自然窗口几何与全链路 Client Hints 自洽**：
  - 保留 `viewport: null`；有头模式默认 `windowSize: null`（使用真实桌面窗口尺寸，避免在高分屏上被强行 clamp），无头模式默认 `'1440,900'`。
  - 真 Chrome 有头模式保持 100% 原生不干预；无头或 CfT 模式下，通过持久化 CDP `Emulation.setUserAgentOverride` 携带本机真实架构/系统版本与 Chromium GREASE 品牌表，对齐主文档、iframe、新标签页与 Worker 的 HTTP/JS UA-CH。
  - 通过保守的原型链 `Proxy` 包装处理 `navigator.webdriver` 与无头权限状态（保持 `[native code]` 描述符与真实 `PermissionStatus` 实例，零自定义泄露属性）；不再默认凭空注入空的 `window.chrome.runtime`（如需兼容旧检测可显式传 `chromeRuntimeShim: true`）。
- **零侵入 API**：`launch()` 返回原生 Playwright `BrowserContext`（额外挂载 `ctx.__stealth` 用于查看当前内核信息）。

## 安装

需要 Node.js >= 20（ESM）：

```sh
npm install
```

如果本机未安装桌面版 Google Chrome，或希望使用 Chrome for Testing 作为回退内核：

```sh
npx playwright install chromium
```

在其他本地项目中作为依赖引用（例如使用本地路径依赖）：

```json
{
  "dependencies": {
    "stealth-browser": "file:../tools/stealth-browser"
  }
}
```

## 使用方式

### 1. 代码中调用

```js
import { launch, browserInfo } from 'stealth-browser';

// 查看即将使用的浏览器二进制与版本（不启动窗口）
console.log(browserInfo());

// 启动持久化上下文（返回原生 Playwright BrowserContext）
const ctx = await launch('./data/my_profile', {
  headless: false,
  // windowSize: '1440,900',   // 可选：有头默认 null（自然桌面尺寸），无头默认 '1440,900'；也支持 { width, height }
  // chromeRuntimeShim: false, // 可选：默认 false（与真 Chrome 行为一致）；设为 true 可为旧检测补空 chrome.runtime
  args: [
    // 可选：追加 Chrome 启动参数，例如代理
    // '--proxy-server=http://127.0.0.1:7890',
  ],
  contextOptions: {
    // 可选：透传给 chromium.launchPersistentContext 的选项
    // locale: 'en-US',
  },
});

const page = ctx.pages()[0] || (await ctx.newPage());
await page.goto('https://example.com/');
await ctx.close();
```

> **提示**：`opts.args` 与 `contextOptions.args` 会安全合并（其中 `--disable-blink-features` / `--disable-features` / `--enable-features` 做逗号并集合并，其余开关后写优先）；`contextOptions.ignoreDefaultArgs` 为数组时也会与内置剔除列表合并（不建议传 `ignoreDefaultArgs: true`，会跳过 Playwright 的 `userDataDir` 与 `remote-debugging-pipe` 参数）。

### 2. 运行指纹自检脚本

```sh
# 有界面模式
npm run check
# 或
npx stealth-check

# 无界面模式
npm run check:headless
# 或
npx stealth-check --headless
```

自检会在当前工作目录下的 `./data/` 中创建临时测试 profile 与截图。

### 3. 环境变量

| 变量 | 可选值 / 示例 | 说明 |
|---|---|---|
| `STEALTH_BROWSER` | `auto`（默认）\| `chrome` \| `chromium` | 控制内核选择策略：`auto` 优先真 Chrome，`chrome` 强制真 Chrome，`chromium` 强制 Playwright CfT |
| `STEALTH_CHROME_PATH` | `/path/to/Google Chrome` | 手动指定 Chrome 可执行文件路径 |

快速查看当前解析到的内核身份：

```sh
node -e "import('./index.mjs').then(m => console.log(m.browserInfo()))"
```

## 注意事项

- **Profile 路径与锁**：`userDataDir` 相对当前运行目录解析；同一个 profile 目录不可同时被多个进程打开（Chrome 单例锁）。
- **平台说明**：已内置 macOS / Linux / Windows 常见桌面 Chrome 检测路径；也可通过 `STEALTH_CHROME_PATH` 指定可执行文件（macOS 支持直接传 `.app` 路径），或设置 `STEALTH_BROWSER=chromium` 使用 Playwright CfT。

## License

[MIT](./LICENSE)
