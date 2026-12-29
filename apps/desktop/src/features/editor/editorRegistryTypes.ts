import type {
  Dispatch,
  MutableRefObject,
  SetStateAction,
} from 'react';
import type {
  FileOperationPlan,
  RemoteTextDocument,
  SftpSessionInfo,
  TextNewline,
  TransferJob,
} from '@ubgops/protocol';
import type {
  DetachedPresentationProtectionState,
} from '../files/filesWorkspaceSync';
import type {
  ConflictRegionChoice,
  ThreeWayMergeResult,
} from './conflictMerge';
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
  type PostSaveRefreshRecord,
  type ProtectedWorkSnapshot,
  type ReloadOperationRecord,
  type SaveAttemptRecord,
  type SessionOwnerTuple,
  type SftpChannelStateObservation,
  type UnresolvedMutationFence,
} from './editorLifecycle';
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
} from './textCodec';

export const MAX_READONLY_DOCUMENTS = 8;
export const MAX_EDITOR_DOCUMENTS = MAX_READONLY_DOCUMENTS;
export const MAX_READONLY_BYTES = MAX_EDITOR_PAYLOAD_BYTES;
export const MAX_CONFIRMED_DIR_INVALIDATIONS_PER_SESSION = 32;
export const MAX_TRACKED_INVALIDATION_SESSIONS = 16;
export const MAX_RETAINED_HOST_UNRESOLVED_MUTATIONS = 64;
export const MAX_TRACKED_RETAINED_MUTATION_HOSTS = 32;
export const MAX_ACTIVE_FILE_MUTATION_RESERVATIONS = 64;
export { MAX_HISTORY_AGGREGATE_BYTES, MAX_HISTORY_VERSIONS_PER_DOCUMENT };

export const TRANSFER_POLL_INTERVAL_MS = 350;
export const MAX_CONSECUTIVE_POLL_ERRORS = 5;
export const MAX_MISSING_JOB_POLLS = 3;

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
  readonly operation?: 'delete' | 'rename' | 'editorSave';
  terminalOutcomeUnknown: boolean;
  readonly reason: string;
  readonly createdAtMs: number;
}

