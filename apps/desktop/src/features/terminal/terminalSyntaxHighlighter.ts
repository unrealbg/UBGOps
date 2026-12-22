export const MAX_HIGHLIGHT_LINE_CHARS = 2048;
export const BURST_WINDOW_MS = 250;
export const BURST_BYTE_LIMIT = 256 * 1024;
export const BURST_COOLDOWN_MS = 1000;
export const MAX_PARTIAL_CSI_BYTES = 64;

const SGR_RESET_FG = '\x1b[39m';
const SGR_URL = '\x1b[38;2;125;211;252m'; // #7dd3fc (~12.4:1 on #060c17)
const SGR_IP = '\x1b[38;2;103;232;249m'; // #67e8f9 (~13.9:1 on #060c17)
const SGR_ERROR = '\x1b[38;2;248;113;113m'; // #f87171 (~7.5:1 on #060c17)
const SGR_WARN = '\x1b[38;2;251;191;36m'; // #fbbf24 (~12.1:1 on #060c17)
const SGR_OK = '\x1b[38;2;53;217;148m'; // #35d994 (~11.0:1 on #060c17)

const IPV4_OCTET = '(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)';
const IPV4_CORE = `${IPV4_OCTET}(?:\\.${IPV4_OCTET}){3}`;
const IPV4_CIDR = `${IPV4_CORE}(?:\\/(?:3[0-2]|[12]?\\d))?`;
const IPV6_MAPPED_OR_FULL =
  `(?:(?:[0-9a-fA-F]{1,4}:){6}${IPV4_CORE}` +
  `|::(?:[0-9a-fA-F]{1,4}:){0,5}${IPV4_CORE}` +
  `|(?:[0-9a-fA-F]{1,4}:){1,5}:(?:[0-9a-fA-F]{1,4}:){0,4}${IPV4_CORE}` +
  `|(?:[0-9a-fA-F]{0,4}:){2,7}[0-9a-fA-F]{0,4})` +
  `(?:\\/(?:12[0-8]|1[01]\\d|[1-9]?\\d))?`;

const TOKEN_REGEX = new RegExp(
  `(https?:\\/\\/[^\\s"'<>\\)\\]}]+)|(${IPV6_MAPPED_OR_FULL})|(${IPV4_CIDR})|(error|failed|fatal|denied|critical)|(warning|warn|timeout)|(ok|active|enabled|running|passed)`,
  'gi',
);

const TIME_PATTERN = /^\d{1,2}:\d{2}(?::\d{2})?$/;
const MAC_PATTERN = /^[0-9a-f]{2}(?::[0-9a-f]{2}){5}$/i;
const IPV4_STRICT_PATTERN = new RegExp(`^${IPV4_CORE}$`);
const HEX_GROUP_PATTERN = /^[0-9a-f]{1,4}$/i;
const WORD_CHAR_PATTERN = /[A-Za-z0-9_]/;
const IPV4_BOUNDARY_BEFORE = /[A-Za-z0-9.]/;
const IPV4_BOUNDARY_AFTER = /[A-Za-z0-9.]/;
const IPV6_BOUNDARY_BEFORE = /[A-Za-z0-9_:]/;
const IPV6_BOUNDARY_AFTER = /[A-Za-z0-9_:]/;
const TRAILING_URL_PUNCTUATION = /[.,;:!?]+$/;

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

type ParserState =
  | 'ground'
  | 'esc'
  | 'escIntermediate'
  | 'csi'
  | 'osc'
  | 'oscEsc'
  | 'stringSeq'
  | 'stringSeqEsc';

const EMPTY_BYTES = new Uint8Array(0);

