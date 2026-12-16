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
  | 'outcomeUnknown'
  | 'conflictRemoteAcquired'
  | 'preConflictApplyCheckpoint'
  | 'preWindowTransferCheckpoint';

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
    case 'conflictRemoteAcquired':
      return 'Conflict remote baseline';
    case 'preConflictApplyCheckpoint':
      return 'Pre-conflict local draft';
    case 'preWindowTransferCheckpoint':
      return 'Pre-window transfer local draft';
  }
}

export interface HistoryDocumentOwner {
  readonly documentId: string;
  readonly hostId: string;
  readonly hostSessionId: string;
  readonly sftpSessionId: string;
  readonly path: string;
}

export type HistoryDocumentScope = Omit<HistoryDocumentOwner, 'documentId'>;

export function historyOwnerKey(owner: HistoryDocumentOwner): string {
  return JSON.stringify([
    owner.documentId,
    owner.hostId,
    owner.hostSessionId,
    owner.sftpSessionId,
    owner.path,
  ]);
}

function entryMatchesOwner(
  entry: SessionHistoryVersion,
  owner: HistoryDocumentOwner,
): boolean {
  return (
    entry.documentId === owner.documentId &&
    entry.hostId === owner.hostId &&
    entry.hostSessionId === owner.hostSessionId &&
    entry.sftpSessionId === owner.sftpSessionId &&
    entry.path === owner.path
  );
}

const MAX_RETIRED_OWNER_KEYS = 512;

export class SessionVersionHistoryStore {
  private readonly maxVersionsPerDocument: number;
  private readonly maxAggregateBytes: number;
  private readonly byOwner = new Map<string, SessionHistoryVersion[]>();
  private readonly boundOwnerKeyByDocumentId = new Map<string, string>();
  private readonly retiredOwnerKeys = new Set<string>();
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

  private markOwnerRetired(ownerKey: string): void {
    if (this.retiredOwnerKeys.has(ownerKey)) {
      this.retiredOwnerKeys.delete(ownerKey);
    }
    this.retiredOwnerKeys.add(ownerKey);
    while (this.retiredOwnerKeys.size > MAX_RETIRED_OWNER_KEYS) {
      const oldest = this.retiredOwnerKeys.values().next().value;
      if (oldest === undefined) break;
      this.retiredOwnerKeys.delete(oldest);
    }
  }

  private deleteOwnerBucket(ownerKey: string, retire: boolean): boolean {
    const list = this.byOwner.get(ownerKey);
    if (retire) {
      this.markOwnerRetired(ownerKey);
    }
    if (!list || list.length === 0) {
      this.byOwner.delete(ownerKey);
      return false;
    }
    for (const entry of list) {
      this.totalVersionsCount -= 1;
      this.totalPayloadBytesCount -= entry.payloadBytes;
      if (this.boundOwnerKeyByDocumentId.get(entry.documentId) === ownerKey) {
        this.boundOwnerKeyByDocumentId.delete(entry.documentId);
      }
    }
    this.byOwner.delete(ownerKey);
    return true;
  }

