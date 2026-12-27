import type { RemoteEntry, SftpSessionInfo } from '@ubgops/protocol';
import { Button, Notice } from '@ubgops/ui';
import { canonicalDisplayPath } from '../editor/editorLifecycle';
import type {
  BinaryOpenPrompt,
  CopyStatusState,
  CreatedFileNoticeState,
  DirectoryListing,
  RefreshErrorState,
} from './filesWorkspaceTypes';

export interface FilesWorkspaceNoticesProps {
  noticesMaxHeightPx?: number | null;
  connected: boolean;
  listing: DirectoryListing | null;
  stale: boolean;
  ownsConnection: boolean;
  sftp: SftpSessionInfo | null;
  coordinatorOpening: boolean;
  coordinatorSftpError: string | null;
  displayedError: string | null;
  blockedByMonacoEditor: boolean;
  hasEditor: boolean;
  editorHoisted: boolean;
  canMutate: boolean;
  refreshError: RefreshErrorState | null;
  auditWarning: string | null;
  binaryOpenPrompt: BinaryOpenPrompt | null;
  copyStatus: CopyStatusState | null;
  createdFileNotice: CreatedFileNoticeState | null;
  onShowOverview: () => void;
  onRetryOpenSftp: () => void;
  onRevealEditor: () => void;
  onDismissError: () => void;
  onRetryRefresh: (path: string) => void;
  onDismissRefreshError: () => void;
  onDismissAuditWarning: () => void;
  onDownloadBinaryPrompt: (entry: RemoteEntry) => void;
  onTryTextBinaryPrompt: (entry: RemoteEntry) => void;
  onDismissBinaryPrompt: () => void;
  onDismissCopyStatus: () => void;
  onOpenCreatedFile: (entry: RemoteEntry) => void;
  onDismissCreatedFile: () => void;
}

export function FilesWorkspaceNotices({
  noticesMaxHeightPx,
  connected,
  listing,
  stale,
  ownsConnection,
  sftp,
  coordinatorOpening,
  coordinatorSftpError,
  displayedError,
  blockedByMonacoEditor,
  hasEditor,
  canMutate,
  refreshError,
  auditWarning,
  binaryOpenPrompt,
  copyStatus,
  createdFileNotice,
  onShowOverview,
  onRetryOpenSftp,
  onRevealEditor,
  onDismissError,
  onRetryRefresh,
  onDismissRefreshError,
  onDismissAuditWarning,
  onDownloadBinaryPrompt,
  onTryTextBinaryPrompt,
  onDismissBinaryPrompt,
  onDismissCopyStatus,
  onOpenCreatedFile,
  onDismissCreatedFile,
}: FilesWorkspaceNoticesProps) {
  return (
    <div
      className="files-notices"
      data-testid="files-notices"
      style={noticesMaxHeightPx ? { maxHeight: `${noticesMaxHeightPx}px` } : undefined}
    >
      {!connected && (
        <Notice>
          Connect this host to browse files.{' '}
          {listing && 'The visible listing is stale and mutations are disabled.'}
          <div className="notice-action">
            <Button onClick={onShowOverview}>Open overview</Button>
          </div>
        </Notice>
      )}
      {(stale || (!!listing && !ownsConnection)) && connected && (
        <Notice>
          {!sftp && !coordinatorOpening && !displayedError
            ? 'SFTP channel is unavailable or retired on this connection. Retry SFTP to reacquire.'
            : 'This listing belongs to an old connection and is read-only until refresh completes.'}
          {!sftp && !coordinatorOpening && !displayedError && (
            <div className="notice-action">
              <Button onClick={onRetryOpenSftp}>Retry SFTP</Button>
            </div>
          )}
        </Notice>
      )}
      {displayedError && (
        <Notice>
          {displayedError}
          <div className="notice-action">
            {blockedByMonacoEditor && !hasEditor && (
              <Button onClick={onRevealEditor}>Show Editor</Button>
            )}
            {connected && coordinatorSftpError && !sftp && (
              <Button disabled={coordinatorOpening} onClick={onRetryOpenSftp}>
                Retry SFTP
              </Button>
            )}
            <Button onClick={onDismissError}>Dismiss</Button>
          </div>
        </Notice>
      )}
      {refreshError && (
        <Notice tone="warning" data-testid="files-refresh-error-notice">
          Remote file saved, but refreshing directory{' '}
          <code>{canonicalDisplayPath(refreshError.path)}</code> failed: {refreshError.message}
          <div className="notice-action">
            {sftp && connected && ownsConnection && (
              <Button onClick={() => onRetryRefresh(refreshError.path)}>Retry refresh</Button>
            )}
            <Button onClick={onDismissRefreshError}>Dismiss</Button>
          </div>
        </Notice>
      )}
      {auditWarning && (
        <Notice tone="warning" data-testid="files-audit-warning-notice">
          {auditWarning}
          <div className="notice-action">
            <Button onClick={onDismissAuditWarning}>Dismiss</Button>
          </div>
        </Notice>
      )}
      {binaryOpenPrompt && (
        <Notice tone="warning" data-testid="files-binary-prompt">
          <span>{binaryOpenPrompt.reason} Download it locally instead?</span>
          <div className="notice-action files-binary-prompt-actions">
            <Button
              variant="primary"
              disabled={!canMutate}
              onClick={() => {
                const target = binaryOpenPrompt.entry;
                onDismissBinaryPrompt();
                onDownloadBinaryPrompt(target);
              }}
            >
              Download…
            </Button>
            {binaryOpenPrompt.allowTryText && (
              <Button
                disabled={!canMutate || hasEditor}
                onClick={() => {
                  const target = binaryOpenPrompt.entry;
                  onDismissBinaryPrompt();
                  onTryTextBinaryPrompt(target);
                }}
              >
                Try opening as text
              </Button>
            )}
            <Button onClick={onDismissBinaryPrompt}>Dismiss</Button>
          </div>
        </Notice>
      )}
      {copyStatus && (
        <Notice tone={copyStatus.tone} data-testid="files-copy-status-notice">
          {copyStatus.message}
          <div className="notice-action">
            <Button onClick={onDismissCopyStatus}>Dismiss</Button>
          </div>
        </Notice>
      )}
      {createdFileNotice && (
        <Notice tone="neutral" data-testid="files-created-notice">
          Created <code>{createdFileNotice.name}</code>.
          <div className="notice-action">
            <Button
              variant="primary"
              disabled={!canMutate || hasEditor}
              onClick={() => {
                const target = createdFileNotice;
                onDismissCreatedFile();
                const matching =
                  listing?.entries.find((entry) => entry.path === target.path) ?? {
                    name: target.name,
                    displayName: target.name,
                    path: target.path,
                    kind: 'file' as const,
                    sizeBytes: '0',
                    modifiedAt: null,
                    permissions: '-rw-r--r--',
                    uid: null,
                    gid: null,
                  };
                onOpenCreatedFile(matching);
              }}
            >
              Open in editor
            </Button>
            <Button onClick={onDismissCreatedFile}>Dismiss</Button>
          </div>
        </Notice>
      )}
    </div>
  );
}
