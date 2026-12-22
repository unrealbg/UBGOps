import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import {
  FileTypeIcon,
  classifyRemoteFileIcon,
  hasArchiveExtension,
  hasBinaryExtension,
  isExecutablePermissions,
} from './FileTypeIcon';

describe('FileTypeIcon', () => {
  it('classifies folders, symlinks, and special entries distinctly', () => {
    expect(
      classifyRemoteFileIcon({ kind: 'directory', name: 'etc', path: '/etc', permissions: '0755' }).category,
    ).toBe('folder');
    expect(
      classifyRemoteFileIcon({ kind: 'symlink', name: 'latest', path: '/var/latest', permissions: '0777' }).category,
    ).toBe('symlink');
    expect(
      classifyRemoteFileIcon({ kind: 'other', name: 'sock', path: '/run/sock', permissions: '0755' }).category,
    ).toBe('other');
  });

  it('classifies languages, config files, scripts, logs, and text files via detectRemoteFileLanguage', () => {
    const cases: Array<[string, string, string | null, string]> = [
      ['notes.txt', '/srv/notes.txt', '0644', 'text'],
      ['app.log', '/var/log/app.log', '0644', 'log'],
      ['README.md', '/repo/README.md', '0644', 'markdown'],
      ['deploy.sh', '/opt/deploy.sh', '0755', 'shell'],
      ['script.py', '/opt/script.py', '0755', 'python'],
      ['main.c', '/src/main.c', '0644', 'c'],
      ['header.h', '/src/header.h', '0644', 'c'],
      ['engine.cpp', '/src/engine.cpp', '0644', 'cpp'],
      ['Program.cs', '/src/Program.cs', '0644', 'csharp'],
      ['lib.rs', '/src/lib.rs', '0644', 'rust'],
      ['index.js', '/src/index.js', '0644', 'javascript'],
      ['app.ts', '/src/app.ts', '0644', 'typescript'],
      ['settings.json', '/etc/app/settings.json', '0644', 'config'],
      ['docker-compose.yaml', '/opt/docker-compose.yaml', '0644', 'config'],
      ['Cargo.toml', '/repo/Cargo.toml', '0644', 'config'],
      ['nginx.conf', '/etc/nginx/nginx.conf', '0644', 'config'],
      ['.env', '/opt/app/.env', '0600', 'config'],
      ['Dockerfile', '/opt/app/Dockerfile', '0644', 'dockerfile'],
      ['worker.service', '/etc/systemd/system/worker.service', '0644', 'systemd'],
      ['backup.tar.gz', '/var/backups/backup.tar.gz', '0644', 'archive'],
      ['bundle.zip', '/tmp/bundle.zip', '0644', 'archive'],
      ['mytool', '/usr/local/bin/mytool', '0755', 'executable'],
      ['runme', '/usr/local/bin/runme', '-rwxr-xr-x', 'executable'],
      ['tcp.png', '/data/www/tcp.png', '0644', 'image'],
      ['logo.svg', '/data/www/logo.svg', '0644', 'image'],
      ['installer.exe', '/data/www/installer.exe', '0644', 'app'],
      ['payload.bin', '/tmp/payload.bin', '0644', 'app'],
      ['libnative.so', '/usr/lib/libnative.so', '0644', 'binary'],
      ['mystery', '/tmp/mystery', '0644', 'file'],
    ];

    for (const [name, path, permissions, expected] of cases) {
      const result = classifyRemoteFileIcon({ kind: 'file', name, path, permissions });
      expect(result.category, `${name} (${permissions ?? 'null'})`).toBe(expected);
    }
  });

  it('detects POSIX execute bits in octal and symbolic formats', () => {
    expect(isExecutablePermissions('0755')).toBe(true);
    expect(isExecutablePermissions('711')).toBe(true);
    expect(isExecutablePermissions('0644')).toBe(false);
    expect(isExecutablePermissions('-rwxr-xr-x')).toBe(true);
    expect(isExecutablePermissions('-rw-r--r--')).toBe(false);
    expect(isExecutablePermissions('rwsr-xr-x')).toBe(true);
    expect(isExecutablePermissions('rwxr-sr-x')).toBe(true);
    expect(isExecutablePermissions('rwxr-xr-t')).toBe(true);
    expect(isExecutablePermissions('rwSr--r--')).toBe(false);
    expect(isExecutablePermissions('rw-r-Sr--')).toBe(false);
    expect(isExecutablePermissions('rw-r--r-T')).toBe(false);
    expect(isExecutablePermissions(null)).toBe(false);
    expect(hasArchiveExtension('logs.tar.xz')).toBe(true);
    expect(hasArchiveExtension('notes.txt')).toBe(false);
    expect(hasBinaryExtension('photo.png')).toBe(true);
    expect(hasBinaryExtension('logo.svg')).toBe(true);
    expect(hasBinaryExtension('installer.exe')).toBe(true);
    expect(hasBinaryExtension('script.sh')).toBe(false);
  });

  it('renders an inline SVG with data-file-icon-kind and zero external URLs', () => {
    const { container } = render(
      <FileTypeIcon entry={{ kind: 'file', name: 'worker.service', path: '/etc/systemd/system/worker.service', permissions: '0644' }} />,
    );
    const svg = container.querySelector('svg');
    expect(svg).not.toBeNull();
    expect(svg?.getAttribute('data-file-icon-kind')).toBe('systemd');
    expect(svg?.getAttribute('aria-hidden')).toBe('true');
    expect(container.innerHTML).not.toMatch(/https?:\/\//i);
  });
});
