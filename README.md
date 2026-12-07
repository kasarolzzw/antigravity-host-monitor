# Host Monitor for Antigravity

A lightweight **Sidecar Web UI + MCP** plugin for [Antigravity](https://antigravity.google), inspired by Paseo's `host-monitor`.

Monitor real-time **CPU, memory, disk, network I/O, uptime, and load average** on **localhost** by default (Linux, macOS, and basic Windows support), with optional **multi-host SSH monitoring** for remote Linux machines — zero external daemon required on remote servers and zero `npm install` needed to run.

## Features

- **Instant Side Pane UI (Sidecar Web UI)**: Renders directly through Antigravity's local sidecar gateway (`SIDECAR_UI_ENTRYPOINT_AUX_PANE`) with inline CSS/JS and pre-warmed initial metrics (~40 KiB total, zero external network requests).
- **Single-Host Compact Mode by Default**: Monitors localhost out of the box with a clean Paseo-style telemetry strip, 3-minute SVG sparklines (90 samples @ 2s), load average, uptime, and per-disk breakdown.
- **Optional Remote SSH Linux Hosts**: Click **+ SSH** to add hosts manually (`user@host` or `~/.ssh/config` aliases, auto-discovered for one-click add). Uses OpenSSH `ControlMaster` connection multiplexing (`BatchMode=yes`) for low-overhead polling, and automatically pauses background polling 20 seconds after the panel closes.
- **Accurate Metrics & Thresholds**:
  - Yellow warning at `>= 70%`, red critical at `>= 90%`; `< 10%` shows one decimal place.
  - Linux reads `/proc/stat` (`iowait` as idle, `steal` as busy), `/proc/meminfo` (`MemAvailable`), deduplicated local block/ZFS filesystems (`df` convention), and `/proc/net/dev` (excluding `lo`, `veth`, `docker`, `br-*`, etc.).
  - macOS reads `vm_stat` (App + Wired + Compressor), `df`, `netstat`, and `os.cpus()`.
- **Headless Chat Tools**: Includes `check_host_status` and `add_ssh_host` MCP tools so you can also ask the agent about host resources directly in chat.
- **Theme-Aware**: Automatically follows Antigravity's Light and Dark theme variables.

## Installation

### Via Antigravity CLI

```bash
agy plugin install https://github.com/kasarolzzw/antigravity-host-monitor
```

### Enable & Open the Side Pane

1. Open **Customizations → Installed → Host Monitor** in the Antigravity App and enable the **Host Monitor** sidecar.
2. Open **Host Monitor** from the Overview panel's **Plugins** row (or the side pane **+** menu).
3. Right-click the tab and choose **Pin Tab** to keep it visible alongside your conversations.

## Requirements

- **Node.js 20+**
- For optional remote SSH Linux monitoring: passwordless SSH key auth (`ssh <target>` working with `BatchMode=yes`).

## Development

The runtime MCP server is pre-bundled into `scripts/server.mjs` with zero runtime dependencies, and `sidecars/monitor/` uses only Node.js built-ins plus Antigravity's built-in `sidecar_sdk`.

If you modify `src/server.mjs`, `src/collector.mjs`, or `src/hosts.mjs`, rebuild the standalone MCP bundle and validate:

```bash
npm install
npm run build:server
agy plugin validate --strict .
```

## License

[MIT](LICENSE)
