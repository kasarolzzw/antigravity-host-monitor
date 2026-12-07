import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const MAX_HISTORY = 90; // 90 * 2s = 3 minutes
const SAMPLE_INTERVAL_MS = 2000;
const DISK_INTERVAL_MS = 30_000;
const IDLE_PAUSE_MS = 20_000;

const IGNORED_FS_TYPES = new Set([
  'squashfs',
  'iso9660',
  'udf',
  'tmpfs',
  'devtmpfs',
  'overlay',
  'proc',
  'sysfs',
  'cgroup',
  'cgroup2',
  'nfs',
  'nfs4',
  'cifs',
  'smb3',
  'fuse.sshfs',
  'autofs',
  'ramfs',
  'efivarfs',
  'debugfs',
  'tracefs',
  'securityfs',
  'pstore',
  'mqueue',
  'hugetlbfs',
  'configfs',
  'fusectl',
  'binfmt_misc',
]);

const IGNORED_IFACE_RE = /^(lo|lo0|veth|docker|br-|virbr|cni|flannel|kube-ipvs|utun|awdl|llw|anpi|bridge|gif|stf)/;

function round1(v) {
  return Math.round(v * 10) / 10;
}

function clampPct(v) {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(100, v));
}

function parseCpuStat(line) {
  if (!line) return null;
  const parts = line.trim().split(/\s+/);
  if (parts[0] !== 'cpu' || parts.length < 5) return null;
  const nums = parts.slice(1).map((n) => Number(n) || 0);
  const [user = 0, nice = 0, system = 0, idle = 0, iowait = 0, irq = 0, softirq = 0, steal = 0] = nums;
  const idleTotal = idle + iowait;
  const busyTotal = user + nice + system + irq + softirq + steal;
  return { idleTotal, busyTotal };
}

function readOsCpusSnapshot() {
  const cpus = os.cpus();
  if (!cpus?.length) return null;
  let idleTotal = 0;
  let busyTotal = 0;
  for (const c of cpus) {
    const t = c.times;
    idleTotal += t.idle || 0;
    busyTotal += (t.user || 0) + (t.nice || 0) + (t.sys || 0) + (t.irq || 0);
  }
  return { idleTotal, busyTotal };
}

function computeCpuPct(prev, curr) {
  if (!prev || !curr) return null;
  const dIdle = curr.idleTotal - prev.idleTotal;
  const dBusy = curr.busyTotal - prev.busyTotal;
  const total = dIdle + dBusy;
  if (total <= 0) return 0;
  return round1(clampPct((dBusy / total) * 100));
}

function parseMeminfo(text) {
  if (!text) return null;
  const kv = {};
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^([A-Za-z0-9_()]+):\s+(\d+)/);
    if (m) kv[m[1]] = Number(m[2]) * 1024; // KiB -> bytes
  }
  const totalBytes = kv.MemTotal || 0;
  if (totalBytes <= 0) return null;
  const availBytes =
    kv.MemAvailable !== undefined
      ? kv.MemAvailable
      : (kv.MemFree || 0) + (kv.Buffers || 0) + (kv.Cached || 0);
  const usedBytes = Math.max(0, totalBytes - availBytes);
  const pct = round1(clampPct((usedBytes / totalBytes) * 100));
  const swapTotalBytes = kv.SwapTotal || 0;
  const swapFreeBytes = kv.SwapFree || 0;
  const swapUsedBytes = Math.max(0, swapTotalBytes - swapFreeBytes);
  return {
    totalBytes,
    usedBytes,
    availBytes,
    pct,
    swapTotalBytes,
    swapUsedBytes,
  };
}

function parseDarwinVmStat(vmStatText, totalBytes) {
  if (!vmStatText || !totalBytes) return null;
  const pageMatch = vmStatText.match(/page size of (\d+) bytes/i);
  const pageSize = pageMatch ? Number(pageMatch[1]) : 4096;
  const pages = {};
  for (const line of vmStatText.split(/\r?\n/)) {
    const m = line.match(/^([^:]+):\s+(\d+)/);
    if (m) pages[m[1].trim().toLowerCase()] = Number(m[2]);
  }
  const internal = pages['anonymous pages'] ?? pages['pages active'] ?? 0;
  const purgeable = pages['pages purgeable'] ?? 0;
  const wired = pages['pages wired down'] ?? 0;
  const compressed = pages['pages occupied by compressor'] ?? 0;
  const appPages = Math.max(0, internal - purgeable);
  const usedBytes = Math.min(totalBytes, (appPages + wired + compressed) * pageSize);
  const availBytes = Math.max(0, totalBytes - usedBytes);
  return {
    totalBytes,
    usedBytes,
    availBytes,
    pct: round1(clampPct((usedBytes / totalBytes) * 100)),
    swapTotalBytes: 0,
    swapUsedBytes: 0,
  };
}

