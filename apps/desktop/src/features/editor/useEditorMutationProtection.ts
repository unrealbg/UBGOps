import {
  useCallback,
} from 'react';
import {
  filesApi,
} from '../../api/client';
import {
  parentRemotePath,
} from '../files/remotePath';
import {
  authorityFenceKey,
  canonicalDisplayPath,
  MAX_UNRESOLVED_AUTHORITY_FENCES,
  mutationDestinationKey,
  retiredHostSessionKey,
  retiredSftpSessionKey,
} from './editorLifecycle';
import {
  effectiveTabAuthority,
  formatMutationProtectionReason,
  isWriteAuthorityActiveOnTab,
  nextRequestId,
  ownerTuple,
  pathsConflictConservatively,
  sameSessionTuple,
} from './editorRegistryHelpers';
import {
  type ActiveCapacityReservation,
  type ActiveFileMutationReservation,
  type ConfirmedDirectoryInvalidation,
  type EditorAuthorityHandle,
  type EditorRegistryCore,
  MAX_ACTIVE_FILE_MUTATION_RESERVATIONS,
  MAX_CONFIRMED_DIR_INVALIDATIONS_PER_SESSION,
  MAX_RETAINED_HOST_UNRESOLVED_MUTATIONS,
  MAX_TRACKED_INVALIDATION_SESSIONS,
  MAX_TRACKED_RETAINED_MUTATION_HOSTS,
  type MutationProtectionConflict,
  type RetainedHostMutationProtection,
  type SessionConfirmedInvalidationSnapshot,
  type SessionOwnerTuple,
} from './editorRegistryTypes';

export interface UseEditorMutationProtectionParams {
  readonly core: EditorRegistryCore;
}

