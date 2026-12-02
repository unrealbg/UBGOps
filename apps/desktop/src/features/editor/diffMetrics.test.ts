import { describe, expect, it } from 'vitest';
import {
  computeDiffStatsFromLineChanges,
  describeEncodingSemantics,
  evaluateDiffComputationResult,
  formatDiffStatsSummary,
  hasWhitespaceOnlyDifference,
} from './diffMetrics';
import { MAX_EDITOR_PAYLOAD_BYTES, MAX_LOCAL_BUFFER_BYTES } from './textCodec';

describe('diffMetrics & fail-closed diff evaluation', () => {
  it('computes added, modified, removed line counts and hunk count accurately', () => {
    const stats = computeDiffStatsFromLineChanges([
      // Pure insertion: 2 lines inserted after line 1
      {
        originalStartLineNumber: 1,
        originalEndLineNumber: 0,
        modifiedStartLineNumber: 2,
        modifiedEndLineNumber: 3,
        charChanges: undefined,
      },
      // Mixed replacement: 2 original lines -> 3 modified lines (2 modified, 1 added)
      {
        originalStartLineNumber: 5,
        originalEndLineNumber: 6,
        modifiedStartLineNumber: 7,
        modifiedEndLineNumber: 9,
        charChanges: undefined,
      },
      // Pure deletion: 4 original lines removed
      {
        originalStartLineNumber: 10,
        originalEndLineNumber: 13,
        modifiedStartLineNumber: 13,
        modifiedEndLineNumber: 0,
        charChanges: undefined,
      },
    ]);

    expect(stats).toEqual({
      added: 3,
      modified: 2,
      removed: 4,
      hunks: 3,
    });
  });

  it('detects whitespace-only differences without silently ignoring them', () => {
    expect(hasWhitespaceOnlyDifference('key=value\n', 'key=value   \n')).toBe(true);
    expect(hasWhitespaceOnlyDifference('a\n  b\n', 'a\n\tb\n')).toBe(true);
    expect(hasWhitespaceOnlyDifference('key=value\n', 'key=other\n')).toBe(false);

    const snapshot = evaluateDiffComputationResult({
      originalLf: 'server_port = 8080\n',
      modifiedLf: 'server_port = 8080  \n',
      lineChanges: [
        {
          originalStartLineNumber: 1,
          originalEndLineNumber: 1,
          modifiedStartLineNumber: 1,
          modifiedEndLineNumber: 1,
          charChanges: undefined,
        },
      ],
    });

    expect(snapshot.status).toBe('ready');
    expect(snapshot.hasChanges).toBe(true);
    expect(snapshot.hasWhitespaceOnlyChange).toBe(true);
    expect(snapshot.stats).toEqual({ added: 0, modified: 1, removed: 0, hunks: 1 });
  });

  it('never represents timed-out, quitEarly, or incomplete diffs as zero changes', () => {
    const timedOut = evaluateDiffComputationResult({
      originalLf: 'a\n',
      modifiedLf: 'b\n',
      lineChanges: [],
      timedOut: true,
    });
    expect(timedOut.status).toBe('timedOut');
    expect(timedOut.hasChanges).toBe(true);
    expect(formatDiffStatsSummary(timedOut)).toContain('timed out');

    const quitEarly = evaluateDiffComputationResult({
      originalLf: 'a\n',
      modifiedLf: 'b\n',
      lineChanges: null,
      quitEarly: true,
    });
    expect(quitEarly.status).toBe('timedOut');
    expect(quitEarly.hasChanges).toBe(true);

    const incompleteMismatch = evaluateDiffComputationResult({
      originalLf: 'line1\n',
      modifiedLf: 'line1\nline2',
      lineChanges: [],
    });
    expect(incompleteMismatch.status).toBe('incomplete');
    expect(incompleteMismatch.hasChanges).toBe(true);
    expect(incompleteMismatch.hasTrailingNewlineChange).toBe(true);
    expect(formatDiffStatsSummary(incompleteMismatch)).toContain('incomplete');
  });

  it('tracks Unicode, BOM, CRLF, final newline, and 1 MiB / 1.5 MiB limits accurately', () => {
    const line = '€'.repeat(50) + '\n'; // 151 UTF-8 bytes + 1 LF
    // ~1.1 MiB encoded text (> 1 MiB remote save cap, < 1.5 MiB local cap)
    const mediumLarge = line.repeat(7_600);
    const medSem = describeEncodingSemantics('crLf', true, 'init\n', mediumLarge);

    expect(medSem.bom).toBe(true);
    expect(medSem.newline).toBe('crLf');
    expect(medSem.remotePayloadLimitBytes).toBe(MAX_EDITOR_PAYLOAD_BYTES);
    expect(medSem.localBufferLimitBytes).toBe(MAX_LOCAL_BUFFER_BYTES);
    expect(medSem.encodedBytes).toBeGreaterThan(MAX_EDITOR_PAYLOAD_BYTES);
    expect(medSem.encodedBytes).toBeLessThan(MAX_LOCAL_BUFFER_BYTES);
    expect(medSem.canHoldLocally).toBe(true);
    expect(medSem.canSaveRemotely).toBe(false);
    expect(medSem.limitReason).toContain('1 MiB');

    // Over 1.5 MiB local ceiling
    const overLocal = line.repeat(11_000);
    const overSem = describeEncodingSemantics('lf', false, 'init\n', overLocal);
    expect(overSem.canHoldLocally).toBe(false);
    expect(overSem.canSaveRemotely).toBe(false);

    // Final newline preserved vs removed
    const noNl = describeEncodingSemantics('lf', false, 'alpha\nbeta\n', 'alpha\nbeta');
    expect(noNl.originalHasTrailingNewline).toBe(true);
    expect(noNl.modifiedHasTrailingNewline).toBe(false);
    expect(noNl.trailingNewlineChanged).toBe(true);
  });
});