  recordVersion(
    input: RecordHistoryVersionInput,
    context: HistoryEvictionContext,
  ): SessionHistoryVersion | null {
    const payloadBytes = calculateHistoryPayloadBytes(input.text);
    if (payloadBytes > this.maxAggregateBytes) {
      return null;
    }

    const owner: HistoryDocumentOwner = {
      documentId: input.documentId,
      hostId: input.hostId,
      hostSessionId: input.hostSessionId,
      sftpSessionId: input.sftpSessionId,
      path: input.path,
    };
    const ownerKey = historyOwnerKey(owner);
    if (this.retiredOwnerKeys.has(ownerKey)) {
      return null;
    }

    // Enforce complete 5-tuple ownership binding per documentId; supersede mismatched owners.
    const previousBoundKey = this.boundOwnerKeyByDocumentId.get(input.documentId);
    if (previousBoundKey && previousBoundKey !== ownerKey) {
      this.deleteOwnerBucket(previousBoundKey, true);
    }
    this.boundOwnerKeyByDocumentId.set(input.documentId, ownerKey);

    const existingList = this.byOwner.get(ownerKey);
    const latest =
      existingList && existingList.length > 0 ? existingList[existingList.length - 1]! : null;
    const requestedRevisionDocumentId = input.revisionDocumentId ?? null;
    const requestedSaveOpId = input.saveOpId ?? null;

    if (
      latest &&
      entryMatchesOwner(latest, owner) &&
      latest.provenance === input.provenance &&
      latest.provenance !== 'uncertainOutcome' &&
      latest.captureReason === input.captureReason &&
      latest.text === input.text &&
      latest.newline === input.newline &&
      latest.bom === input.bom &&
      latest.revisionDocumentId === requestedRevisionDocumentId &&
      latest.saveOpId === requestedSaveOpId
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
      revisionDocumentId: requestedRevisionDocumentId,
      saveOpId: requestedSaveOpId,
      bufferGeneration: input.bufferGeneration,
      modelRevision: input.modelRevision,
    };

    const ownerList = existingList ?? [];
    if (!existingList) {
      this.byOwner.set(ownerKey, ownerList);
    }
    ownerList.push(entry);
    this.totalVersionsCount += 1;
    this.totalPayloadBytesCount += payloadBytes;

    while (ownerList.length > this.maxVersionsPerDocument) {
      const removed = ownerList.shift();
      if (!removed) break;
      this.totalVersionsCount -= 1;
      this.totalPayloadBytesCount -= removed.payloadBytes;
      this.evictionCounter += 1;
    }

    while (this.totalPayloadBytesCount > this.maxAggregateBytes) {
      const victim = this.findEvictionCandidate(entry.versionId, context);
      if (!victim) break;
      const victimList = this.byOwner.get(victim.ownerKey);
      if (!victimList) break;
      const [removed] = victimList.splice(victim.index, 1);
      if (!removed) break;
      this.totalVersionsCount -= 1;
      this.totalPayloadBytesCount -= removed.payloadBytes;
      this.evictionCounter += 1;
      if (victimList.length === 0) {
        this.byOwner.delete(victim.ownerKey);
        if (this.boundOwnerKeyByDocumentId.get(removed.documentId) === victim.ownerKey) {
          this.boundOwnerKeyByDocumentId.delete(removed.documentId);
        }
      }
    }

    return entry;
  }

  private resolveOwnerKey(documentId: string, scope?: HistoryDocumentScope): string | null {
    if (scope) {
      return historyOwnerKey({ documentId, ...scope });
    }
    return this.boundOwnerKeyByDocumentId.get(documentId) ?? null;
  }

  /** Returns recorded versions for a document ordered newest-first (descending sequence). */
  getDocumentVersions(
    documentId: string,
    scope?: HistoryDocumentScope,
  ): readonly SessionHistoryVersion[] {
    const ownerKey = this.resolveOwnerKey(documentId, scope);
    if (!ownerKey || this.retiredOwnerKeys.has(ownerKey)) return [];
    const list = this.byOwner.get(ownerKey);
    if (!list || list.length === 0) return [];
    if (scope) {
      const expectedOwner: HistoryDocumentOwner = { documentId, ...scope };
      return [...list].filter((entry) => entryMatchesOwner(entry, expectedOwner)).reverse();
    }
    return [...list].reverse();
  }

  /** Returns recorded versions for a document ordered oldest-first (ascending sequence). */
  getDocumentVersionsChronological(
    documentId: string,
    scope?: HistoryDocumentScope,
  ): readonly SessionHistoryVersion[] {
    const ownerKey = this.resolveOwnerKey(documentId, scope);
    if (!ownerKey || this.retiredOwnerKeys.has(ownerKey)) return [];
    const list = this.byOwner.get(ownerKey);
    if (!list || list.length === 0) return [];
    if (scope) {
      const expectedOwner: HistoryDocumentOwner = { documentId, ...scope };
      return list.filter((entry) => entryMatchesOwner(entry, expectedOwner));
    }
    return [...list];
  }

