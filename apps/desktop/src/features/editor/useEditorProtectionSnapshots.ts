import {
  useCallback,
} from 'react';
import {
  filesApi,
} from '../../api/client';
import {
  MAX_UNRESOLVED_AUTHORITY_FENCES,
  mutationDestinationKey,
} from './editorLifecycle';
import {
  bestEffortDiscardPlan,
  closureGuardReason,
  disposeRetainedModel,
  effectiveTabAuthority,
  sameSessionTuple,
  unbypassableCloseReason,
} from './editorRegistryHelpers';
import {
  type EditorLifecycleDiagnostics,
  type EditorRegistryCore,
  MAX_RETAINED_HOST_UNRESOLVED_MUTATIONS,
  MAX_TRACKED_RETAINED_MUTATION_HOSTS,
  type ProtectedWorkSnapshot,
  type ReadOnlyDocumentTab,
  type SessionExternalEditSnapshot,
  type SessionOwnerTuple,
  type SessionProtectionSnapshot,
  type UnsavedWorkSummary,
} from './editorRegistryTypes';
import {
  getLanguageById,
} from './languageDetection';
import type {
  useEditorMutationProtection,
} from './useEditorMutationProtection';

export type ProtectionSnapshotMutationDeps = Pick<
  ReturnType<typeof useEditorMutationProtection>,
  | 'countOccupiedCapacityHosts'
  | 'countRetainedHostBuckets'
  | 'fenceOrDiscardAbandonedAuthority'
  | 'getHostReservedMutationSlots'
  | 'getReservedAuthoritySlots'
  | 'releaseMutationCapacity'
  | 'retireHostSessionKeys'
  | 'syncMutationFenceState'
>;

export interface UseEditorProtectionSnapshotsParams {
  readonly core: EditorRegistryCore;
  readonly mutationProtection: ProtectionSnapshotMutationDeps;
}

