import type { TextNewline } from '@ubgops/protocol';
import type { monaco } from './monacoSetup';
import {
  MAX_EDITOR_PAYLOAD_BYTES,
  MAX_LOCAL_BUFFER_BYTES,
  validateEditableText,
} from './textCodec';

export type DiffLayoutMode = 'side-by-side' | 'inline';

export type DiffComputeStatus =
  | 'idle'
  | 'computing'
  | 'ready'
  | 'timedOut'
  | 'incomplete'
  | 'error';

export interface DiffLineStats {
  readonly added: number;
  readonly modified: number;
  readonly removed: number;
  readonly hunks: number;
}

export interface DiffComputationSnapshot {
  readonly status: DiffComputeStatus;
  readonly stats: DiffLineStats;
  readonly hasChanges: boolean;
  readonly hasWhitespaceOnlyChange: boolean;
  readonly hasTrailingNewlineChange: boolean;
  readonly errorReason: string | null;
}

export interface DiffEncodingSemantics {
  readonly newline: TextNewline;
  readonly bom: boolean;
  readonly originalHasTrailingNewline: boolean;
  readonly modifiedHasTrailingNewline: boolean;
  readonly trailingNewlineChanged: boolean;
  readonly encodedBytes: number;
  readonly lfUtf8Bytes: number;
  readonly canHoldLocally: boolean;
  readonly canSaveRemotely: boolean;
  readonly limitReason: string | null;
  readonly remotePayloadLimitBytes: number;
  readonly localBufferLimitBytes: number;
}

export const EMPTY_DIFF_STATS: DiffLineStats = {
  added: 0,
  modified: 0,
  removed: 0,
  hunks: 0,
};

export function createInitialDiffSnapshot(
  status: DiffComputeStatus = 'idle',
  hasChanges = false,
): DiffComputationSnapshot {
  return {
    status,
    stats: EMPTY_DIFF_STATS,
    hasChanges,
    hasWhitespaceOnlyChange: false,
    hasTrailingNewlineChange: false,
    errorReason: null,
  };
}

export function computeDiffStatsFromLineChanges(
  lineChanges: readonly monaco.editor.ILineChange[],
): DiffLineStats {
  let added = 0;
  let modified = 0;
  let removed = 0;

  for (const change of lineChanges) {
    const originalCount =
      change.originalEndLineNumber === 0
        ? 0
        : Math.max(1, change.originalEndLineNumber - change.originalStartLineNumber + 1);
    const modifiedCount =
      change.modifiedEndLineNumber === 0
        ? 0
        : Math.max(1, change.modifiedEndLineNumber - change.modifiedStartLineNumber + 1);
    const paired = Math.min(originalCount, modifiedCount);
    modified += paired;
    added += modifiedCount - paired;
    removed += originalCount - paired;
  }

  return {
    added,
    modified,
    removed,
    hunks: lineChanges.length,
  };
}

export function hasWhitespaceOnlyDifference(originalLf: string, modifiedLf: string): boolean {
  if (originalLf === modifiedLf) return false;
  return originalLf.replace(/\s+/g, '') === modifiedLf.replace(/\s+/g, '');
}

export function evaluateDiffComputationResult(input: {
  originalLf: string;
  modifiedLf: string;
  lineChanges: readonly monaco.editor.ILineChange[] | null;
  quitEarly?: boolean;
  timedOut?: boolean;
  errorReason?: string | null;
}): DiffComputationSnapshot {
  const {
    originalLf,
    modifiedLf,
    lineChanges,
    quitEarly = false,
    timedOut = false,
    errorReason = null,
  } = input;
  const rawChanged = originalLf !== modifiedLf;
  const hasTrailingNewlineChange = originalLf.endsWith('\n') !== modifiedLf.endsWith('\n');
  const hasWhitespaceOnlyChange = hasWhitespaceOnlyDifference(originalLf, modifiedLf);

  if (errorReason) {
    return {
      status: 'error',
      stats: lineChanges ? computeDiffStatsFromLineChanges(lineChanges) : EMPTY_DIFF_STATS,
      hasChanges: rawChanged,
      hasWhitespaceOnlyChange,
      hasTrailingNewlineChange,
      errorReason,
    };
  }

  if (timedOut || quitEarly) {
    return {
      status: 'timedOut',
      stats: lineChanges ? computeDiffStatsFromLineChanges(lineChanges) : EMPTY_DIFF_STATS,
      hasChanges: rawChanged || Boolean(lineChanges && lineChanges.length > 0),
      hasWhitespaceOnlyChange,
      hasTrailingNewlineChange,
      errorReason: null,
    };
  }

  if (lineChanges === null) {
    return {
      status: 'incomplete',
      stats: EMPTY_DIFF_STATS,
      hasChanges: rawChanged,
      hasWhitespaceOnlyChange,
      hasTrailingNewlineChange,
      errorReason: null,
    };
  }

  if (lineChanges.length === 0 && rawChanged) {
    // Fail-closed: never report an empty diff as zero changes when underlying text differs.
    return {
      status: 'incomplete',
      stats: EMPTY_DIFF_STATS,
      hasChanges: true,
      hasWhitespaceOnlyChange,
      hasTrailingNewlineChange,
      errorReason: null,
    };
  }

  const stats = computeDiffStatsFromLineChanges(lineChanges);
  return {
    status: 'ready',
    stats,
    hasChanges: stats.hunks > 0,
    hasWhitespaceOnlyChange,
    hasTrailingNewlineChange,
    errorReason: null,
  };
}

export function describeEncodingSemantics(
  newline: TextNewline,
  bom: boolean,
  originalLf: string,
  modifiedLf: string,
): DiffEncodingSemantics {
  const validation = validateEditableText(modifiedLf, newline, bom);
  const originalHasTrailingNewline = originalLf.endsWith('\n');
  const modifiedHasTrailingNewline = modifiedLf.endsWith('\n');
  return {
    newline,
    bom,
    originalHasTrailingNewline,
    modifiedHasTrailingNewline,
    trailingNewlineChanged: originalHasTrailingNewline !== modifiedHasTrailingNewline,
    encodedBytes: validation.metrics.encodedBytes,
    lfUtf8Bytes: validation.metrics.lfUtf8Bytes,
    canHoldLocally: validation.canHoldLocally,
    canSaveRemotely: validation.canSave,
    limitReason: validation.reason,
    remotePayloadLimitBytes: MAX_EDITOR_PAYLOAD_BYTES,
    localBufferLimitBytes: MAX_LOCAL_BUFFER_BYTES,
  };
}

export function formatDiffStatsSummary(snapshot: DiffComputationSnapshot): string {
  if (snapshot.status === 'idle' || snapshot.status === 'computing') {
    return snapshot.hasChanges ? 'Computing diff (changes detected)…' : 'Computing diff…';
  }
  if (snapshot.status === 'timedOut') {
    return 'Diff timed out — result incomplete';
  }
  if (snapshot.status === 'incomplete') {
    return snapshot.hasChanges ? 'Diff incomplete — changes present' : 'Diff incomplete';
  }
  if (snapshot.status === 'error') {
    return snapshot.errorReason ? `Diff error: ${snapshot.errorReason}` : 'Diff computation failed';
  }
  if (!snapshot.hasChanges || snapshot.stats.hunks === 0) {
    return 'No changes';
  }
  const { added, modified, removed, hunks } = snapshot.stats;
  const hunkLabel = hunks === 1 ? '1 hunk' : `${hunks} hunks`;
  return `+${added} added · ~${modified} modified · -${removed} removed (${hunkLabel})`;
}
