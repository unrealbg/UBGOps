import type { TextNewline } from '@ubgops/protocol';
import { validateEditableText, type EditableTextValidation } from './textCodec';

export const MAX_THREE_WAY_MERGE_LINES = 25_000;
export const MAX_THREE_WAY_COMBINED_BYTES = 4_718_592;
export const MAX_MYERS_EDIT_DISTANCE = 512;
export const MAX_MYERS_WORK_STEPS = 2_000_000;

export interface MergeEncodingMetadata {
  readonly newline: TextNewline;
  readonly bom: boolean;
}

export interface EncodingDifferenceSummary {
  readonly base: MergeEncodingMetadata;
  readonly local: MergeEncodingMetadata;
  readonly remote: MergeEncodingMetadata;
  readonly baseHasTrailingNewline: boolean;
  readonly localHasTrailingNewline: boolean;
  readonly remoteHasTrailingNewline: boolean;
  readonly newlineDiffers: boolean;
  readonly bomDiffers: boolean;
  readonly trailingNewlineDiffers: boolean;
  readonly differs: boolean;
  readonly targetNewline: TextNewline;
  readonly targetBom: boolean;
  readonly summary: string;
}

export interface MergeConflictRegion {
  readonly id: string;
  readonly index: number;
  readonly baseStartLine: number;
  readonly baseEndLine: number;
  readonly baseText: string;
  readonly localText: string;
  readonly remoteText: string;
}

export type ThreeWayMergeSegment =
  | {
      readonly kind: 'resolved';
      readonly text: string;
      readonly source: 'base' | 'local' | 'remote' | 'bothIdentical';
    }
  | {
      readonly kind: 'conflict';
      readonly region: MergeConflictRegion;
    };

export type MergeFallbackReason =
  | 'lineBoundExceeded'
  | 'byteBoundExceeded'
  | 'complexityBoundExceeded';

export interface ThreeWayMergeResult {
  readonly segments: readonly ThreeWayMergeSegment[];
  readonly conflicts: readonly MergeConflictRegion[];
  readonly autoResolvedCount: number;
  readonly identicalConcurrentCount: number;
  readonly hasAutoComposedChanges: boolean;
  readonly fallbackToManual: boolean;
  readonly fallbackReason: MergeFallbackReason | null;
  readonly encodingDiff: EncodingDifferenceSummary;
}

export type ConflictRegionChoice =
  | 'unresolved'
  | 'local'
  | 'remote'
  | 'bothLocalFirst'
  | 'bothRemoteFirst';

export interface ComposedConflictResolution {
  readonly unresolvedCount: number;
  readonly resolvedText: string | null;
  readonly validation: EditableTextValidation | null;
  readonly canApply: boolean;
  readonly hasLocalOnlyChangesFromRemote: boolean;
}

export interface ComputeThreeWayMergeInput {
  readonly baseText: string;
  readonly localText: string;
  readonly remoteText: string;
  readonly baseEncoding: MergeEncodingMetadata;
  readonly localEncoding: MergeEncodingMetadata;
  readonly remoteEncoding: MergeEncodingMetadata;
}

interface LineEdit {
  readonly baseStart: number;
  readonly baseEnd: number;
  readonly inserted: readonly string[];
}

interface DiffWorkBudget {
  stepsRemaining: number;
}

class DiffComplexityBoundError extends Error {
  constructor() {
    super('Myers diff complexity bound exceeded');
  }
}

const utf8Encoder = new TextEncoder();

export function tokenizeLinesLf(text: string): string[] {
  if (text.length === 0) return [];
  const tokens: string[] = [];
  let start = 0;
  while (start < text.length) {
    const nl = text.indexOf('\n', start);
    if (nl === -1) {
      tokens.push(text.slice(start));
      break;
    }
    tokens.push(text.slice(start, nl + 1));
    start = nl + 1;
  }
  return tokens;
}

