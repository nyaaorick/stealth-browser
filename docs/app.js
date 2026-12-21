(() => {
  const I18N = {
    en: {
      skip: 'Skip to main content',
      'nav.arch': 'Architecture',
      'nav.agents': 'Agents',
      'nav.compare': 'Compare',
      'nav.github': 'GitHub',
      'nav.download': 'Download',
      'hero.titleMain': 'Meet Stealth Pilot.',
      'hero.titleMuted': 'The invisible, native browser for AI agents.',
      'hero.ctaDownload': 'Download DMG',
      'hero.ctaGithub': 'GitHub',
      'hero.meta': 'macOS Apple Silicon · Genuine Chrome · 0 MB Idle · MIT',
      'demo.virtualTag': 'ScreenCaptureKit · Offscreen Display #4',
      'demo.takeoverBadge': 'Browser Window on Main Screen',
      'demo.takeoverNote': 'Automation paused for 2FA, login, or Touch ID Passkey.',
      'demo.agentControl': 'Stealth Pilot has control',
      'demo.humanControl': 'You have control',
      'demo.showBtn': 'Show on Desktop',
      'demo.releaseBtn': 'Release',
      'demo.editorVirtual': 'Focus stays cleanly in your workspace.',
      'demo.editorTakeover': 'Chrome moved onscreen — agent mutations paused.',
      'intro.leadTitle': 'Stealth Pilot wraps unmodified genuine Google Chrome in a native macOS menu bar shell.',
      'intro.leadBody': 'It runs strictly headed on an offscreen Retina Display P3 virtual display — zero focus stealing, zero UA/JS spoofing, full Touch ID Passkeys, and 0 MB RAM when idle.',
      'intro.leftEyebrow': 'YOUR MAIN SCREEN',
      'intro.leftTitle': 'Editor, terminal & focus untouched',
      'intro.leftItem1': 'SwiftUI menu bar + floating monitor',
      'intro.leftItem2': 'Live caller attribution (Claude Code, Codex, Cursor)',
      'intro.leftItem3': '1-click Show on Desktop or Virtual Takeover',
      'intro.rightEyebrow': 'OFFSCREEN CGVIRTUALDISPLAY · 1440×900@2X',
      'intro.rightTitle': 'Unmodified Chrome (EQHXZ8M8AV)',
      'intro.rightItem1': 'Metal WebGL, Display P3, Widevine CDM, natural chrome',
      'intro.rightItem2': 'Apple iCloud Keychain, Touch ID Passkeys, Mic & Camera',
      'intro.rightItem3': 'patchright-core RPC (no Runtime.enable leak)',
      'local.title': 'Real Chrome, without the chaos.',
      'local.sub': 'No headless flags, no injected navigator shims, and no popups jumping over your active editor window.',
      'local.col1Title': 'Shared Offscreen Virtual Display',
      'local.col1Body': 'A lightweight on-demand coordinator (src/coordinator.mjs) pools one 1440×900@2x Display P3 CGVirtualDisplay across active profiles using socket-bound refcounted leases, so 5–10+ concurrent profiles never hit Apple Silicon’s virtual display limit.',
      'local.col2Title': 'Unmodified Binary, Native Security',
      'local.col2Body': 'Chrome’s genuine EQHXZ8M8AV bundle and embedded.provisionprofile stay completely untouched. Apple iCloud Keychain, Touch ID Passkeys, Microphone & Camera TCC permissions work natively, while a transactional journal restores host com.google.Chrome defaults.',
      'trio.t1Title': '1-click desktop takeover',
      'trio.t1Body': 'Bring any profile’s Chrome window to your main screen for 2FA, QR Passkeys, or manual verification, then release it back offscreen.',
      'trio.t2Title': 'Take over on virtual display',
      'trio.t2Body': 'Right-click any profile to interact directly inside the enlarged preview window without moving Chrome windows onto your desktop.',
      'trio.t3Title': 'Live caller attribution',
      'trio.t3Body': 'See in real time whether Claude Code, Codex, Antigravity, Cursor, OpenCode, or your shell is driving a browser profile.',
      'script.title': 'A browser your agents and scripts can drive.',
      'script.sub': 'Every command talks over a per-profile Unix socket with serialized mutations, compact snapshots, and automatic idle teardown.',
      'script.tab1': 'Navigate lazily on an offscreen display.',
      'script.tab2': 'Read compact snapshots built for LLMs.',
      'script.tab3': 'Click, fill forms, and evaluate JavaScript.',
      'script.tab4': 'Fan out across isolated profiles in parallel.',
      'script.tab5': 'Hand off to a human for 2FA or Passkeys.',
      'script.tab6': 'Checkpoint tabs and sleep back to 0 MB RAM.',
      'script.copy': 'Copy CLAUDE.md snippet',
      'script.copied': 'Copied to clipboard',
      'pair1.title': 'Every running profile, one menu bar.',
      'pair1.body': 'Inspect PIDs, memory footprints, active tabs, region/timezone badges, live caller, and URL across every running profile with sb ps or directly from the menu bar.',
      'pair2.title': '0 MB idle. Hard memory ceiling.',
      'pair2.body': 'Two-tier tab lifecycle keeps at most 2 active renderers live and suspends clean background tabs. Above 80% total RAM the governor trims; above 95% it checkpoints and hibernates; after 3 min idle, zero processes remain.',
      'pair2.activeLabel': 'Active Renderers',
      'pair2.budgetLabel': 'Cross-Profile Budget (SB_MAX_TOTAL_RAM_MB)',
      'pair2.idleNote': 'Idle timeout (3 min) → saves 0600 session-tabs.json → 0 processes',
      'caps.leadTitle': 'Built for hostile environments and real accounts.',
      'caps.leadBody': 'No fragile init-scripts, no leaked shell secrets, and no orphaned Chromium processes left behind when a run exits early.',
      'caps.c1Title': 'Native Engine Guard (kqueue + flock)',
      'caps.c1Body': 'A detached kqueue() watchdog tears down a crashed daemon’s own Chrome tree without touching sibling profiles or the shared display, serializes profile mutations with POSIX flock, excludes Crashpad from Time Machine, and filters shell API keys from Chrome’s environment.',
      'caps.c2Title': 'Strict Per-Profile Vault & Geo/WebRTC Sync',
      'caps.c2Body': 'Every profile isolates its own user-data-chrome/, TOTP/password vault (Apple & Chrome CSV import), software Passkeys, and geo-state.json (0700/0600). Egress IP geo syncs native timezone across frames and workers while locking WebRTC against non-proxied UDP leaks.',
      'cmp.title': 'How Stealth Pilot compares',
      'cmp.sub': 'Local control and native macOS fidelity without cloud browser lock-in or headless compromises.',
      'cmp.hCap': 'Capability',
      'cmp.hPw': 'Headless Playwright / Puppeteer',
      'cmp.hCloud': 'Cloud Browser SaaS',
      'cmp.r1k': 'Browser Binary & GPU',
      'cmp.r1a': 'Unmodified Google Chrome + Metal Display P3 (DPR=2)',
      'cmp.r1b': 'Headless shell / stripped flags / software WebGL',
      'cmp.r1c': 'Remote Linux container Chrome',
      'cmp.r2k': 'Screen & Focus Stealing',
      'cmp.r2a': 'Zero popups — parked on offscreen CGVirtualDisplay',
      'cmp.r2b': 'Blind headless, or pops windows over your workspace',
      'cmp.r2c': 'Remote only',
      'cmp.r3k': 'Live Monitoring',
      'cmp.r3a': 'Passive ScreenCaptureKit window (0 CDP attach)',
      'cmp.r3b': 'Manual screenshots or DevTools attach',
      'cmp.r3c': 'WebRTC / VNC stream',
      'cmp.r4k': 'Passkeys, Touch ID & Mic',
      'cmp.r4a': 'Native iCloud Keychain, Touch ID, Mic & Camera',
      'cmp.r4b': 'Mocked / unavailable',
      'cmp.r4c': 'No local Touch ID or iCloud',
      'cmp.r5k': 'Human Takeover',
      'cmp.r5a': '1-click Show on Desktop or Virtual Display takeover',
      'cmp.r5b': 'Restart browser or custom harness',
      'cmp.r5c': 'Hosted relay latency',
      'cmp.r6k': 'Idle RAM & Privacy',
      'cmp.r6a': '0 MB auto-sleep · 100% local MIT',
      'cmp.r6b': 'Long-lived local Node & Chromium processes',
      'cmp.r6c': 'Usage-billed · credentials leave device',
      'cmp.demoCaption': 'CLI commands lazily boot Chrome on the offscreen virtual display while ScreenCaptureKit streams live into the menu bar monitor.',
      'cta.title': 'Download your agent’s new browser.',
      'cta.note': 'macOS Apple Silicon · Developer ID Signed · MIT',
      'cta.download': 'Download DMG',
      'cta.github': 'View on GitHub',
      'foot.releases': 'Releases',
      'foot.docs': 'Documentation',
      'foot.issues': 'Issues',
    },
    zh: {
      skip: '跳至正文内容',
      'nav.arch': '核心架构',
      'nav.agents': 'Agent 驱动',
      'nav.compare': '方案对比',
      'nav.github': 'GitHub',
      'nav.download': '下载 DMG',
      'hero.titleMain': 'Stealth Pilot.',
      'hero.titleMuted': '为 AI Agent 而生的 macOS 隐形原生浏览器。',
      'hero.ctaDownload': '下载 DMG',
      'hero.ctaGithub': 'GitHub 仓库',
      'hero.meta': 'macOS Apple Silicon · 原版 Google Chrome · 空闲 0 MB · MIT 开源',
      'demo.virtualTag': 'ScreenCaptureKit · 离屏虚拟显示器 #4',
      'demo.takeoverBadge': '浏览器窗口已移至主屏幕',
      'demo.takeoverNote': '自动化已暂停，可完成 2FA、登录或 Touch ID Passkey 验证。',
      'demo.agentControl': 'Stealth Pilot 控制中',
      'demo.humanControl': '当前由你人工接管',
      'demo.showBtn': '显示到桌面',
      'demo.releaseBtn': '交还后台',
      'demo.editorVirtual': '你的编辑器与终端焦点完全不受干扰。',
      'demo.editorTakeover': 'Chrome 已移到主桌面，Agent 写入操作已自动暂停。',
      'intro.leadTitle': 'Stealth Pilot 将未经修改的正版 Google Chrome 封装进原生 macOS 菜单栏外壳。',
      'intro.leadBody': '它严格以有头模式运行在离屏 Retina Display P3 虚拟显示器上——不弹窗抢焦点、零 UA/JS 伪造注入、完整保留 Touch ID Passkeys，空闲自动休眠降至 0 MB 内存。',
      'intro.leftEyebrow': '你的主屏幕',
      'intro.leftTitle': '编辑器、终端与输入焦点丝毫不受打扰',
      'intro.leftItem1': 'SwiftUI 菜单栏 + 可固定悬浮监控窗',
      'intro.leftItem2': '实时识别调用方（Claude Code、Codex、Cursor）',
      'intro.leftItem3': '一键 Show on Desktop 或虚屏内直接接管',
      'intro.rightEyebrow': '离屏 CGVIRTUALDISPLAY · 1440×900@2X',
      'intro.rightTitle': '原版 Google Chrome (EQHXZ8M8AV)',
      'intro.rightItem1': '完整 Metal WebGL、Display P3、Widevine CDM 与真实窗口外观',
      'intro.rightItem2': '原生 Apple iCloud 钥匙串、Touch ID Passkeys、麦克风与摄像头',
      'intro.rightItem3': 'patchright-core 通信（无 Runtime.enable 泄露）',
      'local.title': '真正的 Chrome，告别混乱与干扰。',
      'local.sub': '没有 Headless 无头妥协，没有脆弱的 JS 指纹补丁，也没有突然弹到你光标前面的浏览器窗口。',
      'local.col1Title': '共享离屏虚拟显示池',
      'local.col1Body': '按需启动的协调器（src/coordinator.mjs）通过 Socket 引用计数租约让多个 Profile 共享同一块 1440×900@2x Display P3 虚拟屏，并发运行 5–10+ 个环境也不会撞上 Apple Silicon 的显示器数量限制。',
      'local.col2Title': '内核零篡改，保留原生安全栈',
      'local.col2Body': '官方 Chrome（EQHXZ8M8AV）与 embedded.provisionprofile 保持原封不动。iCloud 钥匙串、Touch ID Passkeys 与麦克风/摄像头 TCC 权限全部原生可用，同时通过事务日志隔离宿主 com.google.Chrome 配置。',
      'trio.t1Title': '一键拉回主桌面接管',
      'trio.t1Body': '遇到二次验证、扫码 Passkey 或人工确认时，一键将窗口拉回主屏幕并暂停自动化，完成后一键放回虚拟屏。',
      'trio.t2Title': '虚屏内直接鼠标键盘接管',
      'trio.t2Body': '右键菜单栏监控窗或 Profile，即可在放大的实时预览内直接操作 Chrome，无需把窗口搬到桌面。',
      'trio.t3Title': '实时 Agent 调用归因',
      'trio.t3Body': '在菜单栏和状态面板中实时看清是 Claude Code、Codex、Antigravity、Cursor、OpenCode 还是 Shell 在驱动哪个 Profile。',
      'script.title': '让 Agent 与脚本像呼吸一样驱动浏览器。',
      'script.sub': '每条 CLI 指令都通过各 Profile 独立的 Unix Socket 串行执行，支持紧凑快照与空闲自动销毁。',
      'script.tab1': '在离屏虚拟显示器上按需懒启动并打开网页。',
      'script.tab2': '直接读取专为大模型裁剪的紧凑页面快照。',
      'script.tab3': '点击、填写表单、键入与执行页面 JavaScript。',
      'script.tab4': '跨多个隔离 Profile 并行批量执行任务。',
      'script.tab5': '随时切换为人工接管完成 2FA 或 Passkey。',
      'script.tab6': '自动保存标签页并彻底退出，内存归零。',
      'script.copy': '复制 CLAUDE.md 片段',
      'script.copied': '已复制到剪贴板',
      'pair1.title': '所有运行中的 Profile，一屏尽收眼底。',
      'pair1.body': '通过 sb ps 或菜单栏悬浮窗随时查看每个 Profile 的进程 PID、内存占用、标签页数、出口区域/时区徽章、当前调用方与 URL。',
      'pair2.title': '空闲 0 MB，跨环境硬内存封顶。',
      'pair2.body': '两级标签生命周期默认仅保留最多 2 个活跃渲染器，干净后台标签自动挂起；总内存超 80% 触发修剪，超 95% 自动存档休眠，空闲 3 分钟后 0 进程残留。',
      'pair2.activeLabel': '活跃标签页渲染器',
      'pair2.budgetLabel': '跨 Profile 总内存预算 (SB_MAX_TOTAL_RAM_MB)',
      'pair2.idleNote': '空闲超时（3 分钟）→ 保存 0600 session-tabs.json → 进程清零',
      'caps.leadTitle': '为高隔离度与真实账号环境而设计。',
      'caps.leadBody': '不依赖脆弱的初始化脚本注入，不向浏览器泄露 Shell 敏感环境变量，进程异常崩溃也不会留下孤儿 Chromium。',
      'caps.c1Title': '原生引擎守卫 (kqueue + flock)',
      'caps.c1Body': '独立的 kqueue() 看门狗会在守护进程意外崩溃时精准清理对应 Chrome 进程树并还原宿主 plist（绝不误伤其他 Profile 或共享虚拟屏），同时使用 POSIX flock 串行化写入并过滤 API Key 等敏感环境变量。',
      'caps.c2Title': '严格 Profile 隔离库与出口 Geo/WebRTC 同步',
      'caps.c2Body': '每个 Profile 独享 0700/0600 隔离的 user-data-chrome/、密码与 TOTP 凭据库（支持导入 Apple 密码与 Chrome CSV）以及软件 Passkeys；启动或同步时按实际出口路由原生注入时区并锁定 WebRTC 防泄漏策略。',
      'cmp.title': '方案对比',
      'cmp.sub': '兼顾本地隐私控制与 macOS 原生浏览器保真度，告别无头妥协与云端按次计费。',
      'cmp.hCap': '核心能力',
      'cmp.hPw': 'Headless Playwright / Puppeteer',
      'cmp.hCloud': '云端浏览器 SaaS',
      'cmp.r1k': '内核与 GPU 渲染',
      'cmp.r1a': '官方原版 Google Chrome + Metal Display P3 (DPR=2)',
      'cmp.r1b': 'Headless Shell / 裁剪参数 / 软件 WebGL',
      'cmp.r1c': '远端 Linux 容器 Chrome',
      'cmp.r2k': '桌面抢焦点与干扰',
      'cmp.r2a': '零弹窗——驻留在离屏 CGVirtualDisplay',
      'cmp.r2b': '无界面盲跑，或频繁弹窗遮挡工作区',
      'cmp.r2c': '仅在远端',
      'cmp.r3k': '实时监控预览',
      'cmp.r3a': '被动 ScreenCaptureKit 监控窗（0 CDP 附加）',
      'cmp.r3b': '手动截图或连接 DevTools',
      'cmp.r3c': 'WebRTC / VNC 推流',
      'cmp.r4k': 'Passkeys、Touch ID 与麦克风',
      'cmp.r4a': '原生支持 iCloud 钥匙串、Touch ID、麦克风与摄像头',
      'cmp.r4b': '通常被 Mock 或不可用',
      'cmp.r4c': '无本地 Touch ID 与 iCloud',
      'cmp.r5k': '人工接管体验',
      'cmp.r5a': '一键 Show on Desktop 或虚屏预览内接管',
      'cmp.r5b': '需重启有头模式或手写桥接',
      'cmp.r5c': '存在远程操作延迟',
      'cmp.r6k': '空闲内存与隐私安全',
      'cmp.r6a': '0 MB 自动休眠 · 100% 本地 MIT 开源',
      'cmp.r6b': '常驻本地 Node 与 Chromium 进程',
      'cmp.r6c': '按量付费 · Cookie 与账号需上传云端',
      'cmp.demoCaption': 'CLI 指令在离屏虚拟显示器中懒启动正版 Chrome，同时由 ScreenCaptureKit 实时推流至菜单栏监控窗。',
      'cta.title': '下载属于你 AI Agent 的新浏览器。',
      'cta.note': 'macOS Apple Silicon · Developer ID 签名 · MIT 开源',
      'cta.download': '下载 DMG',
      'cta.github': '前往 GitHub',
      'foot.releases': '版本发布',
      'foot.docs': '完整文档',
      'foot.issues': '问题反馈',
    },
  };

  const SCRIPT_EXAMPLES = {
    open: {
      label: 'sb — open',
      html: `<span class="tok-com"># First command lazily boots daemon + virtual display + Chrome</span>
<span class="tok-op">$</span> <span class="tok-fn">sb</span> <span class="tok-kw">open</span> <span class="tok-str">https://example.com</span>
<span class="tok-ok">{</span> <span class="tok-prop">"ok"</span><span class="tok-op">:</span> true, <span class="tok-prop">"mode"</span><span class="tok-op">:</span> <span class="tok-str">"virtual-display"</span>, <span class="tok-prop">"display"</span><span class="tok-op">:</span> <span class="tok-str">"1440x900@2x"</span> <span class="tok-ok">}</span>`,
    },
    snapshot: {
      label: 'sb — snapshot',
      html: `<span class="tok-com"># Compact visible headings, interactive selectors & text</span>
<span class="tok-op">$</span> <span class="tok-fn">sb</span> <span class="tok-kw">snapshot</span> --max-chars 1500
<span class="tok-ok">{</span> <span class="tok-prop">"title"</span><span class="tok-op">:</span> <span class="tok-str">"Example Domain"</span>, <span class="tok-prop">"interactive"</span><span class="tok-op">:</span> <span class="tok-ok">[</span><span class="tok-str">"a"</span><span class="tok-ok">]</span> <span class="tok-ok">}</span>`,
    },
    interact: {
      label: 'sb — interact',
      html: `<span class="tok-com"># Drive real page inputs without Runtime.enable leaks</span>
<span class="tok-op">$</span> <span class="tok-fn">sb</span> <span class="tok-kw">fill</span> <span class="tok-str">"input[name='q']"</span> <span class="tok-str">"apple silicon"</span>
<span class="tok-op">$</span> <span class="tok-fn">sb</span> <span class="tok-kw">press</span> Enter
<span class="tok-op">$</span> <span class="tok-fn">sb</span> <span class="tok-kw">eval</span> <span class="tok-str">"navigator.userAgentData.brands"</span>`,
    },
    parallel: {
      label: 'sb — batch profiles',
      html: `<span class="tok-com"># Fan out across isolated profiles (bounded concurrency)</span>
<span class="tok-op">$</span> <span class="tok-fn">sb</span> -p work,jp-shop <span class="tok-kw">open</span> <span class="tok-str">https://example.com</span> --json
<span class="tok-op">$</span> <span class="tok-fn">sb</span> <span class="tok-kw">ps</span>
<span class="tok-dim">default ★  working   US · America/Los_Angeles  312 MB</span>`,
    },
    takeover: {
      label: 'sb — human handoff',
      html: `<span class="tok-com"># Pause agent mutations and complete 2FA / Touch ID Passkey</span>
<span class="tok-op">$</span> <span class="tok-fn">sb</span> <span class="tok-kw">show</span>
<span class="tok-dim"># ...sign in with Touch ID or security key on main screen...</span>
<span class="tok-op">$</span> <span class="tok-fn">sb</span> <span class="tok-kw">hide</span>`,
    },
    sleep: {
      label: 'sb — 0 MB idle sleep',
      html: `<span class="tok-com"># Checkpoint tabs to 0600 session-tabs.json and exit to 0 RAM</span>
<span class="tok-op">$</span> <span class="tok-fn">sb</span> <span class="tok-kw">stop</span> --all
<span class="tok-ok">Stopped 2 profile(s): default, work (0 processes remaining)</span>`,
    },
  };

  let currentLang = 'en';

  function detectInitialLang() {
    const params = new URLSearchParams(window.location.search);
    const q = (params.get('lang') || '').toLowerCase();
    if (q.startsWith('zh')) return 'zh';
    if (q.startsWith('en')) return 'en';
    const nav = (navigator.language || '').toLowerCase();
    return nav.startsWith('zh') ? 'zh' : 'en';
  }

  function applyLang(lang) {
    currentLang = lang === 'zh' ? 'zh' : 'en';
    const dict = I18N[currentLang];
    document.documentElement.lang = currentLang === 'zh' ? 'zh-CN' : 'en';
    for (const el of document.querySelectorAll('[data-i18n]')) {
      const key = el.getAttribute('data-i18n');
      if (dict[key]) el.textContent = dict[key];
    }
    for (const btn of document.querySelectorAll('[data-lang-toggle]')) {
      btn.textContent = currentLang === 'zh' ? 'English' : '简体中文';
    }
    syncDesktopDemo(document.getElementById('desktop-demo')?.getAttribute('data-mode') === 'takeover');
  }

  function syncDesktopDemo(isTakeover) {
    const desktop = document.getElementById('desktop-demo');
    const toggleBtn = document.getElementById('demo-toggle-btn');
    const statusText = document.getElementById('mon-status-text');
    const callerBadge = document.getElementById('mon-caller-badge');
    const callerCmd = document.getElementById('mon-caller-cmd');
    const editorStatus = document.getElementById('desktop-editor-status');
    const previewBox = document.getElementById('mon-preview-box');
    if (!desktop || !toggleBtn || !previewBox) return;

    const dict = I18N[currentLang];
    const virtualEl = previewBox.querySelector('.mon-preview-virtual');
    const takeoverEl = previewBox.querySelector('.mon-preview-takeover');

    desktop.setAttribute('data-mode', isTakeover ? 'takeover' : 'virtual');
    toggleBtn.setAttribute('aria-pressed', String(isTakeover));
    toggleBtn.textContent = isTakeover ? dict['demo.releaseBtn'] : dict['demo.showBtn'];
    if (statusText) statusText.textContent = isTakeover ? dict['demo.humanControl'] : dict['demo.agentControl'];
    if (callerBadge) callerBadge.textContent = isTakeover ? '✋ Human Takeover' : '⚡ Claude Code';
    if (callerCmd) callerCmd.textContent = isTakeover ? 'sb show (automation paused)' : 'sb snapshot --max-chars 1500';
    if (editorStatus) editorStatus.textContent = isTakeover ? dict['demo.editorTakeover'] : dict['demo.editorVirtual'];
    if (virtualEl) virtualEl.hidden = isTakeover;
    if (takeoverEl) takeoverEl.hidden = !isTakeover;
  }

  // Floating navbar visibility after scrolling past masthead top bar
  const floatingNav = document.getElementById('floating-nav');
  if (floatingNav) {
    const onScroll = () => {
      floatingNav.classList.toggle('is-shown', window.scrollY > 140);
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    onScroll();
  }

  // Language switcher
  for (const btn of document.querySelectorAll('[data-lang-toggle]')) {
    btn.addEventListener('click', () => {
      applyLang(currentLang === 'zh' ? 'en' : 'zh');
    });
  }

  // Interactive desktop takeover toggle
  const demoBtn = document.getElementById('demo-toggle-btn');
  if (demoBtn) {
    demoBtn.addEventListener('click', () => {
      const desktop = document.getElementById('desktop-demo');
      const nextTakeover = desktop?.getAttribute('data-mode') !== 'takeover';
      syncDesktopDemo(nextTakeover);
    });
  }

  // Interactive script capability tabs
  const tabs = [...document.querySelectorAll('.script-tab')];
  const codeView = document.getElementById('script-code-view')?.querySelector('code');
  const codeLabel = document.getElementById('script-panel-label');
  for (const tab of tabs) {
    tab.addEventListener('click', () => {
      const key = tab.getAttribute('data-script');
      const example = SCRIPT_EXAMPLES[key];
      if (!example) return;
      for (const other of tabs) {
        other.setAttribute('aria-selected', String(other === tab));
      }
      if (codeView) codeView.innerHTML = example.html;
      if (codeLabel) codeLabel.textContent = example.label;
    });
  }

  // Copy CLAUDE.md snippet
  const copyBtn = document.getElementById('copy-snippet-btn');
  const snippetEl = document.getElementById('agent-snippet-text');
  const feedbackEl = document.getElementById('copy-feedback');
  if (copyBtn && snippetEl) {
    copyBtn.addEventListener('click', async () => {
      const text = snippetEl.textContent || '';
      try {
        await navigator.clipboard.writeText(text);
        if (feedbackEl) {
          feedbackEl.textContent = I18N[currentLang]['script.copied'];
          setTimeout(() => {
            feedbackEl.textContent = '';
          }, 2200);
        }
      } catch {
        // Fallback selection copy
        const range = document.createRange();
        range.selectNodeContents(snippetEl);
        const sel = window.getSelection();
        sel?.removeAllRanges();
        sel?.addRange(range);
      }
    });
  }

  applyLang(detectInitialLang());
})();