export function useEditorMutationProtection({ core }: UseEditorMutationProtectionParams) {
  const {
    confirmedSaveSeqRef,
    confirmedDirInvalidationsBySessionRef,
    confirmedSessionOverflowSeqRef,
    retainedHostUnresolvedByHostRef,
    globalHostCapacityInvariantViolatedRef,
    activeFileMutationReservationsRef,
    settledFileMutationsRef,
    documentsRef,
    pendingEditOpenRef,
    activeRecoveryByTabRef,
    activeSaveAttemptByTabRef,
    activeRefreshByTabRef,
    activeReloadByTabRef,
    unreleasedAuthoritiesRef,
    unresolvedMutationFencesRef,
    peakUnresolvedFencesRef,
    nextSaveOpIdRef,
    externalReservationsRef,
    externalEditsRef,
    sessionByHostRef,
    retiredSessionKeysRef,
    closeAdmissionFrozenRef,
    mountedRef,
  } = core.refs;

  const {
    setUnresolvedMutationFences,
    setConfirmedSaveSignal,
    setConfirmedSaveRevision,
    setProtectedWorkVersion,
  } = core.setters;

  const {
    allocateAuthority,
    isSessionLive,
  } = core;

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
    [retiredSessionKeysRef],
  );

  const syncMutationFenceState = useCallback(() => {
    if (!mountedRef.current) return;
    setUnresolvedMutationFences(Array.from(unresolvedMutationFencesRef.current.values()));
    setProtectedWorkVersion((version) => version + 1);
  }, [mountedRef, setProtectedWorkVersion, setUnresolvedMutationFences, unresolvedMutationFencesRef]);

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
  }, [peakUnresolvedFencesRef, unreleasedAuthoritiesRef, unresolvedMutationFencesRef]);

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
  }, [documentsRef, externalEditsRef, externalReservationsRef, isSessionLive, pendingEditOpenRef, unreleasedAuthoritiesRef, unresolvedMutationFencesRef]);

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
    [unreleasedAuthoritiesRef, updatePeakUnresolvedFences],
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
  }, [globalHostCapacityInvariantViolatedRef, retainedHostUnresolvedByHostRef]);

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
  }, [globalHostCapacityInvariantViolatedRef, retainedHostUnresolvedByHostRef]);

  const countOccupiedCapacityHosts = useCallback((): number => {
    pruneAllEmptyHostBuckets();
    return retainedHostUnresolvedByHostRef.current.size;
  }, [pruneAllEmptyHostBuckets, retainedHostUnresolvedByHostRef]);

  const countRetainedHostBuckets = useCallback((): number => {
    let count = 0;
    for (const bucket of retainedHostUnresolvedByHostRef.current.values()) {
      if (bucket.entries.size > 0 || bucket.overflowed) {
        count += 1;
      }
    }
    return count;
  }, [retainedHostUnresolvedByHostRef]);

  const getHostReservedMutationSlots = useCallback((hostId: string): number => {
    const bucket = retainedHostUnresolvedByHostRef.current.get(hostId);
    if (!bucket) return 0;
    let slots = bucket.entries.size;
    for (const res of bucket.activeReservations.values()) {
      slots += res.requiredSlots;
    }
    return slots;
  }, [retainedHostUnresolvedByHostRef]);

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
    [countOccupiedCapacityHosts, getHostReservedMutationSlots, globalHostCapacityInvariantViolatedRef, retainedHostUnresolvedByHostRef],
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
    [canAdmitHostMutationCapacity, retainedHostUnresolvedByHostRef],
  );

  const releaseMutationCapacity = useCallback(
    (hostId: string, tokenId: string | null | undefined) => {
      if (!tokenId) return;
      const bucket = retainedHostUnresolvedByHostRef.current.get(hostId);
      if (!bucket) return;
      bucket.activeReservations.delete(tokenId);
      pruneEmptyHostBucketIfUnused(hostId);
    },
    [pruneEmptyHostBucketIfUnused, retainedHostUnresolvedByHostRef],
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
    [globalHostCapacityInvariantViolatedRef, pruneAllEmptyHostBuckets, retainedHostUnresolvedByHostRef],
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
    [pruneEmptyHostBucketIfUnused, recordRetainedHostUnresolvedMutation, retainedHostUnresolvedByHostRef],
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
        operation: 'editorSave',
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
    [convertReservedCapacityToRetained, recordRetainedHostUnresolvedMutation, syncMutationFenceState, unresolvedMutationFencesRef, updatePeakUnresolvedFences],
  );

  const removeFenceIfExactGeneration = useCallback((key: string, authorityGeneration: number) => {
    const existing = unreleasedAuthoritiesRef.current.get(key);
    if (existing && existing.authority.authorityGeneration === authorityGeneration) {
      unreleasedAuthoritiesRef.current.delete(key);
    }
  }, [unreleasedAuthoritiesRef]);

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
    [allocateAuthority, isSessionLive, mountedRef, recordAuthorityFence, removeFenceIfExactGeneration, setProtectedWorkVersion, unreleasedAuthoritiesRef],
  );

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
    [activeRecoveryByTabRef, activeRefreshByTabRef, activeReloadByTabRef, activeSaveAttemptByTabRef, documentsRef, externalEditsRef, externalReservationsRef, isSessionLive, pendingEditOpenRef, unreleasedAuthoritiesRef, unresolvedMutationFencesRef],
  );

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
    [activeFileMutationReservationsRef],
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
    [globalHostCapacityInvariantViolatedRef, retainedHostUnresolvedByHostRef],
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
    [findActiveFileMutationConflict, findApplicableRetainedProtection, isSessionLive, unresolvedMutationFencesRef],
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
    [confirmedDirInvalidationsBySessionRef, confirmedSaveSeqRef, confirmedSessionOverflowSeqRef, isSessionLive, mountedRef, setConfirmedSaveRevision, setConfirmedSaveSignal],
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
    [confirmedDirInvalidationsBySessionRef, confirmedSessionOverflowSeqRef, isSessionLive, sessionByHostRef],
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
    [confirmedDirInvalidationsBySessionRef],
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
          operation: mutRes.operation,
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
          operation: mutRes.operation,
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
    [convertReservedCapacityToRetained, mountedRef, nextSaveOpIdRef, setProtectedWorkVersion],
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
    [acquireMutationCapacity, activeFileMutationReservationsRef, closeAdmissionFrozenRef, findConflictingMutationProtection, isSessionLive],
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
    [activeFileMutationReservationsRef, closeAdmissionFrozenRef, isSessionLive],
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
    [activeFileMutationReservationsRef, releaseMutationCapacity, retainDispatchedFileMutation],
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
    [activeFileMutationReservationsRef, mountedRef, pruneEmptyHostBucketIfUnused, releaseMutationCapacity, retainDispatchedFileMutation, retainedHostUnresolvedByHostRef, setProtectedWorkVersion, settledFileMutationsRef],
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
    [activeFileMutationReservationsRef, releaseMutationCapacity, retainDispatchedFileMutation],
  );

  const recordHostUnresolvedFileMutation = useCallback(
    (
      owner: SessionOwnerTuple,
      planId: string,
      sourcePath: string,
      destinationPath: string | undefined,
      reason: string,
      operation: 'delete' | 'rename' = destinationPath ? 'rename' : 'delete',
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
        operation,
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
          operation,
          terminalOutcomeUnknown: true,
          reason,
        });
      }
      if (mountedRef.current) {
        setProtectedWorkVersion((version) => version + 1);
      }
    },
    [mountedRef, nextSaveOpIdRef, recordRetainedHostUnresolvedMutation, setProtectedWorkVersion],
  );

  const getHostRetainedUnresolvedMutations = useCallback(
    (hostId: string) => {
      const bucket = retainedHostUnresolvedByHostRef.current.get(hostId);
      return {
        entries: bucket ? Array.from(bucket.entries.values()) : [],
        overflowed: bucket?.overflowed === true,
        overflowReason: bucket?.overflowReason ?? null,
      };
    },
    [retainedHostUnresolvedByHostRef],
  );

  const resolveHostRetainedUnresolvedMutations = useCallback(
    (hostId: string, keys?: readonly string[]): number => {
      const bucket = retainedHostUnresolvedByHostRef.current.get(hostId);
      if (!bucket) return 0;
      const targetKeys =
        keys !== undefined
          ? keys.filter((key) => bucket.entries.has(key))
          : Array.from(bucket.entries.keys());
      let removed = 0;
      for (const entryKey of targetKeys) {
        const entry = bucket.entries.get(entryKey);
        if (!entry) continue;
        bucket.entries.delete(entryKey);
        removed += 1;
        for (const [fenceKey, fence] of unresolvedMutationFencesRef.current.entries()) {
          if (
            fence.hostId === entry.hostId &&
            fence.hostSessionId === entry.hostSessionId &&
            fence.sftpSessionId === entry.sftpSessionId &&
            fence.path === entry.path &&
            fence.saveOpId === entry.saveOpId
          ) {
            unresolvedMutationFencesRef.current.delete(fenceKey);
          }
        }
      }
      if (keys === undefined || bucket.entries.size === 0) {
        bucket.overflowed = false;
        bucket.overflowReason = null;
      }
      pruneEmptyHostBucketIfUnused(hostId);
      syncMutationFenceState();
      return removed;
    },
    [pruneEmptyHostBucketIfUnused, retainedHostUnresolvedByHostRef, syncMutationFenceState, unresolvedMutationFencesRef],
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
    [findApplicableRetainedProtection, isSessionLive, unresolvedMutationFencesRef],
  );

  return {
    retireHostSessionKeys,
    syncMutationFenceState,
    updatePeakUnresolvedFences,
    getReservedAuthoritySlots,
    isFenceBudgetExhausted,
    recordAuthorityFence,
    pruneEmptyHostBucketIfUnused,
    pruneAllEmptyHostBuckets,
    countOccupiedCapacityHosts,
    countRetainedHostBuckets,
    getHostReservedMutationSlots,
    canAdmitHostMutationCapacity,
    acquireMutationCapacity,
    releaseMutationCapacity,
    recordRetainedHostUnresolvedMutation,
    convertReservedCapacityToRetained,
    recordUnresolvedMutationFence,
    removeFenceIfExactGeneration,
    fenceOrDiscardAbandonedAuthority,
    hasActiveEditAuthority,
    findActiveFileMutationConflict,
    findApplicableRetainedProtection,
    findConflictingMutationProtection,
    recordConfirmedSaveInvalidation,
    getSessionConfirmedInvalidations,
    acknowledgeDirectoryRefresh,
    retainDispatchedFileMutation,
    beginFileMutationExecution,
    markFileMutationDispatched,
    retainDispatchedFileMutationOnDispose,
    settleFileMutationExecution,
    endFileMutationExecution,
    recordHostUnresolvedFileMutation,
    getHostRetainedUnresolvedMutations,
    resolveHostRetainedUnresolvedMutations,
    hasUnresolvedMutationFence,
  };
}
