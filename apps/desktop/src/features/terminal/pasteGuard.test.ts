import { describe, expect, it } from 'vitest';
import {
  MAX_SAFE_DIRECT_PASTE_BYTES,
  PREVIEW_MAX_LINE_CHARS,
  PREVIEW_MAX_LINES,
  inspectTerminalPaste,
} from './pasteGuard';

describe('inspectTerminalPaste', () => {
  it('allows clean single-line ASCII and Cyrillic text under the byte limit directly', () => {
    const ascii = inspectTerminalPaste('ls -la /etc/nginx', false);
    expect(ascii.requiresConfirmation).toBe(false);
    expect(ascii.sanitizedText).toBe('ls -la /etc/nginx');
    expect(ascii.lineCount).toBe(1);
    expect(ascii.hasNewlines).toBe(false);
    expect(ascii.hasBracketedPasteEscape).toBe(false);
    expect(ascii.exceedsByteLimit).toBe(false);

    const cyrillic = inspectTerminalPaste('echo Привет от София', false);
    expect(cyrillic.requiresConfirmation).toBe(false);
    expect(cyrillic.byteLength).toBeGreaterThan('echo Привет от София'.length);
  });

  it('requires confirmation on multiline text with LF, CRLF, or trailing CR', () => {
    for (const sample of ['echo 1\necho 2', 'echo 1\r\necho 2', 'echo 1\r', 'echo 1\n']) {
      const result = inspectTerminalPaste(sample, false);
      expect(result.requiresConfirmation).toBe(true);
      expect(result.hasNewlines).toBe(true);
      expect(result.bracketedPasteMode).toBe(false);
    }
  });

  it('bounds preview lines and line character length', () => {
    const longLine = 'a'.repeat(PREVIEW_MAX_LINE_CHARS + 50);
    const input = [longLine, 'line-2', 'line-3', 'line-4', 'line-5', 'line-6', 'line-7'].join('\n');
    const result = inspectTerminalPaste(input, true);
    expect(result.requiresConfirmation).toBe(true);
    expect(result.lineCount).toBe(7);
    expect(result.previewLines).toHaveLength(PREVIEW_MAX_LINES);
    expect(result.truncatedLines).toBe(2);
    expect(result.previewLines[0]?.length).toBe(PREVIEW_MAX_LINE_CHARS + 1);
    expect(result.previewLines[0]?.endsWith('…')).toBe(true);
  });

  it('detects and strips bracketed paste escape sequences', () => {
    const result = inspectTerminalPaste('safe\x1b[201~rm -rf /\x1b[200~', true);
    expect(result.requiresConfirmation).toBe(true);
    expect(result.hasBracketedPasteEscape).toBe(true);
    expect(result.sanitizedText).toBe('saferm -rf /');
    expect(result.previewLines[0]).toBe('saferm -rf /');
  });

  it('requires confirmation when UTF-8 byte length exceeds MAX_SAFE_DIRECT_PASTE_BYTES', () => {
    const exact = 'x'.repeat(MAX_SAFE_DIRECT_PASTE_BYTES);
    expect(inspectTerminalPaste(exact, true).requiresConfirmation).toBe(false);

    const over = 'x'.repeat(MAX_SAFE_DIRECT_PASTE_BYTES + 1);
    expect(inspectTerminalPaste(over, true).exceedsByteLimit).toBe(true);
    expect(inspectTerminalPaste(over, true).requiresConfirmation).toBe(true);

    // 2050 Cyrillic characters = 4100 UTF-8 bytes (> 4096)
    const cyrillicOver = 'Д'.repeat(2050);
    expect(cyrillicOver.length).toBeLessThan(MAX_SAFE_DIRECT_PASTE_BYTES);
    expect(inspectTerminalPaste(cyrillicOver, true).exceedsByteLimit).toBe(true);
    expect(inspectTerminalPaste(cyrillicOver, true).requiresConfirmation).toBe(true);
  });
});
