<p align="center">
  <img src="apps/desktop/public/ubgops.svg" alt="UBGOps logo" width="64" height="64" />
</p>

<h1 align="center">UBGOps</h1>

<p align="center">
  A native, agentless SSH, SFTP, and Linux operations workspace built with Rust and Tauri 2.
</p>

<p align="center">
  <a href="https://github.com/unrealbg/UBGOps/releases/latest">
    <img src="https://img.shields.io/github/v/release/unrealbg/UBGOps" alt="Release v0.2.0" />
  </a>
  <a href="https://github.com/unrealbg/UBGOps/actions/workflows/ci.yml">
    <img src="https://github.com/unrealbg/UBGOps/actions/workflows/ci.yml/badge.svg" alt="Quality CI" />
  </a>
  <a href="LICENSE">
    <img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="License: MIT" />
  </a>
  <img src="https://img.shields.io/badge/built%20with-Rust%20%2B%20Tauri%202-0ea5e9.svg" alt="Rust + Tauri 2" />
</p>

![UBGOps split SSH and SFTP workspace](docs/assets/workspace-split.png)

UBGOps installs **no remote agent** on your servers. A standard SSH server with an SFTP subsystem, a Linux user account, and ordinary system utilities are enough—no sudo or package installation is requested.

---

## Key Features (`v0.2.0`)

### Workspace & Terminal
- **MobaXterm-style split layout:** Default `Left SFTP | Right Terminal` workspace with resizable/maximizable panes, local layout persistence, and a browser reload/navigation guard (`F5` refreshes SFTP outside the terminal/editor).
- **Real `xterm-256color` SSH PTYs:** Multi-tab sessions, bundled full-glyph `DejaVu Sans Mono` (Latin, Cyrillic, and Box Drawing), local scrollback search, select-to-copy, right-click paste, and a multiline paste safety guard.
- **Streaming terminal syntax highlighting (`UX-08`):** VT/ANSI-aware highlighter with foreground-only `\x1b[39m` resets, split UTF-8 carryover, and automatic pause inside alternate-screen apps (`vim`, `htop`, `less`, `tmux`).
- **Follow terminal folder (`UX-04`):** Zero-injection SFTP directory sync driven by standard `OSC 7` / `OSC 9;9` sequences with a safe hostname-matched Linux `OSC 0` / `OSC 2` fallback.

### SFTP & Remote Editing
- **Native SSH key import:** Bounded (`<= 64 KiB`) OpenSSH/PEM private key import via native picker with zeroizing Rust vault handoff.
- **Safe transfers & drag-and-drop:** OS drag-and-drop and picker-based upload/download for files and bounded recursive folders (`0644` / `0755` defaults, preserved mode on replace, aggregate `TransferJob` progress, symlink/reparse/case-collision guards under ADR-0005), plus explicit `Skip`, `Keep both`, or `Replace` conflict resolution.
- **Remote file management:** Empty `New file` creation, folder creation, rename, non-recursive delete, and colored inline SVG file-type icons—all executed under backend-owned one-time plans.
- **Non-recursive SFTP `chmod` (`UX-09`):** Single-target POSIX permission editor (`0000..=0777`) inside **Remote properties** with bidirectional 3×3 checkboxes, octal input, live `current → target` diff preview, 12-bit special-bit display, fail-closed symlink and `0o7000` guards, repeated `lstat` checks, and `file.set_permissions` auditing.
- **Detached & docked Monaco editor:** Double-click a remote text file to open the singleton detached editor window (or choose docked / read-only), with Diff view, Session History, and Conflict Recovery for stale edits.

### Live Monitoring & Operations Modules
- **Expanded bottom monitoring strip & Overview:** 5-second read-only sampling for CPU, memory, swap, root and mounted filesystems (e.g. `/`, `/srv/data`), disk I/O, network TX/RX, active port connections, and logged-in user counts with a `loginctl` fallback on utmp-less Ubuntu 24.04.
- **Services:** On-demand snapshot of loaded systemd system services plus **four** explicitly approved, one-shot bounded operations: `reset-failed` (Moderate), `try-restart` (High), `reload` (High), and `start` (High).
- **Network:** On-demand, read-only snapshots of interfaces/addresses, main-table IPv4/IPv6 routes & gateway, listening TCP/UDP ports, and DNS configuration.
- **Logs:** Bounded, read-only snapshot of up to 10 accessible system journal entries from the current boot, normalized for inert display in component memory.
- **Containers:** Read-only inventory of up to 64 recent containers via `/var/run/docker.sock` using existing account permissions.
- **Security:** Offline-visible local SSH endpoint pins and authentication metadata, strict TOFU verification, and guided **Review key change** pin rotation for blocked changed-key handshakes.

---

## Screenshots

| SFTP Remote Properties & `chmod` (`0644 → 0755`) | Live Monitoring & Telemetry |
| --- | --- |
| ![SFTP Remote properties chmod editor](docs/assets/sftp-chmod.png) | ![Live monitoring telemetry cards with terminal](docs/assets/host-overview.png) |

| Docked Remote Monaco Editor (3-Pane Workspace) |
| --- |
| ![Docked remote Monaco editor on gateway.conf](docs/assets/remote-editor.png) |

*All screenshots are captured from the sanitized dev-only UI fixture harness (`apps/desktop/src/test/visual.tsx`) using synthetic RFC 2606/5737 data.*

