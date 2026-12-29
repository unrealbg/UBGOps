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
import { filesApi } from '../../api/client';
import {
  type AuthorityFenceRecord,
  BoundedFifoSet,
  BoundedSettledJobHistory,
  type EditorAuthorityHandle,
  type ExternalEditRecord,
  MAX_RETIRED_SESSION_KEYS,
  MAX_SETTLED_JOB_HISTORY,
  MAX_TRACKED_RETIRED_HOSTS,
  type PostSaveRefreshRecord,
  type ReloadOperationRecord,
  type SaveAttemptRecord,
  type SessionOwnerTuple,
  type SftpChannelStateObservation,
  type UnresolvedMutationFence,
  retiredHostSessionKey,
  retiredSftpSessionKey,
} from './editorLifecycle';
import {
  type RecordHistoryVersionInput,
  type SessionHistoryBudgetStats,
  type SessionHistoryVersion,
  SessionVersionHistoryStore,
} from './sessionVersionHistory';
import type { DetachedPresentationProtectionState } from '../files/filesWorkspaceSync';
import type {
  ActiveFileMutationReservation,
  ConfirmedSaveNotification,
  ConfirmedSessionInvalidationBucket,
  EditorRegistryCore,
  EditorRegistryRefs,
  EditorRegistrySetters,
  HostRetainedUnresolvedBucket,
  InternalPendingEditOpen,
  InternalPendingOpen,
  InternalPendingRecovery,
  PendingReadOnlyOpen,
  ReadOnlyDocumentTab,
  RegistryApi,
} from './editorRegistryTypes';
import {
  bestEffortDiscardPlan,
  closureGuardReason,
  disposeRetainedModel,
  effectiveTabAuthority,
  ownerTuple,
  tabSession,
} from './editorRegistryHelpers';
import { useEditorMutationProtection } from './useEditorMutationProtection';
import { useExternalEditCoordinator } from './useExternalEditCoordinator';
import { useEditorProtectionSnapshots } from './useEditorProtectionSnapshots';
import { useEditorTransferAndConnectionSync } from './useEditorTransferAndConnectionSync';
import { useEditorDocumentOpenAndBuffer } from './useEditorDocumentOpenAndBuffer';
import { useEditorSaveAndReload } from './useEditorSaveAndReload';
import { useEditorHistoryAndConflictRecovery } from './useEditorHistoryAndConflictRecovery';

export {
  MAX_READONLY_DOCUMENTS,
  MAX_EDITOR_DOCUMENTS,
  MAX_READONLY_BYTES,
  MAX_CONFIRMED_DIR_INVALIDATIONS_PER_SESSION,
  MAX_TRACKED_INVALIDATION_SESSIONS,
  MAX_RETAINED_HOST_UNRESOLVED_MUTATIONS,
  MAX_TRACKED_RETAINED_MUTATION_HOSTS,
  MAX_ACTIVE_FILE_MUTATION_RESERVATIONS,
  MAX_HISTORY_AGGREGATE_BYTES,
  MAX_HISTORY_VERSIONS_PER_DOCUMENT,
  INITIAL_CONFLICT_RESOLUTION_DRAFT,
} from './editorRegistryTypes';
export type {
  ConflictRegionChoice,
  ThreeWayMergeResult,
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
  ConfirmedSaveNotification,
  ConfirmedDirectoryInvalidation,
  SessionConfirmedInvalidationSnapshot,
  HostRetainedUnresolvedState,
  RetainedHostMutationProtection,
  ActiveFileMutationReservation,
  SessionExternalEditSnapshot,
  SessionProtectionSnapshot,
  ConflictAcquisitionFailureKind,
  ConflictRemoteSnapshot,
  ConflictRecoveryPhase,
  ConflictInspectionPair,
  ConflictResolutionDraft,
  ConflictRecoveryDraftPatch,
  ConflictRecoveryState,
  StartConflictRecoveryOptions,
  ApplyConflictRecoveryInput,
  ApplyConflictRecoveryResult,
  DocumentEditState,
  SaveOutcomeStatus,
  SavePlanState,
  UnsavedWorkSummary,
  ReadOnlyDocumentTab,
  PendingReadOnlyOpen,
  RestoreHistoryVersionOptions,
  RestoreHistoryResult,
  ModelRestorerResult,
} from './editorRegistryTypes';
export {
  peekRegisteredModelGeneration,
  registerReadOnlyModelDisposer,
  registerReadOnlyModelGenerationPeeker,
  registerReadOnlyModelRestorer,
} from './editorRegistryHelpers';

