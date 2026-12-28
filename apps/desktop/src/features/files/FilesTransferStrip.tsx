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
  unknownOutcomeJobs?: readonly TransferJob[];
  transferSpeeds: Readonly<Record<string, number>>;
  sftp: SftpSessionInfo | null;
  onDismissRecentTerminal: () => void;
  onDismissUnknownOutcomes?: (jobIds?: readonly string[]) => void;
}

export function FilesTransferStrip({
  transfers,
  recentTerminalStrip,
  unknownOutcomeJobs,
  transferSpeeds,
  sftp,
  onDismissRecentTerminal,
  onDismissUnknownOutcomes,
}: FilesTransferStripProps) {
  const resolvedUnknownJobs: readonly TransferJob[] =
    unknownOutcomeJobs !== undefined
      ? unknownOutcomeJobs
      : recentTerminalStrip?.job.state === 'outcomeUnknown'
        ? [recentTerminalStrip.job]
        : [];
  const activeJobs = transfers.filter((job) => isActiveTransferState(job.state));
  const nonUnknownRecentJob =
    recentTerminalStrip && recentTerminalStrip.job.state !== 'outcomeUnknown'
      ? recentTerminalStrip.job
      : null;
  const primaryJob = activeJobs[0] ?? nonUnknownRecentJob;
  const hasUnknown = resolvedUnknownJobs.length > 0;
  if (!primaryJob && !hasUnknown) return null;

  const siblingJobs = activeJobs.slice(1);
  const queuedSiblingCount = siblingJobs.filter((job) => job.state === 'queued').length;
  const activeSiblingCount = siblingJobs.length - queuedSiblingCount;

  const isTerminal = primaryJob ? !isActiveTransferState(primaryJob.state) : false;
  const isError = primaryJob?.state === 'failed';
  const isDone = primaryJob?.state === 'completed';
  const isIndeterminate =
    !!primaryJob &&
    !isTerminal &&
    (primaryJob.totalBytes === null ||
      primaryJob.state === 'preparing' ||
      primaryJob.state === 'finalizing' ||
      primaryJob.state === 'queued');
  const confirmed = primaryJob ? safeParseBigInt(primaryJob.confirmedBytes) : 0n;
  const total =
    primaryJob && primaryJob.totalBytes !== null ? safeParseBigInt(primaryJob.totalBytes) : null;
  const percent = primaryJob
    ? total !== null
      ? total === 0n
        ? 100
        : Math.min(100, Math.max(0, Number((confirmed * 100n) / total)))
      : isDone
        ? 100
        : null
    : null;
  const fileName = primaryJob ? transferDisplayName(primaryJob) : '';
  const stripLabel = primaryJob
    ? primaryJob.totalFiles != null
      ? `${fileName} (${primaryJob.completedFiles ?? 0} / ${primaryJob.totalFiles} files${primaryJob.currentItemDisplay ? ` · ${primaryJob.currentItemDisplay}` : ''})`
      : fileName
    : '';
  const speed = primaryJob ? transferSpeeds[primaryJob.id] : undefined;
  const verb = primaryJob ? transferStatusVerb(primaryJob) : '';
  const canCancelJob =
    !!primaryJob &&
    !isTerminal &&
    ['queued', 'preparing', 'transferring'].includes(primaryJob.state) &&
    !!sftp;
  const fillClass = isError
    ? 'files-transfer-strip-fill--error'
    : isDone
      ? 'files-transfer-strip-fill--done'
      : isIndeterminate
        ? 'files-transfer-strip-fill--indeterminate'
        : 'files-transfer-strip-fill--active';
  const stripStateClass =
    !primaryJob && hasUnknown
      ? 'files-transfer-strip--unknown'
      : isError
        ? 'files-transfer-strip--error'
        : isDone
          ? 'files-transfer-strip--done'
          : '';
  const singleUnknownJob = resolvedUnknownJobs.length === 1 ? resolvedUnknownJobs[0]! : null;
  const unknownGuidance = singleUnknownJob
    ? singleUnknownJob.error?.message
      ? /verify|inspect/i.test(singleUnknownJob.error.message)
        ? singleUnknownJob.error.message
        : `${singleUnknownJob.error.message} Verify the remote server state before retrying.`
      : 'Transfer outcome could not be confirmed. Verify the remote server state before retrying.'
    : 'Transfer outcomes could not be confirmed. Verify the remote server state before retrying.';
  const handleDismissUnknown = () => {
    if (onDismissUnknownOutcomes) {
      onDismissUnknownOutcomes(resolvedUnknownJobs.map((job) => job.id));
    } else {
      onDismissRecentTerminal();
    }
  };
  return (
    <section
      className={`files-transfer-strip ${stripStateClass}`}
      data-testid="files-transfer-strip"
      aria-label="Active transfer progress"
    >
      {hasUnknown && (
        <div
          className="files-transfer-unknown-banner"
          data-testid="files-transfer-unknown-banner"
          role="alert"
        >
          <div className="files-transfer-strip-head">
            <span className="files-transfer-strip-icon files-transfer-strip-icon--unknown" aria-hidden="true">
              <Icon name="shield" size={13} />
            </span>
            <span className="files-transfer-strip-verb">
              {singleUnknownJob
                ? 'Outcome unknown'
                : `Outcome unknown (${resolvedUnknownJobs.length})`}
            </span>
            {singleUnknownJob && (
              <span
                className="files-transfer-strip-name"
                title={`${singleUnknownJob.sourceDisplay} → ${singleUnknownJob.destinationDisplay}`}
              >
                {transferDisplayName(singleUnknownJob)}
              </span>
            )}
            <button
              type="button"
              className="files-transfer-strip-cancel"
              aria-label="Dismiss unknown transfer outcome warning"
              onClick={handleDismissUnknown}
            >
              Dismiss
            </button>
          </div>
          {!singleUnknownJob && (
            <ul className="files-transfer-unknown-list">
              {resolvedUnknownJobs.map((job) => (
                <li key={job.id} className="files-transfer-unknown-item">
                  <span
                    className="files-transfer-strip-name"
                    title={`${job.sourceDisplay} → ${job.destinationDisplay}`}
                  >
                    {transferDisplayName(job)}
                  </span>
                </li>
              ))}
            </ul>
          )}
          <div className="files-transfer-strip-meta">
            <span className="files-transfer-strip-warning">{unknownGuidance}</span>
          </div>
        </div>
      )}
      {primaryJob && (
        <div className="files-transfer-strip-active-block">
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
            {activeSiblingCount > 0 && (
              <span className="files-transfer-strip-queued files-transfer-strip-active">
                +{activeSiblingCount} active
              </span>
            )}
            {queuedSiblingCount > 0 && (
              <span className="files-transfer-strip-queued">+{queuedSiblingCount} queued</span>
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
            {primaryJob.error && (
              <span className="files-transfer-strip-error">{primaryJob.error.message}</span>
            )}
          </div>
        </div>
      )}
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