export function describeThreeWayEncodingDiff(
  input: ComputeThreeWayMergeInput,
): EncodingDifferenceSummary {
  const baseHasTrailingNewline = input.baseText.endsWith('\n');
  const localHasTrailingNewline = input.localText.endsWith('\n');
  const remoteHasTrailingNewline = input.remoteText.endsWith('\n');
  const newlineDiffers =
    input.baseEncoding.newline !== input.localEncoding.newline ||
    input.baseEncoding.newline !== input.remoteEncoding.newline ||
    input.localEncoding.newline !== input.remoteEncoding.newline;
  const bomDiffers =
    input.baseEncoding.bom !== input.localEncoding.bom ||
    input.baseEncoding.bom !== input.remoteEncoding.bom ||
    input.localEncoding.bom !== input.remoteEncoding.bom;
  const trailingNewlineDiffers =
    baseHasTrailingNewline !== localHasTrailingNewline ||
    baseHasTrailingNewline !== remoteHasTrailingNewline ||
    localHasTrailingNewline !== remoteHasTrailingNewline;
  const differs = newlineDiffers || bomDiffers || trailingNewlineDiffers;

  const fmtMeta = (meta: MergeEncodingMetadata, eofNl: boolean) =>
    `${meta.newline === 'crLf' ? 'CRLF' : 'LF'}${meta.bom ? '+BOM' : ''}${eofNl ? '' : ' (no EOF newline)'}`;

  const summary = differs
    ? `Encoding/EOF differences detected — Base: ${fmtMeta(input.baseEncoding, baseHasTrailingNewline)}, Local: ${fmtMeta(input.localEncoding, localHasTrailingNewline)}, Remote authority target: ${fmtMeta(input.remoteEncoding, remoteHasTrailingNewline)}.`
    : `Matching encoding across Base/Local/Remote: ${fmtMeta(input.remoteEncoding, remoteHasTrailingNewline)}.`;

  return {
    base: input.baseEncoding,
    local: input.localEncoding,
    remote: input.remoteEncoding,
    baseHasTrailingNewline,
    localHasTrailingNewline,
    remoteHasTrailingNewline,
    newlineDiffers,
    bomDiffers,
    trailingNewlineDiffers,
    differs,
    targetNewline: input.remoteEncoding.newline,
    targetBom: input.remoteEncoding.bom,
    summary,
  };
}

function findPatienceAnchors(
  a: readonly string[],
  aStart: number,
  aEnd: number,
  b: readonly string[],
  bStart: number,
  bEnd: number,
): Array<{ aIdx: number; bIdx: number }> {
  const aCounts = new Map<string, number>();
  const aFirst = new Map<string, number>();
  for (let i = aStart; i < aEnd; i += 1) {
    const token = a[i]!;
    const count = (aCounts.get(token) ?? 0) + 1;
    aCounts.set(token, count);
    if (count === 1) {
      aFirst.set(token, i);
    }
  }

  const bCounts = new Map<string, number>();
  const bFirst = new Map<string, number>();
  for (let j = bStart; j < bEnd; j += 1) {
    const token = b[j]!;
    const count = (bCounts.get(token) ?? 0) + 1;
    bCounts.set(token, count);
    if (count === 1) {
      bFirst.set(token, j);
    }
  }

  const candidates: Array<{ aIdx: number; bIdx: number }> = [];
  for (let i = aStart; i < aEnd; i += 1) {
    const token = a[i]!;
    if (aCounts.get(token) === 1 && bCounts.get(token) === 1) {
      candidates.push({ aIdx: aFirst.get(token)!, bIdx: bFirst.get(token)! });
    }
  }
  if (candidates.length === 0) return [];

  // Patience LIS over candidates ordered by aIdx, maximizing strictly increasing bIdx.
  const pilesLastIdx: number[] = [];
  const prevIdx = new Int32Array(candidates.length).fill(-1);
  for (let i = 0; i < candidates.length; i += 1) {
    const bVal = candidates[i]!.bIdx;
    let lo = 0;
    let hi = pilesLastIdx.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (candidates[pilesLastIdx[mid]!]!.bIdx < bVal) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    if (lo > 0) {
      prevIdx[i] = pilesLastIdx[lo - 1]!;
    }
    pilesLastIdx[lo] = i;
  }

  const lis: Array<{ aIdx: number; bIdx: number }> = [];
  let cur = pilesLastIdx.length > 0 ? pilesLastIdx[pilesLastIdx.length - 1]! : -1;
  while (cur !== -1) {
    lis.push(candidates[cur]!);
    cur = prevIdx[cur]!;
  }
  lis.reverse();
  return lis;
}