function concatBytes(parts: Uint8Array[]): Uint8Array {
  if (parts.length === 0) return EMPTY_BYTES;
  if (parts.length === 1) return parts[0]!;
  let total = 0;
  for (const part of parts) total += part.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function splitTrailingIncompleteUtf8(bytes: Uint8Array): { complete: Uint8Array; trailing: Uint8Array } {
  const len = bytes.length;
  if (len === 0) return { complete: bytes, trailing: EMPTY_BYTES };

  const maxLookback = Math.min(3, len);
  for (let back = 1; back <= maxLookback; back += 1) {
    const idx = len - back;
    const b = bytes[idx]!;
    if (b < 0x80) {
      break;
    }
    if ((b & 0xc0) === 0x80) {
      continue;
    }
    // Found a UTF-8 lead byte.
    let expectedLen: number;
    if ((b & 0xe0) === 0xc0 && b >= 0xc2) {
      expectedLen = 2;
    } else if ((b & 0xf0) === 0xe0) {
      expectedLen = 3;
    } else if ((b & 0xf8) === 0xf0 && b <= 0xf4) {
      expectedLen = 4;
    } else {
      break;
    }
    if (back < expectedLen) {
      // Validate remaining continuation bytes are genuinely 0x80..0xBF and valid prefix.
      let validPrefix = true;
      for (let j = idx + 1; j < len; j += 1) {
        if ((bytes[j]! & 0xc0) !== 0x80) {
          validPrefix = false;
          break;
        }
      }
      if (validPrefix && back >= 2) {
        const second = bytes[idx + 1]!;
        if (b === 0xe0 && second < 0xa0) validPrefix = false;
        if (b === 0xed && second >= 0xa0) validPrefix = false;
        if (b === 0xf0 && second < 0x90) validPrefix = false;
        if (b === 0xf4 && second >= 0x90) validPrefix = false;
      }
      if (validPrefix) {
        return {
          complete: bytes.subarray(0, idx),
          trailing: bytes.slice(idx),
        };
      }
    }
    break;
  }
  return { complete: bytes, trailing: EMPTY_BYTES };
}

function decodeStrictUtf8NoNul(bytes: Uint8Array): string | null {
  for (let i = 0; i < bytes.length; i += 1) {
    if (bytes[i] === 0x00) return null;
  }
  try {
    return utf8Decoder.decode(bytes);
  } catch {
    return null;
  }
}

function isValidIpv6Token(token: string): boolean {
  const slashIndex = token.indexOf('/');
  const core = slashIndex === -1 ? token : token.slice(0, slashIndex);
  if (!core.includes(':')) return false;
  if (core === '::') return false;
  if (TIME_PATTERN.test(core)) return false;
  if (MAC_PATTERN.test(core)) return false;

  const doubleColonParts = core.split('::');
  if (doubleColonParts.length > 2) return false;
  const hasCompression = doubleColonParts.length === 2;

  const parseGroups = (part: string, allowTrailingIpv4: boolean): { count: number; hasIpv4: boolean } | null => {
    if (part === '') return { count: 0, hasIpv4: false };
    const groups = part.split(':');
    let count = 0;
    let hasIpv4 = false;
    for (let i = 0; i < groups.length; i += 1) {
      const group = groups[i]!;
      if (allowTrailingIpv4 && i === groups.length - 1 && group.includes('.')) {
        if (!IPV4_STRICT_PATTERN.test(group)) return null;
        count += 2;
        hasIpv4 = true;
      } else {
        if (!HEX_GROUP_PATTERN.test(group)) return null;
        count += 1;
      }
    }
    return { count, hasIpv4 };
  };

  if (hasCompression) {
    const left = parseGroups(doubleColonParts[0]!, false);
    const right = parseGroups(doubleColonParts[1]!, true);
    if (!left || !right) return false;
    const total = left.count + right.count;
    return total >= 1 && total < 8;
  }
  const all = parseGroups(core, true);
  return all !== null && all.count === 8;
}

function highlightLineSegment(text: string): string {
  if (!text) return text;
  TOKEN_REGEX.lastIndex = 0;
  let result = '';
  let lastIndex = 0;
  let changed = false;

  let match: RegExpExecArray | null;
  while ((match = TOKEN_REGEX.exec(text)) !== null) {
    const rawMatch = match[0];
    const start = match.index;
    const end = start + rawMatch.length;
    const prev = start > 0 ? text[start - 1]! : '';
    const next = end < text.length ? text[end]! : '';

    let color: string | null = null;
    let tokenText = rawMatch;

    if (match[1] !== undefined) {
      // HTTP(S) URL
      tokenText = rawMatch.replace(TRAILING_URL_PUNCTUATION, '');
      if (tokenText.length > 'https://'.length || (tokenText.startsWith('http://') && tokenText.length > 'http://'.length)) {
        color = SGR_URL;
      }
    } else if (match[2] !== undefined) {
      // IPv6
      const validBefore = !prev || !IPV6_BOUNDARY_BEFORE.test(prev);
      const validAfter = !next || !IPV6_BOUNDARY_AFTER.test(next);
      if (validBefore && validAfter && isValidIpv6Token(rawMatch)) {
        color = SGR_IP;
      }
    } else if (match[3] !== undefined) {
      // IPv4
      const validBefore = !prev || !IPV4_BOUNDARY_BEFORE.test(prev);
      const validAfter = !next || !IPV4_BOUNDARY_AFTER.test(next);
      if (validBefore && validAfter) {
        color = SGR_IP;
      }
    } else {
      // Keywords
      const validBefore = !prev || !WORD_CHAR_PATTERN.test(prev);
      const validAfter = !next || !WORD_CHAR_PATTERN.test(next);
      if (validBefore && validAfter) {
        if (match[4] !== undefined) color = SGR_ERROR;
        else if (match[5] !== undefined) color = SGR_WARN;
        else if (match[6] !== undefined) color = SGR_OK;
      }
    }

    if (!color) {
      if (match[2] !== undefined && rawMatch.includes('.')) {
        // Re-check inside rejected IPv6-like candidate only at next char.
        TOKEN_REGEX.lastIndex = start + 1;
      }
      continue;
    }

    result += text.slice(lastIndex, start) + color + tokenText + SGR_RESET_FG;
    const consumedEnd = start + tokenText.length;
    lastIndex = consumedEnd;
    TOKEN_REGEX.lastIndex = consumedEnd;
    changed = true;
  }

  if (!changed) return text;
  return result + text.slice(lastIndex);
}

export interface SyntaxHighlightOptions {
  readonly enabled: boolean;
  readonly terminalInAlternateBuffer?: boolean;
}

export interface TerminalSyntaxHighlighterConfig {
  readonly now?: () => number;
}

/**
 * Stateful streaming VT/ANSI-aware terminal output highlighter.
 * Never alters escape/OSC payloads, preserves existing foreground SGR colors,
 * pauses automatically in alternate screen mode, handles split UTF-8/CSI chunks,
 * and enforces line-length and burst-rate circuit breakers.
 */
export class TerminalSyntaxHighlighter {
  private readonly now: () => number;
  private state: ParserState = 'ground';
  private altScreen = false;
  private fgDefault = true;
  private currentLineChars = 0;
  private pendingUtf8: Uint8Array = EMPTY_BYTES;
  private pendingEscape: Uint8Array = EMPTY_BYTES;
  private csiBuffer: number[] = [];
  private burstWindowStartMs = 0;
  private burstWindowBytes = 0;
  private burstBypassUntilMs = 0;

  constructor(config: TerminalSyntaxHighlighterConfig = {}) {
    this.now = config.now ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
  }

  get inAlternateScreen(): boolean {
    return this.altScreen;
  }

  get isForegroundDefault(): boolean {
    return this.fgDefault;
  }

  get isBurstBypassActive(): boolean {
    return this.now() < this.burstBypassUntilMs;
  }

  process(chunk: Uint8Array, options: SyntaxHighlightOptions): Uint8Array {
    if (chunk.length === 0) return chunk;

    const nowMs = this.now();
    if (nowMs - this.burstWindowStartMs >= BURST_WINDOW_MS) {
      this.burstWindowStartMs = nowMs;
      this.burstWindowBytes = 0;
    }
    this.burstWindowBytes += chunk.length;
    if (this.burstWindowBytes > BURST_BYTE_LIMIT) {
      this.burstBypassUntilMs = Math.max(this.burstBypassUntilMs, nowMs + BURST_COOLDOWN_MS);
    }
    const burstBypass = nowMs < this.burstBypassUntilMs;
    const hadCarryover = this.pendingUtf8.length > 0 || this.pendingEscape.length > 0;

    let input: Uint8Array;
    if (this.pendingEscape.length > 0) {
      input = concatBytes([this.pendingEscape, chunk]);
      this.pendingEscape = EMPTY_BYTES;
    } else if (this.pendingUtf8.length > 0) {
      input = concatBytes([this.pendingUtf8, chunk]);
      this.pendingUtf8 = EMPTY_BYTES;
    } else {
      input = chunk;
    }

    const outParts: Uint8Array[] = [];
    let mutated = false;
    let index = 0;
    const len = input.length;

    const emitBytes = (slice: Uint8Array) => {
      if (slice.length > 0) outParts.push(slice);
    };

    const emitGroundSegment = (rawSlice: Uint8Array, endsAtChunkBoundary: boolean) => {
      if (rawSlice.length === 0) return;

      let slice = rawSlice;
      if (endsAtChunkBoundary) {
        const split = splitTrailingIncompleteUtf8(rawSlice);
        if (split.trailing.length > 0) {
          this.pendingUtf8 = split.trailing;
          slice = split.complete;
          mutated = true;
        }
      }
      if (slice.length === 0) return;

      const text = decodeStrictUtf8NoNul(slice);
      if (text === null) {
        // Binary or invalid UTF-8: emit untouched.
        emitBytes(slice);
        return;
      }

      const canHighlight =
        options.enabled &&
        !this.altScreen &&
        !options.terminalInAlternateBuffer &&
        this.fgDefault &&
        !burstBypass;

      if (!canHighlight) {
        for (let i = 0; i < text.length; i += 1) {
          const ch = text[i]!;
          if (ch === '\n' || ch === '\r') {
            this.currentLineChars = 0;
          } else if (this.currentLineChars < MAX_HIGHLIGHT_LINE_CHARS) {
            this.currentLineChars += 1;
          }
        }
        emitBytes(slice);
        return;
      }

      // Process line by line to enforce MAX_HIGHLIGHT_LINE_CHARS strictly.
      let lineStart = 0;
      let segmentChanged = false;
      let segmentOut = '';

      for (let i = 0; i <= text.length; i += 1) {
        const isEnd = i === text.length;
        const ch = isEnd ? '' : text[i]!;
        if (!isEnd && ch !== '\n' && ch !== '\r') {
          continue;
        }

        const linePart = text.slice(lineStart, i);
        if (linePart.length > 0) {
          const remaining = MAX_HIGHLIGHT_LINE_CHARS - this.currentLineChars;
          if (remaining > 0) {
            const head = linePart.length > remaining ? linePart.slice(0, remaining) : linePart;
            const tail = linePart.length > remaining ? linePart.slice(remaining) : '';
            const highlighted = highlightLineSegment(head);
            if (highlighted !== head) segmentChanged = true;
            segmentOut += highlighted + tail;
          } else {
            segmentOut += linePart;
          }
          this.currentLineChars = Math.min(
            MAX_HIGHLIGHT_LINE_CHARS,
            this.currentLineChars + linePart.length,
          );
        }

        if (!isEnd) {
          segmentOut += ch;
          this.currentLineChars = 0;
        }
        lineStart = i + 1;
      }

      if (segmentChanged) {
        mutated = true;
        emitBytes(utf8Encoder.encode(segmentOut));
      } else {
        emitBytes(slice);
      }
    };

    while (index < len) {
      if (this.state === 'ground') {
        const escIndex = input.indexOf(0x1b, index);
        if (escIndex === -1) {
          emitGroundSegment(input.subarray(index), true);
          index = len;
        } else {
          if (escIndex > index) {
            emitGroundSegment(input.subarray(index, escIndex), false);
          }
          this.state = 'esc';
          this.csiBuffer.length = 0;
          index = escIndex + 1;
        }
        continue;
      }

      if (this.state === 'esc') {
        const byte = input[index]!;
        if (byte === 0x5b) {
          // CSI: ESC [
          this.state = 'csi';
          this.csiBuffer.length = 0;
          this.csiBuffer.push(0x1b, 0x5b);
          index += 1;
        } else if (byte === 0x5d) {
          // OSC: ESC ]
          emitBytes(new Uint8Array([0x1b, 0x5d]));
          this.state = 'osc';
          index += 1;
        } else if (byte === 0x50 || byte === 0x58 || byte === 0x5e || byte === 0x5f) {
          // DCS / SOS / PM / APC
          emitBytes(new Uint8Array([0x1b, byte]));
          this.state = 'stringSeq';
          index += 1;
        } else if (byte === 0x63) {
          // RIS (full reset)
          this.altScreen = false;
          this.fgDefault = true;
          this.currentLineChars = 0;
          emitBytes(new Uint8Array([0x1b, 0x63]));
          this.state = 'ground';
          index += 1;
        } else if (byte >= 0x20 && byte <= 0x2f) {
          emitBytes(new Uint8Array([0x1b, byte]));
          this.state = 'escIntermediate';
          index += 1;
        } else {
          emitBytes(new Uint8Array([0x1b, byte]));
          this.state = 'ground';
          index += 1;
        }
        continue;
      }

      if (this.state === 'escIntermediate') {
        const byte = input[index]!;
        emitBytes(new Uint8Array([byte]));
        index += 1;
        if (byte >= 0x30 && byte <= 0x7e) {
          this.state = 'ground';
        } else if (byte === 0x1b) {
          this.state = 'esc';
        }
        continue;
      }

      if (this.state === 'csi') {
        const byte = input[index]!;
        if (byte === 0x1b) {
          // Interrupted CSI: flush buffered bytes and start a new ESC.
          emitBytes(Uint8Array.from(this.csiBuffer));
          this.csiBuffer.length = 0;
          this.state = 'esc';
          index += 1;
          continue;
        }
        this.csiBuffer.push(byte);
        index += 1;
        if (byte >= 0x40 && byte <= 0x7e) {
          const seqBytes = Uint8Array.from(this.csiBuffer);
          this.csiBuffer.length = 0;
          this.applyCsiSequence(seqBytes);
          emitBytes(seqBytes);
          this.state = 'ground';
        } else if (this.csiBuffer.length >= MAX_PARTIAL_CSI_BYTES) {
          emitBytes(Uint8Array.from(this.csiBuffer));
          this.csiBuffer.length = 0;
          this.state = 'ground';
        }
        continue;
      }

      if (this.state === 'osc') {
        const start = index;
        while (index < len) {
          const byte = input[index]!;
          if (byte === 0x07) {
            emitBytes(input.subarray(start, index + 1));
            index += 1;
            this.state = 'ground';
            break;
          }
          if (byte === 0x1b) {
            emitBytes(input.subarray(start, index + 1));
            index += 1;
            this.state = 'oscEsc';
            break;
          }
          index += 1;
        }
        if (this.state === 'osc') {
          emitBytes(input.subarray(start, len));
        }
        continue;
      }

      if (this.state === 'oscEsc') {
        const byte = input[index]!;
        emitBytes(new Uint8Array([byte]));
        index += 1;
        if (byte === 0x5c) {
          this.state = 'ground';
        } else if (byte !== 0x1b) {
          this.state = 'osc';
        }
        continue;
      }

      if (this.state === 'stringSeq') {
        const start = index;
        while (index < len) {
          if (input[index] === 0x1b) {
            emitBytes(input.subarray(start, index + 1));
            index += 1;
            this.state = 'stringSeqEsc';
            break;
          }
          index += 1;
        }
        if (this.state === 'stringSeq') {
          emitBytes(input.subarray(start, len));
        }
        continue;
      }

      if (this.state === 'stringSeqEsc') {
        const byte = input[index]!;
        emitBytes(new Uint8Array([byte]));
        index += 1;
        if (byte === 0x5c) {
          this.state = 'ground';
        } else if (byte !== 0x1b) {
          this.state = 'stringSeq';
        }
      }
    }

    if (this.state === 'esc') {
      this.pendingEscape = new Uint8Array([0x1b]);
      mutated = true;
    } else if (this.state === 'csi' && this.csiBuffer.length > 0) {
      this.pendingEscape = Uint8Array.from(this.csiBuffer);
      this.csiBuffer.length = 0;
      mutated = true;
    }

    if (!mutated && !hadCarryover) {
      return chunk;
    }
    return concatBytes(outParts);
  }

  private applyCsiSequence(seqBytes: Uint8Array): void {
    if (seqBytes.length < 3) return;
    const finalByte = seqBytes[seqBytes.length - 1]!;
    const finalChar = String.fromCharCode(finalByte);
    let params = '';
    for (let i = 2; i < seqBytes.length - 1; i += 1) {
      params += String.fromCharCode(seqBytes[i]!);
    }

    if ((finalChar === 'h' || finalChar === 'l') && params.startsWith('?')) {
      const entering = finalChar === 'h';
      const parts = params.slice(1).split(';');
      for (const part of parts) {
        if (part === '47' || part === '1047' || part === '1049') {
          this.altScreen = entering;
        }
      }
      return;
    }

    if (finalChar === 'm') {
      this.updateSgrState(params);
    }
  }

  private updateSgrState(params: string): void {
    if (params === '') {
      this.fgDefault = true;
      return;
    }
    const parts = params.split(';');
    for (let i = 0; i < parts.length; i += 1) {
      const token = parts[i]!;
      const primaryStr = token.includes(':') ? token.split(':', 1)[0]! : token;
      const code = primaryStr === '' ? 0 : Number.parseInt(primaryStr, 10);
      if (!Number.isFinite(code)) continue;

      if (code === 0 || code === 39) {
        this.fgDefault = true;
      } else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) {
        this.fgDefault = false;
      } else if (code === 38) {
        this.fgDefault = false;
        if (!token.includes(':')) {
          const mode = parts[i + 1];
          if (mode === '5') i += 2;
          else if (mode === '2') i += 4;
        }
      } else if (code === 48 || code === 58) {
        // Skip extended background / underline color parameters so `0` inside RGB/256
        // never falsely resets fgDefault.
        if (!token.includes(':')) {
          const mode = parts[i + 1];
          if (mode === '5') i += 2;
          else if (mode === '2') i += 4;
        }
      }
    }
  }
}
