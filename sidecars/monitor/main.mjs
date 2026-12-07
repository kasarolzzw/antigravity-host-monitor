#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SidecarApp, Response } from 'sidecar_sdk';
import { MetricsCollector } from '../../src/collector.mjs';
import { HostStore } from '../../src/hosts.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const HTML_TEMPLATE = readFileSync(join(__dirname, 'index.html'), 'utf8');
const STYLES_CSS = readFileSync(join(__dirname, 'styles.css'), 'utf8');
const APP_JS = readFileSync(join(__dirname, 'app.js'), 'utf8');

function safeInlineJson(obj) {
  return JSON.stringify(obj)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

async function main() {
  // Share the exact same hosts.json data directory as the host-monitor plugin
  const hostStore = new HostStore();
  await hostStore.load();
  const collector = new MetricsCollector(hostStore);

  // Pre-warm localhost immediately so the first GET / carries live metrics with zero wait
  collector.prewarmLocal().catch(() => {});

  const app = new SidecarApp();

  // Serve single-shot HTML with inlined CSS, JS, and live initial snapshot for instant frame-1 paint
  app.page('/', async () => {
    const snapshot = await collector.getSnapshot({ ensureSample: true });
    const html = HTML_TEMPLATE
      .replace('<!-- __STYLES__ -->', () => `<style>\n${STYLES_CSS}\n</style>`)
      .replace('<!-- __SNAPSHOT__ -->', () => `<script>window.__INITIAL_SNAPSHOT__=${safeInlineJson(snapshot)};</script>`)
      .replace('<!-- __APP_JS__ -->', () => `<script>\n${APP_JS}\n</script>`);
    return new Response(html, {
      contentType: 'text/html; charset=utf-8',
      headers: { 'Cache-Control': 'no-store' },
    });
  });

  // Live poll endpoint (GET bypasses token overhead, returns latest metrics + 3-minute history)
  app.api(
    '/api/snapshot',
    async (data) => {
      const snapshot = await collector.getSnapshot({
        hostId: data?.hostId,
        ensureSample: false,
      });
      return new Response(JSON.stringify(snapshot), {
        contentType: 'application/json; charset=utf-8',
        headers: { 'Cache-Control': 'no-store' },
      });
    },
    'GET',
  );

  // Force refresh (including disks)
  app.api(
    '/api/refresh',
    async (data) => {
      return collector.getSnapshot({
        hostId: data?.hostId,
        ensureSample: true,
        forceDisk: true,
      });
    },
    'POST',
  );

  // Add remote SSH host
  app.api(
    '/api/hosts/add',
    async (data) => {
      const { host } = await hostStore.addSshHost({
        target: data?.target,
        label: data?.label,
        port: data?.port,
        enabled: true,
      });
      await collector.sampleHost(host, { forceDisk: true });
      return collector.getSnapshot({ hostId: host.id, ensureSample: false });
    },
    'POST',
  );

  // Remove SSH host
  app.api(
    '/api/hosts/remove',
    async (data) => {
      const removed = await hostStore.removeHost(data?.hostId);
      if (removed) {
        collector.removeState(removed.id);
        await collector.closeSshMaster(removed);
      }
      return collector.getSnapshot({ ensureSample: false });
    },
    'POST',
  );

  // Enable/disable host
  app.api(
    '/api/hosts/toggle',
    async (data) => {
      const host = await hostStore.toggleHost(data?.hostId, data?.enabled);
      if (host.enabled) {
        await collector.sampleHost(host, { forceDisk: true });
      } else {
        await collector.closeSshMaster(host);
      }
      return collector.getSnapshot({ ensureSample: false });
    },
    'POST',
  );

  process.on('SIGINT', () => {
    collector.stopLoop();
    app.close().finally(() => process.exit(0));
  });
  process.on('SIGTERM', () => {
    collector.stopLoop();
    app.close().finally(() => process.exit(0));
  });

  await app.run();
}

main().catch((err) => {
  process.stderr.write(`[host-monitor sidecar] Fatal error: ${err?.stack || err}\n`);
  process.exit(1);
});