function diffRangeBounded(
  a: readonly string[],
  aStart: number,
  aEnd: number,
  b: readonly string[],
  bStart: number,
  bEnd: number,
  budget: DiffWorkBudget,
  usePatienceAnchors: boolean,
): LineEdit[] {
  // O(N) common prefix/suffix trim keeps untouched regions free of Myers memory.
  while (aStart < aEnd && bStart < bEnd && a[aStart] === b[bStart]) {
    aStart += 1;
    bStart += 1;
  }
  while (aStart < aEnd && bStart < bEnd && a[aEnd - 1] === b[bEnd - 1]) {
    aEnd -= 1;
    bEnd -= 1;
  }

  const n = aEnd - aStart;
  const m = bEnd - bStart;
  if (n === 0 && m === 0) return [];
  if (n === 0 || m === 0) {
    return [
      {
        baseStart: aStart,
        baseEnd: aEnd,
        inserted: b.slice(bStart, bEnd),
      },
    ];
  }

  if (usePatienceAnchors && n + m > 32) {
    const anchors = findPatienceAnchors(a, aStart, aEnd, b, bStart, bEnd);
    if (anchors.length > 0) {
      const combined: LineEdit[] = [];
      let curA = aStart;
      let curB = bStart;
      for (const anchor of anchors) {
        if (curA < anchor.aIdx || curB < anchor.bIdx) {
          combined.push(
            ...diffRangeBounded(a, curA, anchor.aIdx, b, curB, anchor.bIdx, budget, false),
          );
        }
        curA = anchor.aIdx + 1;
        curB = anchor.bIdx + 1;
      }
      if (curA < aEnd || curB < bEnd) {
        combined.push(...diffRangeBounded(a, curA, aEnd, b, curB, bEnd, budget, false));
      }
      return mergeAdjacentEdits(combined);
    }
  }

  const maxD = Math.min(n + m, MAX_MYERS_EDIT_DISTANCE);
  const offset = maxD;
  const v = new Int32Array(2 * maxD + 1);
  v[offset + 1] = 0;
  const traceSlices: Int32Array[] = [];
  let foundD = -1;

  for (let d = 0; d <= maxD; d += 1) {
    const slice = new Int32Array(2 * d + 1);
    for (let k = -d; k <= d; k += 2) {
      budget.stepsRemaining -= 1;
      if (budget.stepsRemaining <= 0) {
        throw new DiffComplexityBoundError();
      }
      let x: number;
      if (k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!)) {
        x = v[offset + k + 1]!;
      } else {
        x = v[offset + k - 1]! + 1;
      }
      let y = x - k;
      while (x < n && y < m && a[aStart + x] === b[bStart + y]) {
        budget.stepsRemaining -= 1;
        if (budget.stepsRemaining <= 0) {
          throw new DiffComplexityBoundError();
        }
        x += 1;
        y += 1;
      }
      v[offset + k] = x;
      slice[d + k] = x;
      if (x >= n && y >= m) {
        traceSlices.push(slice);
        foundD = d;
        break;
      }
    }
    if (foundD !== -1) break;
    traceSlices.push(slice);
  }

  if (foundD === -1) {
    throw new DiffComplexityBoundError();
  }

  const ops: Array<{ type: 'del' | 'ins' | 'eq'; aPos: number; bPos: number }> = [];
  let x = n;
  let y = m;
  for (let d = foundD; d > 0; d -= 1) {
    const k = x - y;
    const prev = traceSlices[d - 1]!;
    const prevD = d - 1;
    let prevK: number;
    if (k === -d || (k !== d && prev[prevD + k - 1]! < prev[prevD + k + 1]!)) {
      prevK = k + 1;
    } else {
      prevK = k - 1;
    }
    const prevX = prev[prevD + prevK]!;
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      ops.push({ type: 'eq', aPos: x - 1, bPos: y - 1 });
      x -= 1;
      y -= 1;
    }
    if (x > prevX) {
      ops.push({ type: 'del', aPos: prevX, bPos: prevY });
    } else if (y > prevY) {
      ops.push({ type: 'ins', aPos: prevX, bPos: prevY });
    }
    x = prevX;
    y = prevY;
  }
  while (x > 0 && y > 0) {
    ops.push({ type: 'eq', aPos: x - 1, bPos: y - 1 });
    x -= 1;
    y -= 1;
  }
  ops.reverse();

  const edits: LineEdit[] = [];
  let curBaseStart = -1;
  let curBaseEnd = -1;
  let curInserted: string[] = [];
  const flush = () => {
    if (curBaseStart !== -1) {
      edits.push({
        baseStart: aStart + curBaseStart,
        baseEnd: aStart + curBaseEnd,
        inserted: curInserted,
      });
      curBaseStart = -1;
      curBaseEnd = -1;
      curInserted = [];
    }
  };

  for (const op of ops) {
    if (op.type === 'eq') {
      flush();
    } else if (op.type === 'del') {
      if (curBaseStart === -1) {
        curBaseStart = op.aPos;
        curBaseEnd = op.aPos + 1;
      } else {
        curBaseEnd = Math.max(curBaseEnd, op.aPos + 1);
      }
    } else {
      if (curBaseStart === -1) {
        curBaseStart = op.aPos;
        curBaseEnd = op.aPos;
      }
      curInserted.push(b[bStart + op.bPos]!);
    }
  }
  flush();
  return edits;
}

function mergeAdjacentEdits(edits: readonly LineEdit[]): LineEdit[] {
  if (edits.length <= 1) return [...edits];
  const merged: LineEdit[] = [];
  for (const edit of edits) {
    const prev = merged[merged.length - 1];
    if (prev && prev.baseEnd === edit.baseStart) {
      merged[merged.length - 1] = {
        baseStart: prev.baseStart,
        baseEnd: edit.baseEnd,
        inserted: [...prev.inserted, ...edit.inserted],
      };
    } else {
      merged.push(edit);
    }
  }
  return merged;
}