function parseDarwinNetstat(text) {
  if (!text) return null;
  let rxBytes = 0;
  let txBytes = 0;
  const seen = new Set();
  const lines = text.split(/\r?\n/);
  if (lines.length < 2) return null;
  const header = lines[0].trim().split(/\s+/);
  const ibytesIdx = header.indexOf('Ibytes');
  const obytesIdx = header.indexOf('Obytes');
  if (ibytesIdx === -1 || obytesIdx === -1) return null;
  for (const line of lines.slice(1)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length <= Math.max(ibytesIdx, obytesIdx)) continue;
    const iface = cols[0];
    if (!iface || IGNORED_IFACE_RE.test(iface) || !cols[2]?.startsWith('<Link#')) continue;
    if (seen.has(iface)) continue;
    seen.add(iface);
    const rx = Number(cols[ibytesIdx]);
    const tx = Number(cols[obytesIdx]);
    if (Number.isFinite(rx) && Number.isFinite(tx)) {
      rxBytes += rx;
      txBytes += tx;
    }
  }
  return { rxBytes, txBytes };
}

function parseUptime(text) {
  if (!text) return null;
  const sec = Number(text.trim().split(/\s+/)[0]);
  return Number.isFinite(sec) ? Math.floor(sec) : null;
}

function parseLoadavg(text) {
  if (!text) return null;
  const parts = text.trim().split(/\s+/);
  if (parts.length < 3) return null;
  const l1 = Number(parts[0]);
  const l5 = Number(parts[1]);
  const l15 = Number(parts[2]);
  if (![l1, l5, l15].every(Number.isFinite)) return null;
  return [l1, l5, l15];
}

function parseNetDev(text) {
  if (!text) return null;
  let rxBytes = 0;
  let txBytes = 0;
  for (const line of text.split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx === -1) continue;
    const iface = line.slice(0, idx).trim();
    if (!iface || IGNORED_IFACE_RE.test(iface)) continue;
    const cols = line.slice(idx + 1).trim().split(/\s+/);
    if (cols.length < 9) continue;
    const rx = Number(cols[0]);
    const tx = Number(cols[8]);
    if (Number.isFinite(rx) && Number.isFinite(tx)) {
      rxBytes += rx;
      txBytes += tx;
    }
  }
  return { rxBytes, txBytes };
}

function computeNetRate(prev, curr, dtSec) {
  if (!prev || !curr || !dtSec || dtSec <= 0) return null;
  const dRx = curr.rxBytes - prev.rxBytes;
  const dTx = curr.txBytes - prev.txBytes;
  return {
    rxBps: dRx >= 0 ? Math.round(dRx / dtSec) : 0,
    txBps: dTx >= 0 ? Math.round(dTx / dtSec) : 0,
  };
}

