(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const billingUrl = 'https://platform.openai.com/settings/organization/billing/overview';
  const grantUrl = 'https://platform.openai.com/settings/organization/billing/credit-grants';
  const errors = Object.freeze({
    config: '请检查金额、带时区的日期及校准值。',
    period: '现在不在已配置的赠额周期内。',
    key: '请输入该组织的 Admin API Key（sk-admin-…），而非 OpenCode 的普通 Key。',
    unauthorized: '读取成本未获授权；请核对 Admin Key 和其所属组织。',
    rate_limited: '官方成本接口限流，已退避。',
    unavailable: '服务暂不可用。',
    network: '直连 api.openai.com 失败。请检查「网络代理」。',
    proxy_network: '本机代理无法连接 api.openai.com。请确认代理已启动，并核对 HTTP 或混合端口。',
    proxy_runtime: '此 Orca 版本的插件运行环境不支持代理连接，未改用直连。',
    proxy_config: '请输入本机 HTTP 或混合端口，例如 http://127.0.0.1:7890。',
    timeout: '读取成本超时。',
    redirect: '成本接口意外重定向；已停止请求。',
    response: '成本接口返回了不完整或异常数据。',
    http: '成本接口暂无法处理请求。',
    storage: 'Orca 插件存储暂不可用。',
    keyring: '系统密钥库不可用或本次写入失败，未保存明文。'
  });
  const show = (id, value) => { $(id).textContent = value; };
  const fmt = new Intl.NumberFormat('zh-CN', { style: 'currency', currency: 'USD' });
  const money = value => value == null ? '—' : fmt.format(Number(value));
  const time = value => {
    if (!value) return '—';
    const d = new Date(value);
    return Number.isFinite(d.getTime())
      ? new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium', hour12: false }).format(d) : '—';
  };
  const request = (name, input) => window.orca.plugin.request(name, input, { timeoutMs: name === 'updates.install' ? 50_000 : 30_000 });
  let filled = false;
  let proxyFilled = false;
  let locked = false;
  let manualPending = false;
  let liveView;
  let updateView;
  let installBusy = false;
  let installReview = null;
  const releasePage = 'https://github.com/chengms/orca-api-credit-monitor/releases';
  function renderUpdate(view) {
    if (!view) return;
    updateView = view;
    const tag = view.latest?.tag;
    const safe = typeof tag === 'string' && /^v?\d{1,6}\.\d{1,6}\.\d{1,6}(?:-preview(?:\.\d{1,6})?)?$/.test(tag);
    const label = safe ? '发现 ' + tag + (view.latest.preview ? '（预览版）' : '') :
      view.checkedAt ? '最近检查未发现新版' : '尚未检查';
    show('updateStatus', '当前版本 ' + (view.current ?? '—') + ' · ' +
      (view.checking ? '正在检查…' : label) + (view.error ? ' · GitHub 检查失败，稍后重试' : '') +
      (view.checkedAt ? ' · 上次成功 ' + time(view.checkedAt) : ''));
    $('checkUpdate').disabled = !!view.checking;
    $('openUpdate').hidden = !safe;
    $('installUpdate').hidden = !safe || !view.latest.asset || !!view.error;
    $('installUpdate').disabled = installBusy || !!installReview;
    $('installReview').hidden = !installReview;
    $('approveUpdate').disabled = installBusy;
    $('cancelUpdate').disabled = installBusy;
    if (installReview) show('installReviewText', 'Orca 要求确认来源。版本 ' + installReview.tag +
      ' 会使用本机账户运行插件代码，沿用本插件自己的存储、加密密钥和通知权限。确认后原位安装，不卸载旧插件。');
  }

  function fillConfig(config) {
    const fields = $('config').elements;
    for (const k of ['grantUsd', 'cycleStart', 'cycleEnd', 'organization']) fields.namedItem(k).value = config?.[k] ?? '';
    for (const k of ['balanceUsd', 'costsUsd', 'at']) fields.namedItem(k).value = config?.calibration?.[k] ?? '';
    filled = true;
  }
  function render(view) {
    if (!view?.balance) return;
    liveView = view;
    const b = view.balance;
    const demo = view.mode === 'demo';
    document.documentElement.dataset.tone = b.tier;
    show('source', demo ? '离线演示 · 合成数据' : ({
      'estimated': '估算，不是官方余额',
      'calibrated-estimate': '已校准估算，不是官方余额',
      'manual-snapshot': '用户录入的官方余额快照（非实时）',
      unknown: '余额未知'
    })[b.source] ?? '余额未知');
    show('tier', b.tier === 'critical' ? '警告：剩余低于 5%' : b.tier === 'warning' ? '提醒：剩余低于 20%' : '');
    show('balance', money(b.remainingUsd));
    show('percent', b.percentRemaining == null ? '—' : b.percentRemaining.toFixed(1) + '%');
    $('bar').hidden = b.percentRemaining == null;
    $('bar').value = b.percentRemaining ?? 0;
    for (const [id, key] of [['grant', 'grantUsd'], ['consumed', 'consumedUsd'], ['costs', 'costsUsd']])
      show(id, demo && id === 'costs' ? '—（演示）' : money(b[key]));
    for (const id of ['cycleStart', 'cycleEnd', 'lastUpdated', 'calibrationAt']) {
      show(id, time(b[id]));
      $(id).title = b[id] ?? '';
    }
    const status = [];
    if (demo) status.push('演示模式，不访问官方 API。');
    else {
      if (b.status === 'expired') status.push('此周期已结束，请先按官方账单填入新周期。');
      if (b.status === 'upcoming') status.push('周期尚未开始。');
      if (b.status === 'unconfigured') status.push('先填写当前赠额和已确认的周期时间。');
      if (!view.keyPresent) status.push('未配置 Admin Key；不能自动读取成本。');
      if (view.stale) status.push('显示的是上次成功数据，不是当前余额。');
      if (view.error) status.push(errors[view.error] ?? '刷新暂时失败。');
      if (view.nextRetryAt) status.push('下次允许重试：' + time(view.nextRetryAt) + '（本机时间）。');
    }
    if (view.refreshing) status.push('正在刷新…');
    if (!status.length) status.push('自动刷新：每 5 分钟。所示时间为本机时间。');
    show('state', status.join(' '));
    show('networkState', ({
      windows: '本次请求：Windows 系统 HTTP 代理',
      environment: '本次请求：已继承的 HTTPS_PROXY',
      manual: '本次请求：手动指定的本机 HTTP 代理',
      direct: '本次请求：直连'
    })[view.route] ?? '尚无本次请求的网络路径。');
    if (!proxyFilled) {
      $('proxyMode').value = view.proxy?.mode ?? 'auto';
      $('proxyUrl').value = view.proxy?.url ?? '';
      proxyFilled = true;
    }
    show('keyState', view.protection !== 'os-keyring' ? '系统加密未就绪；可用手动快照或演示。' :
      view.keyPresent ? '已有加密保存的 Admin Key。' : '系统加密可用，尚未保存 Admin Key。');
    $('saveKey').disabled = locked || view.protection !== 'os-keyring';
    $('deleteKey').disabled = locked || view.protection !== 'os-keyring' || !view.keyPresent;
    $('key').disabled = locked || view.protection !== 'os-keyring';
    $('refresh').disabled = manualPending || !!view.refreshing;
    if (!filled) fillConfig(view.config);
  }

  async function mutation(name, input, { refill = false, success = '已保存。' } = {}) {
    if (locked) return;
    locked = true;
    if (liveView) render(liveView);
    try {
      const result = await request(name, input);
      render(result?.view);
      if (result?.ok && refill) fillConfig(result.view.config);
      show('feedback', result?.ok ? success : errors[result?.error] ?? '未保存，请稍后重试。');
    } catch {
      // Never echo IPC error messages, form values or credentials.
      show('feedback', '操作未确认，请重新打开插件检查状态。');
    } finally {
      locked = false;
      if (liveView) render(liveView);
    }
  }
  function openOfficial(url, failure = '无法打开浏览器，请直接访问 platform.openai.com。') {
    // Call without any prior await to retain Orca's required click activation.
    window.orca.shell.openExternal(url).then(result => {
      if (!result?.opened) show('feedback', '未打开外部页面。');
    }).catch(() => show('feedback', failure));
  }
  $('billing').addEventListener('click', () => openOfficial(billingUrl));
  $('creditGrants').addEventListener('click', () => openOfficial(grantUrl));
  $('refresh').addEventListener('click', async () => {
    if (manualPending) return;
    manualPending = true;
    $('refresh').disabled = true;
    show('refreshFeedback', '正在检查刷新条件…');
    try {
      const result = await request('credits.refresh');
      render(result?.view);
      const messages = {
        demo: '当前是离线演示。请先切回实际数据。',
        unconfigured: '尚未保存赠额周期。请展开「配置周期和余额校准」，填入总额和起止时间。',
        expired: '周期已结束。核实新赠额后再设置。',
        upcoming: '周期尚未开始，未发送请求。',
        key: '还没有可用的本机 Admin Key，未发送请求。',
        keyring: errors.keyring,
        backoff: '正在等待重试。下次可重试时间见上方状态。',
        updated: '已更新组织成本。赠额剩余仍是估算或手动快照。',
        failed: errors[result?.view?.error] ?? '刷新失败，请查看上方状态。',
        changed: '本次未更新成本。请核对当前配置和上方状态。'
      };
      show('refreshFeedback', messages[result?.outcome] ?? '未收到刷新结果，请重新打开插件查看。');
    } catch {
      show('refreshFeedback', '未收到刷新结果，请重新打开插件查看。');
    } finally {
      manualPending = false;
      if (liveView) render(liveView);
      else $('refresh').disabled = false;
    }
  });
  $('config').addEventListener('submit', e => {
    e.preventDefault();
    const values = Object.fromEntries(new FormData(e.currentTarget));
    for (const k of Object.keys(values)) values[k] = String(values[k]).trim();
    const { grantUsd, cycleStart, cycleEnd, organization, balanceUsd, costsUsd, at } = values;
    const calibration = balanceUsd || costsUsd || at ? { balanceUsd, costsUsd: costsUsd || null, at } : null;
    void mutation('credits.configure', { grantUsd, cycleStart, cycleEnd, organization, calibration }, { refill: true });
  });
  $('networkConfig').addEventListener('submit', e => {
    e.preventDefault();
    void mutation('credits.configureProxy', { mode: $('proxyMode').value, url: $('proxyUrl').value.trim() },
      { success: '代理设置已保存。下次刷新使用新路径；不会变更系统设置。' });
  });
  $('credential').addEventListener('submit', e => {
    e.preventDefault();
    const key = $('key').value.trim();
    $('key').value = '';
    void mutation('credits.setKey', { key }, { refill: true, success: '已加密保存。旧余额校准已清除。' });
  });
  $('deleteKey').addEventListener('click', () => {
    void mutation('credits.deleteKey', undefined, { refill: true, success: '已移除本机插件的密钥与缓存。' });
  });
  for (const button of document.querySelectorAll('[data-mode]')) {
    button.addEventListener('click', () => {
      const selected = button.dataset.mode;
      void mutation('credits.setMode', { mode: selected === 'live' ? 'live' : 'demo', demoTier: selected },
        { success: selected === 'live' ? '已切换到实际数据。' : '已切换到离线演示。' });
    });
  }
  if (!window.orca?.plugin) {
    show('state', '请从 Orca 桌面应用内打开此插件。');
    return;
  }
  window.orca.plugin.on('credits.changed', render);
  window.orca.plugin.on('updates.changed', renderUpdate);
  $('checkUpdate').addEventListener('click', async () => {
    if ($('checkUpdate').disabled) return;
    renderUpdate({ ...updateView, checking: true });
    try { renderUpdate(await request('updates.check')); }
    catch { renderUpdate({ ...updateView, checking: false, error: 'unavailable' }); }
  });
  async function applyUpdate(input) {
    if (installBusy) return;
    installBusy = true;
    renderUpdate(updateView);
    show('installFeedback', input.token ? '正在请 Orca 安装，面板可能重新加载…' : '正在下载并校验更新…');
    try {
      const result = await request('updates.install', input);
      installReview = result?.result === 'review' && typeof result.token === 'string' ?
        { tag: input.tag, token: result.token } : null;
      show('installFeedback', ({
        review: '文件已校验，等待 Orca 安装授权。',
        installed: 'Orca 已安装新版，面板将重新加载。',
        expired: '安装授权已失效，请重新点击下载并安装。',
        manual_review: '此版本的插件清单或权限有变，请查看发布页并手动审查。',
        asset_hash: '下载内容校验失败，未安装。',
        unsupported_install: '当前不是受支持的本地安装，请查看发布页。'
      })[result?.result] ?? '安装未确认，旧版本不会被主动卸载。请查看发布页或稍后重试。');
    } catch {
      installReview = null;
      show('installFeedback', '未收到安装结果，若面板未重载，请关掉再打开核对当前版本。');
    } finally {
      installBusy = false;
      renderUpdate(updateView);
    }
  }
  $('installUpdate').addEventListener('click', () => {
    if (updateView?.latest?.asset && !updateView.error && !installReview)
      void applyUpdate({ tag: updateView.latest.tag });
  });
  $('approveUpdate').addEventListener('click', () => {
    if (installReview) void applyUpdate(installReview);
  });
  $('cancelUpdate').addEventListener('click', () => {
    if (!installReview || installBusy) return;
    const { token } = installReview;
    installReview = null;
    void request('updates.cancelInstall', { token }).catch(() => {});
    show('installFeedback', '已取消安装。');
    renderUpdate(updateView);
  });
  $('openUpdate').addEventListener('click', () => {
    const tag = updateView?.latest?.tag;
    if (typeof tag === 'string' && /^v?\d{1,6}\.\d{1,6}\.\d{1,6}(?:-preview(?:\.\d{1,6})?)?$/.test(tag)) {
      openOfficial(releasePage + '/tag/' + tag, '无法打开浏览器，请直接查看项目 GitHub Releases。');
    }
  });
  request('updates.state').then(renderUpdate).catch(() => show('updateStatus', '未能读取更新状态。'));
  request('credits.state').then(render).catch(() => show('state', 'Orca 插件工作进程未能启动。'));
})();
