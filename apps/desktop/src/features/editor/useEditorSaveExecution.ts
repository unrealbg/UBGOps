import { useCallback } from 'react';
import type { SftpSessionInfo, TransferJob } from '@ubgops/protocol';
import { applicationError, filesApi } from '../../api/client';
import { canonicalDisplayPath, type SaveAttemptRecord } from './editorLifecycle';
import {
  bestEffortDiscardPlan,
  classifyExecuteRejection,
  formatMutationProtectionReason,
  ownerTuple,
  sameSessionTuple,
} from './editorRegistryHelpers';
import type { EditorAuthorityHandle, EditorRegistryCore } from './editorRegistryTypes';
import type { SaveAndReloadMutationDeps } from './editorSaveAndReloadHelpers';
import type { useEditorTransferAndConnectionSync } from './useEditorTransferAndConnectionSync';

export interface UseEditorSaveExecutionParams {
  readonly core: EditorRegistryCore;
  readonly mutationProtection: SaveAndReloadMutationDeps;
  readonly settleSaveAttempt: ReturnType<typeof useEditorTransferAndConnectionSync>['settleSaveAttempt'];
  readonly settleTransferJobRecord: ReturnType<typeof useEditorTransferAndConnectionSync>['settleTransferJobRecord'];
}

export function useEditorSaveExecution({
  core,
  mutationProtection,
  settleSaveAttempt,
  settleTransferJobRecord,
}: UseEditorSaveExecutionParams) {
  const {
    documentsRef,
    activeSaveAttemptByTabRef,
    activeRefreshByTabRef,
    activeReloadByTabRef,
    nextSaveOpIdRef,
    pollSeqRef,
    closeAdmissionFrozenRef,
  } = core.refs;
  const { bumpTabGen, isSessionLive, updateTab } = core;
  const { acquireMutationCapacity, findConflictingMutationProtection } = mutationProtection;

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

      const conflictingMutationBeforeExecute = findConflictingMutationProtection(
        session,
        target.path,
      );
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
        const execution = await filesApi.execute(owner, pending.plan.id);
        const jobs = Array.isArray(execution?.jobs) ? execution.jobs : [];
        const auditFailed = execution?.auditStatus === 'failed';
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
        const auditWarningMessage = auditFailed
          ? 'The save was accepted, but the local audit record could not be persisted.'
          : null;
        updateTab(documentId, (doc) => {
          if (doc.activeSaveOpId !== saveOpId) return doc;
          return {
            ...doc,
            activeTransferJobId: job.id,
            editDocumentId: null,
            retainedAuthority: null,
            ...(auditWarningMessage ? { auditWarning: auditWarningMessage } : {}),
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
      activeRefreshByTabRef,
      activeReloadByTabRef,
      activeSaveAttemptByTabRef,
      bumpTabGen,
      closeAdmissionFrozenRef,
      documentsRef,
      findConflictingMutationProtection,
      isSessionLive,
      nextSaveOpIdRef,
      pollSeqRef,
      settleSaveAttempt,
      settleTransferJobRecord,
      updateTab,
    ],
  );

  return { executeSave };
}
