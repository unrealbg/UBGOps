import { Button, Modal, Notice, Spinner } from '@ubgops/ui';
import type { ProtectedWorkSnapshot } from '../features/editor/editorLifecycle';
import type { ClosePromptState } from './appWorkspaceTypes';

export function AppWindowCloseModal({
  closePrompt,
  liveSnapshot,
  resolvingClose,
  onCancelClose,
  onConfirmDiscardClose,
}: {
  closePrompt: ClosePromptState;
  liveSnapshot: ProtectedWorkSnapshot;
  resolvingClose: boolean;
  onCancelClose: () => void;
  onConfirmDiscardClose: () => void;
}) {
  const blockedByActiveOp = liveSnapshot.unbypassableActiveCount > 0;
  const hasOutcomeUnknown =
    liveSnapshot.outcomeUnknownCount > 0 || liveSnapshot.unresolvedFenceCount > 0;
  const totalDirty = liveSnapshot.dirtyTabCount + liveSnapshot.dirtyExternalCount;
  const isCommitted = closePrompt.phase === 'committed';
  const isReconciling = closePrompt.phase === 'reconciling';
  const hasChallenge = closePrompt.challenge !== null;

  const activeOpParts = [
    liveSnapshot.inFlightSaveCount > 0 ? `${liveSnapshot.inFlightSaveCount} saving` : '',
    liveSnapshot.pendingRefreshCount > 0 ? `${liveSnapshot.pendingRefreshCount} refreshing` : '',
    liveSnapshot.pendingReloadCount > 0 ? `${liveSnapshot.pendingReloadCount} reloading` : '',
    liveSnapshot.pendingOpenCount > 0 ? `${liveSnapshot.pendingOpenCount} opening` : '',
    liveSnapshot.pendingCleanupCount > 0 ? `${liveSnapshot.pendingCleanupCount} cleaning up` : '',
  ].filter(Boolean);

  return (
    <Modal title="Confirm closing UBGOps" onClose={onCancelClose}>
      {closePrompt.error && <Notice>{closePrompt.error}</Notice>}
      {isCommitted ? (
        <div className="loading-inline">
          <Spinner />
          <span>Closing UBGOps… Native window shutdown is in progress.</span>
        </div>
      ) : isReconciling ? (
        <div className="loading-inline">
          <Spinner />
          <span>Checking native window close status…</span>
        </div>
      ) : blockedByActiveOp ? (
        <Notice>
          <strong>Cannot close right now:</strong> A remote editor operation is still active (
          {activeOpParts.join(', ')}
          ). Return to the editor and wait for the operation to settle before quitting.
        </Notice>
      ) : (
        <>
          {hasOutcomeUnknown && (
            <Notice>
              <strong>Unconfirmed remote save or unsettled write authority:</strong>{' '}
              {liveSnapshot.outcomeUnknownCount} file
              {liveSnapshot.outcomeUnknownCount === 1 ? ' has' : 's have'} an unconfirmed save
              outcome
              {liveSnapshot.unresolvedFenceCount > 0
                ? ` and ${liveSnapshot.unresolvedFenceCount} unsettled write lock${liveSnapshot.unresolvedFenceCount === 1 ? '' : 's'}`
                : ''}
              . Verify the remote file before quitting, or discard and close anyway.
            </Notice>
          )}
          {totalDirty > 0 && (
            <p className="dialog-description">
              You have <strong>{totalDirty}</strong> unsaved edited file
              {totalDirty === 1 ? '' : 's'}
              {liveSnapshot.dirtyTabCount > 0 && liveSnapshot.dirtyExternalCount > 0
                ? ` (${liveSnapshot.dirtyTabCount} in Monaco, ${liveSnapshot.dirtyExternalCount} in the quick editor)`
                : ''}
              . Closing now will discard those local edits.
            </p>
          )}
          {!hasOutcomeUnknown && totalDirty === 0 && !closePrompt.error && (
            <p className="dialog-description">
              Protected editor work has settled. You can safely close or return to the editor.
            </p>
          )}
        </>
      )}
      {!isCommitted && !isReconciling && (
        <div className="modal-actions">
          <Button disabled={resolvingClose} onClick={onCancelClose}>
            {hasChallenge ? 'Return to editor' : 'Retry status check'}
          </Button>
          {hasChallenge && !blockedByActiveOp && (
            <Button
              variant="danger"
              disabled={resolvingClose}
              onClick={onConfirmDiscardClose}
            >
              {hasOutcomeUnknown
                ? 'Discard and close anyway'
                : totalDirty > 0
                  ? 'Discard unsaved edits and close'
                  : 'Close UBGOps'}
            </Button>
          )}
        </div>
      )}
    </Modal>
  );
}
