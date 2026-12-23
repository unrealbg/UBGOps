# Security Policy

## Supported Versions

Only the latest published minor release line receives security fixes and signed updater builds.

| Version | Supported |
| --- | --- |
| `0.2.x` | Yes |
| `< 0.2.0` | No |

## Reporting a Vulnerability

Please **do not** report security vulnerabilities through public GitHub issues.

Report suspected vulnerabilities privately using [GitHub Security Advisories](https://github.com/unrealbg/UBGOps/security/advisories/new) on `unrealbg/UBGOps`.

When submitting a report, please include:

- The affected UBGOps version, operating system, and architecture.
- A clear description of the issue and its security impact.
- Minimal reproduction steps or a proof of concept (with any real hostnames, keys, tokens, or personal paths redacted).

You can expect an acknowledgment through the private advisory thread, followed by triage and coordinated remediation guidance once verified.

## Security Model & Core Invariants

UBGOps is designed as a native, agentless SSH/SFTP desktop control plane with explicit fail-closed boundaries:

- **Memory safety policy:** The Rust workspace enforces `unsafe_code = "forbid"` in `Cargo.toml`.
- **Agentless & zero-sudo SSH:** No remote daemon, agent installation, sudo escalation, or package installation is performed or requested on target hosts.
- **Credential storage:** Passwords, private keys, and passphrases are stored via the OS keychain and encrypted credential vault (`crates/ubgops-secrets`). Native SSH private key import uses a bounded (`<= 64 KiB`) zeroizing vault handoff rather than passing raw key files through browser JavaScript.
- **Strict Tauri v2 boundaries:** Window capabilities (`main` and `editor`) are strictly partitioned, the WebView enforces a restrictive CSP with `freezePrototype: true`, and there is no generic remote command execution IPC.
- **SSH endpoint trust (TOFU):** First-contact SSH host keys require explicit fingerprint verification and pinning. Changed host keys fail closed and are blocked from silent override; replacing a pin requires an explicit **Review key change** plan in Security followed by a fresh reconnect.
- **Fail-closed SFTP & file operations (ADR-0005):** Uploads, downloads, bounded recursive folder transfers, edits, renames, deletes, and non-recursive `chmod` (`0000..=0777`) operate under backend-owned one-time plans with symlink/reparse, case-collision, and special-bit (`0o7000`) guards.
- **Audited operations:** Reviewed mutations classify risk explicitly and record metadata-only local audit records (`crates/ubgops-audit`) without storing secrets or raw remote file payloads.
- **Signed updater verification:** Release artifacts and `latest.json` metadata are verified against the repository's Minisign updater public key (`docs/release/keys/ubgops-updater.pub`) with downgrades and insecure transport disabled. Windows installers are authenticated by the UBGOps updater signature rather than Windows Authenticode.

## Additional Documentation

- [Threat Model](docs/security/threat-model.md)
- [SSH Endpoint Trust Architecture](docs/architecture/security.md)
- [Release Integrity Foundation](docs/release/release-integrity.md)
- [Signed Updater Artifacts](docs/release/signed-updater-artifacts.md)
- [ADR-0005: SFTP File Plans and Local Grants](docs/adr/0005-sftp-file-plans-and-local-grants.md)
