import { useState } from 'react';
import type { SftpSessionInfo } from '@ubgops/protocol';
import { Badge, Button, Modal, Notice } from '@ubgops/ui';
import { canonicalDisplayPath } from '../editor/editorLifecycle';
import type { RetainedHostMutationProtection } from '../editor/ReadOnlyEditorRegistry';

export interface FilesUnresolvedMutationsModalProps {
  readonly hostDisplayName: string;
  readonly entries: readonly RetainedHostMutationProtection[];
  readonly overflowed: boolean;
  readonly overflowReason: string | null;
  readonly currentSftp: SftpSessionInfo | null;
  readonly onResolve: (keys?: readonly string[]) => void;
  readonly onClose: () => void;
}

function formatOperationLabel(entry: RetainedHostMutationProtection): string {
  if (entry.operation === 'delete') return 'Delete';
  if (entry.operation === 'rename') return 'Rename';
  if (entry.operation === 'editorSave' || entry.source === 'editorSave') return 'Editor save';
  return 'File mutation';
}

export function FilesUnresolvedMutationsModal({
  hostDisplayName,
  entries,
  overflowed,
  overflowReason,
  currentSftp,
  onResolve,
  onClose,
}: FilesUnresolvedMutationsModalProps) {
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(
    () => new Set(entries.map((entry) => entry.key)),
  );
  const [confirmedCheckedRemote, setConfirmedCheckedRemote] = useState(false);

  const selectedCount = entries.filter((entry) => selectedKeys.has(entry.key)).length;
  const allSelected = entries.length > 0 && selectedCount === entries.length;
  const canResolve = confirmedCheckedRemote && (selectedCount > 0 || overflowed);

  function toggleKey(key: string, checked: boolean) {
    setSelectedKeys((current) => {
      const next = new Set(current);
      if (checked) next.add(key);
      else next.delete(key);
      return next;
    });
  }

  function handleResolve() {
    if (!canResolve) return;
    if (allSelected || (overflowed && entries.length === 0)) {
      onResolve(undefined);
      return;
    }
    const keys = entries.filter((entry) => selectedKeys.has(entry.key)).map((entry) => entry.key);
    onResolve(keys);
  }

  return (
    <Modal title="Resolve retained unresolved mutations" onClose={onClose} wide>
      <p className="dialog-description">
        Host: <strong>{hostDisplayName}</strong>. These local safety locks were retained because an
        earlier operation did not receive a confirmed settlement. Clearing a lock only removes the
        local block in UBGOps — it does not undo or replay any change on the remote server.
      </p>
      {overflowed && (
        <Notice tone="warning" data-testid="files-unresolved-overflow-notice">
          {overflowReason ??
            'Retained unresolved-mutation protection reached capacity on this host.'}
        </Notice>
      )}
      {entries.length > 0 ? (
        <div className="files-unresolved-list" data-testid="files-unresolved-list">
          {entries.map((entry) => {
            const isCurrentSession =
              currentSftp !== null &&
              entry.hostSessionId === currentSftp.hostSessionId &&
              entry.sftpSessionId === currentSftp.id;
            const operationLabel = formatOperationLabel(entry);
            return (
              <label key={entry.key} className="files-unresolved-item">
                <input
                  type="checkbox"
                  checked={selectedKeys.has(entry.key)}
                  onChange={(event) => toggleKey(entry.key, event.target.checked)}
                />
                <div className="files-unresolved-item-body">
                  <div className="files-unresolved-item-header">
                    <span className="mono files-unresolved-path">
                      {canonicalDisplayPath(entry.path)}
                    </span>
                    <div className="files-unresolved-badges">
                      <Badge tone="warning">{operationLabel}</Badge>
                      <Badge tone={isCurrentSession ? 'warning' : 'neutral'}>
                        {isCurrentSession ? 'Current session' : 'Earlier session'}
                      </Badge>
                      {entry.terminalOutcomeUnknown && <Badge tone="danger">Outcome unknown</Badge>}
                    </div>
                  </div>
                  <div className="files-unresolved-reason">{entry.reason}</div>
                  <div className="files-unresolved-meta">
                    Recorded at {new Date(entry.createdAtMs).toLocaleTimeString()}
                    {entry.expectedDestinationDisplay
                      ? ` · Target: ${canonicalDisplayPath(entry.expectedDestinationDisplay)}`
                      : ''}
                  </div>
                </div>
              </label>
            );
          })}
        </div>
      ) : (
        <p className="dialog-description">
          No individual retained mutation entries remain. Confirm below to clear the capacity
          overflow state on this host.
        </p>
      )}
      <label className="files-unresolved-confirm">
        <input
          type="checkbox"
          checked={confirmedCheckedRemote}
          onChange={(event) => setConfirmedCheckedRemote(event.target.checked)}
        />
        <span>I have checked the remote server state for the selected path(s)</span>
      </label>
      <div className="modal-actions">
        <Button onClick={onClose}>Cancel</Button>
        <Button variant="danger" disabled={!canResolve} onClick={handleResolve}>
          Resolve &amp; clear
        </Button>
      </div>
    </Modal>
  );
}
