(() => {
  'use strict';

  const root = document.getElementById('root');
  let snapshot = window.__INITIAL_SNAPSHOT__ || null;
  let selectedHostId = null;
  let drawerOpen = false;
  let busyAction = false;
  let formError = null;
  let pollTimer = null;
  let pollInFlight = false;
  let draftTarget = '';
  let draftLabel = '';
  let draftPort = '';

  // ---------- theme sync from preload.js CSS tokens ----------
  function syncScheme() {
    const probe = document.createElement('span');
    probe.style.cssText = 'position:absolute;visibility:hidden;color:var(--background, #f7f7f8)';
    document.documentElement.appendChild(probe);
    const c = getComputedStyle(probe).color;
    probe.remove();
    const nums = (c.match(/[\d.]+/g) || []).map(Number);
    if (nums.length < 3) return;
    const scale = c.startsWith('color(') ? 1 : 255;
    const [r, g, b] = nums.slice(0, 3).map((v) => v / scale);
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const theme = lum < 0.5 ? 'dark' : 'light';
    if (document.documentElement.dataset.theme !== theme) {
      document.documentElement.dataset.theme = theme;
    }
  }
  syncScheme();
  new MutationObserver(syncScheme).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['style'],
  });

  // ---------- API helpers ----------
  const sidecarFetch = (url, opts) =>
    window.sidecar?.fetch ? window.sidecar.fetch(url, opts) : fetch(url, opts);

  async function apiGet(path, { backgroundPoll = false } = {}) {
    const headers = backgroundPoll ? { 'X-Sidecar-Background-Poll': '1' } : {};
    const res = await sidecarFetch(path, { method: 'GET', headers });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  async function apiPost(path, body = {}) {
    const res = await sidecarFetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  // ---------- formatting ----------
  function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    })[c]);
  }

  function fmtPct(pct) {
    if (pct === null || pct === undefined || !Number.isFinite(pct)) return '—';
    return pct < 10 ? `${pct.toFixed(1)}%` : `${Math.round(pct)}%`;
  }

  function fmtBytes(bytes) {
    if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return '—';
    const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
    let v = bytes;
    let u = 0;
    while (v >= 1024 && u < units.length - 1) {
      v /= 1024;
      u++;
    }
    return `${v >= 100 ? Math.round(v) : v.toFixed(v >= 10 ? 1 : 2)} ${units[u]}`;
  }

  function fmtRate(bps) {
    if (bps === null || bps === undefined || !Number.isFinite(bps)) return '—';
    return `${fmtBytes(bps)}/s`;
  }

  function fmtUptime(sec) {
    if (sec === null || sec === undefined || !Number.isFinite(sec)) return '—';
    const d = Math.floor(sec / 86400);
    const h = Math.floor((sec % 86400) / 3600);
    const m = Math.floor((sec % 3600) / 60);
    if (d > 0) return `${d}d ${h}h ${m}m`;
    if (h > 0) return `${h}h ${m}m`;
    return `${m}m`;
  }

  function levelOf(pct) {
    if (pct === null || pct === undefined || !Number.isFinite(pct)) return 'ok';
    if (pct >= 90) return 'crit';
    if (pct >= 70) return 'warn';
    return 'ok';
  }

  function strokeForLevel(lvl) {
    if (lvl === 'crit') return 'var(--crit)';
    if (lvl === 'warn') return 'var(--warn)';
    return 'var(--accent)';
  }

  // ---------- charts ----------
  function renderPctSparkline(values, gradId, currentPct) {
    const W = 240;
    const H = 60;
    const padT = 4;
    const padB = 4;
    const usableH = H - padT - padB;
    const stroke = strokeForLevel(levelOf(currentPct));
    const y70 = padT + usableH * 0.3;
    const y90 = padT + usableH * 0.1;

    const pts = [];
    const startIdx = Math.max(0, 90 - values.length);
    for (let i = 0; i < values.length; i++) {
      const v = values[i];
      if (v === null || v === undefined || !Number.isFinite(v)) continue;
      const x = values.length === 1 ? W : ((startIdx + i) / 89) * W;
      const y = padT + usableH * (1 - Math.max(0, Math.min(100, v)) / 100);
      pts.push({ x, y });
    }

    let pathHtml = '';
    if (pts.length >= 2) {
      const lineD = pts.map((p, idx) => `${idx === 0 ? 'M' : 'L'}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
      const areaD = `${lineD} L${pts[pts.length - 1].x.toFixed(1)},${H - padB} L${pts[0].x.toFixed(1)},${H - padB} Z`;
      pathHtml = `
        <defs>
          <linearGradient id="${gradId}" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="${stroke}" stop-opacity="0.28"/>
            <stop offset="100%" stop-color="${stroke}" stop-opacity="0.02"/>
          </linearGradient>
        </defs>
        <path d="${areaD}" fill="url(#${gradId})" />
        <path d="${lineD}" fill="none" stroke="${stroke}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
        <circle cx="${pts[pts.length - 1].x.toFixed(1)}" cy="${pts[pts.length - 1].y.toFixed(1)}" r="2.5" fill="${stroke}" />
      `;
    } else if (pts.length === 1) {
      pathHtml = `<circle cx="${pts[0].x.toFixed(1)}" cy="${pts[0].y.toFixed(1)}" r="3" fill="${stroke}" />`;
    }

    return `
      <svg class="spark-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true">
        <line x1="0" y1="${y90.toFixed(1)}" x2="${W}" y2="${y90.toFixed(1)}" stroke="var(--crit)" stroke-opacity="0.28" stroke-dasharray="3 3" stroke-width="1" />
        <line x1="0" y1="${y70.toFixed(1)}" x2="${W}" y2="${y70.toFixed(1)}" stroke="var(--warn)" stroke-opacity="0.28" stroke-dasharray="3 3" stroke-width="1" />
        <line x1="0" y1="${H - padB}" x2="${W}" y2="${H - padB}" stroke="var(--bd-1)" stroke-width="1" />
        ${pathHtml}
      </svg>
    `;
  }

  function renderNetSparkline(history) {
    const W = 480;
    const H = 60;
    const padT = 5;
    const padB = 4;
    const usableH = H - padT - padB;
    let maxBps = 1024;
    for (const p of history) {
      if (p.rxBps && p.rxBps > maxBps) maxBps = p.rxBps;
      if (p.txBps && p.txBps > maxBps) maxBps = p.txBps;
    }
    const startIdx = Math.max(0, 90 - history.length);

    const buildPath = (pick) => {
      const pts = [];
      for (let i = 0; i < history.length; i++) {
        const v = pick(history[i]);
        if (v === null || v === undefined || !Number.isFinite(v)) continue;
        const x = history.length === 1 ? W : ((startIdx + i) / 89) * W;
        const y = padT + usableH * (1 - Math.min(1, v / maxBps));
        pts.push({ x, y });
      }
      if (pts.length < 2) return '';
      return pts.map((p, idx) => `${idx === 0 ? 'M' : 'L'}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
    };

    const rxD = buildPath((p) => p.rxBps);
    const txD = buildPath((p) => p.txBps);
    return {
      maxBps,
      svg: `
        <svg class="spark-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true">
          <line x1="0" y1="${H - padB}" x2="${W}" y2="${H - padB}" stroke="var(--bd-1)" stroke-width="1" />
          ${rxD ? `<path d="${rxD}" fill="none" stroke="var(--rx)" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />` : ''}
          ${txD ? `<path d="${txD}" fill="none" stroke="var(--tx)" stroke-width="1.6" stroke-dasharray="4 2" stroke-linecap="round" stroke-linejoin="round" />` : ''}
        </svg>
      `,
    };
  }

  // ---------- rendering ----------
  function pickSelectedHost() {
    if (!snapshot?.hosts?.length) return null;
    if (selectedHostId) {
      const found = snapshot.hosts.find((h) => h.id === selectedHostId);
      if (found) return found;
    }
    const first = snapshot.hosts.find((h) => h.enabled) || snapshot.hosts[0];
    selectedHostId = first.id;
    return first;
  }

  function renderCompactMeters(h) {
    const cpuLvl = levelOf(h.cpuPct);
    const ramLvl = levelOf(h.ram?.pct);
    const diskLvl = levelOf(h.disk?.pct);
    return `
      <div class="paseo-strip">
        <div class="mini-metric">
          <div class="mini-top">
            <span class="mini-k">CPU</span>
            <span class="mini-v lvl-${cpuLvl}">${fmtPct(h.cpuPct)}</span>
          </div>
          <div class="meter"><div class="meter-fill fill-${cpuLvl}" style="width:${Math.min(100, h.cpuPct ?? 0)}%"></div></div>
        </div>
        <div class="mini-metric">
          <div class="mini-top">
            <span class="mini-k">RAM</span>
            <span class="mini-v lvl-${ramLvl}">${fmtPct(h.ram?.pct)}</span>
          </div>
          <div class="meter"><div class="meter-fill fill-${ramLvl}" style="width:${Math.min(100, h.ram?.pct ?? 0)}%"></div></div>
        </div>
        <div class="mini-metric">
          <div class="mini-top">
            <span class="mini-k">DISK</span>
            <span class="mini-v lvl-${diskLvl}">${fmtPct(h.disk?.pct)}</span>
          </div>
          <div class="meter"><div class="meter-fill fill-${diskLvl}" style="width:${Math.min(100, h.disk?.pct ?? 0)}%"></div></div>
        </div>
      </div>
      <div class="net-line">
        <span class="net-pair">
          <span class="rx-c">↓ ${fmtRate(h.net?.rxBps)}</span>
          <span class="tx-c">↑ ${fmtRate(h.net?.txBps)}</span>
        </span>
        <span>${h.loadAvg ? `load ${h.loadAvg[0].toFixed(2)}` : ''}</span>
      </div>
    `;
  }

  function renderHostCard(h, isSelected) {
    const metricsHtml =
      h.status === 'error'
        ? `<div class="host-err-inline" title="${esc(h.error)}">Error: ${esc(h.error)}</div>`
        : !h.enabled
          ? `<div class="host-err-inline" style="color:var(--tx-3)">Paused</div>`
          : renderCompactMeters(h);

    return `
      <div class="host-card ${isSelected ? 'selected' : ''} ${h.enabled ? '' : 'disabled'}" data-select-host="${esc(h.id)}">
        <div class="host-head">
          <div class="host-ident">
            <span class="dot dot-${esc(h.status)}" title="${esc(h.status)}"></span>
            <span class="host-name" title="${esc(h.target)}">${esc(h.label)}</span>
            <span class="badge ${h.kind === 'ssh' ? 'ssh' : ''}">${h.kind === 'local' ? 'LOCAL' : 'SSH'}</span>
          </div>
          <div class="host-controls">
            ${h.status === 'online' && h.latencyMs !== null ? `<span class="latency">${h.latencyMs}ms</span>` : ''}
            <button type="button" class="icon-btn" data-toggle-host="${esc(h.id)}" title="${h.enabled ? 'Pause' : 'Resume'}">
              ${h.enabled ? '⏸' : '▶'}
            </button>
            ${h.kind === 'ssh' ? `<button type="button" class="icon-btn danger" data-remove-host="${esc(h.id)}" title="Remove">✕</button>` : ''}
          </div>
        </div>
        ${metricsHtml}
      </div>
    `;
  }

  function renderDetail(h, singleHostMode) {
    if (!h) return `<div class="detail"><div class="empty">Select a host to inspect.</div></div>`;
    const cpuVals = h.history.map((p) => p.cpu);
    const ramVals = h.history.map((p) => p.ram);
    const validCpus = cpuVals.filter((v) => v !== null && v !== undefined && Number.isFinite(v));
    const peakCpu = validCpus.length ? Math.max(...validCpus) : null;
    const avgCpu = validCpus.length ? validCpus.reduce((a, b) => a + b, 0) / validCpus.length : null;
    const netChart = renderNetSparkline(h.history);
    const cpuLvl = levelOf(h.cpuPct);
    const ramLvl = levelOf(h.ram?.pct);
    const canSend = Boolean(window.sidecar?.agent?.sendMessage && window.sidecar?.conversationId);

    const subInfo = [
      h.kind === 'ssh' ? `${h.target}${h.port ? ':' + h.port : ''}` : 'localhost',
      h.hostname && h.hostname !== h.label ? h.hostname : null,
      h.os,
    ].filter(Boolean).join(' · ');

    const errorBanner =
      h.status === 'error'
        ? `
          <div class="err-box">
            <div class="err-msg">${esc(h.error)}</div>
            <div class="err-hint">Uses non-interactive SSH (<code>BatchMode=yes</code>). Verify passwordless key auth via <code>ssh ${esc(h.target)}</code>.</div>
            <div><button type="button" data-refresh-host="${esc(h.id)}" ${busyAction ? 'disabled' : ''}>Retry</button></div>
          </div>
        `
        : '';

    const disksHtml = h.disk?.disks?.length
      ? h.disk.disks
          .map((d) => {
            const lvl = levelOf(d.pct);
            return `
              <div class="disk-row">
                <div class="disk-top">
                  <span class="disk-mount" title="${esc(d.mount)}">
                    ${esc(d.mount)}<span class="disk-dev">${esc(d.device)}${d.fsType ? ` (${esc(d.fsType)})` : ''}</span>
                  </span>
                  <span class="disk-nums">
                    ${fmtBytes(d.usedBytes)} / ${fmtBytes(d.effectiveTotalBytes)} ·
                    <strong class="lvl-${lvl}">${fmtPct(d.pct)}</strong>
                  </span>
                </div>
                <div class="meter"><div class="meter-fill fill-${lvl}" style="width:${Math.min(100, d.pct)}%"></div></div>
              </div>
            `;
          })
          .join('')
      : `<div class="empty" style="padding:10px">No local block filesystems reported yet.</div>`;

    const swapText =
      h.ram && h.ram.swapTotalBytes > 0
        ? `Swap ${fmtBytes(h.ram.swapUsedBytes)} / ${fmtBytes(h.ram.swapTotalBytes)}`
        : 'No swap';

    return `
      <div class="detail">
        <div class="detail-head">
          <div>
            <div class="detail-title">
              <span class="dot dot-${esc(h.status)}"></span>
              <span>${esc(h.label)}</span>
            </div>
            <div class="detail-sub">${esc(subInfo)}</div>
          </div>
          <div class="actions">
            ${canSend && h.status === 'online' ? `<button type="button" data-diagnose-host="${esc(h.id)}">Diagnose</button>` : ''}
            <button type="button" data-refresh-host="${esc(h.id)}" ${busyAction ? 'disabled' : ''}>Refresh</button>
          </div>
        </div>

        ${errorBanner}
        ${singleHostMode && h.status !== 'error' && h.enabled ? `<div class="single-summary">${renderCompactMeters(h)}</div>` : ''}

        <div class="stat-pills">
          <div class="stat-pill">
            <div class="stat-pill-k">Load Average</div>
            <div class="stat-pill-v">${h.loadAvg ? h.loadAvg.map((x) => x.toFixed(2)).join(' / ') : '—'}</div>
          </div>
          <div class="stat-pill">
            <div class="stat-pill-k">Cores</div>
            <div class="stat-pill-v">${h.cores ?? '—'} vCPU</div>
          </div>
          <div class="stat-pill">
            <div class="stat-pill-k">Uptime</div>
            <div class="stat-pill-v">${fmtUptime(h.uptimeSec)}</div>
          </div>
          <div class="stat-pill">
            <div class="stat-pill-k">History</div>
            <div class="stat-pill-v">${h.history.length} pts (~${Math.round((h.history.length * (snapshot?.intervalMs ?? 2000)) / 1000)}s)</div>
          </div>
        </div>

        <div class="charts-grid">
          <div class="chart-card">
            <div class="chart-head">
              <span class="chart-title">CPU (3m)</span>
              <span class="chart-val lvl-${cpuLvl}">${fmtPct(h.cpuPct)}</span>
            </div>
            ${renderPctSparkline(cpuVals, 'cpuGrad', h.cpuPct)}
            <div class="chart-meta"><span>avg ${fmtPct(avgCpu)}</span><span>peak ${fmtPct(peakCpu)}</span></div>
          </div>

          <div class="chart-card">
            <div class="chart-head">
              <span class="chart-title">Memory (3m)</span>
              <span class="chart-val lvl-${ramLvl}">${fmtPct(h.ram?.pct)}</span>
            </div>
            ${renderPctSparkline(ramVals, 'ramGrad', h.ram?.pct)}
            <div class="chart-meta">
              <span>${h.ram ? `${fmtBytes(h.ram.usedBytes)} / ${fmtBytes(h.ram.totalBytes)}` : '—'}</span>
              <span>${swapText}</span>
            </div>
          </div>

          <div class="chart-card wide">
            <div class="chart-head">
              <span class="chart-title">Network I/O (3m)</span>
              <span class="chart-val">
                <span class="rx-c">↓ ${fmtRate(h.net?.rxBps)}</span>&nbsp;
                <span class="tx-c">↑ ${fmtRate(h.net?.txBps)}</span>
              </span>
            </div>
            ${netChart.svg}
            <div class="chart-meta">
              <span>scale max ${fmtRate(netChart.maxBps)}</span>
              <span>excludes lo / docker / veth / bridge</span>
            </div>
          </div>
        </div>

        <div>
          <div class="section-label">Local Disks (${h.disk?.disks?.length ?? 0}) · Total ${fmtPct(h.disk?.pct)}</div>
          <div class="disk-list">${disksHtml}</div>
        </div>
      </div>
    `;
  }

  function renderDrawer() {
    const discovered = snapshot?.discoveredSsh ?? [];
    const chipsHtml = discovered.length
      ? `
        <div class="chips-wrap">
          <div class="chips-label">Discovered in ~/.ssh/config (click to add):</div>
          <div class="chips">
            ${discovered
              .map((s) => {
                const meta = s.hostname ? `${s.user ? s.user + '@' : ''}${s.hostname}` : '';
                return s.added
                  ? `<span class="chip added">✓ ${esc(s.alias)}</span>`
                  : `<button type="button" class="chip" data-quick-add="${esc(s.alias)}" ${busyAction ? 'disabled' : ''}>+ ${esc(s.alias)}${meta ? `<span class="chip-meta">${esc(meta)}</span>` : ''}</button>`;
              })
              .join('')}
          </div>
        </div>
      `
      : '';

    return `
      <div class="drawer ${drawerOpen ? '' : 'hidden'}">
        <div class="drawer-title">
          <span>Add Remote Linux Host (SSH)</span>
          <button type="button" class="icon-btn" data-toggle-drawer>✕</button>
        </div>
        <form id="add-host-form" class="form-grid">
          <input type="text" name="target" placeholder="user@host or ~/.ssh/config alias" value="${esc(draftTarget)}" autocomplete="off" />
          <input type="text" name="label" placeholder="Label (optional)" value="${esc(draftLabel)}" autocomplete="off" />
          <input type="number" name="port" placeholder="Port" min="1" max="65535" value="${esc(draftPort)}" />
          <button type="submit" class="primary" ${busyAction ? 'disabled' : ''}>${busyAction ? 'Adding…' : 'Add'}</button>
        </form>
        ${formError ? `<div class="form-error">${esc(formError)}</div>` : ''}
        ${chipsHtml}
      </div>
    `;
  }

  function render() {
    if (!snapshot) {
      root.innerHTML = `<div class="empty">Loading Host Monitor…</div>`;
      return;
    }
    const activeEl = document.activeElement;
    const activeName = activeEl && activeEl.form?.id === 'add-host-form' ? activeEl.name : null;
    const selStart = activeName ? activeEl.selectionStart : null;
    const selEnd = activeName ? activeEl.selectionEnd : null;

    const selected = pickSelectedHost();
    const singleHostMode = snapshot.hosts.length === 1;
    const onlineCount = snapshot.hosts.filter((h) => h.status === 'online').length;
    const enabledCount = snapshot.hosts.filter((h) => h.enabled).length;

    root.innerHTML = `
      <div class="topbar">
        <div class="brand">
          <span class="brand-title">Host Monitor</span>
          <span class="live-pill">
            <span class="dot ${onlineCount > 0 ? 'dot-online' : 'dot-connecting'}"></span>
            ${singleHostMode ? `${Math.round(snapshot.intervalMs / 1000)}s` : `${onlineCount}/${enabledCount} · ${Math.round(snapshot.intervalMs / 1000)}s`}
          </span>
        </div>
        <div class="actions">
          <button type="button" data-toggle-drawer>${drawerOpen ? 'Close' : '+ SSH'}</button>
          <button type="button" data-refresh-all ${busyAction ? 'disabled' : ''} title="Force refresh including disks">↻</button>
        </div>
      </div>

      ${renderDrawer()}

      <div class="workspace ${singleHostMode ? 'single-host' : ''}">
        ${singleHostMode ? '' : `<div class="host-list">${snapshot.hosts.map((h) => renderHostCard(h, selected?.id === h.id)).join('')}</div>`}
        ${renderDetail(selected, singleHostMode)}
      </div>
    `;

    if (activeName) {
      const nextInput = root.querySelector(`#add-host-form input[name="${activeName}"]`);
      if (nextInput) {
        nextInput.focus();
        if (selStart !== null && selEnd !== null && nextInput.type === 'text') {
          nextInput.setSelectionRange(selStart, selEnd);
        }
      }
    }
  }

  function applySnapshot(data) {
    if (!data || !Array.isArray(data.hosts)) return;
    snapshot = data;
    if (data.selectedHostId && data.hosts.some((h) => h.id === data.selectedHostId)) {
      selectedHostId = data.selectedHostId;
    }
    render();
  }

  // ---------- polling ----------
  function scheduleNextPoll() {
    if (pollTimer !== null) clearTimeout(pollTimer);
    if (document.hidden) return;
    pollTimer = setTimeout(runPoll, snapshot?.intervalMs ?? 2000);
  }

  async function runPoll() {
    if (pollInFlight || document.hidden) {
      scheduleNextPoll();
      return;
    }
    pollInFlight = true;
    try {
      const data = await apiGet('/api/snapshot', { backgroundPoll: true });
      applySnapshot(data);
    } catch {
      // Keep last good frame; next tick retries
    } finally {
      pollInFlight = false;
      scheduleNextPoll();
    }
  }

  // ---------- events ----------
  root.addEventListener('input', (ev) => {
    const el = ev.target;
    if (!el || el.form?.id !== 'add-host-form') return;
    if (el.name === 'target') draftTarget = el.value;
    if (el.name === 'label') draftLabel = el.value;
    if (el.name === 'port') draftPort = el.value;
  });

  root.addEventListener('submit', async (ev) => {
    const form = ev.target;
    if (!form || form.id !== 'add-host-form') return;
    ev.preventDefault();
    formError = null;
    const target = draftTarget.trim();
    if (!target) {
      formError = 'Please enter an SSH target (e.g. alias or user@host).';
      render();
      return;
    }
    const payload = { target };
    if (draftLabel.trim()) payload.label = draftLabel.trim();
    if (draftPort.trim()) {
      const p = Number(draftPort.trim());
      if (!Number.isInteger(p) || p < 1 || p > 65535) {
        formError = 'Port must be between 1 and 65535.';
        render();
        return;
      }
      payload.port = p;
    }
    busyAction = true;
    render();
    try {
      applySnapshot(await apiPost('/api/hosts/add', payload));
      draftTarget = '';
      draftLabel = '';
      draftPort = '';
      drawerOpen = false;
    } catch (err) {
      formError = err.message || String(err);
    } finally {
      busyAction = false;
      render();
    }
  });

  root.addEventListener('click', async (ev) => {
    const t = ev.target;
    if (!t) return;

    if (t.closest('[data-toggle-drawer]')) {
      drawerOpen = !drawerOpen;
      formError = null;
      render();
      return;
    }

    const quickAdd = t.closest('[data-quick-add]');
    if (quickAdd && !busyAction) {
      const alias = quickAdd.dataset.quickAdd;
      formError = null;
      busyAction = true;
      render();
      try {
        applySnapshot(await apiPost('/api/hosts/add', { target: alias }));
        drawerOpen = false;
      } catch (err) {
        formError = err.message || String(err);
      } finally {
        busyAction = false;
        render();
      }
      return;
    }

    const removeBtn = t.closest('[data-remove-host]');
    if (removeBtn && !busyAction) {
      ev.stopPropagation();
      const hostId = removeBtn.dataset.removeHost;
      busyAction = true;
      render();
      try {
        applySnapshot(await apiPost('/api/hosts/remove', { hostId }));
        if (selectedHostId === hostId) selectedHostId = null;
      } finally {
        busyAction = false;
        render();
      }
      return;
    }

    const toggleBtn = t.closest('[data-toggle-host]');
    if (toggleBtn && !busyAction) {
      ev.stopPropagation();
      const hostId = toggleBtn.dataset.toggleHost;
      busyAction = true;
      render();
      try {
        applySnapshot(await apiPost('/api/hosts/toggle', { hostId }));
      } finally {
        busyAction = false;
        render();
      }
      return;
    }

    if (t.closest('[data-refresh-all]') && !busyAction) {
      busyAction = true;
      render();
      try {
        applySnapshot(await apiPost('/api/refresh', {}));
      } finally {
        busyAction = false;
        render();
      }
      return;
    }

    const refreshHost = t.closest('[data-refresh-host]');
    if (refreshHost && !busyAction) {
      const hostId = refreshHost.dataset.refreshHost;
      busyAction = true;
      render();
      try {
        applySnapshot(await apiPost('/api/refresh', { hostId }));
      } finally {
        busyAction = false;
        render();
      }
      return;
    }

    const diagBtn = t.closest('[data-diagnose-host]');
    if (diagBtn && window.sidecar?.agent?.sendMessage) {
      const h = snapshot?.hosts.find((x) => x.id === diagBtn.dataset.diagnoseHost);
      if (!h) return;
      const summary = [
        `Please diagnose the resource usage on host "${h.label}" (${h.target}):`,
        `- CPU: ${fmtPct(h.cpuPct)}, Load: ${h.loadAvg?.map((x) => x.toFixed(2)).join(', ') ?? 'n/a'} (${h.cores ?? '?'} cores)`,
        `- RAM: ${fmtPct(h.ram?.pct)} (${fmtBytes(h.ram?.usedBytes)} / ${fmtBytes(h.ram?.totalBytes)})`,
        `- Disk total: ${fmtPct(h.disk?.pct)} (${h.disk?.disks.map((d) => `${d.mount} ${fmtPct(d.pct)}`).join(', ') ?? 'n/a'})`,
        `- Net: ↓ ${fmtRate(h.net?.rxBps)} ↑ ${fmtRate(h.net?.txBps)}`,
      ].join('\n');
      await window.sidecar.agent.sendMessage(summary);
      return;
    }

    const card = t.closest('[data-select-host]');
    if (card) {
      selectedHostId = card.dataset.selectHost || null;
      render();
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) runPoll();
    else if (pollTimer !== null) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  });

  // Render immediately from inlined snapshot on frame 1!
  if (snapshot) {
    render();
    scheduleNextPoll();
  } else {
    runPoll();
  }
})();
