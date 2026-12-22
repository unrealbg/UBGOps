export type RemoteBreadcrumb = {
  label: string;
  path: string;
};

export const MAX_REMOTE_PATH_BYTES = 4096;

const utf8Encoder = new TextEncoder();

export function hasUnsafeRemotePathChars(value: string): boolean {
  for (const ch of value) {
    const code = ch.codePointAt(0)!;
    if (
      code < 32 ||
      code === 127 ||
      code === 0x061c ||
      code === 0x200e ||
      code === 0x200f ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Lexically normalizes an absolute POSIX remote path: requires leading `/`,
 * enforces UTF-8 byte length <= 4096, rejects NUL/control/bidi characters,
 * collapses repeated `/`, and resolves `.` and `..` without escaping `/`.
 */
export function normalizeRemotePath(raw: string): string | null {
  if (!raw || !raw.startsWith('/')) return null;
  if (hasUnsafeRemotePathChars(raw)) return null;
  if (utf8Encoder.encode(raw).length > MAX_REMOTE_PATH_BYTES) return null;

  const stack: string[] = [];
  for (const segment of raw.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      stack.pop();
      continue;
    }
    stack.push(segment);
  }
  const normalized = stack.length === 0 ? '/' : `/${stack.join('/')}`;
  if (utf8Encoder.encode(normalized).length > MAX_REMOTE_PATH_BYTES) return null;
  return normalized;
}

/**
 * Expands `~` and `~/...` strictly against the session's absolute SFTP rootPath.
 * Rejects `~otheruser` and missing/unsafe home roots.
 */
export function resolveTildeRemotePath(
  raw: string,
  homeRootPath: string | null | undefined,
): string | null {
  if (!raw || hasUnsafeRemotePathChars(raw)) return null;
  if (raw === '~') {
    return homeRootPath ? normalizeRemotePath(homeRootPath) : null;
  }
  if (raw.startsWith('~/')) {
    const base = homeRootPath ? normalizeRemotePath(homeRootPath) : null;
    if (!base) return null;
    const suffix = raw.slice(1);
    const combined = base === '/' ? suffix : `${base}${suffix}`;
    return normalizeRemotePath(combined);
  }
  if (raw.startsWith('~')) {
    return null;
  }
  return normalizeRemotePath(raw);
}

/** Computes the parent remote POSIX path, mirroring crates/ubgops-sftp/src/path.rs::parent_remote. */
export function parentRemotePath(path: string): string | null {
  if (!path || path === '/') return null;
  const trimmed = path.replace(/\/+$/, '');
  if (!trimmed) return null;
  const slashIndex = trimmed.lastIndexOf('/');
  if (slashIndex === -1) return '.';
  if (slashIndex === 0) return '/';
  return trimmed.slice(0, slashIndex);
}

/** Splits a remote POSIX path into interactive ancestor segments without decoding or normalizing symlinks. */
export function buildRemoteBreadcrumbs(path: string): RemoteBreadcrumb[] {
  if (!path) return [];
  if (path.startsWith('/')) {
    const trimmed = path.replace(/\/+$/, '');
    if (!trimmed) {
      return [{ label: '/', path: '/' }];
    }
    const crumbs: RemoteBreadcrumb[] = [{ label: '/', path: '/' }];
    let accumulated = '';
    for (const segment of trimmed.slice(1).split('/')) {
      if (!segment) continue;
      accumulated = `${accumulated}/${segment}`;
      crumbs.push({ label: segment, path: accumulated });
    }
    return crumbs;
  }

  const trimmed = path.replace(/\/+$/, '');
  if (!trimmed) return [];
  const crumbs: RemoteBreadcrumb[] = [];
  let accumulated = '';
  for (const segment of trimmed.split('/')) {
    if (!segment) continue;
    accumulated = accumulated ? `${accumulated}/${segment}` : segment;
    crumbs.push({ label: segment, path: accumulated });
  }
  return crumbs;
}

/** Formats POSIX permissions as both symbolic rwx and 4-digit octal, e.g. `rwxr-xr-x (0755)`. */
export function formatRemotePermissions(raw: string | null | undefined): string {
  if (!raw) return 'Unknown';
  const trimmed = raw.trim();
  if (!trimmed) return 'Unknown';

  if (/^[-dlcbps?]([r-][w-][xsStT-]){3}$/.test(trimmed) || /^([r-][w-][xsStT-]){3}$/.test(trimmed)) {
    const rwx = trimmed.length === 10 ? trimmed.slice(1) : trimmed;
    let special = 0;
    const digit = (offset: number, specialChar: 's' | 't', specialBit: number): number => {
      const r = rwx[offset] === 'r' ? 4 : 0;
      const w = rwx[offset + 1] === 'w' ? 2 : 0;
      const xChar = rwx[offset + 2]!;
      const x = xChar === 'x' || xChar === 's' || xChar === 't' ? 1 : 0;
      if (xChar === specialChar || xChar === specialChar.toUpperCase()) {
        special |= specialBit;
      }
      return r + w + x;
    };
    const u = digit(0, 's', 4);
    const g = digit(3, 's', 2);
    const o = digit(6, 't', 1);
    return `${rwx} (${special}${u}${g}${o})`;
  }

  if (/^(?:0o)?[0-7]{3,6}$/.test(trimmed)) {
    const mode = Number.parseInt(trimmed.replace(/^0o/, ''), 8) & 0o7777;
    const triplet = (bits: number, specialSet: boolean, specialChar: 's' | 't'): string => {
      const r = bits & 4 ? 'r' : '-';
      const w = bits & 2 ? 'w' : '-';
      const hasX = (bits & 1) !== 0;
      const x = specialSet ? (hasX ? specialChar : specialChar.toUpperCase()) : hasX ? 'x' : '-';
      return `${r}${w}${x}`;
    };
    const rwx =
      triplet((mode >> 6) & 7, (mode & 0o4000) !== 0, 's') +
      triplet((mode >> 3) & 7, (mode & 0o2000) !== 0, 's') +
      triplet(mode & 7, (mode & 0o1000) !== 0, 't');
    return `${rwx} (${mode.toString(8).padStart(4, '0')})`;
  }

  return trimmed;
}

export interface ParsedRemotePermissionsMode {
  readonly mode: number;
  readonly hasSpecialBits: boolean;
}

/**
 * Parses POSIX permission metadata (symbolic `rwxr-xr-x` / `-rwsr-xr-x` with optional
 * trailing ACL marker `+`/`.`/`@`, or octal `0644` / `100644` / `0o0644`).
 * Returns `null` when metadata is missing or unrecognized.
 */
export function parseRemotePermissionsMode(
  raw: string | null | undefined,
): ParsedRemotePermissionsMode | null {
  if (!raw) return null;
  const trimmed = raw.trim().replace(/[+.@]$/, '');
  if (!trimmed) return null;

  if (/^[-dlcbps?]([r-][w-][xsStT-]){3}$/.test(trimmed) || /^([r-][w-][xsStT-]){3}$/.test(trimmed)) {
    const rwx = trimmed.length === 10 ? trimmed.slice(1) : trimmed;
    let special = 0;
    const digit = (offset: number, specialChar: 's' | 't', specialBit: number): number => {
      const r = rwx[offset] === 'r' ? 4 : 0;
      const w = rwx[offset + 1] === 'w' ? 2 : 0;
      const xChar = rwx[offset + 2]!;
      const x = xChar === 'x' || xChar === 's' || xChar === 't' ? 1 : 0;
      if (xChar === specialChar || xChar === specialChar.toUpperCase()) {
        special |= specialBit;
      }
      return r + w + x;
    };
    const u = digit(0, 's', 4);
    const g = digit(3, 's', 2);
    const o = digit(6, 't', 1);
    return {
      mode: (special << 9) | (u << 6) | (g << 3) | o,
      hasSpecialBits: special !== 0,
    };
  }

  if (/^(?:0o)?[0-7]{3,6}$/.test(trimmed)) {
    const rawBits = Number.parseInt(trimmed.replace(/^0o/, ''), 8) & 0o7777;
    return {
      mode: rawBits,
      hasSpecialBits: (rawBits & 0o7000) !== 0,
    };
  }

  return null;
}

/** Formats standard POSIX permission bits (`0o0000..=0o0777`) as `rwxr-xr-x (0755)`. */
export function formatOctalMode(mode: number): string {
  const masked = mode & 0o0777;
  const triplet = (bits: number): string =>
    `${bits & 4 ? 'r' : '-'}${bits & 2 ? 'w' : '-'}${bits & 1 ? 'x' : '-'}`;
  const rwx = triplet((masked >> 6) & 7) + triplet((masked >> 3) & 7) + triplet(masked & 7);
  return `${rwx} (${masked.toString(8).padStart(4, '0')})`;
}

/** Validates user-entered octal permissions (`000`–`777` or `0000`–`0777`). */
export function parseUserOctalModeInput(
  raw: string,
): { ok: true; mode: number } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!/^[0-7]{3,4}$/.test(trimmed)) {
    return { ok: false, error: 'Enter 3 or 4 octal digits (e.g. 0644 or 755).' };
  }
  const value = Number.parseInt(trimmed, 8);
  if (value > 0o0777) {
    return {
      ok: false,
      error: 'Special bits (setuid, setgid, sticky) are not allowed. Use 0000–0777.',
    };
  }
  return { ok: true, mode: value };
}
