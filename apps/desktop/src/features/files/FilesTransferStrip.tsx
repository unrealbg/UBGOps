import type { SftpSessionInfo, TransferJob } from '@ubgops/protocol';
import { filesApi } from '../../api/client';
import { Icon } from '../../components/Icon';
import { bytesPerSecond } from '../overview/format';
import {
  formatProgress,
  formatTransferBytes,
  isActiveTransferState,
  safeParseBigInt,
  transferDisplayName,
  transferStatusVerb,
  type RecentTerminalStripState,
} from './filesWorkspaceTypes';

export interface FilesTransferStripProps {
  transfers: readonly TransferJob[];
  recentTerminalStrip: RecentTerminalStripState | null;
  transferSpeeds: Readonly<Record<string, number>>;
  sftp: SftpSessionInfo | null;
  onDismissRecentTerminal: () => void;
}

export function FilesTransferStrip({
  transfers,
  recentTerminalStrip,
  transferSpeeds,
  sftp,
  onDismissRecentTerminal,
}: FilesTransferStripProps) {
  const activeJobs = transfers.filter((job) => isActiveTransferState(job.state));
  const primaryJob = activeJobs[0] ?? recentTerminalStrip?.job ?? null;
  if (!primaryJob) return null;
  const queuedCount = Math.max(0, activeJobs.length - 1);
  const isTerminal = !isActiveTransferState(primaryJob.state);
  const isOutcomeUnknown = primaryJob.state === 'outcomeUnknown';
  const isError = primaryJob.state === 'failed';
  const isDone = primaryJob.state === 'completed';
  const isIndeterminate =
    !isTerminal &&
    (primaryJob.totalBytes === null ||
      primaryJob.state === 'preparing' ||
      primaryJob.state === 'finalizing' ||
      primaryJob.state === 'queued');
  const confirmed = safeParseBigInt(primaryJob.confirmedBytes);
  const total = primaryJob.totalBytes !== null ? safeParseBigInt(primaryJob.totalBytes) : null;
  const percent =
    total !== null
      ? total === 0n
        ? 100
        : Math.min(100, Math.max(0, Number((confirmed * 100n) / total)))
      : isDone
        ? 100
        : null;
  const fileName = transferDisplayName(primaryJob);
  const stripLabel =
    primaryJob.totalFiles != null
      ? `${fileName} (${primaryJob.completedFiles ?? 0} / ${primaryJob.totalFiles} files${primaryJob.currentItemDisplay ? ` · ${primaryJob.currentItemDisplay}` : ''})`
      : fileName;
  const speed = transferSpeeds[primaryJob.id];
  const verb = transferStatusVerb(primaryJob);
  const canCancelJob =
    !isTerminal && ['queued', 'preparing', 'transferring'].includes(primaryJob.state) && !!sftp;
  const fillClass = isOutcomeUnknown
    ? 'files-transfer-strip-fill--unknown'
    : isError
      ? 'files-transfer-strip-fill--error'
      : isDone
        ? 'files-transfer-strip-fill--done'
        : isIndeterminate
          ? 'files-transfer-strip-fill--indeterminate'
          : 'files-transfer-strip-fill--active';
  const stripStateClass = isOutcomeUnknown
    ? 'files-transfer-strip--unknown'
    : isError
      ? 'files-transfer-strip--error'
      : isDone
        ? 'files-transfer-strip--done'
        : '';
  const unknownGuidance = primaryJob.error?.message
    ? /verify|inspect/i.test(primaryJob.error.message)
      ? primaryJob.error.message
      : `${primaryJob.error.message} Verify the remote server state before retrying.`
    : 'Transfer outcome could not be confirmed. Verify the remote server state before retrying.';
  return (
    <section
      className={`files-transfer-strip ${stripStateClass}`}
      data-testid="files-transfer-strip"
      aria-label="Active transfer progress"
    >
      <div className="files-transfer-strip-head">
        <span className="files-transfer-strip-icon" aria-hidden="true">
          <Icon name={primaryJob.direction === 'upload' ? 'upload' : 'download'} size={13} />
        </span>
        <span className="files-transfer-strip-verb">{verb}</span>
        <span
          className="files-transfer-strip-name"
          title={
            primaryJob.totalFiles != null
              ? `${primaryJob.sourceDisplay} → ${primaryJob.destinationDisplay} (${primaryJob.completedFiles ?? 0} / ${primaryJob.totalFiles} files${primaryJob.currentItemDisplay ? ` · ${primaryJob.currentItemDisplay}` : ''})`
              : `${primaryJob.sourceDisplay} → ${primaryJob.destinationDisplay}`
          }
        >
          {stripLabel}
        </span>
        {queuedCount > 0 && (
          <span className="files-transfer-strip-queued">+{queuedCount} queued</span>
        )}
        {canCancelJob ? (
          <button
            type="button"
            className="files-transfer-strip-cancel"
            aria-label={`Cancel ${fileName}`}
            onClick={() => {
              if (sftp) void filesApi.cancel(sftp, primaryJob.id);
            }}
          >
            Cancel
          </button>
        ) : isTerminal ? (
          <button
            type="button"
            className="files-transfer-strip-cancel"
            aria-label="Dismiss transfer notice"
            onClick={onDismissRecentTerminal}
          >
            ×
          </button>
        ) : null}
      </div>
      <div
        className="files-transfer-strip-bar"
        role="progressbar"
        aria-label="Transfer progress"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent ?? undefined}
      >
        <span
          className={`files-transfer-strip-fill ${fillClass}`}
          style={{ width: percent !== null ? `${percent}%` : '40%' }}
        />
      </div>
      <div className="files-transfer-strip-meta">
        <span>
          {percent !== null ? `${percent}% · ` : ''}
          {total !== null
            ? `${formatTransferBytes(primaryJob.confirmedBytes)} / ${formatTransferBytes(primaryJob.totalBytes!)}`
            : formatTransferBytes(primaryJob.confirmedBytes)}
          {!isTerminal && speed && speed > 0 ? ` · ${bytesPerSecond(speed)}` : ''}
        </span>
        {isOutcomeUnknown ? (
          <span className="files-transfer-strip-warning">{unknownGuidance}</span>
        ) : (
          primaryJob.error && (
            <span className="files-transfer-strip-error">{primaryJob.error.message}</span>
          )
        )}
      </div>
    </section>
  );
}

