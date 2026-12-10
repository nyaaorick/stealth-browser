# stealth-browser

> **免责声明 / Disclaimer**
>
> 本项目**仅用于浏览器自动化技术、浏览器指纹与 Client Hints 机制的学习、研究与合法测试**。
> 请勿将本项目用于违反目标网站服务条款（Terms of Service）、绕过安全防护与反自动化验证、未经授权的访问或任何违法违规用途。使用本项目所产生的一切法律责任与后果均由使用者自行承担。
>
> This project is provided **strictly for educational, research, and authorized testing purposes**. Do not use it to violate any website's Terms of Service, bypass security/anti-bot controls, or perform unauthorized automation. You are solely responsible for how you use this tool.

---

一个轻量的 Playwright Chromium 启动封装（macOS），在保留原生 Playwright `BrowserContext` API 的同时，优先调用本机桌面版 Google Chrome（不存在时回退至 Playwright 的 Chrome for Testing），并保持窗口尺寸、UA 与 Client Hints 的一致性。

## 特性

- **内核自动选择**：默认优先检测 `/Applications/Google Chrome.app` 与 `~/Applications/Google Chrome.app`，未找到时回退到 Playwright 托管的完整版 Chrome for Testing（避免落入 `chrome-headless-shell`）。
- **轻量、保守的初始化配置**：
  - 移除 `--enable-automation`，附加 `--disable-blink-features=AutomationControlled`。
  - 保留 `viewport: null`，使用真实窗口尺寸指标（`outerWidth/Height` 与 `innerWidth/Height`）。
  - 仅在缺失时通过保守的 `initScript` 补齐 `navigator.webdriver`、`window.chrome.runtime`、`navigator.userAgentData` 及无头模式下的 `Notification.permission`。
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
  windowSize: '1366,1000',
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

> **提示**：如需追加 Chrome 启动参数，请使用顶层的 `args` 选项，不要写在 `contextOptions.args` 中（后者会覆盖内置参数）。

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
- **平台说明**：内置的桌面 Chrome 检测路径面向 macOS；在 Linux / Windows 上可通过 `STEALTH_CHROME_PATH` 指定可执行文件，或设置 `STEALTH_BROWSER=chromium` 使用 Playwright CfT。

## License

[MIT](./LICENSE)