const ReadOnlyEditorContext = createContext<RegistryApi | null>(null);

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

  const dismissAuditWarning = useCallback(
    (documentId: string) => {
      updateTab(documentId, (doc) => (doc.auditWarning ? { ...doc, auditWarning: null } : doc));
    },
    [updateTab],
  );

  const refs = useMemo<EditorRegistryRefs>(
    () => ({
      confirmedSaveSeqRef,
      detachedPresentationRef,
      confirmedDirInvalidationsBySessionRef,
      confirmedSessionOverflowSeqRef,
      retainedHostUnresolvedByHostRef,
      globalHostCapacityInvariantViolatedRef,
      activeFileMutationReservationsRef,
      settledFileMutationsRef,
      documentsRef,
      activeByHostRef,
      historyStoreRef,
      restoringDocumentsRef,
      applyingRecoveryRef,
      pendingRef,
      pendingEditOpenRef,
      activeRecoveryByTabRef,
      activePrepareSaveByTabRef,
      activeSaveAttemptByTabRef,
      activeRefreshByTabRef,
      activeReloadByTabRef,
      settledJobHistoryRef,
      unreleasedAuthoritiesRef,
      unresolvedMutationFencesRef,
      peakUnresolvedFencesRef,
      opGenByTabRef,
      nextAuthorityGenRef,
      nextRecoveryIdRef,
      nextSaveOpIdRef,
      nextRefreshOpIdRef,
      nextReloadOpIdRef,
      pollSeqRef,
      lastAppliedPollSeqRef,
      externalReservationsRef,
      externalEditsRef,
      externalDirtyIdsRef,
      sessionByHostRef,
      purgedHostWatermarksRef,
      evictedPurgeRevisionFloorRef,
      globalHighestObservedRevisionRef,
      registeredHostIdsRef,
      explicitlyAdmittedHostsRef,
      retiredSessionKeysRef,
      closeAdmissionFrozenRef,
      mountedRef,
    }),
    [],
  );

  const setters = useMemo<EditorRegistrySetters>(
    () => ({
      setDocuments,
      setPendingOpens,
      setActiveByHost,
      setErrorsByHost,
      setUnresolvedMutationFences,
      setConfirmedSaveSignal,
      setConfirmedSaveRevision,
      setCloseAdmissionFrozenState,
      setProtectedWorkVersion,
      setHistoryRevision,
      setActiveExternalTransferCount,
    }),
    [],
  );

  const core = useMemo<EditorRegistryCore>(
    () => ({
      refs,
      setters,
      syncExternalTransferCount,
      recordPurgedHostWatermark,
      allocateAuthority,
      bumpTabGen,
      bumpHistoryRevision,
      commitActiveByHost,
      buildHistoryEvictionContext,
      isSessionLive,
      recordTabHistoryVersion,
      getDocumentHistory,
      getHistoryBudgetStats,
      commitDocuments,
      updateTab,
      syncPendingState,
      clearHostError,
    }),
    [
      refs,
      setters,
      syncExternalTransferCount,
      recordPurgedHostWatermark,
      allocateAuthority,
      bumpTabGen,
      bumpHistoryRevision,
      commitActiveByHost,
      buildHistoryEvictionContext,
      isSessionLive,
      recordTabHistoryVersion,
      getDocumentHistory,
      getHistoryBudgetStats,
      commitDocuments,
      updateTab,
      syncPendingState,
      clearHostError,
    ],
  );

  const mutationProtection = useEditorMutationProtection({ core });
  const {
    hasActiveEditAuthority,
    getSessionConfirmedInvalidations,
    acknowledgeDirectoryRefresh,
    beginFileMutationExecution,
    markFileMutationDispatched,
    retainDispatchedFileMutationOnDispose,
    settleFileMutationExecution,
    endFileMutationExecution,
    recordHostUnresolvedFileMutation,
    getHostRetainedUnresolvedMutations,
    resolveHostRetainedUnresolvedMutations,
    hasUnresolvedMutationFence,
  } = mutationProtection;

  const {
    commitExternalEdit,
    reserveExternalEdit,
    releaseExternalEdit,
    abandonExternalEdit,
    abandonExternalAuthority,
    registerExternalEdit,
    settleExternalSave,
    beginExternalOperation,
    setExternalApprovalPending,
    endExternalOperation,
    bindExternalTransferJob,
    replaceExternalAuthority,
    retireExternalEdit,
    unregisterExternalEdit,
    setExternalEditDirty,
  } = useExternalEditCoordinator({ core, mutationProtection });

  const {
    setCloseAdmissionFrozen,
    isCloseAdmissionFrozen,
    selectDocument,
    setDocumentLanguage,
    canCloseTab,
    getUnsavedWorkSummary,
    getProtectedWorkSnapshot,
    getSessionProtectionSnapshot,
    getHostProtectedWork,
    getLifecycleDiagnostics,
    canPurgeHost,
    closeDocument,
    closeHostDocuments,
    cancelOpen,
    registerHost,
    syncRegisteredHosts,
    purgeHost,
  } = useEditorProtectionSnapshots({ core, mutationProtection });

  const {
    settleSaveAttempt,
    settleTransferJobRecord,
    syncTransfers,
    syncHostConnection,
  } = useEditorTransferAndConnectionSync({
    core,
    documents,
    activeExternalTransferCount,
    mutationProtection,
    settleExternalSave,
  });

  const {
    openDocument,
    promoteToEditable,
    openEditableDocument,
    updateEditableBuffer,
    captureLocalDraftCheckpoint,
    applyDetachedDraftSync,
    setDetachedPresentationState,
  } = useEditorDocumentOpenAndBuffer({ core, mutationProtection });

  const {
    findBlockingUnreleasedAuthority,
    hasPendingRecoveryForDestination,
    hasOtherLiveAuthorityForDestination,
    prepareSave,
    cancelSavePreparation,
    executeSave,
    reloadDocument,
    discardChanges,
  } = useEditorSaveAndReload({
    core,
    mutationProtection,
    settleSaveAttempt,
    settleTransferJobRecord,
  });

  const {
    restoreHistoryVersion,
    updateConflictRecoveryDraft,
    cancelConflictRecovery,
    startConflictRecovery,
    applyConflictRecovery,
  } = useEditorHistoryAndConflictRecovery({
    core,
    mutationProtection,
    findBlockingUnreleasedAuthority,
    hasPendingRecoveryForDestination,
    hasOtherLiveAuthorityForDestination,
  });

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
      getHostRetainedUnresolvedMutations,
      resolveHostRetainedUnresolvedMutations,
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
      dismissAuditWarning,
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
      getHostRetainedUnresolvedMutations,
      resolveHostRetainedUnresolvedMutations,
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
      dismissAuditWarning,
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