export function useEditorProtectionSnapshots({ core, mutationProtection }: UseEditorProtectionSnapshotsParams) {
  const {
    detachedPresentationRef,
    confirmedDirInvalidationsBySessionRef,
    retainedHostUnresolvedByHostRef,
    globalHostCapacityInvariantViolatedRef,
    activeFileMutationReservationsRef,
    documentsRef,
    historyStoreRef,
    pendingRef,
    pendingEditOpenRef,
    activeRecoveryByTabRef,
    activeSaveAttemptByTabRef,
    activeRefreshByTabRef,
    activeReloadByTabRef,
    settledJobHistoryRef,
    unreleasedAuthoritiesRef,
    unresolvedMutationFencesRef,
    peakUnresolvedFencesRef,
    opGenByTabRef,
    externalReservationsRef,
    externalEditsRef,
    externalDirtyIdsRef,
    sessionByHostRef,
    purgedHostWatermarksRef,
    globalHighestObservedRevisionRef,
    registeredHostIdsRef,
    explicitlyAdmittedHostsRef,
    retiredSessionKeysRef,
    closeAdmissionFrozenRef,
    mountedRef,
  } = core.refs;

  const {
    setErrorsByHost,
    setCloseAdmissionFrozenState,
    setProtectedWorkVersion,
  } = core.setters;

  const {
    syncExternalTransferCount,
    recordPurgedHostWatermark,
    bumpTabGen,
    bumpHistoryRevision,
    commitActiveByHost,
    isSessionLive,
    commitDocuments,
    updateTab,
    syncPendingState,
  } = core;

  const {
    countOccupiedCapacityHosts,
    countRetainedHostBuckets,
    fenceOrDiscardAbandonedAuthority,
    getHostReservedMutationSlots,
    getReservedAuthoritySlots,
    releaseMutationCapacity,
    retireHostSessionKeys,
    syncMutationFenceState,
  } = mutationProtection;

  const setCloseAdmissionFrozen = useCallback((frozen: boolean) => {
    closeAdmissionFrozenRef.current = frozen;
    if (mountedRef.current) {
      setCloseAdmissionFrozenState(frozen);
    }
  }, [closeAdmissionFrozenRef, mountedRef, setCloseAdmissionFrozenState]);

  const isCloseAdmissionFrozen = useCallback(() => closeAdmissionFrozenRef.current, [closeAdmissionFrozenRef]);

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
  }, [documentsRef]);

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
  }, [documentsRef, externalEditsRef]);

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
  }, [documentsRef, externalDirtyIdsRef, externalEditsRef, externalReservationsRef, isSessionLive, pendingEditOpenRef, pendingRef, unreleasedAuthoritiesRef, unresolvedMutationFencesRef]);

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
    [countOccupiedCapacityHosts, countRetainedHostBuckets, detachedPresentationRef, documentsRef, externalDirtyIdsRef, externalEditsRef, externalReservationsRef, getHostReservedMutationSlots, globalHostCapacityInvariantViolatedRef, pendingEditOpenRef, pendingRef, retainedHostUnresolvedByHostRef, unreleasedAuthoritiesRef, unresolvedMutationFencesRef],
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
    [documentsRef, externalDirtyIdsRef, externalEditsRef, externalReservationsRef, isSessionLive, unreleasedAuthoritiesRef, unresolvedMutationFencesRef],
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
  }, [activeRefreshByTabRef, activeReloadByTabRef, activeSaveAttemptByTabRef, getReservedAuthoritySlots, peakUnresolvedFencesRef, purgedHostWatermarksRef, retiredSessionKeysRef, settledJobHistoryRef, unreleasedAuthoritiesRef, unresolvedMutationFencesRef]);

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
    [activeFileMutationReservationsRef, activeRecoveryByTabRef, activeRefreshByTabRef, activeReloadByTabRef, activeSaveAttemptByTabRef, documentsRef, externalEditsRef, externalReservationsRef, isSessionLive, pendingEditOpenRef, pendingRef, unreleasedAuthoritiesRef, unresolvedMutationFencesRef],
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
    [activeRecoveryByTabRef, activeRefreshByTabRef, activeReloadByTabRef, activeSaveAttemptByTabRef, bumpHistoryRevision, bumpTabGen, fenceOrDiscardAbandonedAuthority, historyStoreRef, opGenByTabRef, pendingEditOpenRef, releaseMutationCapacity],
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
    [commitActiveByHost, commitDocuments, documentsRef, mountedRef, releaseClosedTabResources, setErrorsByHost, updateTab],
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
    [commitActiveByHost, commitDocuments, documentsRef, releaseClosedTabResources],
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
    [documentsRef, mountedRef, removeHostDocumentsInternal, setErrorsByHost, updateTab],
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
    [pendingRef, syncPendingState],
  );

  const registerHost = useCallback((hostId: string) => {
    purgedHostWatermarksRef.current.delete(hostId);
    explicitlyAdmittedHostsRef.current.add(hostId);
    if (registeredHostIdsRef.current !== null) {
      registeredHostIdsRef.current.add(hostId);
    }
  }, [explicitlyAdmittedHostsRef, purgedHostWatermarksRef, registeredHostIdsRef]);

  const syncRegisteredHosts = useCallback(
    (hostIds: readonly string[]) => {
      const nextSet = new Set(hostIds);
      registeredHostIdsRef.current = nextSet;
      if (historyStoreRef.current.clearUnregisteredHosts(nextSet)) {
        bumpHistoryRevision();
      }
    },
    [bumpHistoryRevision, historyStoreRef, registeredHostIdsRef],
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
    [activeFileMutationReservationsRef, activeRecoveryByTabRef, activeRefreshByTabRef, activeReloadByTabRef, activeSaveAttemptByTabRef, bumpHistoryRevision, confirmedDirInvalidationsBySessionRef, documentsRef, explicitlyAdmittedHostsRef, externalDirtyIdsRef, externalEditsRef, externalReservationsRef, globalHighestObservedRevisionRef, globalHostCapacityInvariantViolatedRef, historyStoreRef, mountedRef, pendingEditOpenRef, pendingRef, recordPurgedHostWatermark, registeredHostIdsRef, removeHostDocumentsInternal, retainedHostUnresolvedByHostRef, retireHostSessionKeys, sessionByHostRef, setErrorsByHost, setProtectedWorkVersion, syncExternalTransferCount, syncMutationFenceState, syncPendingState, unreleasedAuthoritiesRef, unresolvedMutationFencesRef],
  );

  return {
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
    releaseClosedTabResources,
    closeDocument,
    removeHostDocumentsInternal,
    closeHostDocuments,
    cancelOpen,
    registerHost,
    syncRegisteredHosts,
    purgeHost,
  };
}
