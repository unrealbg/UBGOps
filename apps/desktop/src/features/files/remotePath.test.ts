import { describe, expect, it } from 'vitest';
import {
  buildRemoteBreadcrumbs,
  MAX_REMOTE_PATH_BYTES,
  normalizeRemotePath,
  parentRemotePath,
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
});