  getVersion(
    documentId: string,
    versionId: string,
    scope?: HistoryDocumentScope,
  ): SessionHistoryVersion | null {
    const ownerKey = this.resolveOwnerKey(documentId, scope);
    if (!ownerKey || this.retiredOwnerKeys.has(ownerKey)) return null;
    const list = this.byOwner.get(ownerKey);
    if (!list) return null;
    const matched = list.find((entry) => entry.versionId === versionId) ?? null;
    if (!matched) return null;
    if (scope && !entryMatchesOwner(matched, { documentId, ...scope })) {
      return null;
    }
    return matched;
  }

  getStats(): SessionHistoryBudgetStats {
    return {
      totalVersions: this.totalVersionsCount,
      totalPayloadBytes: this.totalPayloadBytesCount,
      maxAggregateBytes: this.maxAggregateBytes,
      maxVersionsPerDocument: this.maxVersionsPerDocument,
      documentCount: this.byOwner.size,
      evictionCount: this.evictionCounter,
    };
  }

  clearDocument(documentId: string, scope?: HistoryDocumentScope): boolean {
    if (scope) {
      const ownerKey = historyOwnerKey({ documentId, ...scope });
      return this.deleteOwnerBucket(ownerKey, true);
    }
    let changed = false;
    const boundKey = this.boundOwnerKeyByDocumentId.get(documentId);
    if (boundKey) {
      this.boundOwnerKeyByDocumentId.delete(documentId);
      if (this.deleteOwnerBucket(boundKey, true)) {
        changed = true;
      }
    }
    for (const [ownerKey, list] of Array.from(this.byOwner.entries())) {
      if (list.some((entry) => entry.documentId === documentId)) {
        if (this.deleteOwnerBucket(ownerKey, true)) {
          changed = true;
        }
      }
    }
    return changed;
  }

  clearHost(hostId: string): boolean {
    let changed = false;
    for (const [ownerKey, list] of Array.from(this.byOwner.entries())) {
      if (list.some((entry) => entry.hostId === hostId)) {
        if (this.deleteOwnerBucket(ownerKey, true)) {
          changed = true;
        }
      }
    }
    return changed;
  }

  clearUnregisteredHosts(registeredHostIds: ReadonlySet<string>): boolean {
    let changed = false;
    for (const [ownerKey, list] of Array.from(this.byOwner.entries())) {
      if (list.some((entry) => !registeredHostIds.has(entry.hostId))) {
        if (this.deleteOwnerBucket(ownerKey, true)) {
          changed = true;
        }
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
    for (const [ownerKey, list] of Array.from(this.byOwner.entries())) {
      const hasRetiredEntry = list.some(
        (entry) =>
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
          ),
      );
      if (hasRetiredEntry) {
        if (this.deleteOwnerBucket(ownerKey, true)) {
          changed = true;
        }
      }
    }
    return changed;
  }

  clearAll(): void {
    this.byOwner.clear();
    this.boundOwnerKeyByDocumentId.clear();
    this.retiredOwnerKeys.clear();
    this.totalVersionsCount = 0;
    this.totalPayloadBytesCount = 0;
  }

  private findEvictionCandidate(
    excludeVersionId: string,
    context: HistoryEvictionContext,
  ): { ownerKey: string; index: number } | null {
    const pickOldestMatching = (
      predicate: (ownerKey: string, docId: string) => boolean,
    ): { ownerKey: string; index: number } | null => {
      let best: { ownerKey: string; index: number; sequence: number } | null = null;
      for (const [ownerKey, list] of this.byOwner.entries()) {
        const docId = list[0]?.documentId;
        if (!docId || !predicate(ownerKey, docId)) continue;
        for (let i = 0; i < list.length; i += 1) {
          const item = list[i]!;
          if (item.versionId === excludeVersionId) continue;
          if (!best || item.sequence < best.sequence) {
            best = { ownerKey, index: i, sequence: item.sequence };
          }
          // `list` is strictly ascending by sequence; first non-excluded item in bucket is oldest.
          break;
        }
      }
      return best ? { ownerKey: best.ownerKey, index: best.index } : null;
    };

    return (
      pickOldestMatching(
        (ownerKey, docId) =>
          !context.openTabIds.has(docId) ||
          this.boundOwnerKeyByDocumentId.get(docId) !== ownerKey,
      ) ??
      pickOldestMatching(
        (_ownerKey, docId) =>
          context.openTabIds.has(docId) && !context.activeTabIds.has(docId),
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
