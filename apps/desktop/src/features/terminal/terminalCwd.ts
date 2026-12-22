import { hasUnsafeRemotePathChars, normalizeRemotePath } from '../files/remotePath';

export type TerminalCwdSource = 'osc7' | 'osc9' | 'title';

export interface TerminalCwdSignal {
  readonly path: string;
  readonly source: TerminalCwdSource;
  readonly tildeRelative: boolean;
  readonly seq: number;
}

export const MAX_OSC_CWD_PAYLOAD_CHARS = 4096;

const utf8Encoder = new TextEncoder();
const IPV4_PATTERN = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const OSC_TITLE_CWD_PATTERN = /^([A-Za-z0-9._-]{1,64})@([A-Za-z0-9._-]{1,253}):\s*(~(?:\/.*)?|\/.*)$/;

function stripIpv6Brackets(host: string): string {
  if (host.startsWith('[') && host.endsWith(']')) {
    return host.slice(1, -1);
  }
  return host;
}

function isIpLiteral(host: string): boolean {
  return IPV4_PATTERN.test(host) || host.includes(':');
}

export function matchesAllowedHost(
  candidateHost: string,
  allowedHosts: readonly string[],
  options: { allowEmptyOrLocalhost?: boolean } = {},
): boolean {
  const allowEmptyOrLocalhost = options.allowEmptyOrLocalhost ?? true;
  const cleaned = stripIpv6Brackets(candidateHost.trim()).toLowerCase();
  if (allowEmptyOrLocalhost && (cleaned === '' || cleaned === 'localhost')) {
    return true;
  }
  if (!cleaned) return false;
  const candidateIsIp = isIpLiteral(cleaned);
  const candidateShort = candidateIsIp ? null : cleaned.split('.', 1)[0]!;

  for (const rawAllowed of allowedHosts) {
    const allowed = stripIpv6Brackets(rawAllowed.trim()).toLowerCase();
    if (!allowed) continue;
    if (cleaned === allowed) {
      return true;
    }
    const allowedIsIp = isIpLiteral(allowed);
    if (!candidateIsIp && !allowedIsIp) {
      const allowedShort = allowed.split('.', 1)[0]!;
      if (candidateShort && allowedShort && candidateShort === allowedShort) {
        return true;
      }
    }
  }
  return false;
}

function isWindowsDriveOrUncPath(value: string): boolean {
  return /^\/?[A-Za-z]:(?:[\\/]|$)/.test(value) || value.includes('\\');
}

/**
 * Parses standard OSC 7 payloads (`file://host/path`).
 * Validates scheme, length, host matching, query/fragment absence, URI decoding,
 * Windows drive/UNC rejection, and post-decode control/bidi/NUL rejection.
 */
export function parseOsc7Cwd(data: string, allowedHosts: readonly string[]): string | null {
  if (!data || data.length > MAX_OSC_CWD_PAYLOAD_CHARS || hasUnsafeRemotePathChars(data)) {
    return null;
  }
  if (!/^file:\/\//i.test(data)) {
    return null;
  }
  const rest = data.slice('file://'.length);
  const slashIndex = rest.indexOf('/');
  if (slashIndex === -1) {
    return null;
  }
  const authority = rest.slice(0, slashIndex);
  const rawPath = rest.slice(slashIndex);
  if (rawPath.includes('?') || rawPath.includes('#')) {
    return null;
  }
  if (!matchesAllowedHost(authority, allowedHosts, { allowEmptyOrLocalhost: true })) {
    return null;
  }
  if (isWindowsDriveOrUncPath(rawPath)) {
    return null;
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return null;
  }
  if (isWindowsDriveOrUncPath(decoded)) {
    return null;
  }
  return normalizeRemotePath(decoded);
}

/**
 * Parses Windows Terminal / ConEmu-compatible OSC 9;9 working directory notifications.
 * Returns `{ handled: false, path: null }` for all other OSC 9 subcommands (e.g. `9;4`).
 */
export function parseOsc9Cwd(data: string): { handled: boolean; path: string | null } {
  if (!data.startsWith('9;')) {
    return { handled: false, path: null };
  }
  const raw = data.slice(2);
  if (!raw || raw.length > MAX_OSC_CWD_PAYLOAD_CHARS || isWindowsDriveOrUncPath(raw)) {
    return { handled: true, path: null };
  }
  return { handled: true, path: normalizeRemotePath(raw) };
}

/**
 * Parses standard Linux VPS window titles (`user@host: /path` or `user@host: ~/dir`)
 * emitted by stock Bash/Zsh `PS1` via OSC 0 / OSC 2.
 * Requires strict non-empty host match against the connected host or discovered hostname.
 */
export function parseOscTitleCwd(
  data: string,
  allowedHosts: readonly string[],
): { path: string; tildeRelative: boolean } | null {
  if (!data || data.length > MAX_OSC_CWD_PAYLOAD_CHARS || hasUnsafeRemotePathChars(data)) {
    return null;
  }
  const match = OSC_TITLE_CWD_PATTERN.exec(data);
  if (!match) {
    return null;
  }
  const hostMatch = match[2]!;
  const rawPath = match[3]!;
  if (!matchesAllowedHost(hostMatch, allowedHosts, { allowEmptyOrLocalhost: false })) {
    return null;
  }
  if (rawPath.startsWith('~')) {
    if (rawPath !== '~' && !rawPath.startsWith('~/')) {
      return null;
    }
    if (hasUnsafeRemotePathChars(rawPath)) {
      return null;
    }
    if (utf8Encoder.encode(rawPath).length > MAX_OSC_CWD_PAYLOAD_CHARS) {
      return null;
    }
    return { path: rawPath, tildeRelative: true };
  }
  const normalized = normalizeRemotePath(rawPath);
  if (!normalized) {
    return null;
  }
  return { path: normalized, tildeRelative: false };
}
