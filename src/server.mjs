#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { MetricsCollector } from './collector.mjs';
import { HostStore } from './hosts.mjs';

function parseCliArgs(argv) {
  let dataDir;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--data-dir=')) {
      dataDir = arg.slice('--data-dir='.length);
    } else if (arg.startsWith('--data_dir=')) {
      dataDir = arg.slice('--data_dir='.length);
    } else if ((arg === '--data-dir' || arg === '--data_dir') && argv[i + 1]) {
      dataDir = argv[++i];
    }
  }
  return { dataDir };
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

function fmtPct(pct) {
  if (pct === null || pct === undefined || !Number.isFinite(pct)) return '—';
  return pct < 10 ? `${pct.toFixed(1)}%` : `${Math.round(pct)}%`;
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

function formatSnapshotText(snapshot) {
  const lines = [];
  lines.push(`Host Monitor Snapshot (${new Date(snapshot.sampledAt).toISOString()})`);
  lines.push('');
  for (const h of snapshot.hosts) {
    const tag = h.kind === 'local' ? 'LOCAL' : `SSH:${h.target}${h.port ? ':' + h.port : ''}`;
    if (!h.enabled) {
      lines.push(`- ${h.label} [${tag}]: disabled`);
      continue;
    }
    if (h.status === 'error') {
      lines.push(`- ${h.label} [${tag}]: ERROR — ${h.error}`);
      continue;
    }
    if (h.status !== 'online') {
      lines.push(`- ${h.label} [${tag}]: ${h.status}`);
      continue;
    }
    const ramStr = h.ram
      ? `${fmtPct(h.ram.pct)} (${fmtBytes(h.ram.usedBytes)} / ${fmtBytes(h.ram.totalBytes)})`
      : '—';
    const diskStr = h.disk
      ? `${fmtPct(h.disk.pct)} (${fmtBytes(h.disk.usedBytes)} / ${fmtBytes(h.disk.effectiveTotalBytes)})`
      : '—';
    const netStr = h.net ? `↓ ${fmtRate(h.net.rxBps)} ↑ ${fmtRate(h.net.txBps)}` : '—';
    const loadStr = h.loadAvg ? h.loadAvg.map((v) => v.toFixed(2)).join(', ') : '—';
    lines.push(
      `- ${h.label} [${tag}] (${h.cores ?? '?'}c, up ${fmtUptime(h.uptimeSec)}, load ${loadStr}): ` +
        `CPU ${fmtPct(h.cpuPct)} | RAM ${ramStr} | Disk ${diskStr} | Net ${netStr}`,
    );
    if (h.disk?.disks?.length) {
      for (const d of h.disk.disks) {
        lines.push(
          `    • ${d.mount} (${d.device}): ${fmtPct(d.pct)} — ${fmtBytes(d.usedBytes)} / ${fmtBytes(d.effectiveTotalBytes)}`,
        );
      }
    }
  }
  return lines.join('\n');
}

async function main() {
  const { dataDir } = parseCliArgs(process.argv.slice(2));
  const hostStore = new HostStore(dataDir);
  await hostStore.load();
  const collector = new MetricsCollector(hostStore);

  const server = new McpServer(
    {
      name: 'host-monitor',
      version: '1.1.0',
    },
    {
      capabilities: {
        tools: {},
      },
    },
  );

  server.registerTool(
    'check_host_status',
    {
      title: 'Check Host Status',
      description:
        'Fetch current CPU, memory, disk, network I/O, uptime, and load average for localhost and configured SSH Linux hosts.',
      inputSchema: {
        hostId: z.string().optional().describe('Optional host ID to query.'),
        refreshDisks: z
          .boolean()
          .optional()
          .describe('Force an immediate disk usage refresh.'),
      },
    },
    async (args = {}) => {
      const snapshot = await collector.getSnapshot({
        hostId: args?.hostId,
        ensureSample: true,
        forceDisk: Boolean(args?.refreshDisks),
      });
      return {
        content: [{ type: 'text', text: formatSnapshotText(snapshot) }],
        structuredContent: snapshot,
      };
    },
  );

  server.registerTool(
    'add_ssh_host',
    {
      title: 'Add SSH Host',
      description:
        'Add a remote Linux host (SSH config alias or user@host) to Host Monitor and sample its CPU, memory, disk, and network status.',
      inputSchema: {
        target: z.string().describe('SSH config alias or user@hostname (e.g. "ubuntu@10.0.0.5").'),
        label: z.string().optional().describe('Optional friendly display name.'),
        port: z.number().int().min(1).max(65535).optional().describe('Optional SSH port.'),
      },
    },
    async (args) => {
      const { host } = await hostStore.addSshHost({
        target: args.target,
        label: args.label,
        port: args.port,
        enabled: true,
      });
      await collector.sampleHost(host, { forceDisk: true });
      const snapshot = await collector.getSnapshot({ hostId: host.id, ensureSample: false });
      return {
        content: [{ type: 'text', text: formatSnapshotText(snapshot) }],
        structuredContent: snapshot,
      };
    },
  );

  process.on('SIGINT', () => {
    collector.stopLoop();
    process.exit(0);
  });
  process.on('SIGTERM', () => {
    collector.stopLoop();
    process.exit(0);
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);

  collector.prewarmLocal().catch(() => {});
}

main().catch((err) => {
  process.stderr.write(`[host-monitor] Fatal error: ${err?.stack || err}\n`);
  process.exit(1);
});
