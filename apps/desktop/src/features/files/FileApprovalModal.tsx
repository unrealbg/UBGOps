import type { ConflictPolicy } from '@ubgops/protocol';
import { Button, Modal, Notice } from '@ubgops/ui';
import { formatTransferBytes, type Approval, type EntryDialog } from './filesWorkspaceTypes';

export interface EntryDialogModalProps {
  dialog: Exclude<EntryDialog, null>;
  connected: boolean;
  canMutate: boolean;
  onChangeValue: (next: Exclude<EntryDialog, null>) => void;
  onClose: () => void;
  onSubmit: () => void;
}

export function EntryDialogModal({
  dialog,
  connected,
  canMutate,
  onChangeValue,
  onClose,
  onSubmit,
}: EntryDialogModalProps) {
  return (
    <Modal
      title={
        dialog.type === 'mkdir'
          ? 'Create remote directory'
          : dialog.type === 'createFile'
            ? 'Create remote file'
            : 'Rename remote entry'
      }
      onClose={onClose}
    >
      <label className="field">
        <span>Name</span>
        <input
          autoFocus
          value={dialog.value}
          onChange={(event) => onChangeValue({ ...dialog, value: event.target.value })}
        />
      </label>
      <p className="dialog-description">
        {dialog.type === 'createFile'
          ? 'Creates an empty UTF-8 file (mode 0644). Fails safely if the file already exists.'
          : 'The operation will be prepared as an immutable plan. Rename never overwrites an existing destination.'}
      </p>
      {!connected && (
        <Notice tone="warning">Host disconnected. Reconnect before planning this operation.</Notice>
      )}
      <div className="modal-actions">
        <Button onClick={onClose}>Cancel</Button>
        <Button
          variant="primary"
          disabled={!dialog.value || !canMutate}
          onClick={onSubmit}
        >
          {dialog.type === 'createFile' ? 'Create file' : 'Review plan'}
        </Button>
      </div>
    </Modal>
  );
}

export interface FileApprovalModalProps {
  hostDisplayName: string;
  liveApproval: Approval;
  conflictPolicy: ConflictPolicy;
  replanningConflict: boolean;
  onReplanConflictPolicy: (nextPolicy: ConflictPolicy) => void;
  onDiscard: () => void;
  onExecute: () => void;
}

export function FileApprovalModal({
  hostDisplayName,
  liveApproval,
  conflictPolicy,
  replanningConflict,
  onReplanConflictPolicy,
  onDiscard,
  onExecute,
}: FileApprovalModalProps) {
  return (
    <Modal title="Approve file operation" onClose={onDiscard}>
      <p className="dialog-description">
        Host: <strong>{hostDisplayName}</strong>. This one-time approval expires at{' '}
        {new Date(liveApproval.plans[0]!.expiresAt).toLocaleTimeString()}.
      </p>
      {liveApproval.heldGrant &&
        liveApproval.plans.some(
          (plan) =>
            plan.items.some((item) => item.hasConflict) ||
            (plan.treeSummary?.conflictCount ?? 0) > 0,
        ) && (
        <div className="files-conflict-policy" data-testid="files-conflict-policy">
          <label className="field">
            <span>If destination already exists</span>
            <select
              aria-label="Conflict resolution"
              value={liveApproval.plans[0]?.conflictPolicy ?? conflictPolicy}
              disabled={replanningConflict}
              onChange={(event) => {
                onReplanConflictPolicy(event.target.value as ConflictPolicy);
              }}
            >
              <option value="skip">Skip existing</option>
              <option value="keepBoth">Keep both</option>
              <option value="replace">Replace existing</option>
            </select>
          </label>
        </div>
      )}
      {liveApproval.plans.map((plan) => (
        <div className="file-plan" key={plan.id}>
          <strong>
            {plan.kind} · {plan.risk}
            {plan.conflictPolicy ? ` · Conflict: ${plan.conflictPolicy}` : ''}
          </strong>
          {plan.treeSummary && (
            <dl className="files-tree-summary" data-testid="files-tree-summary">
              <dt>Folder</dt>
              <dd>{plan.treeSummary.rootDisplay}</dd>
              <dt>Directories</dt>
              <dd>{plan.treeSummary.totalDirectories}</dd>
              <dt>Files</dt>
              <dd>{plan.treeSummary.totalFiles}</dd>
              <dt>Total size</dt>
              <dd>{formatTransferBytes(plan.treeSummary.totalBytes)}</dd>
              <dt>Destination</dt>
              <dd className="mono">{plan.treeSummary.destinationDisplay}</dd>
              {plan.treeSummary.conflictCount > 0 && (
                <>
                  <dt>Conflicts</dt>
                  <dd>{plan.treeSummary.conflictCount}</dd>
                </>
              )}
            </dl>
          )}
          {plan.items.map((item, index) => (
            <div key={index}>
              <code>{item.sourceDisplay}</code> → <code>{item.destinationDisplay}</code>
              {item.sizeBytes && ` · ${item.sizeBytes} bytes`}
              {item.hasConflict && (
                <span className="files-conflict-badge">
                  {item.action === 'replaceExisting'
                    ? 'Replace'
                    : item.action === 'keepBoth'
                      ? 'Keep both'
                      : item.action === 'skip'
                        ? 'Skip'
                        : 'Conflict'}
                </span>
              )}
            </div>
          ))}
        </div>
      ))}
      {liveApproval.openDocumentWarnings?.length ? (
        <Notice tone="warning" data-testid="files-open-doc-warning">
          {liveApproval.openDocumentWarnings.join(' ')}
        </Notice>
      ) : null}
      {liveApproval.plans.some((plan) => plan.kind === 'delete') && (
        <Notice>
          Delete is permanent. Directories must be empty; symbolic links are removed without
          following their target.
        </Notice>
      )}
      <div className="modal-actions">
        <Button onClick={onDiscard}>Cancel</Button>
        <Button
          variant={
            liveApproval.plans.some(
              (plan) =>
                plan.kind === 'delete' ||
                plan.items.some((item) => item.action === 'replaceExisting'),
            )
              ? 'danger'
              : 'primary'
          }
          disabled={replanningConflict}
          onClick={onExecute}
        >
          Approve and execute
        </Button>
      </div>
    </Modal>
  );
}