function parseDisks(mountsText, dfText, multiplier = 1) {
  if (!dfText) return null;

  const allowedByMount = new Map();
  const hasMounts = Boolean(mountsText && mountsText.trim());
  if (hasMounts) {
    for (const line of mountsText.split(/\r?\n/)) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 3) continue;
      const [source, rawMount, fsType] = parts;
      const mount = rawMount.replace(/\\040/g, ' ');
      if (IGNORED_FS_TYPES.has(fsType)) continue;
      const isZfs = fsType === 'zfs';
      const isLocalBlock = source.startsWith('/dev/') && !source.startsWith('/dev/loop');
      if (!isZfs && !isLocalBlock) continue;
      if (mount.startsWith('/snap/')) continue;
      allowedByMount.set(mount, { device: source, fsType });
    }
  }

  const byDevice = new Map();
  const lines = dfText.split(/\r?\n/).slice(1);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const m = trimmed.match(/^(\S+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/);
    if (!m) continue;
    const [, fsName, sizeStr, usedStr, availStr, , mount] = m;

    if (hasMounts) {
      if (!allowedByMount.has(mount)) continue;
    } else {
      if (!fsName.startsWith('/dev/') || fsName.startsWith('/dev/loop')) continue;
    }

    const sizeBytes = Number(sizeStr) * multiplier;
    const usedBytes = Number(usedStr) * multiplier;
    const availBytes = Number(availStr) * multiplier;
    if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) continue;

    // Follow `df` convention: space reserved for root counts as neither used nor free
    const effectiveTotal = usedBytes + availBytes;
    const pct = effectiveTotal > 0 ? round1(clampPct((usedBytes / effectiveTotal) * 100)) : 0;

    const info = allowedByMount.get(mount);
    const devKey = info?.device || fsName;
    const candidate = {
      device: devKey,
      fsType: info?.fsType || '',
      mount,
      sizeBytes,
      usedBytes,
      availBytes,
      effectiveTotalBytes: effectiveTotal,
      pct,
    };

    const existing = byDevice.get(devKey);
    if (!existing || candidate.mount.length < existing.mount.length) {
      byDevice.set(devKey, candidate);
    }
  }

  const disks = Array.from(byDevice.values()).sort((a, b) => {
    if (a.mount === '/') return -1;
    if (b.mount === '/') return 1;
    return a.mount.localeCompare(b.mount);
  });

  if (disks.length === 0) {
    return { pct: null, totalBytes: 0, usedBytes: 0, availBytes: 0, effectiveTotalBytes: 0, disks: [] };
  }

  let sumUsed = 0;
  let sumAvail = 0;
  let sumSize = 0;
  for (const d of disks) {
    sumUsed += d.usedBytes;
    sumAvail += d.availBytes;
    sumSize += d.sizeBytes;
  }
  const effTotal = sumUsed + sumAvail;
  const pct = effTotal > 0 ? round1(clampPct((sumUsed / effTotal) * 100)) : 0;

  return {
    pct,
    totalBytes: sumSize,
    usedBytes: sumUsed,
    availBytes: sumAvail,
    effectiveTotalBytes: effTotal,
    disks,
  };
}

function buildRemoteProbeScript({ withDisk, withQuickDelta }) {
  const diskBlock = withDisk
    ? `
printf '===MOUNTS===\\n'; cat /proc/mounts 2>/dev/null
printf '===DF_B1===\\n'
LC_ALL=C df -B1 -P 2>/dev/null || { printf '===DF_KB===\\n'; LC_ALL=C df -k -P 2>/dev/null; }`
    : '';

  const deltaBlock = withQuickDelta
    ? `
printf '===CPU0===\\n'; head -n 1 /proc/stat
printf '===NET0===\\n'; cat /proc/net/dev
sleep 0.25`
    : '';

  return [
    `printf '===OS===\\n'; uname -srm`,
    `printf '===HOST===\\n'; hostname`,
    `if [ -r /proc/stat ]; then`,
    deltaBlock,
    `printf '===CPU===\\n'; head -n 1 /proc/stat`,
    `printf '===CORES===\\n'; (nproc 2>/dev/null || grep -c '^processor' /proc/cpuinfo 2>/dev/null || echo 1)`,
    `printf '===MEM===\\n'; cat /proc/meminfo`,
    `printf '===UPTIME===\\n'; cat /proc/uptime`,
    `printf '===LOAD===\\n'; cat /proc/loadavg`,
    `printf '===NET===\\n'; cat /proc/net/dev`,
    diskBlock,
    `else printf '===UNSUPPORTED===\\n'; uname -s; fi`,
  ]
    .filter(Boolean)
    .join('\n');
}

function splitSections(stdout) {
  const sections = {};
  let current = null;
  let buf = [];
  for (const line of stdout.split(/\r?\n/)) {
    const m = line.match(/^===([A-Z0-9_]+)===$/);
    if (m) {
      if (current !== null) sections[current] = buf.join('\n');
      current = m[1];
      buf = [];
    } else if (current !== null) {
      buf.push(line);
    }
  }
  if (current !== null) sections[current] = buf.join('\n');
  return sections;
}

