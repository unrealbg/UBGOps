export const MAX_SAFE_DIRECT_PASTE_BYTES = 4096;
export const PREVIEW_MAX_LINES = 5;
export const PREVIEW_MAX_LINE_CHARS = 120;

const BRACKETED_PASTE_START = `${String.fromCharCode(0x1b)}[200~`;
const BRACKETED_PASTE_END = `${String.fromCharCode(0x1b)}[201~`;
const NEWLINE_PATTERN = /\r|\n/;
const textEncoder = new TextEncoder();

export interface PasteInspection {
  readonly requiresConfirmation: boolean;
  readonly sanitizedText: string;
  readonly byteLength: number;
  readonly lineCount: number;
  readonly hasNewlines: boolean;
  readonly hasBracketedPasteEscape: boolean;
  readonly exceedsByteLimit: boolean;
  readonly bracketedPasteMode: boolean;
  readonly previewLines: readonly string[];
  readonly truncatedLines: number;
}

function sanitizePreviewLine(line: string): string {
  const escaped = Array.from(line)
    .map((ch) => {
      const code = ch.charCodeAt(0);
      if (ch === '\t') return '\t';
      if (code < 0x20 || code === 0x7f) {
        return `\\x${code.toString(16).padStart(2, '0')}`;
      }
      return ch;
    })
    .join('');
  if (escaped.length <= PREVIEW_MAX_LINE_CHARS) {
    return escaped;
  }
  return `${escaped.slice(0, PREVIEW_MAX_LINE_CHARS)}…`;
}

export function inspectTerminalPaste(text: string, bracketedPasteMode: boolean): PasteInspection {
  const byteLength = textEncoder.encode(text).byteLength;
  const hasBracketedPasteEscape =
    text.includes(BRACKETED_PASTE_START) || text.includes(BRACKETED_PASTE_END);
  const sanitizedText = hasBracketedPasteEscape
    ? text.replaceAll(BRACKETED_PASTE_START, '').replaceAll(BRACKETED_PASTE_END, '')
    : text;
  const hasNewlines = NEWLINE_PATTERN.test(sanitizedText);
  const exceedsByteLimit = byteLength > MAX_SAFE_DIRECT_PASTE_BYTES;
  const rawLines = sanitizedText.split(/\r\n|\r|\n/);
  const lineCount = sanitizedText.length === 0 ? 0 : rawLines.length;
  const previewLines = rawLines.slice(0, PREVIEW_MAX_LINES).map(sanitizePreviewLine);
  const truncatedLines = Math.max(0, rawLines.length - previewLines.length);

  return {
    requiresConfirmation: hasNewlines || hasBracketedPasteEscape || exceedsByteLimit,
    sanitizedText,
    byteLength,
    lineCount,
    hasNewlines,
    hasBracketedPasteEscape,
    exceedsByteLimit,
    bracketedPasteMode,
    previewLines,
    truncatedLines,
  };
}