function isRepeatedBoundaryAmbiguity(
  insertion: LineEdit,
  otherEdit: LineEdit,
  baseTokens: readonly string[],
): boolean {
  const pos = insertion.baseStart;
  if (otherEdit.inserted.length === 0 && (pos === otherEdit.baseStart || pos === otherEdit.baseEnd)) {
    // Insertion right adjacent to a pure deletion may anchor on either side of repeated lines.
    return true;
  }
  if (
    pos === otherEdit.baseEnd &&
    otherEdit.inserted.length > 0 &&
    !otherEdit.inserted[otherEdit.inserted.length - 1]!.endsWith('\n')
  ) {
    // Adjacent edit removed/omits its trailing newline right before this insertion: joining would fuse lines.
    return true;
  }
  const insertedSet = new Set(insertion.inserted);
  const adjacentBefore = pos > 0 ? baseTokens[pos - 1] : undefined;
  const adjacentAt = pos < baseTokens.length ? baseTokens[pos] : undefined;
  if (adjacentBefore && (!adjacentBefore.endsWith('\n') || insertedSet.has(adjacentBefore))) {
    return true;
  }
  if (adjacentAt && insertedSet.has(adjacentAt)) {
    return true;
  }
  const otherStartTok =
    otherEdit.baseStart < otherEdit.baseEnd ? baseTokens[otherEdit.baseStart] : undefined;
  const otherEndTok =
    otherEdit.baseStart < otherEdit.baseEnd ? baseTokens[otherEdit.baseEnd - 1] : undefined;
  if (adjacentBefore && otherStartTok && adjacentBefore === otherStartTok) return true;
  if (adjacentAt && otherEndTok && adjacentAt === otherEndTok) return true;
  return false;
}

interface EditEnvelope {
  readonly envStart: number;
  readonly envEnd: number;
}

function computeEditEnvelopes(
  edits: readonly LineEdit[],
  baseTokens: readonly string[],
): EditEnvelope[] {
  return edits.map((edit, idx) => {
    const prev = idx > 0 ? edits[idx - 1]! : null;
    const next = idx + 1 < edits.length ? edits[idx + 1]! : null;
    const minBound = prev ? prev.baseEnd : 0;
    const maxBound = next ? next.baseStart : baseTokens.length;

    if (edit.inserted.length === 0 && edit.baseEnd > edit.baseStart) {
      let leftStart = edit.baseStart;
      let leftEnd = edit.baseEnd;
      while (
        leftStart > minBound &&
        baseTokens[leftStart - 1] === baseTokens[leftEnd - 1]
      ) {
        leftStart -= 1;
        leftEnd -= 1;
      }
      let rightStart = edit.baseStart;
      let rightEnd = edit.baseEnd;
      while (
        rightEnd < maxBound &&
        baseTokens[rightStart] === baseTokens[rightEnd]
      ) {
        rightStart += 1;
        rightEnd += 1;
      }
      return { envStart: leftStart, envEnd: rightEnd };
    }

    if (edit.baseStart === edit.baseEnd && edit.inserted.length > 0) {
      const firstToken = edit.inserted[0]!;
      const uniformTokenRun = edit.inserted.every((tok) => tok === firstToken);
      if (uniformTokenRun) {
        let leftStart = edit.baseStart;
        while (leftStart > minBound && baseTokens[leftStart - 1] === firstToken) {
          leftStart -= 1;
        }
        let rightEnd = edit.baseStart;
        while (rightEnd < maxBound && baseTokens[rightEnd] === firstToken) {
          rightEnd += 1;
        }
        return { envStart: leftStart, envEnd: rightEnd };
      }
    }

    return { envStart: edit.baseStart, envEnd: edit.baseEnd };
  });
}

function insertionInteractsWithRange(
  ins: LineEdit,
  envIns: EditEnvelope,
  other: LineEdit,
  envOther: EditEnvelope,
  baseTokens: readonly string[],
): boolean {
  if (envOther.envStart < ins.baseStart && ins.baseStart < envOther.envEnd) {
    return true;
  }
  if (envIns.envStart < envOther.envEnd && envOther.envStart < envIns.envEnd) {
    return true;
  }
  if (ins.baseStart === other.baseStart || ins.baseStart === other.baseEnd) {
    if (isRepeatedBoundaryAmbiguity(ins, other, baseTokens)) {
      return true;
    }
  }
  if (envOther.envStart !== other.baseStart || envOther.envEnd !== other.baseEnd) {
    const widenedOther: LineEdit = {
      ...other,
      baseStart: envOther.envStart,
      baseEnd: envOther.envEnd,
    };
    if (
      (ins.baseStart === envOther.envStart || ins.baseStart === envOther.envEnd) &&
      isRepeatedBoundaryAmbiguity(ins, widenedOther, baseTokens)
    ) {
      return true;
    }
  }
  return false;
}

