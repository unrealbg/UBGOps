import { Fragment } from 'react';
import type { RemoteEntry } from '@ubgops/protocol';
import { Button, Modal } from '@ubgops/ui';
import { formatOctalMode, formatRemotePermissions } from './remotePath';

export interface RemotePropertiesModalProps {
  properties: RemoteEntry;
  permDraftMode: number | null;
  permOctalInput: string;
  permValidationError: string | null;
  permApplyError: string | null;
  applyingPermissions: boolean;
  canMutate: boolean;
  propertiesPermReadOnlyReason: string | null;
  propertiesPermEditable: boolean;
  propertiesCurrentMode: number | null;
  onToggleBit: (bit: number) => void;
  onOctalChange: (value: string) => void;
  onApply: () => void;
  onClose: () => void;
}

export function RemotePropertiesModal({
  properties,
  permDraftMode,
  permOctalInput,
  permValidationError,
  permApplyError,
  applyingPermissions,
  canMutate,
  propertiesPermReadOnlyReason,
  propertiesPermEditable,
  propertiesCurrentMode,
  onToggleBit,
  onOctalChange,
  onApply,
  onClose,
}: RemotePropertiesModalProps) {
  return (
    <Modal title="Remote properties" onClose={onClose}>
      <dl className="properties">
        <dt>Name</dt><dd>{properties.displayName}</dd>
        <dt>Type</dt><dd>{properties.kind}</dd>
        <dt>Size</dt><dd>{properties.sizeBytes ?? 'Unknown'}</dd>
        <dt>Modified</dt><dd>{properties.modifiedAt ?? 'Unknown'}</dd>
        <dt>Permissions</dt><dd>{formatRemotePermissions(properties.permissions)}</dd>
        <dt>UID / GID</dt><dd>{properties.uid ?? 'Unknown'} / {properties.gid ?? 'Unknown'}</dd>
      </dl>
      {propertiesPermReadOnlyReason ? (
        <p className="properties-perm-readonly" role="note">{propertiesPermReadOnlyReason}</p>
      ) : propertiesPermEditable && propertiesCurrentMode !== null && permDraftMode !== null ? (
        <div className="properties-perm-editor">
          <div className="properties-perm-header">
            <strong>Edit permissions (POSIX)</strong>
            <code className="mono">{properties.path}</code>
          </div>
          {properties.kind === 'directory' && (
            <p className="properties-perm-note">Applies to this directory only (non-recursive).</p>
          )}
          <div className="properties-perm-grid" role="group" aria-label="POSIX permission bits">
            <span className="properties-perm-grid-head" aria-hidden="true" />
            <span className="properties-perm-grid-head">Read</span>
            <span className="properties-perm-grid-head">Write</span>
            <span className="properties-perm-grid-head">Execute</span>
            {([
              { label: 'Owner', shift: 6 },
              { label: 'Group', shift: 3 },
              { label: 'Other', shift: 0 },
            ] as const).map(({ label, shift }) => (
              <Fragment key={label}>
                <span className="properties-perm-role">{label}</span>
                {([
                  { perm: 'Read', weight: 4 },
                  { perm: 'Write', weight: 2 },
                  { perm: 'Execute', weight: 1 },
                ] as const).map(({ perm, weight }) => {
                  const bit = weight << shift;
                  return (
                    <label key={perm} className="properties-perm-cell">
                      <input
                        type="checkbox"
                        aria-label={`${label} ${perm}`}
                        checked={(permDraftMode & bit) !== 0}
                        disabled={applyingPermissions || !canMutate}
                        onChange={() => onToggleBit(bit)}
                      />
                      <span>{weight}</span>
                    </label>
                  );
                })}
              </Fragment>
            ))}
          </div>
          <div className="properties-perm-controls">
            <label className="properties-perm-octal">
              <span>Octal</span>
              <input
                type="text"
                aria-label="Octal permissions"
                inputMode="numeric"
                maxLength={4}
                value={permOctalInput}
                disabled={applyingPermissions || !canMutate}
                onChange={(event) => onOctalChange(event.target.value)}
              />
            </label>
            <span className="properties-perm-preview mono">
              {formatOctalMode(propertiesCurrentMode)} → {formatOctalMode(permDraftMode)}
            </span>
          </div>
          {(permValidationError || permApplyError) && (
            <p className="properties-perm-error" role="alert">
              {permValidationError ?? permApplyError}
            </p>
          )}
        </div>
      ) : null}
      <div className="modal-actions">
        <Button disabled={applyingPermissions} onClick={onClose}>Close</Button>
        {propertiesPermEditable && propertiesCurrentMode !== null && (
          <Button
            variant="primary"
            disabled={
              !canMutate ||
              applyingPermissions ||
              Boolean(permValidationError) ||
              permDraftMode === null ||
              permDraftMode === propertiesCurrentMode
            }
            onClick={onApply}
          >
            {applyingPermissions ? 'Applying…' : 'Apply permissions'}
          </Button>
        )}
      </div>
    </Modal>
  );
}
