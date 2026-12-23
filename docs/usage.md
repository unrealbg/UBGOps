# UBGOps User Guide (`v0.2.0`)

UBGOps is a native, agentless SSH, SFTP, and Linux operations desktop workspace built with Rust and Tauri 2. Nothing is installed on your remote Linux servers—a standard SSH server with an SFTP subsystem is all you need.

---

## 1. Installing & Checking for Updates

Download the latest release from [GitHub Releases](https://github.com/unrealbg/UBGOps/releases/latest):

| Platform | Asset | In-App Updater Support |
| --- | --- | --- |
| Windows (`x86_64`) | `UBGOps_0.2.0_x64-setup.exe` | Check, download, verify, and explicit install |
| Linux (`x86_64`) | `UBGOps_0.2.0_amd64.AppImage` | Check, download, and verify (install manually) |
| macOS (`aarch64`) | `UBGOps.app.tar.gz` | Check, download, and verify (install manually) |

- **Windows:** Run the NSIS installer. The installer is cryptographically verified by the UBGOps Minisign updater signature, **not** Windows Authenticode, so Windows SmartScreen may display an *Unknown publisher* prompt.
- **Linux:** Make the AppImage executable (`chmod +x UBGOps_0.2.0_amd64.AppImage`) and run it.
- **macOS:** Extract `UBGOps.app.tar.gz` and launch the application bundle.
- **Manual updates:** Use the update check button in the top bar. Checking announces a newer release; downloading, cryptographic verification, and (on Windows) installation each require a separate explicit click. Automatic background checks, downloads, installs, and relaunches are intentionally disabled.

> **Note:** Windows ARM64 is not included in the `v0.2.0` artifact set.

---

## 2. Managing Hosts & Authentication

1. Click **+** in the Hosts sidebar to add a host.
2. Enter a display name, hostname, SSH port (default `22`), and username.
3. Choose **Password** or **Private key** authentication:
   - **Private key file import:** Use the native file picker to import an OpenSSH or PEM private key (`<= 64 KiB`). The key bytes are handed directly to the Rust backend in a zeroizing vault grant rather than stored in browser state.
   - **Passphrase:** Provide the passphrase if the imported key is encrypted.
   - Credentials are persisted in your OS keychain / encrypted credential vault (`crates/ubgops-secrets`).
4. **Disconnect before editing:** Editing a saved host requires disconnecting any active session for that host first.

### SSH Endpoint Trust (TOFU)

- **First contact:** When connecting to a new host, UBGOps displays the server's `SHA-256` host-key fingerprint and pauses connection. Compare it against an independently verified fingerprint before clicking to trust and pin it.
- **Changed host key:** If a server later presents a different key, UBGOps **fails closed** and blocks connection with no silent override. Open the host's **Security** section and choose **Review key change** to inspect the stored pin alongside the newly observed key. Only after independently verifying the change should you explicitly replace the local pin and reconnect normally.

---

## 3. Split Workspace & Terminal Ergonomics

Connecting to a host opens the **Overview** or the integrated SFTP + terminal split workspace (**Left SFTP | Right Terminal**):

- **Pane controls:** Drag the split divider to resize panes, toggle visibility for Files, Terminal, or the docked Editor, or maximize any single pane from the toolbar or command palette. Layout preferences persist locally per host/session model.
- **Bundled monospace font:** UBGOps bundles `DejaVu Sans Mono` (Regular and Bold) with full Latin, Cyrillic, and Box Drawing glyph coverage so CLI dashboards and Unicode borders align cleanly across platforms.
- **Multiple PTY tabs:** Open multiple real `xterm-256color` SSH sessions per host, rename tabs, search scrollback locally, and use full-screen terminal programs (`vim`, `htop`, `tmux`, `less`, etc.).
- **Copy, paste & safety guard:**
  - **Select-to-copy:** Selecting text in the terminal can automatically copy to the clipboard (toggleable in the terminal context menu).
  - **Right-click paste:** Right-click pastes clipboard text (toggleable in the context menu).
  - **Multiline paste safety guard:** Pasting text containing newlines triggers a safety confirmation so accidental multi-command pastes do not execute immediately.
  - Use `Shift+Right-Click` or the compact `⋮` toolbar menu to access Copy, Paste, Select all, Clear, Search, **Auto-copy selection**, **Right-click pastes**, and **Syntax highlighting**.

### Terminal Syntax Highlighting (`UX-08`)

UBGOps includes a streaming VT/ANSI-aware terminal syntax highlighter that colors common server output—IPv4/IPv6 addresses, HTTP status codes, JSON keys/values, timestamps, systemd states, and log levels—using foreground-only ANSI resets (`\x1b[39m`) so existing SGR/OSC sequences stay intact.

- Toggle it from the terminal toolbar menu (persisted locally).
- Full-screen / alternate-screen applications (`vim`, `htop`, `less`, `tmux`) automatically pause highlighting while active and resume when exiting back to the normal buffer.

### Follow Terminal Folder (`UX-04`)

When **Follow folder** is enabled on the SFTP toolbar (enabled by default and persisted locally), the SFTP browser automatically navigates to match the active terminal tab's working directory—with zero command injection into your shell.

Supported directory signals (in order of preference):

1. **`OSC 7`** (`file://hostname/path`) — standard across modern shells and terminals.
2. **`OSC 9;9`** — Windows/ConEmu-style working-directory escape sequence.
3. **Linux `OSC 0` / `OSC 2` title fallback** — matches safe `user@hostname: /path` or `user@hostname: ~/path` window titles when the hostname matches the connected SSH host.

To emit standard `OSC 7` in Bash (add to `~/.bashrc`):

```sh
__ubgops_osc7() {
  printf '\033]7;file://%s%s\007' "${HOSTNAME}" "${PWD}"
}
PROMPT_COMMAND="${PROMPT_COMMAND:+${PROMPT_COMMAND}; }__ubgops_osc7"
```

---

## 4. SFTP File Operations

The SFTP workspace browses your account's resolved start directory with colored inline SVG file-type icons, breadcrumbs, sorting, and filtering. All mutations execute through backend-owned one-time plans under [ADR-0005](adr/0005-sftp-file-plans-and-local-grants.md).

- **Upload & Download:**
  - Drag and drop local files or folders directly from your OS file manager into the SFTP pane, or use the toolbar pickers.
  - Bounded recursive folder upload and download create aggregate `TransferJob` entries with file counts and byte progress.
  - Default permissions for new uploaded files/directories are `0644` / `0755`; replacing an existing file preserves its existing POSIX mode.
  - Symlink/reparse-point and case-collision guards prevent unsafe tree traversal.
- **Conflict resolution:** When a destination already exists, review the plan and explicitly choose **Skip**, **Keep both**, or **Replace**.
- **New file / New folder:** Create empty files (`New file`) or directories directly in the current remote path.
- **Rename & Delete:** Renaming and non-recursive deletion always require plan review and explicit confirmation. Directories must be empty to delete; symlinks are unlinked without following their target.
- **Remote properties & non-recursive `chmod` (`UX-09`):**
  1. Right-click a regular file or directory and choose **Properties**.
  2. Use the 3×3 **Owner / Group / Other** (`Read`, `Write`, `Execute`) checkboxes or enter a 3- or 4-digit octal value (`0000`–`0777`). Both stay bidirectionally synchronized.
  3. Inspect the live `current → target` diff preview and click **Apply permissions**.
  4. **Safety guards:** Changes apply to the single target only (non-recursive). Symlinks and entries with special POSIX bits (`setuid`/`setgid`/`sticky`, `0o7000`) are displayed accurately in 12-bit form and fail closed as read-only. Backend `lstat` revalidation confirms the target before applying the change and logs a `file.set_permissions` audit entry.

---

## 5. Detached Monaco Editor & Safe Remote Editing

UBGOps integrates Monaco for inspecting and editing bounded UTF-8 text files (`<= 1 MiB`) without copying raw files to your local disk manually:

- **Double-click** a text file in the SFTP pane to open it in the **detached Monaco window** (singleton secondary editor window bridged safely through Rust IPC).
- Right-click any file to choose:
  - **Edit in detached window** — opens in the standalone editor window.
  - **Edit docked** — opens inside the split workspace beside SFTP and Terminal.
  - **View (Read-only)** — opens for safe inspection without write authority.
- **Saving changes:** Saving produces a one-time reviewed plan with hash verification against the version originally loaded.
- **Diff view:** Compare your local draft against the confirmed remote baseline side-by-side or inline with live change metrics.
- **Session History:** Inspect prior confirmed remote versions and local drafts kept in session memory and restore if needed.
- **Conflict Recovery:** If the remote file changes externally before you save, UBGOps blocks overwriting and launches Conflict Recovery so you can inspect differences, reload, or merge deliberately.

---

## 6. Live Monitoring & Operations Modules

Every sidebar module connects directly to the selected verified SSH session with fixed, read-only (or explicitly bounded) commands—no sudo, no remote agent, and no generic shell IPC.

### Overview & Compact Bottom Monitoring Strip

- **Overview** samples CPU, memory, swap, root disk, disk I/O, and network throughput every 5 seconds while visible, keeping roughly 10 minutes of history in memory.
- **Compact bottom monitoring strip** (available inside the split Terminal + SFTP workspace) displays live CPU, RAM, Swap, network TX/RX rates, mounted filesystems (e.g. `/` and `/srv/data`), uptime, active port connection buckets, logged-in user counts, and 1-minute load average.
  - On minimal or utmp-less systems such as Ubuntu 24.04 where `who` may return empty output, UBGOps falls back to `loginctl` to report active user sessions.

### Services

Lists loaded systemd system services (`systemctl show`) with local filtering and manual Refresh. Four explicitly approved, one-shot bounded actions are available only when observed in an eligible state:

| Action | Required Observed State | Risk |
| --- | --- | --- |
| `reset-failed` | `loaded / failed / failed` | Moderate |
| `try-restart` | `loaded / active / running` | High |
| `reload` | `loaded / active / running` with `CanReload=yes` | High |
| `start` | `loaded / inactive / dead` with `CanStart=yes` | High |

Each action requires reviewing the exact unit and risk notice plus checking an independent confirmation box.

### Network

Provides on-demand, read-only snapshots with local search and manual Refresh:

- **Interfaces & addresses** (`ip -j address show`)
- **Main-table routes & gateway** (`ip -j -4/-6 route show table main`)
- **Listening ports** (TCP/UDP sockets)
- **DNS configuration** (`nameserver`, search domains, options)

### Logs

Shows a bounded, read-only snapshot of up to 10 accessible system journal entries from the current boot using your SSH account's existing permissions. Messages are normalized for inert display and remain strictly in component memory.

### Containers

Lists up to 64 recent Docker containers across all states via the host's local system socket (`/var/run/docker.sock`) using existing account permissions. Read-only; no container lifecycle actions are exposed.

### Security

Displays local SSH endpoint pins and authentication metadata even while offline. When a host key change is blocked, use **Review key change** to compare the previous pin against the observed key and explicitly replace the local pin after independent verification.

---

## 7. Useful Shortcuts & Tips

### Application-Owned Terminal Shortcuts

| Shortcut | Action |
| --- | --- |
| `Ctrl+Shift+C` | Copy current terminal selection |
| `Ctrl+Shift+V` | Paste clipboard text (multiline safety guard applies) |
| `Ctrl+Shift+F` | Open local scrollback search |
| `Ctrl+Shift+K` | Clear visible terminal buffer |
| `Ctrl+Shift+T` | Open a new terminal tab |
| `Ctrl+Shift+W` | Close the active terminal tab |

Standard shell keys (`Ctrl+C`, `Ctrl+D`, `Ctrl+Z`, `Ctrl+L`, `Ctrl+R`, `Tab`, `Esc`, function keys, and `Alt` combinations) pass directly to xterm and the remote application.

### Reload & Refresh Guard

- Accidental WebView reload/navigation shortcuts (`F5`, `Ctrl+R` / `Cmd+R`, `Alt+Left` / `Alt+Right`, browser refresh/back/forward keys) are intercepted so you do not lose active SSH sessions, terminal scrollback, or unsaved editor drafts.
- When focus is inside the **SFTP** pane (outside the terminal, Monaco editor, or text inputs), `F5` and `Ctrl+R` / `Cmd+R` safely refresh the current remote directory listing instead.
- Use `Escape` to close open dialogs, context menus, and the command palette.

---

## Further Reading

- [Architecture Overview](architecture/overview.md)
- [Terminal Architecture](architecture/terminal.md)
- [SFTP Files Architecture](architecture/sftp.md)
- [Remote Text Editor Architecture](architecture/editor.md)
- [Services Architecture](architecture/services.md)
- [Network Architecture](architecture/network.md)
- [Security Policy](../SECURITY.md)
- [Threat Model](security/threat-model.md)
