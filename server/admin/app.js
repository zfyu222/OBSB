'use strict';
(() => {
  const el = id => document.getElementById(id);
  let token = '', expiry, poll, revision = 0;
  const notice = text => { el('notice').textContent = text; };
  const roles = { user: '普通用户', developer: '开发者', admin: '管理员' };
  function roleOptions(select, current) {
    for (const [value, label] of Object.entries(roles)) node(select, 'option', label).value = value;
    select.value = current;
  }
  roleOptions(el('new-role'), 'user');
  roleOptions(el('filter-role'), '');
  let scope = 'active', removing, resetting;
  const tabs = [...document.querySelectorAll('[data-scope]')];
  const scopes = { active: '使用中', disabled: '已停用', deleted: '回收站' };
  function filter() {
    const search = el('search').value.trim().toLowerCase(), role = el('filter-role').value;
    let visible = 0;
    for (const item of el('accounts').children) {
      const d = item.dataset;
      item.hidden = d.status !== scope || !d.name.includes(search) || !!role && role !== d.role;
      if (!item.hidden) visible++;
    }
    for (const tab of tabs) tab.setAttribute('aria-pressed', String(scope === tab.dataset.scope));
    el('scope-info').hidden = scope === 'active';
    el('scope-info').textContent = scope === 'deleted' ? '回收站保留原账号名和知识库。恢复后账号暂时停用，永久删除会释放账号名。' :
      '停用期间无法登录或同步。启用后需要在设备上重新登录。';
    el('empty').hidden = visible > 0;
    el('empty').textContent = search || role ? '没有匹配的账号' : scope === 'deleted' ? '回收站为空' : '暂无已停用账号';
  }
  function selectScope(value, reset = false) {
    scope = value;
    if (reset) el('search').value = el('filter-role').value = '';
    filter();
  }
  for (const tab of tabs) tab.onclick = () => selectScope(tab.dataset.scope);
  el('search').oninput = el('filter-role').onchange = filter;
  function overview(rows) {
    const active = rows.filter(r => r.status === 'active');
    const pending = rows.filter(r => r.setup === 'stop-failed' || r.status === 'active' && (!r.sync || r.setup === 'failed'));
    const numbers = {active:active.length, devices:active.reduce((n,r) => n+r.devices,0),
      sync:active.filter(r => r.sync).length, attention:pending.length};
    for (const [key, n] of Object.entries(numbers)) el('total-' + key).textContent = String(n);
    el('total-attention').classList.toggle('warn', pending.length > 0);
    for (const tab of tabs) {
      const key = tab.dataset.scope;
      tab.textContent = scopes[key] + ' ' + rows.filter(row => row.status === key).length;
    }
    el('count').textContent = '当前管理员 · ' + (rows.find(row => row.self)?.name || '');
  }
  const adminWarning = '管理员拥有开发者权限，可以登录后台、创建账号、调整角色和重置其他账号的密码。';
  function showPassword(open) {
    el('change-password').reset();
    el('change').setAttribute('aria-expanded', String(open));
    el('security').hidden = !open;
    el('dashboard').hidden = open || !token;
    notice('');
    if (open) {
      el('account-name').value = el('user').value.trim();
      el('current').focus();
    }
  }
  function clearSecret() {
    el('secret').value = '';
    delete el('created').dataset.name;
    el('created-name').textContent = '';
    el('created').hidden = true;
    el('new').disabled = false;
  }
  function logout(message = '') {
    const key = token;
    token = '';
    revision++;
    clearTimeout(expiry);
    clearTimeout(poll);
    clearSecret();
    closeRemoval();
    closeReset();
    showPassword(false);
    el('change').hidden = true;
    el('create').hidden = el('dashboard').hidden = el('logout').hidden = true;
    el('signin').hidden = false;
    el('login').reset();
    el('create').reset();
    for (const id of ['accounts', 'agents', 'count']) el(id).replaceChildren();
    selectScope('active', true);
    overview([]);
    notice(message);
    if (key) void fetch('/admin/logout', { method: 'POST', keepalive: true,
      headers: { Authorization: 'Bearer ' + key }, credentials: 'omit' }).catch(() => {});
  }
  async function api(path, body) {
    const key = token;
    const headers = { 'Content-Type': 'application/json' };
    if (key) headers.Authorization = 'Bearer ' + key;
    let response, data;
    try {
      response = await fetch('/admin/' + path, { method: body ? 'POST' : 'GET', headers,
        body: body && JSON.stringify(body), cache: 'no-store', credentials: 'omit', redirect: 'error' });
      data = await response.json();
    } catch { throw Error('无法连接管理服务，请检查网络并刷新。'); }
    if (key !== token) throw Error('登录状态已变化');
    if (!response.ok) {
      if (key && [401, 403].includes(response.status)) logout();
      throw Error(data.error || '请求未完成，请重试');
    }
    return data;
  }
  function action(button, fn) {
    if (button.disabled) return;
    button.disabled = true;
    notice('');
    fn().catch(error => notice(error.message)).finally(() => { button.disabled = false; });
  }
  function node(parent, tag, text, cls) {
    const elem = document.createElement(tag);
    if (text) elem.textContent = text;
    if (cls) elem.className = cls;
    parent.append(elem);
    return elem;
  }
  function change(row, action, data = {}) {
    return api('accounts', { action, name:row.name, id:row.id, ...data });
  }
  function closeReset() {
    if (el('reset').open) el('reset').close();
    el('reset-form').reset();
    el('reset-name').textContent = el('reset-error').textContent = '';
    resetting = undefined;
  }
  function showReset(row) {
    resetting = row;
    el('reset-name').textContent = row.name;
    el('reset').showModal();
    el('reset-admin').focus();
  }
  el('reset-cancel').onclick = closeReset;
  el('reset').oncancel = event => {
    event.preventDefault();
    if (!el('reset-submit').disabled) closeReset();
  };
  el('reset-form').onsubmit = async event => {
    event.preventDefault();
    const row = resetting;
    if (!row || el('reset-submit').disabled) return;
    const next = el('reset-next').value;
    if (next !== el('reset-repeat').value) {
      el('reset-error').textContent = '两次输入的新密码不一致';
      el('reset-repeat').focus();
      return;
    }
    el('reset-cancel').disabled = el('reset-submit').disabled = true;
    el('reset-error').textContent = '';
    try {
      const pending = change(row, 'reset-password', { password: el('reset-admin').value, next });
      el('reset-admin').value = '';
      await pending;
      closeReset();
      if (el('created').dataset.name === row.name) clearSecret();
      const message = '「' + row.name + '」的密码已重置。' + (row.status === 'disabled'
        ? '账号仍处于停用状态，启用后可用新密码登录。' : '请通知对方使用新密码重新登录。');
      notice(message);
      await accounts(row.name).catch(() => notice(message + '请刷新设备列表。'));
    } catch (error) {
      if (resetting === row) el('reset-error').textContent = error.message;
      else notice(error.message);
    } finally { el('reset-cancel').disabled = el('reset-submit').disabled = false; }
  };
  function closeRemoval() {
    if (el('remove').open) el('remove').close();
    el('remove-form').reset();
    el('remove-error').textContent = el('remove-name').textContent = '';
    removing = undefined;
  }
  function showRemoval(row) {
    const purge = row.status === 'deleted';
    removing = row;
    el('remove-title').textContent = purge ? '永久删除账号？' : '删除账号？';
    el('remove-info').textContent = purge ?
      '登录身份、偏好和用量记录将永久删除。笔记、个人 Skills、同步库和备份保留在 NAS。同名新账号无法继承这些数据。' :
      '该账号将移入回收站，退出所有设备和后台，停止 AI 任务和同步。笔记保留，设备会话无法恢复。';
    el('remove-auth').hidden = !purge;
    el('remove-password').required = purge;
    el('remove-name').textContent = row.name;
    el('remove-submit').textContent = purge ? '永久删除' : '移入回收站';
    el('remove').showModal();
    el('confirm-name').focus();
  }
  el('remove-cancel').onclick = closeRemoval;
  el('remove').oncancel = event => {
    event.preventDefault();
    if (!el('remove-submit').disabled) closeRemoval();
  };
  el('remove-form').onsubmit = async event => {
    event.preventDefault();
    const row = removing, confirm = el('confirm-name').value;
    if (!row || el('remove-submit').disabled) return;
    if (row.name !== confirm) {
      el('remove-error').textContent = '请输入上方完整的账号名。';
      return;
    }
    const purge = row.status === 'deleted';
    el('remove-submit').disabled = el('remove-cancel').disabled = true;
    el('remove-error').textContent = '';
    try {
      const pending = change(row, purge ? 'purge' : 'delete', {confirm,
        password:purge ? el('remove-password').value : undefined});
      el('remove-password').value = '';
      const result = await pending;
      closeRemoval();
      await accounts();
      notice('「' + row.name + '」' + (purge ? '的账号已永久删除，NAS 知识库仍保留。' :
        '已移入回收站。' + (result.paused === false ? '请在回收站重试停止同步。' : '')));
    } catch (error) {
      if (removing === row) el('remove-error').textContent = error.message;
      else notice(error.message);
    } finally { el('remove-submit').disabled = el('remove-cancel').disabled = false; }
  };
  function lifecycle(body, row) {
    const bar = node(body, 'div', '', 'lifecycle');
    if (row.changed) node(bar, 'small', (row.status === 'deleted' ? '删除于 ' : '停用于 ') + new Date(row.changed).toLocaleString());
    const button = (text, operation, message, next) => {
      const btn = node(bar, 'button', text);
      btn.onclick = () => {
        if (!confirm('「' + row.name + '」' + message)) return;
        action(btn, async () => {
          const result = await change(row, operation);
          selectScope(next, true);
          await accounts(row.name);
          notice(text + '成功。' + (result.paused === false ? '同步进程未能停止，请重试。' : ''));
        });
      };
    };
    if (row.setup === 'stop-failed') button('重试停止同步', 'pause', '确认停止同步进程？', row.status);
    if (row.status === 'active') button('停用账号', 'disable', '将退出所有设备和后台，停止任务和同步。确认停用？', 'disabled');
    if (row.status === 'disabled') button('启用账号', 'enable', '将以' + roles[row.role] + '身份重新开放登录。确认启用？', 'active');
    if (row.status === 'deleted') button('恢复账号', 'restore', '将恢复到「已停用」，核对角色后可重新启用。确认恢复？', 'disabled');
    const remove = node(bar, 'button', row.status === 'deleted' ? '永久删除' : '删除账号', 'destructive');
    remove.onclick = () => showRemoval(row);
  }
  function devices(body, row) {
    node(body, 'h3', '已授权设备');
    if (!row.deviceList.length) node(body, 'small', '暂无有效设备');
    for (const device of row.deviceList) {
      const line = node(body, 'div', '', 'device-line');
      node(line, 'strong', device.label);
      node(line, 'small', device.id.slice(0,8) + ' · 授权至 ' + new Date(device.expires).toLocaleDateString());
      const revoke = node(line, 'button', '撤销设备');
      revoke.onclick = () => {
        if (!confirm('撤销「' + row.name + '」的设备「' + device.label + '」？该设备将停止同步，需要重新登录。')) return;
        action(revoke, async () => {
          await change(row, 'revoke', {device:device.id});
          await accounts(row.name);
        });
      };
    }
  }
  async function agents() {
    const list = el('agents');
    list.textContent = '检测中…';
    try {
      const items = await api('agents');
      list.replaceChildren();
      if (!items.length) list.textContent = '未检测到已启用的公共 CLI';
      for (const item of items) {
        const name = { codebuddy: 'CodeBuddy', codex: 'Codex', antigravity: 'Antigravity' }[item.agent];
        node(list, 'span', (name || item.agent) + ' ' + item.version + (item.ready ? ' · 已就绪' : ' · 未就绪'),
          item.ready ? 'badge good' : 'badge');
      }
    } catch { if (token) list.textContent = '检测失败，请稍后刷新'; }
  }
  async function accounts(focus) {
    const ticket = ++revision;
    clearTimeout(poll);
    const rows = await api('accounts');
    if (ticket !== revision) return;
    const list = el('accounts');
    const open = new Set([...list.querySelectorAll('details[open]')].map(d => d.dataset.name));
    const edits = new Map([...list.querySelectorAll('details')].map(d => [d.dataset.id,
      { role: d.dataset.role, value: d.querySelector('select')?.value }]));
    list.replaceChildren();
    overview(rows);
    for (const row of rows) {
      const item = node(list, 'details');
      item.dataset.id = row.id;
      item.dataset.name = row.name;
      item.dataset.role = row.role;
      item.dataset.status = row.status;
      item.open = focus === row.name || open.has(row.name);
      const summary = node(item, 'summary');
      node(summary, 'strong', row.name + (row.self ? '（我）' : ''));
      node(summary, 'span', roles[row.role], 'role role-' + row.role);
      node(summary, 'span', row.devices + ' 台设备');
      const state = row.setup === 'stop-failed' ? '同步停止失败' : row.setup === 'stopping' ? '同步停止中' :
        row.status !== 'active' ? (row.status === 'deleted' ? '已删除' : '已停用') :
        row.setup === 'starting' ? '同步开通中' : row.setup === 'failed' ? '同步开通失败' :
        row.sync ? '同步已配置' : '待开通同步';
      node(summary, 'span', state, state === '同步已配置' ? 'badge good' : 'badge');
      const body = node(item, 'div', '', 'body');
      if (row.status === 'deleted') {
        node(body, 'p', '已撤销所有访问权限。恢复后可在「已停用」中核对角色并启用。');
        lifecycle(body, row);
        continue;
      }
      const buttons = node(body, 'div', '', 'buttons');
      if (row.status === 'active' && row.setup && row.setup !== 'starting') {
        const sync = node(buttons, 'button', row.setup === 'failed' ? '重试开通同步' : row.sync ? '检查同步服务' : '开通同步');
        sync.onclick = () => action(sync, async () => {
          await change(row, 'sync');
          await accounts(row.name);
        });
      }
      if (row.self) {
        node(body, 'p', '这是你的账号。如需变更角色，请由其他管理员操作。');
      } else {
        const field = node(buttons, 'label', '角色', 'role-picker');
        const select = node(field, 'select');
        const edit = edits.get(row.id);
        roleOptions(select, edit?.role === row.role && edit.value ? edit.value : row.role);
        const save = node(buttons, 'button', '保存角色', 'role-save');
        node(buttons, 'button', '重置密码').onclick = () => showReset(row);
        select.onchange = () => { save.disabled = select.value === row.role; };
        select.onchange();
        save.onclick = () => {
          const role = select.value;
          const warning = role === 'admin' ? adminWarning : row.role === 'admin' ? '此账号会立即退出后台。' : '';
          if (!confirm('将「' + row.name + '」从' + roles[row.role] + '改为' + roles[role] + '？' + warning)) return;
          action(save, async () => {
            select.disabled = true;
            try {
              await change(row, 'role', {role});
              await accounts(row.name);
              notice('已将「' + row.name + '」设为' + roles[role] + '。');
            } finally { select.disabled = false; }
          });
        };
      }
      if (row.status === 'active') {
        const cfg = row.nightly || { enabled: false, schedule: 'daily', time: '03:00', weekdays: [0] };
        const freq = { daily: '每天', weekdays: '工作日', weekly: '每周' }[cfg.schedule] || '每天';
        const toggleNightly = node(buttons, 'button', cfg.enabled ? '关闭定时整理' : '开启定时整理');
        toggleNightly.onclick = () => action(toggleNightly, async () => {
          await change(row, 'nightly', { enabled: !cfg.enabled });
          await accounts(row.name);
          notice('已' + (cfg.enabled ? '关闭' : '开启') + '「' + row.name + '」的定时完整记忆整理。');
        });
        const nightlyInfo = cfg.enabled
          ? '定时整理：已开启（' + freq + ' ' + cfg.time + (cfg.running ? ' · 运行中' : '') + '）'
          : '定时整理：未开启' + (cfg.running ? '（当前运行中）' : '');
        const lastInfo = cfg.lastRunAt ? ' · 上次 ' + new Date(cfg.lastRunAt).toLocaleString() + (cfg.lastSummary ? ' · ' + cfg.lastSummary : '') : '';
        node(body, 'p', nightlyInfo + lastInfo);
      }
      if (row.status === 'active') devices(body, row);
      node(body, 'h3', '累计用量（token）');
      if (!row.usage.length) node(body, 'small', '暂无用量记录');
      const usage = node(body, 'ul');
      for (const u of row.usage) {
        const metric = { input: '输入', output: '输出', cached: '缓存读取' }[u.metric];
        node(usage, 'li', [u.agent, u.model || '默认模型', metric, u.total.toLocaleString()].join(' · '));
      }
      if (!row.self) lifecycle(body, row);
    }
    filter();
    if (rows.some(r => ['starting','stopping'].includes(r.setup))) {
      poll = setTimeout(() => accounts().catch(error => notice(error.message)), 2000);
    }
  }
  el('login').onsubmit = event => {
    event.preventDefault();
    action(el('login').querySelector('button'), async () => {
      const pending = api('login', { name: el('user').value.trim(), password: el('password').value });
      el('password').value = '';
      const session = await pending;
      token = session.token;
      expiry = setTimeout(() => logout('登录已到期，请重新登录。'), 1800000);
      el('signin').hidden = true;
      el('dashboard').hidden = el('logout').hidden = el('change').hidden = false;
      void agents();
      await accounts();
    });
  };
  el('logout').onclick = () => logout();
  el('change').onclick = () => {
    if (!el('created').hidden) return notice('请先保存并清除新账号的初始密码。');
    if (!el('create').querySelector('button').disabled) showPassword(el('security').hidden);
  };
  el('back').onclick = () => showPassword(false);
  el('change-password').onsubmit = event => {
    event.preventDefault();
    const current = el('current').value, next = el('next').value;
    if (next !== el('repeat').value) {
      notice('两次输入的新密码不一致');
      el('repeat').focus();
      return;
    }
    action(el('save-password'), async () => {
      el('change').disabled = el('back').disabled = true;
      el('current').value = '';
      try {
        await api('password', { current, next });
        logout('密码已修改，请使用新密码重新登录。');
        el('user').focus();
      } finally {
        el('change').disabled = el('back').disabled = false;
      }
    });
  };
  window.addEventListener('pagehide', () => logout());
  el('refresh').onclick = () => action(el('refresh'), async () => { void agents(); await accounts(); });
  el('new').onclick = () => { el('create').hidden = false; el('name').focus(); };
  el('cancel').onclick = () => { el('create').reset(); el('create').hidden = true; };
  el('create').onsubmit = event => {
    event.preventDefault();
    if (!el('created').hidden) return;
    const name = el('name').value.trim(), role = el('new-role').value;
    if (role === 'admin' && !confirm('确认创建管理员「' + name + '」？' + adminWarning)) return;
    action(el('create').querySelector('button'), async () => {
      const created = await api('accounts', { action: 'create', name, role });
      el('create').reset();
      el('create').hidden = el('new').disabled = true;
      el('created-name').textContent = '已创建' + roles[role] + '账号 ' + created.name;
      el('created').dataset.name = created.name;
      el('secret').value = created.password;
      el('created').hidden = false;
      selectScope('active', true);
      await accounts(created.name);
    });
  };
  el('clear').onclick = clearSecret;
  el('copy').onclick = () => action(el('copy'), async () => {
    try { await navigator.clipboard.writeText(el('secret').value); notice('初始密码已复制，请安全交付。'); }
    catch { el('secret').select(); notice('请手动复制选中的密码。'); }
  });
})();