export interface FilesTransferQueueProps {
  hidden: boolean;
  transfers: readonly TransferJob[];
  sftp: SftpSessionInfo | null;
  onRetry: (job: TransferJob) => void;
}

export function FilesTransferQueue({
  hidden,
  transfers,
  sftp,
  onRetry,
}: FilesTransferQueueProps) {
  return (
    <section className="transfer-queue" aria-label="Transfer queue" hidden={hidden}>
      <h2>Transfers</h2>
      {transfers.length === 0 ? (
        <p>No transfers in this session.</p>
      ) : (
        transfers.map((job) => (
          <div className="transfer-row" key={job.id}>
            <div>
              <strong>{job.direction === 'upload' ? '↑' : '↓'} {job.sourceDisplay}</strong>
              <span> → {job.destinationDisplay}</span>
            </div>
            <div>
              <span className={`transfer-state transfer-state--${job.state}`}>{job.state}</span>{' '}
              <span>{formatProgress(job)}</span>
              {['queued', 'preparing', 'transferring'].includes(job.state) && (
                <button
                  onClick={() => {
                    if (sftp) void filesApi.cancel(sftp, job.id);
                  }}
                >
                  Cancel
                </button>
              )}
              {job.retryable && <button onClick={() => onRetry(job)}>Prepare retry</button>}
            </div>
            {job.error && <span className="transfer-error">{job.error.message}</span>}
          </div>
        ))
      )}
    </section>
  );
}
