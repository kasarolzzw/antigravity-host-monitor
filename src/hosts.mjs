import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export function resolveDataDir(cliDataDir) {
  if (cliDataDir) return cliDataDir;
  if (process.env.HOST_MONITOR_DATA_DIR) return process.env.HOST_MONITOR_DATA_DIR;
  return path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'host-monitor');
}

export function sanitizeTarget(raw) {
  const target = String(raw ?? '').trim();
  if (!target) throw new Error('SSH target is required.');
  if (target.startsWith('-')) {
    throw new Error('SSH target must not start with "-".');
  }
  if (/[\s\r\n\0'"`;|&$<>\\]/.test(target)) {
    throw new Error('SSH target contains invalid characters.');
  }
  if (target.length > 255) {
    throw new Error('SSH target is too long.');
  }
  return target;
}

export function sanitizePort(raw) {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Port must be an integer between 1 and 65535.');
  }
  return port;
}

export function makeHostId(target, port) {
  const base = target.replace(/[^a-zA-Z0-9._@-]/g, '_');
  return port ? `ssh:${base}:${port}` : `ssh:${base}`;
}

export async function discoverSshConfigHosts() {
  const configPath = path.join(os.homedir(), '.ssh', 'config');
  let raw;
  try {
    raw = await fs.readFile(configPath, 'utf8');
  } catch {
    return [];
  }

  const discovered = [];
  const seen = new Set();
  let currentEntries = [];

  for (const originalLine of raw.split(/\r?\n/)) {
    const line = originalLine.replace(/#.*$/, '').trim();
    if (!line) continue;

    const match = line.match(/^([A-Za-z0-9_-]+)[\s=]+(.+)$/);
    if (!match) continue;
    const key = match[1].toLowerCase();
    const value = match[2].trim();

    if (key === 'host') {
      const patterns = value.split(/\s+/).filter(Boolean);
      currentEntries = [];
      for (const pat of patterns) {
        if (pat.includes('*') || pat.includes('?') || pat.startsWith('!')) continue;
        if (pat.startsWith('-')) continue;
        if (seen.has(pat)) continue;
        seen.add(pat);
        const entry = { alias: pat, hostname: undefined, user: undefined, port: undefined };
        discovered.push(entry);
        currentEntries.push(entry);
      }
    } else if (key === 'match') {
      currentEntries = [];
    } else if (currentEntries.length > 0) {
      if (key === 'hostname') {
        for (const e of currentEntries) e.hostname ??= value;
      } else if (key === 'user') {
        for (const e of currentEntries) e.user ??= value;
      } else if (key === 'port') {
        const p = Number(value);
        if (Number.isInteger(p) && p >= 1 && p <= 65535) {
          for (const e of currentEntries) e.port ??= p;
        }
      }
    }
  }

  return discovered;
}

export class HostStore {
  constructor(dataDir) {
    this.dataDir = resolveDataDir(dataDir);
    this.filePath = path.join(this.dataDir, 'hosts.json');
    this.hosts = [];
    this.loaded = false;
  }

  async load() {
    if (this.loaded) return this.hosts;
    await fs.mkdir(this.dataDir, { recursive: true });
    try {
      const text = await fs.readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed?.hosts) && parsed.hosts.length > 0) {
        this.hosts = parsed.hosts;
      }
    } catch {
      // First run or unreadable file; initialize with localhost.
    }

    if (!this.hosts.some((h) => h.id === 'local')) {
      this.hosts.unshift({
        id: 'local',
        kind: 'local',
        label: os.hostname() || 'Localhost',
        target: 'localhost',
        enabled: true,
      });
    }

    this.loaded = true;
    await this.save();
    return this.hosts;
  }

  async save() {
    await fs.mkdir(this.dataDir, { recursive: true });
    const tmpPath = `${this.filePath}.tmp`;
    await fs.writeFile(
      tmpPath,
      JSON.stringify({ version: 1, hosts: this.hosts }, null, 2) + '\n',
      'utf8',
    );
    await fs.rename(tmpPath, this.filePath);
  }

  getHosts() {
    return this.hosts;
  }

  getHost(id) {
    return this.hosts.find((h) => h.id === id);
  }

  async addSshHost({ target, label, port, enabled = true }) {
    await this.load();
    const cleanTarget = sanitizeTarget(target);
    const cleanPort = sanitizePort(port);
    const id = makeHostId(cleanTarget, cleanPort);

    const existing = this.hosts.find(
      (h) => h.id === id || (h.kind === 'ssh' && h.target === cleanTarget && h.port === cleanPort),
    );
    if (existing) {
      existing.enabled = true;
      if (label && label.trim()) existing.label = label.trim().slice(0, 64);
      await this.save();
      return { host: existing, created: false };
    }

    const host = {
      id,
      kind: 'ssh',
      label: (label && label.trim() ? label.trim() : cleanTarget).slice(0, 64),
      target: cleanTarget,
      ...(cleanPort ? { port: cleanPort } : {}),
      enabled: Boolean(enabled),
    };
    this.hosts.push(host);
    await this.save();
    return { host, created: true };
  }

  async removeHost(id) {
    await this.load();
    if (id === 'local') {
      throw new Error('Localhost cannot be removed (you can disable it instead).');
    }
    const idx = this.hosts.findIndex((h) => h.id === id);
    if (idx === -1) return null;
    const [removed] = this.hosts.splice(idx, 1);
    await this.save();
    return removed;
  }

  async toggleHost(id, enabled) {
    await this.load();
    const host = this.hosts.find((h) => h.id === id);
    if (!host) throw new Error(`Host not found: ${id}`);
    host.enabled = typeof enabled === 'boolean' ? enabled : !host.enabled;
    await this.save();
    return host;
  }

  async getDiscoveredSshHosts() {
    await this.load();
    const all = await discoverSshConfigHosts();
    const configuredTargets = new Set(
      this.hosts.filter((h) => h.kind === 'ssh').map((h) => h.target),
    );
    return all.map((entry) => ({
      ...entry,
      added: configuredTargets.has(entry.alias),
    }));
  }
}
