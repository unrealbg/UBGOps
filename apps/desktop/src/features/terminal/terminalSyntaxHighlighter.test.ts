import { describe, expect, it } from 'vitest';
import {
  BURST_BYTE_LIMIT,
  BURST_COOLDOWN_MS,
  MAX_HIGHLIGHT_LINE_CHARS,
  TerminalSyntaxHighlighter,
} from './terminalSyntaxHighlighter';

const enc = new TextEncoder();
const dec = new TextDecoder();

function run(highlighter: TerminalSyntaxHighlighter, text: string, enabled = true, alt = false) {
  return dec.decode(
    highlighter.process(enc.encode(text), {
      enabled,
      terminalInAlternateBuffer: alt,
    }),
  );
}

describe('TerminalSyntaxHighlighter', () => {
  it('highlights URLs, IPv4, IPv6, errors, warnings, and success keywords with foreground-only resets', () => {
    const hl = new TerminalSyntaxHighlighter();
    const out = run(
      hl,
      'INFO ok active enabled running passed warn warning timeout error failed fatal denied critical 10.0.0.1/24 2001:db8::1 https://example.test/error/status?ok=1.',
    );

    expect(out).toContain('\x1b[38;2;53;217;148mok\x1b[39m');
    expect(out).toContain('\x1b[38;2;53;217;148mactive\x1b[39m');
    expect(out).toContain('\x1b[38;2;53;217;148menabled\x1b[39m');
    expect(out).toContain('\x1b[38;2;53;217;148mrunning\x1b[39m');
    expect(out).toContain('\x1b[38;2;53;217;148mpassed\x1b[39m');
    expect(out).toContain('\x1b[38;2;251;191;36mwarn\x1b[39m');
    expect(out).toContain('\x1b[38;2;251;191;36mwarning\x1b[39m');
    expect(out).toContain('\x1b[38;2;251;191;36mtimeout\x1b[39m');
    expect(out).toContain('\x1b[38;2;248;113;113merror\x1b[39m');
    expect(out).toContain('\x1b[38;2;248;113;113mfailed\x1b[39m');
    expect(out).toContain('\x1b[38;2;248;113;113mfatal\x1b[39m');
    expect(out).toContain('\x1b[38;2;248;113;113mdenied\x1b[39m');
    expect(out).toContain('\x1b[38;2;248;113;113mcritical\x1b[39m');
    expect(out).toContain('\x1b[38;2;103;232;249m10.0.0.1/24\x1b[39m');
    expect(out).toContain('\x1b[38;2;103;232;249m2001:db8::1\x1b[39m');
    // Entire URL highlighted as one token (trailing period trimmed and uncolored)
    expect(out).toContain('\x1b[38;2;125;211;252mhttps://example.test/error/status?ok=1\x1b[39m.');
    expect(out).not.toContain('\x1b[0m');
  });

  it('does not false-match timestamps, MAC addresses, invalid IPv4 octets, or partial identifiers', () => {
    const hl = new TerminalSyntaxHighlighter();
    const input = '12:34:56 aa:bb:cc:dd:ee:ff 999.1.2.3 1.2.3.4.5 v1.2.3.4 error_code std::fs ok_count';
    expect(run(hl, input)).toBe(input);
  });

  it('supports bracketed IPv6, ::1, and IPv4-mapped IPv6', () => {
    const hl = new TerminalSyntaxHighlighter();
    const out = run(hl, 'listen [::1]:8080 peer ::ffff:192.0.2.1');
    expect(out).toContain('[\x1b[38;2;103;232;249m::1\x1b[39m]:8080');
    expect(out).toContain('\x1b[38;2;103;232;249m::ffff:192.0.2.1\x1b[39m');
  });

  it('pauses synchronously in alternate screen mode including mid-chunk and split CSI', () => {
    const hl = new TerminalSyntaxHighlighter();
    const altFrame = '\x1b[?1049hhtop error 10.0.0.1 active\x1b[?1049lrecovered error';
    const out = run(hl, altFrame);
    expect(out).toContain('\x1b[?1049hhtop error 10.0.0.1 active\x1b[?1049l');
    expect(out).toContain('recovered \x1b[38;2;248;113;113merror\x1b[39m');

    // Split CSI ?1049h across two chunks
    const hl2 = new TerminalSyntaxHighlighter();
    const part1 = run(hl2, 'before\x1b[?10');
    const part2 = run(hl2, '49herror inside vim');
    expect(part1).toBe('before');
    expect(part2).toBe('\x1b[?1049herror inside vim');
    expect(hl2.inAlternateScreen).toBe(true);
    expect(run(hl2, '\x1b[?1049lok')).toBe('\x1b[?1049l\x1b[38;2;53;217;148mok\x1b[39m');
  });

  it('preserves existing foreground SGR colors and highlights over background-only SGR', () => {
    const hl = new TerminalSyntaxHighlighter();
    const fgColored = '\x1b[36merror 10.0.0.1\x1b[0m plain error';
    const out1 = run(hl, fgColored);
    expect(out1).toBe(
      '\x1b[36merror 10.0.0.1\x1b[0m plain \x1b[38;2;248;113;113merror\x1b[39m',
    );

    const bgOnly = '\x1b[48;2;0;0;0merror\x1b[49m';
    const out2 = run(hl, bgOnly);
    expect(out2).toBe('\x1b[48;2;0;0;0m\x1b[38;2;248;113;113merror\x1b[39m\x1b[49m');
  });

  it('never modifies OSC payloads (OSC 7 / 0 / 2 / 8) containing URLs or keywords', () => {
    const hl = new TerminalSyntaxHighlighter();
    const input =
      '\x1b]7;file://prod-01/var/log/error\x07\x1b]2;root@prod-01: /srv/active\x1b\\\x1b]8;;https://example.test/ok\x07link\x1b]8;;\x07 error';
    const out = run(hl, input);
    expect(out.startsWith(input.slice(0, -' error'.length))).toBe(true);
    expect(out.endsWith(' \x1b[38;2;248;113;113merror\x1b[39m')).toBe(true);
  });

  it('handles multibyte UTF-8 Bulgarian Cyrillic split across PTY chunk boundaries without corruption', () => {
    const hl = new TerminalSyntaxHighlighter();
    const full = enc.encode('Грешка: 10.0.0.1 active');
    // Split directly inside the first Cyrillic character 'Г' (0xD0 0x93)
    const out1 = hl.process(full.subarray(0, 1), { enabled: true });
    const out2 = hl.process(full.subarray(1), { enabled: true });
    const combined = dec.decode(Uint8Array.from([...out1, ...out2]));
    expect(combined).not.toContain('\uFFFD');
    expect(combined).toContain('Грешка: ');
    expect(combined).toContain('\x1b[38;2;103;232;249m10.0.0.1\x1b[39m');
    expect(combined).toContain('\x1b[38;2;53;217;148mactive\x1b[39m');
  });

  it('passes binary chunks containing NUL through untouched', () => {
    const hl = new TerminalSyntaxHighlighter();
    const raw = new Uint8Array([0x65, 0x72, 0x72, 0x6f, 0x72, 0x00, 0x6f, 0x6b]);
    expect(hl.process(raw, { enabled: true })).toBe(raw);
  });

  it('enforces the 2048-char per-line cap', () => {
    const hl = new TerminalSyntaxHighlighter();
    const line = `${'a'.repeat(MAX_HIGHLIGHT_LINE_CHARS)} error\nerror`;
    const out = run(hl, line);
    const [firstLine, secondLine] = out.split('\n');
    expect(firstLine).toBe(`${'a'.repeat(MAX_HIGHLIGHT_LINE_CHARS)} error`);
    expect(secondLine).toBe('\x1b[38;2;248;113;113merror\x1b[39m');
  });

  it('trips and recovers the burst-rate circuit breaker', () => {
    let clock = 1000;
    const hl = new TerminalSyntaxHighlighter({ now: () => clock });
    const bigChunk = enc.encode(`${'x'.repeat(BURST_BYTE_LIMIT)}\n`);
    hl.process(bigChunk, { enabled: true });
    expect(hl.isBurstBypassActive).toBe(true);
    expect(run(hl, 'error 10.0.0.1\n')).toBe('error 10.0.0.1\n');

    clock += BURST_COOLDOWN_MS + 1;
    expect(hl.isBurstBypassActive).toBe(false);
    expect(run(hl, 'error')).toBe('\x1b[38;2;248;113;113merror\x1b[39m');
  });

  it('tracks alternate screen and SGR state even while disabled', () => {
    const hl = new TerminalSyntaxHighlighter();
    expect(run(hl, '\x1b[?1049herror', false)).toBe('\x1b[?1049herror');
    expect(hl.inAlternateScreen).toBe(true);
    // Re-enabling while still in alt-screen must remain paused
    expect(run(hl, 'error', true)).toBe('error');
    expect(run(hl, '\x1b[?1049lerror', true)).toBe('\x1b[?1049l\x1b[38;2;248;113;113merror\x1b[39m');
  });
});
