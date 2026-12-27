import type {
  AppError,
  FileOperationPlan,
  Host,
  RemoteEntry,
  SftpSessionInfo,
  TransferJob,
} from '@ubgops/protocol';
import type { QuickOpenRemoteFile } from '../editor/ReadOnlyEditorPanel';
import type { HostSftpCoordinatorState } from '../workspace/useHostSftpSession';
import type { TerminalCwdSignal } from '../terminal/terminalCwd';
import type { FileMutationTarget } from './filesWorkspaceSync';

export type FilesSortKey = 'name' | 'size' | 'modified';

export type EntryDialog =
  | { type: 'mkdir'; value: string }
  | { type: 'createFile'; value: string }
  | { type: 'rename'; entry: RemoteEntry; value: string }
  | null;

export type HeldTransferGrant =
  | { kind: 'upload'; grantId: string; remoteDirectory: string }
  | { kind: 'download'; grantId: string; remotePaths: string[] };

export type Approval = {
  session: SftpSessionInfo;
  generation: number;
  plans: FileOperationPlan[];
  operation?: 'delete' | 'rename';
  protectedTargets?: readonly FileMutationTarget[];
  planTargets?: ReadonlyArray<{ plan: FileOperationPlan; target: FileMutationTarget }>;
  openDocumentWarnings?: readonly string[];
  heldGrant?: HeldTransferGrant;
};

export interface DirectoryListing {
  hostId: string;
  hostSessionId: string;
  sftpSessionId: string;
  path: string;
  entries: RemoteEntry[];
  partial: boolean;
  entryCap: number;
}

export interface BinaryOpenPrompt {
  entry: RemoteEntry;
  reason: string;
  allowTryText: boolean;
}

export interface RowContextMenuState {
  x: number;
  y: number;
  path: string | null;
  entry: RemoteEntry;
}

export interface EmptyContextMenuState {
  x: number;
  y: number;
  path: string | null;
}

export interface CopyStatusState {
  tone: 'neutral' | 'warning';
  message: string;
}

export interface CreatedFileNoticeState {
  path: string;
  name: string;
}

export interface RefreshErrorState {
  path: string;
  message: string;
}

export interface RecentTerminalStripState {
  job: TransferJob;
  expiresAt: number;
}

export interface FilesWorkspaceProps {
  host: Host;
  visible: boolean;
  onShowOverview: () => void;
  presentation?: 'full' | 'compact';
  editorFocused?: boolean;
  viewerOpen?: boolean;
  onViewerOpenChange?: (open: boolean) => void;
  onTextEditorOpenChange?: (open: boolean) => void;
  onToggleEditorFocus?: () => void;
  onExitEditorFocus?: () => void;
  onShowFull?: () => void;
  sftpCoordinator?: HostSftpCoordinatorState;
  editorHoisted?: boolean;
  onRevealEditor?: () => boolean | void;
  onOpenInDetachedEditor?: () => Promise<boolean> | boolean;
  onDirectorySnapshotChange?: (snapshot: {
    currentPath: string | null;
    files: QuickOpenRemoteFile[];
  }) => void;
  onTransfersCountChange?: (count: number) => void;
  onLegacyModalGuardChange?: (active: boolean) => void;
  followTerminalFolder?: boolean;
  onToggleFollowTerminalFolder?: () => void;
  terminalCwd?: TerminalCwdSignal | null;
}

export const AUTO_TREE_MAX_FILES = 25;
export const AUTO_TREE_MAX_BYTES = 50n * 1024n * 1024n;
export const FOLLOW_TERMINAL_DEBOUNCE_MS = 300;
export const FOLLOW_NEGATIVE_CACHE_TTL_MS = 30_000;
export const FOLLOW_NEGATIVE_CACHE_CAP = 64;
export const MAX_REMOTE_EDITOR_BYTES = 1_048_576n;

export const KNOWN_FILE_MUTATION_NON_EXECUTION_CODES = new Set<AppError['code']>([
  'conflict',
  'notFound',
  'validation',
  'policy',
  'filePolicy',
  'sftpDenied',
  'sftpUnavailable',
  'cancelled',
]);

export function canAutoExecuteTransferPlan(plan: FileOperationPlan): boolean {
  if (plan.kind === 'uploadTree' || plan.kind === 'downloadTree') {
    const summary = plan.treeSummary;
    return (
      summary != null &&
      summary.conflictCount === 0 &&
      summary.totalFiles <= AUTO_TREE_MAX_FILES &&
      safeParseBigInt(summary.totalBytes) <= AUTO_TREE_MAX_BYTES &&
      !plan.items.some((item) => item.hasConflict === true)
    );
  }
  return (
    (plan.kind === 'upload' || plan.kind === 'download') &&
    plan.items.length > 0 &&
    plan.items.every((item) => item.action === 'createNew' && item.hasConflict === false)
  );
}