export class MetricsCollector {
  constructor(hostStore) {
    this.hostStore = hostStore;
    this.states = new Map();
    const uid = typeof process.getuid === 'function' ? process.getuid() : 'user';
    const candidateControlDir = path.join(os.tmpdir(), `agy-hm-${uid}`);
    // Unix domain sockets have a 104-byte sun_path limit on macOS (108 on Linux),
    // and OpenSSH ControlPath expands %C to 40 hex chars plus ".sock" and a temp suffix.
    this.controlDir =
      process.platform !== 'win32' && candidateControlDir.length + 46 > 80
        ? path.join('/tmp', `agy-hm-${uid}`)
        : candidateControlDir;
    this.controlDirReady = false;
    this.timer = null;
    this.lastActivityAt = 0;
  }

  async ensureControlDir() {
    if (this.controlDirReady) return;
    await fs.mkdir(this.controlDir, { recursive: true, mode: 0o700 });
    this.controlDirReady = true;
  }

  getOrInitState(hostId) {
    let st = this.states.get(hostId);
    if (!st) {
      st = {
        status: 'idle',
        error: null,
        hostname: null,
        os: null,
        cores: null,
        uptimeSec: null,
        loadAvg: null,
        cpuPct: null,
        ram: null,
        disk: null,
        net: null,
        prevCpu: null,
        prevNet: null,
        prevSampleAt: 0,
        lastDiskAt: 0,
        lastUpdatedAt: 0,
        latencyMs: null,
        inFlightPromise: null,
        history: [],
      };
      this.states.set(hostId, st);
    }
    return st;
  }

  touch() {
    this.lastActivityAt = Date.now();
    if (!this.timer) {
      this.timer = setInterval(() => {
        if (Date.now() - this.lastActivityAt > IDLE_PAUSE_MS) {
          this.stopLoop();
          return;
        }
        this.sampleAllEnabled().catch(() => {});
      }, SAMPLE_INTERVAL_MS);
      this.timer.unref?.();
    }
  }

  stopLoop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  removeState(hostId) {
    this.states.delete(hostId);
  }

  async closeSshMaster(host) {
    if (host.kind !== 'ssh' || process.platform === 'win32') return;
    try {
      await this.ensureControlDir();
      const args = [
        '-O', 'exit',
        '-o', `ControlPath=${this.controlDir}/%C.sock`,
      ];
      if (host.port) args.push('-p', String(host.port));
      args.push('--', host.target);
      await execFileAsync('ssh', args, { timeout: 2000 });
    } catch {
      // Ignore if no control socket exists
    }
  }

  async sampleLocalLinux(st, { forceDisk = false } = {}) {
    const startedAt = Date.now();
    const withDisk = forceDisk || !st.disk || startedAt - st.lastDiskAt >= DISK_INTERVAL_MS;

    let quickPrevCpu = null;
    let quickPrevNet = null;
    let quickDtSec = 0;
    if (!st.prevCpu) {
      const [stat0, net0] = await Promise.all([
        fs.readFile('/proc/stat', 'utf8'),
        fs.readFile('/proc/net/dev', 'utf8'),
      ]);
      quickPrevCpu = parseCpuStat(stat0.split(/\r?\n/)[0]);
      quickPrevNet = parseNetDev(net0);
      const t0 = Date.now();
      await new Promise((r) => setTimeout(r, 150));
      quickDtSec = Math.max(0.05, (Date.now() - t0) / 1000);
    }

    const reads = [
      fs.readFile('/proc/stat', 'utf8'),
      fs.readFile('/proc/meminfo', 'utf8'),
      fs.readFile('/proc/uptime', 'utf8'),
      fs.readFile('/proc/loadavg', 'utf8'),
      fs.readFile('/proc/net/dev', 'utf8'),
    ];
    if (withDisk) {
      reads.push(fs.readFile('/proc/mounts', 'utf8'));
      reads.push(
        execFileAsync('df', ['-B1', '-P'], {
          env: { ...process.env, LC_ALL: 'C' },
          timeout: 5000,
        })
          .then((r) => ({ stdout: r.stdout, multiplier: 1 }))
          .catch(() =>
            execFileAsync('df', ['-k', '-P'], {
              env: { ...process.env, LC_ALL: 'C' },
              timeout: 5000,
            }).then((r) => ({ stdout: r.stdout, multiplier: 1024 })),
          ),
      );
    }

    const results = await Promise.all(reads);
    const [statText, memText, uptimeText, loadText, netText] = results;
    const now = Date.now();

    const currCpu = parseCpuStat(statText.split(/\r?\n/)[0]);
    const currNet = parseNetDev(netText);
    const dtSec = st.prevSampleAt ? (now - st.prevSampleAt) / 1000 : quickDtSec;

    const cpuPct = computeCpuPct(st.prevCpu || quickPrevCpu, currCpu);
    const netRate = computeNetRate(st.prevNet || quickPrevNet, currNet, dtSec);
    const ram = parseMeminfo(memText);
    const uptimeSec = parseUptime(uptimeText);
    const loadAvg = parseLoadavg(loadText);

    if (withDisk) {
      const mountsText = results[5];
      const dfRes = results[6];
      st.disk = parseDisks(mountsText, dfRes.stdout, dfRes.multiplier);
      st.lastDiskAt = now;
    }

    st.hostname = os.hostname();
    st.os = `${os.type()} ${os.release()} ${os.arch()}`;
    st.cores = os.cpus()?.length || 1;
    st.uptimeSec = uptimeSec;
    st.loadAvg = loadAvg;
    st.cpuPct = cpuPct;
    st.ram = ram;
    st.net = netRate;
    st.prevCpu = currCpu;
    st.prevNet = currNet;
    st.prevSampleAt = now;
    st.lastUpdatedAt = now;
    st.latencyMs = now - startedAt;
    st.status = 'online';
    st.error = null;

    this.pushHistory(st, now);
  }

