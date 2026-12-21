import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type {
  AppError,
  FileOperationPlan,
  RemoteTextDocument,
  SftpSessionInfo,
  TextNewline,
  TransferJob,
} from '@ubgops/protocol';
import { applicationError, filesApi } from '../../api/client';
import {
  type AuthorityFenceRecord,
  type AuthorityOwnershipState,
  BoundedFifoSet,
  BoundedSettledJobHistory,
  type EditorAuthorityHandle,
  type EditorLifecycleDiagnostics,
  type ExternalEditRecord,
  type ExternalOperationPhase,
  type HostConnectionObservation,
  type LastSettledSaveRecord,
  MAX_RETIRED_SESSION_KEYS,
  MAX_SETTLED_JOB_HISTORY,
  MAX_TRACKED_RETIRED_HOSTS,
  MAX_UNRESOLVED_AUTHORITY_FENCES,
  type PostSaveRefreshRecord,
  type ProtectedWorkSnapshot,
  type ReloadOperationRecord,
  type SaveAttemptOutcome,
  type SaveAttemptRecord,
  type SessionOwnerTuple,
  type SftpChannelStateObservation,
  type UnresolvedMutationFence,
  authorityFenceKey,
  canonicalDisplayPath,
  isExactTransferJobMatch,
  isSessionOwnerMatching,
  isValidObservationRevision,
  mutationDestinationKey,
  retiredHostSessionKey,
  retiredSftpSessionKey,
  sameSessionOwnerTuple,
} from './editorLifecycle';
import {
  computeThreeWayMerge,
  type ConflictRegionChoice,
  type ThreeWayMergeResult,
} from './conflictMerge';
import { detectRemoteFileLanguage, getLanguageById } from './languageDetection';
import {
  MAX_HISTORY_AGGREGATE_BYTES,
  MAX_HISTORY_VERSIONS_PER_DOCUMENT,
  type RecordHistoryVersionInput,
  type SessionHistoryBudgetStats,
  type SessionHistoryVersion,
  SessionVersionHistoryStore,
  type VersionCaptureReason,
  type VersionProvenance,
} from './sessionVersionHistory';
import {
  MAX_EDITOR_PAYLOAD_BYTES,
  MAX_LOCAL_BUFFER_BYTES,
  calculateEncodedBytes,
  validateEditableText,
} from './textCodec';
import { parentRemotePath } from '../files/remotePath';
import {
  type DetachedPresentationProtectionState,
  isPathSameOrDescendant,
  isSafeAbsoluteRemotePath,
} from '../files/filesWorkspaceSync';

export const MAX_READONLY_DOCUMENTS = 8;
export const MAX_EDITOR_DOCUMENTS = MAX_READONLY_DOCUMENTS;
export const MAX_READONLY_BYTES = MAX_EDITOR_PAYLOAD_BYTES;
export const MAX_CONFIRMED_DIR_INVALIDATIONS_PER_SESSION = 32;
export const MAX_TRACKED_INVALIDATION_SESSIONS = 16;
export const MAX_RETAINED_HOST_UNRESOLVED_MUTATIONS = 64;
export const MAX_TRACKED_RETAINED_MUTATION_HOSTS = 32;
export const MAX_ACTIVE_FILE_MUTATION_RESERVATIONS = 64;
export { MAX_HISTORY_AGGREGATE_BYTES, MAX_HISTORY_VERSIONS_PER_DOCUMENT };

const TRANSFER_POLL_INTERVAL_MS = 350;
const MAX_CONSECUTIVE_POLL_ERRORS = 5;
const MAX_MISSING_JOB_POLLS = 3;

export type {
  ConflictRegionChoice,
  ThreeWayMergeResult,
};
export type {
  AuthorityOwnershipState,
  EditorAuthorityHandle,
  EditorLifecycleDiagnostics,
  HostConnectionObservation,
  LastSettledSaveRecord,
  ProtectedWorkSnapshot,
  SessionHistoryBudgetStats,
  SessionHistoryVersion,
  SessionOwnerTuple,
  SftpChannelStateObservation,
  UnresolvedMutationFence,
  VersionCaptureReason,
  VersionProvenance,
};

export interface ConfirmedSaveNotification {
  readonly seq: number;
  readonly saveOpId: number;
  readonly hostId: string;
  readonly hostSessionId: string;
  readonly sftpSessionId: string;
  readonly path: string;
  readonly parentPath: string | null;
}

export interface ConfirmedDirectoryInvalidation {
  readonly seq: number;
  readonly saveOpId: number;
  readonly hostId: string;
  readonly hostSessionId: string;
  readonly sftpSessionId: string;
  readonly parentPath: string;
  readonly lastSavedPath: string;
}

export interface SessionConfirmedInvalidationSnapshot {
  readonly directories: readonly ConfirmedDirectoryInvalidation[];
  readonly overflowSeq: number | null;
}

export interface RetainedHostMutationProtection {
  readonly key: string;
  readonly hostId: string;
  readonly hostSessionId: string;
  readonly sftpSessionId: string;
  readonly path: string;
  readonly saveOpId: number;
  readonly jobId: string | null;
  readonly planId?: string | null;
  readonly reservationId?: string | null;
  readonly expectedDestinationDisplay: string | null;
  readonly source: 'editorSave' | 'fileMutation';
  terminalOutcomeUnknown: boolean;
  readonly reason: string;
  readonly createdAtMs: number;
}

export interface ActiveFileMutationReservation {
  readonly reservationId: string;
  readonly operation: 'delete' | 'rename';
  readonly hostId: string;
  readonly hostSessionId: string;
  readonly sftpSessionId: string;
  readonly planId: string;
  readonly sourcePath: string;
  readonly destinationPath?: string;
  phase: 'reserved' | 'dispatched';
  capacityTokenId?: string | null;
}

export interface SessionExternalEditSnapshot {
  readonly id: string;
  readonly path: string;
  readonly dirty: boolean;
  readonly phase: ExternalOperationPhase;
  readonly activePlanId: string | null;
  readonly activeJobId: string | null;
  readonly outcomeUnknown: boolean;
}

export interface SessionProtectionSnapshot {
  readonly documents: readonly ReadOnlyDocumentTab[];
  readonly pendingOpens: readonly PendingReadOnlyOpen[];
  readonly pendingEditOpenPaths: readonly string[];
  readonly externalEdits: readonly SessionExternalEditSnapshot[];
  readonly externalReservationPaths: readonly string[];
  readonly unresolvedMutationFences: readonly UnresolvedMutationFence[];
  readonly authorityFencePaths: readonly string[];
  readonly retainedHostDocuments?: readonly ReadOnlyDocumentTab[];
  readonly retainedHostExternalEdits?: readonly SessionExternalEditSnapshot[];
  readonly retainedHostUnresolvedMutations?: readonly RetainedHostMutationProtection[];
  readonly retainedHostProtectionOverflow?: boolean;
  readonly retainedHostProtectionOverflowReason?: string | null;
  readonly retainedHostReservedSlots?: number;
  readonly retainedHostCapacityLimit?: number;
  readonly globalRetainedHostCapacityFull?: boolean;
  readonly globalHostCapacityFull?: boolean;
  readonly globalOccupiedHostCapacityCount?: number;
  readonly globalHostCapacityLimit?: number;
  readonly globalHostCapacityInvariantViolated?: boolean;
  readonly detachedPresentation?: DetachedPresentationProtectionState | null;
}

export type ConflictAcquisitionFailureKind =
  | 'remoteDeleted'
  | 'remoteReplaced'
  | 'unsupportedEncoding'
  | 'payloadTooLarge'
  | 'permissionDenied'
  | 'sftpInterrupted'
  | 'authorityCleanupFailed'
  | 'mutationFenceBlocked'
  | 'authorityChanged'
  | 'capacityExhausted'
  | 'other';

export interface ConflictRemoteSnapshot {
  readonly authority: EditorAuthorityHandle;
  readonly text: string;
  readonly originalBytes: number;
  readonly newline: TextNewline;
  readonly bom: boolean;
  readonly maxBytes: number;
  readonly contentSha256?: string | null;
  readonly acquiredAt: string;
}

export type ConflictRecoveryPhase =
  | 'acquiringRemote'
  | 'cancelling'
  | 'resolving'
  | 'acquisitionFailed';

export type ConflictInspectionPair =
  | 'local-vs-remote'
  | 'base-vs-local'
  | 'base-vs-remote'
  | 'remote-vs-proposed';

export interface ConflictResolutionDraft {
  readonly choices: Readonly<Record<string, ConflictRegionChoice>>;
  readonly selectedIndex: number;
  readonly manualMode: boolean;
  readonly manualModeExplicit: boolean;
  readonly manualText: string | null;
  readonly inspectionPair: ConflictInspectionPair | null;
}

export interface ConflictRecoveryDraftPatch {
  readonly choices?: Readonly<Record<string, ConflictRegionChoice>>;
  readonly selectedIndex?: number;
  readonly manualMode?: boolean;
  readonly manualModeExplicit?: boolean;
  readonly manualText?: string | null;
  readonly inspectionPair?: ConflictInspectionPair | null;
}

export const INITIAL_CONFLICT_RESOLUTION_DRAFT: ConflictResolutionDraft = {
  choices: {},
  selectedIndex: 0,
  manualMode: false,
  manualModeExplicit: false,
  manualText: null,
  inspectionPair: null,
};

export interface ConflictRecoveryState {
  readonly recoveryId: string;
  readonly documentId: string;
  readonly hostId: string;
  readonly hostSessionId: string;
  readonly sftpSessionId: string;
  readonly path: string;
  readonly localBufferGeneration: number;
  readonly modelGeneration: number | null;
  readonly originalBaselineText: string;
  readonly originalAuthorityDocumentId: string | null;
  readonly originalNewline: TextNewline;
  readonly originalBom: boolean;
  readonly localDraftText: string;
  readonly phase: ConflictRecoveryPhase;
  readonly remoteRevision: ConflictRemoteSnapshot | null;
  readonly mergeResult: ThreeWayMergeResult | null;
  readonly resolutionDraft: ConflictResolutionDraft;
  readonly failureKind: ConflictAcquisitionFailureKind | null;
  readonly failureMessage: string | null;
  readonly startedAt: string;
}

export interface StartConflictRecoveryOptions {
  readonly expectedModelGeneration?: number | null;
}

export interface ApplyConflictRecoveryInput {
  readonly recoveryId: string;
  readonly resolvedText: string;
  readonly unresolvedCount: number;
  readonly expectedBufferGeneration?: number | null;
  readonly expectedModelGeneration?: number | null;
  readonly expectedHostSessionId?: string | null;
  readonly expectedSftpSessionId?: string | null;
  readonly expectedRemoteDocumentId?: string | null;
}

export interface ApplyConflictRecoveryResult {
  readonly ok: boolean;
  readonly reason: string | null;
  readonly saveLimitWarning: string | null;
  readonly dirtyDraftCheckpointCreated: boolean;
  readonly compactedUndoHistory: boolean;
  readonly partialMutation?: boolean;
}

export type DocumentEditState =
  | 'readOnly'
  | 'openingForEdit'
  | 'editableClean'
  | 'editableModified'
  | 'savePreparation'
  | 'cancellingSave'
  | 'saving'
  | 'saveConfirmed'
  | 'reloading'
  | 'conflictDetected'
  | 'saveFailed'
  | 'outcomeUnknown'
  | 'disconnected';

export type SaveOutcomeStatus = 'none' | 'confirmed' | 'failed' | 'conflict' | 'outcomeUnknown';

export interface SavePlanState {
  readonly session: Pick<SftpSessionInfo, 'hostId' | 'hostSessionId' | 'id'>;
  readonly plan: FileOperationPlan;
  readonly snapshotText: string;
  readonly bufferGeneration: number;
  readonly baselineText?: string;
  readonly newline?: TextNewline;
  readonly bom?: boolean;
}

export interface UnsavedWorkSummary {
  readonly dirtyCount: number;
  readonly inFlightSaveCount: number;
  readonly outcomeUnknownCount: number;
  readonly hostIdsWithUnsavedWork: readonly string[];
}

export interface ReadOnlyDocumentTab {
  readonly id: string;
  readonly hostId: string;
  readonly hostSessionId: string;
  readonly sftpSessionId: string;
  readonly path: string;
  readonly displayName: string;
  readonly text: string;
  readonly originalBytes: number;
  readonly newline: TextNewline;
  readonly bom: boolean;
  readonly maxBytes: number;
  readonly modifiedAt: string | null;
  readonly permissions: string | null;
  readonly languageId: string;
  readonly languageLabel: string;
  readonly disconnected: boolean;
  readonly editable: boolean;
  readonly editState: DocumentEditState;
  readonly lastSaveOutcome: SaveOutcomeStatus;
  readonly activeSaveOpId: number | null;
  readonly refreshPending: boolean;
  readonly reloadPending: boolean;
  readonly editDocumentId: string | null;
  readonly retainedAuthority: EditorAuthorityHandle | null;
  readonly baselineText: string;
  readonly draftText: string;
  readonly dirty: boolean;
  readonly bufferGeneration: number;
  readonly modelRevision: number;
  readonly savePlan: SavePlanState | null;
  readonly activeTransferJobId: string | null;
  readonly editError: string | null;
  readonly staleRevision: boolean;
  readonly authorityExpired?: boolean;
  readonly baselineContentSha256?: string | null;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly lastSavedAt: string | null;
  readonly lastSettledSave: LastSettledSaveRecord | null;
  readonly conflictRecovery?: ConflictRecoveryState | null;
}

export interface PendingReadOnlyOpen {
  readonly requestId: string;
  readonly hostId: string;
  readonly hostSessionId: string;
  readonly sftpSessionId: string;
  readonly path: string;
}

export interface RestoreHistoryVersionOptions {
  readonly expectedModelGeneration?: number | null;
  readonly expectedBufferGeneration?: number | null;
  readonly expectedHostSessionId?: string | null;
  readonly expectedSftpSessionId?: string | null;
}

export interface RestoreHistoryResult {
  readonly ok: boolean;
  readonly reason: string | null;
  readonly saveLimitWarning: string | null;
  readonly dirtyDraftCheckpointCreated: boolean;
  readonly compactedUndoHistory: boolean;
  readonly partialMutation?: boolean;
}

export interface ModelRestorerResult {
  readonly ok: boolean;
  readonly staleGeneration: boolean;
  readonly appliedToModel: boolean;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly compacted: boolean;
  readonly partialMutation?: boolean;
  readonly recoveredTextLf?: string | null;
}

type ModelDisposer = (documentId: string) => void;
type ModelRestorer = (
  documentId: string,
  nextLfText: string,
  expectedModelGeneration: number | undefined,
  newline: TextNewline,
  bom: boolean,
) => ModelRestorerResult;
type ModelGenerationPeeker = (documentId: string) => number | null;

let registeredModelDisposer: ModelDisposer | null = null;
let registeredModelRestorer: ModelRestorer | null = null;
let registeredModelGenerationPeeker: ModelGenerationPeeker | null = null;

export function registerReadOnlyModelDisposer(disposer: ModelDisposer | null): void {
  registeredModelDisposer = disposer;
}

export function registerReadOnlyModelRestorer(restorer: ModelRestorer | null): void {
  registeredModelRestorer = restorer;
}

export function registerReadOnlyModelGenerationPeeker(peeker: ModelGenerationPeeker | null): void {
  registeredModelGenerationPeeker = peeker;
}

export function peekRegisteredModelGeneration(documentId: string): number | null {
  return registeredModelGenerationPeeker?.(documentId) ?? null;
}

function disposeRetainedModel(documentId: string): void {
  registeredModelDisposer?.(documentId);
}

interface InternalPendingOpen extends PendingReadOnlyOpen {
  readonly session: SessionOwnerTuple;
  cancelled: boolean;
}

interface InternalPendingEditOpen {
  readonly requestKey: string;
  readonly targetTabId: string | null;
  readonly session: SessionOwnerTuple;
  readonly path: string;
  cancelled: boolean;
}

interface InternalPendingRecovery {
  readonly recoveryId: string;
  readonly tabId: string;
  readonly session: SessionOwnerTuple;
  readonly path: string;
  cancelled: boolean;
}

interface RegistryApi {
  readonly documents: readonly ReadOnlyDocumentTab[];
  readonly pendingOpens: readonly PendingReadOnlyOpen[];
  readonly activeByHost: Readonly<Record<string, string | null>>;
  readonly errorsByHost: Readonly<Record<string, string | null>>;
  readonly unresolvedMutationFences: readonly UnresolvedMutationFence[];
  readonly confirmedSaveSignal: ConfirmedSaveNotification | null;
  readonly confirmedSaveRevision: number;
  readonly getSessionConfirmedInvalidations: (
    owner: SessionOwnerTuple,
  ) => SessionConfirmedInvalidationSnapshot;
  readonly acknowledgeDirectoryRefresh: (
    owner: SessionOwnerTuple,
    dirPath: string,
    upToSeq: number,
  ) => void;
  readonly closeAdmissionFrozen: boolean;
  readonly historyRevision: number;
  readonly getDocumentHistory: (documentId: string) => readonly SessionHistoryVersion[];
  readonly getHistoryBudgetStats: () => SessionHistoryBudgetStats;
  readonly restoreHistoryVersion: (
    documentId: string,
    versionId: string,
    options?: RestoreHistoryVersionOptions,
  ) => RestoreHistoryResult;
  readonly startConflictRecovery: (
    documentId: string,
    session: SftpSessionInfo,
    options?: StartConflictRecoveryOptions,
  ) => Promise<ConflictRecoveryState | null>;
  readonly applyConflictRecovery: (
    documentId: string,
    input: ApplyConflictRecoveryInput,
  ) => ApplyConflictRecoveryResult;
  readonly cancelConflictRecovery: (documentId: string) => Promise<boolean>;
  readonly updateConflictRecoveryDraft: (
    documentId: string,
    recoveryId: string,
    patchOrUpdater:
      | ConflictRecoveryDraftPatch
      | ((current: ConflictResolutionDraft) => ConflictRecoveryDraftPatch),
  ) => boolean;
  readonly isCloseAdmissionFrozen: () => boolean;
  readonly openDocument: (
    session: SftpSessionInfo,
    path: string,
  ) => Promise<ReadOnlyDocumentTab | null>;
  readonly openEditableDocument: (
    session: SftpSessionInfo,
    path: string,
    options?: { onFilePolicyError?: (message: string) => void },
  ) => Promise<ReadOnlyDocumentTab | null>;
  readonly promoteToEditable: (
    documentId: string,
    session: SftpSessionInfo,
  ) => Promise<ReadOnlyDocumentTab | null>;
  readonly updateEditableBuffer: (
    documentId: string,
    nextLfText: string,
    undoRedo?: { canUndo: boolean; canRedo: boolean },
  ) => void;
  readonly prepareSave: (
    documentId: string,
    session: SftpSessionInfo,
  ) => Promise<FileOperationPlan | null>;
  readonly cancelSavePreparation: (documentId: string) => Promise<boolean>;
  readonly executeSave: (
    documentId: string,
    session: SftpSessionInfo,
  ) => Promise<TransferJob | null>;
  readonly reloadDocument: (
    documentId: string,
    session: SftpSessionInfo,
    options?: { allowDirtyDiscard?: boolean },
  ) => Promise<ReadOnlyDocumentTab | null>;
  readonly discardChanges: (documentId: string) => Promise<boolean>;
  readonly syncTransfers: (jobs: readonly TransferJob[]) => void;
  readonly reserveExternalEdit: (owner: SessionOwnerTuple, path: string) => string | null;
  readonly commitExternalEdit: (reservationId: string, externalDocumentId: string) => boolean;
  readonly releaseExternalEdit: (id: string) => void;
  readonly abandonExternalEdit: (
    reservationId: string,
    document: Pick<RemoteTextDocument, 'id' | 'hostId' | 'hostSessionId' | 'sftpSessionId' | 'path'>,
  ) => void;
  readonly abandonExternalAuthority: (
    document: Pick<RemoteTextDocument, 'id' | 'hostId' | 'hostSessionId' | 'sftpSessionId' | 'path'>,
  ) => void;
  readonly registerExternalEdit: (
    owner: SessionOwnerTuple,
    path: string,
    externalDocumentId: string,
  ) => boolean;
  readonly unregisterExternalEdit: (externalDocumentId: string) => void;
  readonly beginExternalOperation: (
    externalDocumentId: string,
    kind: 'planning' | 'cancellingPlan' | 'executing' | 'reloading',
    meta?: { planId?: string | null },
  ) => { readonly ok: true; readonly saveOpId: number } | { readonly ok: false; readonly reason: string };
  readonly setExternalApprovalPending: (
    externalDocumentId: string,
    planId: string | null,
  ) => void;
  readonly bindExternalTransferJob: (
    externalDocumentId: string,
    saveOpId: number,
    job: TransferJob,
  ) => void;
  readonly settleExternalSave: (
    externalDocumentId: string,
    saveOpId: number,
    outcome: 'confirmed' | 'failed' | 'cancelled' | 'outcomeUnknown',
    options?: {
      jobId?: string | null;
      expectedDestinationDisplay?: string | null;
      terminalOutcomeUnknown?: boolean;
      reason?: string;
    },
  ) => void;
  readonly endExternalOperation: (
    externalDocumentId: string,
    expectedPhase?: ExternalOperationPhase,
  ) => void;
  readonly replaceExternalAuthority: (
    oldDocument: Pick<RemoteTextDocument, 'id' | 'hostId' | 'hostSessionId' | 'sftpSessionId' | 'path'>,
    newDocument: Pick<RemoteTextDocument, 'id' | 'hostId' | 'hostSessionId' | 'sftpSessionId' | 'path'>,
    options?: { oldAlreadyDiscarded?: boolean },
  ) => boolean;
  readonly retireExternalEdit: (
    document: Pick<RemoteTextDocument, 'id' | 'hostId' | 'hostSessionId' | 'sftpSessionId' | 'path'>,
    options?: { alreadyDiscarded?: boolean },
  ) => void;
  readonly hasUnresolvedMutationFence: (owner: SessionOwnerTuple, path: string) => boolean;
  readonly hasActiveEditAuthority: (owner: SessionOwnerTuple, path: string) => boolean;
  readonly getSessionProtectionSnapshot: (owner: SessionOwnerTuple) => SessionProtectionSnapshot;
  readonly beginFileMutationExecution: (
    owner: SessionOwnerTuple,
    input: {
      operation: 'delete' | 'rename';
      planId: string;
      sourcePath: string;
      destinationPath?: string;
      initialPhase?: 'reserved' | 'dispatched';
    },
  ) => { readonly ok: true; readonly reservationId: string } | { readonly ok: false; readonly reason: string };
  readonly markFileMutationDispatched: (reservationId: string) => boolean;
  readonly retainDispatchedFileMutationOnDispose: (reservationId: string) => void;
  readonly settleFileMutationExecution: (
    reservationId: string,
    owner: SessionOwnerTuple,
    planId: string,
    resolution: {
      readonly outcome: 'confirmed' | 'knownNonExecution' | 'unestablished';
      readonly sourcePath?: string;
      readonly destinationPath?: string;
      readonly reason?: string;
    },
  ) => void;
  readonly endFileMutationExecution: (reservationId: string) => void;
  readonly recordHostUnresolvedFileMutation: (
    owner: SessionOwnerTuple,
    planId: string,
    sourcePath: string,
    destinationPath: string | undefined,
    reason: string,
  ) => void;
  readonly canCloseTab: (documentId: string) => { allowed: boolean; reason: string | null };
  readonly canPurgeHost: (hostId: string) => { allowed: boolean; reason: string | null };
  readonly getUnsavedWorkSummary: () => UnsavedWorkSummary;
  readonly getProtectedWorkSnapshot: () => ProtectedWorkSnapshot;
  readonly getHostProtectedWork: (hostId: string) => {
    readonly allowedImmediate: boolean;
    readonly blockingReason: string | null;
    readonly requiresConfirmation: boolean;
    readonly dirtyCount: number;
    readonly outcomeUnknownCount: number;
    readonly externalDirtyCount: number;
  };
  readonly setExternalEditDirty: (externalDocumentId: string, dirty: boolean) => void;
  readonly protectedWorkVersion: number;
  readonly setCloseAdmissionFrozen: (frozen: boolean) => void;
  readonly captureLocalDraftCheckpoint: (documentId: string) => boolean;
  readonly applyDetachedDraftSync: (input: {
    readonly documentId: string;
    readonly hostId: string;
    readonly hostSessionId: string;
    readonly sftpSessionId: string;
    readonly nextLfText: string;
    readonly canUndo: boolean;
    readonly canRedo: boolean;
    readonly forceFlush?: boolean;
  }) => {
    readonly ok: boolean;
    readonly appliedBufferGeneration: number | null;
    readonly reason: string | null;
  };
  readonly setDetachedPresentationState: (
    state: DetachedPresentationProtectionState | null,
  ) => void;
  readonly getLifecycleDiagnostics: () => EditorLifecycleDiagnostics;
  readonly cancelOpen: (hostId: string, requestId: string) => Promise<void>;
  readonly selectDocument: (hostId: string, documentId: string) => void;
  readonly setDocumentLanguage: (documentId: string, languageId: string) => void;
  readonly closeDocument: (documentId: string, options?: { confirmDiscard?: boolean }) => boolean;
  readonly closeHostDocuments: (hostId: string, options?: { confirmDiscard?: boolean }) => boolean;
  readonly clearHostError: (hostId: string) => void;
  readonly syncHostConnection: {
    (observation: HostConnectionObservation): void;
    (
      hostId: string,
      connected: boolean,
      hostSessionId: string | null,
      sftpSessionId: string | null,
      sessionEpoch?: number,
    ): void;
  };
  readonly registerHost: (hostId: string) => void;
  readonly syncRegisteredHosts: (hostIds: readonly string[]) => void;
  readonly purgeHost: (hostId: string) => void;
}

const ReadOnlyEditorContext = createContext<RegistryApi | null>(null);

function nextRequestId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return `ro-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function sanitizeDisplayText(value: string): string {
  return [...value]
    .map((character) => {
      const code = character.codePointAt(0)!;
      return code < 32 ||
        code === 127 ||
        code === 0x061c ||
        code === 0x200e ||
        code === 0x200f ||
        (code >= 0x202a && code <= 0x202e) ||
        (code >= 0x2066 && code <= 0x2069)
        ? `\\u{${code.toString(16).toUpperCase().padStart(4, '0')}}`
        : character;
    })
    .join('');
}

function displayNameFromPath(path: string): string {
  const trimmed = path.trimEnd();
  const slash = trimmed.lastIndexOf('/');
  const base = slash >= 0 && slash < trimmed.length - 1 ? trimmed.slice(slash + 1) : path;
  return sanitizeDisplayText(base);
}

function sameSessionTuple(
  left: { hostId: string; hostSessionId: string; sftpSessionId: string },
  right: { hostId: string; hostSessionId: string; sftpSessionId: string },
): boolean {
  return (
    left.hostId === right.hostId &&
    left.hostSessionId === right.hostSessionId &&
    left.sftpSessionId === right.sftpSessionId
  );
}

function ownerTuple(session: SessionOwnerTuple): SessionOwnerTuple {
  return {
    hostId: session.hostId,
    hostSessionId: session.hostSessionId,
    id: session.id,
  };
}

function tabSession(
  tab: Pick<ReadOnlyDocumentTab, 'hostId' | 'hostSessionId' | 'sftpSessionId'>,
): SessionOwnerTuple {
  return {
    hostId: tab.hostId,
    hostSessionId: tab.hostSessionId,
    id: tab.sftpSessionId,
  };
}

function unbypassableCloseReason(doc: ReadOnlyDocumentTab): string | null {
  if (doc.editState === 'openingForEdit') {
    return 'Wait for the file to finish opening for edit before closing this tab.';
  }
  if (doc.editState === 'savePreparation') {
    return 'Cancel save preparation or complete saving before closing this tab.';
  }
  if (doc.editState === 'cancellingSave') {
    return 'Wait for save cancellation to settle before closing this tab.';
  }
  if (doc.editState === 'saving' || doc.activeSaveOpId !== null) {
    return 'A remote save transfer is currently in progress. Wait for it to settle before closing.';
  }
  if (doc.refreshPending) {
    return 'Wait for post-save authority refresh to complete before closing this tab.';
  }
  if (doc.reloadPending || doc.editState === 'reloading') {
    return 'Wait for remote file reload to complete before closing this tab.';
  }
  if (
    doc.conflictRecovery?.phase === 'acquiringRemote' ||
    doc.conflictRecovery?.phase === 'cancelling'
  ) {
    return 'Wait for fresh remote acquisition or cancellation during conflict recovery to settle before closing this tab.';
  }
  return null;
}

function closureGuardReason(doc: ReadOnlyDocumentTab): string | null {
  const activeAsync = unbypassableCloseReason(doc);
  if (activeAsync) return activeAsync;
  if (doc.editState === 'outcomeUnknown' || doc.lastSaveOutcome === 'outcomeUnknown') {
    return 'The outcome of the last remote save could not be confirmed. Reload or explicitly confirm discarding before closing this tab.';
  }
  if (doc.conflictRecovery) {
    return 'Conflict recovery is open for this document. Apply, cancel recovery, or explicitly confirm discarding before closing this tab.';
  }
  if (doc.dirty) {
    return 'This document has unsaved changes. Save, discard changes, or explicitly confirm discarding before closing this tab.';
  }
  return null;
}

function isWriteAuthorityActiveOnTab(doc: ReadOnlyDocumentTab): boolean {
  if (
    (doc.retainedAuthority !== null || doc.conflictRecovery?.remoteRevision != null) &&
    !doc.disconnected
  ) {
    return true;
  }
  return (
    !doc.disconnected &&
    (doc.editDocumentId !== null ||
      doc.editable ||
      doc.refreshPending ||
      doc.reloadPending ||
      doc.activeSaveOpId !== null ||
      doc.editState === 'openingForEdit' ||
      doc.editState === 'savePreparation' ||
      doc.editState === 'cancellingSave' ||
      doc.editState === 'saving' ||
      doc.editState === 'reloading' ||
      doc.editState === 'outcomeUnknown')
  );
}

function effectiveTabAuthority(doc: ReadOnlyDocumentTab): EditorAuthorityHandle | null {
  if (doc.retainedAuthority) {
    return doc.retainedAuthority;
  }
  if (doc.conflictRecovery?.remoteRevision?.authority) {
    return doc.conflictRecovery.remoteRevision.authority;
  }
  if (doc.editDocumentId) {
    return {
      documentId: doc.editDocumentId,
      session: tabSession(doc),
      path: doc.path,
      authorityGeneration: -1,
      usable: true,
      ownershipState: 'active',
    };
  }
  return null;
}

function classifyConflictAcquisitionError(error: unknown): {
  kind: ConflictAcquisitionFailureKind;
  message: string;
} {
  const err = applicationError(error);
  const msg = err.message;
  if (err.code === 'notFound' || /no such file|not found|deleted|enoent/i.test(msg)) {
    return { kind: 'remoteDeleted', message: msg };
  }
  if (err.code === 'conflict' || /replaced|type changed|symlink|directory|not a regular file|inode/i.test(msg)) {
    return { kind: 'remoteReplaced', message: msg };
  }
  if (/utf-?8|encoding|nul byte|surrogate|binary|invalid text/i.test(msg)) {
    return { kind: 'unsupportedEncoding', message: msg };
  }
  if (/too large|exceeds|max.*bytes|oversized|payload.*limit/i.test(msg)) {
    return { kind: 'payloadTooLarge', message: msg };
  }
  if (err.code === 'sftpDenied' || /permission denied|access denied|eacces|eperm/i.test(msg)) {
    return { kind: 'permissionDenied', message: msg };
  }
  if (
    err.code === 'sftpUnavailable' ||
    err.code === 'connection' ||
    err.code === 'timeout' ||
    err.code === 'cancelled'
  ) {
    return { kind: 'sftpInterrupted', message: msg };
  }
  if (err.code === 'outcomeUnknown') {
    return { kind: 'mutationFenceBlocked', message: msg };
  }
  return { kind: 'other', message: msg };
}

function classifyExecuteRejection(error: unknown): {
  outcome: Exclude<SaveAttemptOutcome, 'pending' | 'confirmed'>;
  nextState: 'conflictDetected' | 'saveFailed' | 'outcomeUnknown';
  lastSaveOutcome: 'conflict' | 'failed' | 'outcomeUnknown';
  ownershipState: 'staleCleanupRequired' | 'executionAmbiguous';
  message: string;
} {
  const err = applicationError(error);
  if (err.code === 'conflict') {
    return {
      outcome: 'conflict',
      nextState: 'conflictDetected',
      lastSaveOutcome: 'conflict',
      ownershipState: 'staleCleanupRequired',
      message: err.message,
    };
  }
  if (
    err.code === 'policy' ||
    err.code === 'filePolicy' ||
    err.code === 'sftpUnavailable' ||
    err.code === 'cancelled'
  ) {
    return {
      outcome: 'failed',
      nextState: 'saveFailed',
      lastSaveOutcome: 'failed',
      ownershipState: 'staleCleanupRequired',
      message: err.message,
    };
  }
  return {
    outcome: 'outcomeUnknown',
    nextState: 'outcomeUnknown',
    lastSaveOutcome: 'outcomeUnknown',
    ownershipState: 'executionAmbiguous',
    message:
      err.code === 'outcomeUnknown'
        ? err.message
        : `Save execution could not confirm remote settlement (${err.message}). Verify the remote file before saving again.`,
  };
}

function bestEffortDiscardPlan(session: SessionOwnerTuple, planId: string): void {
  void filesApi.discardEditorPlan(session, planId).catch(() => undefined);
}

function isUnknownOutcomeTransferJob(job: TransferJob): boolean {
  return job.state === 'outcomeUnknown' || job.error?.code === 'outcomeUnknown';
}

type ConfirmedSessionInvalidationBucket = {
  readonly owner: SessionOwnerTuple;
  readonly dirs: Map<string, ConfirmedDirectoryInvalidation>;
  overflowSeq: number | null;
};

type ActiveCapacityReservation = {
  readonly tokenId: string;
  readonly hostId: string;
  readonly source: 'monacoSave' | 'externalSave' | 'fileMutation';
  readonly ownerOpKey: string;
  readonly requiredSlots: number;
  converted: boolean;
};

type HostRetainedUnresolvedBucket = {
  readonly hostId: string;
  readonly activeReservations: Map<string, ActiveCapacityReservation>;
  readonly entries: Map<string, RetainedHostMutationProtection>;
  overflowed: boolean;
  overflowReason: string | null;
};

type MutationProtectionConflict =
  | {
      readonly kind: 'activeFileMutation';
      readonly reservation: ActiveFileMutationReservation;
    }
  | {
      readonly kind: 'liveUnresolvedFence';
      readonly fence: UnresolvedMutationFence;
    }
  | {
      readonly kind: 'retainedProtection';
      readonly record: RetainedHostMutationProtection;
    }
  | {
      readonly kind: 'hostOverflow';
      readonly hostId: string;
      readonly path: string;
      readonly reason: string;
    }
  | {
      readonly kind: 'globalInvariantViolation';
      readonly hostId: string;
      readonly path: string;
      readonly reason: string;
    };

function pathsConflictConservatively(pathA: string, pathB: string): boolean {
  if (!isSafeAbsoluteRemotePath(pathA) || !isSafeAbsoluteRemotePath(pathB)) {
    return true;
  }
  return isPathSameOrDescendant(pathA, pathB) || isPathSameOrDescendant(pathB, pathA);
}

function formatMutationProtectionReason(
  conflict: MutationProtectionConflict,
  verb: string,
  targetPath: string,
): string {
  const displayTarget = canonicalDisplayPath(targetPath);
  switch (conflict.kind) {
    case 'activeFileMutation':
      return `Another ${conflict.reservation.operation} operation is in progress on "${canonicalDisplayPath(conflict.reservation.sourcePath)}".`;
    case 'liveUnresolvedFence':
      return `Cannot ${verb} "${displayTarget}": "${canonicalDisplayPath(conflict.fence.path)}" has an unresolved save outcome fence on this host.`;
    case 'retainedProtection':
      return conflict.record.source === 'editorSave'
        ? `Cannot ${verb} "${displayTarget}": "${canonicalDisplayPath(conflict.record.path)}" has a retained unresolved editor save from an earlier operation on this host.`
        : `Cannot ${verb} "${displayTarget}": "${canonicalDisplayPath(conflict.record.path)}" has a retained unresolved file mutation from an earlier operation on this host.`;
    case 'hostOverflow':
    case 'globalInvariantViolation':
      return conflict.reason;
  }
}

export function ReadOnlyEditorProvider({ children }: { children: ReactNode }) {
  const [documents, setDocuments] = useState<ReadOnlyDocumentTab[]>([]);
  const [pendingOpens, setPendingOpens] = useState<PendingReadOnlyOpen[]>([]);
  const [activeByHost, setActiveByHost] = useState<Record<string, string | null>>({});
  const [errorsByHost, setErrorsByHost] = useState<Record<string, string | null>>({});
  const [unresolvedMutationFences, setUnresolvedMutationFences] = useState<
    UnresolvedMutationFence[]
  >([]);
  const [confirmedSaveSignal, setConfirmedSaveSignal] = useState<ConfirmedSaveNotification | null>(
    null,
  );
  const [confirmedSaveRevision, setConfirmedSaveRevision] = useState(0);
  const [closeAdmissionFrozen, setCloseAdmissionFrozenState] = useState(false);
  const [protectedWorkVersion, setProtectedWorkVersion] = useState(0);
  const [historyRevision, setHistoryRevision] = useState(0);
  const [activeExternalTransferCount, setActiveExternalTransferCount] = useState(0);

  const confirmedSaveSeqRef = useRef<number>(0);
  const detachedPresentationRef = useRef<DetachedPresentationProtectionState | null>(null);
  const confirmedDirInvalidationsBySessionRef = useRef<
    Map<string, ConfirmedSessionInvalidationBucket>
  >(new Map());
  const confirmedSessionOverflowSeqRef = useRef<number>(0);
  const retainedHostUnresolvedByHostRef = useRef<Map<string, HostRetainedUnresolvedBucket>>(
    new Map(),
  );
  const globalHostCapacityInvariantViolatedRef = useRef<boolean>(false);
  const activeFileMutationReservationsRef = useRef<
    Map<string, ActiveFileMutationReservation>
  >(new Map());
  const settledFileMutationsRef = useRef<BoundedFifoSet<string>>(new BoundedFifoSet(256));

  const documentsRef = useRef<ReadOnlyDocumentTab[]>([]);
  const activeByHostRef = useRef<Record<string, string | null>>({});
  const historyStoreRef = useRef<SessionVersionHistoryStore>(new SessionVersionHistoryStore());
  const restoringDocumentsRef = useRef<Set<string>>(new Set());
  const applyingRecoveryRef = useRef<Set<string>>(new Set());
  const pendingRef = useRef<Map<string, InternalPendingOpen>>(new Map());
  const pendingEditOpenRef = useRef<Map<string, InternalPendingEditOpen>>(new Map());
  const activeRecoveryByTabRef = useRef<Map<string, InternalPendingRecovery>>(new Map());
  const activePrepareSaveByTabRef = useRef<Set<string>>(new Set());
  const activeSaveAttemptByTabRef = useRef<Map<string, SaveAttemptRecord>>(new Map());
  const activeRefreshByTabRef = useRef<Map<string, PostSaveRefreshRecord>>(new Map());
  const activeReloadByTabRef = useRef<Map<string, ReloadOperationRecord>>(new Map());
  const settledJobHistoryRef = useRef<BoundedSettledJobHistory>(
    new BoundedSettledJobHistory(MAX_SETTLED_JOB_HISTORY),
  );
  const unreleasedAuthoritiesRef = useRef<Map<string, AuthorityFenceRecord>>(new Map());
  const unresolvedMutationFencesRef = useRef<Map<string, UnresolvedMutationFence>>(new Map());
  const peakUnresolvedFencesRef = useRef<number>(0);

  const opGenByTabRef = useRef<Map<string, number>>(new Map());
  const nextAuthorityGenRef = useRef<number>(0);
  const nextRecoveryIdRef = useRef<number>(0);
  const nextSaveOpIdRef = useRef<number>(0);
  const nextRefreshOpIdRef = useRef<number>(0);
  const nextReloadOpIdRef = useRef<number>(0);
  const pollSeqRef = useRef<number>(0);
  const lastAppliedPollSeqRef = useRef<number>(0);

  const externalReservationsRef = useRef<
    Map<string, { hostId: string; hostSessionId: string; sftpSessionId: string; path: string }>
  >(new Map());
  const externalEditsRef = useRef<Map<string, ExternalEditRecord>>(new Map());
  const externalDirtyIdsRef = useRef<Set<string>>(new Set());
  const sessionByHostRef = useRef<
    Map<
      string,
      {
        connected: boolean;
        hostSessionId: string | null;
        sftpSessionId: string | null;
        sftpChannelState: SftpChannelStateObservation;
        lastRevision: number;
        sftpActivatedAtSaveSeq: number;
      }
    >
  >(new Map());
  const purgedHostWatermarksRef = useRef<Map<string, number>>(new Map());
  const evictedPurgeRevisionFloorRef = useRef<number>(0);
  const globalHighestObservedRevisionRef = useRef<number>(0);
  const registeredHostIdsRef = useRef<Set<string> | null>(null);
  const explicitlyAdmittedHostsRef = useRef<Set<string>>(new Set());
  const retiredSessionKeysRef = useRef<BoundedFifoSet<string>>(
    new BoundedFifoSet(MAX_RETIRED_SESSION_KEYS),
  );
  const closeAdmissionFrozenRef = useRef<boolean>(false);
  const mountedRef = useRef(true);

  const syncExternalTransferCount = useCallback(() => {
    if (!mountedRef.current) return;
    let count = 0;
    for (const ext of externalEditsRef.current.values()) {
      if (ext.phase === 'transferring' && ext.activeJobId) {
        count += 1;
      }
    }
    setActiveExternalTransferCount(count);
  }, []);

  const recordPurgedHostWatermark = useCallback((hostId: string, watermark: number) => {
    const map = purgedHostWatermarksRef.current;
    const prev = map.get(hostId);
    if (prev !== undefined) {
      map.delete(hostId);
      map.set(hostId, Math.max(prev, watermark));
      return;
    }
    while (map.size >= MAX_TRACKED_RETIRED_HOSTS) {
      const oldest = map.entries().next().value as [string, number] | undefined;
      if (!oldest) break;
      map.delete(oldest[0]);
      evictedPurgeRevisionFloorRef.current = Math.max(
        evictedPurgeRevisionFloorRef.current,
        oldest[1],
      );
    }
    map.set(hostId, watermark);
  }, []);

  const allocateAuthority = useCallback(
    (
      documentId: string,
      session: SessionOwnerTuple,
      path: string,
    ): EditorAuthorityHandle => {
      nextAuthorityGenRef.current += 1;
      return {
        documentId,
        session: ownerTuple(session),
        path,
        authorityGeneration: nextAuthorityGenRef.current,
        usable: true,
        ownershipState: 'active',
      };
    },
    [],
  );

  const bumpTabGen = useCallback((tabId: string): number => {
    const next = (opGenByTabRef.current.get(tabId) ?? 0) + 1;
    opGenByTabRef.current.set(tabId, next);
    return next;
  }, []);

  const bumpHistoryRevision = useCallback(() => {
    if (mountedRef.current) {
      setHistoryRevision((rev) => rev + 1);
    }
  }, []);

  const commitActiveByHost = useCallback(
    (updater: (current: Record<string, string | null>) => Record<string, string | null>) => {
      const next = updater(activeByHostRef.current);
      if (next === activeByHostRef.current) return;
      activeByHostRef.current = next;
      if (mountedRef.current) {
        setActiveByHost(next);
      }
    },
    [],
  );

  const buildHistoryEvictionContext = useCallback(
    (docsOverride?: readonly ReadOnlyDocumentTab[]) => {
      const docsList = docsOverride ?? documentsRef.current;
      const openTabIds = new Set<string>(docsList.map((doc) => doc.id));
      const activeTabIds = new Set<string>();
      for (const activeId of Object.values(activeByHostRef.current)) {
        if (activeId && openTabIds.has(activeId)) {
          activeTabIds.add(activeId);
        }
      }
      return { openTabIds, activeTabIds };
    },
    [],
  );

  const isSessionLive = useCallback((session: SessionOwnerTuple): boolean => {
    if (
      purgedHostWatermarksRef.current.has(session.hostId) ||
      (registeredHostIdsRef.current !== null && !registeredHostIdsRef.current.has(session.hostId)) ||
      retiredSessionKeysRef.current.has(retiredHostSessionKey(session.hostId, session.hostSessionId)) ||
      retiredSessionKeysRef.current.has(
        retiredSftpSessionKey(session.hostId, session.hostSessionId, session.id),
      )
    ) {
      return false;
    }
    const tracked = sessionByHostRef.current.get(session.hostId);
    if (!tracked) return true;
    return (
      tracked.connected &&
      tracked.hostSessionId === session.hostSessionId &&
      tracked.sftpSessionId === session.id
    );
  }, []);

  const recordTabHistoryVersion = useCallback(
    (
      input: RecordHistoryVersionInput,
      docsOverride?: readonly ReadOnlyDocumentTab[],
    ): SessionHistoryVersion | null => {
      if (!mountedRef.current) {
        return null;
      }
      const docsList = docsOverride ?? documentsRef.current;
      const liveTab = docsList.find((doc) => doc.id === input.documentId);
      if (
        !liveTab ||
        liveTab.disconnected ||
        liveTab.hostId !== input.hostId ||
        liveTab.hostSessionId !== input.hostSessionId ||
        liveTab.sftpSessionId !== input.sftpSessionId ||
        liveTab.path !== input.path
      ) {
        return null;
      }
      if (
        !isSessionLive({
          hostId: input.hostId,
          hostSessionId: input.hostSessionId,
          id: input.sftpSessionId,
        })
      ) {
        return null;
      }
      const recorded = historyStoreRef.current.recordVersion(
        input,
        buildHistoryEvictionContext(docsList),
      );
      if (recorded) {
        bumpHistoryRevision();
      }
      return recorded;
    },
    [buildHistoryEvictionContext, bumpHistoryRevision, isSessionLive],
  );

  const getDocumentHistory = useCallback(
    (documentId: string): readonly SessionHistoryVersion[] => {
      const tab = documentsRef.current.find((doc) => doc.id === documentId);
      if (!tab || tab.disconnected || !isSessionLive(tabSession(tab))) {
        return [];
      }
      return historyStoreRef.current.getDocumentVersions(tab.id, {
        hostId: tab.hostId,
        hostSessionId: tab.hostSessionId,
        sftpSessionId: tab.sftpSessionId,
        path: tab.path,
      });
    },
    [isSessionLive],
  );

  const getHistoryBudgetStats = useCallback(
    (): SessionHistoryBudgetStats => historyStoreRef.current.getStats(),
    [],
  );

  const commitDocuments = useCallback((nextDocs: ReadOnlyDocumentTab[]) => {
    documentsRef.current = nextDocs;
    if (mountedRef.current) {
      setDocuments(nextDocs);
    }
  }, []);

  const updateTab = useCallback(
    (documentId: string, updater: (doc: ReadOnlyDocumentTab) => ReadOnlyDocumentTab) => {
      let changed = false;
      const nextDocs = documentsRef.current.map((doc) => {
        if (doc.id !== documentId) return doc;
        const updated = updater(doc);
        if (updated !== doc) changed = true;
        return updated;
      });
      if (changed) {
        commitDocuments(nextDocs);
      }
      return changed;
    },
    [commitDocuments],
  );

  const retireHostSessionKeys = useCallback(
    (hostId: string, hostSessionId: string | null, sftpSessionId: string | null) => {
      if (hostSessionId) {
        retiredSessionKeysRef.current.add(retiredHostSessionKey(hostId, hostSessionId));
      }
      if (hostSessionId && sftpSessionId) {
        retiredSessionKeysRef.current.add(
          retiredSftpSessionKey(hostId, hostSessionId, sftpSessionId),
        );
      }
    },
    [],
  );

  const syncMutationFenceState = useCallback(() => {
    if (!mountedRef.current) return;
    setUnresolvedMutationFences(Array.from(unresolvedMutationFencesRef.current.values()));
    setProtectedWorkVersion((version) => version + 1);
  }, []);

  const updatePeakUnresolvedFences = useCallback(() => {
    const combined = new Set<string>();
    for (const rec of unreleasedAuthoritiesRef.current.values()) {
      combined.add(
        mutationDestinationKey(
          rec.authority.session.hostId,
          rec.authority.session.hostSessionId,
          rec.authority.session.id,
          rec.authority.path,
        ),
      );
    }
    for (const key of unresolvedMutationFencesRef.current.keys()) {
      combined.add(key);
    }
    if (combined.size > peakUnresolvedFencesRef.current) {
      peakUnresolvedFencesRef.current = combined.size;
    }
  }, []);

  const getReservedAuthoritySlots = useCallback((): number => {
    const liveFenceDestKeys = new Set<string>();
    let liveAuthorityCount = 0;
    for (const rec of unreleasedAuthoritiesRef.current.values()) {
      if (isSessionLive(rec.authority.session)) {
        liveAuthorityCount += 1;
        liveFenceDestKeys.add(
          mutationDestinationKey(
            rec.authority.session.hostId,
            rec.authority.session.hostSessionId,
            rec.authority.session.id,
            rec.authority.path,
          ),
        );
      }
    }
    let liveMutationCount = 0;
    for (const [key, fence] of unresolvedMutationFencesRef.current.entries()) {
      if (
        isSessionLive({
          hostId: fence.hostId,
          hostSessionId: fence.hostSessionId,
          id: fence.sftpSessionId,
        }) &&
        !liveFenceDestKeys.has(key)
      ) {
        liveMutationCount += 1;
        liveFenceDestKeys.add(key);
      }
    }
    let tabSlots = 0;
    for (const doc of documentsRef.current) {
      if (doc.disconnected) continue;
      const destKey = mutationDestinationKey(doc.hostId, doc.hostSessionId, doc.sftpSessionId, doc.path);
      const auth = effectiveTabAuthority(doc);
      const holdsListedFence =
        liveFenceDestKeys.has(destKey) ||
        (auth !== null && unreleasedAuthoritiesRef.current.has(authorityFenceKey(auth)));
      if (
        !holdsListedFence &&
        (doc.editable ||
          doc.editDocumentId !== null ||
          doc.retainedAuthority !== null ||
          doc.activeSaveOpId !== null ||
          doc.refreshPending ||
          doc.reloadPending ||
          doc.editState === 'openingForEdit' ||
          doc.editState === 'savePreparation' ||
          doc.editState === 'cancellingSave' ||
          doc.editState === 'saving' ||
          doc.editState === 'reloading' ||
          doc.editState === 'outcomeUnknown' ||
          doc.conflictRecovery?.remoteRevision != null ||
          doc.conflictRecovery?.phase === 'acquiringRemote')
      ) {
        tabSlots += 1;
      }
    }
    let newPendingOpens = 0;
    for (const item of pendingEditOpenRef.current.values()) {
      if (!item.cancelled && item.targetTabId === null && isSessionLive(item.session)) {
        newPendingOpens += 1;
      }
    }
    let externalSlots = 0;
    for (const ext of externalEditsRef.current.values()) {
      if (ext.disconnected) continue;
      const extSession: SessionOwnerTuple = {
        hostId: ext.hostId,
        hostSessionId: ext.hostSessionId,
        id: ext.sftpSessionId,
      };
      if (!isSessionLive(extSession)) continue;
      const destKey = mutationDestinationKey(ext.hostId, ext.hostSessionId, ext.sftpSessionId, ext.path);
      if (!liveFenceDestKeys.has(destKey)) {
        externalSlots += 1;
        liveFenceDestKeys.add(destKey);
      }
    }
    let externalReservationSlots = 0;
    for (const res of externalReservationsRef.current.values()) {
      const resSession: SessionOwnerTuple = {
        hostId: res.hostId,
        hostSessionId: res.hostSessionId,
        id: res.sftpSessionId,
      };
      if (!isSessionLive(resSession)) continue;
      const destKey = mutationDestinationKey(res.hostId, res.hostSessionId, res.sftpSessionId, res.path);
      if (!liveFenceDestKeys.has(destKey)) {
        externalReservationSlots += 1;
        liveFenceDestKeys.add(destKey);
      }
    }
    return (
      liveAuthorityCount +
      liveMutationCount +
      tabSlots +
      newPendingOpens +
      externalSlots +
      externalReservationSlots
    );
  }, [isSessionLive]);

  const isFenceBudgetExhausted = useCallback((): boolean => {
    return getReservedAuthoritySlots() >= MAX_UNRESOLVED_AUTHORITY_FENCES;
  }, [getReservedAuthoritySlots]);

  const recordAuthorityFence = useCallback(
    (authority: EditorAuthorityHandle, cleanupInFlight: boolean): string => {
      const key = authorityFenceKey(authority);
      unreleasedAuthoritiesRef.current.set(key, {
        key,
        authority,
        createdAtMs: Date.now(),
        cleanupInFlight,
      });
      updatePeakUnresolvedFences();
      return key;
    },
    [updatePeakUnresolvedFences],
  );

  const pruneEmptyHostBucketIfUnused = useCallback((hostId: string) => {
    const hostMap = retainedHostUnresolvedByHostRef.current;
    const bucket = hostMap.get(hostId);
    if (
      bucket &&
      bucket.entries.size === 0 &&
      bucket.activeReservations.size === 0 &&
      !bucket.overflowed
    ) {
      hostMap.delete(hostId);
    }
    if (hostMap.size === 0) {
      globalHostCapacityInvariantViolatedRef.current = false;
    }
  }, []);

  const pruneAllEmptyHostBuckets = useCallback(() => {
    const hostMap = retainedHostUnresolvedByHostRef.current;
    for (const [candidateHostId, candidateBucket] of hostMap.entries()) {
      if (
        candidateBucket.entries.size === 0 &&
        candidateBucket.activeReservations.size === 0 &&
        !candidateBucket.overflowed
      ) {
        hostMap.delete(candidateHostId);
      }
    }
    if (hostMap.size === 0) {
      globalHostCapacityInvariantViolatedRef.current = false;
    }
  }, []);

  const countOccupiedCapacityHosts = useCallback((): number => {
    pruneAllEmptyHostBuckets();
    return retainedHostUnresolvedByHostRef.current.size;
  }, [pruneAllEmptyHostBuckets]);

  const countRetainedHostBuckets = useCallback((): number => {
    let count = 0;
    for (const bucket of retainedHostUnresolvedByHostRef.current.values()) {
      if (bucket.entries.size > 0 || bucket.overflowed) {
        count += 1;
      }
    }
    return count;
  }, []);

  const getHostReservedMutationSlots = useCallback((hostId: string): number => {
    const bucket = retainedHostUnresolvedByHostRef.current.get(hostId);
    if (!bucket) return 0;
    let slots = bucket.entries.size;
    for (const res of bucket.activeReservations.values()) {
      slots += res.requiredSlots;
    }
    return slots;
  }, []);

  const canAdmitHostMutationCapacity = useCallback(
    (
      hostId: string,
      requiredSlots: number,
    ):
      | { readonly ok: true }
      | {
          readonly ok: false;
          readonly kind: 'hostOverflow' | 'hostCapacity' | 'globalCapacity';
          readonly reason: string;
        } => {
      const occupiedHosts = countOccupiedCapacityHosts();
      const hostMap = retainedHostUnresolvedByHostRef.current;
      const bucket = hostMap.get(hostId);
      if (bucket?.overflowed) {
        return {
          ok: false,
          kind: 'hostOverflow',
          reason:
            bucket.overflowReason ??
            `Retained unresolved-mutation protection reached capacity (${MAX_RETAINED_HOST_UNRESOLVED_MUTATIONS}) on this host; further mutations fail closed until host state is purged.`,
        };
      }
      if (!bucket) {
        if (globalHostCapacityInvariantViolatedRef.current) {
          return {
            ok: false,
            kind: 'globalCapacity',
            reason:
              'Global retained unresolved-mutation host capacity invariant was exceeded by an unadmitted operation. Purge affected hosts before dispatching mutations on this host.',
          };
        }
        if (occupiedHosts >= MAX_TRACKED_RETAINED_MUTATION_HOSTS) {
          return {
            ok: false,
            kind: 'globalCapacity',
            reason: `Global unresolved-mutation host capacity (${MAX_TRACKED_RETAINED_MUTATION_HOSTS} hosts) is full across active and retained hosts. Settle or purge another host before dispatching mutations on this host.`,
          };
        }
      }
      const reserved = getHostReservedMutationSlots(hostId);
      if (reserved + requiredSlots > MAX_RETAINED_HOST_UNRESOLVED_MUTATIONS) {
        return {
          ok: false,
          kind: 'hostCapacity',
          reason: `Host unresolved-mutation protection capacity (${MAX_RETAINED_HOST_UNRESOLVED_MUTATIONS}) is full (${reserved} reserved). Resolve or purge unresolved mutations on this host before dispatching another operation.`,
        };
      }
      return { ok: true };
    },
    [countOccupiedCapacityHosts, getHostReservedMutationSlots],
  );

  const acquireMutationCapacity = useCallback(
    (
      hostId: string,
      requiredSlots: number,
      source: ActiveCapacityReservation['source'],
      ownerOpKey: string,
    ):
      | { readonly ok: true; readonly tokenId: string }
      | {
          readonly ok: false;
          readonly kind: 'hostOverflow' | 'hostCapacity' | 'globalCapacity';
          readonly reason: string;
        } => {
      const check = canAdmitHostMutationCapacity(hostId, requiredSlots);
      if (!check.ok) {
        return check;
      }
      const hostMap = retainedHostUnresolvedByHostRef.current;
      let bucket = hostMap.get(hostId);
      if (!bucket) {
        bucket = {
          hostId,
          activeReservations: new Map(),
          entries: new Map(),
          overflowed: false,
          overflowReason: null,
        };
        hostMap.set(hostId, bucket);
      }
      const tokenId = nextRequestId();
      bucket.activeReservations.set(tokenId, {
        tokenId,
        hostId,
        source,
        ownerOpKey,
        requiredSlots,
        converted: false,
      });
      return { ok: true, tokenId };
    },
    [canAdmitHostMutationCapacity],
  );

  const releaseMutationCapacity = useCallback(
    (hostId: string, tokenId: string | null | undefined) => {
      if (!tokenId) return;
      const bucket = retainedHostUnresolvedByHostRef.current.get(hostId);
      if (!bucket) return;
      bucket.activeReservations.delete(tokenId);
      pruneEmptyHostBucketIfUnused(hostId);
    },
    [pruneEmptyHostBucketIfUnused],
  );

  const recordRetainedHostUnresolvedMutation = useCallback(
    (entry: Omit<RetainedHostMutationProtection, 'createdAtMs'>) => {
      const hostMap = retainedHostUnresolvedByHostRef.current;
      let bucket = hostMap.get(entry.hostId);
      if (bucket && bucket.entries.has(entry.key)) {
        const existing = bucket.entries.get(entry.key)!;
        bucket.entries.delete(entry.key);
        bucket.entries.set(entry.key, {
          ...entry,
          terminalOutcomeUnknown: existing.terminalOutcomeUnknown || entry.terminalOutcomeUnknown,
          createdAtMs: existing.createdAtMs,
        });
        return;
      }
      if (!bucket) {
        pruneAllEmptyHostBuckets();
        if (hostMap.size >= MAX_TRACKED_RETAINED_MUTATION_HOSTS) {
          // Never evict another host's retained protection; record diagnostic invariant violation.
          globalHostCapacityInvariantViolatedRef.current = true;
          return;
        }
        bucket = {
          hostId: entry.hostId,
          activeReservations: new Map(),
          entries: new Map(),
          overflowed: false,
          overflowReason: null,
        };
        hostMap.set(entry.hostId, bucket);
      }
      if (bucket.entries.size >= MAX_RETAINED_HOST_UNRESOLVED_MUTATIONS) {
        // Never evict an existing unresolved mutation; mark ONLY this host overflowed.
        bucket.overflowed = true;
        bucket.overflowReason = `Retained unresolved-mutation protection exceeded capacity (${MAX_RETAINED_HOST_UNRESOLVED_MUTATIONS}) on this host; further mutations fail closed until host state is purged.`;
        return;
      }
      bucket.entries.set(entry.key, { ...entry, createdAtMs: Date.now() });
    },
    [pruneAllEmptyHostBuckets],
  );

  const convertReservedCapacityToRetained = useCallback(
    (
      hostId: string,
      tokenId: string | null | undefined,
      entriesToRetain: readonly Omit<RetainedHostMutationProtection, 'createdAtMs'>[],
    ) => {
      const bucket = retainedHostUnresolvedByHostRef.current.get(hostId);
      const token = tokenId && bucket ? bucket.activeReservations.get(tokenId) : undefined;
      if (bucket && token) {
        const now = Date.now();
        for (const entry of entriesToRetain) {
          if (bucket.entries.has(entry.key)) {
            const existing = bucket.entries.get(entry.key)!;
            bucket.entries.delete(entry.key);
            bucket.entries.set(entry.key, {
              ...entry,
              terminalOutcomeUnknown:
                existing.terminalOutcomeUnknown || entry.terminalOutcomeUnknown,
              createdAtMs: existing.createdAtMs,
            });
          } else if (bucket.entries.size >= MAX_RETAINED_HOST_UNRESOLVED_MUTATIONS) {
            bucket.overflowed = true;
            bucket.overflowReason = `Retained unresolved-mutation protection exceeded capacity (${MAX_RETAINED_HOST_UNRESOLVED_MUTATIONS}) on this host; further mutations fail closed until host state is purged.`;
          } else {
            bucket.entries.set(entry.key, { ...entry, createdAtMs: now });
          }
        }
        token.converted = true;
        bucket.activeReservations.delete(tokenId!);
        pruneEmptyHostBucketIfUnused(hostId);
        return;
      }
      for (const entry of entriesToRetain) {
        recordRetainedHostUnresolvedMutation(entry);
      }
    },
    [pruneEmptyHostBucketIfUnused, recordRetainedHostUnresolvedMutation],
  );

  const recordUnresolvedMutationFence = useCallback(
    (
      session: SessionOwnerTuple,
      path: string,
      saveOpId: number,
      jobId: string | null,
      reason: string,
      options?: {
        expectedDestinationDisplay?: string | null;
        terminalOutcomeUnknown?: boolean;
        capacityTokenId?: string | null;
      },
    ) => {
      const key = mutationDestinationKey(session.hostId, session.hostSessionId, session.id, path);
      const expectedDestinationDisplay =
        options?.expectedDestinationDisplay ??
        (jobId ? canonicalDisplayPath(path) : null);
      const terminalOutcomeUnknown = options?.terminalOutcomeUnknown ?? false;
      unresolvedMutationFencesRef.current.set(key, {
        key,
        hostId: session.hostId,
        hostSessionId: session.hostSessionId,
        sftpSessionId: session.id,
        path,
        saveOpId,
        jobId,
        expectedDestinationDisplay,
        terminalOutcomeUnknown,
        reason,
        createdAtMs: Date.now(),
      });
      const retainedEntry: Omit<RetainedHostMutationProtection, 'createdAtMs'> = {
        key: `${key}:${saveOpId}`,
        hostId: session.hostId,
        hostSessionId: session.hostSessionId,
        sftpSessionId: session.id,
        path,
        saveOpId,
        jobId,
        expectedDestinationDisplay,
        source: 'editorSave',
        terminalOutcomeUnknown,
        reason,
      };
      if (options?.capacityTokenId !== undefined) {
        convertReservedCapacityToRetained(session.hostId, options.capacityTokenId, [retainedEntry]);
      } else {
        recordRetainedHostUnresolvedMutation(retainedEntry);
      }
      updatePeakUnresolvedFences();
      syncMutationFenceState();
    },
    [
      convertReservedCapacityToRetained,
      recordRetainedHostUnresolvedMutation,
      syncMutationFenceState,
      updatePeakUnresolvedFences,
    ],
  );

  const removeFenceIfExactGeneration = useCallback((key: string, authorityGeneration: number) => {
    const existing = unreleasedAuthoritiesRef.current.get(key);
    if (existing && existing.authority.authorityGeneration === authorityGeneration) {
      unreleasedAuthoritiesRef.current.delete(key);
    }
  }, []);

  const fenceOrDiscardAbandonedAuthority = useCallback(
    (
      session: SessionOwnerTuple,
      documentId: string,
      path: string,
      ownershipState: 'staleCleanupRequired' | 'executionAmbiguous',
      existing?: EditorAuthorityHandle | null,
    ) => {
      const ownedSession = ownerTuple(session);
      if (!isSessionLive(ownedSession)) {
        if (ownershipState !== 'executionAmbiguous') {
          void filesApi.discardTextDocument(ownedSession, documentId).catch(() => undefined);
        }
        return;
      }
      const handle: EditorAuthorityHandle =
        existing && existing.authorityGeneration > 0
          ? { ...existing, session: ownedSession, usable: false, ownershipState }
          : {
              ...allocateAuthority(documentId, ownedSession, path),
              usable: false,
              ownershipState,
            };

      if (ownershipState === 'executionAmbiguous') {
        recordAuthorityFence(handle, false);
        if (mountedRef.current) {
          setProtectedWorkVersion((version) => version + 1);
        }
        return;
      }

      const key = recordAuthorityFence(handle, true);
      if (mountedRef.current) {
        setProtectedWorkVersion((version) => version + 1);
      }
      void filesApi
        .discardTextDocument(handle.session, handle.documentId)
        .then(() => {
          removeFenceIfExactGeneration(key, handle.authorityGeneration);
          if (mountedRef.current) {
            setProtectedWorkVersion((version) => version + 1);
          }
        })
        .catch(() => {
          const current = unreleasedAuthoritiesRef.current.get(key);
          if (current && current.authority.authorityGeneration === handle.authorityGeneration) {
            current.cleanupInFlight = false;
            if (mountedRef.current) {
              setProtectedWorkVersion((version) => version + 1);
            }
          }
        });
    },
    [allocateAuthority, isSessionLive, recordAuthorityFence, removeFenceIfExactGeneration],
  );

  useEffect(() => {
    mountedRef.current = true;
    const pendingMap = pendingRef.current;
    const pendingEditMap = pendingEditOpenRef.current;
    const activeSaveMap = activeSaveAttemptByTabRef.current;
    const activeRefreshMap = activeRefreshByTabRef.current;
    const activeReloadMap = activeReloadByTabRef.current;
    const activeRecoveryMap = activeRecoveryByTabRef.current;
    const settledHistory = settledJobHistoryRef.current;
    const historyStore = historyStoreRef.current;
    const opGenMap = opGenByTabRef.current;
    const unreleasedMap = unreleasedAuthoritiesRef.current;
    const mutationFencesMap = unresolvedMutationFencesRef.current;
    const externalReservationsMap = externalReservationsRef.current;
    const externalMap = externalEditsRef.current;
    const externalDirtyMap = externalDirtyIdsRef.current;
    const purgedMap = purgedHostWatermarksRef.current;
    const registeredSet = registeredHostIdsRef.current;
    const admittedSet = explicitlyAdmittedHostsRef.current;
    const retiredSet = retiredSessionKeysRef.current;
    const confirmedDirMap = confirmedDirInvalidationsBySessionRef.current;
    const retainedHostMap = retainedHostUnresolvedByHostRef.current;
    const fileMutationMap = activeFileMutationReservationsRef.current;
    const settledFileMutations = settledFileMutationsRef.current;
    return () => {
      mountedRef.current = false;
      closeAdmissionFrozenRef.current = false;
      for (const item of pendingMap.values()) {
        item.cancelled = true;
      }
      pendingMap.clear();
      for (const item of pendingEditMap.values()) {
        item.cancelled = true;
      }
      pendingEditMap.clear();
      for (const refresh of activeRefreshMap.values()) {
        refresh.superseded = true;
      }
      activeRefreshMap.clear();
      for (const reload of activeReloadMap.values()) {
        reload.superseded = true;
      }
      activeReloadMap.clear();
      for (const recovery of activeRecoveryMap.values()) {
        recovery.cancelled = true;
      }
      activeRecoveryMap.clear();
      activeSaveMap.clear();
      for (const doc of documentsRef.current) {
        if (doc.savePlan && doc.editState !== 'outcomeUnknown') {
          bestEffortDiscardPlan(doc.savePlan.session, doc.savePlan.plan.id);
        }
        const authority = effectiveTabAuthority(doc);
        if (authority && authority.ownershipState !== 'executionAmbiguous') {
          void filesApi
            .discardTextDocument(authority.session, authority.documentId)
            .catch(() => undefined);
        }
        const recoveryAuth = doc.conflictRecovery?.remoteRevision?.authority ?? null;
        if (
          recoveryAuth &&
          recoveryAuth.documentId !== authority?.documentId &&
          recoveryAuth.ownershipState !== 'executionAmbiguous'
        ) {
          void filesApi
            .discardTextDocument(recoveryAuth.session, recoveryAuth.documentId)
            .catch(() => undefined);
        }
        disposeRetainedModel(doc.id);
      }
      settledHistory.clear();
      historyStore.clearAll();
      opGenMap.clear();
      unreleasedMap.clear();
      mutationFencesMap.clear();
      externalReservationsMap.clear();
      externalMap.clear();
      externalDirtyMap.clear();
      purgedMap.clear();
      registeredSet?.clear();
      admittedSet.clear();
      retiredSet.clear();
      confirmedDirMap.clear();
      confirmedSessionOverflowSeqRef.current = 0;
      retainedHostMap.clear();
      globalHostCapacityInvariantViolatedRef.current = false;
      fileMutationMap.clear();
      settledFileMutations.clear();
      documentsRef.current = [];
    };
  }, []);

  // Warn before accidental browser/webview unload when dirty or unresolved work exists.
  const hasProtectedWork = useMemo(
    () => documents.some((doc) => closureGuardReason(doc) !== null),
    [documents],
  );
  useEffect(() => {
    if (!hasProtectedWork) return;
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload);
    };
  }, [hasProtectedWork]);

  const syncPendingState = useCallback(() => {
    if (!mountedRef.current) return;
    setPendingOpens(
      Array.from(pendingRef.current.values()).map(
        ({ requestId, hostId, hostSessionId, sftpSessionId, path }) => ({
          requestId,
          hostId,
          hostSessionId,
          sftpSessionId,
          path,
        }),
      ),
    );
  }, []);

  const clearHostError = useCallback((hostId: string) => {
    setErrorsByHost((current) => (current[hostId] ? { ...current, [hostId]: null } : current));
  }, []);

  const hasActiveEditAuthority = useCallback(
    (owner: SessionOwnerTuple, path: string): boolean => {
      const targetTuple = {
        hostId: owner.hostId,
        hostSessionId: owner.hostSessionId,
        sftpSessionId: owner.id,
      };
      for (const res of externalReservationsRef.current.values()) {
        if (sameSessionTuple(res, targetTuple) && res.path === path) {
          return true;
        }
      }
      for (const ext of externalEditsRef.current.values()) {
        if (sameSessionTuple(ext, targetTuple) && ext.path === path) {
          return true;
        }
      }
      for (const item of pendingEditOpenRef.current.values()) {
        if (
          !item.cancelled &&
          sameSessionTuple(
            {
              hostId: item.session.hostId,
              hostSessionId: item.session.hostSessionId,
              sftpSessionId: item.session.id,
            },
            targetTuple,
          ) &&
          item.path === path
        ) {
          return true;
        }
      }
      for (const attempt of activeSaveAttemptByTabRef.current.values()) {
        if (
          isSessionLive(attempt.session) &&
          sameSessionTuple(
            {
              hostId: attempt.session.hostId,
              hostSessionId: attempt.session.hostSessionId,
              sftpSessionId: attempt.session.id,
            },
            targetTuple,
          ) &&
          attempt.path === path
        ) {
          return true;
        }
      }
      for (const refresh of activeRefreshByTabRef.current.values()) {
        if (
          !refresh.superseded &&
          isSessionLive(refresh.session) &&
          sameSessionTuple(
            {
              hostId: refresh.session.hostId,
              hostSessionId: refresh.session.hostSessionId,
              sftpSessionId: refresh.session.id,
            },
            targetTuple,
          ) &&
          refresh.path === path
        ) {
          return true;
        }
      }
      for (const reload of activeReloadByTabRef.current.values()) {
        if (
          !reload.superseded &&
          isSessionLive(reload.session) &&
          sameSessionTuple(
            {
              hostId: reload.session.hostId,
              hostSessionId: reload.session.hostSessionId,
              sftpSessionId: reload.session.id,
            },
            targetTuple,
          ) &&
          reload.path === path
        ) {
          return true;
        }
      }
      for (const recovery of activeRecoveryByTabRef.current.values()) {
        if (
          isSessionLive(recovery.session) &&
          sameSessionTuple(
            {
              hostId: recovery.session.hostId,
              hostSessionId: recovery.session.hostSessionId,
              sftpSessionId: recovery.session.id,
            },
            targetTuple,
          ) &&
          recovery.path === path
        ) {
          return true;
        }
      }
      for (const rec of unreleasedAuthoritiesRef.current.values()) {
        if (
          isSessionLive(rec.authority.session) &&
          sameSessionTuple(
            {
              hostId: rec.authority.session.hostId,
              hostSessionId: rec.authority.session.hostSessionId,
              sftpSessionId: rec.authority.session.id,
            },
            targetTuple,
          ) &&
          rec.authority.path === path
        ) {
          return true;
        }
      }
      for (const fence of unresolvedMutationFencesRef.current.values()) {
        if (
          isSessionLive({
            hostId: fence.hostId,
            hostSessionId: fence.hostSessionId,
            id: fence.sftpSessionId,
          }) &&
          sameSessionTuple(fence, targetTuple) &&
          fence.path === path
        ) {
          return true;
        }
      }
      return documentsRef.current.some(
        (doc) =>
          isWriteAuthorityActiveOnTab(doc) &&
          sameSessionTuple(doc, targetTuple) &&
          doc.path === path,
      );
    },
    [isSessionLive],
  );

  const makeExternalRecord = (
    owner: SessionOwnerTuple,
    path: string,
    externalDocumentId: string,
  ): ExternalEditRecord => ({
    id: externalDocumentId,
    hostId: owner.hostId,
    hostSessionId: owner.hostSessionId,
    sftpSessionId: owner.id,
    path,
    dirty: false,
    disconnected: false,
    phase: 'idle',
    activeSaveOpId: null,
    activePlanId: null,
    activeJobId: null,
    expectedDestinationDisplay: null,
    consecutivePollErrors: 0,
    missingJobPolls: 0,
    lastPollSeq: pollSeqRef.current,
    outcomeUnknown: false,
    capacityTokenId: null,
  });

  const findActiveFileMutationConflict = useCallback(
    (owner: SessionOwnerTuple, path: string): ActiveFileMutationReservation | null => {
      for (const res of activeFileMutationReservationsRef.current.values()) {
        if (res.hostId !== owner.hostId) continue;
        if (pathsConflictConservatively(path, res.sourcePath)) {
          return res;
        }
        if (res.destinationPath !== undefined && pathsConflictConservatively(path, res.destinationPath)) {
          return res;
        }
      }
      return null;
    },
    [],
  );

  const findApplicableRetainedProtection = useCallback(
    (hostId: string, path: string): MutationProtectionConflict | null => {
      const bucket = retainedHostUnresolvedByHostRef.current.get(hostId);
      if (bucket?.overflowed) {
        return {
          kind: 'hostOverflow',
          hostId,
          path,
          reason:
            bucket.overflowReason ??
            `Retained unresolved-mutation protection reached capacity (${MAX_RETAINED_HOST_UNRESOLVED_MUTATIONS}) on this host; further mutations fail closed until host state is purged.`,
        };
      }
      if (bucket) {
        for (const rec of bucket.entries.values()) {
          if (pathsConflictConservatively(path, rec.path)) {
            return { kind: 'retainedProtection', record: rec };
          }
        }
      } else if (globalHostCapacityInvariantViolatedRef.current) {
        return {
          kind: 'globalInvariantViolation',
          hostId,
          path,
          reason:
            'Global retained unresolved-mutation host capacity invariant was exceeded across other hosts. Purge affected hosts before dispatching mutations on this host.',
        };
      }
      return null;
    },
    [],
  );

  const findConflictingMutationProtection = useCallback(
    (owner: SessionOwnerTuple, path: string): MutationProtectionConflict | null => {
      const activeConflict = findActiveFileMutationConflict(owner, path);
      if (activeConflict) {
        return { kind: 'activeFileMutation', reservation: activeConflict };
      }
      for (const fence of unresolvedMutationFencesRef.current.values()) {
        if (
          fence.hostId === owner.hostId &&
          isSessionLive({
            hostId: fence.hostId,
            hostSessionId: fence.hostSessionId,
            id: fence.sftpSessionId,
          }) &&
          pathsConflictConservatively(path, fence.path)
        ) {
          return { kind: 'liveUnresolvedFence', fence };
        }
      }
      return findApplicableRetainedProtection(owner.hostId, path);
    },
    [findActiveFileMutationConflict, findApplicableRetainedProtection, isSessionLive],
  );

  const recordConfirmedSaveInvalidation = useCallback(
    (owner: SessionOwnerTuple, saveOpId: number, path: string) => {
      confirmedSaveSeqRef.current += 1;
      const seq = confirmedSaveSeqRef.current;
      const parentPath = parentRemotePath(path);
      if (mountedRef.current) {
        setConfirmedSaveSignal({
          seq,
          saveOpId,
          hostId: owner.hostId,
          hostSessionId: owner.hostSessionId,
          sftpSessionId: owner.id,
          path,
          parentPath,
        });
      }
      if (parentPath) {
        const sessionKey = `${owner.hostId}:${owner.hostSessionId}:${owner.id}`;
        const sessionMap = confirmedDirInvalidationsBySessionRef.current;
        let bucket = sessionMap.get(sessionKey);
        if (!bucket) {
          if (sessionMap.size >= MAX_TRACKED_INVALIDATION_SESSIONS) {
            for (const [candidateKey, candidateBucket] of sessionMap.entries()) {
              if (!isSessionLive(candidateBucket.owner)) {
                sessionMap.delete(candidateKey);
              }
            }
            if (sessionMap.size >= MAX_TRACKED_INVALIDATION_SESSIONS) {
              const oldestSessionKey = sessionMap.keys().next().value;
              if (oldestSessionKey !== undefined) {
                const oldestBucket = sessionMap.get(oldestSessionKey);
                if (oldestBucket) {
                  let evictedMaxSeq = oldestBucket.overflowSeq ?? 0;
                  for (const dirEntry of oldestBucket.dirs.values()) {
                    if (dirEntry.seq > evictedMaxSeq) {
                      evictedMaxSeq = dirEntry.seq;
                    }
                  }
                  if (evictedMaxSeq > confirmedSessionOverflowSeqRef.current) {
                    confirmedSessionOverflowSeqRef.current = evictedMaxSeq;
                  }
                }
                sessionMap.delete(oldestSessionKey);
              }
            }
          }
          bucket = {
            owner: ownerTuple(owner),
            dirs: new Map(),
            overflowSeq: null,
          };
          sessionMap.set(sessionKey, bucket);
        }
        const entry: ConfirmedDirectoryInvalidation = {
          seq,
          saveOpId,
          hostId: owner.hostId,
          hostSessionId: owner.hostSessionId,
          sftpSessionId: owner.id,
          parentPath,
          lastSavedPath: path,
        };
        if (bucket.dirs.has(parentPath)) {
          bucket.dirs.delete(parentPath);
          bucket.dirs.set(parentPath, entry);
        } else {
          if (bucket.dirs.size >= MAX_CONFIRMED_DIR_INVALIDATIONS_PER_SESSION) {
            // Never silently drop unconsumed invalidations on capacity overflow:
            // record high-water overflowSeq so active/revisited directories refresh conservatively.
            const prevOverflow = bucket.overflowSeq ?? 0;
            if (seq > prevOverflow) {
              bucket.overflowSeq = seq;
            }
            const oldestDirKey = bucket.dirs.keys().next().value;
            if (oldestDirKey !== undefined) {
              bucket.dirs.delete(oldestDirKey);
            }
          }
          bucket.dirs.set(parentPath, entry);
        }
      }
      if (mountedRef.current) {
        setConfirmedSaveRevision(seq);
      }
    },
    [isSessionLive],
  );

  const getSessionConfirmedInvalidations = useCallback(
    (owner: SessionOwnerTuple): SessionConfirmedInvalidationSnapshot => {
      if (!isSessionLive(owner)) {
        return { directories: [], overflowSeq: null };
      }
      const sessionKey = `${owner.hostId}:${owner.hostSessionId}:${owner.id}`;
      const bucket = confirmedDirInvalidationsBySessionRef.current.get(sessionKey);
      const tracked = sessionByHostRef.current.get(owner.hostId);
      const globalOverflow = confirmedSessionOverflowSeqRef.current;
      const applicableGlobalOverflow =
        globalOverflow > 0 && (!tracked || tracked.sftpActivatedAtSaveSeq < globalOverflow)
          ? globalOverflow
          : null;
      const sessionOverflow = bucket?.overflowSeq ?? null;
      const overflowSeq =
        sessionOverflow !== null && applicableGlobalOverflow !== null
          ? Math.max(sessionOverflow, applicableGlobalOverflow)
          : (sessionOverflow ?? applicableGlobalOverflow);
      return {
        directories: bucket ? Array.from(bucket.dirs.values()) : [],
        overflowSeq,
      };
    },
    [isSessionLive],
  );

  const acknowledgeDirectoryRefresh = useCallback(
    (owner: SessionOwnerTuple, dirPath: string, upToSeq: number) => {
      const sessionKey = `${owner.hostId}:${owner.hostSessionId}:${owner.id}`;
      const bucket = confirmedDirInvalidationsBySessionRef.current.get(sessionKey);
      if (bucket) {
        const entry = bucket.dirs.get(dirPath);
        if (entry && entry.seq <= upToSeq) {
          bucket.dirs.delete(dirPath);
          if (bucket.dirs.size === 0 && bucket.overflowSeq === null) {
            confirmedDirInvalidationsBySessionRef.current.delete(sessionKey);
          }
        }
      }
    },
    [],
  );

  const retainDispatchedFileMutation = useCallback(
    (
      mutRes: ActiveFileMutationReservation,
      reason: string,
      terminalOutcomeUnknown: boolean,
    ) => {
      const saveOpId = ++nextSaveOpIdRef.current;
      const entriesToRetain: Omit<RetainedHostMutationProtection, 'createdAtMs'>[] = [
        {
          key: `${mutRes.hostId}:${mutRes.hostSessionId}:${mutRes.sftpSessionId}:file:${mutRes.planId}:${mutRes.sourcePath}`,
          hostId: mutRes.hostId,
          hostSessionId: mutRes.hostSessionId,
          sftpSessionId: mutRes.sftpSessionId,
          path: mutRes.sourcePath,
          saveOpId,
          jobId: null,
          planId: mutRes.planId,
          reservationId: mutRes.reservationId,
          expectedDestinationDisplay: mutRes.destinationPath
            ? canonicalDisplayPath(mutRes.destinationPath)
            : null,
          source: 'fileMutation',
          terminalOutcomeUnknown,
          reason,
        },
      ];
      if (mutRes.destinationPath && mutRes.destinationPath !== mutRes.sourcePath) {
        entriesToRetain.push({
          key: `${mutRes.hostId}:${mutRes.hostSessionId}:${mutRes.sftpSessionId}:filedest:${mutRes.planId}:${mutRes.destinationPath}`,
          hostId: mutRes.hostId,
          hostSessionId: mutRes.hostSessionId,
          sftpSessionId: mutRes.sftpSessionId,
          path: mutRes.destinationPath,
          saveOpId,
          jobId: null,
          planId: mutRes.planId,
          reservationId: mutRes.reservationId,
          expectedDestinationDisplay: canonicalDisplayPath(mutRes.destinationPath),
          source: 'fileMutation',
          terminalOutcomeUnknown,
          reason,
        });
      }
      const tokenId = mutRes.capacityTokenId ?? null;
      mutRes.capacityTokenId = null;
      convertReservedCapacityToRetained(mutRes.hostId, tokenId, entriesToRetain);
      if (mountedRef.current) {
        setProtectedWorkVersion((version) => version + 1);
      }
    },
    [convertReservedCapacityToRetained],
  );

  const beginFileMutationExecution = useCallback(
    (
      owner: SessionOwnerTuple,
      input: {
        operation: 'delete' | 'rename';
        planId: string;
        sourcePath: string;
        destinationPath?: string;
        initialPhase?: 'reserved' | 'dispatched';
      },
    ):
      | { readonly ok: true; readonly reservationId: string }
      | { readonly ok: false; readonly reason: string } => {
      if (closeAdmissionFrozenRef.current) {
        return { ok: false, reason: 'Application close is in progress.' };
      }
      if (!isSessionLive(owner)) {
        return {
          ok: false,
          reason: 'Cannot execute file operation because the SFTP session is no longer active.',
        };
      }
      const conflictSrc = findConflictingMutationProtection(owner, input.sourcePath);
      if (conflictSrc) {
        return {
          ok: false,
          reason: formatMutationProtectionReason(conflictSrc, input.operation, input.sourcePath),
        };
      }
      if (input.destinationPath !== undefined) {
        const conflictDest = findConflictingMutationProtection(owner, input.destinationPath);
        if (conflictDest) {
          return {
            ok: false,
            reason: formatMutationProtectionReason(
              conflictDest,
              input.operation,
              input.destinationPath,
            ),
          };
        }
      }
      if (
        activeFileMutationReservationsRef.current.size >= MAX_ACTIVE_FILE_MUTATION_RESERVATIONS
      ) {
        return {
          ok: false,
          reason: 'Too many concurrent file operations are active. Wait for pending operations to finish.',
        };
      }
      const reservationId = nextRequestId();
      const requiredSlots =
        input.destinationPath !== undefined && input.destinationPath !== input.sourcePath ? 2 : 1;
      const capacityCheck = acquireMutationCapacity(
        owner.hostId,
        requiredSlots,
        'fileMutation',
        `file:${reservationId}`,
      );
      if (!capacityCheck.ok) {
        return { ok: false, reason: capacityCheck.reason };
      }
      activeFileMutationReservationsRef.current.set(reservationId, {
        reservationId,
        operation: input.operation,
        hostId: owner.hostId,
        hostSessionId: owner.hostSessionId,
        sftpSessionId: owner.id,
        planId: input.planId,
        sourcePath: input.sourcePath,
        ...(input.destinationPath !== undefined ? { destinationPath: input.destinationPath } : {}),
        phase: input.initialPhase ?? 'reserved',
        capacityTokenId: capacityCheck.tokenId,
      });
      return { ok: true, reservationId };
    },
    [acquireMutationCapacity, findConflictingMutationProtection, isSessionLive],
  );

  const markFileMutationDispatched = useCallback(
    (reservationId: string): boolean => {
      if (closeAdmissionFrozenRef.current) return false;
      const active = activeFileMutationReservationsRef.current.get(reservationId);
      if (!active) return false;
      if (
        !isSessionLive({
          hostId: active.hostId,
          hostSessionId: active.hostSessionId,
          id: active.sftpSessionId,
        })
      ) {
        return false;
      }
      active.phase = 'dispatched';
      return true;
    },
    [isSessionLive],
  );

  const retainDispatchedFileMutationOnDispose = useCallback(
    (reservationId: string) => {
      const active = activeFileMutationReservationsRef.current.get(reservationId);
      if (!active) return;
      if (active.phase === 'dispatched') {
        retainDispatchedFileMutation(
          active,
          `Files view unmounted while ${active.operation} was in flight.`,
          false,
        );
      } else if (active.capacityTokenId) {
        const tokenId = active.capacityTokenId;
        active.capacityTokenId = null;
        releaseMutationCapacity(active.hostId, tokenId);
      }
      activeFileMutationReservationsRef.current.delete(reservationId);
    },
    [releaseMutationCapacity, retainDispatchedFileMutation],
  );

  const settleFileMutationExecution = useCallback(
    (
      reservationId: string,
      owner: SessionOwnerTuple,
      planId: string,
      resolution: {
        readonly outcome: 'confirmed' | 'knownNonExecution' | 'unestablished';
        readonly sourcePath?: string;
        readonly destinationPath?: string;
        readonly reason?: string;
      },
    ) => {
      const settledKey = `${reservationId}:${owner.hostId}:${owner.hostSessionId}:${owner.id}:${planId}`;
      const active = activeFileMutationReservationsRef.current.get(reservationId);
      if (active) {
        if (
          active.hostId !== owner.hostId ||
          active.hostSessionId !== owner.hostSessionId ||
          active.sftpSessionId !== owner.id ||
          active.planId !== planId
        ) {
          return;
        }
      }
      if (settledFileMutationsRef.current.has(settledKey)) {
        return;
      }
      settledFileMutationsRef.current.add(settledKey);

      if (resolution.outcome === 'confirmed' || resolution.outcome === 'knownNonExecution') {
        if (active) {
          const tokenId = active.capacityTokenId ?? null;
          active.capacityTokenId = null;
          activeFileMutationReservationsRef.current.delete(reservationId);
          releaseMutationCapacity(owner.hostId, tokenId);
        }
        const bucket = retainedHostUnresolvedByHostRef.current.get(owner.hostId);
        if (bucket) {
          let changed = false;
          for (const [entryKey, rec] of bucket.entries.entries()) {
            if (
              rec.source === 'fileMutation' &&
              !rec.terminalOutcomeUnknown &&
              rec.hostId === owner.hostId &&
              rec.hostSessionId === owner.hostSessionId &&
              rec.sftpSessionId === owner.id &&
              rec.planId === planId &&
              rec.reservationId === reservationId
            ) {
              bucket.entries.delete(entryKey);
              changed = true;
            }
          }
          pruneEmptyHostBucketIfUnused(owner.hostId);
          if (changed && mountedRef.current) {
            setProtectedWorkVersion((version) => version + 1);
          }
        }
        return;
      }

      const sourcePath = active?.sourcePath ?? resolution.sourcePath;
      const destinationPath = active?.destinationPath ?? resolution.destinationPath;
      const operation = active?.operation ?? 'delete';
      const reason =
        resolution.reason ??
        `File ${operation} outcome could not be established; verify remote state before retrying.`;
      if (sourcePath) {
        retainDispatchedFileMutation(
          {
            reservationId,
            operation,
            hostId: owner.hostId,
            hostSessionId: owner.hostSessionId,
            sftpSessionId: owner.id,
            planId,
            sourcePath,
            ...(destinationPath !== undefined ? { destinationPath } : {}),
            phase: 'dispatched',
            capacityTokenId: active?.capacityTokenId ?? null,
          },
          reason,
          true,
        );
        if (active) {
          active.capacityTokenId = null;
        }
      } else {
        if (active?.capacityTokenId) {
          const tokenId = active.capacityTokenId;
          active.capacityTokenId = null;
          releaseMutationCapacity(owner.hostId, tokenId);
        }
        const bucket = retainedHostUnresolvedByHostRef.current.get(owner.hostId);
        if (bucket) {
          let changed = false;
          for (const rec of bucket.entries.values()) {
            if (
              rec.source === 'fileMutation' &&
              rec.hostId === owner.hostId &&
              rec.hostSessionId === owner.hostSessionId &&
              rec.sftpSessionId === owner.id &&
              rec.planId === planId &&
              rec.reservationId === reservationId &&
              !rec.terminalOutcomeUnknown
            ) {
              rec.terminalOutcomeUnknown = true;
              changed = true;
            }
          }
          if (changed && mountedRef.current) {
            setProtectedWorkVersion((version) => version + 1);
          }
        }
      }
      if (active) {
        activeFileMutationReservationsRef.current.delete(reservationId);
      }
    },
    [pruneEmptyHostBucketIfUnused, releaseMutationCapacity, retainDispatchedFileMutation],
  );

  const endFileMutationExecution = useCallback(
    (reservationId: string) => {
      const active = activeFileMutationReservationsRef.current.get(reservationId);
      if (!active) return;
      if (active.phase === 'dispatched') {
        retainDispatchedFileMutation(
          active,
          `File ${active.operation} ended without confirmed settlement.`,
          true,
        );
      } else if (active.capacityTokenId) {
        const tokenId = active.capacityTokenId;
        active.capacityTokenId = null;
        releaseMutationCapacity(active.hostId, tokenId);
      }
      activeFileMutationReservationsRef.current.delete(reservationId);
    },
    [releaseMutationCapacity, retainDispatchedFileMutation],
  );

  const recordHostUnresolvedFileMutation = useCallback(
    (
      owner: SessionOwnerTuple,
      planId: string,
      sourcePath: string,
      destinationPath: string | undefined,
      reason: string,
    ) => {
      const saveOpId = ++nextSaveOpIdRef.current;
      recordRetainedHostUnresolvedMutation({
        key: `${owner.hostId}:${owner.hostSessionId}:${owner.id}:file:${planId}:${sourcePath}`,
        hostId: owner.hostId,
        hostSessionId: owner.hostSessionId,
        sftpSessionId: owner.id,
        path: sourcePath,
        saveOpId,
        jobId: null,
        planId,
        reservationId: null,
        expectedDestinationDisplay: destinationPath ? canonicalDisplayPath(destinationPath) : null,
        source: 'fileMutation',
        terminalOutcomeUnknown: true,
        reason,
      });
      if (destinationPath && destinationPath !== sourcePath) {
        recordRetainedHostUnresolvedMutation({
          key: `${owner.hostId}:${owner.hostSessionId}:${owner.id}:filedest:${planId}:${destinationPath}`,
          hostId: owner.hostId,
          hostSessionId: owner.hostSessionId,
          sftpSessionId: owner.id,
          path: destinationPath,
          saveOpId,
          jobId: null,
          planId,
          reservationId: null,
          expectedDestinationDisplay: canonicalDisplayPath(destinationPath),
          source: 'fileMutation',
          terminalOutcomeUnknown: true,
          reason,
        });
      }
      if (mountedRef.current) {
        setProtectedWorkVersion((version) => version + 1);
      }
    },
    [recordRetainedHostUnresolvedMutation],
  );

  const hasUnresolvedMutationFence = useCallback(
    (owner: SessionOwnerTuple, path: string): boolean => {
      if (!isSessionLive(owner)) return false;
      for (const fence of unresolvedMutationFencesRef.current.values()) {
        if (
          fence.hostId === owner.hostId &&
          isSessionLive({
            hostId: fence.hostId,
            hostSessionId: fence.hostSessionId,
            id: fence.sftpSessionId,
          }) &&
          pathsConflictConservatively(path, fence.path)
        ) {
          return true;
        }
      }
      return findApplicableRetainedProtection(owner.hostId, path) !== null;
    },
    [findApplicableRetainedProtection, isSessionLive],
  );

  const commitExternalEdit = useCallback(
    (reservationId: string, externalDocumentId: string): boolean => {
      const reserved = externalReservationsRef.current.get(reservationId);
      if (!reserved) return false;
      externalReservationsRef.current.delete(reservationId);

      const owner: SessionOwnerTuple = {
        hostId: reserved.hostId,
        hostSessionId: reserved.hostSessionId,
        id: reserved.sftpSessionId,
      };
      if (
        closeAdmissionFrozenRef.current ||
        !isSessionLive(owner) ||
        findConflictingMutationProtection(owner, reserved.path) !== null ||
        hasActiveEditAuthority(owner, reserved.path) ||
        isFenceBudgetExhausted()
      ) {
        if (mountedRef.current) {
          setProtectedWorkVersion((version) => version + 1);
        }
        return false;
      }
      externalEditsRef.current.set(
        externalDocumentId,
        makeExternalRecord(owner, reserved.path, externalDocumentId),
      );
      if (mountedRef.current) {
        setProtectedWorkVersion((version) => version + 1);
      }
      return true;
    },
    [findConflictingMutationProtection, hasActiveEditAuthority, isFenceBudgetExhausted, isSessionLive],
  );

  const reserveExternalEdit = useCallback(
    (owner: SessionOwnerTuple, path: string): string | null => {
      if (
        closeAdmissionFrozenRef.current ||
        !isSessionLive(owner) ||
        findConflictingMutationProtection(owner, path) !== null ||
        hasActiveEditAuthority(owner, path) ||
        isFenceBudgetExhausted()
      ) {
        return null;
      }
      const reservationId = nextRequestId();
      externalReservationsRef.current.set(reservationId, {
        hostId: owner.hostId,
        hostSessionId: owner.hostSessionId,
        sftpSessionId: owner.id,
        path,
      });
      if (mountedRef.current) {
        setProtectedWorkVersion((version) => version + 1);
      }
      return reservationId;
    },
    [findConflictingMutationProtection, hasActiveEditAuthority, isFenceBudgetExhausted, isSessionLive],
  );

  const releaseExternalEdit = useCallback((id: string) => {
    const removedReservation = externalReservationsRef.current.delete(id);
    const prevExt = externalEditsRef.current.get(id);
    if (prevExt?.capacityTokenId) {
      const tokenId = prevExt.capacityTokenId;
      prevExt.capacityTokenId = null;
      releaseMutationCapacity(prevExt.hostId, tokenId);
    }
    externalEditsRef.current.delete(id);
    const removedDirty = externalDirtyIdsRef.current.delete(id);
    if (prevExt?.phase === 'transferring') {
      syncExternalTransferCount();
    }
    if ((removedReservation || prevExt || removedDirty) && mountedRef.current) {
      setProtectedWorkVersion((version) => version + 1);
    }
  }, [releaseMutationCapacity, syncExternalTransferCount]);

  const abandonExternalEdit = useCallback(
    (
      reservationId: string,
      document: Pick<RemoteTextDocument, 'id' | 'hostId' | 'hostSessionId' | 'sftpSessionId' | 'path'>,
    ) => {
      // Fence BEFORE releasing reservationId so capacity budget never dips momentarily to 0 (DEF-07).
      fenceOrDiscardAbandonedAuthority(
        {
          hostId: document.hostId,
          hostSessionId: document.hostSessionId,
          id: document.sftpSessionId,
        },
        document.id,
        document.path,
        'staleCleanupRequired',
      );
      externalReservationsRef.current.delete(reservationId);
      if (mountedRef.current) {
        setProtectedWorkVersion((version) => version + 1);
      }
    },
    [fenceOrDiscardAbandonedAuthority],
  );

  const abandonExternalAuthority = useCallback(
    (
      document: Pick<RemoteTextDocument, 'id' | 'hostId' | 'hostSessionId' | 'sftpSessionId' | 'path'>,
    ) => {
      fenceOrDiscardAbandonedAuthority(
        {
          hostId: document.hostId,
          hostSessionId: document.hostSessionId,
          id: document.sftpSessionId,
        },
        document.id,
        document.path,
        'staleCleanupRequired',
      );
    },
    [fenceOrDiscardAbandonedAuthority],
  );

  const registerExternalEdit = useCallback(
    (owner: SessionOwnerTuple, path: string, externalDocumentId: string): boolean => {
      const existing = externalEditsRef.current.get(externalDocumentId);
      if (
        existing &&
        sameSessionTuple(existing, {
          hostId: owner.hostId,
          hostSessionId: owner.hostSessionId,
          sftpSessionId: owner.id,
        }) &&
        existing.path === path
      ) {
        return true;
      }
      if (
        closeAdmissionFrozenRef.current ||
        !isSessionLive(owner) ||
        findConflictingMutationProtection(owner, path) !== null ||
        hasActiveEditAuthority(owner, path) ||
        isFenceBudgetExhausted()
      ) {
        return false;
      }
      externalEditsRef.current.set(
        externalDocumentId,
        makeExternalRecord(owner, path, externalDocumentId),
      );
      if (mountedRef.current) {
        setProtectedWorkVersion((version) => version + 1);
      }
      return true;
    },
    [findConflictingMutationProtection, hasActiveEditAuthority, isFenceBudgetExhausted, isSessionLive],
  );

  const settleExternalSave = useCallback(
    (
      externalDocumentId: string,
      saveOpId: number,
      outcome: 'confirmed' | 'failed' | 'cancelled' | 'outcomeUnknown',
      options?: {
        jobId?: string | null;
        expectedDestinationDisplay?: string | null;
        terminalOutcomeUnknown?: boolean;
        reason?: string;
      },
    ) => {
      const ext = externalEditsRef.current.get(externalDocumentId);
      if (!ext) return;
      if (ext.activeSaveOpId !== null && ext.activeSaveOpId !== saveOpId) return;
      const wasTransferring = ext.phase === 'transferring';
      const jobId = options?.jobId ?? ext.activeJobId;
      const expectedDestinationDisplay =
        options?.expectedDestinationDisplay ?? ext.expectedDestinationDisplay;
      const tokenId = ext.capacityTokenId ?? null;
      ext.capacityTokenId = null;
      if (jobId) {
        settledJobHistoryRef.current.record(jobId, outcome);
      }
      const owner: SessionOwnerTuple = {
        hostId: ext.hostId,
        hostSessionId: ext.hostSessionId,
        id: ext.sftpSessionId,
      };
      ext.phase = 'idle';
      ext.activeSaveOpId = null;
      ext.activePlanId = null;
      ext.activeJobId = null;
      ext.expectedDestinationDisplay = null;
      ext.consecutivePollErrors = 0;
      ext.missingJobPolls = 0;

      if (outcome === 'confirmed') {
        recordConfirmedSaveInvalidation(owner, saveOpId, ext.path);
      }
      if (outcome === 'outcomeUnknown') {
        ext.outcomeUnknown = true;
        const unknownReason =
          options?.reason ??
          'The remote save outcome is unknown. Verify or reload the remote file before trying again.';
        const terminalUnknown = options?.terminalOutcomeUnknown ?? false;
        if (isSessionLive(owner)) {
          recordUnresolvedMutationFence(
            owner,
            ext.path,
            saveOpId,
            jobId ?? null,
            unknownReason,
            {
              expectedDestinationDisplay: expectedDestinationDisplay ?? null,
              terminalOutcomeUnknown: terminalUnknown,
              capacityTokenId: tokenId,
            },
          );
        } else {
          const fenceKey = mutationDestinationKey(
            owner.hostId,
            owner.hostSessionId,
            owner.id,
            ext.path,
          );
          convertReservedCapacityToRetained(owner.hostId, tokenId, [
            {
              key: `${fenceKey}:${saveOpId}`,
              hostId: owner.hostId,
              hostSessionId: owner.hostSessionId,
              sftpSessionId: owner.id,
              path: ext.path,
              saveOpId,
              jobId: jobId ?? null,
              expectedDestinationDisplay:
                expectedDestinationDisplay ?? (jobId ? canonicalDisplayPath(ext.path) : null),
              source: 'editorSave',
              terminalOutcomeUnknown: terminalUnknown,
              reason: unknownReason,
            },
          ]);
        }
      } else {
        releaseMutationCapacity(owner.hostId, tokenId);
      }
      if (wasTransferring) {
        syncExternalTransferCount();
      }
      if (mountedRef.current) {
        setProtectedWorkVersion((version) => version + 1);
      }
    },
    [
      convertReservedCapacityToRetained,
      isSessionLive,
      recordConfirmedSaveInvalidation,
      recordUnresolvedMutationFence,
      releaseMutationCapacity,
      syncExternalTransferCount,
    ],
  );

  const beginExternalOperation = useCallback(
    (
      externalDocumentId: string,
      kind: 'planning' | 'cancellingPlan' | 'executing' | 'reloading',
      meta?: { planId?: string | null },
    ): { readonly ok: true; readonly saveOpId: number } | { readonly ok: false; readonly reason: string } => {
      if (closeAdmissionFrozenRef.current) {
        return { ok: false, reason: 'Application close is in progress.' };
      }
      const ext = externalEditsRef.current.get(externalDocumentId);
      if (!ext) {
        return { ok: false, reason: 'The editor document no longer holds shared authority.' };
      }
      const owner: SessionOwnerTuple = {
        hostId: ext.hostId,
        hostSessionId: ext.hostSessionId,
        id: ext.sftpSessionId,
      };
      if (ext.disconnected || !isSessionLive(owner)) {
        return { ok: false, reason: 'The SFTP session is no longer active.' };
      }
      if (kind !== 'cancellingPlan') {
        const conflictingProtection = findConflictingMutationProtection(owner, ext.path);
        if (conflictingProtection) {
          return {
            ok: false,
            reason: formatMutationProtectionReason(conflictingProtection, kind, ext.path),
          };
        }
      }
      if (
        (kind === 'planning' || kind === 'executing') &&
        hasUnresolvedMutationFence(owner, ext.path)
      ) {
        return {
          ok: false,
          reason: 'This file has an unresolved remote save outcome; reload or reconnect before saving.',
        };
      }
      if (ext.phase === 'executing' || ext.phase === 'transferring' || ext.phase === 'reloading') {
        return {
          ok: false,
          reason: 'Another remote editor operation is already in progress for this file.',
        };
      }
      if (kind === 'executing' && ext.phase !== 'awaitingApproval' && ext.phase !== 'idle') {
        return { ok: false, reason: 'Save approval state is no longer current.' };
      }
      const saveOpId =
        kind === 'executing'
          ? ++nextSaveOpIdRef.current
          : ext.activeSaveOpId ?? ++nextSaveOpIdRef.current;
      if (kind === 'executing') {
        const capacityCheck = acquireMutationCapacity(
          owner.hostId,
          1,
          'externalSave',
          `ext:${externalDocumentId}:${saveOpId}`,
        );
        if (!capacityCheck.ok) {
          return { ok: false, reason: capacityCheck.reason };
        }
        if (ext.capacityTokenId) {
          releaseMutationCapacity(owner.hostId, ext.capacityTokenId);
        }
        ext.capacityTokenId = capacityCheck.tokenId;
      }
      ext.phase = kind;
      ext.activeSaveOpId = saveOpId;
      if (meta?.planId !== undefined) {
        ext.activePlanId = meta.planId;
      }
      if (kind === 'executing') {
        ext.activeJobId = null;
        ext.expectedDestinationDisplay = canonicalDisplayPath(ext.path);
        ext.consecutivePollErrors = 0;
        ext.missingJobPolls = 0;
        ext.lastPollSeq = pollSeqRef.current;
      }
      if (mountedRef.current) {
        setProtectedWorkVersion((version) => version + 1);
      }
      return { ok: true, saveOpId };
    },
    [
      acquireMutationCapacity,
      findConflictingMutationProtection,
      hasUnresolvedMutationFence,
      isSessionLive,
      releaseMutationCapacity,
    ],
  );

  const setExternalApprovalPending = useCallback(
    (externalDocumentId: string, planId: string | null) => {
      const ext = externalEditsRef.current.get(externalDocumentId);
      if (!ext) return;
      let changed = false;
      if (planId) {
        if (ext.phase !== 'awaitingApproval' || ext.activePlanId !== planId) {
          ext.phase = 'awaitingApproval';
          ext.activePlanId = planId;
          changed = true;
        }
      } else if (ext.phase === 'awaitingApproval' || ext.phase === 'planning') {
        ext.phase = 'idle';
        ext.activePlanId = null;
        ext.activeSaveOpId = null;
        changed = true;
      }
      if (changed && mountedRef.current) {
        setProtectedWorkVersion((version) => version + 1);
      }
    },
    [],
  );

  const endExternalOperation = useCallback(
    (externalDocumentId: string, expectedPhase?: ExternalOperationPhase) => {
      const ext = externalEditsRef.current.get(externalDocumentId);
      if (!ext) return;
      if (expectedPhase && ext.phase !== expectedPhase) return;
      const wasTransferring = ext.phase === 'transferring';
      const tokenId = ext.capacityTokenId ?? null;
      ext.capacityTokenId = null;
      if (tokenId) {
        releaseMutationCapacity(ext.hostId, tokenId);
      }
      ext.phase = 'idle';
      ext.activeSaveOpId = null;
      ext.activePlanId = null;
      ext.activeJobId = null;
      ext.expectedDestinationDisplay = null;
      if (wasTransferring) {
        syncExternalTransferCount();
      }
      if (mountedRef.current) {
        setProtectedWorkVersion((version) => version + 1);
      }
    },
    [releaseMutationCapacity, syncExternalTransferCount],
  );

  const bindExternalTransferJob = useCallback(
    (externalDocumentId: string, saveOpId: number, job: TransferJob) => {
      const ext = externalEditsRef.current.get(externalDocumentId);
      if (!ext || ext.activeSaveOpId !== saveOpId) return;
      ext.phase = 'transferring';
      ext.activePlanId = null;
      ext.activeJobId = job.id;
      ext.expectedDestinationDisplay = job.destinationDisplay;
      ext.consecutivePollErrors = 0;
      ext.missingJobPolls = 0;
      ext.lastPollSeq = pollSeqRef.current;

      if (job.state === 'completed') {
        settleExternalSave(externalDocumentId, saveOpId, 'confirmed', {
          jobId: job.id,
          expectedDestinationDisplay: job.destinationDisplay,
        });
        return;
      }
      if (isUnknownOutcomeTransferJob(job)) {
        settleExternalSave(externalDocumentId, saveOpId, 'outcomeUnknown', {
          jobId: job.id,
          expectedDestinationDisplay: job.destinationDisplay,
          terminalOutcomeUnknown: true,
          reason:
            job.error?.message ??
            'The remote save outcome is unknown. Verify or reload the remote file before trying again.',
        });
        return;
      }
      if (job.state === 'failed' || job.state === 'cancelled') {
        settleExternalSave(
          externalDocumentId,
          saveOpId,
          job.state === 'cancelled' ? 'cancelled' : 'failed',
          {
            jobId: job.id,
            expectedDestinationDisplay: job.destinationDisplay,
            reason: job.error?.message ?? undefined,
          },
        );
        return;
      }
      syncExternalTransferCount();
      if (mountedRef.current) {
        setProtectedWorkVersion((version) => version + 1);
      }
    },
    [settleExternalSave, syncExternalTransferCount],
  );

  const replaceExternalAuthority = useCallback(
    (
      oldDocument: Pick<RemoteTextDocument, 'id' | 'hostId' | 'hostSessionId' | 'sftpSessionId' | 'path'>,
      newDocument: Pick<RemoteTextDocument, 'id' | 'hostId' | 'hostSessionId' | 'sftpSessionId' | 'path'>,
      options?: { oldAlreadyDiscarded?: boolean },
    ): boolean => {
      const oldOwner: SessionOwnerTuple = {
        hostId: oldDocument.hostId,
        hostSessionId: oldDocument.hostSessionId,
        id: oldDocument.sftpSessionId,
      };
      const newOwner: SessionOwnerTuple = {
        hostId: newDocument.hostId,
        hostSessionId: newDocument.hostSessionId,
        id: newDocument.sftpSessionId,
      };
      const prevExt = externalEditsRef.current.get(oldDocument.id);
      const keepDirty = prevExt?.dirty ?? externalDirtyIdsRef.current.has(oldDocument.id);
      const validTarget =
        !closeAdmissionFrozenRef.current &&
        isSessionLive(newOwner) &&
        sameSessionOwnerTuple(oldOwner, newOwner) &&
        newDocument.path === oldDocument.path &&
        findConflictingMutationProtection(newOwner, newDocument.path) === null &&
        !hasUnresolvedMutationFence(newOwner, newDocument.path);

      if (!validTarget) {
        fenceOrDiscardAbandonedAuthority(
          newOwner,
          newDocument.id,
          newDocument.path,
          'staleCleanupRequired',
        );
        return false;
      }

      externalEditsRef.current.delete(oldDocument.id);
      externalDirtyIdsRef.current.delete(oldDocument.id);
      externalEditsRef.current.set(
        newDocument.id,
        makeExternalRecord(newOwner, newDocument.path, newDocument.id),
      );
      if (oldDocument.id !== newDocument.id && !options?.oldAlreadyDiscarded) {
        fenceOrDiscardAbandonedAuthority(
          oldOwner,
          oldDocument.id,
          oldDocument.path,
          'staleCleanupRequired',
        );
      }
      if (prevExt?.phase === 'transferring') {
        syncExternalTransferCount();
      }
      if ((keepDirty || prevExt) && mountedRef.current) {
        setProtectedWorkVersion((version) => version + 1);
      }
      return true;
    },
    [
      fenceOrDiscardAbandonedAuthority,
      findConflictingMutationProtection,
      hasUnresolvedMutationFence,
      isSessionLive,
      syncExternalTransferCount,
    ],
  );

  const retireExternalEdit = useCallback(
    (
      document: Pick<RemoteTextDocument, 'id' | 'hostId' | 'hostSessionId' | 'sftpSessionId' | 'path'>,
      options?: { alreadyDiscarded?: boolean },
    ) => {
      const ext = externalEditsRef.current.get(document.id);
      const owner: SessionOwnerTuple = {
        hostId: document.hostId,
        hostSessionId: document.hostSessionId,
        id: document.sftpSessionId,
      };
      const wasInFlight = Boolean(ext && (ext.phase === 'executing' || ext.phase === 'transferring'));
      if (ext && wasInFlight) {
        const saveOpId = ext.activeSaveOpId ?? ++nextSaveOpIdRef.current;
        settleExternalSave(document.id, saveOpId, 'outcomeUnknown', {
          jobId: ext.activeJobId,
          expectedDestinationDisplay: ext.expectedDestinationDisplay,
          terminalOutcomeUnknown: false,
          reason:
            'The remote text editor closed before an in-flight save could settle.',
        });
      } else if (ext?.capacityTokenId) {
        const tokenId = ext.capacityTokenId;
        ext.capacityTokenId = null;
        releaseMutationCapacity(ext.hostId, tokenId);
      }
      const ambiguousAuthority = Boolean(
        wasInFlight ||
          ext?.outcomeUnknown ||
          hasUnresolvedMutationFence(owner, document.path),
      );
      if (!options?.alreadyDiscarded || ambiguousAuthority) {
        fenceOrDiscardAbandonedAuthority(
          owner,
          document.id,
          document.path,
          ambiguousAuthority ? 'executionAmbiguous' : 'staleCleanupRequired',
        );
      }
      externalReservationsRef.current.delete(document.id);
      externalEditsRef.current.delete(document.id);
      externalDirtyIdsRef.current.delete(document.id);
      syncExternalTransferCount();
      if (mountedRef.current) {
        setProtectedWorkVersion((version) => version + 1);
      }
    },
    [
      fenceOrDiscardAbandonedAuthority,
      hasUnresolvedMutationFence,
      releaseMutationCapacity,
      settleExternalSave,
      syncExternalTransferCount,
    ],
  );

  const unregisterExternalEdit = useCallback(
    (externalDocumentId: string) => {
      externalReservationsRef.current.delete(externalDocumentId);
      const ext = externalEditsRef.current.get(externalDocumentId);
      if (ext && (ext.phase === 'executing' || ext.phase === 'transferring')) {
        const saveOpId = ext.activeSaveOpId ?? ++nextSaveOpIdRef.current;
        settleExternalSave(externalDocumentId, saveOpId, 'outcomeUnknown', {
          jobId: ext.activeJobId,
          expectedDestinationDisplay: ext.expectedDestinationDisplay,
          terminalOutcomeUnknown: false,
          reason:
            'The remote text editor closed before an in-flight save could settle.',
        });
      } else if (ext?.capacityTokenId) {
        const tokenId = ext.capacityTokenId;
        ext.capacityTokenId = null;
        releaseMutationCapacity(ext.hostId, tokenId);
      }
      externalEditsRef.current.delete(externalDocumentId);
      const removedDirty = externalDirtyIdsRef.current.delete(externalDocumentId);
      if (ext?.phase === 'transferring') {
        syncExternalTransferCount();
      }
      if ((ext || removedDirty) && mountedRef.current) {
        setProtectedWorkVersion((version) => version + 1);
      }
    },
    [releaseMutationCapacity, settleExternalSave, syncExternalTransferCount],
  );

  const setExternalEditDirty = useCallback((externalDocumentId: string, dirty: boolean) => {
    let changed = false;
    const ext = externalEditsRef.current.get(externalDocumentId);
    if (ext && ext.dirty !== dirty) {
      ext.dirty = dirty;
      changed = true;
    }
    if (dirty && ext) {
      if (!externalDirtyIdsRef.current.has(externalDocumentId)) {
        externalDirtyIdsRef.current.add(externalDocumentId);
        changed = true;
      }
    } else if (externalDirtyIdsRef.current.delete(externalDocumentId)) {
      changed = true;
    }
    if (changed && mountedRef.current) {
      setProtectedWorkVersion((version) => version + 1);
    }
  }, []);

  const setCloseAdmissionFrozen = useCallback((frozen: boolean) => {
    closeAdmissionFrozenRef.current = frozen;
    if (mountedRef.current) {
      setCloseAdmissionFrozenState(frozen);
    }
  }, []);

  const isCloseAdmissionFrozen = useCallback(() => closeAdmissionFrozenRef.current, []);

  const selectDocument = useCallback(
    (hostId: string, documentId: string) => {
      commitActiveByHost((current) => ({ ...current, [hostId]: documentId }));
    },
    [commitActiveByHost],
  );

  const setDocumentLanguage = useCallback(
    (documentId: string, languageId: string) => {
      const resolved = getLanguageById(languageId);
      updateTab(documentId, (doc) =>
        doc.languageId === resolved.id && doc.languageLabel === resolved.label
          ? doc
          : { ...doc, languageId: resolved.id, languageLabel: resolved.label },
      );
    },
    [updateTab],
  );

  const canCloseTab = useCallback((documentId: string) => {
    const target = documentsRef.current.find((doc) => doc.id === documentId);
    if (!target) return { allowed: true, reason: null };
    const reason = closureGuardReason(target);
    return { allowed: reason === null, reason };
  }, []);

  const getUnsavedWorkSummary = useCallback((): UnsavedWorkSummary => {
    let dirtyCount = 0;
    let inFlightSaveCount = 0;
    let outcomeUnknownCount = 0;
    const hosts = new Set<string>();
    for (const doc of documentsRef.current) {
      if (doc.dirty) {
        dirtyCount += 1;
        hosts.add(doc.hostId);
      }
      if (
        doc.activeSaveOpId !== null ||
        doc.refreshPending ||
        doc.reloadPending ||
        doc.editState === 'saving' ||
        doc.editState === 'cancellingSave' ||
        doc.editState === 'savePreparation' ||
        doc.editState === 'reloading' ||
        doc.editState === 'openingForEdit'
      ) {
        inFlightSaveCount += 1;
        hosts.add(doc.hostId);
      }
      if (doc.editState === 'outcomeUnknown' || doc.lastSaveOutcome === 'outcomeUnknown') {
        outcomeUnknownCount += 1;
        hosts.add(doc.hostId);
      }
    }
    for (const ext of externalEditsRef.current.values()) {
      hosts.add(ext.hostId);
    }
    return {
      dirtyCount,
      inFlightSaveCount,
      outcomeUnknownCount,
      hostIdsWithUnsavedWork: Array.from(hosts),
    };
  }, []);

  const getProtectedWorkSnapshot = useCallback((): ProtectedWorkSnapshot => {
    let dirtyTabCount = 0;
    let dirtyExternalCount = 0;
    let pendingOpenCount = 0;
    let inFlightSaveCount = 0;
    let pendingRefreshCount = 0;
    let pendingReloadCount = 0;
    let pendingCleanupCount = 0;
    let outcomeUnknownCount = 0;
    let unresolvedFenceCount = 0;
    const hosts = new Set<string>();
    const openUnknownDestKeys = new Set<string>();
    const countedFenceDestKeys = new Set<string>();

    for (const pending of pendingRef.current.values()) {
      if (!pending.cancelled) {
        pendingOpenCount += 1;
        hosts.add(pending.hostId);
      }
    }
    for (const pendingEdit of pendingEditOpenRef.current.values()) {
      if (!pendingEdit.cancelled) {
        pendingOpenCount += 1;
        hosts.add(pendingEdit.session.hostId);
      }
    }
    for (const res of externalReservationsRef.current.values()) {
      pendingOpenCount += 1;
      hosts.add(res.hostId);
    }
    for (const doc of documentsRef.current) {
      if (doc.dirty || doc.conflictRecovery != null) {
        dirtyTabCount += 1;
        hosts.add(doc.hostId);
      }
      if (
        doc.activeSaveOpId !== null ||
        doc.editState === 'saving' ||
        doc.editState === 'cancellingSave' ||
        doc.editState === 'savePreparation'
      ) {
        inFlightSaveCount += 1;
        hosts.add(doc.hostId);
      }
      if (doc.refreshPending) {
        pendingRefreshCount += 1;
        hosts.add(doc.hostId);
      }
      if (doc.reloadPending || doc.editState === 'reloading') {
        pendingReloadCount += 1;
        hosts.add(doc.hostId);
      }
      if (
        doc.editState === 'openingForEdit' ||
        doc.conflictRecovery?.phase === 'acquiringRemote' ||
        doc.conflictRecovery?.phase === 'cancelling'
      ) {
        pendingOpenCount += 1;
        hosts.add(doc.hostId);
      }
      if (doc.editState === 'outcomeUnknown' || doc.lastSaveOutcome === 'outcomeUnknown') {
        outcomeUnknownCount += 1;
        hosts.add(doc.hostId);
        openUnknownDestKeys.add(
          mutationDestinationKey(doc.hostId, doc.hostSessionId, doc.sftpSessionId, doc.path),
        );
      }
    }
    for (const [extId, ext] of externalEditsRef.current.entries()) {
      if (ext.dirty || externalDirtyIdsRef.current.has(extId)) {
        dirtyExternalCount += 1;
        hosts.add(ext.hostId);
      }
      if (
        ext.phase === 'planning' ||
        ext.phase === 'awaitingApproval' ||
        ext.phase === 'cancellingPlan' ||
        ext.phase === 'executing' ||
        ext.phase === 'transferring'
      ) {
        inFlightSaveCount += 1;
        hosts.add(ext.hostId);
      } else if (ext.phase === 'reloading') {
        pendingReloadCount += 1;
        hosts.add(ext.hostId);
      }
      if (ext.outcomeUnknown) {
        const destKey = mutationDestinationKey(
          ext.hostId,
          ext.hostSessionId,
          ext.sftpSessionId,
          ext.path,
        );
        if (!openUnknownDestKeys.has(destKey)) {
          outcomeUnknownCount += 1;
          openUnknownDestKeys.add(destKey);
        }
        hosts.add(ext.hostId);
      }
    }
    for (const rec of unreleasedAuthoritiesRef.current.values()) {
      if (isSessionLive(rec.authority.session)) {
        unresolvedFenceCount += 1;
        if (rec.cleanupInFlight) {
          pendingCleanupCount += 1;
        }
        hosts.add(rec.authority.session.hostId);
        countedFenceDestKeys.add(
          mutationDestinationKey(
            rec.authority.session.hostId,
            rec.authority.session.hostSessionId,
            rec.authority.session.id,
            rec.authority.path,
          ),
        );
      }
    }
    for (const [key, fence] of unresolvedMutationFencesRef.current.entries()) {
      if (
        isSessionLive({
          hostId: fence.hostId,
          hostSessionId: fence.hostSessionId,
          id: fence.sftpSessionId,
        })
      ) {
        if (!openUnknownDestKeys.has(key)) {
          outcomeUnknownCount += 1;
        }
        if (!countedFenceDestKeys.has(key)) {
          unresolvedFenceCount += 1;
          countedFenceDestKeys.add(key);
        }
        hosts.add(fence.hostId);
      }
    }
    const unbypassableActiveCount =
      inFlightSaveCount +
      pendingRefreshCount +
      pendingReloadCount +
      pendingOpenCount +
      pendingCleanupCount;
    const hasAnyProtectedWork =
      dirtyTabCount > 0 ||
      dirtyExternalCount > 0 ||
      outcomeUnknownCount > 0 ||
      unresolvedFenceCount > 0 ||
      unbypassableActiveCount > 0;
    return {
      dirtyTabCount,
      dirtyExternalCount,
      pendingOpenCount,
      inFlightSaveCount,
      pendingRefreshCount,
      pendingReloadCount,
      pendingCleanupCount,
      outcomeUnknownCount,
      unresolvedFenceCount,
      unbypassableActiveCount,
      hostIdsWithProtectedWork: Array.from(hosts),
      hasAnyProtectedWork,
    };
  }, [isSessionLive]);

  const getSessionProtectionSnapshot = useCallback(
    (owner: SessionOwnerTuple): SessionProtectionSnapshot => {
      const targetTuple = {
        hostId: owner.hostId,
        hostSessionId: owner.hostSessionId,
        sftpSessionId: owner.id,
      };
      const sessionDocs = documentsRef.current.filter(
        (doc) => !doc.disconnected && sameSessionTuple(doc, targetTuple),
      );
      const sessionPendingOpens = Array.from(pendingRef.current.values()).filter(
        (item) => !item.cancelled && sameSessionTuple(item, targetTuple),
      );
      const sessionPendingEditOpenPaths = Array.from(pendingEditOpenRef.current.values())
        .filter(
          (item) =>
            !item.cancelled &&
            item.session.hostId === owner.hostId &&
            item.session.hostSessionId === owner.hostSessionId &&
            item.session.id === owner.id,
        )
        .map((item) => item.path);
      const sessionExternalEdits: SessionExternalEditSnapshot[] = [];
      for (const [extId, ext] of externalEditsRef.current.entries()) {
        if (sameSessionTuple(ext, targetTuple)) {
          sessionExternalEdits.push({
            id: ext.id,
            path: ext.path,
            dirty: ext.dirty || externalDirtyIdsRef.current.has(extId),
            phase: ext.phase,
            activePlanId: ext.activePlanId,
            activeJobId: ext.activeJobId,
            outcomeUnknown: ext.outcomeUnknown,
          });
        }
      }
      const sessionExternalReservationPaths = Array.from(externalReservationsRef.current.values())
        .filter((res) => sameSessionTuple(res, targetTuple))
        .map((res) => res.path);
      const sessionFences = Array.from(unresolvedMutationFencesRef.current.values()).filter(
        (fence) => sameSessionTuple(fence, targetTuple),
      );
      const sessionAuthorityFencePaths = Array.from(unreleasedAuthoritiesRef.current.values())
        .filter(
          (rec) =>
            rec.authority.session.hostId === owner.hostId &&
            rec.authority.session.hostSessionId === owner.hostSessionId &&
            rec.authority.session.id === owner.id,
        )
        .map((rec) => rec.authority.path);
      const retainedHostDocs = documentsRef.current.filter(
        (doc) => doc.hostId === owner.hostId && (doc.disconnected || !sameSessionTuple(doc, targetTuple)),
      );
      const retainedHostExternalEdits: SessionExternalEditSnapshot[] = [];
      for (const [extId, ext] of externalEditsRef.current.entries()) {
        if (ext.hostId === owner.hostId && (ext.disconnected || !sameSessionTuple(ext, targetTuple))) {
          retainedHostExternalEdits.push({
            id: ext.id,
            path: ext.path,
            dirty: ext.dirty || externalDirtyIdsRef.current.has(extId),
            phase: ext.phase,
            activePlanId: ext.activePlanId,
            activeJobId: ext.activeJobId,
            outcomeUnknown: ext.outcomeUnknown,
          });
        }
      }
      const retainedBucket = retainedHostUnresolvedByHostRef.current.get(owner.hostId);
      const retainedHostUnresolvedMutations = retainedBucket
        ? Array.from(retainedBucket.entries.values())
        : [];
      const retainedHostProtectionOverflow = retainedBucket?.overflowed === true;
      const retainedHostProtectionOverflowReason = retainedBucket?.overflowReason ?? null;
      const retainedHostReservedSlots = getHostReservedMutationSlots(owner.hostId);
      const hostHasOccupiedBucket = Boolean(
        retainedBucket &&
          (retainedBucket.entries.size > 0 ||
            retainedBucket.activeReservations.size > 0 ||
            retainedBucket.overflowed),
      );
      const hostHasRetainedBucket = Boolean(
        retainedBucket && (retainedBucket.entries.size > 0 || retainedBucket.overflowed),
      );
      const occupiedHostCount = countOccupiedCapacityHosts();
      const retainedHostBucketCount = countRetainedHostBuckets();
      const globalHostCapacityFull =
        !hostHasOccupiedBucket &&
        (globalHostCapacityInvariantViolatedRef.current ||
          occupiedHostCount >= MAX_TRACKED_RETAINED_MUTATION_HOSTS);
      const globalRetainedHostCapacityFull =
        !hostHasRetainedBucket &&
        (globalHostCapacityInvariantViolatedRef.current ||
          retainedHostBucketCount >= MAX_TRACKED_RETAINED_MUTATION_HOSTS);
      return {
        documents: sessionDocs,
        pendingOpens: sessionPendingOpens,
        pendingEditOpenPaths: sessionPendingEditOpenPaths,
        externalEdits: sessionExternalEdits,
        externalReservationPaths: sessionExternalReservationPaths,
        unresolvedMutationFences: sessionFences,
        authorityFencePaths: sessionAuthorityFencePaths,
        retainedHostDocuments: retainedHostDocs,
        retainedHostExternalEdits,
        retainedHostUnresolvedMutations,
        retainedHostProtectionOverflow,
        retainedHostProtectionOverflowReason,
        retainedHostReservedSlots,
        retainedHostCapacityLimit: MAX_RETAINED_HOST_UNRESOLVED_MUTATIONS,
        globalRetainedHostCapacityFull,
        globalHostCapacityFull,
        globalOccupiedHostCapacityCount: occupiedHostCount,
        globalHostCapacityLimit: MAX_TRACKED_RETAINED_MUTATION_HOSTS,
        globalHostCapacityInvariantViolated: globalHostCapacityInvariantViolatedRef.current,
        detachedPresentation:
          detachedPresentationRef.current &&
          detachedPresentationRef.current.hostId === owner.hostId
            ? detachedPresentationRef.current
            : null,
      };
    },
    [countOccupiedCapacityHosts, countRetainedHostBuckets, getHostReservedMutationSlots],
  );

  const getHostProtectedWork = useCallback(
    (hostId: string) => {
      let dirtyCount = 0;
      let outcomeUnknownCount = 0;
      let externalDirtyCount = 0;
      const openUnknownDestKeys = new Set<string>();
      for (const doc of documentsRef.current) {
        if (doc.hostId !== hostId) continue;
        const blocking = unbypassableCloseReason(doc);
        if (blocking) {
          return {
            allowedImmediate: false,
            blockingReason: blocking,
            requiresConfirmation: false,
            dirtyCount,
            outcomeUnknownCount,
            externalDirtyCount,
          };
        }
        if (doc.editState === 'outcomeUnknown' || doc.lastSaveOutcome === 'outcomeUnknown') {
          outcomeUnknownCount += 1;
          openUnknownDestKeys.add(
            mutationDestinationKey(doc.hostId, doc.hostSessionId, doc.sftpSessionId, doc.path),
          );
        }
        if (doc.dirty) {
          dirtyCount += 1;
        }
      }
      for (const res of externalReservationsRef.current.values()) {
        if (res.hostId === hostId) {
          return {
            allowedImmediate: false,
            blockingReason: 'Wait for the text editor to finish opening before disconnecting.',
            requiresConfirmation: false,
            dirtyCount,
            outcomeUnknownCount,
            externalDirtyCount,
          };
        }
      }
      for (const [extId, ext] of externalEditsRef.current.entries()) {
        if (ext.hostId !== hostId) continue;
        if (ext.phase !== 'idle') {
          return {
            allowedImmediate: false,
            blockingReason:
              'Wait for the active remote text editor operation to finish before disconnecting.',
            requiresConfirmation: false,
            dirtyCount,
            outcomeUnknownCount,
            externalDirtyCount,
          };
        }
        if (ext.dirty || externalDirtyIdsRef.current.has(extId)) {
          externalDirtyCount += 1;
        }
        if (ext.outcomeUnknown) {
          const destKey = mutationDestinationKey(
            ext.hostId,
            ext.hostSessionId,
            ext.sftpSessionId,
            ext.path,
          );
          if (!openUnknownDestKeys.has(destKey)) {
            outcomeUnknownCount += 1;
            openUnknownDestKeys.add(destKey);
          }
        }
      }
      const countedAuthorityAmbiguous = new Set<string>();
      for (const rec of unreleasedAuthoritiesRef.current.values()) {
        if (rec.authority.session.hostId === hostId && isSessionLive(rec.authority.session)) {
          const destKey = mutationDestinationKey(
            rec.authority.session.hostId,
            rec.authority.session.hostSessionId,
            rec.authority.session.id,
            rec.authority.path,
          );
          if (rec.authority.ownershipState === 'executionAmbiguous') {
            if (!openUnknownDestKeys.has(destKey) && !countedAuthorityAmbiguous.has(destKey)) {
              outcomeUnknownCount += 1;
              countedAuthorityAmbiguous.add(destKey);
            }
          } else if (rec.cleanupInFlight) {
            return {
              allowedImmediate: false,
              blockingReason:
                'Wait for active editor cleanup on this host to finish before disconnecting.',
              requiresConfirmation: false,
              dirtyCount,
              outcomeUnknownCount,
              externalDirtyCount,
            };
          }
        }
      }
      for (const [key, fence] of unresolvedMutationFencesRef.current.entries()) {
        if (
          fence.hostId === hostId &&
          isSessionLive({
            hostId: fence.hostId,
            hostSessionId: fence.hostSessionId,
            id: fence.sftpSessionId,
          }) &&
          !openUnknownDestKeys.has(key) &&
          !countedAuthorityAmbiguous.has(key)
        ) {
          outcomeUnknownCount += 1;
        }
      }
      const requiresConfirmation =
        dirtyCount > 0 || outcomeUnknownCount > 0 || externalDirtyCount > 0;
      return {
        allowedImmediate: !requiresConfirmation,
        blockingReason: null,
        requiresConfirmation,
        dirtyCount,
        outcomeUnknownCount,
        externalDirtyCount,
      };
    },
    [isSessionLive],
  );

  const getLifecycleDiagnostics = useCallback((): EditorLifecycleDiagnostics => {
    return {
      activeSaveAttempts: activeSaveAttemptByTabRef.current.size,
      activeRefreshes: activeRefreshByTabRef.current.size,
      activeReloads: activeReloadByTabRef.current.size,
      unresolvedAuthorityFences: unreleasedAuthoritiesRef.current.size,
      unresolvedMutationFences: unresolvedMutationFencesRef.current.size,
      reservedAuthoritySlots: getReservedAuthoritySlots(),
      authorityCapacityCeiling: MAX_UNRESOLVED_AUTHORITY_FENCES,
      settledJobHistorySize: settledJobHistoryRef.current.size,
      peakSettledJobHistorySize: settledJobHistoryRef.current.peakSize,
      peakUnresolvedFences: peakUnresolvedFencesRef.current,
      trackedRetiredHosts: purgedHostWatermarksRef.current.size,
      trackedRetiredSessions: retiredSessionKeysRef.current.size,
    };
  }, [getReservedAuthoritySlots]);

  const canPurgeHost = useCallback(
    (hostId: string): { allowed: boolean; reason: string | null } => {
      for (const pending of pendingRef.current.values()) {
        if (!pending.cancelled && pending.hostId === hostId) {
          return {
            allowed: false,
            reason: 'Wait for pending file loads on this host to finish or cancel before deleting it.',
          };
        }
      }
      for (const pendingEdit of pendingEditOpenRef.current.values()) {
        if (!pendingEdit.cancelled && pendingEdit.session.hostId === hostId) {
          return {
            allowed: false,
            reason: 'Wait for active editor opens on this host to finish before deleting it.',
          };
        }
      }
      for (const attempt of activeSaveAttemptByTabRef.current.values()) {
        if (attempt.session.hostId === hostId) {
          return {
            allowed: false,
            reason: 'A remote save transfer is currently in progress. Wait for it to settle before deleting this host.',
          };
        }
      }
      for (const refresh of activeRefreshByTabRef.current.values()) {
        if (refresh.session.hostId === hostId && !refresh.superseded) {
          return {
            allowed: false,
            reason: 'Wait for post-save authority refresh on this host to complete before deleting it.',
          };
        }
      }
      for (const reload of activeReloadByTabRef.current.values()) {
        if (reload.session.hostId === hostId && !reload.superseded) {
          return {
            allowed: false,
            reason: 'Wait for remote file reload on this host to complete before deleting it.',
          };
        }
      }
      for (const recovery of activeRecoveryByTabRef.current.values()) {
        if (recovery.session.hostId === hostId) {
          return {
            allowed: false,
            reason: 'Wait for conflict recovery remote acquisition on this host to settle before deleting it.',
          };
        }
      }
      for (const ext of externalEditsRef.current.values()) {
        if (ext.hostId === hostId) {
          return {
            allowed: false,
            reason: 'Close the active text editor on this host before deleting it.',
          };
        }
      }
      for (const res of externalReservationsRef.current.values()) {
        if (res.hostId === hostId) {
          return {
            allowed: false,
            reason: 'Wait for the text editor to finish opening before deleting this host.',
          };
        }
      }
      for (const rec of unreleasedAuthoritiesRef.current.values()) {
        if (rec.authority.session.hostId === hostId && isSessionLive(rec.authority.session)) {
          return {
            allowed: false,
            reason:
              rec.authority.ownershipState === 'executionAmbiguous'
                ? 'An unresolved remote save on this host could still be running. Disconnect before deleting the host.'
                : 'Wait for editor write authority cleanup on this host before deleting it.',
          };
        }
      }
      for (const fence of unresolvedMutationFencesRef.current.values()) {
        if (
          fence.hostId === hostId &&
          isSessionLive({
            hostId: fence.hostId,
            hostSessionId: fence.hostSessionId,
            id: fence.sftpSessionId,
          })
        ) {
          return {
            allowed: false,
            reason:
              'An unresolved remote save on this host could still be running. Disconnect before deleting the host.',
          };
        }
      }
      for (const res of activeFileMutationReservationsRef.current.values()) {
        if (res.hostId === hostId && res.phase === 'dispatched') {
          return {
            allowed: false,
            reason: 'A remote file mutation on this host is currently in flight. Wait for it to settle before deleting this host.',
          };
        }
      }
      const hostDocs = documentsRef.current.filter((doc) => doc.hostId === hostId);
      for (const doc of hostDocs) {
        const reason = closureGuardReason(doc);
        if (reason) {
          return { allowed: false, reason };
        }
      }
      return { allowed: true, reason: null };
    },
    [isSessionLive],
  );

  const releaseClosedTabResources = useCallback(
    (target: ReadOnlyDocumentTab) => {
      if (target.savePlan && target.editState !== 'outcomeUnknown') {
        bestEffortDiscardPlan(target.savePlan.session, target.savePlan.plan.id);
      }
      const activeRefresh = activeRefreshByTabRef.current.get(target.id);
      if (activeRefresh) {
        activeRefresh.superseded = true;
        activeRefreshByTabRef.current.delete(target.id);
      }
      const activeReload = activeReloadByTabRef.current.get(target.id);
      if (activeReload) {
        activeReload.superseded = true;
        activeReloadByTabRef.current.delete(target.id);
      }
      const activeRecovery = activeRecoveryByTabRef.current.get(target.id);
      if (activeRecovery) {
        activeRecovery.cancelled = true;
        activeRecoveryByTabRef.current.delete(target.id);
      }
      const activeAttempt = activeSaveAttemptByTabRef.current.get(target.id);
      if (activeAttempt) {
        activeAttempt.phase = 'settled';
        const tokenId = activeAttempt.capacityTokenId ?? null;
        activeAttempt.capacityTokenId = null;
        activeSaveAttemptByTabRef.current.delete(target.id);
        releaseMutationCapacity(activeAttempt.session.hostId, tokenId);
      }
      const auth = effectiveTabAuthority(target);
      if (auth) {
        const fenceState: 'executionAmbiguous' | 'staleCleanupRequired' =
          auth.ownershipState === 'executionAmbiguous' || target.editState === 'outcomeUnknown'
            ? 'executionAmbiguous'
            : 'staleCleanupRequired';
        fenceOrDiscardAbandonedAuthority(
          auth.session,
          auth.documentId,
          auth.path,
          fenceState,
          target.retainedAuthority ?? target.conflictRecovery?.remoteRevision?.authority ?? null,
        );
      }
      const extraRecoveryAuth = target.conflictRecovery?.remoteRevision?.authority ?? null;
      if (extraRecoveryAuth && extraRecoveryAuth.documentId !== auth?.documentId) {
        fenceOrDiscardAbandonedAuthority(
          extraRecoveryAuth.session,
          extraRecoveryAuth.documentId,
          extraRecoveryAuth.path,
          extraRecoveryAuth.ownershipState === 'executionAmbiguous'
            ? 'executionAmbiguous'
            : 'staleCleanupRequired',
          extraRecoveryAuth,
        );
      }
      for (const pendingEdit of pendingEditOpenRef.current.values()) {
        if (pendingEdit.targetTabId === target.id) {
          pendingEdit.cancelled = true;
        }
      }
      bumpTabGen(target.id);
      opGenByTabRef.current.delete(target.id);
      disposeRetainedModel(target.id);
      if (historyStoreRef.current.clearDocument(target.id)) {
        bumpHistoryRevision();
      }
    },
    [bumpHistoryRevision, bumpTabGen, fenceOrDiscardAbandonedAuthority, releaseMutationCapacity],
  );

  const closeDocument = useCallback(
    (documentId: string, options?: { confirmDiscard?: boolean }): boolean => {
      const target = documentsRef.current.find((doc) => doc.id === documentId);
      if (!target) return true;
      const unbypassable = unbypassableCloseReason(target);
      if (unbypassable) {
        updateTab(documentId, (doc) => ({ ...doc, editError: unbypassable }));
        if (mountedRef.current) {
          setErrorsByHost((current) => ({ ...current, [target.hostId]: unbypassable }));
        }
        return false;
      }
      const reason = closureGuardReason(target);
      if (reason && !options?.confirmDiscard) {
        updateTab(documentId, (doc) => ({ ...doc, editError: reason }));
        if (mountedRef.current) {
          setErrorsByHost((current) => ({ ...current, [target.hostId]: reason }));
        }
        return false;
      }

      releaseClosedTabResources(target);
      const nextDocs = documentsRef.current.filter((doc) => doc.id !== documentId);
      commitDocuments(nextDocs);
      commitActiveByHost((current) => {
        if (current[target.hostId] !== documentId) return current;
        const fallback = nextDocs.find((doc) => doc.hostId === target.hostId)?.id ?? null;
        return { ...current, [target.hostId]: fallback };
      });
      return true;
    },
    [commitActiveByHost, commitDocuments, releaseClosedTabResources, updateTab],
  );

  const removeHostDocumentsInternal = useCallback(
    (hostId: string) => {
      const hostDocs = documentsRef.current.filter((doc) => doc.hostId === hostId);
      if (hostDocs.length === 0) return;
      for (const doc of hostDocs) {
        releaseClosedTabResources(doc);
      }
      const nextDocs = documentsRef.current.filter((doc) => doc.hostId !== hostId);
      commitDocuments(nextDocs);
      commitActiveByHost((current) => ({ ...current, [hostId]: null }));
    },
    [commitActiveByHost, commitDocuments, releaseClosedTabResources],
  );

  const closeHostDocuments = useCallback(
    (hostId: string, options?: { confirmDiscard?: boolean }): boolean => {
      const hostDocs = documentsRef.current.filter((doc) => doc.hostId === hostId);
      if (hostDocs.length === 0) return true;
      const unbypassable = hostDocs.find((doc) => unbypassableCloseReason(doc) !== null);
      if (unbypassable) {
        const reason = unbypassableCloseReason(unbypassable)!;
        updateTab(unbypassable.id, (doc) => ({ ...doc, editError: reason }));
        if (mountedRef.current) {
          setErrorsByHost((current) => ({ ...current, [hostId]: reason }));
        }
        return false;
      }
      if (!options?.confirmDiscard) {
        const guarded = hostDocs.find((doc) => closureGuardReason(doc) !== null);
        if (guarded) {
          const reason = closureGuardReason(guarded)!;
          updateTab(guarded.id, (doc) => ({ ...doc, editError: reason }));
          if (mountedRef.current) {
            setErrorsByHost((current) => ({ ...current, [hostId]: reason }));
          }
          return false;
        }
      }
      removeHostDocumentsInternal(hostId);
      return true;
    },
    [removeHostDocumentsInternal, updateTab],
  );

  const cancelOpen = useCallback(
    async (hostId: string, requestId: string) => {
      const pending = pendingRef.current.get(requestId);
      if (!pending || pending.hostId !== hostId || pending.cancelled) return;
      pending.cancelled = true;
      pendingRef.current.delete(requestId);
      syncPendingState();
      await filesApi.cancelReadOnlyOpen(pending.session, requestId).catch(() => undefined);
    },
    [syncPendingState],
  );

  const registerHost = useCallback((hostId: string) => {
    purgedHostWatermarksRef.current.delete(hostId);
    explicitlyAdmittedHostsRef.current.add(hostId);
    if (registeredHostIdsRef.current !== null) {
      registeredHostIdsRef.current.add(hostId);
    }
  }, []);

  const syncRegisteredHosts = useCallback(
    (hostIds: readonly string[]) => {
      const nextSet = new Set(hostIds);
      registeredHostIdsRef.current = nextSet;
      if (historyStoreRef.current.clearUnregisteredHosts(nextSet)) {
        bumpHistoryRevision();
      }
    },
    [bumpHistoryRevision],
  );

  const purgeHost = useCallback(
    (hostId: string) => {
      const tracked = sessionByHostRef.current.get(hostId);
      const watermark = Math.max(
        globalHighestObservedRevisionRef.current,
        tracked?.lastRevision ?? 0,
      );
      recordPurgedHostWatermark(hostId, watermark);
      explicitlyAdmittedHostsRef.current.delete(hostId);
      if (registeredHostIdsRef.current !== null) {
        registeredHostIdsRef.current.delete(hostId);
      }
      if (tracked) {
        retireHostSessionKeys(hostId, tracked.hostSessionId, tracked.sftpSessionId);
      }
      for (const doc of documentsRef.current) {
        if (doc.hostId === hostId) {
          retireHostSessionKeys(hostId, doc.hostSessionId, doc.sftpSessionId);
        }
      }
      let changedPending = false;
      for (const [id, pending] of pendingRef.current.entries()) {
        if (pending.hostId === hostId) {
          pending.cancelled = true;
          retireHostSessionKeys(hostId, pending.hostSessionId, pending.sftpSessionId);
          pendingRef.current.delete(id);
          changedPending = true;
          void filesApi.cancelReadOnlyOpen(pending.session, id).catch(() => undefined);
        }
      }
      for (const pendingEdit of pendingEditOpenRef.current.values()) {
        if (pendingEdit.session.hostId === hostId) {
          pendingEdit.cancelled = true;
          retireHostSessionKeys(hostId, pendingEdit.session.hostSessionId, pendingEdit.session.id);
        }
      }
      for (const [tabId, attempt] of activeSaveAttemptByTabRef.current.entries()) {
        if (attempt.session.hostId === hostId) {
          attempt.phase = 'settled';
          attempt.capacityTokenId = null;
          retireHostSessionKeys(hostId, attempt.session.hostSessionId, attempt.session.id);
          activeSaveAttemptByTabRef.current.delete(tabId);
        }
      }
      for (const [tabId, refresh] of activeRefreshByTabRef.current.entries()) {
        if (refresh.session.hostId === hostId) {
          refresh.superseded = true;
          retireHostSessionKeys(hostId, refresh.session.hostSessionId, refresh.session.id);
          activeRefreshByTabRef.current.delete(tabId);
        }
      }
      for (const [tabId, reload] of activeReloadByTabRef.current.entries()) {
        if (reload.session.hostId === hostId) {
          reload.superseded = true;
          retireHostSessionKeys(hostId, reload.session.hostSessionId, reload.session.id);
          activeReloadByTabRef.current.delete(tabId);
        }
      }
      for (const [tabId, recovery] of activeRecoveryByTabRef.current.entries()) {
        if (recovery.session.hostId === hostId) {
          recovery.cancelled = true;
          retireHostSessionKeys(hostId, recovery.session.hostSessionId, recovery.session.id);
          activeRecoveryByTabRef.current.delete(tabId);
        }
      }
      for (const [resId, res] of externalReservationsRef.current.entries()) {
        if (res.hostId === hostId) {
          externalReservationsRef.current.delete(resId);
        }
      }
      for (const [extId, ext] of externalEditsRef.current.entries()) {
        if (ext.hostId === hostId) {
          retireHostSessionKeys(hostId, ext.hostSessionId, ext.sftpSessionId);
          externalEditsRef.current.delete(extId);
          externalDirtyIdsRef.current.delete(extId);
        }
      }
      syncExternalTransferCount();
      let prunedMutationFences = false;
      for (const [key, rec] of unreleasedAuthoritiesRef.current.entries()) {
        if (rec.authority.session.hostId === hostId) {
          retireHostSessionKeys(
            hostId,
            rec.authority.session.hostSessionId,
            rec.authority.session.id,
          );
          unreleasedAuthoritiesRef.current.delete(key);
        }
      }
      for (const [key, fence] of unresolvedMutationFencesRef.current.entries()) {
        if (fence.hostId === hostId) {
          retireHostSessionKeys(hostId, fence.hostSessionId, fence.sftpSessionId);
          unresolvedMutationFencesRef.current.delete(key);
          prunedMutationFences = true;
        }
      }
      if (prunedMutationFences) syncMutationFenceState();
      retainedHostUnresolvedByHostRef.current.delete(hostId);
      if (retainedHostUnresolvedByHostRef.current.size === 0) {
        globalHostCapacityInvariantViolatedRef.current = false;
      }
      for (const [sessionKey, bucket] of confirmedDirInvalidationsBySessionRef.current.entries()) {
        if (bucket.owner.hostId === hostId || sessionKey.startsWith(`${hostId}:`)) {
          confirmedDirInvalidationsBySessionRef.current.delete(sessionKey);
        }
      }
      for (const [resId, res] of activeFileMutationReservationsRef.current.entries()) {
        if (res.hostId === hostId) {
          activeFileMutationReservationsRef.current.delete(resId);
        }
      }
      if (changedPending) syncPendingState();
      sessionByHostRef.current.delete(hostId);
      removeHostDocumentsInternal(hostId);
      if (historyStoreRef.current.clearHost(hostId)) {
        bumpHistoryRevision();
      }
      if (mountedRef.current) {
        setErrorsByHost((current) => {
          if (!(hostId in current)) return current;
          const next = { ...current };
          delete next[hostId];
          return next;
        });
        setProtectedWorkVersion((version) => version + 1);
      }
    },
    [
      bumpHistoryRevision,
      recordPurgedHostWatermark,
      removeHostDocumentsInternal,
      retireHostSessionKeys,
      syncExternalTransferCount,
      syncMutationFenceState,
      syncPendingState,
    ],
  );

  const runPostSaveRefresh = useCallback(
    async (refresh: PostSaveRefreshRecord, refreshGen: number) => {
      try {
        const refreshed = await filesApi.openText(refresh.session, refresh.path);
        const currentAfterRefresh = documentsRef.current.find((doc) => doc.id === refresh.tabId);
        const refreshedOwner: SessionOwnerTuple = {
          hostId: refreshed.hostId,
          hostSessionId: refreshed.hostSessionId,
          id: refreshed.sftpSessionId,
        };
        const activeRefresh = activeRefreshByTabRef.current.get(refresh.tabId);
        const identityOk =
          mountedRef.current &&
          !refresh.superseded &&
          activeRefresh?.refreshOpId === refresh.refreshOpId &&
          Boolean(currentAfterRefresh) &&
          opGenByTabRef.current.get(refresh.tabId) === refreshGen &&
          !currentAfterRefresh!.disconnected &&
          isSessionLive(refresh.session) &&
          refreshed.hostId === refresh.session.hostId &&
          refreshed.hostSessionId === refresh.session.hostSessionId &&
          refreshed.sftpSessionId === refresh.session.id &&
          refreshed.path === currentAfterRefresh!.path;

        if (!identityOk) {
          if (activeRefresh?.refreshOpId === refresh.refreshOpId) {
            activeRefreshByTabRef.current.delete(refresh.tabId);
          }
          // Retain/discard returned backend authority even if superseded, closed, or mismatched.
          fenceOrDiscardAbandonedAuthority(
            refreshedOwner,
            refreshed.id,
            refreshed.path,
            'staleCleanupRequired',
          );
          if (mountedRef.current && currentAfterRefresh) {
            const liveNow = isSessionLive(refresh.session) && !currentAfterRefresh.disconnected;
            updateTab(refresh.tabId, (doc) => {
              if (opGenByTabRef.current.get(refresh.tabId) !== refreshGen) {
                return doc;
              }
              const stillDirty = doc.draftText !== doc.baselineText;
              return {
                ...doc,
                refreshPending: false,
                activeSaveOpId: null,
                activeTransferJobId: null,
                editDocumentId: null,
                retainedAuthority: null,
                savePlan: null,
                editState: !liveNow
                  ? 'disconnected'
                  : stillDirty
                    ? 'editableModified'
                    : 'saveConfirmed',
                lastSaveOutcome: 'confirmed',
                disconnected: !liveNow,
                staleRevision: true,
                lastSavedAt: refresh.savedAt,
                editError:
                  'Saved remotely, but the refreshed document identity did not match the current session. Reload before saving again.',
              };
            });
          }
          return;
        }

        activeRefreshByTabRef.current.delete(refresh.tabId);

        const fidelityOk =
          refreshed.newline === refresh.expectedNewline &&
          refreshed.bom === refresh.expectedBom &&
          refreshed.text === refresh.snapshotText;

        if (!fidelityOk) {
          const fenceHandle: EditorAuthorityHandle = {
            ...allocateAuthority(refreshed.id, refreshedOwner, refreshed.path),
            usable: false,
            ownershipState: 'staleCleanupRequired',
          };
          const discardOk = await filesApi
            .discardTextDocument(refreshedOwner, refreshed.id)
            .then(() => true)
            .catch(() => false);
          if (!discardOk && isSessionLive(refreshedOwner)) {
            recordAuthorityFence(fenceHandle, false);
          }
          updateTab(refresh.tabId, (doc) => {
            if (opGenByTabRef.current.get(refresh.tabId) !== refreshGen) {
              return doc;
            }
            return {
              ...doc,
              refreshPending: false,
              activeSaveOpId: null,
              activeTransferJobId: null,
              editDocumentId: null,
              retainedAuthority: !discardOk ? fenceHandle : null,
              savePlan: null,
              baselineText: refresh.snapshotText,
              dirty: doc.draftText !== refresh.snapshotText,
              editState: 'conflictDetected',
              lastSaveOutcome: 'confirmed',
              staleRevision: true,
              lastSavedAt: refresh.savedAt,
              editError:
                'Saved remotely, but the remote file contents or encoding changed before authority refreshed. Your editor buffer was preserved; reload or resolve before saving again.',
            };
          });
          return;
        }

        const refreshedAuthority = allocateAuthority(refreshed.id, refreshedOwner, refreshed.path);
        updateTab(refresh.tabId, (doc) => {
          if (opGenByTabRef.current.get(refresh.tabId) !== refreshGen) {
            return doc;
          }
          const stillDirty = doc.draftText !== refreshed.text;
          return {
            ...doc,
            refreshPending: false,
            activeSaveOpId: null,
            activeTransferJobId: null,
            savePlan: null,
            editDocumentId: refreshed.id,
            retainedAuthority: refreshedAuthority,
            baselineText: refreshed.text,
            text: refreshed.text,
            originalBytes: refreshed.originalBytes,
            newline: refreshed.newline,
            bom: refreshed.bom,
            maxBytes: refreshed.maxBytes,
            baselineContentSha256: refreshed.contentSha256 ?? null,
            dirty: stillDirty,
            editState: stillDirty ? 'editableModified' : 'saveConfirmed',
            lastSaveOutcome: 'confirmed',
            staleRevision: false,
            authorityExpired: false,
            editError: null,
            lastSavedAt: refresh.savedAt,
          };
        });
      } catch (refreshError) {
        const activeRefresh = activeRefreshByTabRef.current.get(refresh.tabId);
        if (activeRefresh?.refreshOpId === refresh.refreshOpId) {
          activeRefreshByTabRef.current.delete(refresh.tabId);
        }
        const err = applicationError(refreshError);
        updateTab(refresh.tabId, (doc) => {
          if (opGenByTabRef.current.get(refresh.tabId) !== refreshGen) {
            return doc;
          }
          const liveNow = isSessionLive(refresh.session) && !doc.disconnected;
          const stillDirty = doc.draftText !== refresh.snapshotText;
          return {
            ...doc,
            refreshPending: false,
            activeSaveOpId: null,
            activeTransferJobId: null,
            savePlan: null,
            editDocumentId: null,
            retainedAuthority: null,
            baselineText: refresh.snapshotText,
            dirty: stillDirty,
            editState: !liveNow
              ? 'disconnected'
              : stillDirty
                ? 'editableModified'
                : 'saveConfirmed',
            lastSaveOutcome: 'confirmed',
            disconnected: !liveNow,
            staleRevision: true,
            lastSavedAt: refresh.savedAt,
            editError: `Saved remotely, but refreshing editor authority failed (${err.message}). Reload before saving again.`,
          };
        });
      }
    },
    [
      allocateAuthority,
      fenceOrDiscardAbandonedAuthority,
      isSessionLive,
      recordAuthorityFence,
      updateTab,
    ],
  );

  const settleSaveAttempt = useCallback(
    async (
      attempt: SaveAttemptRecord,
      outcome: Exclude<SaveAttemptOutcome, 'pending'>,
      details?: {
        errorCode?: string | null;
        errorMessage?: string | null;
        disconnectMessage?: string | null;
        retainedAuthorityOverride?: EditorAuthorityHandle | null;
        terminalOutcomeUnknown?: boolean;
      },
    ): Promise<void> => {
      // Strictly monotonic per exact active saveOpId.
      const currentActive = activeSaveAttemptByTabRef.current.get(attempt.tabId);
      if (
        attempt.phase === 'settled' ||
        !currentActive ||
        currentActive.saveOpId !== attempt.saveOpId
      ) {
        return;
      }

      const tabBefore = documentsRef.current.find((doc) => doc.id === attempt.tabId);
      const tokenId = attempt.capacityTokenId ?? null;
      attempt.capacityTokenId = null;
      attempt.phase = 'settled';
      attempt.outcome = outcome;
      activeSaveAttemptByTabRef.current.delete(attempt.tabId);
      if (attempt.jobId) {
        settledJobHistoryRef.current.record(attempt.jobId, outcome);
      }

      if (!tabBefore || tabBefore.activeSaveOpId !== attempt.saveOpId) {
        releaseMutationCapacity(attempt.session.hostId, tokenId);
        return;
      }

      if (outcome === 'confirmed') {
        releaseMutationCapacity(attempt.session.hostId, tokenId);
        const savedAt = new Date().toISOString();
        const refreshGen = bumpTabGen(attempt.tabId);
        const settledRecord: LastSettledSaveRecord = {
          saveOpId: attempt.saveOpId,
          outcome: 'confirmed',
          approvedSnapshotText: attempt.snapshotText,
          approvedBufferGeneration: attempt.snapshotGeneration,
          authorityDocumentId: attempt.authority?.documentId ?? null,
        };
        const liveOnConfirm = isSessionLive(attempt.session) && !tabBefore.disconnected;
        if (liveOnConfirm) {
          recordTabHistoryVersion({
            documentId: tabBefore.id,
            hostId: attempt.session.hostId,
            hostSessionId: attempt.session.hostSessionId,
            sftpSessionId: attempt.session.id,
            path: attempt.path,
            provenance: 'confirmedRemote',
            captureReason: 'saveConfirmed',
            capturedAt: savedAt,
            text: attempt.snapshotText,
            newline: tabBefore.newline,
            bom: tabBefore.bom,
            revisionDocumentId: attempt.authority?.documentId ?? null,
            saveOpId: attempt.saveOpId,
            bufferGeneration: attempt.snapshotGeneration,
            modelRevision: tabBefore.modelRevision,
          });
        }

        if (!liveOnConfirm) {
          updateTab(attempt.tabId, (doc) => {
            if (doc.activeSaveOpId !== attempt.saveOpId) return doc;
            return {
              ...doc,
              activeSaveOpId: null,
              refreshPending: false,
              activeTransferJobId: null,
              editDocumentId: null,
              retainedAuthority: null,
              savePlan: null,
              baselineText: attempt.snapshotText,
              text: attempt.snapshotText,
              dirty: doc.draftText !== attempt.snapshotText,
              editState: 'disconnected',
              lastSaveOutcome: 'confirmed',
              lastSettledSave: settledRecord,
              disconnected: true,
              staleRevision: true,
              lastSavedAt: savedAt,
              editError:
                'Saved remotely, but the session disconnected before refreshing edit authority.',
            };
          });
          recordConfirmedSaveInvalidation(attempt.session, attempt.saveOpId, attempt.path);
          return;
        }

        const refreshRecord: PostSaveRefreshRecord = {
          refreshOpId: ++nextRefreshOpIdRef.current,
          saveOpId: attempt.saveOpId,
          tabId: attempt.tabId,
          session: attempt.session,
          path: attempt.path,
          snapshotText: attempt.snapshotText,
          expectedNewline: tabBefore.newline,
          expectedBom: tabBefore.bom,
          savedAt,
          superseded: false,
        };
        activeRefreshByTabRef.current.set(attempt.tabId, refreshRecord);

        // Commit confirmed settlement SYNCHRONOUSLY with refreshPending: true BEFORE openText awaits.
        updateTab(attempt.tabId, (doc) => {
          if (doc.activeSaveOpId !== attempt.saveOpId) return doc;
          const stillDirty = doc.draftText !== attempt.snapshotText;
          return {
            ...doc,
            activeSaveOpId: null,
            refreshPending: true,
            activeTransferJobId: null,
            editDocumentId: null,
            retainedAuthority: null,
            savePlan: null,
            baselineText: attempt.snapshotText,
            text: attempt.snapshotText,
            dirty: stillDirty,
            editState: stillDirty ? 'editableModified' : 'saveConfirmed',
            lastSaveOutcome: 'confirmed',
            lastSettledSave: settledRecord,
            staleRevision: true,
            lastSavedAt: savedAt,
            editError: null,
          };
        });
        recordConfirmedSaveInvalidation(attempt.session, attempt.saveOpId, attempt.path);

        await runPostSaveRefresh(refreshRecord, refreshGen);
        return;
      }

      const rawMessage = details?.errorMessage ?? null;
      const isConflict =
        outcome === 'conflict' ||
        details?.errorCode === 'conflict' ||
        (rawMessage !== null && /changed since|revision|conflict|stale/i.test(rawMessage));

      const nextEditState: DocumentEditState =
        outcome === 'outcomeUnknown'
          ? 'outcomeUnknown'
          : isConflict
            ? 'conflictDetected'
            : 'saveFailed';

      const nextLastSaveOutcome: SaveOutcomeStatus =
        outcome === 'outcomeUnknown' ? 'outcomeUnknown' : isConflict ? 'conflict' : 'failed';

      const message =
        details?.disconnectMessage ??
        rawMessage ??
        (outcome === 'outcomeUnknown'
          ? 'The remote save outcome is unknown. Verify or reload the remote file before trying again.'
          : outcome === 'cancelled'
            ? 'Save transfer was cancelled; reload the remote file before saving again.'
            : 'Save transfer failed.');

      const settledRecord: LastSettledSaveRecord = {
        saveOpId: attempt.saveOpId,
        outcome:
          outcome === 'outcomeUnknown'
            ? 'outcomeUnknown'
            : isConflict
              ? 'conflict'
              : outcome === 'cancelled'
                ? 'cancelled'
                : 'failed',
        approvedSnapshotText: attempt.snapshotText,
        approvedBufferGeneration: attempt.snapshotGeneration,
        authorityDocumentId: attempt.authority?.documentId ?? null,
      };

      const liveNow = isSessionLive(attempt.session) && !tabBefore.disconnected;
      if (outcome === 'outcomeUnknown' && liveNow) {
        recordTabHistoryVersion({
          documentId: tabBefore.id,
          hostId: attempt.session.hostId,
          hostSessionId: attempt.session.hostSessionId,
          sftpSessionId: attempt.session.id,
          path: attempt.path,
          provenance: 'uncertainOutcome',
          captureReason: 'outcomeUnknown',
          text: attempt.snapshotText,
          newline: tabBefore.newline,
          bom: tabBefore.bom,
          revisionDocumentId: attempt.authority?.documentId ?? null,
          saveOpId: attempt.saveOpId,
          bufferGeneration: attempt.snapshotGeneration,
          modelRevision: tabBefore.modelRevision,
        });
      }
      if (outcome === 'outcomeUnknown') {
        const terminalUnknown =
          details?.terminalOutcomeUnknown ??
          (attempt.jobId === null || details?.errorCode === 'outcomeUnknown');
        if (isSessionLive(attempt.session)) {
          // Independent destination mutation fence survives even if the tab is later closed (DEF-04).
          recordUnresolvedMutationFence(
            attempt.session,
            attempt.path,
            attempt.saveOpId,
            attempt.jobId,
            message,
            {
              expectedDestinationDisplay: attempt.expectedDestinationDisplay,
              terminalOutcomeUnknown: terminalUnknown,
              capacityTokenId: tokenId,
            },
          );
        } else {
          const fenceKey = mutationDestinationKey(
            attempt.session.hostId,
            attempt.session.hostSessionId,
            attempt.session.id,
            attempt.path,
          );
          convertReservedCapacityToRetained(attempt.session.hostId, tokenId, [
            {
              key: `${fenceKey}:${attempt.saveOpId}`,
              hostId: attempt.session.hostId,
              hostSessionId: attempt.session.hostSessionId,
              sftpSessionId: attempt.session.id,
              path: attempt.path,
              saveOpId: attempt.saveOpId,
              jobId: attempt.jobId,
              expectedDestinationDisplay:
                attempt.expectedDestinationDisplay ??
                (attempt.jobId ? canonicalDisplayPath(attempt.path) : null),
              source: 'editorSave',
              terminalOutcomeUnknown: terminalUnknown,
              reason: message,
            },
          ]);
        }
      } else {
        releaseMutationCapacity(attempt.session.hostId, tokenId);
      }
      const retainedAuth =
        liveNow && details?.retainedAuthorityOverride ? details.retainedAuthorityOverride : null;

      updateTab(attempt.tabId, (doc) => {
        if (doc.activeSaveOpId !== attempt.saveOpId) return doc;
        return {
          ...doc,
          activeSaveOpId: null,
          refreshPending: false,
          activeTransferJobId: null,
          savePlan: null,
          editDocumentId: null,
          retainedAuthority: retainedAuth,
          staleRevision: true,
          editState: !liveNow && outcome !== 'outcomeUnknown' ? 'disconnected' : nextEditState,
          disconnected: !liveNow,
          lastSaveOutcome: nextLastSaveOutcome,
          lastSettledSave: settledRecord,
          editError: message,
        };
      });
    },
    [
      bumpTabGen,
      convertReservedCapacityToRetained,
      isSessionLive,
      recordConfirmedSaveInvalidation,
      recordTabHistoryVersion,
      recordUnresolvedMutationFence,
      releaseMutationCapacity,
      runPostSaveRefresh,
      updateTab,
    ],
  );

  const settleTransferJobRecord = useCallback(
    async (attempt: SaveAttemptRecord, job: TransferJob) => {
      if (job.state === 'completed') {
        await settleSaveAttempt(attempt, 'confirmed');
        return;
      }
      if (isUnknownOutcomeTransferJob(job)) {
        await settleSaveAttempt(attempt, 'outcomeUnknown', {
          errorCode: job.error?.code ?? null,
          errorMessage:
            job.error?.message ??
            'The remote save outcome is unknown. Verify or reload the remote file before trying again.',
          terminalOutcomeUnknown: true,
        });
        return;
      }
      if (job.state === 'failed' || job.state === 'cancelled') {
        const errorCode = job.error?.code ?? null;
        const message =
          job.error?.message ??
          (job.state === 'cancelled'
            ? 'Save transfer was cancelled; reload the remote file before saving again.'
            : 'Save transfer failed.');
        const isConflict =
          errorCode === 'conflict' || /changed since|revision|conflict|stale/i.test(message);
        await settleSaveAttempt(
          attempt,
          isConflict ? 'conflict' : job.state === 'cancelled' ? 'cancelled' : 'failed',
          { errorCode, errorMessage: message },
        );
      }
    },
    [settleSaveAttempt],
  );

  const syncTransfers = useCallback(
    (jobs: readonly TransferJob[]) => {
      if (jobs.length === 0) return;
      let removedOrUpdatedMutationFence = false;
      for (const [key, fence] of unresolvedMutationFencesRef.current.entries()) {
        if (fence.terminalOutcomeUnknown || !fence.jobId || !fence.expectedDestinationDisplay) {
          continue;
        }
        const matched = jobs.find((job) => isExactTransferJobMatch(job, fence));
        if (!matched) continue;
        if (isUnknownOutcomeTransferJob(matched)) {
          fence.terminalOutcomeUnknown = true;
          removedOrUpdatedMutationFence = true;
        } else if (
          matched.state === 'completed' ||
          matched.state === 'failed' ||
          matched.state === 'cancelled'
        ) {
          unresolvedMutationFencesRef.current.delete(key);
          removedOrUpdatedMutationFence = true;
        }
      }
      let removedOrUpdatedRetainedUnresolved = false;
      for (const [bucketHostId, bucket] of retainedHostUnresolvedByHostRef.current.entries()) {
        for (const [key, rec] of bucket.entries.entries()) {
          if (rec.terminalOutcomeUnknown || !rec.jobId || !rec.expectedDestinationDisplay) {
            continue;
          }
          const matched = jobs.find((job) =>
            isExactTransferJobMatch(job, {
              hostId: rec.hostId,
              hostSessionId: rec.hostSessionId,
              sftpSessionId: rec.sftpSessionId,
              path: rec.path,
              jobId: rec.jobId,
              expectedDestinationDisplay: rec.expectedDestinationDisplay,
            }),
          );
          if (!matched) continue;
          if (isUnknownOutcomeTransferJob(matched)) {
            rec.terminalOutcomeUnknown = true;
            removedOrUpdatedRetainedUnresolved = true;
          } else if (
            matched.state === 'completed' ||
            matched.state === 'failed' ||
            matched.state === 'cancelled'
          ) {
            bucket.entries.delete(key);
            removedOrUpdatedRetainedUnresolved = true;
          }
        }
        pruneEmptyHostBucketIfUnused(bucketHostId);
      }
      if (removedOrUpdatedMutationFence || removedOrUpdatedRetainedUnresolved) {
        if (removedOrUpdatedMutationFence) {
          syncMutationFenceState();
        } else if (mountedRef.current) {
          setProtectedWorkVersion((version) => version + 1);
        }
      }
      for (const attempt of Array.from(activeSaveAttemptByTabRef.current.values())) {
        if (attempt.phase !== 'transferring' || !attempt.jobId) continue;
        if (settledJobHistoryRef.current.has(attempt.jobId)) continue;
        const matched = jobs.find((job) =>
          isExactTransferJobMatch(job, {
            hostId: attempt.session.hostId,
            hostSessionId: attempt.session.hostSessionId,
            sftpSessionId: attempt.session.id,
            path: attempt.path,
            jobId: attempt.jobId,
            expectedDestinationDisplay: attempt.expectedDestinationDisplay,
          }),
        );
        if (
          matched &&
          (matched.state === 'completed' ||
            matched.state === 'failed' ||
            matched.state === 'cancelled' ||
            matched.state === 'outcomeUnknown')
        ) {
          void settleTransferJobRecord(attempt, matched);
        }
      }
      for (const [extId, ext] of Array.from(externalEditsRef.current.entries())) {
        if (ext.phase !== 'transferring' || !ext.activeJobId || ext.activeSaveOpId === null) {
          continue;
        }
        if (settledJobHistoryRef.current.has(ext.activeJobId)) continue;
        const matched = jobs.find((job) =>
          isExactTransferJobMatch(job, {
            hostId: ext.hostId,
            hostSessionId: ext.hostSessionId,
            sftpSessionId: ext.sftpSessionId,
            path: ext.path,
            jobId: ext.activeJobId,
            expectedDestinationDisplay: ext.expectedDestinationDisplay,
          }),
        );
        if (!matched) continue;
        if (matched.state === 'completed') {
          settleExternalSave(extId, ext.activeSaveOpId, 'confirmed', {
            jobId: matched.id,
            expectedDestinationDisplay: matched.destinationDisplay,
          });
        } else if (isUnknownOutcomeTransferJob(matched)) {
          settleExternalSave(extId, ext.activeSaveOpId, 'outcomeUnknown', {
            jobId: matched.id,
            expectedDestinationDisplay: matched.destinationDisplay,
            terminalOutcomeUnknown: true,
            reason: matched.error?.message ?? undefined,
          });
        } else if (matched.state === 'failed' || matched.state === 'cancelled') {
          settleExternalSave(
            extId,
            ext.activeSaveOpId,
            matched.state === 'cancelled' ? 'cancelled' : 'failed',
            {
              jobId: matched.id,
              expectedDestinationDisplay: matched.destinationDisplay,
              reason: matched.error?.message ?? undefined,
            },
          );
        }
      }
    },
    [pruneEmptyHostBucketIfUnused, settleExternalSave, settleTransferJobRecord, syncMutationFenceState],
  );

  // Root-owned bounded transfer polling loop bound to active save attempts (Monaco & Goal 02C).
  const hasSavingDocuments = useMemo(
    () =>
      activeExternalTransferCount > 0 ||
      documents.some(
        (doc) =>
          (doc.activeSaveOpId !== null || doc.editState === 'saving') &&
          doc.activeTransferJobId !== null,
      ),
    [activeExternalTransferCount, documents],
  );
  useEffect(() => {
    if (!hasSavingDocuments) return;
    let active = true;
    const poll = async () => {
      if (!active || !mountedRef.current) return;
      const pollSeq = ++pollSeqRef.current;
      try {
        const jobs = await filesApi.transfers();
        if (!active || !mountedRef.current) return;
        if (pollSeq < lastAppliedPollSeqRef.current) {
          return;
        }
        lastAppliedPollSeqRef.current = pollSeq;
        syncTransfers(jobs);
        for (const attempt of Array.from(activeSaveAttemptByTabRef.current.values())) {
          if (attempt.phase !== 'transferring' || !attempt.jobId) continue;
          if (pollSeq < attempt.lastPollSeq) continue;
          attempt.lastPollSeq = pollSeq;
          const jobEntry = jobs.find((job) =>
            isExactTransferJobMatch(job, {
              hostId: attempt.session.hostId,
              hostSessionId: attempt.session.hostSessionId,
              sftpSessionId: attempt.session.id,
              path: attempt.path,
              jobId: attempt.jobId,
              expectedDestinationDisplay: attempt.expectedDestinationDisplay,
            }),
          );
          attempt.consecutivePollErrors = 0;
          if (jobEntry) {
            attempt.missingJobPolls = 0;
          } else {
            attempt.missingJobPolls += 1;
            if (attempt.missingJobPolls >= MAX_MISSING_JOB_POLLS) {
              void settleSaveAttempt(attempt, 'outcomeUnknown', {
                terminalOutcomeUnknown: false,
                errorMessage:
                  'The save transfer is no longer reported by the transfer manager before settlement was confirmed. Verify or reload the remote file.',
              });
            }
          }
        }
        for (const [extId, ext] of Array.from(externalEditsRef.current.entries())) {
          if (ext.phase !== 'transferring' || !ext.activeJobId || ext.activeSaveOpId === null) {
            continue;
          }
          if (pollSeq < ext.lastPollSeq) continue;
          ext.lastPollSeq = pollSeq;
          const jobEntry = jobs.find((job) =>
            isExactTransferJobMatch(job, {
              hostId: ext.hostId,
              hostSessionId: ext.hostSessionId,
              sftpSessionId: ext.sftpSessionId,
              path: ext.path,
              jobId: ext.activeJobId,
              expectedDestinationDisplay: ext.expectedDestinationDisplay,
            }),
          );
          ext.consecutivePollErrors = 0;
          if (jobEntry) {
            ext.missingJobPolls = 0;
          } else {
            ext.missingJobPolls += 1;
            if (ext.missingJobPolls >= MAX_MISSING_JOB_POLLS) {
              settleExternalSave(extId, ext.activeSaveOpId, 'outcomeUnknown', {
                jobId: ext.activeJobId,
                expectedDestinationDisplay: ext.expectedDestinationDisplay,
                terminalOutcomeUnknown: false,
                reason:
                  'The save transfer is no longer reported by the transfer manager before settlement was confirmed. Verify or reload the remote file.',
              });
            }
          }
        }
      } catch {
        if (!active || !mountedRef.current) return;
        if (pollSeq < lastAppliedPollSeqRef.current) {
          return;
        }
        lastAppliedPollSeqRef.current = pollSeq;
        for (const attempt of Array.from(activeSaveAttemptByTabRef.current.values())) {
          if (attempt.phase !== 'transferring' || !attempt.jobId) continue;
          if (pollSeq < attempt.lastPollSeq) continue;
          attempt.lastPollSeq = pollSeq;
          attempt.consecutivePollErrors += 1;
          if (attempt.consecutivePollErrors >= MAX_CONSECUTIVE_POLL_ERRORS) {
            void settleSaveAttempt(attempt, 'outcomeUnknown', {
              terminalOutcomeUnknown: false,
              errorMessage:
                'Lost status updates while polling the save transfer. Verify or reload the remote file before trying again.',
            });
          }
        }
        for (const [extId, ext] of Array.from(externalEditsRef.current.entries())) {
          if (ext.phase !== 'transferring' || !ext.activeJobId || ext.activeSaveOpId === null) {
            continue;
          }
          if (pollSeq < ext.lastPollSeq) continue;
          ext.lastPollSeq = pollSeq;
          ext.consecutivePollErrors += 1;
          if (ext.consecutivePollErrors >= MAX_CONSECUTIVE_POLL_ERRORS) {
            settleExternalSave(extId, ext.activeSaveOpId, 'outcomeUnknown', {
              jobId: ext.activeJobId,
              expectedDestinationDisplay: ext.expectedDestinationDisplay,
              terminalOutcomeUnknown: false,
              reason:
                'Lost status updates while polling the save transfer. Verify or reload the remote file before trying again.',
            });
          }
        }
      }
    };
    void poll();
    const timer = window.setInterval(() => {
      void poll();
    }, TRANSFER_POLL_INTERVAL_MS);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [hasSavingDocuments, settleExternalSave, settleSaveAttempt, syncTransfers]);

  const syncHostConnection = useCallback(
    (
      hostIdOrObservation: string | HostConnectionObservation,
      connectedArg?: boolean,
      hostSessionIdArg?: string | null,
      sftpSessionIdArg?: string | null,
      sessionEpochArg?: number,
    ) => {
      const obs: HostConnectionObservation =
        typeof hostIdOrObservation === 'string'
          ? {
              hostId: hostIdOrObservation,
              connected: Boolean(connectedArg),
              hostSessionId: hostSessionIdArg ?? null,
              sftpSessionId: sftpSessionIdArg ?? null,
              sftpChannelState:
                connectedArg && sftpSessionIdArg ? 'active' : 'absent',
              observationRevision:
                sessionEpochArg ??
                ((sessionByHostRef.current.get(hostIdOrObservation)?.lastRevision ?? 0) + 1),
              authoritative: true,
            }
          : hostIdOrObservation;

      if (obs.authoritative === false || !isValidObservationRevision(obs.observationRevision)) {
        return;
      }

      const hostId = obs.hostId;
      if (purgedHostWatermarksRef.current.has(hostId)) {
        return;
      }
      if (registeredHostIdsRef.current !== null && !registeredHostIdsRef.current.has(hostId)) {
        return;
      }
      const previous = sessionByHostRef.current.get(hostId);
      if (
        !previous &&
        !explicitlyAdmittedHostsRef.current.has(hostId) &&
        obs.observationRevision <= evictedPurgeRevisionFloorRef.current
      ) {
        return;
      }
      if (previous && obs.observationRevision < previous.lastRevision) {
        return;
      }
      globalHighestObservedRevisionRef.current = Math.max(
        globalHighestObservedRevisionRef.current,
        obs.observationRevision,
      );

      const connected = obs.connected;
      const hostSessionId = connected ? obs.hostSessionId : null;
      const channelState: SftpChannelStateObservation =
        !connected || hostSessionId === null
          ? 'absent'
          : (obs.sftpChannelState ?? (obs.sftpSessionId ? 'active' : 'absent'));
      const effectiveSftpSessionId =
        connected && channelState === 'active' ? obs.sftpSessionId : null;
      const retiredReportedSftpId =
        channelState === 'retired' ? obs.sftpSessionId : null;

      if (
        obs.hostSessionId !== null &&
        retiredSessionKeysRef.current.has(retiredHostSessionKey(hostId, obs.hostSessionId))
      ) {
        return;
      }
      if (
        connected &&
        hostSessionId !== null &&
        effectiveSftpSessionId !== null &&
        retiredSessionKeysRef.current.has(
          retiredSftpSessionKey(hostId, hostSessionId, effectiveSftpSessionId),
        )
      ) {
        return;
      }

      if (previous && obs.observationRevision === previous.lastRevision) {
        if (
          previous.connected &&
          previous.hostSessionId !== null &&
          previous.sftpSessionId !== null &&
          connected &&
          hostSessionId === previous.hostSessionId &&
          effectiveSftpSessionId === null &&
          channelState !== 'retired'
        ) {
          return;
        }
        if (
          previous.connected &&
          !connected &&
          previous.hostSessionId !== null &&
          obs.hostSessionId !== null &&
          obs.hostSessionId !== previous.hostSessionId
        ) {
          return;
        }
      }

      if (previous) {
        const hostChanged =
          !connected || (hostSessionId !== null && previous.hostSessionId !== hostSessionId);
        const sftpReplaced =
          effectiveSftpSessionId !== null &&
          previous.sftpSessionId !== null &&
          previous.sftpSessionId !== effectiveSftpSessionId;
        const sftpExplicitlyRetired =
          previous.hostSessionId !== null &&
          connected &&
          hostSessionId === previous.hostSessionId &&
          ((channelState === 'retired' &&
            (retiredReportedSftpId ?? previous.sftpSessionId) !== null) ||
            (effectiveSftpSessionId === null &&
              previous.sftpSessionId !== null &&
              obs.observationRevision > previous.lastRevision));
        if (hostChanged) {
          retireHostSessionKeys(hostId, previous.hostSessionId, previous.sftpSessionId);
        } else if ((sftpReplaced || sftpExplicitlyRetired) && previous.hostSessionId) {
          const targetRetiredSftp = retiredReportedSftpId ?? previous.sftpSessionId;
          if (targetRetiredSftp) {
            retiredSessionKeysRef.current.add(
              retiredSftpSessionKey(hostId, previous.hostSessionId, targetRetiredSftp),
            );
          }
        }
      }

      const sameActiveSftp =
        previous !== undefined &&
        previous.connected === connected &&
        previous.hostSessionId === hostSessionId &&
        previous.sftpSessionId === effectiveSftpSessionId;
      sessionByHostRef.current.set(hostId, {
        connected,
        hostSessionId,
        sftpSessionId: effectiveSftpSessionId,
        sftpChannelState: channelState,
        lastRevision: previous
          ? Math.max(obs.observationRevision, previous.lastRevision)
          : obs.observationRevision,
        sftpActivatedAtSaveSeq: sameActiveSftp
          ? previous.sftpActivatedAtSaveSeq
          : confirmedSaveSeqRef.current,
      });

      // Idempotent fence pruning: ONLY delete fences whose exact bound session generation retired.
      for (const [key, rec] of unreleasedAuthoritiesRef.current.entries()) {
        if (
          !isSessionOwnerMatching(
            rec.authority.session,
            hostId,
            connected,
            hostSessionId,
            effectiveSftpSessionId,
          )
        ) {
          unreleasedAuthoritiesRef.current.delete(key);
        }
      }
      let prunedMutationFences = false;
      for (const [key, fence] of unresolvedMutationFencesRef.current.entries()) {
        if (
          !isSessionOwnerMatching(
            {
              hostId: fence.hostId,
              hostSessionId: fence.hostSessionId,
              id: fence.sftpSessionId,
            },
            hostId,
            connected,
            hostSessionId,
            effectiveSftpSessionId,
          )
        ) {
          unresolvedMutationFencesRef.current.delete(key);
          prunedMutationFences = true;
        }
      }
      if (prunedMutationFences) {
        syncMutationFenceState();
      }

      let changedPending = false;
      for (const [id, pending] of pendingRef.current.entries()) {
        if (pending.hostId !== hostId) continue;
        const stillLive =
          connected &&
          pending.hostSessionId === hostSessionId &&
          pending.sftpSessionId === effectiveSftpSessionId;
        if (!stillLive) {
          pending.cancelled = true;
          pendingRef.current.delete(id);
          changedPending = true;
          void filesApi.cancelReadOnlyOpen(pending.session, id).catch(() => undefined);
        }
      }
      if (changedPending) syncPendingState();

      for (const item of pendingEditOpenRef.current.values()) {
        if (item.session.hostId !== hostId) continue;
        if (
          !isSessionOwnerMatching(
            item.session,
            hostId,
            connected,
            hostSessionId,
            effectiveSftpSessionId,
          )
        ) {
          item.cancelled = true;
        }
      }

      for (const [tabId, refresh] of activeRefreshByTabRef.current.entries()) {
        if (
          !isSessionOwnerMatching(
            refresh.session,
            hostId,
            connected,
            hostSessionId,
            effectiveSftpSessionId,
          )
        ) {
          refresh.superseded = true;
          activeRefreshByTabRef.current.delete(tabId);
        }
      }

      for (const [tabId, reload] of activeReloadByTabRef.current.entries()) {
        if (
          !isSessionOwnerMatching(
            reload.session,
            hostId,
            connected,
            hostSessionId,
            effectiveSftpSessionId,
          )
        ) {
          reload.superseded = true;
          activeReloadByTabRef.current.delete(tabId);
        }
      }

      for (const [tabId, recovery] of activeRecoveryByTabRef.current.entries()) {
        if (
          !isSessionOwnerMatching(
            recovery.session,
            hostId,
            connected,
            hostSessionId,
            effectiveSftpSessionId,
          )
        ) {
          recovery.cancelled = true;
          activeRecoveryByTabRef.current.delete(tabId);
        }
      }

      for (const [tabId, attempt] of activeSaveAttemptByTabRef.current.entries()) {
        if (
          !isSessionOwnerMatching(
            attempt.session,
            hostId,
            connected,
            hostSessionId,
            effectiveSftpSessionId,
          )
        ) {
          attempt.phase = 'settled';
          attempt.outcome = 'outcomeUnknown';
          const tokenId = attempt.capacityTokenId ?? null;
          attempt.capacityTokenId = null;
          activeSaveAttemptByTabRef.current.delete(tabId);
          convertReservedCapacityToRetained(attempt.session.hostId, tokenId, [
            {
              key: `${mutationDestinationKey(attempt.session.hostId, attempt.session.hostSessionId, attempt.session.id, attempt.path)}:${attempt.saveOpId}`,
              hostId: attempt.session.hostId,
              hostSessionId: attempt.session.hostSessionId,
              sftpSessionId: attempt.session.id,
              path: attempt.path,
              saveOpId: attempt.saveOpId,
              jobId: attempt.jobId,
              expectedDestinationDisplay: attempt.expectedDestinationDisplay,
              source: 'editorSave',
              terminalOutcomeUnknown: attempt.jobId === null,
              reason:
                'Connection or SFTP session changed while remote save was in flight. Verify remote content before mutating this path.',
            },
          ]);
          if (attempt.jobId) {
            settledJobHistoryRef.current.record(attempt.jobId, 'outcomeUnknown');
          }
        }
      }

      for (const [resId, mutRes] of activeFileMutationReservationsRef.current.entries()) {
        if (
          !isSessionOwnerMatching(
            {
              hostId: mutRes.hostId,
              hostSessionId: mutRes.hostSessionId,
              id: mutRes.sftpSessionId,
            },
            hostId,
            connected,
            hostSessionId,
            effectiveSftpSessionId,
          )
        ) {
          if (mutRes.phase === 'dispatched') {
            retainDispatchedFileMutation(
              mutRes,
              `Connection or SFTP session changed while ${mutRes.operation} was in flight. Verify remote state before mutating this path.`,
              false,
            );
          } else if (mutRes.capacityTokenId) {
            const tokenId = mutRes.capacityTokenId;
            mutRes.capacityTokenId = null;
            releaseMutationCapacity(mutRes.hostId, tokenId);
          }
          activeFileMutationReservationsRef.current.delete(resId);
        }
      }

      for (const [sessionKey, bucket] of confirmedDirInvalidationsBySessionRef.current.entries()) {
        if (
          bucket.owner.hostId === hostId &&
          !isSessionOwnerMatching(
            bucket.owner,
            hostId,
            connected,
            hostSessionId,
            effectiveSftpSessionId,
          )
        ) {
          confirmedDirInvalidationsBySessionRef.current.delete(sessionKey);
        }
      }

      for (const [resId, res] of externalReservationsRef.current.entries()) {
        if (res.hostId !== hostId) continue;
        const stillLive =
          connected &&
          res.hostSessionId === hostSessionId &&
          res.sftpSessionId === effectiveSftpSessionId;
        if (!stillLive) {
          externalReservationsRef.current.delete(resId);
        }
      }

      let changedExternal = false;
      for (const ext of externalEditsRef.current.values()) {
        if (ext.hostId !== hostId) continue;
        const stillLive =
          connected &&
          ext.hostSessionId === hostSessionId &&
          ext.sftpSessionId === effectiveSftpSessionId;
        if (!stillLive) {
          const wasExecutingOrTransferring =
            ext.phase === 'executing' || ext.phase === 'transferring';
          const tokenId = ext.capacityTokenId ?? null;
          ext.capacityTokenId = null;
          if (wasExecutingOrTransferring) {
            const wasAlreadyUnknown = ext.outcomeUnknown;
            ext.outcomeUnknown = true;
            convertReservedCapacityToRetained(ext.hostId, tokenId, [
              {
                key: `${mutationDestinationKey(ext.hostId, ext.hostSessionId, ext.sftpSessionId, ext.path)}:${ext.activeSaveOpId ?? ext.id}`,
                hostId: ext.hostId,
                hostSessionId: ext.hostSessionId,
                sftpSessionId: ext.sftpSessionId,
                path: ext.path,
                saveOpId: ext.activeSaveOpId ?? 0,
                jobId: ext.activeJobId,
                expectedDestinationDisplay: ext.expectedDestinationDisplay,
                source: 'editorSave',
                terminalOutcomeUnknown: wasAlreadyUnknown || ext.activeJobId === null,
                reason:
                  'Connection or SFTP session changed while quick-editor save was in flight.',
              },
            ]);
          } else if (tokenId) {
            releaseMutationCapacity(ext.hostId, tokenId);
          }
          if (ext.activeJobId && wasExecutingOrTransferring) {
            settledJobHistoryRef.current.record(ext.activeJobId, 'outcomeUnknown');
          }
          if (!ext.disconnected || ext.phase !== 'idle') {
            changedExternal = true;
          }
          ext.disconnected = true;
          ext.phase = 'idle';
          ext.activeSaveOpId = null;
          ext.activePlanId = null;
          ext.activeJobId = null;
          ext.expectedDestinationDisplay = null;
          ext.consecutivePollErrors = 0;
          ext.missingJobPolls = 0;
        }
      }
      if (changedExternal) {
        syncExternalTransferCount();
        if (mountedRef.current) {
          setProtectedWorkVersion((version) => version + 1);
        }
      }

      let changedDocs = false;
      const nextDocs = documentsRef.current.map((doc) => {
        if (doc.hostId !== hostId) return doc;
        const matchesLive =
          connected &&
          hostSessionId !== null &&
          effectiveSftpSessionId !== null &&
          doc.hostSessionId === hostSessionId &&
          doc.sftpSessionId === effectiveSftpSessionId;
        if (!matchesLive) {
          if (doc.savePlan) {
            bestEffortDiscardPlan(doc.savePlan.session, doc.savePlan.plan.id);
          }
          bumpTabGen(doc.id);
          const wasInFlightSave = doc.activeSaveOpId !== null || doc.editState === 'saving';
          const nextState: DocumentEditState =
            doc.editState === 'outcomeUnknown' || wasInFlightSave
              ? 'outcomeUnknown'
              : 'disconnected';
          const nextOutcome: SaveOutcomeStatus =
            wasInFlightSave && doc.lastSaveOutcome !== 'confirmed'
              ? 'outcomeUnknown'
              : doc.lastSaveOutcome;
          if (
            !doc.disconnected ||
            doc.editDocumentId !== null ||
            doc.retainedAuthority !== null ||
            doc.conflictRecovery != null ||
            doc.savePlan !== null ||
            doc.activeSaveOpId !== null ||
            doc.activeTransferJobId !== null ||
            doc.refreshPending ||
            doc.reloadPending ||
            doc.editState !== nextState ||
            doc.lastSaveOutcome !== nextOutcome
          ) {
            changedDocs = true;
            return {
              ...doc,
              disconnected: true,
              activeSaveOpId: null,
              refreshPending: false,
              reloadPending: false,
              activeTransferJobId: null,
              editDocumentId: null,
              retainedAuthority: null,
              conflictRecovery: null,
              savePlan: null,
              staleRevision: doc.editable ? true : doc.staleRevision,
              authorityExpired: false,
              editState: nextState,
              lastSaveOutcome: nextOutcome,
              editError: wasInFlightSave
                ? 'Connection lost while remote save was in flight. Reconnect and verify remote content before saving again.'
                : doc.editError,
            };
          }
        }
        return doc;
      });
      if (changedDocs) {
        commitDocuments(nextDocs);
      }
      if (
        historyStoreRef.current.clearForRetiredSession(
          hostId,
          connected,
          hostSessionId,
          effectiveSftpSessionId,
        )
      ) {
        bumpHistoryRevision();
      }
    },
    [
      bumpHistoryRevision,
      bumpTabGen,
      commitDocuments,
      convertReservedCapacityToRetained,
      releaseMutationCapacity,
      retainDispatchedFileMutation,
      retireHostSessionKeys,
      syncExternalTransferCount,
      syncMutationFenceState,
      syncPendingState,
    ],
  );

  const openDocument = useCallback(
    async (session: SftpSessionInfo, path: string): Promise<ReadOnlyDocumentTab | null> => {
      if (closeAdmissionFrozenRef.current) return null;
      clearHostError(session.hostId);

      const existing = documentsRef.current.find(
        (doc) =>
          !doc.disconnected &&
          doc.hostId === session.hostId &&
          doc.hostSessionId === session.hostSessionId &&
          doc.sftpSessionId === session.id &&
          doc.path === path,
      );
      if (existing) {
        commitActiveByHost((current) => ({ ...current, [session.hostId]: existing.id }));
        return existing;
      }

      const duplicatePending = Array.from(pendingRef.current.values()).find(
        (item) =>
          !item.cancelled &&
          item.hostId === session.hostId &&
          item.hostSessionId === session.hostSessionId &&
          item.sftpSessionId === session.id &&
          item.path === path,
      );
      if (duplicatePending) {
        return null;
      }

      const pendingEditForPath = Array.from(pendingEditOpenRef.current.values()).some(
        (item) =>
          !item.cancelled &&
          item.session.hostId === session.hostId &&
          item.session.hostSessionId === session.hostSessionId &&
          item.session.id === session.id &&
          item.path === path,
      );
      if (pendingEditForPath) {
        return null;
      }

      const conflictingFileMutation = findActiveFileMutationConflict(session, path);
      if (conflictingFileMutation) {
        if (mountedRef.current) {
          setErrorsByHost((current) => ({
            ...current,
            [session.hostId]: `Cannot open "${canonicalDisplayPath(path)}": a ${conflictingFileMutation.operation} operation is in progress on "${canonicalDisplayPath(conflictingFileMutation.sourcePath)}".`,
          }));
        }
        return null;
      }

      const activePendingCount = Array.from(pendingRef.current.values()).filter(
        (item) => !item.cancelled,
      ).length;
      const activeEditOpens = Array.from(pendingEditOpenRef.current.values()).filter(
        (item) => !item.cancelled && item.targetTabId === null,
      ).length;
      if (
        documentsRef.current.length + activePendingCount + activeEditOpens >=
        MAX_READONLY_DOCUMENTS
      ) {
        if (mountedRef.current) {
          setErrorsByHost((current) => ({
            ...current,
            [session.hostId]: `Document limit reached (${MAX_READONLY_DOCUMENTS} open documents application-wide, including hidden hosts). Close a tab before opening another file.`,
          }));
        }
        return null;
      }

      const requestId = nextRequestId();
      const entry: InternalPendingOpen = {
        requestId,
        session: ownerTuple(session),
        hostId: session.hostId,
        hostSessionId: session.hostSessionId,
        sftpSessionId: session.id,
        path,
        cancelled: false,
      };
      pendingRef.current.set(requestId, entry);
      syncPendingState();

      try {
        const result = await filesApi.openReadOnly(session, requestId, path);
        const sessionMatchesLive = isSessionLive(session);

        const existingPostAwait = documentsRef.current.find(
          (doc) =>
            !doc.disconnected &&
            doc.hostId === session.hostId &&
            doc.hostSessionId === session.hostSessionId &&
            doc.sftpSessionId === session.id &&
            doc.path === path,
        );
        if (existingPostAwait) {
          commitActiveByHost((current) => ({
            ...current,
            [session.hostId]: existingPostAwait.id,
          }));
          return existingPostAwait;
        }

        const editOpenStartedDuringAwait = Array.from(pendingEditOpenRef.current.values()).some(
          (item) =>
            !item.cancelled &&
            item.session.hostId === session.hostId &&
            item.session.hostSessionId === session.hostSessionId &&
            item.session.id === session.id &&
            item.path === path,
        );

        if (
          !mountedRef.current ||
          entry.cancelled ||
          editOpenStartedDuringAwait ||
          findActiveFileMutationConflict(session, path) !== null ||
          !sessionMatchesLive ||
          !sameSessionTuple(result, {
            hostId: session.hostId,
            hostSessionId: session.hostSessionId,
            sftpSessionId: session.id,
          }) ||
          result.path !== path ||
          documentsRef.current.length >= MAX_READONLY_DOCUMENTS
        ) {
          return null;
        }

        const language = detectRemoteFileLanguage(result.path);
        const tab: ReadOnlyDocumentTab = {
          id: result.id,
          hostId: result.hostId,
          hostSessionId: result.hostSessionId,
          sftpSessionId: result.sftpSessionId,
          path: result.path,
          displayName: result.displayName,
          text: result.text,
          originalBytes: result.originalBytes,
          newline: result.newline,
          bom: result.bom,
          maxBytes: result.maxBytes,
          modifiedAt: result.modifiedAt,
          permissions: result.permissions,
          languageId: language.id,
          languageLabel: language.label,
          disconnected: false,
          editable: false,
          editState: 'readOnly',
          lastSaveOutcome: 'none',
          activeSaveOpId: null,
          refreshPending: false,
          reloadPending: false,
          editDocumentId: null,
          retainedAuthority: null,
          baselineText: result.text,
          draftText: result.text,
          dirty: false,
          bufferGeneration: 0,
          modelRevision: 0,
          savePlan: null,
          activeTransferJobId: null,
          editError: null,
          staleRevision: false,
          authorityExpired: false,
          baselineContentSha256: null,
          canUndo: false,
          canRedo: false,
          lastSavedAt: null,
          lastSettledSave: null,
          conflictRecovery: null,
        };
        const nextDocs = [...documentsRef.current, tab];
        commitDocuments(nextDocs);
        commitActiveByHost((current) => ({ ...current, [session.hostId]: tab.id }));
        recordTabHistoryVersion(
          {
            documentId: tab.id,
            hostId: tab.hostId,
            hostSessionId: tab.hostSessionId,
            sftpSessionId: tab.sftpSessionId,
            path: tab.path,
            provenance: 'confirmedRemote',
            captureReason: 'initialOpen',
            text: tab.text,
            newline: tab.newline,
            bom: tab.bom,
            revisionDocumentId: result.id,
            saveOpId: null,
            bufferGeneration: 0,
            modelRevision: 0,
          },
          nextDocs,
        );
        return tab;
      } catch (reason) {
        if (mountedRef.current && !entry.cancelled) {
          const message = applicationError(reason).message;
          setErrorsByHost((current) => ({ ...current, [session.hostId]: message }));
        }
        return null;
      } finally {
        pendingRef.current.delete(requestId);
        syncPendingState();
      }
    },
    [
      clearHostError,
      commitActiveByHost,
      commitDocuments,
      findActiveFileMutationConflict,
      isSessionLive,
      recordTabHistoryVersion,
      syncPendingState,
    ],
  );

  const promoteToEditable = useCallback(
    async (documentId: string, session: SftpSessionInfo): Promise<ReadOnlyDocumentTab | null> => {
      if (closeAdmissionFrozenRef.current) return null;
      const target = documentsRef.current.find((doc) => doc.id === documentId);
      if (!target) return null;
      if (target.editable && target.editDocumentId && !target.disconnected) {
        return target;
      }
      if (target.editState !== 'readOnly' || target.disconnected || target.reloadPending) {
        return null;
      }
      if (
        !sameSessionTuple(target, {
          hostId: session.hostId,
          hostSessionId: session.hostSessionId,
          sftpSessionId: session.id,
        }) ||
        !isSessionLive(session)
      ) {
        updateTab(documentId, (doc) => ({
          ...doc,
          editError: 'Cannot enable editing because the SFTP session is no longer current.',
        }));
        return null;
      }
      if (isFenceBudgetExhausted()) {
        const message = `Cannot open another editable document while ${MAX_UNRESOLVED_AUTHORITY_FENCES} unresolved authorities are still fenced. Reload or disconnect a host session.`;
        updateTab(documentId, (doc) => ({ ...doc, editError: message }));
        if (mountedRef.current) {
          setErrorsByHost((current) => ({ ...current, [session.hostId]: message }));
        }
        return null;
      }
      if (hasActiveEditAuthority(session, target.path)) {
        const message = 'Another editable session already owns write authority for this file.';
        updateTab(documentId, (doc) => ({ ...doc, editError: message }));
        if (mountedRef.current) {
          setErrorsByHost((current) => ({ ...current, [session.hostId]: message }));
        }
        return null;
      }
      const conflictingMutationBeforePromo = findConflictingMutationProtection(session, target.path);
      if (conflictingMutationBeforePromo) {
        const message = formatMutationProtectionReason(
          conflictingMutationBeforePromo,
          'edit',
          target.path,
        );
        updateTab(documentId, (doc) => ({ ...doc, editError: message }));
        if (mountedRef.current) {
          setErrorsByHost((current) => ({ ...current, [session.hostId]: message }));
        }
        return null;
      }

      const requestKey = nextRequestId();
      const promoGen = bumpTabGen(documentId);
      const pendingEdit: InternalPendingEditOpen = {
        requestKey,
        targetTabId: documentId,
        session: ownerTuple(session),
        path: target.path,
        cancelled: false,
      };
      pendingEditOpenRef.current.set(requestKey, pendingEdit);
      updateTab(documentId, (doc) => ({
        ...doc,
        editState: 'openingForEdit',
        editError: null,
      }));

      try {
        const result = await filesApi.openText(session, target.path);
        const owner = ownerTuple(session);
        const currentTab = documentsRef.current.find((doc) => doc.id === documentId);
        const targetTuple = {
          hostId: session.hostId,
          hostSessionId: session.hostSessionId,
          sftpSessionId: session.id,
        };
        const hasExternalConflict =
          Array.from(externalReservationsRef.current.values()).some(
            (r) => sameSessionTuple(r, targetTuple) && r.path === target.path,
          ) ||
          Array.from(externalEditsRef.current.values()).some(
            (e) => sameSessionTuple(e, targetTuple) && e.path === target.path,
          ) ||
          Array.from(pendingEditOpenRef.current.values()).some(
            (item) =>
              item.requestKey !== requestKey &&
              !item.cancelled &&
              sameSessionTuple(
                {
                  hostId: item.session.hostId,
                  hostSessionId: item.session.hostSessionId,
                  sftpSessionId: item.session.id,
                },
                targetTuple,
              ) &&
              item.path === target.path,
          );
        const conflictingAfterPromo = findConflictingMutationProtection(session, target.path);
        if (
          !mountedRef.current ||
          pendingEdit.cancelled ||
          hasExternalConflict ||
          conflictingAfterPromo !== null ||
          opGenByTabRef.current.get(documentId) !== promoGen ||
          !currentTab ||
          currentTab.disconnected ||
          currentTab.editState !== 'openingForEdit' ||
          !isSessionLive(session) ||
          result.hostId !== session.hostId ||
          result.hostSessionId !== session.hostSessionId ||
          result.sftpSessionId !== session.id
        ) {
          fenceOrDiscardAbandonedAuthority(
            { hostId: result.hostId, hostSessionId: result.hostSessionId, id: result.sftpSessionId },
            result.id,
            result.path,
            'staleCleanupRequired',
          );
          if (mountedRef.current && currentTab && conflictingAfterPromo !== null) {
            const conflictMsg = formatMutationProtectionReason(
              conflictingAfterPromo,
              'edit',
              target.path,
            );
            updateTab(documentId, (doc) =>
              doc.editState === 'openingForEdit'
                ? {
                    ...doc,
                    editable: false,
                    editState: doc.disconnected ? 'disconnected' : 'readOnly',
                    editError: conflictMsg,
                  }
                : doc,
            );
            setErrorsByHost((current) => ({ ...current, [session.hostId]: conflictMsg }));
          }
          return null;
        }

        const remoteChangedSinceReadOnly = result.text !== currentTab.text;
        const authority = allocateAuthority(result.id, owner, target.path);
        let promotedTab: ReadOnlyDocumentTab | null = null;
        const nextDocs = documentsRef.current.map((doc): ReadOnlyDocumentTab => {
          if (doc.id !== documentId) return doc;
          const nextTab: ReadOnlyDocumentTab = {
            ...doc,
            text: result.text,
            originalBytes: result.originalBytes,
            newline: result.newline,
            bom: result.bom,
            maxBytes: result.maxBytes,
            baselineContentSha256: result.contentSha256 ?? null,
            editable: true,
            editState: 'editableClean',
            lastSaveOutcome: 'none',
            activeSaveOpId: null,
            refreshPending: false,
            reloadPending: false,
            editDocumentId: result.id,
            retainedAuthority: authority,
            baselineText: result.text,
            draftText: result.text,
            dirty: false,
            bufferGeneration: doc.bufferGeneration + (remoteChangedSinceReadOnly ? 1 : 0),
            modelRevision: doc.modelRevision + (remoteChangedSinceReadOnly ? 1 : 0),
            savePlan: null,
            editError: null,
            staleRevision: false,
            authorityExpired: false,
            canUndo: false,
            canRedo: false,
          };
          promotedTab = nextTab;
          return nextTab;
        });
        commitDocuments(nextDocs);
        const committedPromoted = nextDocs.find((doc) => doc.id === documentId) ?? promotedTab;
        if (committedPromoted) {
          recordTabHistoryVersion(
            {
              documentId: committedPromoted.id,
              hostId: committedPromoted.hostId,
              hostSessionId: committedPromoted.hostSessionId,
              sftpSessionId: committedPromoted.sftpSessionId,
              path: committedPromoted.path,
              provenance: 'confirmedRemote',
              captureReason: 'promoteToEditable',
              text: result.text,
              newline: result.newline,
              bom: result.bom,
              revisionDocumentId: result.id,
              saveOpId: null,
              bufferGeneration: committedPromoted.bufferGeneration,
              modelRevision: committedPromoted.modelRevision,
            },
            nextDocs,
          );
        }
        return committedPromoted;
      } catch (reason) {
        const message = applicationError(reason).message;
        updateTab(documentId, (doc) =>
          doc.editState === 'openingForEdit'
            ? {
                ...doc,
                editable: false,
                editState: doc.disconnected ? 'disconnected' : 'readOnly',
                editError: message,
              }
            : doc,
        );
        return null;
      } finally {
        pendingEditOpenRef.current.delete(requestKey);
      }
    },
    [
      allocateAuthority,
      bumpTabGen,
      commitDocuments,
      fenceOrDiscardAbandonedAuthority,
      findConflictingMutationProtection,
      hasActiveEditAuthority,
      isFenceBudgetExhausted,
      isSessionLive,
      recordTabHistoryVersion,
      updateTab,
    ],
  );

  const openEditableDocument = useCallback(
    async (
      session: SftpSessionInfo,
      path: string,
      options?: { onFilePolicyError?: (message: string) => void },
    ): Promise<ReadOnlyDocumentTab | null> => {
      if (closeAdmissionFrozenRef.current) return null;
      clearHostError(session.hostId);
      if (!isSessionLive(session)) {
        if (mountedRef.current) {
          setErrorsByHost((current) => ({
            ...current,
            [session.hostId]: 'Connect an active SFTP session before opening a file for editing.',
          }));
        }
        return null;
      }

      const existing = documentsRef.current.find(
        (doc) =>
          !doc.disconnected &&
          doc.hostId === session.hostId &&
          doc.hostSessionId === session.hostSessionId &&
          doc.sftpSessionId === session.id &&
          doc.path === path,
      );
      if (existing) {
        commitActiveByHost((current) => ({ ...current, [session.hostId]: existing.id }));
        if (existing.editable || existing.editDocumentId) {
          return existing;
        }
        return promoteToEditable(existing.id, session);
      }

      if (isFenceBudgetExhausted()) {
        if (mountedRef.current) {
          setErrorsByHost((current) => ({
            ...current,
            [session.hostId]: `Cannot open another editable document while ${MAX_UNRESOLVED_AUTHORITY_FENCES} unresolved authorities are still fenced. Reload or disconnect a host session.`,
          }));
        }
        return null;
      }

      if (hasActiveEditAuthority(session, path)) {
        if (mountedRef.current) {
          setErrorsByHost((current) => ({
            ...current,
            [session.hostId]: 'This file already has an active edit authority open in this session.',
          }));
        }
        return null;
      }
      const conflictingMutationBeforeOpen = findConflictingMutationProtection(session, path);
      if (conflictingMutationBeforeOpen) {
        if (mountedRef.current) {
          setErrorsByHost((current) => ({
            ...current,
            [session.hostId]: formatMutationProtectionReason(
              conflictingMutationBeforeOpen,
              'edit',
              path,
            ),
          }));
        }
        return null;
      }

      // Cancel any concurrent read-only open for the exact same (session, path) so only 1 tab is created.
      let cancelledPendingRo = false;
      for (const [roId, roEntry] of pendingRef.current.entries()) {
        if (
          !roEntry.cancelled &&
          roEntry.hostId === session.hostId &&
          roEntry.hostSessionId === session.hostSessionId &&
          roEntry.sftpSessionId === session.id &&
          roEntry.path === path
        ) {
          roEntry.cancelled = true;
          pendingRef.current.delete(roId);
          cancelledPendingRo = true;
          void filesApi.cancelReadOnlyOpen(roEntry.session, roId).catch(() => undefined);
        }
      }
      if (cancelledPendingRo) syncPendingState();

      const activePendingCount = Array.from(pendingRef.current.values()).filter(
        (item) => !item.cancelled,
      ).length;
      const activeEditOpens = Array.from(pendingEditOpenRef.current.values()).filter(
        (item) => !item.cancelled && item.targetTabId === null,
      ).length;
      if (
        documentsRef.current.length + activePendingCount + activeEditOpens >=
        MAX_READONLY_DOCUMENTS
      ) {
        if (mountedRef.current) {
          setErrorsByHost((current) => ({
            ...current,
            [session.hostId]: `Document limit reached (${MAX_READONLY_DOCUMENTS} open documents application-wide, including hidden hosts). Close a tab before opening another file.`,
          }));
        }
        return null;
      }

      const requestKey = nextRequestId();
      const pendingEdit: InternalPendingEditOpen = {
        requestKey,
        targetTabId: null,
        session: ownerTuple(session),
        path,
        cancelled: false,
      };
      pendingEditOpenRef.current.set(requestKey, pendingEdit);

      try {
        const result = await filesApi.openText(session, path);
        const owner = ownerTuple(session);
        const targetTuple = {
          hostId: session.hostId,
          hostSessionId: session.hostSessionId,
          sftpSessionId: session.id,
        };
        const tupleMatches =
          result.hostId === session.hostId &&
          result.hostSessionId === session.hostSessionId &&
          result.sftpSessionId === session.id;
        const otherEditConflict =
          Array.from(externalReservationsRef.current.values()).some(
            (r) => sameSessionTuple(r, targetTuple) && r.path === path,
          ) ||
          Array.from(externalEditsRef.current.values()).some(
            (e) => sameSessionTuple(e, targetTuple) && e.path === path,
          ) ||
          Array.from(pendingEditOpenRef.current.values()).some(
            (item) =>
              item.requestKey !== requestKey &&
              !item.cancelled &&
              sameSessionTuple(
                {
                  hostId: item.session.hostId,
                  hostSessionId: item.session.hostSessionId,
                  sftpSessionId: item.session.id,
                },
                targetTuple,
              ) &&
              item.path === path,
          ) ||
          documentsRef.current.some(
            (doc) =>
              !doc.disconnected &&
              sameSessionTuple(doc, targetTuple) &&
              doc.path === path,
          );
        if (
          !mountedRef.current ||
          pendingEdit.cancelled ||
          !isSessionLive(session) ||
          !tupleMatches ||
          result.path !== path ||
          documentsRef.current.length >= MAX_READONLY_DOCUMENTS ||
          otherEditConflict ||
          findConflictingMutationProtection(session, path) !== null
        ) {
          fenceOrDiscardAbandonedAuthority(
            { hostId: result.hostId, hostSessionId: result.hostSessionId, id: result.sftpSessionId },
            result.id,
            result.path,
            'staleCleanupRequired',
          );
          return null;
        }

        const language = detectRemoteFileLanguage(result.path);
        const uiTabId = nextRequestId();
        const authority = allocateAuthority(result.id, owner, result.path);
        const tab: ReadOnlyDocumentTab = {
          id: uiTabId,
          hostId: result.hostId,
          hostSessionId: result.hostSessionId,
          sftpSessionId: result.sftpSessionId,
          path: result.path,
          displayName: displayNameFromPath(result.path),
          text: result.text,
          originalBytes: result.originalBytes,
          newline: result.newline,
          bom: result.bom,
          maxBytes: result.maxBytes,
          baselineContentSha256: result.contentSha256 ?? null,
          modifiedAt: null,
          permissions: null,
          languageId: language.id,
          languageLabel: language.label,
          disconnected: false,
          editable: true,
          editState: 'editableClean',
          lastSaveOutcome: 'none',
          activeSaveOpId: null,
          refreshPending: false,
          reloadPending: false,
          editDocumentId: result.id,
          retainedAuthority: authority,
          baselineText: result.text,
          draftText: result.text,
          dirty: false,
          bufferGeneration: 0,
          modelRevision: 0,
          savePlan: null,
          activeTransferJobId: null,
          editError: null,
          staleRevision: false,
          authorityExpired: false,
          canUndo: false,
          canRedo: false,
          lastSavedAt: null,
          lastSettledSave: null,
          conflictRecovery: null,
        };
        const nextDocs = [...documentsRef.current, tab];
        commitDocuments(nextDocs);
        commitActiveByHost((current) => ({ ...current, [session.hostId]: tab.id }));
        recordTabHistoryVersion(
          {
            documentId: tab.id,
            hostId: tab.hostId,
            hostSessionId: tab.hostSessionId,
            sftpSessionId: tab.sftpSessionId,
            path: tab.path,
            provenance: 'confirmedRemote',
            captureReason: 'initialOpen',
            text: tab.text,
            newline: tab.newline,
            bom: tab.bom,
            revisionDocumentId: result.id,
            saveOpId: null,
            bufferGeneration: 0,
            modelRevision: 0,
          },
          nextDocs,
        );
        return tab;
      } catch (reason) {
        if (mountedRef.current && !pendingEdit.cancelled) {
          const appErr = applicationError(reason);
          setErrorsByHost((current) => ({
            ...current,
            [session.hostId]: appErr.message,
          }));
          if (appErr.code === 'filePolicy') {
            options?.onFilePolicyError?.(appErr.message);
          }
        }
        return null;
      } finally {
        pendingEditOpenRef.current.delete(requestKey);
      }
    },
    [
      allocateAuthority,
      clearHostError,
      commitActiveByHost,
      commitDocuments,
      fenceOrDiscardAbandonedAuthority,
      findConflictingMutationProtection,
      hasActiveEditAuthority,
      isFenceBudgetExhausted,
      isSessionLive,
      promoteToEditable,
      recordTabHistoryVersion,
      syncPendingState,
    ],
  );

  const applyEditableBufferUpdate = useCallback(
    (
      documentId: string,
      nextLfText: string,
      undoRedo?: { canUndo: boolean; canRedo: boolean },
      allowDuringCloseFlush = false,
    ) => {
      if (closeAdmissionFrozenRef.current && !allowDuringCloseFlush) return;
      const target = documentsRef.current.find((doc) => doc.id === documentId);
      if (
        !target ||
        !target.editable ||
        target.disconnected ||
        target.editState === 'disconnected' ||
        target.editState === 'outcomeUnknown' ||
        target.reloadPending ||
        target.editState === 'reloading'
      ) {
        return;
      }

      if (target.savePlan && nextLfText === target.savePlan.snapshotText) {
        if (
          undoRedo &&
          (target.canUndo !== undoRedo.canUndo || target.canRedo !== undoRedo.canRedo)
        ) {
          updateTab(documentId, (doc) => ({
            ...doc,
            canUndo: undoRedo.canUndo,
            canRedo: undoRedo.canRedo,
          }));
        }
        return;
      }

      const supersededPlan =
        target.savePlan && nextLfText !== target.savePlan.snapshotText ? target.savePlan : null;

      updateTab(documentId, (doc) => {
        const nextDirty = nextLfText !== doc.baselineText;
        const nextGeneration = doc.bufferGeneration + 1;
        let nextEditState: DocumentEditState = doc.editState;
        if (
          doc.editState === 'editableClean' ||
          doc.editState === 'editableModified' ||
          doc.editState === 'savePreparation' ||
          doc.editState === 'saveConfirmed' ||
          doc.editState === 'saveFailed'
        ) {
          nextEditState = nextDirty ? 'editableModified' : 'editableClean';
        }
        return {
          ...doc,
          draftText: nextLfText,
          dirty: nextDirty,
          bufferGeneration: nextGeneration,
          savePlan: null,
          editState: nextEditState,
          canUndo: undoRedo?.canUndo ?? doc.canUndo,
          canRedo: undoRedo?.canRedo ?? doc.canRedo,
          editError: doc.editState === 'saveFailed' ? null : doc.editError,
        };
      });

      if (supersededPlan) {
        const expectedAuthGen = target.retainedAuthority?.authorityGeneration ?? null;
        const expectedEditDocId = target.retainedAuthority?.documentId ?? target.editDocumentId;
        const fallbackAuth: EditorAuthorityHandle | null =
          target.retainedAuthority ??
          (expectedEditDocId
            ? {
                documentId: expectedEditDocId,
                session: ownerTuple(supersededPlan.session),
                path: target.path,
                authorityGeneration: expectedAuthGen ?? -1,
                usable: false,
                ownershipState: 'staleCleanupRequired',
              }
            : null);
        void filesApi
          .discardEditorPlan(supersededPlan.session, supersededPlan.plan.id)
          .then((released) => {
            if (!released && mountedRef.current) {
              updateTab(documentId, (doc) => {
                const docAuthGen = doc.retainedAuthority?.authorityGeneration ?? null;
                const docEditId = doc.retainedAuthority?.documentId ?? doc.editDocumentId;
                if (docAuthGen !== expectedAuthGen || docEditId !== expectedEditDocId) {
                  return doc;
                }
                const nextRetained = doc.retainedAuthority
                  ? {
                      ...doc.retainedAuthority,
                      usable: false,
                      ownershipState: 'staleCleanupRequired' as const,
                    }
                  : fallbackAuth;
                return {
                  ...doc,
                  staleRevision: true,
                  editDocumentId: null,
                  retainedAuthority: nextRetained,
                };
              });
            }
          })
          .catch(() => {
            if (mountedRef.current) {
              updateTab(documentId, (doc) => {
                const docAuthGen = doc.retainedAuthority?.authorityGeneration ?? null;
                const docEditId = doc.retainedAuthority?.documentId ?? doc.editDocumentId;
                if (docAuthGen !== expectedAuthGen || docEditId !== expectedEditDocId) {
                  return doc;
                }
                const nextRetained = doc.retainedAuthority
                  ? {
                      ...doc.retainedAuthority,
                      usable: false,
                      ownershipState: 'staleCleanupRequired' as const,
                    }
                  : fallbackAuth;
                return {
                  ...doc,
                  staleRevision: true,
                  editDocumentId: null,
                  retainedAuthority: nextRetained,
                };
              });
            }
          });
      }
    },
    [updateTab],
  );

  const updateEditableBuffer = useCallback(
    (
      documentId: string,
      nextLfText: string,
      undoRedo?: { canUndo: boolean; canRedo: boolean },
    ) => {
      applyEditableBufferUpdate(documentId, nextLfText, undoRedo, false);
    },
    [applyEditableBufferUpdate],
  );

  const captureLocalDraftCheckpoint = useCallback(
    (documentId: string): boolean => {
      const target = documentsRef.current.find((doc) => doc.id === documentId);
      if (!target || !target.dirty || target.disconnected) {
        return false;
      }
      const existing = historyStoreRef.current.getDocumentVersions(target.id, {
        hostId: target.hostId,
        hostSessionId: target.hostSessionId,
        sftpSessionId: target.sftpSessionId,
        path: target.path,
      });
      if (existing.length > 0 && existing[0]?.text === target.draftText) {
        return false;
      }
      return (
        recordTabHistoryVersion({
          documentId: target.id,
          hostId: target.hostId,
          hostSessionId: target.hostSessionId,
          sftpSessionId: target.sftpSessionId,
          path: target.path,
          provenance: 'localDraft',
          captureReason: 'preWindowTransferCheckpoint',
          text: target.draftText,
          newline: target.newline,
          bom: target.bom,
          revisionDocumentId: target.editDocumentId,
          bufferGeneration: target.bufferGeneration,
          modelRevision: target.modelRevision,
        }) !== null
      );
    },
    [recordTabHistoryVersion],
  );

  const applyDetachedDraftSync = useCallback(
    (input: {
      readonly documentId: string;
      readonly hostId: string;
      readonly hostSessionId: string;
      readonly sftpSessionId: string;
      readonly nextLfText: string;
      readonly canUndo: boolean;
      readonly canRedo: boolean;
      readonly forceFlush?: boolean;
    }): {
      readonly ok: boolean;
      readonly appliedBufferGeneration: number | null;
      readonly reason: string | null;
    } => {
      if (closeAdmissionFrozenRef.current && !input.forceFlush) {
        return {
          ok: false,
          appliedBufferGeneration: null,
          reason: 'Application close verification is active; draft sync rejected.',
        };
      }
      const target = documentsRef.current.find((doc) => doc.id === input.documentId);
      if (!target) {
        return {
          ok: false,
          appliedBufferGeneration: null,
          reason: 'Target document is no longer open.',
        };
      }
      if (
        target.hostId !== input.hostId ||
        target.hostSessionId !== input.hostSessionId ||
        target.sftpSessionId !== input.sftpSessionId
      ) {
        return {
          ok: false,
          appliedBufferGeneration: target.bufferGeneration,
          reason: 'Detached document session identity does not match current authority.',
        };
      }
      if (
        !target.editable ||
        target.disconnected ||
        target.editState === 'disconnected' ||
        target.editState === 'outcomeUnknown' ||
        target.reloadPending ||
        target.editState === 'reloading'
      ) {
        return {
          ok: false,
          appliedBufferGeneration: target.bufferGeneration,
          reason: 'Detached document is currently read-only, reloading, or locked.',
        };
      }
      const validation = validateEditableText(input.nextLfText, target.newline, target.bom);
      if (!validation.canHoldLocally) {
        return {
          ok: false,
          appliedBufferGeneration: target.bufferGeneration,
          reason: validation.reason ?? 'Detached buffer exceeds local editor limits.',
        };
      }
      if (target.draftText === input.nextLfText) {
        if (target.canUndo !== input.canUndo || target.canRedo !== input.canRedo) {
          updateTab(input.documentId, (doc) => ({
            ...doc,
            canUndo: input.canUndo,
            canRedo: input.canRedo,
          }));
        }
        return {
          ok: true,
          appliedBufferGeneration: target.bufferGeneration,
          reason: null,
        };
      }
      applyEditableBufferUpdate(
        input.documentId,
        input.nextLfText,
        {
          canUndo: input.canUndo,
          canRedo: input.canRedo,
        },
        Boolean(input.forceFlush),
      );
      const updated = documentsRef.current.find((doc) => doc.id === input.documentId);
      return {
        ok: true,
        appliedBufferGeneration: updated?.bufferGeneration ?? target.bufferGeneration + 1,
        reason: null,
      };
    },
    [applyEditableBufferUpdate, updateTab],
  );

  const setDetachedPresentationState = useCallback(
    (state: DetachedPresentationProtectionState | null) => {
      const prev = detachedPresentationRef.current;
      const unchanged =
        prev === state ||
        (prev !== null &&
          state !== null &&
          prev.hostId === state.hostId &&
          prev.windowEpoch === state.windowEpoch &&
          prev.phase === state.phase &&
          prev.syncUncertain === state.syncUncertain &&
          prev.pendingSyncDocIds.length === state.pendingSyncDocIds.length &&
          prev.pendingSyncDocIds.every((id, idx) => id === state.pendingSyncDocIds[idx]));
      if (unchanged) {
        return;
      }
      detachedPresentationRef.current = state;
      if (mountedRef.current) {
        setProtectedWorkVersion((version) => version + 1);
      }
    },
    [],
  );

  const findBlockingUnreleasedAuthority = useCallback(
    (owner: SessionOwnerTuple, path: string): AuthorityFenceRecord | null => {
      const targetTuple = {
        hostId: owner.hostId,
        hostSessionId: owner.hostSessionId,
        sftpSessionId: owner.id,
      };
      for (const rec of unreleasedAuthoritiesRef.current.values()) {
        if (
          isSessionLive(rec.authority.session) &&
          sameSessionTuple(
            {
              hostId: rec.authority.session.hostId,
              hostSessionId: rec.authority.session.hostSessionId,
              sftpSessionId: rec.authority.session.id,
            },
            targetTuple,
          ) &&
          rec.authority.path === path
        ) {
          return rec;
        }
      }
      return null;
    },
    [isSessionLive],
  );

  const hasPendingRecoveryForDestination = useCallback(
    (owner: SessionOwnerTuple, path: string, excludeRecoveryId?: string): boolean => {
      const targetTuple = {
        hostId: owner.hostId,
        hostSessionId: owner.hostSessionId,
        sftpSessionId: owner.id,
      };
      for (const recovery of activeRecoveryByTabRef.current.values()) {
        if (excludeRecoveryId && recovery.recoveryId === excludeRecoveryId) {
          continue;
        }
        if (
          isSessionLive(recovery.session) &&
          sameSessionTuple(
            {
              hostId: recovery.session.hostId,
              hostSessionId: recovery.session.hostSessionId,
              sftpSessionId: recovery.session.id,
            },
            targetTuple,
          ) &&
          recovery.path === path
        ) {
          return true;
        }
      }
      return false;
    },
    [isSessionLive],
  );

  const hasOtherLiveAuthorityForDestination = useCallback(
    (excludeDocumentId: string, owner: SessionOwnerTuple, path: string): boolean => {
      const targetTuple = {
        hostId: owner.hostId,
        hostSessionId: owner.hostSessionId,
        sftpSessionId: owner.id,
      };
      for (const doc of documentsRef.current) {
        if (doc.id === excludeDocumentId || doc.disconnected) continue;
        if (
          doc.path === path &&
          sameSessionTuple(doc, targetTuple) &&
          isSessionLive(tabSession(doc)) &&
          (doc.editable ||
            doc.editDocumentId !== null ||
            doc.retainedAuthority !== null ||
            doc.conflictRecovery?.remoteRevision != null)
        ) {
          return true;
        }
      }
      for (const res of externalReservationsRef.current.values()) {
        if (
          res.path === path &&
          sameSessionTuple(res, targetTuple) &&
          isSessionLive({
            hostId: res.hostId,
            hostSessionId: res.hostSessionId,
            id: res.sftpSessionId,
          })
        ) {
          return true;
        }
      }
      for (const ext of externalEditsRef.current.values()) {
        if (
          !ext.disconnected &&
          ext.path === path &&
          sameSessionTuple(ext, targetTuple) &&
          isSessionLive({
            hostId: ext.hostId,
            hostSessionId: ext.hostSessionId,
            id: ext.sftpSessionId,
          })
        ) {
          return true;
        }
      }
      return false;
    },
    [isSessionLive],
  );

  const prepareSave = useCallback(
    async (documentId: string, session: SftpSessionInfo): Promise<FileOperationPlan | null> => {
      if (closeAdmissionFrozenRef.current) return null;
      if (activePrepareSaveByTabRef.current.has(documentId)) return null;
      const target = documentsRef.current.find((doc) => doc.id === documentId);
      const hasRecoverableExpiredAuthority = Boolean(target?.authorityExpired);
      if (
        !target ||
        !target.editable ||
        target.disconnected ||
        target.refreshPending ||
        target.reloadPending ||
        target.activeSaveOpId !== null ||
        activeSaveAttemptByTabRef.current.has(documentId) ||
        activeRefreshByTabRef.current.has(documentId) ||
        activeReloadByTabRef.current.has(documentId) ||
        activeRecoveryByTabRef.current.has(documentId) ||
        (!target.editDocumentId && !hasRecoverableExpiredAuthority) ||
        (target.staleRevision && !hasRecoverableExpiredAuthority) ||
        target.editState === 'openingForEdit' ||
        target.editState === 'savePreparation' ||
        target.editState === 'cancellingSave' ||
        target.editState === 'saving' ||
        target.editState === 'reloading' ||
        target.editState === 'conflictDetected' ||
        target.editState === 'outcomeUnknown' ||
        target.conflictRecovery != null
      ) {
        return null;
      }
      if (
        !sameSessionTuple(target, {
          hostId: session.hostId,
          hostSessionId: session.hostSessionId,
          sftpSessionId: session.id,
        }) ||
        !isSessionLive(session)
      ) {
        updateTab(documentId, (doc) => ({
          ...doc,
          editError: 'Cannot prepare save because the SFTP session is no longer current.',
        }));
        return null;
      }

      const validation = validateEditableText(target.draftText, target.newline, target.bom);
      if (!validation.canSave) {
        updateTab(documentId, (doc) => ({
          ...doc,
          editState: 'saveFailed',
          editError: validation.reason,
        }));
        return null;
      }
      const conflictingMutationBeforeSavePrep = findConflictingMutationProtection(session, target.path);
      if (conflictingMutationBeforeSavePrep) {
        updateTab(documentId, (doc) => ({
          ...doc,
          editError: formatMutationProtectionReason(
            conflictingMutationBeforeSavePrep,
            'prepare save for',
            target.path,
          ),
        }));
        return null;
      }

      if (target.savePlan) {
        bestEffortDiscardPlan(target.savePlan.session, target.savePlan.plan.id);
      }

      const owner = ownerTuple(session);
      const baselineText = target.baselineText;
      const baselineOriginalBytes = target.originalBytes;
      const baselineContentSha256 = target.baselineContentSha256 ?? null;
      const snapshotText = target.draftText;
      const snapshotGeneration = target.bufferGeneration;
      const snapshotModelRevision = target.modelRevision;
      const snapshotNewline = target.newline;
      const snapshotBom = target.bom;
      const editDocumentId = target.editDocumentId;
      const expectedAuthGen = target.retainedAuthority?.authorityGeneration ?? null;
      const prepGen = bumpTabGen(documentId);

      activePrepareSaveByTabRef.current.add(documentId);
      updateTab(documentId, (doc) => ({
        ...doc,
        editState: 'savePreparation',
        savePlan: null,
        editError: null,
      }));

      const applyPlanSuccess = (
        plan: FileOperationPlan,
        boundDocumentId: string,
        expectedAuthorityGen: number | null,
      ): FileOperationPlan | null => {
        const current = documentsRef.current.find((doc) => doc.id === documentId);
        if (
          !mountedRef.current ||
          closeAdmissionFrozenRef.current ||
          !current ||
          current.disconnected ||
          opGenByTabRef.current.get(documentId) !== prepGen ||
          current.editDocumentId !== boundDocumentId ||
          (current.retainedAuthority?.authorityGeneration ?? null) !== expectedAuthorityGen ||
          current.editState !== 'savePreparation' ||
          !isSessionLive(owner) ||
          findConflictingMutationProtection(owner, current.path) !== null ||
          current.bufferGeneration !== snapshotGeneration ||
          current.baselineText !== baselineText ||
          current.draftText !== snapshotText
        ) {
          bestEffortDiscardPlan(owner, plan.id);
          if (mountedRef.current && current && !current.disconnected) {
            updateTab(documentId, (doc) =>
              doc.editState === 'savePreparation' &&
              doc.savePlan === null &&
              opGenByTabRef.current.get(documentId) === prepGen
                ? {
                    ...doc,
                    savePlan: null,
                    editState: doc.dirty ? 'editableModified' : 'editableClean',
                    editError: 'Document text changed while preparing save. Review save again.',
                  }
                : doc,
            );
          }
          return null;
        }

        const immutablePlan: SavePlanState = {
          session: owner,
          plan,
          snapshotText,
          bufferGeneration: snapshotGeneration,
          baselineText,
          newline: snapshotNewline,
          bom: snapshotBom,
        };
        updateTab(documentId, (doc) => ({
          ...doc,
          editState: 'savePreparation',
          savePlan: immutablePlan,
          staleRevision: false,
          authorityExpired: false,
          editError: null,
        }));
        if (snapshotText !== baselineText) {
          recordTabHistoryVersion({
            documentId: current.id,
            hostId: current.hostId,
            hostSessionId: current.hostSessionId,
            sftpSessionId: current.sftpSessionId,
            path: current.path,
            provenance: 'localDraft',
            captureReason: 'preSaveDraft',
            text: snapshotText,
            newline: snapshotNewline,
            bom: snapshotBom,
            revisionDocumentId: boundDocumentId,
            saveOpId: null,
            bufferGeneration: snapshotGeneration,
            modelRevision: current.modelRevision,
          });
        }
        return plan;
      };

      const failNonExpiredPlan = (
        err: AppError,
        boundDocId: string | null,
        authGenForGuard: number | null,
        markAuthorityExpired = false,
      ): null => {
        const isConflict = err.code === 'conflict';
        if (boundDocId) {
          void filesApi.discardTextDocument(owner, boundDocId).catch(() => undefined);
        }
        updateTab(documentId, (doc) => {
          if (
            doc.editState !== 'savePreparation' ||
            opGenByTabRef.current.get(documentId) !== prepGen ||
            (doc.retainedAuthority?.authorityGeneration ?? null) !== authGenForGuard
          ) {
            return doc;
          }
          const preservedAuthority: EditorAuthorityHandle | null = doc.retainedAuthority
            ? {
                ...doc.retainedAuthority,
                usable: false,
                ownershipState: 'staleCleanupRequired',
              }
            : boundDocId
              ? {
                  documentId: boundDocId,
                  session: owner,
                  path: doc.path,
                  authorityGeneration: authGenForGuard ?? -1,
                  usable: false,
                  ownershipState: 'staleCleanupRequired',
                }
              : null;
          return {
            ...doc,
            savePlan: null,
            staleRevision: true,
            authorityExpired: markAuthorityExpired,
            editDocumentId: null,
            retainedAuthority: preservedAuthority,
            editState: isConflict ? 'conflictDetected' : 'saveFailed',
            lastSaveOutcome: isConflict ? 'conflict' : 'failed',
            editError: err.message,
          };
        });
        return null;
      };

      const reacquireAfterExpiredAuthority = async (
        expiredDocId: string | null,
      ): Promise<FileOperationPlan | null> => {
        const currentBefore = documentsRef.current.find((doc) => doc.id === documentId);
        const blockingBefore = findBlockingUnreleasedAuthority(owner, target.path);
        const preCheckFailReason =
          !mountedRef.current || closeAdmissionFrozenRef.current || !currentBefore || currentBefore.disconnected
            ? 'Cannot re-verify editor authority because the document or application is no longer active.'
            : opGenByTabRef.current.get(documentId) !== prepGen || currentBefore.editState !== 'savePreparation'
              ? 'Save preparation state changed before re-verifying expired authority.'
              : !isSessionLive(owner) ||
                  !sameSessionTuple(currentBefore, {
                    hostId: owner.hostId,
                    hostSessionId: owner.hostSessionId,
                    sftpSessionId: owner.id,
                  })
                ? 'Cannot re-verify expired editor authority because the SFTP session is no longer active.'
                : hasUnresolvedMutationFence(owner, target.path) ||
                    findConflictingMutationProtection(owner, target.path) !== null
                  ? 'Cannot re-verify expired editor authority while a file mutation or unresolved fence is active.'
                  : blockingBefore !== null ||
                      hasPendingRecoveryForDestination(owner, target.path) ||
                      hasOtherLiveAuthorityForDestination(documentId, owner, target.path)
                    ? 'Cannot re-verify expired editor authority while another edit authority or recovery is active for this file.'
                    : currentBefore.bufferGeneration !== snapshotGeneration ||
                        currentBefore.baselineText !== baselineText ||
                        currentBefore.draftText !== snapshotText
                      ? 'Document text changed while re-verifying expired authority. Press Save again.'
                      : null;

        if (preCheckFailReason) {
          if (mountedRef.current && currentBefore && !currentBefore.disconnected) {
            updateTab(documentId, (doc) =>
              doc.editState === 'savePreparation' && opGenByTabRef.current.get(documentId) === prepGen
                ? {
                    ...doc,
                    savePlan: null,
                    staleRevision: true,
                    authorityExpired: isSessionLive(owner),
                    editDocumentId: null,
                    editState: 'saveFailed',
                    lastSaveOutcome: 'failed',
                    editError: preCheckFailReason,
                  }
                : doc,
            );
          }
          return null;
        }

        if (expiredDocId) {
          void filesApi.discardTextDocument(owner, expiredDocId).catch(() => undefined);
        }

        let acquiredRemote: RemoteTextDocument | null = null;
        let authorityCommitted = false;
        try {
          acquiredRemote = await filesApi.openText(owner, target.path);
          const fresh = acquiredRemote;
          const freshOwner: SessionOwnerTuple = {
            hostId: fresh.hostId,
            hostSessionId: fresh.hostSessionId,
            id: fresh.sftpSessionId,
          };
          const currentAfterOpen = documentsRef.current.find((doc) => doc.id === documentId);
          const remoteValidation = validateEditableText(fresh.text, fresh.newline, fresh.bom);
          const postOpenConflict = findConflictingMutationProtection(owner, target.path);
          const postOpenBlocked =
            findBlockingUnreleasedAuthority(owner, target.path) !== null ||
            hasPendingRecoveryForDestination(owner, target.path) ||
            hasOtherLiveAuthorityForDestination(documentId, owner, target.path);

          const canAdoptFresh =
            mountedRef.current &&
            !closeAdmissionFrozenRef.current &&
            currentAfterOpen != null &&
            !currentAfterOpen.disconnected &&
            opGenByTabRef.current.get(documentId) === prepGen &&
            currentAfterOpen.editState === 'savePreparation' &&
            isSessionLive(owner) &&
            Boolean(fresh.id) &&
            fresh.hostId === owner.hostId &&
            fresh.hostSessionId === owner.hostSessionId &&
            fresh.sftpSessionId === owner.id &&
            fresh.path === target.path &&
            sameSessionTuple(currentAfterOpen, {
              hostId: fresh.hostId,
              hostSessionId: fresh.hostSessionId,
              sftpSessionId: fresh.sftpSessionId,
            }) &&
            !hasUnresolvedMutationFence(owner, target.path) &&
            postOpenConflict === null &&
            !postOpenBlocked &&
            remoteValidation.canHoldLocally &&
            currentAfterOpen.bufferGeneration === snapshotGeneration &&
            currentAfterOpen.baselineText === baselineText &&
            currentAfterOpen.draftText === snapshotText;

          if (!canAdoptFresh) {
            if (fresh.id) {
              fenceOrDiscardAbandonedAuthority(
                freshOwner,
                fresh.id,
                fresh.path,
                'staleCleanupRequired',
              );
            }
            if (mountedRef.current && currentAfterOpen && !currentAfterOpen.disconnected) {
              const reasonMsg = !remoteValidation.canHoldLocally
                ? (remoteValidation.reason ??
                  'Fresh remote content exceeds local buffer limits. Your draft is preserved.')
                : currentAfterOpen.bufferGeneration !== snapshotGeneration ||
                    currentAfterOpen.draftText !== snapshotText
                  ? 'Document text changed while re-verifying expired authority. Press Save again; your draft was preserved.'
                  : postOpenConflict !== null
                    ? formatMutationProtectionReason(postOpenConflict, 'prepare save for', target.path)
                    : 'Re-verification of expired editor authority was aborted due to a concurrent state or session change. Your draft was preserved.';
              updateTab(documentId, (doc) =>
                opGenByTabRef.current.get(documentId) === prepGen && doc.editState === 'savePreparation'
                  ? {
                      ...doc,
                      savePlan: null,
                      staleRevision: true,
                      authorityExpired: isSessionLive(owner),
                      editDocumentId: null,
                      editState: 'saveFailed',
                      lastSaveOutcome: 'failed',
                      editError: reasonMsg,
                    }
                  : doc,
              );
            }
            return null;
          }

          const freshAuthority = allocateAuthority(fresh.id, freshOwner, fresh.path);
          const freshSha = fresh.contentSha256 ?? null;
          const shaPresent = Boolean(baselineContentSha256 || freshSha);
          const shaMatches =
            !shaPresent ||
            (Boolean(baselineContentSha256) &&
              Boolean(freshSha) &&
              freshSha === baselineContentSha256);
          const remoteUnchanged =
            fresh.text === baselineText &&
            fresh.newline === snapshotNewline &&
            fresh.bom === snapshotBom &&
            fresh.originalBytes === baselineOriginalBytes &&
            shaMatches;

          if (remoteUnchanged) {
            const boundOk = updateTab(documentId, (doc) => {
              if (
                opGenByTabRef.current.get(documentId) !== prepGen ||
                doc.disconnected ||
                doc.editState !== 'savePreparation'
              ) {
                return doc;
              }
              return {
                ...doc,
                editDocumentId: fresh.id,
                retainedAuthority: freshAuthority,
                authorityExpired: false,
                staleRevision: false,
                baselineContentSha256: freshSha ?? baselineContentSha256,
                originalBytes: fresh.originalBytes,
                maxBytes: fresh.maxBytes,
              };
            });
            if (!boundOk) {
              fenceOrDiscardAbandonedAuthority(
                freshOwner,
                fresh.id,
                fresh.path,
                'staleCleanupRequired',
                freshAuthority,
              );
              return null;
            }
            authorityCommitted = true;
            try {
              const plan = await filesApi.planTextSave(owner, fresh.id, snapshotText);
              return applyPlanSuccess(plan, fresh.id, freshAuthority.authorityGeneration);
            } catch (retryPlanReason) {
              const retryErr = applicationError(retryPlanReason);
              return failNonExpiredPlan(
                retryErr,
                fresh.id,
                freshAuthority.authorityGeneration,
                retryErr.code === 'editorDocumentExpired',
              );
            }
          }

          // Case (b): Remote file changed remotely (content, newline, BOM, byte length, or SHA-256).
          // Route directly into ConflictRecoveryView with 100% of draft & Session History preserved.
          const recoveryId = `cr-${++nextRecoveryIdRef.current}`;
          const acquiredAt = new Date().toISOString();
          const mergeResult = computeThreeWayMerge({
            baseText: baselineText,
            localText: snapshotText,
            remoteText: fresh.text,
            baseEncoding: { newline: snapshotNewline, bom: snapshotBom },
            localEncoding: { newline: snapshotNewline, bom: snapshotBom },
            remoteEncoding: { newline: fresh.newline, bom: fresh.bom },
          });
          const resolvingState: ConflictRecoveryState = {
            recoveryId,
            documentId: currentAfterOpen.id,
            hostId: fresh.hostId,
            hostSessionId: fresh.hostSessionId,
            sftpSessionId: fresh.sftpSessionId,
            path: fresh.path,
            localBufferGeneration: snapshotGeneration,
            modelGeneration: peekRegisteredModelGeneration(documentId),
            originalBaselineText: baselineText,
            originalAuthorityDocumentId:
              currentAfterOpen.retainedAuthority?.documentId ?? expiredDocId ?? null,
            originalNewline: snapshotNewline,
            originalBom: snapshotBom,
            localDraftText: snapshotText,
            phase: 'resolving',
            remoteRevision: {
              authority: freshAuthority,
              text: fresh.text,
              originalBytes: fresh.originalBytes,
              newline: fresh.newline,
              bom: fresh.bom,
              maxBytes: fresh.maxBytes,
              contentSha256: freshSha,
              acquiredAt,
            },
            mergeResult,
            resolutionDraft: INITIAL_CONFLICT_RESOLUTION_DRAFT,
            failureKind: null,
            failureMessage: null,
            startedAt: acquiredAt,
          };
          const routedConflict = updateTab(documentId, (doc) => {
            if (
              opGenByTabRef.current.get(documentId) !== prepGen ||
              doc.disconnected ||
              doc.editState !== 'savePreparation' ||
              closeAdmissionFrozenRef.current
            ) {
              return doc;
            }
            return {
              ...doc,
              savePlan: null,
              editDocumentId: null,
              retainedAuthority: null,
              staleRevision: true,
              authorityExpired: false,
              editState: 'conflictDetected',
              lastSaveOutcome: 'conflict',
              conflictRecovery: resolvingState,
              editError:
                'The editor authority expired after inactivity and the remote file changed. Resolve the conflict below; your draft and session history were preserved.',
            };
          });
          if (!routedConflict) {
            fenceOrDiscardAbandonedAuthority(
              freshOwner,
              fresh.id,
              fresh.path,
              'staleCleanupRequired',
              freshAuthority,
            );
            return null;
          }
          authorityCommitted = true;
          if (snapshotText !== baselineText) {
            recordTabHistoryVersion({
              documentId: currentAfterOpen.id,
              hostId: currentAfterOpen.hostId,
              hostSessionId: currentAfterOpen.hostSessionId,
              sftpSessionId: currentAfterOpen.sftpSessionId,
              path: currentAfterOpen.path,
              provenance: 'localDraft',
              captureReason: 'preSaveDraft',
              text: snapshotText,
              newline: snapshotNewline,
              bom: snapshotBom,
              revisionDocumentId: resolvingState.originalAuthorityDocumentId,
              saveOpId: null,
              bufferGeneration: snapshotGeneration,
              modelRevision: snapshotModelRevision,
            });
          }
          return null;
        } catch (reacquireReason) {
          if (acquiredRemote && acquiredRemote.id && !authorityCommitted) {
            const acquiredOwner: SessionOwnerTuple = {
              hostId: acquiredRemote.hostId,
              hostSessionId: acquiredRemote.hostSessionId,
              id: acquiredRemote.sftpSessionId,
            };
            fenceOrDiscardAbandonedAuthority(
              acquiredOwner,
              acquiredRemote.id,
              acquiredRemote.path,
              'staleCleanupRequired',
            );
          }
          const reacquireErr = applicationError(reacquireReason);
          updateTab(documentId, (doc) => {
            if (
              opGenByTabRef.current.get(documentId) !== prepGen ||
              doc.disconnected ||
              doc.editState !== 'savePreparation'
            ) {
              return doc;
            }
            const preservedAuthority: EditorAuthorityHandle | null = doc.retainedAuthority
              ? {
                  ...doc.retainedAuthority,
                  usable: false,
                  ownershipState: 'staleCleanupRequired',
                }
              : expiredDocId
                ? {
                    documentId: expiredDocId,
                    session: owner,
                    path: doc.path,
                    authorityGeneration: expectedAuthGen ?? -1,
                    usable: false,
                    ownershipState: 'staleCleanupRequired',
                  }
                : null;
            return {
              ...doc,
              savePlan: null,
              staleRevision: true,
              authorityExpired: true,
              editDocumentId: null,
              retainedAuthority: preservedAuthority,
              editState: 'saveFailed',
              lastSaveOutcome: 'failed',
              editError: `Editor document authority expired and the remote file could not be re-verified (${reacquireErr.message}). Your unsaved draft and session history are preserved.`,
            };
          });
          return null;
        }
      };

      try {
        if (!editDocumentId) {
          return await reacquireAfterExpiredAuthority(null);
        }
        try {
          const plan = await filesApi.planTextSave(owner, editDocumentId, snapshotText);
          return applyPlanSuccess(plan, editDocumentId, expectedAuthGen);
        } catch (reason) {
          const err = applicationError(reason);
          if (err.code === 'editorDocumentExpired') {
            return await reacquireAfterExpiredAuthority(editDocumentId);
          }
          return failNonExpiredPlan(err, null, expectedAuthGen, false);
        }
      } finally {
        activePrepareSaveByTabRef.current.delete(documentId);
      }
    },
    [
      allocateAuthority,
      bumpTabGen,
      fenceOrDiscardAbandonedAuthority,
      findBlockingUnreleasedAuthority,
      findConflictingMutationProtection,
      hasOtherLiveAuthorityForDestination,
      hasPendingRecoveryForDestination,
      hasUnresolvedMutationFence,
      isSessionLive,
      recordTabHistoryVersion,
      updateTab,
    ],
  );

  const cancelSavePreparation = useCallback(
    async (documentId: string): Promise<boolean> => {
      const target = documentsRef.current.find((doc) => doc.id === documentId);
      if (!target || target.disconnected || target.editState !== 'savePreparation') {
        return false;
      }

      const pendingPlan = target.savePlan;
      const expectedAuthGen = target.retainedAuthority?.authorityGeneration ?? null;
      const expectedEditDocId = target.retainedAuthority?.documentId ?? target.editDocumentId;
      const cancelGen = bumpTabGen(documentId);
      updateTab(documentId, (doc) => ({
        ...doc,
        savePlan: null,
        editState: 'cancellingSave',
        editError: null,
      }));

      let released = true;
      if (pendingPlan) {
        const planMatchesOwner = sameSessionTuple(target, {
          hostId: pendingPlan.session.hostId,
          hostSessionId: pendingPlan.session.hostSessionId,
          sftpSessionId: pendingPlan.session.id,
        });
        if (!planMatchesOwner) {
          released = false;
        } else {
          try {
            released = await filesApi.discardEditorPlan(pendingPlan.session, pendingPlan.plan.id);
          } catch {
            released = false;
          }
        }
      }
      updateTab(documentId, (doc) => {
        if (
          doc.editState !== 'cancellingSave' ||
          opGenByTabRef.current.get(documentId) !== cancelGen ||
          doc.disconnected ||
          (doc.retainedAuthority?.authorityGeneration ?? null) !== expectedAuthGen ||
          (doc.retainedAuthority?.documentId ?? doc.editDocumentId) !== expectedEditDocId
        ) {
          return doc;
        }
        if (!released) {
          const preservedAuthority: EditorAuthorityHandle | null = doc.retainedAuthority
            ? {
                ...doc.retainedAuthority,
                usable: false,
                ownershipState: 'staleCleanupRequired',
              }
            : expectedEditDocId
              ? {
                  documentId: expectedEditDocId,
                  session: tabSession(doc),
                  path: doc.path,
                  authorityGeneration: expectedAuthGen ?? -1,
                  usable: false,
                  ownershipState: 'staleCleanupRequired',
                }
              : null;
          return {
            ...doc,
            savePlan: null,
            staleRevision: true,
            editDocumentId: null,
            retainedAuthority: preservedAuthority,
            editState: 'conflictDetected',
            editError:
              'Pending save plan expired or was consumed; reload the remote file before saving.',
          };
        }
        return {
          ...doc,
          savePlan: null,
          editState: doc.dirty ? 'editableModified' : 'editableClean',
          editError: null,
        };
      });
      return released;
    },
    [bumpTabGen, updateTab],
  );

  const executeSave = useCallback(
    async (documentId: string, session: SftpSessionInfo): Promise<TransferJob | null> => {
      if (closeAdmissionFrozenRef.current) return null;
      const target = documentsRef.current.find((doc) => doc.id === documentId);
      const pending = target?.savePlan ?? null;
      if (
        !target ||
        !pending ||
        target.disconnected ||
        target.refreshPending ||
        target.reloadPending ||
        target.activeSaveOpId !== null ||
        target.editState !== 'savePreparation' ||
        activeSaveAttemptByTabRef.current.has(documentId) ||
        activeRefreshByTabRef.current.has(documentId) ||
        activeReloadByTabRef.current.has(documentId)
      ) {
        return null;
      }

      if (
        !sameSessionTuple(target, {
          hostId: session.hostId,
          hostSessionId: session.hostSessionId,
          sftpSessionId: session.id,
        }) ||
        pending.session.id !== session.id ||
        pending.session.hostSessionId !== session.hostSessionId ||
        !isSessionLive(session) ||
        target.bufferGeneration !== pending.bufferGeneration ||
        target.draftText !== pending.snapshotText
      ) {
        bestEffortDiscardPlan(pending.session, pending.plan.id);
        updateTab(documentId, (doc) => ({
          ...doc,
          savePlan: null,
          editState: doc.disconnected
            ? 'disconnected'
            : doc.dirty
              ? 'editableModified'
              : 'editableClean',
          editError:
            'The approved save snapshot no longer matches the current buffer or session. Prepare save again.',
        }));
        return null;
      }

      const conflictingMutationBeforeExecute = findConflictingMutationProtection(session, target.path);
      if (conflictingMutationBeforeExecute) {
        bestEffortDiscardPlan(pending.session, pending.plan.id);
        updateTab(documentId, (doc) => ({
          ...doc,
          savePlan: null,
          editState: doc.disconnected
            ? 'disconnected'
            : doc.dirty
              ? 'editableModified'
              : 'editableClean',
          editError: formatMutationProtectionReason(
            conflictingMutationBeforeExecute,
            'save',
            target.path,
          ),
        }));
        return null;
      }

      const saveOpId = ++nextSaveOpIdRef.current;
      const capacityBeforeExecute = acquireMutationCapacity(
        session.hostId,
        1,
        'monacoSave',
        `monaco:${saveOpId}`,
      );
      if (!capacityBeforeExecute.ok) {
        bestEffortDiscardPlan(pending.session, pending.plan.id);
        updateTab(documentId, (doc) => ({
          ...doc,
          savePlan: null,
          editState: doc.disconnected
            ? 'disconnected'
            : doc.dirty
              ? 'editableModified'
              : 'editableClean',
          editError: capacityBeforeExecute.reason,
        }));
        return null;
      }

      const owner = ownerTuple(session);
      const prevEditDocumentId = target.editDocumentId;
      const prevAuthority: EditorAuthorityHandle | null =
        target.retainedAuthority ??
        (prevEditDocumentId
          ? {
              documentId: prevEditDocumentId,
              session: owner,
              path: target.path,
              authorityGeneration: -1,
              usable: true,
              ownershipState: 'active',
            }
          : null);

      const attempt: SaveAttemptRecord = {
        saveOpId,
        tabId: documentId,
        session: owner,
        path: target.path,
        authority: prevAuthority,
        planId: pending.plan.id,
        snapshotText: pending.snapshotText,
        snapshotGeneration: pending.bufferGeneration,
        jobId: null,
        expectedDestinationDisplay: canonicalDisplayPath(target.path),
        phase: 'executing',
        outcome: 'pending',
        consecutivePollErrors: 0,
        missingJobPolls: 0,
        lastPollSeq: pollSeqRef.current,
        capacityTokenId: capacityBeforeExecute.tokenId,
      };
      activeSaveAttemptByTabRef.current.set(documentId, attempt);
      bumpTabGen(documentId);

      // Establish fresh operation context without disturbing confirmed baselineText/lastSavedAt.
      updateTab(documentId, (doc) => ({
        ...doc,
        editState: 'saving',
        activeSaveOpId: saveOpId,
        activeTransferJobId: null,
        savePlan: null,
        lastSaveOutcome: 'none',
        editError: null,
      }));

      try {
        const jobs = await filesApi.execute(owner, pending.plan.id);
        const job = jobs[0];

        if (
          attempt.phase !== 'executing' ||
          activeSaveAttemptByTabRef.current.get(documentId)?.saveOpId !== saveOpId
        ) {
          return null;
        }

        if (jobs.length !== 1 || !job) {
          const ambiguousAuthority: EditorAuthorityHandle | null = prevAuthority
            ? {
                ...prevAuthority,
                usable: false,
                ownershipState: 'executionAmbiguous',
              }
            : null;
          await settleSaveAttempt(attempt, 'outcomeUnknown', {
            errorMessage:
              'Save execution returned an unexpected transfer status. Reload or verify remote content.',
            retainedAuthorityOverride: ambiguousAuthority,
          });
          return null;
        }

        // FilePlanStore::consume permanently consumed the document authority when queuing this job.
        attempt.jobId = job.id;
        attempt.expectedDestinationDisplay = job.destinationDisplay;
        attempt.phase = 'transferring';
        updateTab(documentId, (doc) => {
          if (doc.activeSaveOpId !== saveOpId) return doc;
          return {
            ...doc,
            activeTransferJobId: job.id,
            editDocumentId: null,
            retainedAuthority: null,
          };
        });

        if (
          job.state === 'completed' ||
          job.state === 'failed' ||
          job.state === 'cancelled' ||
          job.state === 'outcomeUnknown'
        ) {
          await settleTransferJobRecord(attempt, job);
        }
        return job;
      } catch (reason) {
        if (
          attempt.phase !== 'executing' ||
          activeSaveAttemptByTabRef.current.get(documentId)?.saveOpId !== saveOpId
        ) {
          return null;
        }
        const classification = classifyExecuteRejection(reason);
        const preservedAuthority: EditorAuthorityHandle | null = prevAuthority
          ? {
              ...prevAuthority,
              usable: false,
              ownershipState: classification.ownershipState,
            }
          : null;
        await settleSaveAttempt(attempt, classification.outcome, {
          errorCode: applicationError(reason).code,
          errorMessage: classification.message,
          retainedAuthorityOverride: preservedAuthority,
        });
        return null;
      }
    },
    [
      acquireMutationCapacity,
      bumpTabGen,
      findConflictingMutationProtection,
      isSessionLive,
      settleSaveAttempt,
      settleTransferJobRecord,
      updateTab,
    ],
  );

  const reloadDocument = useCallback(
    async (
      documentId: string,
      session: SftpSessionInfo,
      options?: { allowDirtyDiscard?: boolean },
    ): Promise<ReadOnlyDocumentTab | null> => {
      if (closeAdmissionFrozenRef.current) return null;
      const target = documentsRef.current.find((doc) => doc.id === documentId);
      if (!target) return null;
      if (
        target.editState === 'savePreparation' ||
        target.savePlan !== null
      ) {
        updateTab(documentId, (doc) => ({
          ...doc,
          editError: 'Cancel save preparation or complete saving before reloading this document.',
        }));
        return null;
      }
      if (
        target.refreshPending ||
        target.reloadPending ||
        target.activeSaveOpId !== null ||
        activeSaveAttemptByTabRef.current.has(documentId) ||
        activeRefreshByTabRef.current.has(documentId) ||
        activeReloadByTabRef.current.has(documentId) ||
        activeRecoveryByTabRef.current.has(documentId) ||
        target.conflictRecovery?.phase === 'acquiringRemote' ||
        target.conflictRecovery?.phase === 'cancelling' ||
        target.editState === 'saving' ||
        target.editState === 'cancellingSave' ||
        target.editState === 'openingForEdit' ||
        target.editState === 'reloading'
      ) {
        return null;
      }
      if (target.dirty && !options?.allowDirtyDiscard) {
        updateTab(documentId, (doc) => ({
          ...doc,
          editError:
            'This document has unsaved edits. Save or explicitly confirm discarding changes before reloading.',
        }));
        return null;
      }
      if (!isSessionLive(session)) {
        updateTab(documentId, (doc) => ({
          ...doc,
          editError: 'Cannot reload because the SFTP session is no longer connected.',
        }));
        return null;
      }
      const conflictingMutationBeforeReload = findActiveFileMutationConflict(session, target.path);
      if (conflictingMutationBeforeReload) {
        updateTab(documentId, (doc) => ({
          ...doc,
          editError: `Cannot reload "${canonicalDisplayPath(target.path)}": a ${conflictingMutationBeforeReload.operation} operation is in progress on "${canonicalDisplayPath(conflictingMutationBeforeReload.sourcePath)}".`,
        }));
        return null;
      }

      const owner = ownerTuple(session);
      const currentTabOwner = tabSession(target);
      if (
        target.dirty &&
        options?.allowDirtyDiscard &&
        !target.disconnected &&
        sameSessionOwnerTuple(currentTabOwner, owner) &&
        isSessionLive(currentTabOwner)
      ) {
        recordTabHistoryVersion({
          documentId: target.id,
          hostId: target.hostId,
          hostSessionId: target.hostSessionId,
          sftpSessionId: target.sftpSessionId,
          path: target.path,
          provenance: 'localDraft',
          captureReason: 'preReloadCheckpoint',
          text: target.draftText,
          newline: target.newline,
          bom: target.bom,
          revisionDocumentId: target.editDocumentId,
          saveOpId: null,
          bufferGeneration: target.bufferGeneration,
          modelRevision: target.modelRevision,
        });
      }

      const reloadDestKey = mutationDestinationKey(
        owner.hostId,
        owner.hostSessionId,
        owner.id,
        target.path,
      );
      const destinationMutationFenced =
        unresolvedMutationFencesRef.current.has(reloadDestKey) ||
        hasUnresolvedMutationFence(owner, target.path) ||
        findApplicableRetainedProtection(owner.hostId, target.path) !== null;
      const isEditableReload =
        !destinationMutationFenced &&
        (target.editable ||
          target.editDocumentId !== null ||
          target.retainedAuthority !== null ||
          target.editState === 'conflictDetected' ||
          target.editState === 'outcomeUnknown' ||
          target.editState === 'saveFailed' ||
          target.editState === 'saveConfirmed' ||
          target.lastSaveOutcome !== 'none');
      const existingSlotAlreadyReserved =
        !target.disconnected &&
        (target.editable ||
          target.editDocumentId !== null ||
          target.retainedAuthority !== null ||
          target.editState === 'outcomeUnknown');
      if (isEditableReload && !existingSlotAlreadyReserved && isFenceBudgetExhausted()) {
        updateTab(documentId, (doc) => ({
          ...doc,
          editError: `Cannot reopen editable authority while ${MAX_UNRESOLVED_AUTHORITY_FENCES} authority slots are already in use.`,
        }));
        return null;
      }

      const reloadGen = bumpTabGen(documentId);
      const reloadOp: ReloadOperationRecord = {
        reloadOpId: ++nextReloadOpIdRef.current,
        tabId: documentId,
        session: owner,
        path: target.path,
        superseded: false,
      };
      activeReloadByTabRef.current.set(documentId, reloadOp);
      const fallbackRestoreState = (doc: ReadOnlyDocumentTab): DocumentEditState =>
        doc.disconnected
          ? 'disconnected'
          : doc.lastSaveOutcome === 'outcomeUnknown'
            ? 'outcomeUnknown'
            : !doc.editable
              ? 'readOnly'
              : doc.dirty
                ? 'editableModified'
                : 'editableClean';

      updateTab(documentId, (doc) => ({
        ...doc,
        reloadPending: true,
        editState: 'reloading',
        editError: null,
      }));

      const releaseReloadRecord = () => {
        const currentRec = activeReloadByTabRef.current.get(documentId);
        if (currentRec?.reloadOpId === reloadOp.reloadOpId) {
          activeReloadByTabRef.current.delete(documentId);
        }
      };

      const authorityToDiscard = effectiveTabAuthority(target);
      if (authorityToDiscard && isSessionLive(authorityToDiscard.session)) {
        try {
          await filesApi.discardTextDocument(
            authorityToDiscard.session,
            authorityToDiscard.documentId,
          );
          removeFenceIfExactGeneration(
            authorityFenceKey(authorityToDiscard),
            authorityToDiscard.authorityGeneration,
          );
          updateTab(documentId, (doc) => {
            if (opGenByTabRef.current.get(documentId) !== reloadGen) return doc;
            if (
              doc.retainedAuthority &&
              doc.retainedAuthority.documentId !== authorityToDiscard.documentId
            ) {
              return doc;
            }
            return {
              ...doc,
              savePlan: null,
              editDocumentId: null,
              retainedAuthority: null,
              conflictRecovery: null,
            };
          });
        } catch (reason) {
          releaseReloadRecord();
          const message = applicationError(reason).message;
          const fencedAuth: EditorAuthorityHandle = {
            ...authorityToDiscard,
            usable: false,
            ownershipState:
              authorityToDiscard.ownershipState === 'executionAmbiguous'
                ? 'executionAmbiguous'
                : 'staleCleanupRequired',
          };
          if (fencedAuth.authorityGeneration > 0) {
            recordAuthorityFence(fencedAuth, false);
          }
          if (mountedRef.current) {
            setProtectedWorkVersion((version) => version + 1);
          }
          updateTab(documentId, (doc) =>
            opGenByTabRef.current.get(documentId) === reloadGen
              ? {
                  ...doc,
                  reloadPending: false,
                  staleRevision: true,
                  editDocumentId: null,
                  conflictRecovery: null,
                  editState: doc.disconnected
                    ? 'disconnected'
                    : authorityToDiscard.ownershipState === 'executionAmbiguous'
                      ? 'outcomeUnknown'
                      : 'conflictDetected',
                  retainedAuthority: fencedAuth,
                  editError: `Could not release active editor authority (${message}). Retry reload or disconnect the session.`,
                }
              : doc,
          );
          return null;
        }
      }

      const afterDiscardTab = documentsRef.current.find((doc) => doc.id === documentId);
      const conflictingMutationAfterDiscard = findActiveFileMutationConflict(owner, target.path);
      if (
        !mountedRef.current ||
        reloadOp.superseded ||
        !afterDiscardTab ||
        opGenByTabRef.current.get(documentId) !== reloadGen ||
        !isSessionLive(session) ||
        conflictingMutationAfterDiscard !== null
      ) {
        releaseReloadRecord();
        if (mountedRef.current && afterDiscardTab && opGenByTabRef.current.get(documentId) === reloadGen) {
          updateTab(documentId, (doc) => ({
            ...doc,
            reloadPending: false,
            editState: fallbackRestoreState(doc),
            ...(conflictingMutationAfterDiscard
              ? {
                  editError: `Cannot reload "${canonicalDisplayPath(target.path)}": a ${conflictingMutationAfterDiscard.operation} operation is in progress on "${canonicalDisplayPath(conflictingMutationAfterDiscard.sourcePath)}".`,
                }
              : {}),
          }));
        }
        return null;
      }

      const fencedAfterDiscard =
        unresolvedMutationFencesRef.current.has(reloadDestKey) ||
        hasUnresolvedMutationFence(owner, target.path) ||
        findApplicableRetainedProtection(owner.hostId, target.path) !== null;

      if (isEditableReload && !fencedAfterDiscard) {
        try {
          const fresh = await filesApi.openText(owner, target.path);
          releaseReloadRecord();
          const freshOwner: SessionOwnerTuple = {
            hostId: fresh.hostId,
            hostSessionId: fresh.hostSessionId,
            id: fresh.sftpSessionId,
          };
          const currentAfterAwait = documentsRef.current.find((doc) => doc.id === documentId);
          const conflictingMutationAfterOpen = findConflictingMutationProtection(owner, target.path);
          if (
            !mountedRef.current ||
            reloadOp.superseded ||
            !currentAfterAwait ||
            opGenByTabRef.current.get(documentId) !== reloadGen ||
            !isSessionLive(owner) ||
            fresh.hostId !== owner.hostId ||
            fresh.hostSessionId !== owner.hostSessionId ||
            fresh.sftpSessionId !== owner.id ||
            fresh.path !== target.path ||
            conflictingMutationAfterOpen !== null
          ) {
            fenceOrDiscardAbandonedAuthority(
              freshOwner,
              fresh.id,
              fresh.path,
              'staleCleanupRequired',
            );
            if (conflictingMutationAfterOpen && mountedRef.current && currentAfterAwait && opGenByTabRef.current.get(documentId) === reloadGen) {
              updateTab(documentId, (doc) => ({
                ...doc,
                reloadPending: false,
                editState: fallbackRestoreState(doc),
                editError: formatMutationProtectionReason(
                  conflictingMutationAfterOpen,
                  'reload',
                  target.path,
                ),
              }));
            }
            return null;
          }
          const freshAuthority = allocateAuthority(fresh.id, freshOwner, fresh.path);
          const nextDocs = documentsRef.current.map((doc): ReadOnlyDocumentTab => {
            if (doc.id !== documentId) return doc;
            return {
              ...doc,
              hostId: fresh.hostId,
              hostSessionId: fresh.hostSessionId,
              sftpSessionId: fresh.sftpSessionId,
              disconnected: false,
              text: fresh.text,
              baselineText: fresh.text,
              draftText: fresh.text,
              originalBytes: fresh.originalBytes,
              newline: fresh.newline,
              bom: fresh.bom,
              maxBytes: fresh.maxBytes,
              baselineContentSha256: fresh.contentSha256 ?? null,
              editable: true,
              editState: 'editableClean',
              lastSaveOutcome: 'none',
              activeSaveOpId: null,
              refreshPending: false,
              reloadPending: false,
              editDocumentId: fresh.id,
              retainedAuthority: freshAuthority,
              conflictRecovery: null,
              dirty: false,
              bufferGeneration: doc.bufferGeneration + 1,
              modelRevision: doc.modelRevision + 1,
              savePlan: null,
              activeTransferJobId: null,
              staleRevision: false,
              authorityExpired: false,
              editError: null,
              canUndo: false,
              canRedo: false,
            };
          });
          commitDocuments(nextDocs);
          const committedReloaded = nextDocs.find((doc) => doc.id === documentId) ?? null;
          if (committedReloaded) {
            recordTabHistoryVersion(
              {
                documentId: committedReloaded.id,
                hostId: committedReloaded.hostId,
                hostSessionId: committedReloaded.hostSessionId,
                sftpSessionId: committedReloaded.sftpSessionId,
                path: committedReloaded.path,
                provenance: 'confirmedRemote',
                captureReason: 'reloadConfirmed',
                text: fresh.text,
                newline: fresh.newline,
                bom: fresh.bom,
                revisionDocumentId: fresh.id,
                saveOpId: null,
                bufferGeneration: committedReloaded.bufferGeneration,
                modelRevision: committedReloaded.modelRevision,
              },
              nextDocs,
            );
          }
          return committedReloaded;
        } catch (reason) {
          releaseReloadRecord();
          updateTab(documentId, (doc) =>
            opGenByTabRef.current.get(documentId) === reloadGen
              ? {
                  ...doc,
                  reloadPending: false,
                  savePlan: null,
                  editDocumentId: null,
                  staleRevision: true,
                  authorityExpired: false,
                  editState: fallbackRestoreState({ ...doc, dirty: doc.draftText !== doc.baselineText }),
                  editError: applicationError(reason).message,
                }
              : doc,
          );
          return null;
        }
      }

      // Clean read-only reload path.
      const requestId = nextRequestId();
      try {
        const freshRo = await filesApi.openReadOnly(owner, requestId, target.path);
        releaseReloadRecord();
        const currentAfterRo = documentsRef.current.find((doc) => doc.id === documentId);
        if (
          !mountedRef.current ||
          reloadOp.superseded ||
          !currentAfterRo ||
          opGenByTabRef.current.get(documentId) !== reloadGen ||
          !isSessionLive(owner) ||
          freshRo.hostId !== owner.hostId ||
          freshRo.hostSessionId !== owner.hostSessionId ||
          freshRo.sftpSessionId !== owner.id ||
          freshRo.path !== target.path
        ) {
          return null;
        }
        const stillFenced =
          unresolvedMutationFencesRef.current.has(reloadDestKey) ||
          hasUnresolvedMutationFence(owner, target.path) ||
          findApplicableRetainedProtection(owner.hostId, target.path) !== null;
        const nextDocs = documentsRef.current.map((doc): ReadOnlyDocumentTab => {
          if (doc.id !== documentId) return doc;
          return {
            ...doc,
            hostId: freshRo.hostId,
            hostSessionId: freshRo.hostSessionId,
            sftpSessionId: freshRo.sftpSessionId,
            disconnected: false,
            text: freshRo.text,
            baselineText: freshRo.text,
            draftText: freshRo.text,
            originalBytes: freshRo.originalBytes,
            newline: freshRo.newline,
            bom: freshRo.bom,
            maxBytes: freshRo.maxBytes,
            baselineContentSha256: null,
            modifiedAt: freshRo.modifiedAt,
            permissions: freshRo.permissions,
            editable: false,
            editDocumentId: null,
            retainedAuthority: null,
            savePlan: null,
            activeSaveOpId: null,
            activeTransferJobId: null,
            editState: stillFenced ? 'outcomeUnknown' : 'readOnly',
            reloadPending: false,
            lastSaveOutcome: stillFenced ? 'outcomeUnknown' : 'none',
            staleRevision: stillFenced,
            dirty: false,
            bufferGeneration: doc.bufferGeneration + 1,
            modelRevision: doc.modelRevision + 1,
            editError: stillFenced
              ? 'Reloaded remote file for read-only inspection. Write access remains locked while the previous save outcome is unresolved.'
              : null,
          };
        });
        commitDocuments(nextDocs);
        const committedRo = nextDocs.find((doc) => doc.id === documentId) ?? null;
        if (committedRo) {
          recordTabHistoryVersion(
            {
              documentId: committedRo.id,
              hostId: committedRo.hostId,
              hostSessionId: committedRo.hostSessionId,
              sftpSessionId: committedRo.sftpSessionId,
              path: committedRo.path,
              provenance: 'confirmedRemote',
              captureReason: 'reloadConfirmed',
              text: freshRo.text,
              newline: freshRo.newline,
              bom: freshRo.bom,
              revisionDocumentId: freshRo.id,
              saveOpId: null,
              bufferGeneration: committedRo.bufferGeneration,
              modelRevision: committedRo.modelRevision,
            },
            nextDocs,
          );
        }
        return committedRo;
      } catch (reason) {
        releaseReloadRecord();
        const stillFenced =
          unresolvedMutationFencesRef.current.has(reloadDestKey) ||
          hasUnresolvedMutationFence(owner, target.path) ||
          findApplicableRetainedProtection(owner.hostId, target.path) !== null;
        updateTab(documentId, (doc) =>
          opGenByTabRef.current.get(documentId) === reloadGen
            ? {
                ...doc,
                reloadPending: false,
                editState: stillFenced
                  ? 'outcomeUnknown'
                  : doc.disconnected
                    ? 'disconnected'
                    : 'readOnly',
                editError: applicationError(reason).message,
              }
            : doc,
        );
        return null;
      }
    },
    [
      allocateAuthority,
      bumpTabGen,
      commitDocuments,
      fenceOrDiscardAbandonedAuthority,
      findActiveFileMutationConflict,
      findApplicableRetainedProtection,
      findConflictingMutationProtection,
      hasUnresolvedMutationFence,
      isFenceBudgetExhausted,
      isSessionLive,
      recordAuthorityFence,
      recordTabHistoryVersion,
      removeFenceIfExactGeneration,
      updateTab,
    ],
  );

  const discardChanges = useCallback(
    async (documentId: string): Promise<boolean> => {
      if (closeAdmissionFrozenRef.current) return false;
      const target = documentsRef.current.find((doc) => doc.id === documentId);
      if (!target) {
        return false;
      }
      if (
        target.editState === 'savePreparation' ||
        target.savePlan !== null
      ) {
        updateTab(documentId, (doc) => ({
          ...doc,
          editError: 'Cancel save preparation or complete saving before discarding changes.',
        }));
        return false;
      }
      if (
        target.refreshPending ||
        target.reloadPending ||
        target.activeSaveOpId !== null ||
        activeSaveAttemptByTabRef.current.has(documentId) ||
        activeRefreshByTabRef.current.has(documentId) ||
        activeReloadByTabRef.current.has(documentId) ||
        activeRecoveryByTabRef.current.has(documentId) ||
        target.conflictRecovery?.phase === 'acquiringRemote' ||
        target.conflictRecovery?.phase === 'cancelling' ||
        target.editState === 'saving' ||
        target.editState === 'cancellingSave' ||
        target.editState === 'openingForEdit' ||
        target.editState === 'reloading'
      ) {
        return false;
      }
      const recoveryAuthToDiscard = target.conflictRecovery?.remoteRevision?.authority ?? null;
      if (
        recoveryAuthToDiscard &&
        recoveryAuthToDiscard.documentId !== target.retainedAuthority?.documentId
      ) {
        fenceOrDiscardAbandonedAuthority(
          recoveryAuthToDiscard.session,
          recoveryAuthToDiscard.documentId,
          recoveryAuthToDiscard.path,
          recoveryAuthToDiscard.ownershipState === 'executionAmbiguous'
            ? 'executionAmbiguous'
            : 'staleCleanupRequired',
          recoveryAuthToDiscard,
        );
      }
      const currentTabOwner = tabSession(target);
      if (
        target.dirty &&
        target.draftText !== target.baselineText &&
        !target.disconnected &&
        isSessionLive(currentTabOwner)
      ) {
        recordTabHistoryVersion({
          documentId: target.id,
          hostId: target.hostId,
          hostSessionId: target.hostSessionId,
          sftpSessionId: target.sftpSessionId,
          path: target.path,
          provenance: 'localDraft',
          captureReason: 'preDiscardCheckpoint',
          text: target.draftText,
          newline: target.newline,
          bom: target.bom,
          revisionDocumentId: target.editDocumentId,
          saveOpId: null,
          bufferGeneration: target.bufferGeneration,
          modelRevision: target.modelRevision,
        });
      }
      return updateTab(documentId, (doc) => {
        const restoredState: DocumentEditState =
          doc.editState === 'outcomeUnknown' || doc.lastSaveOutcome === 'outcomeUnknown'
            ? 'outcomeUnknown'
            : doc.disconnected
              ? 'disconnected'
              : !doc.editable
                ? 'readOnly'
                : doc.staleRevision
                  ? 'conflictDetected'
                  : 'editableClean';
        return {
          ...doc,
          draftText: doc.baselineText,
          dirty: false,
          bufferGeneration: doc.bufferGeneration + 1,
          modelRevision: doc.modelRevision + 1,
          savePlan: null,
          editDocumentId: doc.editDocumentId,
          retainedAuthority: doc.retainedAuthority,
          conflictRecovery: null,
          staleRevision: doc.staleRevision,
          editState: restoredState,
          editError: null,
          canUndo: false,
          canRedo: false,
        };
      });
    },
    [fenceOrDiscardAbandonedAuthority, isSessionLive, recordTabHistoryVersion, updateTab],
  );

  const restoreHistoryVersion = useCallback(
    (
      documentId: string,
      versionId: string,
      options?: RestoreHistoryVersionOptions,
    ): RestoreHistoryResult => {
      const fail = (
        reason: string,
        partialMutation = false,
      ): RestoreHistoryResult => ({
        ok: false,
        reason,
        saveLimitWarning: null,
        dirtyDraftCheckpointCreated: false,
        compactedUndoHistory: false,
        partialMutation,
      });

      if (restoringDocumentsRef.current.has(documentId)) {
        return fail('Historical restoration is already in progress for this document.');
      }
      restoringDocumentsRef.current.add(documentId);
      try {
        if (closeAdmissionFrozenRef.current) {
          return fail('Application closing is in progress; history restoration is blocked.');
        }

        const target = documentsRef.current.find((doc) => doc.id === documentId);
        if (!target) {
          return fail('Cannot restore history because the target document is no longer open.');
        }
        if (!target.editable || target.disconnected || target.editState === 'disconnected') {
          return fail('Cannot restore history while the document is disconnected or read-only.');
        }
        if (
          target.savePlan !== null ||
          target.activeSaveOpId !== null ||
          target.refreshPending ||
          target.reloadPending ||
          activeSaveAttemptByTabRef.current.has(documentId) ||
          activeRefreshByTabRef.current.has(documentId) ||
          activeReloadByTabRef.current.has(documentId) ||
          activeRecoveryByTabRef.current.has(documentId) ||
          target.conflictRecovery?.phase === 'acquiringRemote' ||
          target.conflictRecovery?.phase === 'cancelling' ||
          target.editState === 'openingForEdit' ||
          target.editState === 'savePreparation' ||
          target.editState === 'cancellingSave' ||
          target.editState === 'saving' ||
          target.editState === 'reloading'
        ) {
          return fail('Wait for the active save or reload operation to settle before restoring history.');
        }
        const owner = tabSession(target);
        if (
          target.editState === 'outcomeUnknown' ||
          target.lastSaveOutcome === 'outcomeUnknown' ||
          hasUnresolvedMutationFence(owner, target.path)
        ) {
          return fail(
            'Cannot restore history while a previous remote save outcome is unresolved. Reload the remote file first.',
          );
        }
        if (
          !isSessionLive(owner) ||
          (options?.expectedHostSessionId !== undefined &&
            options.expectedHostSessionId !== null &&
            target.hostSessionId !== options.expectedHostSessionId) ||
          (options?.expectedSftpSessionId !== undefined &&
            options.expectedSftpSessionId !== null &&
            target.sftpSessionId !== options.expectedSftpSessionId)
        ) {
          return fail('Cannot restore history because the SFTP session is no longer active or matching.');
        }
        if (
          options?.expectedBufferGeneration !== undefined &&
          options.expectedBufferGeneration !== null &&
          target.bufferGeneration !== options.expectedBufferGeneration
        ) {
          return fail('Document buffer changed before history restoration could be applied.');
        }
        if (
          options?.expectedModelGeneration !== undefined &&
          options.expectedModelGeneration !== null
        ) {
          const liveModelGeneration = peekRegisteredModelGeneration(documentId);
          if (liveModelGeneration !== options.expectedModelGeneration) {
            return fail('Editor model generation is stale; reopen history before restoring.');
          }
        }

        const version = historyStoreRef.current.getVersion(documentId, versionId, {
          hostId: target.hostId,
          hostSessionId: target.hostSessionId,
          sftpSessionId: target.sftpSessionId,
          path: target.path,
        });
        if (!version) {
          return fail('Selected historical version is no longer available in this session.');
        }
        if (
          version.documentId !== target.id ||
          version.hostId !== target.hostId ||
          version.hostSessionId !== target.hostSessionId ||
          version.sftpSessionId !== target.sftpSessionId ||
          version.path !== target.path
        ) {
          return fail('Historical version does not belong to the active document session.');
        }

        const validation = validateEditableText(version.text, target.newline, target.bom);
        if (!validation.canHoldLocally) {
          return fail(
            validation.reason ?? 'Historical version exceeds the local editor buffer safety ceiling.',
          );
        }

        const saveLimitWarning = !validation.canSave
          ? validation.reason ??
            'Restored locally within the 1.5 MiB buffer ceiling, but exceeds the 1 MiB safe-save remote payload limit and cannot be saved remotely.'
          : null;

        // Capture immutable pre-restore snapshot values BEFORE model mutation; publish checkpoint
        // ONLY after model restoration and coordinator state commit both succeed atomically.
        const preDraftText = target.draftText;
        const preDirty = target.dirty;
        const preNewline = target.newline;
        const preBom = target.bom;
        const preBufferGeneration = target.bufferGeneration;
        const preModelRevision = target.modelRevision;
        const preEditDocId = target.editDocumentId;
        const preDraftValid = validateEditableText(preDraftText, preNewline, preBom).canHoldLocally;

        let modelResult: ModelRestorerResult | null = null;
        if (registeredModelRestorer) {
          try {
            modelResult = registeredModelRestorer(
              documentId,
              version.text,
              options?.expectedModelGeneration ?? undefined,
              target.newline,
              target.bom,
            );
          } catch {
            return fail('Editor model threw an error while applying historical restoration.', false);
          }
          if (!modelResult.ok || modelResult.staleGeneration) {
            const partialMutation = modelResult.partialMutation === true;
            if (partialMutation) {
              const postFail = documentsRef.current.find((doc) => doc.id === documentId);
              if (
                postFail &&
                !postFail.disconnected &&
                postFail.bufferGeneration === preBufferGeneration &&
                postFail.modelRevision === preModelRevision &&
                sameSessionOwnerTuple(tabSession(postFail), owner)
              ) {
                const reconciledText =
                  typeof modelResult.recoveredTextLf === 'string'
                    ? modelResult.recoveredTextLf
                    : postFail.draftText;
                updateTab(documentId, (doc) => ({
                  ...doc,
                  draftText: reconciledText,
                  dirty: reconciledText !== doc.baselineText,
                  bufferGeneration: doc.bufferGeneration + 1,
                  savePlan: null,
                  canUndo: modelResult!.canUndo,
                  canRedo: modelResult!.canRedo,
                  editError:
                    'Partial editor mutation occurred during failed historical restore; buffer was reconciled without committing history.',
                }));
              }
            }
            return fail(
              modelResult.staleGeneration
                ? 'Editor model generation is stale; restoration rejected.'
                : partialMutation
                  ? 'Historical restoration failed partway; local buffer was reconciled.'
                  : 'Could not apply historical snapshot cleanly to the active editor model.',
              partialMutation,
            );
          }
        }

        // Re-validate after restorer callback: never commit over drifted edits or retired authority.
        const currentAfterModel = documentsRef.current.find((doc) => doc.id === documentId);
        if (
          closeAdmissionFrozenRef.current ||
          !currentAfterModel ||
          currentAfterModel.disconnected ||
          currentAfterModel.bufferGeneration !== preBufferGeneration ||
          currentAfterModel.modelRevision !== preModelRevision ||
          !sameSessionOwnerTuple(tabSession(currentAfterModel), owner) ||
          !isSessionLive(tabSession(currentAfterModel))
        ) {
          return fail(
            'Document or session state changed during restoration; historical restore aborted.',
            modelResult?.appliedToModel ?? false,
          );
        }

        const appliedModel = modelResult;
        const committed = updateTab(documentId, (doc) => {
          const nextDirty = version.text !== doc.baselineText;
          let nextEditState: DocumentEditState = doc.editState;
          if (
            doc.editState === 'editableClean' ||
            doc.editState === 'editableModified' ||
            doc.editState === 'saveConfirmed' ||
            doc.editState === 'saveFailed' ||
            doc.editState === 'savePreparation'
          ) {
            nextEditState = nextDirty ? 'editableModified' : 'editableClean';
          }
          return {
            ...doc,
            draftText: version.text,
            dirty: nextDirty,
            bufferGeneration: doc.bufferGeneration + 1,
            savePlan: null,
            editState: nextEditState,
            canUndo: appliedModel?.appliedToModel ? appliedModel.canUndo : doc.canUndo,
            canRedo: appliedModel?.appliedToModel ? appliedModel.canRedo : doc.canRedo,
            editError: saveLimitWarning ?? (doc.editState === 'saveFailed' ? null : doc.editError),
          };
        });

        if (!committed) {
          return fail(
            'Could not commit restored historical buffer to document coordinator.',
            modelResult?.appliedToModel ?? false,
          );
        }

        let dirtyDraftCheckpointCreated = false;
        if (preDirty && preDraftText !== version.text && preDraftValid) {
          const checkpoint = recordTabHistoryVersion({
            documentId: target.id,
            hostId: owner.hostId,
            hostSessionId: owner.hostSessionId,
            sftpSessionId: owner.id,
            path: target.path,
            provenance: 'localDraft',
            captureReason: 'preRestoreCheckpoint',
            text: preDraftText,
            newline: preNewline,
            bom: preBom,
            revisionDocumentId: preEditDocId,
            saveOpId: null,
            bufferGeneration: preBufferGeneration,
            modelRevision: preModelRevision,
          });
          dirtyDraftCheckpointCreated = checkpoint !== null;
        }

        return {
          ok: true,
          reason: null,
          saveLimitWarning,
          dirtyDraftCheckpointCreated,
          compactedUndoHistory: modelResult?.compacted ?? false,
          partialMutation: false,
        };
      } finally {
        restoringDocumentsRef.current.delete(documentId);
      }
    },
    [findConflictingMutationProtection, hasUnresolvedMutationFence, isSessionLive, recordTabHistoryVersion, updateTab],
  );

  const updateConflictRecoveryDraft = useCallback(
    (
      documentId: string,
      recoveryId: string,
      patchOrUpdater:
        | ConflictRecoveryDraftPatch
        | ((current: ConflictResolutionDraft) => ConflictRecoveryDraftPatch),
    ): boolean => {
      if (!mountedRef.current || closeAdmissionFrozenRef.current) {
        return false;
      }
      const target = documentsRef.current.find((doc) => doc.id === documentId);
      if (
        !target ||
        target.disconnected ||
        !target.conflictRecovery ||
        target.conflictRecovery.recoveryId !== recoveryId ||
        target.conflictRecovery.phase !== 'resolving'
      ) {
        return false;
      }
      let rejectedOversize = false;
      const changed = updateTab(documentId, (doc) => {
        if (
          doc.disconnected ||
          !doc.conflictRecovery ||
          doc.conflictRecovery.recoveryId !== recoveryId ||
          doc.conflictRecovery.phase !== 'resolving'
        ) {
          return doc;
        }
        const prev = doc.conflictRecovery.resolutionDraft;
        const patch =
          typeof patchOrUpdater === 'function' ? patchOrUpdater(prev) : patchOrUpdater;
        let nextManualText =
          patch.manualText !== undefined ? patch.manualText : prev.manualText;
        if (nextManualText !== null) {
          const metrics = calculateEncodedBytes(nextManualText, 'lf', false);
          if (metrics.exceedsLocalBufferCap || metrics.lfUtf8Bytes > MAX_LOCAL_BUFFER_BYTES) {
            rejectedOversize = true;
            nextManualText = prev.manualText;
          }
        }
        const nextDraft: ConflictResolutionDraft = {
          choices: patch.choices !== undefined ? patch.choices : prev.choices,
          selectedIndex:
            patch.selectedIndex !== undefined ? patch.selectedIndex : prev.selectedIndex,
          manualMode: patch.manualMode !== undefined ? patch.manualMode : prev.manualMode,
          manualModeExplicit:
            patch.manualModeExplicit !== undefined
              ? patch.manualModeExplicit
              : prev.manualModeExplicit,
          manualText: nextManualText,
          inspectionPair:
            patch.inspectionPair !== undefined ? patch.inspectionPair : prev.inspectionPair,
        };
        if (
          nextDraft.choices === prev.choices &&
          nextDraft.selectedIndex === prev.selectedIndex &&
          nextDraft.manualMode === prev.manualMode &&
          nextDraft.manualModeExplicit === prev.manualModeExplicit &&
          nextDraft.manualText === prev.manualText &&
          nextDraft.inspectionPair === prev.inspectionPair &&
          !rejectedOversize
        ) {
          return doc;
        }
        return {
          ...doc,
          conflictRecovery: {
            ...doc.conflictRecovery,
            resolutionDraft: nextDraft,
          },
          editError: rejectedOversize
            ? `Manual recovery draft cannot exceed ${MAX_LOCAL_BUFFER_BYTES} bytes.`
            : doc.editError,
        };
      });
      return changed && !rejectedOversize;
    },
    [updateTab],
  );

  const cancelConflictRecovery = useCallback(
    async (documentId: string): Promise<boolean> => {
      const target = documentsRef.current.find((doc) => doc.id === documentId);
      const pending = activeRecoveryByTabRef.current.get(documentId);
      if (pending) {
        const alreadyCancelled = pending.cancelled;
        pending.cancelled = true;
        bumpTabGen(documentId);
        if (target && target.conflictRecovery && target.conflictRecovery.phase !== 'cancelling') {
          updateTab(documentId, (doc) =>
            doc.conflictRecovery && doc.conflictRecovery.phase !== 'cancelling'
              ? {
                  ...doc,
                  conflictRecovery: {
                    ...doc.conflictRecovery,
                    phase: 'cancelling',
                  },
                }
              : doc,
          );
        }
        return !alreadyCancelled;
      }
      if (!target || !target.conflictRecovery) {
        return false;
      }
      bumpTabGen(documentId);
      const recoveryAuth = target.conflictRecovery.remoteRevision?.authority ?? null;
      if (
        recoveryAuth &&
        recoveryAuth.documentId !== target.retainedAuthority?.documentId
      ) {
        fenceOrDiscardAbandonedAuthority(
          recoveryAuth.session,
          recoveryAuth.documentId,
          recoveryAuth.path,
          recoveryAuth.ownershipState === 'executionAmbiguous'
            ? 'executionAmbiguous'
            : 'staleCleanupRequired',
          recoveryAuth,
        );
      }
      return updateTab(documentId, (doc) => ({
        ...doc,
        conflictRecovery: null,
        editState: doc.disconnected
          ? 'disconnected'
          : doc.editState === 'outcomeUnknown'
            ? 'outcomeUnknown'
            : 'conflictDetected',
      }));
    },
    [bumpTabGen, fenceOrDiscardAbandonedAuthority, updateTab],
  );

  const startConflictRecovery = useCallback(
    async (
      documentId: string,
      session: SftpSessionInfo,
      options?: StartConflictRecoveryOptions,
    ): Promise<ConflictRecoveryState | null> => {
      if (closeAdmissionFrozenRef.current) return null;
      const target = documentsRef.current.find((doc) => doc.id === documentId);
      if (!target) return null;
      if (!target.editable || target.disconnected || target.editState === 'disconnected') {
        return null;
      }
      if (
        target.savePlan !== null ||
        target.activeSaveOpId !== null ||
        target.refreshPending ||
        target.reloadPending ||
        activeSaveAttemptByTabRef.current.has(documentId) ||
        activeRefreshByTabRef.current.has(documentId) ||
        activeReloadByTabRef.current.has(documentId) ||
        activeRecoveryByTabRef.current.has(documentId) ||
        target.conflictRecovery?.phase === 'acquiringRemote' ||
        target.conflictRecovery?.phase === 'cancelling' ||
        target.editState === 'openingForEdit' ||
        target.editState === 'savePreparation' ||
        target.editState === 'cancellingSave' ||
        target.editState === 'saving' ||
        target.editState === 'reloading'
      ) {
        return null;
      }

      const owner = ownerTuple(session);
      const liveSessionMatch =
        sameSessionTuple(target, {
          hostId: owner.hostId,
          hostSessionId: owner.hostSessionId,
          sftpSessionId: owner.id,
        }) && isSessionLive(owner);
      const startedAt = new Date().toISOString();
      const recoveryId = `cr-${++nextRecoveryIdRef.current}`;
      const baselineTextSnapshot = target.baselineText;
      const localDraftSnapshot = target.draftText;
      const localBufferGenSnapshot = target.bufferGeneration;
      const modelGenSnapshot =
        options?.expectedModelGeneration !== undefined
          ? options.expectedModelGeneration
          : peekRegisteredModelGeneration(documentId);
      const originalAuthorityDocId =
        target.retainedAuthority?.documentId ?? target.editDocumentId ?? null;

      if (!liveSessionMatch) {
        const failedState: ConflictRecoveryState = {
          recoveryId,
          documentId: target.id,
          hostId: target.hostId,
          hostSessionId: target.hostSessionId,
          sftpSessionId: target.sftpSessionId,
          path: target.path,
          localBufferGeneration: localBufferGenSnapshot,
          modelGeneration: modelGenSnapshot,
          originalBaselineText: baselineTextSnapshot,
          originalAuthorityDocumentId: originalAuthorityDocId,
          originalNewline: target.newline,
          originalBom: target.bom,
          localDraftText: localDraftSnapshot,
          phase: 'acquisitionFailed',
          remoteRevision: null,
          mergeResult: null,
          resolutionDraft: INITIAL_CONFLICT_RESOLUTION_DRAFT,
          failureKind: 'sftpInterrupted',
          failureMessage: 'Cannot start conflict recovery because the SFTP session is no longer active.',
          startedAt,
        };
        updateTab(documentId, (doc) => ({
          ...doc,
          conflictRecovery: failedState,
          editError: failedState.failureMessage,
        }));
        return null;
      }

      const conflictingMutationBeforeRecovery = findConflictingMutationProtection(owner, target.path);
      if (conflictingMutationBeforeRecovery) {
        const conflictState: ConflictRecoveryState = {
          recoveryId,
          documentId: target.id,
          hostId: target.hostId,
          hostSessionId: target.hostSessionId,
          sftpSessionId: target.sftpSessionId,
          path: target.path,
          localBufferGeneration: localBufferGenSnapshot,
          modelGeneration: modelGenSnapshot,
          originalBaselineText: baselineTextSnapshot,
          originalAuthorityDocumentId: originalAuthorityDocId,
          originalNewline: target.newline,
          originalBom: target.bom,
          localDraftText: localDraftSnapshot,
          phase: 'acquisitionFailed',
          remoteRevision: null,
          mergeResult: null,
          resolutionDraft: INITIAL_CONFLICT_RESOLUTION_DRAFT,
          failureKind: 'mutationFenceBlocked',
          failureMessage: formatMutationProtectionReason(
            conflictingMutationBeforeRecovery,
            'start conflict recovery for',
            target.path,
          ),
          startedAt,
        };
        updateTab(documentId, (doc) => ({
          ...doc,
          conflictRecovery: conflictState,
          editError: conflictState.failureMessage,
        }));
        return null;
      }

      if (
        target.editState === 'outcomeUnknown' ||
        target.lastSaveOutcome === 'outcomeUnknown' ||
        hasUnresolvedMutationFence(owner, target.path)
      ) {
        const fencedState: ConflictRecoveryState = {
          recoveryId,
          documentId: target.id,
          hostId: target.hostId,
          hostSessionId: target.hostSessionId,
          sftpSessionId: target.sftpSessionId,
          path: target.path,
          localBufferGeneration: localBufferGenSnapshot,
          modelGeneration: modelGenSnapshot,
          originalBaselineText: baselineTextSnapshot,
          originalAuthorityDocumentId: originalAuthorityDocId,
          originalNewline: target.newline,
          originalBom: target.bom,
          localDraftText: localDraftSnapshot,
          phase: 'acquisitionFailed',
          remoteRevision: null,
          mergeResult: null,
          resolutionDraft: INITIAL_CONFLICT_RESOLUTION_DRAFT,
          failureKind: 'mutationFenceBlocked',
          failureMessage:
            'Conflict recovery is blocked while an unresolved save outcomeUnknown mutation fence exists for this remote file.',
          startedAt,
        };
        updateTab(documentId, (doc) => ({
          ...doc,
          conflictRecovery: fencedState,
          editError: fencedState.failureMessage,
        }));
        return null;
      }

      const blockingFence = findBlockingUnreleasedAuthority(owner, target.path);
      if (
        blockingFence !== null ||
        hasPendingRecoveryForDestination(owner, target.path) ||
        hasOtherLiveAuthorityForDestination(documentId, owner, target.path)
      ) {
        const blockedMsg = blockingFence
          ? blockingFence.cleanupInFlight
            ? 'Previous editor write authority cleanup for this remote file is still in flight; wait for cleanup to settle before retrying conflict recovery.'
            : 'Previous editor write authority for this remote file failed to retire cleanly; cannot acquire a duplicate remote authority.'
          : 'Another authority or recovery operation is still settling for this remote file.';
        const cleanupBlockedState: ConflictRecoveryState = {
          recoveryId,
          documentId: target.id,
          hostId: target.hostId,
          hostSessionId: target.hostSessionId,
          sftpSessionId: target.sftpSessionId,
          path: target.path,
          localBufferGeneration: localBufferGenSnapshot,
          modelGeneration: modelGenSnapshot,
          originalBaselineText: baselineTextSnapshot,
          originalAuthorityDocumentId: originalAuthorityDocId,
          originalNewline: target.newline,
          originalBom: target.bom,
          localDraftText: localDraftSnapshot,
          phase: 'acquisitionFailed',
          remoteRevision: null,
          mergeResult: null,
          resolutionDraft: INITIAL_CONFLICT_RESOLUTION_DRAFT,
          failureKind: 'authorityCleanupFailed',
          failureMessage: blockedMsg,
          startedAt,
        };
        updateTab(documentId, (doc) => ({
          ...doc,
          conflictRecovery: cleanupBlockedState,
          editError: blockedMsg,
        }));
        return null;
      }

      const existingSlotReserved =
        !target.disconnected &&
        (target.editable ||
          target.editDocumentId !== null ||
          target.retainedAuthority !== null ||
          target.conflictRecovery?.remoteRevision != null);
      if (!existingSlotReserved && isFenceBudgetExhausted()) {
        const capState: ConflictRecoveryState = {
          recoveryId,
          documentId: target.id,
          hostId: target.hostId,
          hostSessionId: target.hostSessionId,
          sftpSessionId: target.sftpSessionId,
          path: target.path,
          localBufferGeneration: localBufferGenSnapshot,
          modelGeneration: modelGenSnapshot,
          originalBaselineText: baselineTextSnapshot,
          originalAuthorityDocumentId: originalAuthorityDocId,
          originalNewline: target.newline,
          originalBom: target.bom,
          localDraftText: localDraftSnapshot,
          phase: 'acquisitionFailed',
          remoteRevision: null,
          mergeResult: null,
          resolutionDraft: INITIAL_CONFLICT_RESOLUTION_DRAFT,
          failureKind: 'capacityExhausted',
          failureMessage: `Cannot acquire replacement remote authority while ${MAX_UNRESOLVED_AUTHORITY_FENCES} authority slots are already fenced.`,
          startedAt,
        };
        updateTab(documentId, (doc) => ({
          ...doc,
          conflictRecovery: capState,
          editError: capState.failureMessage,
        }));
        return null;
      }

      const recoveryGen = bumpTabGen(documentId);
      const pendingRec: InternalPendingRecovery = {
        recoveryId,
        tabId: documentId,
        session: owner,
        path: target.path,
        cancelled: false,
      };
      activeRecoveryByTabRef.current.set(documentId, pendingRec);

      const acquiringState: ConflictRecoveryState = {
        recoveryId,
        documentId: target.id,
        hostId: target.hostId,
        hostSessionId: target.hostSessionId,
        sftpSessionId: target.sftpSessionId,
        path: target.path,
        localBufferGeneration: localBufferGenSnapshot,
        modelGeneration: modelGenSnapshot,
        originalBaselineText: baselineTextSnapshot,
        originalAuthorityDocumentId: originalAuthorityDocId,
        originalNewline: target.newline,
        originalBom: target.bom,
        localDraftText: localDraftSnapshot,
        phase: 'acquiringRemote',
        remoteRevision: null,
        mergeResult: null,
        resolutionDraft: INITIAL_CONFLICT_RESOLUTION_DRAFT,
        failureKind: null,
        failureMessage: null,
        startedAt,
      };

      updateTab(documentId, (doc) => ({
        ...doc,
        conflictRecovery: acquiringState,
        editError: null,
      }));

      const releasePending = () => {
        const cur = activeRecoveryByTabRef.current.get(documentId);
        if (cur?.recoveryId === recoveryId) {
          activeRecoveryByTabRef.current.delete(documentId);
        }
      };

      const clearCancelledRecovery = () => {
        updateTab(documentId, (doc) => {
          if (doc.conflictRecovery?.recoveryId !== recoveryId) {
            return doc;
          }
          return {
            ...doc,
            conflictRecovery: null,
            editState: doc.disconnected
              ? 'disconnected'
              : doc.editState === 'outcomeUnknown'
                ? 'outcomeUnknown'
                : 'conflictDetected',
          };
        });
      };

      try {
        // Step 1: Retire/discard previous editable authority BEFORE acquiring replacement authority.
        const authorityToDiscard =
          target.conflictRecovery?.remoteRevision?.authority ?? effectiveTabAuthority(target);
        if (authorityToDiscard) {
          if (
            authorityToDiscard.ownershipState === 'executionAmbiguous' ||
            !isSessionLive(authorityToDiscard.session)
          ) {
            fenceOrDiscardAbandonedAuthority(
              authorityToDiscard.session,
              authorityToDiscard.documentId,
              authorityToDiscard.path,
              'executionAmbiguous',
              authorityToDiscard,
            );
            if (pendingRec.cancelled) {
              updateTab(documentId, (doc) => ({
                ...doc,
                editDocumentId:
                  doc.editDocumentId === authorityToDiscard.documentId ? null : doc.editDocumentId,
                retainedAuthority:
                  doc.retainedAuthority?.documentId === authorityToDiscard.documentId
                    ? null
                    : doc.retainedAuthority,
                conflictRecovery:
                  doc.conflictRecovery?.recoveryId === recoveryId ? null : doc.conflictRecovery,
                editState: doc.disconnected
                  ? 'disconnected'
                  : doc.editState === 'outcomeUnknown'
                    ? 'outcomeUnknown'
                    : 'conflictDetected',
              }));
            } else {
              updateTab(documentId, (doc) =>
                opGenByTabRef.current.get(documentId) === recoveryGen
                  ? {
                      ...doc,
                      editDocumentId: null,
                      retainedAuthority: null,
                      conflictRecovery: {
                        ...acquiringState,
                        phase: 'acquisitionFailed',
                        failureKind: 'authorityCleanupFailed',
                        failureMessage:
                          'Previous edit authority could not be safely retired; replacement authority acquisition was aborted to protect the local draft.',
                      },
                    }
                  : doc,
              );
            }
            return null;
          }
          try {
            await filesApi.discardTextDocument(
              authorityToDiscard.session,
              authorityToDiscard.documentId,
            );
            removeFenceIfExactGeneration(
              authorityFenceKey(authorityToDiscard),
              authorityToDiscard.authorityGeneration,
            );
            updateTab(documentId, (doc) => {
              const matchesDiscarded =
                doc.editDocumentId === authorityToDiscard.documentId ||
                doc.retainedAuthority?.documentId === authorityToDiscard.documentId ||
                doc.conflictRecovery?.remoteRevision?.authority.documentId ===
                  authorityToDiscard.documentId;
              if (!matchesDiscarded && opGenByTabRef.current.get(documentId) !== recoveryGen) {
                return doc;
              }
              return {
                ...doc,
                savePlan: null,
                editDocumentId:
                  doc.editDocumentId === authorityToDiscard.documentId ? null : doc.editDocumentId,
                retainedAuthority:
                  doc.retainedAuthority?.documentId === authorityToDiscard.documentId
                    ? null
                    : doc.retainedAuthority,
                staleRevision: true,
                conflictRecovery:
                  doc.conflictRecovery?.remoteRevision?.authority.documentId ===
                  authorityToDiscard.documentId
                    ? { ...doc.conflictRecovery, remoteRevision: null }
                    : doc.conflictRecovery,
              };
            });
          } catch (reason) {
            const msg = applicationError(reason).message;
            const fencedAuth: EditorAuthorityHandle = {
              ...authorityToDiscard,
              usable: false,
              ownershipState: 'staleCleanupRequired',
            };
            if (fencedAuth.authorityGeneration > 0) {
              recordAuthorityFence(fencedAuth, false);
            }
            if (mountedRef.current) {
              setProtectedWorkVersion((version) => version + 1);
            }
            if (pendingRec.cancelled) {
              updateTab(documentId, (doc) => ({
                ...doc,
                editDocumentId:
                  doc.editDocumentId === authorityToDiscard.documentId ? null : doc.editDocumentId,
                retainedAuthority:
                  doc.retainedAuthority?.documentId === authorityToDiscard.documentId
                    ? null
                    : doc.retainedAuthority,
                staleRevision: true,
                conflictRecovery:
                  doc.conflictRecovery?.recoveryId === recoveryId ? null : doc.conflictRecovery,
                editState: doc.disconnected
                  ? 'disconnected'
                  : doc.editState === 'outcomeUnknown'
                    ? 'outcomeUnknown'
                    : 'conflictDetected',
              }));
            } else {
              updateTab(documentId, (doc) =>
                opGenByTabRef.current.get(documentId) === recoveryGen
                  ? {
                      ...doc,
                      editDocumentId: null,
                      staleRevision: true,
                      retainedAuthority: fencedAuth,
                      conflictRecovery: {
                        ...acquiringState,
                        phase: 'acquisitionFailed',
                        failureKind: 'authorityCleanupFailed',
                        failureMessage: `Could not retire previous edit authority (${msg}); local draft preserved without acquiring duplicate authority.`,
                      },
                      editError: `Could not retire previous edit authority (${msg}).`,
                    }
                  : doc,
              );
            }
            return null;
          }
        }

        const afterDiscardTab = documentsRef.current.find((doc) => doc.id === documentId);
        const postDiscardFence = findBlockingUnreleasedAuthority(owner, target.path);
        const postDiscardOtherPending = hasPendingRecoveryForDestination(
          owner,
          target.path,
          recoveryId,
        );
        const postDiscardOtherLive = hasOtherLiveAuthorityForDestination(
          documentId,
          owner,
          target.path,
        );
        const postDiscardMutationConflict = findConflictingMutationProtection(owner, target.path);
        if (
          !mountedRef.current ||
          closeAdmissionFrozenRef.current ||
          pendingRec.cancelled ||
          !afterDiscardTab ||
          afterDiscardTab.disconnected ||
          opGenByTabRef.current.get(documentId) !== recoveryGen ||
          !isSessionLive(owner) ||
          !sameSessionTuple(afterDiscardTab, {
            hostId: owner.hostId,
            hostSessionId: owner.hostSessionId,
            sftpSessionId: owner.id,
          }) ||
          hasUnresolvedMutationFence(owner, target.path) ||
          postDiscardMutationConflict !== null ||
          postDiscardFence !== null ||
          postDiscardOtherPending ||
          postDiscardOtherLive
        ) {
          if (mountedRef.current && afterDiscardTab) {
            if (pendingRec.cancelled) {
              clearCancelledRecovery();
            } else if (opGenByTabRef.current.get(documentId) === recoveryGen) {
              if (postDiscardMutationConflict !== null) {
                const blockedMsg = formatMutationProtectionReason(
                  postDiscardMutationConflict,
                  'continue conflict recovery for',
                  target.path,
                );
                updateTab(documentId, (doc) => ({
                  ...doc,
                  conflictRecovery: {
                    ...acquiringState,
                    phase: 'acquisitionFailed',
                    failureKind: 'mutationFenceBlocked',
                    failureMessage: blockedMsg,
                  },
                  editError: blockedMsg,
                }));
              } else if (postDiscardFence !== null || postDiscardOtherPending || postDiscardOtherLive) {
                const blockedMsg =
                  'Cannot acquire replacement remote authority while another authority cleanup or operation is still pending.';
                updateTab(documentId, (doc) => ({
                  ...doc,
                  conflictRecovery: {
                    ...acquiringState,
                    phase: 'acquisitionFailed',
                    failureKind: 'authorityCleanupFailed',
                    failureMessage: blockedMsg,
                  },
                  editError: blockedMsg,
                }));
              } else {
                clearCancelledRecovery();
              }
            }
          }
          return null;
        }

        // Step 2: Acquire fresh remote revision and replacement authority cleanly.
        let acquiredRemote: RemoteTextDocument | null = null;
        let authorityCommitted = false;
        try {
          acquiredRemote = await filesApi.openText(owner, target.path);
          const fresh = acquiredRemote;
          const freshOwner: SessionOwnerTuple = {
            hostId: fresh.hostId,
            hostSessionId: fresh.hostSessionId,
            id: fresh.sftpSessionId,
          };
          const currentAfterAwait = documentsRef.current.find((doc) => doc.id === documentId);
          const remoteValidation = validateEditableText(fresh.text, fresh.newline, fresh.bom);
          const liveModelGenAfterAwait = peekRegisteredModelGeneration(documentId);
          const modelGenConsistent =
            modelGenSnapshot === null || liveModelGenAfterAwait === modelGenSnapshot;
          const postOpenFence = findBlockingUnreleasedAuthority(owner, target.path);
          const postOpenOtherPending = hasPendingRecoveryForDestination(
            owner,
            target.path,
            recoveryId,
          );
          const postOpenOtherLive = hasOtherLiveAuthorityForDestination(
            documentId,
            owner,
            target.path,
          );
          const postOpenMutationConflict = findConflictingMutationProtection(owner, target.path);
          const identityValid =
            mountedRef.current &&
            !closeAdmissionFrozenRef.current &&
            !pendingRec.cancelled &&
            currentAfterAwait != null &&
            !currentAfterAwait.disconnected &&
            opGenByTabRef.current.get(documentId) === recoveryGen &&
            isSessionLive(owner) &&
            modelGenConsistent &&
            Boolean(fresh.id) &&
            fresh.hostId === owner.hostId &&
            fresh.hostSessionId === owner.hostSessionId &&
            fresh.sftpSessionId === owner.id &&
            fresh.path === target.path &&
            sameSessionTuple(currentAfterAwait, {
              hostId: owner.hostId,
              hostSessionId: owner.hostSessionId,
              sftpSessionId: owner.id,
            }) &&
            !hasUnresolvedMutationFence(owner, target.path) &&
            postOpenMutationConflict === null &&
            postOpenFence === null &&
            !postOpenOtherPending &&
            !postOpenOtherLive &&
            remoteValidation.canHoldLocally;

          if (!identityValid) {
            if (fresh.id) {
              fenceOrDiscardAbandonedAuthority(
                freshOwner,
                fresh.id,
                fresh.path,
                'staleCleanupRequired',
              );
            }
            if (mountedRef.current && currentAfterAwait) {
              if (pendingRec.cancelled) {
                clearCancelledRecovery();
              } else if (opGenByTabRef.current.get(documentId) === recoveryGen) {
                const failureKind: ConflictAcquisitionFailureKind = !remoteValidation.canHoldLocally
                  ? 'payloadTooLarge'
                  : hasUnresolvedMutationFence(owner, target.path) || postOpenMutationConflict !== null
                    ? 'mutationFenceBlocked'
                    : postOpenFence !== null || postOpenOtherPending || postOpenOtherLive
                      ? 'authorityCleanupFailed'
                      : 'authorityChanged';
                const failureMessage = !remoteValidation.canHoldLocally
                  ? (remoteValidation.reason ??
                    'Fresh remote content cannot be loaded safely within local buffer bounds.')
                  : failureKind === 'mutationFenceBlocked'
                    ? postOpenMutationConflict !== null
                      ? formatMutationProtectionReason(
                          postOpenMutationConflict,
                          'complete conflict recovery for',
                          target.path,
                        )
                      : 'Conflict recovery was blocked because an unresolved mutation fence became active.'
                    : failureKind === 'authorityCleanupFailed'
                      ? 'Conflict recovery was blocked because another authority cleanup is still unresolved for this remote file.'
                      : 'Remote authority or session identity changed during acquisition; rejected stale result.';
                updateTab(documentId, (doc) => ({
                  ...doc,
                  conflictRecovery: {
                    ...acquiringState,
                    phase: 'acquisitionFailed',
                    failureKind,
                    failureMessage,
                  },
                  editError: failureMessage,
                }));
              }
            }
            return null;
          }

          const freshAuthority = allocateAuthority(fresh.id, freshOwner, fresh.path);
          const acquiredAt = new Date().toISOString();
          const latestLocalDraft = currentAfterAwait.draftText;
          const latestBufferGen = currentAfterAwait.bufferGeneration;
          const mergeResult = computeThreeWayMerge({
            baseText: baselineTextSnapshot,
            localText: latestLocalDraft,
            remoteText: fresh.text,
            baseEncoding: { newline: target.newline, bom: target.bom },
            localEncoding: { newline: currentAfterAwait.newline, bom: currentAfterAwait.bom },
            remoteEncoding: { newline: fresh.newline, bom: fresh.bom },
          });

          const resolvingState: ConflictRecoveryState = {
            recoveryId,
            documentId: currentAfterAwait.id,
            hostId: fresh.hostId,
            hostSessionId: fresh.hostSessionId,
            sftpSessionId: fresh.sftpSessionId,
            path: fresh.path,
            localBufferGeneration: latestBufferGen,
            modelGeneration: modelGenSnapshot ?? liveModelGenAfterAwait,
            originalBaselineText: baselineTextSnapshot,
            originalAuthorityDocumentId: originalAuthorityDocId,
            originalNewline: target.newline,
            originalBom: target.bom,
            localDraftText: latestLocalDraft,
            phase: 'resolving',
            remoteRevision: {
              authority: freshAuthority,
              text: fresh.text,
              originalBytes: fresh.originalBytes,
              newline: fresh.newline,
              bom: fresh.bom,
              maxBytes: fresh.maxBytes,
              contentSha256: fresh.contentSha256 ?? null,
              acquiredAt,
            },
            mergeResult,
            resolutionDraft: INITIAL_CONFLICT_RESOLUTION_DRAFT,
            failureKind: null,
            failureMessage: null,
            startedAt,
          };

          const committed = updateTab(documentId, (doc) => {
            if (
              opGenByTabRef.current.get(documentId) !== recoveryGen ||
              doc.disconnected ||
              pendingRec.cancelled ||
              closeAdmissionFrozenRef.current
            ) {
              return doc;
            }
            return {
              ...doc,
              editDocumentId: null,
              retainedAuthority: null,
              staleRevision: true,
              authorityExpired: false,
              conflictRecovery: resolvingState,
              editError: null,
            };
          });
          authorityCommitted = committed;
          if (!committed) {
            fenceOrDiscardAbandonedAuthority(
              freshOwner,
              fresh.id,
              fresh.path,
              'staleCleanupRequired',
              freshAuthority,
            );
            if (pendingRec.cancelled) {
              clearCancelledRecovery();
            }
            return null;
          }
          return resolvingState;
        } catch (reason) {
          if (acquiredRemote && acquiredRemote.id && !authorityCommitted) {
            const acquiredOwner: SessionOwnerTuple = {
              hostId: acquiredRemote.hostId,
              hostSessionId: acquiredRemote.hostSessionId,
              id: acquiredRemote.sftpSessionId,
            };
            fenceOrDiscardAbandonedAuthority(
              acquiredOwner,
              acquiredRemote.id,
              acquiredRemote.path,
              'staleCleanupRequired',
            );
          }
          if (pendingRec.cancelled) {
            clearCancelledRecovery();
            return null;
          }
          const classified = classifyConflictAcquisitionError(reason);
          updateTab(documentId, (doc) =>
            opGenByTabRef.current.get(documentId) === recoveryGen && !pendingRec.cancelled
              ? {
                  ...doc,
                  conflictRecovery: {
                    ...acquiringState,
                    phase: 'acquisitionFailed',
                    failureKind: classified.kind,
                    failureMessage: classified.message,
                  },
                  editError: classified.message,
                }
              : doc,
          );
          return null;
        }
      } finally {
        releasePending();
      }
    },
    [
      allocateAuthority,
      bumpTabGen,
      fenceOrDiscardAbandonedAuthority,
      findBlockingUnreleasedAuthority,
      findConflictingMutationProtection,
      hasOtherLiveAuthorityForDestination,
      hasPendingRecoveryForDestination,
      hasUnresolvedMutationFence,
      isFenceBudgetExhausted,
      isSessionLive,
      recordAuthorityFence,
      removeFenceIfExactGeneration,
      updateTab,
    ],
  );

  const applyConflictRecovery = useCallback(
    (documentId: string, input: ApplyConflictRecoveryInput): ApplyConflictRecoveryResult => {
      const fail = (
        reason: string,
        partialMutation = false,
      ): ApplyConflictRecoveryResult => ({
        ok: false,
        reason,
        saveLimitWarning: null,
        dirtyDraftCheckpointCreated: false,
        compactedUndoHistory: false,
        partialMutation,
      });

      if (applyingRecoveryRef.current.has(documentId)) {
        return fail('Conflict recovery application is already in progress for this document.');
      }
      applyingRecoveryRef.current.add(documentId);
      try {
        if (closeAdmissionFrozenRef.current) {
          return fail('Application closing is in progress; conflict recovery cannot be applied.');
        }

        const target = documentsRef.current.find((doc) => doc.id === documentId);
        if (!target) {
          return fail('Cannot apply conflict recovery because the document is no longer open.');
        }
        if (!target.editable || target.disconnected || target.editState === 'disconnected') {
          return fail('Cannot apply conflict recovery while the document is disconnected or read-only.');
        }
        if (
          target.savePlan !== null ||
          target.activeSaveOpId !== null ||
          target.refreshPending ||
          target.reloadPending ||
          activeSaveAttemptByTabRef.current.has(documentId) ||
          activeRefreshByTabRef.current.has(documentId) ||
          activeReloadByTabRef.current.has(documentId) ||
          activeRecoveryByTabRef.current.has(documentId) ||
          target.editState === 'openingForEdit' ||
          target.editState === 'savePreparation' ||
          target.editState === 'cancellingSave' ||
          target.editState === 'saving' ||
          target.editState === 'reloading'
        ) {
          return fail('Wait for active save, reload, or remote acquisition to finish before applying recovery.');
        }

        const owner = tabSession(target);
        const applyConflictProtection = findConflictingMutationProtection(owner, target.path);
        if (
          target.editState === 'outcomeUnknown' ||
          target.lastSaveOutcome === 'outcomeUnknown' ||
          hasUnresolvedMutationFence(owner, target.path) ||
          applyConflictProtection !== null
        ) {
          return fail(
            applyConflictProtection
              ? formatMutationProtectionReason(
                  applyConflictProtection,
                  'apply conflict recovery for',
                  target.path,
                )
              : 'Cannot apply conflict recovery while an unresolved save outcomeUnknown fence is active.',
          );
        }
        if (
          !isSessionLive(owner) ||
          (input.expectedHostSessionId !== undefined &&
            input.expectedHostSessionId !== null &&
            target.hostSessionId !== input.expectedHostSessionId) ||
          (input.expectedSftpSessionId !== undefined &&
            input.expectedSftpSessionId !== null &&
            target.sftpSessionId !== input.expectedSftpSessionId)
        ) {
          return fail('Cannot apply conflict recovery because the SFTP session is no longer active or matching.');
        }

        const recovery = target.conflictRecovery ?? null;
        if (!recovery || recovery.recoveryId !== input.recoveryId || recovery.phase !== 'resolving') {
          return fail('Conflict recovery session is missing or no longer ready to apply.');
        }
        if (
          recovery.documentId !== target.id ||
          recovery.hostId !== target.hostId ||
          recovery.hostSessionId !== target.hostSessionId ||
          recovery.sftpSessionId !== target.sftpSessionId ||
          recovery.path !== target.path
        ) {
          return fail('Conflict recovery identity does not match the active document session.');
        }

        const remoteRev = recovery.remoteRevision;
        if (
          !remoteRev ||
          !remoteRev.authority.usable ||
          remoteRev.authority.ownershipState !== 'active' ||
          unreleasedAuthoritiesRef.current.has(authorityFenceKey(remoteRev.authority)) ||
          remoteRev.authority.path !== target.path ||
          !sameSessionTuple(
            {
              hostId: remoteRev.authority.session.hostId,
              hostSessionId: remoteRev.authority.session.hostSessionId,
              sftpSessionId: remoteRev.authority.session.id,
            },
            target,
          )
        ) {
          return fail('Fresh remote edit authority is missing or no longer usable.');
        }
        if (
          input.expectedRemoteDocumentId !== undefined &&
          input.expectedRemoteDocumentId !== null &&
          remoteRev.authority.documentId !== input.expectedRemoteDocumentId
        ) {
          return fail('Fresh remote revision identity changed before recovery could be applied.');
        }

        if (
          target.bufferGeneration !== recovery.localBufferGeneration ||
          (input.expectedBufferGeneration !== undefined &&
            input.expectedBufferGeneration !== null &&
            target.bufferGeneration !== input.expectedBufferGeneration)
        ) {
          return fail(
            'Local buffer changed after conflict recovery was prepared; newer local edits were preserved.',
          );
        }

        const liveModelGen = peekRegisteredModelGeneration(documentId);
        if (recovery.modelGeneration !== null && liveModelGen !== recovery.modelGeneration) {
          return fail('Editor model generation is stale; re-open conflict recovery before applying.');
        }
        if (
          input.expectedModelGeneration !== undefined &&
          input.expectedModelGeneration !== null &&
          liveModelGen !== input.expectedModelGeneration
        ) {
          return fail('Editor model generation is stale; re-open conflict recovery before applying.');
        }
        const effectiveExpectedModelGen =
          recovery.modelGeneration ?? input.expectedModelGeneration ?? undefined;

        if (input.unresolvedCount > 0) {
          return fail('Resolve all remaining conflicts before applying recovery locally.');
        }

        const validation = validateEditableText(
          input.resolvedText,
          remoteRev.newline,
          remoteRev.bom,
        );
        if (!validation.canHoldLocally) {
          return fail(
            validation.reason ??
              'Merged content cannot be held within the local editor buffer safety ceiling.',
          );
        }
        const saveLimitWarning = !validation.canSave
          ? validation.reason ??
            'Applied locally within the 1.5 MiB buffer ceiling, but exceeds the 1 MiB remote save limit and cannot be saved remotely.'
          : null;

        const preDraftText = target.draftText;
        const preNewline = target.newline;
        const preBom = target.bom;
        const preBufferGeneration = target.bufferGeneration;
        const preModelRevision = target.modelRevision;
        const preEditDocId = target.editDocumentId ?? recovery.originalAuthorityDocumentId;
        const preDraftValid = validateEditableText(preDraftText, preNewline, preBom).canHoldLocally;

        let modelResult: ModelRestorerResult | null = null;
        if (registeredModelRestorer) {
          try {
            modelResult = registeredModelRestorer(
              documentId,
              input.resolvedText,
              effectiveExpectedModelGen ?? undefined,
              remoteRev.newline,
              remoteRev.bom,
            );
          } catch {
            return fail('Editor model threw an error while applying conflict recovery.', false);
          }
          if (!modelResult.ok || modelResult.staleGeneration) {
            const partialMutation = modelResult.partialMutation === true;
            if (partialMutation) {
              const postFail = documentsRef.current.find((doc) => doc.id === documentId);
              if (
                postFail &&
                !postFail.disconnected &&
                postFail.bufferGeneration === preBufferGeneration &&
                postFail.modelRevision === preModelRevision &&
                sameSessionOwnerTuple(tabSession(postFail), owner)
              ) {
                const reconciledText =
                  typeof modelResult.recoveredTextLf === 'string'
                    ? modelResult.recoveredTextLf
                    : postFail.draftText;
                updateTab(documentId, (doc) => ({
                  ...doc,
                  draftText: reconciledText,
                  dirty: reconciledText !== doc.baselineText,
                  bufferGeneration: doc.bufferGeneration + 1,
                  savePlan: null,
                  canUndo: modelResult!.canUndo,
                  canRedo: modelResult!.canRedo,
                  editError:
                    'Partial editor mutation occurred while applying conflict recovery; local buffer was reconciled.',
                }));
              }
            }
            return fail(
              modelResult.staleGeneration
                ? 'Editor model generation is stale; conflict recovery rejected.'
                : partialMutation
                  ? 'Conflict recovery failed partway; local buffer was reconciled.'
                  : 'Could not apply merged content cleanly to the authoritative editor model.',
              partialMutation,
            );
          }
        }

        const currentAfterModel = documentsRef.current.find((doc) => doc.id === documentId);
        if (
          closeAdmissionFrozenRef.current ||
          !currentAfterModel ||
          currentAfterModel.disconnected ||
          currentAfterModel.bufferGeneration !== preBufferGeneration ||
          currentAfterModel.modelRevision !== preModelRevision ||
          currentAfterModel.conflictRecovery?.recoveryId !== input.recoveryId ||
          !sameSessionOwnerTuple(tabSession(currentAfterModel), owner) ||
          !isSessionLive(tabSession(currentAfterModel))
        ) {
          return fail(
            'Document or session state changed during recovery application; aborted.',
            modelResult?.appliedToModel ?? false,
          );
        }

        const appliedModel = modelResult;
        let updatedTabSnapshot: ReadOnlyDocumentTab | null = null;
        const committed = updateTab(documentId, (doc) => {
          const nextDirty = input.resolvedText !== remoteRev.text;
          const nextTab: ReadOnlyDocumentTab = {
            ...doc,
            text: remoteRev.text,
            baselineText: remoteRev.text,
            draftText: input.resolvedText,
            originalBytes: remoteRev.originalBytes,
            newline: remoteRev.newline,
            bom: remoteRev.bom,
            maxBytes: remoteRev.maxBytes,
            baselineContentSha256: remoteRev.contentSha256 ?? null,
            dirty: nextDirty,
            bufferGeneration: doc.bufferGeneration + 1,
            savePlan: null,
            editDocumentId: remoteRev.authority.documentId,
            retainedAuthority: remoteRev.authority,
            staleRevision: false,
            authorityExpired: false,
            lastSaveOutcome: 'none',
            editState: nextDirty ? 'editableModified' : 'editableClean',
            conflictRecovery: null,
            canUndo: appliedModel?.appliedToModel ? appliedModel.canUndo : doc.canUndo,
            canRedo: appliedModel?.appliedToModel ? appliedModel.canRedo : doc.canRedo,
            editError: saveLimitWarning ?? null,
          };
          updatedTabSnapshot = nextTab;
          return nextTab;
        });

        if (!committed || !updatedTabSnapshot) {
          return fail(
            'Could not commit recovered content to document coordinator.',
            modelResult?.appliedToModel ?? false,
          );
        }

        const committedTab = updatedTabSnapshot as ReadOnlyDocumentTab;
        recordTabHistoryVersion({
          documentId: committedTab.id,
          hostId: owner.hostId,
          hostSessionId: owner.hostSessionId,
          sftpSessionId: owner.id,
          path: committedTab.path,
          provenance: 'confirmedRemote',
          captureReason: 'conflictRemoteAcquired',
          text: remoteRev.text,
          newline: remoteRev.newline,
          bom: remoteRev.bom,
          revisionDocumentId: remoteRev.authority.documentId,
          saveOpId: null,
          bufferGeneration: committedTab.bufferGeneration,
          modelRevision: committedTab.modelRevision,
        });

        let dirtyDraftCheckpointCreated = false;
        if (preDraftText !== input.resolvedText && preDraftValid) {
          const checkpoint = recordTabHistoryVersion({
            documentId: committedTab.id,
            hostId: owner.hostId,
            hostSessionId: owner.hostSessionId,
            sftpSessionId: owner.id,
            path: committedTab.path,
            provenance: 'localDraft',
            captureReason: 'preConflictApplyCheckpoint',
            text: preDraftText,
            newline: preNewline,
            bom: preBom,
            revisionDocumentId: preEditDocId,
            saveOpId: null,
            bufferGeneration: preBufferGeneration,
            modelRevision: preModelRevision,
          });
          dirtyDraftCheckpointCreated = checkpoint !== null;
        }

        return {
          ok: true,
          reason: null,
          saveLimitWarning,
          dirtyDraftCheckpointCreated,
          compactedUndoHistory: modelResult?.compacted ?? false,
          partialMutation: false,
        };
      } finally {
        applyingRecoveryRef.current.delete(documentId);
      }
    },
    [findConflictingMutationProtection, hasUnresolvedMutationFence, isSessionLive, recordTabHistoryVersion, updateTab],
  );

  const api = useMemo<RegistryApi>(
    () => ({
      documents,
      pendingOpens,
      activeByHost,
      errorsByHost,
      unresolvedMutationFences,
      confirmedSaveSignal,
      confirmedSaveRevision,
      getSessionConfirmedInvalidations,
      acknowledgeDirectoryRefresh,
      closeAdmissionFrozen,
      historyRevision,
      getDocumentHistory,
      getHistoryBudgetStats,
      restoreHistoryVersion,
      startConflictRecovery,
      applyConflictRecovery,
      cancelConflictRecovery,
      updateConflictRecoveryDraft,
      isCloseAdmissionFrozen,
      openDocument,
      openEditableDocument,
      promoteToEditable,
      updateEditableBuffer,
      prepareSave,
      cancelSavePreparation,
      executeSave,
      reloadDocument,
      discardChanges,
      syncTransfers,
      reserveExternalEdit,
      commitExternalEdit,
      releaseExternalEdit,
      abandonExternalEdit,
      abandonExternalAuthority,
      registerExternalEdit,
      unregisterExternalEdit,
      beginExternalOperation,
      setExternalApprovalPending,
      bindExternalTransferJob,
      settleExternalSave,
      endExternalOperation,
      replaceExternalAuthority,
      retireExternalEdit,
      hasUnresolvedMutationFence,
      hasActiveEditAuthority,
      getSessionProtectionSnapshot,
      beginFileMutationExecution,
      markFileMutationDispatched,
      retainDispatchedFileMutationOnDispose,
      settleFileMutationExecution,
      endFileMutationExecution,
      recordHostUnresolvedFileMutation,
      canCloseTab,
      canPurgeHost,
      getUnsavedWorkSummary,
      getProtectedWorkSnapshot,
      getHostProtectedWork,
      setExternalEditDirty,
      protectedWorkVersion,
      setCloseAdmissionFrozen,
      captureLocalDraftCheckpoint,
      applyDetachedDraftSync,
      setDetachedPresentationState,
      getLifecycleDiagnostics,
      cancelOpen,
      selectDocument,
      setDocumentLanguage,
      closeDocument,
      closeHostDocuments,
      clearHostError,
      syncHostConnection: syncHostConnection as RegistryApi['syncHostConnection'],
      registerHost,
      syncRegisteredHosts,
      purgeHost,
    }),
    [
      documents,
      pendingOpens,
      activeByHost,
      errorsByHost,
      unresolvedMutationFences,
      confirmedSaveSignal,
      confirmedSaveRevision,
      getSessionConfirmedInvalidations,
      acknowledgeDirectoryRefresh,
      closeAdmissionFrozen,
      historyRevision,
      getDocumentHistory,
      getHistoryBudgetStats,
      restoreHistoryVersion,
      startConflictRecovery,
      applyConflictRecovery,
      cancelConflictRecovery,
      updateConflictRecoveryDraft,
      isCloseAdmissionFrozen,
      openDocument,
      openEditableDocument,
      promoteToEditable,
      updateEditableBuffer,
      prepareSave,
      cancelSavePreparation,
      executeSave,
      reloadDocument,
      discardChanges,
      syncTransfers,
      reserveExternalEdit,
      commitExternalEdit,
      releaseExternalEdit,
      abandonExternalEdit,
      abandonExternalAuthority,
      registerExternalEdit,
      unregisterExternalEdit,
      beginExternalOperation,
      setExternalApprovalPending,
      bindExternalTransferJob,
      settleExternalSave,
      endExternalOperation,
      replaceExternalAuthority,
      retireExternalEdit,
      hasUnresolvedMutationFence,
      hasActiveEditAuthority,
      getSessionProtectionSnapshot,
      beginFileMutationExecution,
      markFileMutationDispatched,
      retainDispatchedFileMutationOnDispose,
      settleFileMutationExecution,
      endFileMutationExecution,
      recordHostUnresolvedFileMutation,
      canCloseTab,
      canPurgeHost,
      getUnsavedWorkSummary,
      getProtectedWorkSnapshot,
      getHostProtectedWork,
      setExternalEditDirty,
      protectedWorkVersion,
      setCloseAdmissionFrozen,
      captureLocalDraftCheckpoint,
      applyDetachedDraftSync,
      setDetachedPresentationState,
      getLifecycleDiagnostics,
      cancelOpen,
      selectDocument,
      setDocumentLanguage,
      closeDocument,
      closeHostDocuments,
      clearHostError,
      syncHostConnection,
      registerHost,
      syncRegisteredHosts,
      purgeHost,
    ],
  );

  return <ReadOnlyEditorContext.Provider value={api}>{children}</ReadOnlyEditorContext.Provider>;
}

export function useOptionalReadOnlyEditor(): RegistryApi | null {
  return useContext(ReadOnlyEditorContext);
}

export function useReadOnlyEditor(): RegistryApi {
  const ctx = useContext(ReadOnlyEditorContext);
  if (!ctx) {
    throw new Error('useReadOnlyEditor must be used inside ReadOnlyEditorProvider.');
  }
  return ctx;
}