export interface HostRetainedUnresolvedState {
  readonly entries: readonly RetainedHostMutationProtection[];
  readonly overflowed: boolean;
  readonly overflowReason: string | null;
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
  readonly auditWarning?: string | null;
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

export type ModelDisposer = (documentId: string) => void;
export type ModelRestorer = (
  documentId: string,
  nextLfText: string,
  expectedModelGeneration: number | undefined,
  newline: TextNewline,
  bom: boolean,
) => ModelRestorerResult;
export type ModelGenerationPeeker = (documentId: string) => number | null;

export interface InternalPendingOpen extends PendingReadOnlyOpen {
  readonly session: SessionOwnerTuple;
  cancelled: boolean;
}

export interface InternalPendingEditOpen {
  readonly requestKey: string;
  readonly targetTabId: string | null;
  readonly session: SessionOwnerTuple;
  readonly path: string;
  cancelled: boolean;
}

export interface InternalPendingRecovery {
  readonly recoveryId: string;
  readonly tabId: string;
  readonly session: SessionOwnerTuple;
  readonly path: string;
  cancelled: boolean;
}

export interface RegistryApi {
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
    operation?: 'delete' | 'rename',
  ) => void;
  readonly getHostRetainedUnresolvedMutations: (hostId: string) => HostRetainedUnresolvedState;
  readonly resolveHostRetainedUnresolvedMutations: (
    hostId: string,
    keys?: readonly string[],
  ) => number;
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
  readonly dismissAuditWarning: (documentId: string) => void;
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

export type ConfirmedSessionInvalidationBucket = {
  readonly owner: SessionOwnerTuple;
  readonly dirs: Map<string, ConfirmedDirectoryInvalidation>;
  overflowSeq: number | null;
};

export type ActiveCapacityReservation = {
  readonly tokenId: string;
  readonly hostId: string;
  readonly source: 'monacoSave' | 'externalSave' | 'fileMutation';
  readonly ownerOpKey: string;
  readonly requiredSlots: number;
  converted: boolean;
};

export type HostRetainedUnresolvedBucket = {
  readonly hostId: string;
  readonly activeReservations: Map<string, ActiveCapacityReservation>;
  readonly entries: Map<string, RetainedHostMutationProtection>;
  overflowed: boolean;
  overflowReason: string | null;
};

export type MutationProtectionConflict =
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

export interface EditorRegistryRefs {
  readonly confirmedSaveSeqRef: MutableRefObject<number>;
  readonly detachedPresentationRef: MutableRefObject<DetachedPresentationProtectionState | null>;
  readonly confirmedDirInvalidationsBySessionRef: MutableRefObject<Map<string, ConfirmedSessionInvalidationBucket>>;
  readonly confirmedSessionOverflowSeqRef: MutableRefObject<number>;
  readonly retainedHostUnresolvedByHostRef: MutableRefObject<Map<string, HostRetainedUnresolvedBucket>>;
  readonly globalHostCapacityInvariantViolatedRef: MutableRefObject<boolean>;
  readonly activeFileMutationReservationsRef: MutableRefObject<Map<string, ActiveFileMutationReservation>>;
  readonly settledFileMutationsRef: MutableRefObject<BoundedFifoSet<string>>;
  readonly documentsRef: MutableRefObject<ReadOnlyDocumentTab[]>;
  readonly activeByHostRef: MutableRefObject<Record<string, string | null>>;
  readonly historyStoreRef: MutableRefObject<SessionVersionHistoryStore>;
  readonly restoringDocumentsRef: MutableRefObject<Set<string>>;
  readonly applyingRecoveryRef: MutableRefObject<Set<string>>;
  readonly pendingRef: MutableRefObject<Map<string, InternalPendingOpen>>;
  readonly pendingEditOpenRef: MutableRefObject<Map<string, InternalPendingEditOpen>>;
  readonly activeRecoveryByTabRef: MutableRefObject<Map<string, InternalPendingRecovery>>;
  readonly activePrepareSaveByTabRef: MutableRefObject<Set<string>>;
  readonly activeSaveAttemptByTabRef: MutableRefObject<Map<string, SaveAttemptRecord>>;
  readonly activeRefreshByTabRef: MutableRefObject<Map<string, PostSaveRefreshRecord>>;
  readonly activeReloadByTabRef: MutableRefObject<Map<string, ReloadOperationRecord>>;
  readonly settledJobHistoryRef: MutableRefObject<BoundedSettledJobHistory>;
  readonly unreleasedAuthoritiesRef: MutableRefObject<Map<string, AuthorityFenceRecord>>;
  readonly unresolvedMutationFencesRef: MutableRefObject<Map<string, UnresolvedMutationFence>>;
  readonly peakUnresolvedFencesRef: MutableRefObject<number>;
  readonly opGenByTabRef: MutableRefObject<Map<string, number>>;
  readonly nextAuthorityGenRef: MutableRefObject<number>;
  readonly nextRecoveryIdRef: MutableRefObject<number>;
  readonly nextSaveOpIdRef: MutableRefObject<number>;
  readonly nextRefreshOpIdRef: MutableRefObject<number>;
  readonly nextReloadOpIdRef: MutableRefObject<number>;
  readonly pollSeqRef: MutableRefObject<number>;
  readonly lastAppliedPollSeqRef: MutableRefObject<number>;
  readonly externalReservationsRef: MutableRefObject<Map<string, { hostId: string; hostSessionId: string; sftpSessionId: string; path: string }>>;
  readonly externalEditsRef: MutableRefObject<Map<string, ExternalEditRecord>>;
  readonly externalDirtyIdsRef: MutableRefObject<Set<string>>;
  readonly sessionByHostRef: MutableRefObject<Map<
      string,
      {
        connected: boolean;
        hostSessionId: string | null;
        sftpSessionId: string | null;
        sftpChannelState: SftpChannelStateObservation;
        lastRevision: number;
        sftpActivatedAtSaveSeq: number;
      }
    >>;
  readonly purgedHostWatermarksRef: MutableRefObject<Map<string, number>>;
  readonly evictedPurgeRevisionFloorRef: MutableRefObject<number>;
  readonly globalHighestObservedRevisionRef: MutableRefObject<number>;
  readonly registeredHostIdsRef: MutableRefObject<Set<string> | null>;
  readonly explicitlyAdmittedHostsRef: MutableRefObject<Set<string>>;
  readonly retiredSessionKeysRef: MutableRefObject<BoundedFifoSet<string>>;
  readonly closeAdmissionFrozenRef: MutableRefObject<boolean>;
  readonly mountedRef: MutableRefObject<boolean>;
}

export interface EditorRegistrySetters {
  readonly setDocuments: Dispatch<SetStateAction<ReadOnlyDocumentTab[]>>;
  readonly setPendingOpens: Dispatch<SetStateAction<PendingReadOnlyOpen[]>>;
  readonly setActiveByHost: Dispatch<SetStateAction<Record<string, string | null>>>;
  readonly setErrorsByHost: Dispatch<SetStateAction<Record<string, string | null>>>;
  readonly setUnresolvedMutationFences: Dispatch<SetStateAction<UnresolvedMutationFence[]>>;
  readonly setConfirmedSaveSignal: Dispatch<SetStateAction<ConfirmedSaveNotification | null>>;
  readonly setConfirmedSaveRevision: Dispatch<SetStateAction<number>>;
  readonly setCloseAdmissionFrozenState: Dispatch<SetStateAction<boolean>>;
  readonly setProtectedWorkVersion: Dispatch<SetStateAction<number>>;
  readonly setHistoryRevision: Dispatch<SetStateAction<number>>;
  readonly setActiveExternalTransferCount: Dispatch<SetStateAction<number>>;
}

export interface EditorRegistryCore {
  readonly refs: EditorRegistryRefs;
  readonly setters: EditorRegistrySetters;
  readonly syncExternalTransferCount: () => void;
  readonly recordPurgedHostWatermark: (hostId: string, watermark: number) => void;
  readonly allocateAuthority: (documentId: string, session: SessionOwnerTuple, path: string) => EditorAuthorityHandle;
  readonly bumpTabGen: (tabId: string) => number;
  readonly bumpHistoryRevision: () => void;
  readonly commitActiveByHost: (updater: (current: Record<string, string | null>) => Record<string, string | null>) => void;
  readonly buildHistoryEvictionContext: (docsOverride?: readonly ReadOnlyDocumentTab[]) => { openTabIds: Set<string>; activeTabIds: Set<string> };
  readonly isSessionLive: (session: SessionOwnerTuple) => boolean;
  readonly recordTabHistoryVersion: (input: RecordHistoryVersionInput, docsOverride?: readonly ReadOnlyDocumentTab[]) => SessionHistoryVersion | null;
  readonly getDocumentHistory: (documentId: string) => readonly SessionHistoryVersion[];
  readonly getHistoryBudgetStats: () => SessionHistoryBudgetStats;
  readonly commitDocuments: (nextDocs: ReadOnlyDocumentTab[]) => void;
  readonly updateTab: (documentId: string, updater: (doc: ReadOnlyDocumentTab) => ReadOnlyDocumentTab) => boolean;
  readonly syncPendingState: () => void;
  readonly clearHostError: (hostId: string) => void;
}