  async sampleLocalDarwin(st, { forceDisk = false } = {}) {
    const startedAt = Date.now();
    const withDisk = forceDisk || !st.disk || startedAt - st.lastDiskAt >= DISK_INTERVAL_MS;

    let quickPrevCpu = null;
    let quickPrevNet = null;
    let quickDtSec = 0;
    if (!st.prevCpu) {
      quickPrevCpu = readOsCpusSnapshot();
      quickPrevNet = await execFileAsync('netstat', ['-ibn'], { timeout: 3000 })
        .then((r) => parseDarwinNetstat(r.stdout))
        .catch(() => null);
      const t0 = Date.now();
      await new Promise((r) => setTimeout(r, 150));
      quickDtSec = Math.max(0.05, (Date.now() - t0) / 1000);
    }

    const totalMem = os.totalmem();
    const [vmStatOut, netstatOut, dfOut] = await Promise.all([
      execFileAsync('/usr/bin/vm_stat', [], { timeout: 3000 })
        .then((r) => r.stdout)
        .catch(() => ''),
      execFileAsync('netstat', ['-ibn'], { timeout: 3000 })
        .then((r) => r.stdout)
        .catch(() => ''),
      withDisk
        ? execFileAsync('df', ['-k', '-P', '/'], {
            env: { ...process.env, LC_ALL: 'C' },
            timeout: 5000,
          })
            .then((r) => r.stdout)
            .catch(() => '')
        : Promise.resolve(''),
    ]);

    const now = Date.now();
    const currCpu = readOsCpusSnapshot();
    const currNet = parseDarwinNetstat(netstatOut);
    const dtSec = st.prevSampleAt ? (now - st.prevSampleAt) / 1000 : quickDtSec;

    const ram = parseDarwinVmStat(vmStatOut, totalMem) || {
      totalBytes: totalMem,
      usedBytes: Math.max(0, totalMem - os.freemem()),
      availBytes: os.freemem(),
      pct: totalMem > 0 ? round1(clampPct(((totalMem - os.freemem()) / totalMem) * 100)) : 0,
      swapTotalBytes: 0,
      swapUsedBytes: 0,
    };

    if (withDisk && dfOut) {
      st.disk = parseDisks('', dfOut, 1024);
      st.lastDiskAt = now;
    }

    st.hostname = os.hostname();
    st.os = `macOS ${os.release()} ${os.arch()}`;
    st.cores = os.cpus()?.length || 1;
    st.uptimeSec = Math.floor(os.uptime());
    st.loadAvg = os.loadavg();
    st.cpuPct = computeCpuPct(st.prevCpu || quickPrevCpu, currCpu);
    st.ram = ram;
    st.net = computeNetRate(st.prevNet || quickPrevNet, currNet, dtSec);
    st.prevCpu = currCpu;
    st.prevNet = currNet;
    st.prevSampleAt = now;
    st.lastUpdatedAt = now;
    st.latencyMs = now - startedAt;
    st.status = 'online';
    st.error = null;

    this.pushHistory(st, now);
  }

