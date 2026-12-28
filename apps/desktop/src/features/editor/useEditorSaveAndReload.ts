import { useCallback, useMemo } from 'react';
import type { AuthorityFenceRecord } from './editorLifecycle';
import { sameSessionTuple, tabSession } from './editorRegistryHelpers';
import type { EditorRegistryCore, SessionOwnerTuple } from './editorRegistryTypes';
import type {
  DestinationAuthorityQueries,
  SaveAndReloadMutationDeps,
} from './editorSaveAndReloadHelpers';
import { useEditorDocumentReload } from './useEditorDocumentReload';
import { useEditorSaveExecution } from './useEditorSaveExecution';
import { useEditorSavePreparation } from './useEditorSavePreparation';
import type { useEditorTransferAndConnectionSync } from './useEditorTransferAndConnectionSync';

export type { SaveAndReloadMutationDeps } from './editorSaveAndReloadHelpers';

export interface UseEditorSaveAndReloadParams {
  readonly core: EditorRegistryCore;
  readonly mutationProtection: SaveAndReloadMutationDeps;
  readonly settleSaveAttempt: ReturnType<typeof useEditorTransferAndConnectionSync>['settleSaveAttempt'];
  readonly settleTransferJobRecord: ReturnType<typeof useEditorTransferAndConnectionSync>['settleTransferJobRecord'];
}

export function useEditorSaveAndReload({
  core,
  mutationProtection,
  settleSaveAttempt,
  settleTransferJobRecord,
}: UseEditorSaveAndReloadParams) {
  const {
    documentsRef,
    activeRecoveryByTabRef,
    unreleasedAuthoritiesRef,
    externalReservationsRef,
    externalEditsRef,
  } = core.refs;
  const { isSessionLive } = core;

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
    [isSessionLive, unreleasedAuthoritiesRef],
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
    [activeRecoveryByTabRef, isSessionLive],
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
    [documentsRef, externalEditsRef, externalReservationsRef, isSessionLive],
  );

  const destinationQueries: DestinationAuthorityQueries = useMemo(
    () => ({
      findBlockingUnreleasedAuthority,
      hasPendingRecoveryForDestination,
      hasOtherLiveAuthorityForDestination,
    }),
    [
      findBlockingUnreleasedAuthority,
      hasOtherLiveAuthorityForDestination,
      hasPendingRecoveryForDestination,
    ],
  );

  const { prepareSave, cancelSavePreparation } = useEditorSavePreparation({
    core,
    mutationProtection,
    destinationQueries,
  });
  const { executeSave } = useEditorSaveExecution({
    core,
    mutationProtection,
    settleSaveAttempt,
    settleTransferJobRecord,
  });
  const { reloadDocument, discardChanges } = useEditorDocumentReload({
    core,
    mutationProtection,
  });

  return {
    findBlockingUnreleasedAuthority,
    hasPendingRecoveryForDestination,
    hasOtherLiveAuthorityForDestination,
    prepareSave,
    cancelSavePreparation,
    executeSave,
    reloadDocument,
    discardChanges,
  };
}
