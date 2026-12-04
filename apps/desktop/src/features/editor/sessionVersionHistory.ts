import type { TextNewline } from '@ubgops/protocol';
import { isSessionOwnerMatching } from './editorLifecycle';
import { calculateEncodedBytes } from './textCodec';

export const MAX_HISTORY_VERSIONS_PER_DOCUMENT = 5;
export const MAX_HISTORY_AGGREGATE_BYTES = 20 * 1024 * 1024;

const utf8Encoder = new TextEncoder();

export type VersionProvenance = 'confirmedRemote' | 'localDraft' | 'uncertainOutcome';

export type VersionCaptureReason =
  | 'initialOpen'
  | 'promoteToEditable'
  | 'reloadConfirmed'
  | 'saveConfirmed'
  | 'preSaveDraft'
  | 'preRestoreCheckpoint'
  | 'preDiscardCheckpoint'
  | 'preReloadCheckpoint'
  | 'outcomeUnknown';

export interface SessionHistoryVersion {
  readonly versionId: string;
  readonly sequence: number;
  readonly documentId: string;
  readonly hostId: string;
  readonly hostSessionId: string;
  readonly sftpSessionId: string;
  readonly path: string;
  readonly provenance: VersionProvenance;
  readonly captureReason: VersionCaptureReason;
  readonly label: string;
  readonly capturedAt: string;
  readonly text: string;
  readonly payloadBytes: number;
  readonly encodedBytes: number;
  readonly newline: TextNewline;
  readonly bom: boolean;
  readonly hasTrailingNewline: boolean;
  readonly revisionDocumentId: string | null;
  readonly saveOpId: number | null;
  readonly bufferGeneration: number;
  readonly modelRevision: number;
}

export interface SessionHistoryBudgetStats {
  readonly totalVersions: number;
  readonly totalPayloadBytes: number;
  readonly maxAggregateBytes: number;
  readonly maxVersionsPerDocument: number;
  readonly documentCount: number;
  readonly evictionCount: number;
}

export interface RecordHistoryVersionInput {
  readonly documentId: string;
  readonly hostId: string;
  readonly hostSessionId: string;
  readonly sftpSessionId: string;
  readonly path: string;
  readonly provenance: VersionProvenance;
  readonly captureReason: VersionCaptureReason;
  readonly label?: string;
  readonly capturedAt?: string;
  readonly text: string;
  readonly newline: TextNewline;
  readonly bom: boolean;
  readonly revisionDocumentId?: string | null;
  readonly saveOpId?: number | null;
  readonly bufferGeneration: number;
  readonly modelRevision: number;
}

export interface HistoryEvictionContext {
  readonly openTabIds: ReadonlySet<string>;
  readonly activeTabIds: ReadonlySet<string>;
}

export function calculateHistoryPayloadBytes(text: string): number {
  return utf8Encoder.encode(text).length;
}

export function defaultVersionLabel(reason: VersionCaptureReason): string {
  switch (reason) {
    case 'initialOpen':
      return 'Initial remote open';
    case 'promoteToEditable':
      return 'Editable session baseline';
    case 'reloadConfirmed':
      return 'Confirmed remote reload';
    case 'saveConfirmed':
      return 'Confirmed remote save';
    case 'preSaveDraft':
      return 'Pre-save local draft';
    case 'preRestoreCheckpoint':
      return 'Pre-restore local draft';
    case 'preDiscardCheckpoint':
      return 'Pre-discard local draft';
    case 'preReloadCheckpoint':
      return 'Pre-reload local draft';
    case 'outcomeUnknown':
      return 'Uncertain save snapshot';
  }
}

export class SessionVersionHistoryStore {
  private readonly maxVersionsPerDocument: number;
  private readonly maxAggregateBytes: number;
  private readonly byDocument = new Map<string, SessionHistoryVersion[]>();
  private totalVersionsCount = 0;
  private totalPayloadBytesCount = 0;
  private nextSequence = 0;
  private evictionCounter = 0;