function editsInteract(
  a: LineEdit,
  b: LineEdit,
  baseTokens: readonly string[],
  envA: EditEnvelope = { envStart: a.baseStart, envEnd: a.baseEnd },
  envB: EditEnvelope = { envStart: b.baseStart, envEnd: b.baseEnd },
): boolean {
  const aPureInsert = a.baseStart === a.baseEnd;
  const bPureInsert = b.baseStart === b.baseEnd;

  if (aPureInsert && bPureInsert) {
    if (a.baseStart === b.baseStart) return true;
    if (envA.envStart < envA.envEnd || envB.envStart < envB.envEnd) {
      return Math.max(envA.envStart, envB.envStart) <= Math.min(envA.envEnd, envB.envEnd);
    }
    return false;
  }
  if (aPureInsert) {
    return insertionInteractsWithRange(a, envA, b, envB, baseTokens);
  }
  if (bPureInsert) {
    return insertionInteractsWithRange(b, envB, a, envA, baseTokens);
  }
  if (Math.max(envA.envStart, envB.envStart) < Math.min(envA.envEnd, envB.envEnd)) {
    return true;
  }
  if (a.baseEnd === b.baseStart || b.baseEnd === a.baseStart) {
    const first = a.baseEnd === b.baseStart ? a : b;
    const second = a.baseEnd === b.baseStart ? b : a;
    if (
      (first.inserted.length === 0 || second.inserted.length === 0) &&
      first.baseEnd > first.baseStart &&
      second.baseEnd > second.baseStart &&
      baseTokens[first.baseEnd - 1] === baseTokens[second.baseStart]
    ) {
      return true;
    }
  }
  return false;
}

function applyEditsOverSpan(
  baseTokens: readonly string[],
  spanStart: number,
  spanEnd: number,
  edits: readonly LineEdit[],
): string {
  const parts: string[] = [];
  let cursor = spanStart;
  for (const edit of edits) {
    while (cursor < edit.baseStart) {
      parts.push(baseTokens[cursor]!);
      cursor += 1;
    }
    for (const ins of edit.inserted) {
      parts.push(ins);
    }
    cursor = Math.max(cursor, edit.baseEnd);
  }
  while (cursor < spanEnd) {
    parts.push(baseTokens[cursor]!);
    cursor += 1;
  }
  return parts.join('');
}

function buildFallbackResult(
  input: ComputeThreeWayMergeInput,
  baseTokenCount: number,
  reason: MergeFallbackReason,
  encodingDiff: EncodingDifferenceSummary,
): ThreeWayMergeResult {
  if (input.localText === input.remoteText) {
    return {
      segments: [
        {
          kind: 'resolved',
          text: input.localText,
          source: input.localText === input.baseText ? 'base' : 'bothIdentical',
        },
      ],
      conflicts: [],
      autoResolvedCount: input.localText === input.baseText ? 0 : 1,
      identicalConcurrentCount: input.localText === input.baseText ? 0 : 1,
      hasAutoComposedChanges: input.localText !== input.baseText,
      fallbackToManual: false,
      fallbackReason: null,
      encodingDiff,
    };
  }
  if (input.localText === input.baseText) {
    return {
      segments: [{ kind: 'resolved', text: input.remoteText, source: 'remote' }],
      conflicts: [],
      autoResolvedCount: 1,
      identicalConcurrentCount: 0,
      hasAutoComposedChanges: true,
      fallbackToManual: false,
      fallbackReason: null,
      encodingDiff,
    };
  }
  if (input.remoteText === input.baseText) {
    return {
      segments: [{ kind: 'resolved', text: input.localText, source: 'local' }],
      conflicts: [],
      autoResolvedCount: 1,
      identicalConcurrentCount: 0,
      hasAutoComposedChanges: true,
      fallbackToManual: false,
      fallbackReason: null,
      encodingDiff,
    };
  }
  const region: MergeConflictRegion = {
    id: 'conflict-1',
    index: 0,
    baseStartLine: 1,
    baseEndLine: Math.max(1, baseTokenCount),
    baseText: input.baseText,
    localText: input.localText,
    remoteText: input.remoteText,
  };
  return {
    segments: [{ kind: 'conflict', region }],
    conflicts: [region],
    autoResolvedCount: 0,
    identicalConcurrentCount: 0,
    hasAutoComposedChanges: false,
    fallbackToManual: true,
    fallbackReason: reason,
    encodingDiff,
  };
}