export function isPointInsideRect(x: number, y: number, rect: DOMRect): boolean {
  return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
}

export function ownsPlan(session: SftpSessionInfo, plan: FileOperationPlan) {
  return (
    session.hostId === plan.hostId &&
    session.hostSessionId === plan.hostSessionId &&
    session.id === plan.sftpSessionId
  );
}

export function compareOptionalBigInt(left: string | null, right: string | null) {
  if (left === right) return 0;
  if (left === null) return 1;
  if (right === null) return -1;
  const a = BigInt(left);
  const b = BigInt(right);
  return a < b ? -1 : a > b ? 1 : 0;
}

export function normalizeRemoteDirPath(path: string): string {
  const trimmed = path.replace(/\/+$/, '');
  if (!trimmed) return path.startsWith('/') ? '/' : '';
  return trimmed;
}

export function formatProgress(job: TransferJob) {
  const filePrefix =
    job.totalFiles != null ? `${job.completedFiles ?? 0} / ${job.totalFiles} files · ` : '';
  if (!job.totalBytes) return `${filePrefix}${job.confirmedBytes} bytes`;
  const confirmed = BigInt(job.confirmedBytes);
  const total = BigInt(job.totalBytes);
  const percent = total === 0n ? 100n : (confirmed * 100n) / total;
  return `${filePrefix}${confirmed} / ${total} bytes (${percent}%)`;
}

export function isActiveTransferState(state: TransferJob['state']): boolean {
  return (
    state === 'queued' ||
    state === 'preparing' ||
    state === 'awaitingDecision' ||
    state === 'transferring' ||
    state === 'cancelRequested' ||
    state === 'finalizing'
  );
}

export function transferSessionKey(
  session: Pick<SftpSessionInfo, 'hostId' | 'hostSessionId' | 'id'>,
): string {
  return `${session.hostId}:${session.hostSessionId}:${session.id}`;
}

export function jobSessionKey(
  job: Pick<TransferJob, 'hostId' | 'hostSessionId' | 'sftpSessionId'>,
): string {
  return `${job.hostId}:${job.hostSessionId}:${job.sftpSessionId}`;
}

export function terminalTransferSeverity(state: TransferJob['state']): number {
  switch (state) {
    case 'outcomeUnknown':
      return 4;
    case 'failed':
      return 3;
    case 'cancelled':
      return 2;
    case 'completed':
      return 1;
    default:
      return 0;
  }
}

export function selectHighestSeverityTerminalJob(
  jobs: readonly TransferJob[],
): TransferJob | null {
  let best: TransferJob | null = null;
  let bestSeverity = 0;
  for (const job of jobs) {
    const severity = terminalTransferSeverity(job.state);
    if (severity > bestSeverity) {
      bestSeverity = severity;
      best = job;
    }
  }
  return best;
}

export function safeParseBigInt(raw: string): bigint {
  try {
    return BigInt(raw);
  } catch {
    return 0n;
  }
}

export function formatTransferBytes(raw: string): string {
  const value = safeParseBigInt(raw);
  if (value <= 0n) return '0 B';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
  let idx = 0;
  let scaled = value;
  while (scaled >= 1024n && idx < units.length - 1) {
    scaled /= 1024n;
    idx += 1;
  }
  if (idx === 0) return `${value} B`;
  const denom = 1024n ** BigInt(idx);
  const whole = value / denom;
  const tenth = ((value % denom) * 10n) / denom;
  return `${whole}.${tenth} ${units[idx]}`;
}

export function transferDisplayName(job: TransferJob): string {
  const full = job.direction === 'upload' ? job.destinationDisplay : job.sourceDisplay;
  const normalized = full.replaceAll('\\', '/');
  const slash = normalized.lastIndexOf('/');
  return slash >= 0 && slash < normalized.length - 1 ? normalized.slice(slash + 1) : full;
}

export function transferStatusVerb(job: TransferJob): string {
  if (job.state === 'completed') return job.direction === 'upload' ? 'Uploaded' : 'Downloaded';
  if (job.state === 'outcomeUnknown') return 'Outcome unknown';
  if (job.state === 'failed') return 'Failed';
  if (job.state === 'cancelled') return 'Cancelled';
  if (job.state === 'queued') return 'Queued';
  if (job.state === 'preparing') return 'Preparing';
  if (job.state === 'finalizing') return 'Finalizing';
  if (job.state === 'cancelRequested') return 'Cancelling';
  return job.direction === 'upload' ? 'Uploading' : 'Downloading';
}
