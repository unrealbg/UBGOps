import { describe, expect, it } from 'vitest';
import {
  buildRemoteBreadcrumbs,
  formatOctalMode,
  formatRemotePermissions,
  MAX_REMOTE_PATH_BYTES,
  normalizeRemotePath,
  parentRemotePath,
  parseRemotePermissionsMode,
  parseUserOctalModeInput,
  resolveTildeRemotePath,
} from './remotePath';

describe('remotePath helpers', () => {
  it('computes parent POSIX remote paths consistently with backend rules', () => {
    expect(parentRemotePath('')).toBeNull();
    expect(parentRemotePath('/')).toBeNull();
    expect(parentRemotePath('///')).toBeNull();
    expect(parentRemotePath('/home')).toBe('/');
    expect(parentRemotePath('/home/test')).toBe('/home');
    expect(parentRemotePath('/home/test/')).toBe('/home');
    expect(parentRemotePath('/symlink target/child name')).toBe('/symlink target');
    expect(parentRemotePath('relative')).toBe('.');
  });

  it('builds literal ancestor breadcrumbs preserving spaces, Unicode, and special characters', () => {
    expect(buildRemoteBreadcrumbs('/')).toEqual([{ label: '/', path: '/' }]);
    expect(buildRemoteBreadcrumbs('/home/test')).toEqual([
      { label: '/', path: '/' },
      { label: 'home', path: '/home' },
      { label: 'test', path: '/home/test' },
    ]);
    expect(buildRemoteBreadcrumbs('/var/dir with spaces/café#1?x=1%20/release/')).toEqual([
      { label: '/', path: '/' },
      { label: 'var', path: '/var' },
      { label: 'dir with spaces', path: '/var/dir with spaces' },
      { label: 'café#1?x=1%20', path: '/var/dir with spaces/café#1?x=1%20' },
      { label: 'release', path: '/var/dir with spaces/café#1?x=1%20/release' },
    ]);
  });

  it('normalizes valid absolute POSIX paths and resolves dot segments without escaping root', () => {
    expect(normalizeRemotePath('/')).toBe('/');
    expect(normalizeRemotePath('///')).toBe('/');
    expect(normalizeRemotePath('/var/log//nginx/')).toBe('/var/log/nginx');
    expect(normalizeRemotePath('/srv/./app/../logs')).toBe('/srv/logs');
    expect(normalizeRemotePath('/../../../etc')).toBe('/etc');
    expect(normalizeRemotePath('/srv/проекти/данни')).toBe('/srv/проекти/данни');
    expect(normalizeRemotePath('/srv/dir with spaces')).toBe('/srv/dir with spaces');
  });

  it('rejects relative, empty, unsafe, and oversized remote paths', () => {
    expect(normalizeRemotePath('')).toBeNull();
    expect(normalizeRemotePath('relative/path')).toBeNull();
    expect(normalizeRemotePath('/srv/bad\0path')).toBeNull();
    expect(normalizeRemotePath('/srv/bad\npath')).toBeNull();
    expect(normalizeRemotePath('/srv/bad\u202epath')).toBeNull();
    expect(normalizeRemotePath('/srv/' + 'a'.repeat(MAX_REMOTE_PATH_BYTES))).toBeNull();
    // Multibyte UTF-8 length check (> 4096 bytes even if < 4096 UTF-16 code units)
    expect(normalizeRemotePath('/' + 'д'.repeat(2050))).toBeNull();
  });

  it('expands tilde strictly against session rootPath and rejects ~otheruser', () => {
    expect(resolveTildeRemotePath('~', '/home/test')).toBe('/home/test');
    expect(resolveTildeRemotePath('~/projects/../logs', '/home/test')).toBe('/home/test/logs');
    expect(resolveTildeRemotePath('~/sub', '/')).toBe('/sub');
    expect(resolveTildeRemotePath('~', null)).toBeNull();
    expect(resolveTildeRemotePath('~/sub', undefined)).toBeNull();
    expect(resolveTildeRemotePath('~other/dir', '/home/test')).toBeNull();
    expect(resolveTildeRemotePath('~other', '/home/test')).toBeNull();
    expect(resolveTildeRemotePath('/var/log', null)).toBe('/var/log');
    expect(resolveTildeRemotePath('~/bad\0dir', '/home/test')).toBeNull();
  });

  it('parses POSIX symbolic and octal permission modes and detects special bits', () => {
    expect(parseRemotePermissionsMode('-rw-r--r--')).toEqual({ mode: 0o644, hasSpecialBits: false });
    expect(parseRemotePermissionsMode('drwxr-xr-x+')).toEqual({ mode: 0o755, hasSpecialBits: false });
    expect(parseRemotePermissionsMode('rw-r-----')).toEqual({ mode: 0o640, hasSpecialBits: false });
    expect(parseRemotePermissionsMode('100644')).toEqual({ mode: 0o644, hasSpecialBits: false });
    expect(parseRemotePermissionsMode('0o0755')).toEqual({ mode: 0o755, hasSpecialBits: false });
    expect(parseRemotePermissionsMode('0750')).toEqual({ mode: 0o750, hasSpecialBits: false });
    expect(parseRemotePermissionsMode('-rwsr-xr-x')).toEqual({ mode: 0o4755, hasSpecialBits: true });
    expect(parseRemotePermissionsMode('rwsr-xr-x')).toEqual({ mode: 0o4755, hasSpecialBits: true });
    expect(parseRemotePermissionsMode('rwSr--r--')).toEqual({ mode: 0o4644, hasSpecialBits: true });
    expect(parseRemotePermissionsMode('rwxr-sr-x')).toEqual({ mode: 0o2755, hasSpecialBits: true });
    expect(parseRemotePermissionsMode('-rw-r-Sr--')).toEqual({ mode: 0o2644, hasSpecialBits: true });
    expect(parseRemotePermissionsMode('rwxr-xr-t')).toEqual({ mode: 0o1755, hasSpecialBits: true });
    expect(parseRemotePermissionsMode('rw-r--r-T')).toEqual({ mode: 0o1644, hasSpecialBits: true });
    expect(parseRemotePermissionsMode('rwsrwsrwt')).toEqual({ mode: 0o7777, hasSpecialBits: true });
    expect(parseRemotePermissionsMode('drwxrwxrwt')).toEqual({ mode: 0o1777, hasSpecialBits: true });
    expect(parseRemotePermissionsMode('drwxrwxr-T')).toEqual({ mode: 0o1774, hasSpecialBits: true });
    expect(parseRemotePermissionsMode('4755')).toEqual({ mode: 0o4755, hasSpecialBits: true });
    expect(parseRemotePermissionsMode('041777')).toEqual({ mode: 0o1777, hasSpecialBits: true });
    expect(parseRemotePermissionsMode(null)).toBeNull();
    expect(parseRemotePermissionsMode('')).toBeNull();
    expect(parseRemotePermissionsMode('invalid')).toBeNull();
  });

  it('formats symbolic permissions including all 12 POSIX bits', () => {
    expect(formatRemotePermissions('rwsr-xr-x')).toBe('rwsr-xr-x (4755)');
    expect(formatRemotePermissions('rwSr--r--')).toBe('rwSr--r-- (4644)');
    expect(formatRemotePermissions('rwxr-sr-x')).toBe('rwxr-sr-x (2755)');
    expect(formatRemotePermissions('rw-r-Sr--')).toBe('rw-r-Sr-- (2644)');
    expect(formatRemotePermissions('rwxr-xr-t')).toBe('rwxr-xr-t (1755)');
    expect(formatRemotePermissions('rw-r--r-T')).toBe('rw-r--r-T (1644)');
    expect(formatRemotePermissions('rwsrwsrwt')).toBe('rwsrwsrwt (7777)');
    expect(formatRemotePermissions('rwxr-xr-x')).toBe('rwxr-xr-x (0755)');
  });

  it('formats standard octal modes and validates user octal input', () => {
    expect(formatOctalMode(0o644)).toBe('rw-r--r-- (0644)');
    expect(formatOctalMode(0o755)).toBe('rwxr-xr-x (0755)');
    expect(formatOctalMode(0o000)).toBe('--------- (0000)');
    expect(parseUserOctalModeInput('0644')).toEqual({ ok: true, mode: 0o644 });
    expect(parseUserOctalModeInput('755')).toEqual({ ok: true, mode: 0o755 });
    expect(parseUserOctalModeInput(' 0600 ')).toEqual({ ok: true, mode: 0o600 });
    expect(parseUserOctalModeInput('0888').ok).toBe(false);
    expect(parseUserOctalModeInput('abc').ok).toBe(false);
    expect(parseUserOctalModeInput('64').ok).toBe(false);
    expect(parseUserOctalModeInput('4755')).toEqual({
      ok: false,
      error: 'Special bits (setuid, setgid, sticky) are not allowed. Use 0000–0777.',
    });
    expect(parseUserOctalModeInput('1777').ok).toBe(false);
  });
});