export function computeThreeWayMerge(input: ComputeThreeWayMergeInput): ThreeWayMergeResult {
  const encodingDiff = describeThreeWayEncodingDiff(input);

  const combinedBytes =
    utf8Encoder.encode(input.baseText).length +
    utf8Encoder.encode(input.localText).length +
    utf8Encoder.encode(input.remoteText).length;

  const baseTokens = tokenizeLinesLf(input.baseText);
  if (combinedBytes > MAX_THREE_WAY_COMBINED_BYTES) {
    return buildFallbackResult(input, baseTokens.length, 'byteBoundExceeded', encodingDiff);
  }

  const localTokens = tokenizeLinesLf(input.localText);
  const remoteTokens = tokenizeLinesLf(input.remoteText);
  if (
    baseTokens.length > MAX_THREE_WAY_MERGE_LINES ||
    localTokens.length > MAX_THREE_WAY_MERGE_LINES ||
    remoteTokens.length > MAX_THREE_WAY_MERGE_LINES
  ) {
    return buildFallbackResult(input, baseTokens.length, 'lineBoundExceeded', encodingDiff);
  }

  // Exact fast-paths require zero Myers work and handle all trivial agreements cleanly.
  if (input.localText === input.remoteText) {
    return {
      segments: [
        {
          kind: 'resolved',
          text: input.localText,
          source: input.localText === input.baseText ? 'base' : 'bothIdentical',
        },
      ],
      conflicts: [],
      autoResolvedCount: input.localText === input.baseText ? 0 : 1,
      identicalConcurrentCount: input.localText === input.baseText ? 0 : 1,
      hasAutoComposedChanges: input.localText !== input.baseText,
      fallbackToManual: false,
      fallbackReason: null,
      encodingDiff,
    };
  }
  if (input.localText === input.baseText) {
    return {
      segments: [{ kind: 'resolved', text: input.remoteText, source: 'remote' }],
      conflicts: [],
      autoResolvedCount: 1,
      identicalConcurrentCount: 0,
      hasAutoComposedChanges: true,
      fallbackToManual: false,
      fallbackReason: null,
      encodingDiff,
    };
  }
  if (input.remoteText === input.baseText) {
    return {
      segments: [{ kind: 'resolved', text: input.localText, source: 'local' }],
      conflicts: [],
      autoResolvedCount: 1,
      identicalConcurrentCount: 0,
      hasAutoComposedChanges: true,
      fallbackToManual: false,
      fallbackReason: null,
      encodingDiff,
    };
  }

  let localEdits: LineEdit[];
  let remoteEdits: LineEdit[];
  try {
    const budget: DiffWorkBudget = { stepsRemaining: MAX_MYERS_WORK_STEPS };
    localEdits = diffRangeBounded(
      baseTokens,
      0,
      baseTokens.length,
      localTokens,
      0,
      localTokens.length,
      budget,
      true,
    );
    remoteEdits = diffRangeBounded(
      baseTokens,
      0,
      baseTokens.length,
      remoteTokens,
      0,
      remoteTokens.length,
      budget,
      true,
    );
  } catch (err) {
    if (err instanceof DiffComplexityBoundError) {
      return buildFallbackResult(
        input,
        baseTokens.length,
        'complexityBoundExceeded',
        encodingDiff,
      );
    }
    throw err;
  }

  const segments: ThreeWayMergeSegment[] = [];
  const conflicts: MergeConflictRegion[] = [];
  let autoResolvedCount = 0;
  let identicalConcurrentCount = 0;

  const pushResolved = (
    text: string,
    source: 'base' | 'local' | 'remote' | 'bothIdentical',
  ) => {
    if (text.length === 0) return;
    const prev = segments[segments.length - 1];
    if (prev && prev.kind === 'resolved' && prev.source === source) {
      segments[segments.length - 1] = {
        kind: 'resolved',
        text: prev.text + text,
        source,
      };
    } else {
      segments.push({ kind: 'resolved', text, source });
    }
  };

  const localEnvelopes = computeEditEnvelopes(localEdits, baseTokens);
  const remoteEnvelopes = computeEditEnvelopes(remoteEdits, baseTokens);

  let baseCursor = 0;
  let lIdx = 0;
  let rIdx = 0;

  while (lIdx < localEdits.length || rIdx < remoteEdits.length) {
    const nextL = localEdits[lIdx];
    const nextR = remoteEdits[rIdx];
    const nextLEnv = nextL ? localEnvelopes[lIdx]! : undefined;
    const nextREnv = nextR ? remoteEnvelopes[rIdx]! : undefined;

    if (nextL && (!nextR || nextL.baseStart < nextR.baseStart || (nextL.baseStart === nextR.baseStart && nextL.baseEnd < nextR.baseEnd))) {
      if (!nextR || !editsInteract(nextL, nextR, baseTokens, nextLEnv, nextREnv)) {
        if (baseCursor < nextL.baseStart) {
          pushResolved(baseTokens.slice(baseCursor, nextL.baseStart).join(''), 'base');
        }
        pushResolved(nextL.inserted.join(''), 'local');
        autoResolvedCount += 1;
        baseCursor = nextL.baseEnd;
        lIdx += 1;
        continue;
      }
    }

    if (nextR && (!nextL || nextR.baseStart < nextL.baseStart || (nextR.baseStart === nextL.baseStart && nextR.baseEnd < nextL.baseEnd))) {
      if (!nextL || !editsInteract(nextL, nextR, baseTokens, nextLEnv, nextREnv)) {
        if (baseCursor < nextR.baseStart) {
          pushResolved(baseTokens.slice(baseCursor, nextR.baseStart).join(''), 'base');
        }
        pushResolved(nextR.inserted.join(''), 'remote');
        autoResolvedCount += 1;
        baseCursor = nextR.baseEnd;
        rIdx += 1;
        continue;
      }
    }

    // Both sides interact over a synchronized span; expand until neither side interacts further.
    let spanStart = Math.min(nextL!.baseStart, nextR!.baseStart);
    let spanEnd = Math.max(nextL!.baseEnd, nextR!.baseEnd);
    const groupLocal: LineEdit[] = [];
    const groupRemote: LineEdit[] = [];
    const groupLocalEnvs: EditEnvelope[] = [];
    const groupRemoteEnvs: EditEnvelope[] = [];

    if (nextL!.baseStart <= nextR!.baseStart) {
      groupLocal.push(nextL!);
      groupLocalEnvs.push(nextLEnv!);
      lIdx += 1;
    } else {
      groupRemote.push(nextR!);
      groupRemoteEnvs.push(nextREnv!);
      rIdx += 1;
    }

    let expanded = true;
    while (expanded) {
      expanded = false;
      if (lIdx < localEdits.length) {
        const candL = localEdits[lIdx]!;
        const candLEnv = localEnvelopes[lIdx]!;
        const interactsWithGroup =
          groupRemote.some((r, idx) =>
            editsInteract(candL, r, baseTokens, candLEnv, groupRemoteEnvs[idx]!),
          ) || candL.baseStart < spanEnd;
        if (interactsWithGroup) {
          groupLocal.push(candL);
          groupLocalEnvs.push(candLEnv);
          spanStart = Math.min(spanStart, candL.baseStart);
          spanEnd = Math.max(spanEnd, candL.baseEnd);
          lIdx += 1;
          expanded = true;
        }
      }
      if (rIdx < remoteEdits.length) {
        const candR = remoteEdits[rIdx]!;
        const candREnv = remoteEnvelopes[rIdx]!;
        const interactsWithGroup =
          groupLocal.some((l, idx) =>
            editsInteract(l, candR, baseTokens, groupLocalEnvs[idx]!, candREnv),
          ) || candR.baseStart < spanEnd;
        if (interactsWithGroup) {
          groupRemote.push(candR);
          groupRemoteEnvs.push(candREnv);
          spanStart = Math.min(spanStart, candR.baseStart);
          spanEnd = Math.max(spanEnd, candR.baseEnd);
          rIdx += 1;
          expanded = true;
        }
      }
    }

    if (baseCursor < spanStart) {
      pushResolved(baseTokens.slice(baseCursor, spanStart).join(''), 'base');
    }

    const baseSpanText = baseTokens.slice(spanStart, spanEnd).join('');
    const localSpanText = applyEditsOverSpan(baseTokens, spanStart, spanEnd, groupLocal);
    const remoteSpanText = applyEditsOverSpan(baseTokens, spanStart, spanEnd, groupRemote);

    if (localSpanText === remoteSpanText) {
      pushResolved(localSpanText, 'bothIdentical');
      autoResolvedCount += 1;
      identicalConcurrentCount += 1;
    } else {
      const baseSpanLen = spanEnd - spanStart;
      const localSlice = baseSpanLen > 1 ? tokenizeLinesLf(localSpanText) : null;
      const remoteSlice = baseSpanLen > 1 ? tokenizeLinesLf(remoteSpanText) : null;
      if (
        baseSpanLen > 1 &&
        localSlice !== null &&
        remoteSlice !== null &&
        localSlice.length === baseSpanLen &&
        remoteSlice.length === baseSpanLen
      ) {
        // Equal-length line-by-line span (e.g., consecutive non-empty replacements): resolve any
        // unchanged or identically edited lines without collapsing disjoint adjacent line edits.
        const baseSlice = baseTokens.slice(spanStart, spanEnd);
        let cStart = -1;
        const flushSubConflict = (cEnd: number) => {
          if (cStart === -1) return;
          const conflictIndex = conflicts.length;
          const region: MergeConflictRegion = {
            id: `conflict-${conflictIndex + 1}`,
            index: conflictIndex,
            baseStartLine: spanStart + cStart + 1,
            baseEndLine: Math.max(spanStart + cStart + 1, spanStart + cEnd),
            baseText: baseSlice.slice(cStart, cEnd).join(''),
            localText: localSlice.slice(cStart, cEnd).join(''),
            remoteText: remoteSlice.slice(cStart, cEnd).join(''),
          };
          conflicts.push(region);
          segments.push({ kind: 'conflict', region });
          cStart = -1;
        };
        for (let i = 0; i < baseSlice.length; i += 1) {
          const bTok = baseSlice[i]!;
          const lTok = localSlice[i]!;
          const rTok = remoteSlice[i]!;
          if (lTok === rTok) {
            flushSubConflict(i);
            if (lTok === bTok) {
              pushResolved(lTok, 'base');
            } else {
              pushResolved(lTok, 'bothIdentical');
              autoResolvedCount += 1;
              identicalConcurrentCount += 1;
            }
          } else if (lTok === bTok) {
            flushSubConflict(i);
            pushResolved(rTok, 'remote');
            autoResolvedCount += 1;
          } else if (rTok === bTok) {
            flushSubConflict(i);
            pushResolved(lTok, 'local');
            autoResolvedCount += 1;
          } else if (cStart === -1) {
            cStart = i;
          }
        }
        flushSubConflict(baseSlice.length);
      } else {
        const conflictIndex = conflicts.length;
        const region: MergeConflictRegion = {
          id: `conflict-${conflictIndex + 1}`,
          index: conflictIndex,
          baseStartLine: spanStart + 1,
          baseEndLine: Math.max(spanStart + 1, spanEnd),
          baseText: baseSpanText,
          localText: localSpanText,
          remoteText: remoteSpanText,
        };
        conflicts.push(region);
        segments.push({ kind: 'conflict', region });
      }
    }
    baseCursor = spanEnd;
  }

  if (baseCursor < baseTokens.length) {
    pushResolved(baseTokens.slice(baseCursor).join(''), 'base');
  }

  return {
    segments,
    conflicts,
    autoResolvedCount,
    identicalConcurrentCount,
    hasAutoComposedChanges: autoResolvedCount > 0 || conflicts.length > 0,
    fallbackToManual: false,
    fallbackReason: null,
    encodingDiff,
  };
}

