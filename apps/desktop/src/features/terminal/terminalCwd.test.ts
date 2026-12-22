import { describe, expect, it } from 'vitest';
import {
  matchesAllowedHost,
  MAX_OSC_CWD_PAYLOAD_CHARS,
  parseOsc7Cwd,
  parseOsc9Cwd,
  parseOscTitleCwd,
} from './terminalCwd';

describe('terminalCwd parsers', () => {
  describe('matchesAllowedHost', () => {
    it('matches exact host, short label, and IP literals without splitting IP octets', () => {
      expect(matchesAllowedHost('', ['10.0.0.5'])).toBe(true);
      expect(matchesAllowedHost('localhost', ['10.0.0.5'])).toBe(true);
      expect(matchesAllowedHost('prod-01', ['prod-01.example.test'])).toBe(true);
      expect(matchesAllowedHost('PROD-01.example.test', ['prod-01'])).toBe(true);
      expect(matchesAllowedHost('10.0.0.5', ['10.0.0.5'])).toBe(true);
      expect(matchesAllowedHost('10.0.0.6', ['10.0.0.5'])).toBe(false);
      expect(matchesAllowedHost('10', ['10.0.0.5'])).toBe(false);
      expect(matchesAllowedHost('[::1]', ['::1'])).toBe(true);
    });
  });

  describe('parseOsc7Cwd', () => {
    it('decodes valid OSC 7 file URIs including UTF-8 Cyrillic and spaces', () => {
      expect(parseOsc7Cwd('file://prod-01/var/log/nginx', ['prod-01.example.test'])).toBe(
        '/var/log/nginx',
      );
      expect(
        parseOsc7Cwd('file://prod-01/srv/%D0%BF%D1%80%D0%BE%D0%B5%D0%BA%D1%82%D0%B8/my%20app', [
          '10.0.0.5',
          'prod-01',
        ]),
      ).toBe('/srv/проекти/my app');
      expect(parseOsc7Cwd('file:///etc/nginx', ['10.0.0.5'])).toBe('/etc/nginx');
      expect(parseOsc7Cwd('file://localhost/srv/app/../logs', ['10.0.0.5'])).toBe('/srv/logs');
    });

    it('rejects host mismatch, control/bidi bytes after decoding, malformed escapes, query/fragment, and Windows paths', () => {
      expect(parseOsc7Cwd('file://other-box/var/log', ['prod-01', '10.0.0.5'])).toBeNull();
      expect(parseOsc7Cwd('file://prod-01/srv/bad%00name', ['prod-01'])).toBeNull();
      expect(parseOsc7Cwd('file://prod-01/srv/bad%0Aname', ['prod-01'])).toBeNull();
      expect(parseOsc7Cwd('file://prod-01/srv/bad%E2%80%AEname', ['prod-01'])).toBeNull();
      expect(parseOsc7Cwd('file://prod-01/srv/%ZZ', ['prod-01'])).toBeNull();
      expect(parseOsc7Cwd('file://prod-01/srv/app?x=1', ['prod-01'])).toBeNull();
      expect(parseOsc7Cwd('file://prod-01/srv/app#frag', ['prod-01'])).toBeNull();
      expect(parseOsc7Cwd('file://prod-01/C:/Windows', ['prod-01'])).toBeNull();
      expect(parseOsc7Cwd('file://prod-01/C%3A/Windows', ['prod-01'])).toBeNull();
      expect(parseOsc7Cwd('file://prod-01/srv/a%5Cb', ['prod-01'])).toBeNull();
      expect(parseOsc7Cwd('http://prod-01/var/log', ['prod-01'])).toBeNull();
      expect(
        parseOsc7Cwd(`file://prod-01/${'a'.repeat(MAX_OSC_CWD_PAYLOAD_CHARS)}`, ['prod-01']),
      ).toBeNull();
    });
  });

  describe('parseOsc9Cwd', () => {
    it('handles only OSC 9;9 subcommand and passes others through', () => {
      expect(parseOsc9Cwd('9;/var/log/app')).toEqual({ handled: true, path: '/var/log/app' });
      expect(parseOsc9Cwd('9;/srv/./data/../ok')).toEqual({ handled: true, path: '/srv/ok' });
      expect(parseOsc9Cwd('9;C:\\Temp')).toEqual({ handled: true, path: null });
      expect(parseOsc9Cwd('9;relative')).toEqual({ handled: true, path: null });
      expect(parseOsc9Cwd('4;1;50')).toEqual({ handled: false, path: null });
      expect(parseOsc9Cwd('hello notification')).toEqual({ handled: false, path: null });
    });
  });

  describe('parseOscTitleCwd', () => {
    it('parses stock Linux VPS titles matching connected or discovered host', () => {
      expect(parseOscTitleCwd('root@prod-01: /etc/nginx', ['10.0.0.5', 'prod-01'])).toEqual({
        path: '/etc/nginx',
        tildeRelative: false,
      });
      expect(parseOscTitleCwd('operator@prod-01: ~', ['prod-01.example.test'])).toEqual({
        path: '~',
        tildeRelative: true,
      });
      expect(parseOscTitleCwd('operator@prod-01: ~/deploy/app', ['prod-01'])).toEqual({
        path: '~/deploy/app',
        tildeRelative: true,
      });
    });

    it('rejects TUI titles, mismatched hosts, localhost mismatch, ~other, and control chars', () => {
      expect(parseOscTitleCwd('vim /etc/nginx/nginx.conf', ['prod-01'])).toBeNull();
      expect(parseOscTitleCwd('htop', ['prod-01'])).toBeNull();
      expect(parseOscTitleCwd('operator@other-vps: /var/log', ['prod-01'])).toBeNull();
      expect(parseOscTitleCwd('operator@localhost: /var/log', ['prod-01'])).toBeNull();
      expect(parseOscTitleCwd('operator@prod-01: ~other/app', ['prod-01'])).toBeNull();
      expect(parseOscTitleCwd('operator@prod-01: /srv/bad\u202ename', ['prod-01'])).toBeNull();
      expect(
        parseOscTitleCwd(`operator@prod-01: /${'x'.repeat(MAX_OSC_CWD_PAYLOAD_CHARS)}`, [
          'prod-01',
        ]),
      ).toBeNull();
    });
  });
});