  async sampleLocalGeneric(st) {
    const startedAt = Date.now();
    let quickPrevCpu = null;
    if (!st.prevCpu) {
      quickPrevCpu = readOsCpusSnapshot();
      await new Promise((r) => setTimeout(r, 150));
    }
    const now = Date.now();
    const currCpu = readOsCpusSnapshot();
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const usedMem = Math.max(0, totalMem - freeMem);

    st.hostname = os.hostname();
    st.os = `${os.type()} ${os.release()} ${os.arch()}`;
    st.cores = os.cpus()?.length || 1;
    st.uptimeSec = Math.floor(os.uptime());
    st.loadAvg = process.platform === 'win32' ? null : os.loadavg();
    st.cpuPct = computeCpuPct(st.prevCpu || quickPrevCpu, currCpu);
    st.ram = {
      totalBytes: totalMem,
      usedBytes: usedMem,
      availBytes: freeMem,
      pct: totalMem > 0 ? round1(clampPct((usedMem / totalMem) * 100)) : 0,
      swapTotalBytes: 0,
      swapUsedBytes: 0,
    };
    st.prevCpu = currCpu;
    st.prevSampleAt = now;
    st.lastUpdatedAt = now;
    st.latencyMs = now - startedAt;
    st.status = 'online';
    st.error = null;

    this.pushHistory(st, now);
  }

  async sampleLocal(host, st, opts = {}) {
    if (process.platform === 'linux') {
      return this.sampleLocalLinux(st, opts);
    }
    if (process.platform === 'darwin') {
      return this.sampleLocalDarwin(st, opts);
    }
    return this.sampleLocalGeneric(st);
  }

  async sampleSsh(host, st, { forceDisk = false } = {}) {
    const startedAt = Date.now();
    const withDisk = forceDisk || !st.disk || startedAt - st.lastDiskAt >= DISK_INTERVAL_MS;
    const withQuickDelta = !st.prevCpu;

    const remoteCmd = buildRemoteProbeScript({ withDisk, withQuickDelta });
    const args = [
      '-o', 'BatchMode=yes',
      '-o', 'ConnectTimeout=5',
      '-o', 'ServerAliveInterval=15',
      '-o', 'ServerAliveCountMax=2',
      '-o', 'StrictHostKeyChecking=accept-new',
      '-o', 'LogLevel=ERROR',
    ];
    if (process.platform !== 'win32') {
      await this.ensureControlDir();
      args.push(
        '-o', 'ControlMaster=auto',
        '-o', `ControlPath=${this.controlDir}/%C.sock`,
        '-o', 'ControlPersist=90',
      );
    }
    if (host.port) args.push('-p', String(host.port));
    args.push('--', host.target, remoteCmd);

    const { stdout } = await execFileAsync('ssh', args, {
      timeout: 8000,
      maxBuffer: 1024 * 1024,
    });

    const now = Date.now();
    const sec = splitSections(stdout);
    if (sec.UNSUPPORTED) {
      throw new Error(`Unsupported remote OS: ${sec.UNSUPPORTED.trim()} (Linux /proc required)`);
    }

    const currCpu = parseCpuStat(sec.CPU);
    const currNet = parseNetDev(sec.NET);
    const prevCpu = st.prevCpu || (sec.CPU0 ? parseCpuStat(sec.CPU0) : null);
    const prevNet = st.prevNet || (sec.NET0 ? parseNetDev(sec.NET0) : null);
    const dtSec = st.prevSampleAt ? (now - st.prevSampleAt) / 1000 : 0.25;

    const cpuPct = computeCpuPct(prevCpu, currCpu);
    const netRate = computeNetRate(prevNet, currNet, dtSec);
    const ram = parseMeminfo(sec.MEM);
    const uptimeSec = parseUptime(sec.UPTIME);
    const loadAvg = parseLoadavg(sec.LOAD);

    if (withDisk) {
      if (sec.DF_KB) {
        st.disk = parseDisks(sec.MOUNTS, sec.DF_KB, 1024);
      } else if (sec.DF_B1) {
        st.disk = parseDisks(sec.MOUNTS, sec.DF_B1, 1);
      }
      st.lastDiskAt = now;
    }

    const coresNum = Number((sec.CORES || '').trim());
    st.hostname = (sec.HOST || '').trim() || host.target;
    st.os = (sec.OS || '').trim() || 'Linux';
    st.cores = Number.isInteger(coresNum) && coresNum > 0 ? coresNum : null;
    st.uptimeSec = uptimeSec;
    st.loadAvg = loadAvg;
    st.cpuPct = cpuPct;
    st.ram = ram;
    st.net = netRate;
    st.prevCpu = currCpu;
    st.prevNet = currNet;
    st.prevSampleAt = now;
    st.lastUpdatedAt = now;
    st.latencyMs = now - startedAt;
    st.status = 'online';
    st.error = null;

    this.pushHistory(st, now);
  }