  constructor(options?: {
    maxVersionsPerDocument?: number;
    maxAggregateBytes?: number;
  }) {
    this.maxVersionsPerDocument = Math.max(
      1,
      options?.maxVersionsPerDocument ?? MAX_HISTORY_VERSIONS_PER_DOCUMENT,
    );
    this.maxAggregateBytes = Math.max(
      1,
      options?.maxAggregateBytes ?? MAX_HISTORY_AGGREGATE_BYTES,
    );
  }

  recordVersion(
    input: RecordHistoryVersionInput,
    context: HistoryEvictionContext,
  ): SessionHistoryVersion | null {
    const payloadBytes = calculateHistoryPayloadBytes(input.text);
    if (payloadBytes > this.maxAggregateBytes) {
      return null;
    }

    const existingList = this.byDocument.get(input.documentId);
    const latest =
      existingList && existingList.length > 0 ? existingList[existingList.length - 1]! : null;
    const requestedSaveOpId = input.saveOpId ?? null;

    if (
      latest &&
      latest.documentId === input.documentId &&
      latest.hostId === input.hostId &&
      latest.hostSessionId === input.hostSessionId &&
      latest.sftpSessionId === input.sftpSessionId &&
      latest.path === input.path &&
      latest.provenance === input.provenance &&
      latest.text === input.text &&
      latest.newline === input.newline &&
      latest.bom === input.bom &&
      input.provenance !== 'uncertainOutcome' &&
      (requestedSaveOpId === null || latest.saveOpId === requestedSaveOpId)
    ) {
      return latest;
    }

    const metrics = calculateEncodedBytes(input.text, input.newline, input.bom);
    const sequence = ++this.nextSequence;
    const entry: SessionHistoryVersion = {
      versionId: `svh-${sequence}`,
      sequence,
      documentId: input.documentId,
      hostId: input.hostId,
      hostSessionId: input.hostSessionId,
      sftpSessionId: input.sftpSessionId,
      path: input.path,
      provenance: input.provenance,
      captureReason: input.captureReason,
      label: input.label ?? defaultVersionLabel(input.captureReason),
      capturedAt: input.capturedAt ?? new Date().toISOString(),
      text: input.text,
      payloadBytes,
      encodedBytes: metrics.encodedBytes,
      newline: input.newline,
      bom: input.bom,
      hasTrailingNewline: input.text.endsWith('\n'),
      revisionDocumentId: input.revisionDocumentId ?? null,
      saveOpId: requestedSaveOpId,
      bufferGeneration: input.bufferGeneration,
      modelRevision: input.modelRevision,
    };

    const docList = existingList ?? [];
    if (!existingList) {
      this.byDocument.set(input.documentId, docList);
    }
    docList.push(entry);
    this.totalVersionsCount += 1;
    this.totalPayloadBytesCount += payloadBytes;

    while (docList.length > this.maxVersionsPerDocument) {
      const removed = docList.shift();
      if (!removed) break;
      this.totalVersionsCount -= 1;
      this.totalPayloadBytesCount -= removed.payloadBytes;
      this.evictionCounter += 1;
    }

    while (this.totalPayloadBytesCount > this.maxAggregateBytes) {
      const victim = this.findEvictionCandidate(entry.versionId, context);
      if (!victim) break;
      const victimList = this.byDocument.get(victim.docId);
      if (!victimList) break;
      const [removed] = victimList.splice(victim.index, 1);
      if (!removed) break;
      this.totalVersionsCount -= 1;
      this.totalPayloadBytesCount -= removed.payloadBytes;
      this.evictionCounter += 1;
      if (victimList.length === 0) {
        this.byDocument.delete(victim.docId);
      }
    }

    return entry;
  }

  /** Returns recorded versions for a document ordered newest-first (descending sequence). */
  getDocumentVersions(documentId: string): readonly SessionHistoryVersion[] {
    const list = this.byDocument.get(documentId);
    if (!list || list.length === 0) return [];
    return [...list].reverse();
  }

  /** Returns recorded versions for a document ordered oldest-first (ascending sequence). */
  getDocumentVersionsChronological(documentId: string): readonly SessionHistoryVersion[] {
    const list = this.byDocument.get(documentId);
    if (!list || list.length === 0) return [];
    return [...list];
  }

  getVersion(documentId: string, versionId: string): SessionHistoryVersion | null {
    const list = this.byDocument.get(documentId);
    if (!list) return null;
    return list.find((entry) => entry.versionId === versionId) ?? null;
  }