---

## Download & Install (`v0.2.0`)

Download prebuilt binaries from the [latest GitHub Release (`v0.2.0`)](https://github.com/unrealbg/UBGOps/releases/latest):

| Platform | Release Asset | In-App Updater Support |
| --- | --- | --- |
| Windows (`x86_64`) | [`UBGOps_0.2.0_x64-setup.exe`](https://github.com/unrealbg/UBGOps/releases/download/v0.2.0/UBGOps_0.2.0_x64-setup.exe) (`.sig`) | Check, download, verify, and explicit install |
| Linux (`x86_64`) | [`UBGOps_0.2.0_amd64.AppImage`](https://github.com/unrealbg/UBGOps/releases/download/v0.2.0/UBGOps_0.2.0_amd64.AppImage) (`.sig`) | Check, download, and verify (no in-app install) |
| macOS (`aarch64`) | [`UBGOps.app.tar.gz`](https://github.com/unrealbg/UBGOps/releases/download/v0.2.0/UBGOps.app.tar.gz) (`.sig`) | Check, download, and verify (no in-app install) |

- Windows ARM64 is not included in the `v0.2.0` artifact set.
- Automatic checking, downloading, installation, restart, and relaunch remain disabled; updates are triggered manually from the top bar.
- The Windows installer is authenticated by the UBGOps Minisign updater signature (`docs/release/keys/ubgops-updater.pub`), **not** Windows Authenticode. Windows SmartScreen may display an *Unknown publisher* prompt.

---

## Quick Start & Usage

1. **Install** the release binary for your platform (or [build from source](#build-from-source--verify)).
2. **Add a host** with password or private-key authentication (native key file import stores secrets in your OS keychain / encrypted vault).
3. **Connect & verify** the first-contact `SHA-256` SSH host-key fingerprint before explicitly pinning it.
4. **Operate** in the split SFTP + Terminal workspace, double-click text files to edit in Monaco, or inspect **Overview**, **Services**, **Network**, **Logs**, **Containers**, and **Security**.

Read the full manual in the **[UBGOps User Guide (`docs/usage.md`)](docs/usage.md)**.

---

## Security & Architecture

UBGOps enforces strict desktop and SSH safety boundaries:

- **Workspace-wide `#![forbid(unsafe_code)]`** in Rust (`Cargo.toml`).
- **No remote agent, no sudo, no generic command IPC:** Only explicit fixed commands and dedicated PTY/SFTP protocols are exposed to the UI.
- **Credential protection:** OS keychain and encrypted credential vault (`crates/ubgops-secrets`) with bounded zeroizing key-file import.
- **Strict Tauri 2 isolation:** Partitioned `main` and `editor` window capabilities, restrictive CSP, and `freezePrototype: true`.
- **Plan-reviewed mutations & local audit trail:** Risk-classified one-shot plans and metadata-only durable audit logs (`crates/ubgops-audit`).

See [SECURITY.md](SECURITY.md), [Threat Model](docs/security/threat-model.md), [Architecture Overview](docs/architecture/overview.md), and [ADRs](docs/adr/0001-workspace-and-boundaries.md).

---

## Build from Source & Verify

### Prerequisites

- **Node.js `24.15+`**
- **Rust `1.98.1`**
- Platform-specific [Tauri 2 prerequisites](https://v2.tauri.app/start/prerequisites/)

```sh
npm ci
npm run tauri -- dev
```

`npm run dev` opens the frontend in a browser for UI development; it intentionally reports that desktop SSH access is unavailable without simulating connections.

### Workspace

| Path | Responsibility |
| --- | --- |
| `apps/desktop` | React UI, Monaco editor shell, and thin Tauri 2 command adapter |
| `crates/ubgops-model` | Validated domain types and IPC models |
| `crates/ubgops-core` | Host repository, provider composition, session orchestration |
| `crates/ubgops-ssh` | SSH authentication, host-key verification, bounded sessions |
| `crates/ubgops-terminal` | Typed PTY ownership, lifecycle, buffering, and teardown |
| `crates/ubgops-sftp` | SFTP v3 provider, typed file plans, paths, chmod, and bounded transfers |
| `crates/ubgops-secrets` | OS keychain abstraction and encrypted credential vault |
| `crates/ubgops-discovery` | Independent probes, parsers, and host capabilities |
| `crates/ubgops-operations` | Read-only command allowlist, planning, and policy |
| `crates/ubgops-remote-operations` | Bounded, plan-reviewed systemd service mutations and authority checks |
| `crates/ubgops-audit` | Safe event schema, durable append, and rotation |
| `packages/protocol` | TypeScript declarations generated from Rust |
| `packages/ui` | Design tokens, primitives, and icons |

### Verify

These commands mirror the repository's [Quality CI](.github/workflows/ci.yml):

```sh
npm run release:verify
npm run test:release
npm run test:remote-operations-source
npm run test:hygiene
npm run typecheck
npm run lint
npm test
npm run build
cargo fmt --all --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
cargo run -p ubgops-core --example export_protocol --locked -- --check
npm run tauri -- build --no-bundle
```

For setup details, local loopback SSH tests, and release integrity verification, see [setup and tests](docs/development/setup.md), [release integrity](docs/release/release-integrity.md), and [production updater release runbook](docs/release/production-updater-release.md).

---

## License

Licensed under the [MIT License](LICENSE).