function joinBothSides(first: string, second: string): string {
  if (first.length === 0) return second;
  if (second.length === 0) return first;
  if (first.endsWith('\n')) return first + second;
  return `${first}\n${second}`;
}

export function composeConflictResolution(
  mergeResult: ThreeWayMergeResult,
  choices: Readonly<Record<string, ConflictRegionChoice>>,
  remoteBaselineText: string,
  manualText: string | null = null,
): ComposedConflictResolution {
  const targetNewline = mergeResult.encodingDiff.targetNewline;
  const targetBom = mergeResult.encodingDiff.targetBom;

  if (manualText !== null) {
    const validation = validateEditableText(manualText, targetNewline, targetBom);
    return {
      unresolvedCount: 0,
      resolvedText: manualText,
      validation,
      canApply: validation.canHoldLocally,
      hasLocalOnlyChangesFromRemote: manualText !== remoteBaselineText,
    };
  }

  let unresolvedCount = 0;
  const resolvedParts: string[] = [];

  for (const seg of mergeResult.segments) {
    if (seg.kind === 'resolved') {
      resolvedParts.push(seg.text);
      continue;
    }
    const choice = choices[seg.region.id] ?? 'unresolved';
    if (choice === 'unresolved') {
      unresolvedCount += 1;
      continue;
    }
    if (choice === 'local') {
      resolvedParts.push(seg.region.localText);
    } else if (choice === 'remote') {
      resolvedParts.push(seg.region.remoteText);
    } else if (choice === 'bothLocalFirst') {
      resolvedParts.push(joinBothSides(seg.region.localText, seg.region.remoteText));
    } else {
      resolvedParts.push(joinBothSides(seg.region.remoteText, seg.region.localText));
    }
  }

  if (unresolvedCount > 0) {
    return {
      unresolvedCount,
      resolvedText: null,
      validation: null,
      canApply: false,
      hasLocalOnlyChangesFromRemote: true,
    };
  }

  const resolvedText = resolvedParts.join('');
  const validation = validateEditableText(resolvedText, targetNewline, targetBom);
  return {
    unresolvedCount: 0,
    resolvedText,
    validation,
    canApply: validation.canHoldLocally,
    hasLocalOnlyChangesFromRemote: resolvedText !== remoteBaselineText,
  };
}
