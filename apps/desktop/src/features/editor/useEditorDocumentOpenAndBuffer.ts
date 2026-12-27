import {
  useCallback,
} from 'react';
import type {
  SftpSessionInfo,
} from '@ubgops/protocol';
import {
  applicationError,
  filesApi,
} from '../../api/client';
import type {
  DetachedPresentationProtectionState,
} from '../files/filesWorkspaceSync';
import {
  canonicalDisplayPath,
  MAX_UNRESOLVED_AUTHORITY_FENCES,
} from './editorLifecycle';
import {
  displayNameFromPath,
  formatMutationProtectionReason,
  nextRequestId,
  ownerTuple,
  sameSessionTuple,
} from './editorRegistryHelpers';
import {
  type DocumentEditState,
  type EditorAuthorityHandle,
  type EditorRegistryCore,
  type InternalPendingEditOpen,
  type InternalPendingOpen,
  MAX_READONLY_DOCUMENTS,
  type ReadOnlyDocumentTab,
} from './editorRegistryTypes';
import {
  detectRemoteFileLanguage,
} from './languageDetection';
import {
  validateEditableText,
} from './textCodec';
import type {
  useEditorMutationProtection,
} from './useEditorMutationProtection';

export type OpenAndBufferMutationDeps = Pick<
  ReturnType<typeof useEditorMutationProtection>,
  | 'fenceOrDiscardAbandonedAuthority'
  | 'findActiveFileMutationConflict'
  | 'findConflictingMutationProtection'
  | 'hasActiveEditAuthority'
  | 'isFenceBudgetExhausted'
>;

export interface UseEditorDocumentOpenAndBufferParams {
  readonly core: EditorRegistryCore;
  readonly mutationProtection: OpenAndBufferMutationDeps;
}

export function useEditorDocumentOpenAndBuffer({ core, mutationProtection }: UseEditorDocumentOpenAndBufferParams) {
  const {
    detachedPresentationRef,
    documentsRef,
    historyStoreRef,
    pendingRef,
    pendingEditOpenRef,
    opGenByTabRef,
    externalReservationsRef,
    externalEditsRef,
    closeAdmissionFrozenRef,
    mountedRef,
  } = core.refs;

  const {
    setErrorsByHost,
    setProtectedWorkVersion,
  } = core.setters;

  const {
    allocateAuthority,
    bumpTabGen,
    commitActiveByHost,
    isSessionLive,
    recordTabHistoryVersion,
    commitDocuments,
    updateTab,
    syncPendingState,
    clearHostError,
  } = core;

  const {
    fenceOrDiscardAbandonedAuthority,
    findActiveFileMutationConflict,
    findConflictingMutationProtection,
    hasActiveEditAuthority,
    isFenceBudgetExhausted,
  } = mutationProtection;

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
          auditWarning: null,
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
    [clearHostError, closeAdmissionFrozenRef, commitActiveByHost, commitDocuments, documentsRef, findActiveFileMutationConflict, isSessionLive, mountedRef, pendingEditOpenRef, pendingRef, recordTabHistoryVersion, setErrorsByHost, syncPendingState],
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
    [allocateAuthority, bumpTabGen, closeAdmissionFrozenRef, commitDocuments, documentsRef, externalEditsRef, externalReservationsRef, fenceOrDiscardAbandonedAuthority, findConflictingMutationProtection, hasActiveEditAuthority, isFenceBudgetExhausted, isSessionLive, mountedRef, opGenByTabRef, pendingEditOpenRef, recordTabHistoryVersion, setErrorsByHost, updateTab],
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
          auditWarning: null,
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
    [allocateAuthority, clearHostError, closeAdmissionFrozenRef, commitActiveByHost, commitDocuments, documentsRef, externalEditsRef, externalReservationsRef, fenceOrDiscardAbandonedAuthority, findConflictingMutationProtection, hasActiveEditAuthority, isFenceBudgetExhausted, isSessionLive, mountedRef, pendingEditOpenRef, pendingRef, promoteToEditable, recordTabHistoryVersion, setErrorsByHost, syncPendingState],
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
    [closeAdmissionFrozenRef, documentsRef, mountedRef, updateTab],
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
    [documentsRef, historyStoreRef, recordTabHistoryVersion],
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
    [applyEditableBufferUpdate, closeAdmissionFrozenRef, documentsRef, updateTab],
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
    [detachedPresentationRef, mountedRef, setProtectedWorkVersion],
  );

  return {
    openDocument,
    promoteToEditable,
    openEditableDocument,
    applyEditableBufferUpdate,
    updateEditableBuffer,
    captureLocalDraftCheckpoint,
    applyDetachedDraftSync,
    setDetachedPresentationState,
  };
}