  getStats(): SessionHistoryBudgetStats {
    return {
      totalVersions: this.totalVersionsCount,
      totalPayloadBytes: this.totalPayloadBytesCount,
      maxAggregateBytes: this.maxAggregateBytes,
      maxVersionsPerDocument: this.maxVersionsPerDocument,
      documentCount: this.byDocument.size,
      evictionCount: this.evictionCounter,
    };
  }

  clearDocument(documentId: string): boolean {
    const list = this.byDocument.get(documentId);
    if (!list || list.length === 0) return false;
    for (const entry of list) {
      this.totalVersionsCount -= 1;
      this.totalPayloadBytesCount -= entry.payloadBytes;
    }
    this.byDocument.delete(documentId);
    return true;
  }

  clearHost(hostId: string): boolean {
    let changed = false;
    for (const [docId, list] of Array.from(this.byDocument.entries())) {
      const remaining: SessionHistoryVersion[] = [];
      for (const entry of list) {
        if (entry.hostId === hostId) {
          this.totalVersionsCount -= 1;
          this.totalPayloadBytesCount -= entry.payloadBytes;
          changed = true;
        } else {
          remaining.push(entry);
        }
      }
      if (remaining.length === 0) {
        this.byDocument.delete(docId);
      } else if (remaining.length !== list.length) {
        this.byDocument.set(docId, remaining);
      }
    }
    return changed;
  }

  clearForRetiredSession(
    hostId: string,
    connected: boolean,
    hostSessionId: string | null,
    sftpSessionId: string | null,
  ): boolean {
    let changed = false;
    for (const [docId, list] of Array.from(this.byDocument.entries())) {
      const remaining: SessionHistoryVersion[] = [];
      for (const entry of list) {
        if (
          entry.hostId === hostId &&
          !isSessionOwnerMatching(
            {
              hostId: entry.hostId,
              hostSessionId: entry.hostSessionId,
              id: entry.sftpSessionId,
            },
            hostId,
            connected,
            hostSessionId,
            sftpSessionId,
          )
        ) {
          this.totalVersionsCount -= 1;
          this.totalPayloadBytesCount -= entry.payloadBytes;
          changed = true;
        } else {
          remaining.push(entry);
        }
      }
      if (remaining.length === 0) {
        this.byDocument.delete(docId);
      } else if (remaining.length !== list.length) {
        this.byDocument.set(docId, remaining);
      }
    }
    return changed;
  }

  clearAll(): void {
    this.byDocument.clear();
    this.totalVersionsCount = 0;
    this.totalPayloadBytesCount = 0;
  }

  private findEvictionCandidate(
    excludeVersionId: string,
    context: HistoryEvictionContext,
  ): { docId: string; index: number } | null {
    const pickOldestMatching = (
      predicate: (docId: string) => boolean,
    ): { docId: string; index: number } | null => {
      let best: { docId: string; index: number; sequence: number } | null = null;
      for (const [docId, list] of this.byDocument.entries()) {
        if (!predicate(docId)) continue;
        for (let i = 0; i < list.length; i += 1) {
          const item = list[i]!;
          if (item.versionId === excludeVersionId) continue;
          if (!best || item.sequence < best.sequence) {
            best = { docId, index: i, sequence: item.sequence };
          }
          // `list` is strictly ascending by sequence; first non-excluded item in doc is oldest.
          break;
        }
      }
      return best ? { docId: best.docId, index: best.index } : null;
    };

    return (
      pickOldestMatching((docId) => !context.openTabIds.has(docId)) ??
      pickOldestMatching(
        (docId) => context.openTabIds.has(docId) && !context.activeTabIds.has(docId),
      ) ??
      pickOldestMatching(() => true)
    );
  }
}

const programmaticRestoreDocs = new Set<string>();

export function beginProgrammaticRestore(documentId: string): void {
  programmaticRestoreDocs.add(documentId);
}

export function endProgrammaticRestore(documentId: string): void {
  programmaticRestoreDocs.delete(documentId);
}

export function isApplyingProgrammaticRestore(documentId: string): boolean {
  return programmaticRestoreDocs.has(documentId);
}
