(() => {
  // The HTML is the English source, including when scripts are disabled.
  const zh = {
    skip: '跳至正文', 'nav.arch': '架构', 'nav.agents': '智能体', 'nav.compare': '对比',
    'nav.download': '下载', 'nav.github': 'GitHub',
    'hero.titleMain': '认识 Stealth Pilot。',
    'hero.titleMuted': '为 AI 智能体打造的隐形原生浏览器。',
    'hero.ctaDownload': '下载', 'hero.ctaGithub': 'GitHub',
    mac: 'Apple 芯片 Mac', chrome: '原版 Chrome', display: '虚拟显示器', idle: '空闲 0 MB',
    'demo.link': '观看演示 ↗',
    'demo.takeoverBadge': 'Chrome 已移至主屏幕',
    'demo.takeoverNote': '自动化已暂停，可完成登录、双重验证或 Touch ID 通行密钥验证。',
    'intro.title': 'Stealth Pilot 让原版 Google Chrome 运行在一块只有 Mac 看得见的屏幕上。',
    'intro.body': '智能体打开标签页、填写表单、测试结账流程时，你可以继续在编辑器里工作。从菜单栏查看进度，需要 Touch ID 时将 Chrome 移到桌面，验证后再送回虚拟屏。',
    'intro.extra': '也可以右键选择在实时预览中直接接管。',
    'local.title': '一台 Mac，共享一块 ', 'local.end': '。',
    'local.sub': '每个配置都有独立的 Chrome 会话。多个会话共享同一块离屏视网膜显示器，编辑器始终保留输入焦点。',
    'local.pool': '共享虚拟显示池',
    'local.poolBody': '协调器按需创建 1440×900 @2x 的 Display P3 显示器。每个配置持有一份租约，断开时释放。最后一份租约结束后，显示器自动关闭。',
    'local.chrome': '未经修改的原生 Chrome',
    'local.chromeBody': 'Chrome 使用 Metal 渲染，保留原生窗口、用户代理和 macOS 权限。ScreenCaptureKit 直接传输窗口画面，无需连接开发者工具。',
    'local.note': '了解虚拟屏、浏览器与监控窗口如何协同工作。', 'local.link': '查看架构 ↗',
    'script.title': '智能体和脚本都能驱动的浏览器。',
    'script.tab1': '在虚拟屏上打开网页。', 'script.tab2': '读取精简的页面快照。',
    'script.tab3': '点击、填写表单、执行 JavaScript。', 'script.tab4': '并行运行多个隔离配置。',
    'script.tab5': '人工接管，完成双重验证或通行密钥登录。', 'script.tab6': '保存标签页，内存占用归零。',
    'script.sub': '每个配置都有独立的 Unix 套接字。修改页面的命令按顺序执行。',
    'script.docs': '命令行文档 →', 'script.copy': '复制 CLAUDE.md',
    'pair1.title': '一个菜单栏，查看所有配置。',
    'pair1.body': '查看谁在操作 Chrome，固定实时预览，或在终端中观察。用 sb ps 查询标签页、内存、地区和网址。',
    menu: '菜单栏', float: '悬浮窗', watch: '终端监看',
    'pair2.title': 'Chrome 保留 Google 原始签名（EQHXZ8M8AV）。',
    'pair2.body': '用 Touch ID 验证 iCloud 钥匙串中的通行密钥。空闲三分钟后，Stealth Pilot 保存标签页并关闭浏览器与守护进程。',
    'pair2.idle': '下一条命令到来前，内存占用为 0 MB。',
    'caps.title': '不同账号，各自独立。',
    'caps.body': '一个智能体在某个地区测试结账，另一个可以同时在其他地区测试登录。每个配置的凭据、浏览器数据和网络设置都独立保存在 Mac 上。',
    'caps.c1Title': '原生引擎守卫',
    'caps.c1Body': '守护进程崩溃时，kqueue 看门狗只清理对应的 Chrome 进程，其他配置和共享显示器继续运行。',
    'caps.c2Title': '配置隔离与地理位置同步',
    'caps.c2Body': '各配置独享密码与 TOTP 凭据库。时区和位置随出口 IP 同步，WebRTC 会阻止未经代理的 UDP 流量。',
    'cmp.title': '方案对比', 'cmp.sub': '比较浏览器的运行位置、监控方式和接管体验。',
    'cmp.hCap': '核心能力', 'cmp.hPw': '无头 Playwright', 'cmp.hCloud': '云端浏览器 SaaS',
    'cmp.r1k': '浏览器与 GPU 渲染', 'cmp.r1a': '原版 Google Chrome + Metal Display P3（DPR=2）',
    'cmp.r1b': '默认使用 Chromium 无头外壳', 'cmp.r1c': '由服务商托管浏览器',
    'cmp.r2k': '桌面焦点', 'cmp.r2a': '离屏虚拟显示器', 'cmp.r2b': '无可见窗口', 'cmp.r2c': '仅在远端',
    'cmp.r3k': '实时监控', 'cmp.r3a': 'ScreenCaptureKit 被动预览，无需 CDP 连接',
    'cmp.r3b': '手动截图或连接开发者工具', 'cmp.r3c': 'WebRTC / VNC 推流',
    'cmp.r4k': '通行密钥、Touch ID 与麦克风', 'cmp.r4a': '原生 iCloud 钥匙串、Touch ID、麦克风与摄像头',
    'cmp.r4b': '使用虚拟验证器测试', 'cmp.r4c': '无本机 Touch ID 或 iCloud',
    'cmp.r5k': '人工接管', 'cmp.r5a': '一键移至桌面或在虚拟屏中接管',
    'cmp.r5b': '需要有界面会话或自定义工具', 'cmp.r5c': '存在远程中继延迟',
    'cmp.r6k': '空闲内存与隐私', 'cmp.r6a': '自动休眠至 0 MB · 本地运行 · MIT 开源',
    'cmp.r6b': '取决于进程生命周期', 'cmp.r6c': '远端会话，按服务商方案计费',
    'cmp.demoCaption': '首条命令在虚拟屏上启动 Chrome，ScreenCaptureKit 将实时画面传到菜单栏。',
    'cta.title': '为你的智能体下载新浏览器。',
    'foot.brand': 'Stealth Pilot · MIT 许可证 · Apple 芯片 Mac',
    'foot.releases': '版本发布', 'foot.docs': '完整文档', 'foot.issues': '问题反馈',
  };

  const $ = selector => document.querySelector(selector);
  const nav = $('#floating-nav');
  function updateNav() {
    const hidden = window.scrollY <= 140;
    if (nav.inert !== hidden) nav.inert = hidden;
  }
  window.addEventListener('scroll', updateNav, { passive: true });
  updateNav();

  // Reuse the same page in the monitor, desktop handoff and watch views.
  document.querySelectorAll('[data-browser]').forEach((host, index) => {
    const view = $('.viewport .dashboard').cloneNode(true);
    const id = 'tint-' + index;
    view.querySelector('linearGradient').id = id;
    view.querySelector('[fill^="url"]').setAttribute('fill', 'url(#' + id + ')');
    host.append(view);
  });

  const hero = $('.hero');
  const toggle = $('#demo-toggle-btn');
  let human = false;
  let chinese = false;
  const localize = (en, cn) => chinese ? cn : en;
  function renderDemo() {
    hero.dataset.mode = human ? 'takeover' : 'virtual';
    toggle.setAttribute('aria-pressed', String(human));
    toggle.textContent = human ? localize('Release', '交还后台') : localize('Show on Desktop', '显示到桌面');
    $('#mon-status-text').textContent = human ? localize('Human Takeover', '人工接管') : localize('Virtual Display', '虚拟显示器');
    $('.caller-command').textContent = human ? localize('Paused · sb show', '已暂停 · sb show') : '⚡︎ Claude Code · sb snapshot';
    $('.handoff').setAttribute('aria-hidden', String(!human));
    $('.screen-name').textContent = human ? 'Main screen' : 'Offscreen';
    // Illustrative process readings for the two states of this local demo.
    const memory = human ? 346 : 312;
    const total = memory + 284;
    $('.footprint').textContent = memory + ' MB';
    $('.usage').textContent = total + ' MB';
    $('.meter').style.setProperty('--usage', total / 4096);
    $('.event').textContent = human ? 'Desktop handoff' : 'Snapshot ready';
    $('.handoff-line').textContent = human ? 'On desktop · automation paused' : 'Ready for desktop handoff';
  }
  toggle.addEventListener('click', () => {
    human = !human;
    renderDemo();
  });

  const labels = Array.from(document.querySelectorAll('[data-i18n]'), el => [el, el.textContent]);
  const switches = document.querySelectorAll('[data-lang-toggle]');
  function applyLanguage(lang) {
    chinese = /^zh/i.test(lang);
    document.documentElement.lang = chinese ? 'zh-CN' : 'en';
    for (const [el, original] of labels) el.textContent = localize(original, zh[el.dataset.i18n] ?? original);
    for (const button of switches) {
      button.textContent = localize('中文', 'EN');
      button.lang = localize('zh-CN', 'en');
      button.setAttribute('aria-label', localize('切换至中文', 'Switch to English'));
    }
    $('#floating-nav').ariaLabel = localize('Floating navigation', '悬浮导航');
    $('.nav-links').ariaLabel = localize('Primary sections', '主要章节');
    $('.footer-nav').ariaLabel = localize('Footer links', '页脚链接');
    $('.demo-frame img').alt = localize('Stealth Pilot CLI and menu bar monitor demo', 'Stealth Pilot 命令行与菜单栏监控演示');
    const caskBtn = $('.cask-copy');
    if (caskBtn) caskBtn.setAttribute('aria-label', localize('Copy Homebrew Cask command', '复制 Homebrew Cask 安装命令'));
    $('#copy-feedback').textContent = '';
    renderDemo();
  }
  for (const button of switches) {
    button.addEventListener('click', () => {
      const url = new URL(location.href);
      url.searchParams.set('lang', chinese ? 'en' : 'zh');
      history.replaceState(null, '', url);
      applyLanguage(url.searchParams.get('lang'));
    });
  }
  applyLanguage(new URLSearchParams(location.search).get('lang') || navigator.language);

  const examples = [
    ['open https://example.com', 'Start Chrome on demand',
      '✓ default ★   ·   1440×900 @2x   ·   Display P3\n✓ Example Domain', 'status', 'default   running   ·   1 tab'],
    ['snapshot --max-chars 1500', 'Read visible content and controls',
      'Example Domain\n  heading   Example Domain\n  link      Learn more', 'text "h1"', 'Example Domain'],
    ['fill "input[name=q]" "apple silicon"', 'On a page with a search form',
      '✓ Filled input[name=q]', 'press Enter', '✓ Submitted', 'eval "document.title"', 'Search results'],
    ['-p work,jp-shop open https://example.com', 'Open the same page in two profiles',
      '✓ work      Example Domain\n✓ jp-shop   Example Domain', 'ps', 'work      US · New York   284 MB\njp-shop   JP · Tokyo      306 MB'],
    ['show', 'Hand the browser to a person',
      '✓ Main screen   ·   automation paused\n\n# Complete sign-in with Touch ID', 'hide', '✓ Virtual display   ·   automation resumed'],
    ['stop --all', 'Save tabs and release the display',
      '✓ Stopped default\n✓ Stopped work', 'ps', 'No running profiles   ·   0 MB'],
  ];
  function command(args) {
    const line = document.createElement('span');
    const name = document.createElement('b');
    name.textContent = 'sb ';
    line.append('$ ', name, args);
    return line;
  }
  const steps = [...document.querySelectorAll('.step')];
  function selectStep(index) {
    steps.forEach((button, i) => {
      button.setAttribute('aria-expanded', String(index === i));
      button.nextElementSibling.hidden = index !== i;
    });
    const [args, comment, ...lines] = examples[index];
    const output = $('#script-code-view');
    const note = document.createElement('small');
    note.textContent = '# ' + comment;
    output.replaceChildren(note, command(args));
    lines.forEach((text, i) => {
      if (i % 2) output.append(command(text));
      else {
        const result = document.createElement('span');
        result.className = 'ok';
        result.textContent = text;
        output.append(result);
      }
    });
  }
  steps.forEach((button, i) => {
    button.nextElementSibling.append(command(examples[i][0]));
    button.addEventListener('click', () => {
      if (button.getAttribute('aria-expanded') === 'true') {
        button.setAttribute('aria-expanded', 'false');
        button.nextElementSibling.hidden = true;
      } else selectStep(i);
    });
  });
  selectStep(0);

  const feedback = $('#copy-feedback');
  const snippet = $('#agent-snippet-text');
  let timer;
  $('#copy-snippet-btn').addEventListener('click', async () => {
    clearTimeout(timer);
    try {
      await navigator.clipboard.writeText(snippet.textContent);
      snippet.hidden = true;
      feedback.textContent = localize('Copied to clipboard', '已复制到剪贴板');
      timer = setTimeout(() => { feedback.textContent = ''; }, 2200);
    } catch {
      snippet.hidden = false;
      window.getSelection()?.selectAllChildren(snippet);
      feedback.textContent = localize('Copy the selected text below.', '请复制下方选中的文本。');
    }
  });

  const copyTimers = new WeakMap();
  let lastCopyAnnouncement = '';

  function reportCopy(button, ok) {
    const tip = button.nextElementSibling;
    if (!tip) return;
    clearTimeout(copyTimers.get(button));
    button.removeAttribute('data-copied');
    button.removeAttribute('data-failed');
    let msg = ok ? localize('Copied', '已复制') : localize('Copy failed', '复制失败');
    if (msg === lastCopyAnnouncement) msg += '\u00A0';
    lastCopyAnnouncement = msg;
    tip.textContent = '';
    void button.offsetWidth;
    button.setAttribute(ok ? 'data-copied' : 'data-failed', '');
    requestAnimationFrame(() => { tip.textContent = msg; });
    copyTimers.set(button, setTimeout(() => {
      button.removeAttribute('data-copied');
      button.removeAttribute('data-failed');
      tip.textContent = '';
    }, 2000));
  }

  async function copyCommandTarget(button, target) {
    const text = target.innerText.trim();
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      reportCopy(button, true);
    } catch {
      reportCopy(button, false);
    }
  }

  if ('CommandEvent' in window) {
    document.addEventListener('command', (event) => {
      if (event.command === '--copy' && event.source instanceof Element && event.target instanceof Element) {
        copyCommandTarget(event.source, event.target);
      }
    }, true);
  } else {
    document.addEventListener('click', (event) => {
      if (event.defaultPrevented) return;
      const button = event.target instanceof Element ? event.target.closest('button[command="--copy"]') : null;
      if (!button) return;
      const target = document.getElementById(button.getAttribute('commandfor') || '');
      if (target) copyCommandTarget(button, target);
    });
  }

  const views = document.querySelectorAll('[data-preview]');
  for (const button of views) {
    button.addEventListener('click', () => {
      const mode = button.dataset.preview;
      for (const item of views) item.setAttribute('aria-pressed', String(item === button));
      $('.preview').dataset.view = mode;
      $('.preview .titlebar > span:last-child').textContent = {
        menu: 'Stealth Pilot', float: 'default ★  ·  app.example.com', watch: 'sb watch --fps 6 --proto ansi',
      }[mode];
    });
  }
})();