  pushHistory(st, now) {
    st.history.push({
      t: now,
      cpu: st.cpuPct,
      ram: st.ram?.pct ?? null,
      disk: st.disk?.pct ?? null,
      rxBps: st.net?.rxBps ?? null,
      txBps: st.net?.txBps ?? null,
    });
    if (st.history.length > MAX_HISTORY) {
      st.history.splice(0, st.history.length - MAX_HISTORY);
    }
  }

  async sampleHost(host, opts = {}) {
    const st = this.getOrInitState(host.id);
    if (!host.enabled) {
      st.status = 'disabled';
      return st;
    }
    if (st.inFlightPromise) return st.inFlightPromise;
    if (st.status === 'idle' || st.status === 'disabled') {
      st.status = 'connecting';
    }

    st.inFlightPromise = (async () => {
      try {
        if (host.kind === 'local') {
          await this.sampleLocal(host, st, opts);
        } else {
          await this.sampleSsh(host, st, opts);
        }
      } catch (err) {
        const msg = (err?.stderr || err?.message || String(err)).trim();
        st.status = 'error';
        st.error = msg.split(/\r?\n/)[0].slice(0, 220);
        st.lastUpdatedAt = Date.now();
      } finally {
        st.inFlightPromise = null;
      }
      return st;
    })();

    return st.inFlightPromise;
  }

  async prewarmLocal() {
    const hosts = await this.hostStore.load();
    const local = hosts.find((h) => h.id === 'local' && h.enabled);
    if (local) {
      await this.sampleHost(local, { forceDisk: true });
    }
  }

  async sampleAllEnabled(opts = {}) {
    const hosts = await this.hostStore.load();
    await Promise.all(
      hosts.filter((h) => h.enabled).map((h) => this.sampleHost(h, opts)),
    );
  }

  async getSnapshot({ hostId, ensureSample = false, forceDisk = false } = {}) {
    const hosts = await this.hostStore.load();
    this.touch();

    if (ensureSample) {
      const targets = hostId
        ? hosts.filter((h) => h.id === hostId && h.enabled)
        : hosts.filter((h) => h.enabled);
      await Promise.all(
        targets.map((h) => {
          const st = this.getOrInitState(h.id);
          if (forceDisk || !st.lastUpdatedAt || Date.now() - st.lastUpdatedAt > 1800) {
            return this.sampleHost(h, { forceDisk });
          }
          return Promise.resolve(st);
        }),
      );
    }

    const discoveredSsh = await this.hostStore.getDiscoveredSshHosts();

    return {
      sampledAt: Date.now(),
      intervalMs: SAMPLE_INTERVAL_MS,
      selectedHostId: hostId || null,
      hosts: hosts.map((h) => {
        const st = this.getOrInitState(h.id);
        return {
          id: h.id,
          kind: h.kind,
          label: h.label,
          target: h.target,
          port: h.port ?? null,
          enabled: h.enabled,
          status: h.enabled ? st.status : 'disabled',
          error: st.error,
          hostname: st.hostname,
          os: st.os,
          cores: st.cores,
          uptimeSec: st.uptimeSec,
          loadAvg: st.loadAvg,
          cpuPct: st.cpuPct,
          ram: st.ram,
          disk: st.disk,
          net: st.net,
          latencyMs: st.latencyMs,
          lastUpdatedAt: st.lastUpdatedAt,
          history: st.history,
        };
      }),
      discoveredSsh,
    };
  }
}
