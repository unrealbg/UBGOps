import type { SftpSessionInfo, TextNewline, TransferJob } from '@ubgops/protocol';

export const MAX_JS_SAFE_INTEGER = 9_007_199_254_740_991;
export const MAX_SETTLED_JOB_HISTORY = 256;
export const MAX_UNRESOLVED_AUTHORITY_FENCES = 64;
export const MAX_TRACKED_RETIRED_HOSTS = 64;
export const MAX_RETIRED_SESSION_KEYS = 256;

export function isValidObservationRevision(revision: number): boolean {
  return Number.isSafeInteger(revision) && revision >= 0;
}

export function canonicalDisplayPath(path: string): string {
  return [...path]
    .map((character) => {
      const code = character.codePointAt(0)!;
      return code < 32 ||
        code === 127 ||
        code === 0x061c ||
        code === 0x200e ||
        code === 0x200f ||
        (code >= 0x202a && code <= 0x202e) ||
        (code >= 0x2066 && code <= 0x2069)
        ? `\\u{${code.toString(16).toUpperCase().padStart(4, '0')}}`
        : character;
    })
    .join('');
}

export type ExternalOperationPhase =
  | 'idle'
  | 'planning'
  | 'awaitingApproval'
  | 'cancellingPlan'
  | 'executing'
  | 'transferring'
  | 'reloading';

export type SessionOwnerTuple = Pick<SftpSessionInfo, 'hostId' | 'hostSessionId' | 'id'>;

export type AuthorityOwnershipState = 'active' | 'staleCleanupRequired' | 'executionAmbiguous';

export interface EditorAuthorityHandle {
  readonly documentId: string;
  readonly session: SessionOwnerTuple;
  readonly path: string;
  readonly authorityGeneration: number;
  readonly usable: boolean;
  readonly ownershipState: AuthorityOwnershipState;
}

export type SaveAttemptPhase = 'executing' | 'transferring' | 'settled';

export type SaveAttemptOutcome =
  | 'pending'
  | 'confirmed'
  | 'failed'
  | 'conflict'
  | 'cancelled'
  | 'outcomeUnknown';

export interface SaveAttemptRecord {
  readonly saveOpId: number;
  readonly tabId: string;
  readonly session: SessionOwnerTuple;
  readonly path: string;
  readonly authority: EditorAuthorityHandle | null;
  readonly planId: string;
  readonly snapshotText: string;
  readonly snapshotGeneration: number;
  jobId: string | null;
  expectedDestinationDisplay: string | null;
  phase: SaveAttemptPhase;
  outcome: SaveAttemptOutcome;
  consecutivePollErrors: number;
  missingJobPolls: number;
  lastPollSeq: number;
  capacityTokenId?: string | null;
}

export interface ExternalEditRecord {
  readonly id: string;
  readonly hostId: string;
  readonly hostSessionId: string;
  readonly sftpSessionId: string;
  readonly path: string;
  dirty: boolean;
  disconnected: boolean;
  phase: ExternalOperationPhase;
  activeSaveOpId: number | null;
  activePlanId: string | null;
  activeJobId: string | null;
  expectedDestinationDisplay: string | null;
  consecutivePollErrors: number;
  missingJobPolls: number;
  lastPollSeq: number;
  outcomeUnknown: boolean;
  capacityTokenId?: string | null;
}

export interface PostSaveRefreshRecord {
  readonly refreshOpId: number;
  readonly saveOpId: number;
  readonly tabId: string;
  readonly session: SessionOwnerTuple;
  readonly path: string;
  readonly snapshotText: string;
  readonly expectedNewline: TextNewline;
  readonly expectedBom: boolean;
  readonly savedAt: string;
  superseded: boolean;
}

export interface ReloadOperationRecord {
  readonly reloadOpId: number;
  readonly tabId: string;
  readonly session: SessionOwnerTuple;
  readonly path: string;
  superseded: boolean;
}

export type SftpChannelStateObservation = 'absent' | 'active' | 'retired';

export interface HostConnectionObservation {
  readonly hostId: string;
  readonly connected: boolean;
  readonly hostSessionId: string | null;
  readonly sftpSessionId: string | null;
  readonly sftpChannelState?: SftpChannelStateObservation;
  readonly observationRevision: number;
  readonly authoritative?: boolean;
}

export interface UnresolvedMutationFence {
  readonly key: string;
  readonly hostId: string;
  readonly hostSessionId: string;
  readonly sftpSessionId: string;
  readonly path: string;
  readonly saveOpId: number;
  readonly jobId: string | null;
  readonly expectedDestinationDisplay: string | null;
  terminalOutcomeUnknown: boolean;
  readonly reason: string;
  readonly createdAtMs: number;
}

export interface ExactTransferJobExpectation {
  readonly hostId: string;
  readonly hostSessionId: string;
  readonly sftpSessionId: string;
  readonly path: string;
  readonly jobId: string | null;
  readonly expectedDestinationDisplay: string | null;
}

export function isExactTransferJobMatch(
  job: TransferJob,
  expected: ExactTransferJobExpectation,
): boolean {
  if (!expected.jobId || !expected.expectedDestinationDisplay) {
    return false;
  }
  return (
    job.id === expected.jobId &&
    job.hostId === expected.hostId &&
    job.hostSessionId === expected.hostSessionId &&
    job.sftpSessionId === expected.sftpSessionId &&
    job.direction === 'upload' &&
    job.sourceDisplay === 'Edited text' &&
    job.destinationDisplay === expected.expectedDestinationDisplay &&
    expected.expectedDestinationDisplay === canonicalDisplayPath(expected.path)
  );
}

export interface LastSettledSaveRecord {
  readonly saveOpId: number;
  readonly outcome: 'confirmed' | 'failed' | 'cancelled' | 'conflict' | 'outcomeUnknown';
  readonly approvedSnapshotText: string;
  readonly approvedBufferGeneration: number;
  readonly authorityDocumentId: string | null;
}

export interface AuthorityFenceRecord {
  readonly key: string;
  readonly authority: EditorAuthorityHandle;
  readonly createdAtMs: number;
  cleanupInFlight: boolean;
}

export interface ProtectedWorkSnapshot {
  readonly dirtyTabCount: number;
  readonly dirtyExternalCount: number;
  readonly pendingOpenCount: number;
  readonly inFlightSaveCount: number;
  readonly pendingRefreshCount: number;
  readonly pendingReloadCount: number;
  readonly pendingCleanupCount: number;
  readonly outcomeUnknownCount: number;
  readonly unresolvedFenceCount: number;
  readonly unbypassableActiveCount: number;
  readonly hostIdsWithProtectedWork: readonly string[];
  readonly hasAnyProtectedWork: boolean;
}

export interface EditorLifecycleDiagnostics {
  readonly activeSaveAttempts: number;
  readonly activeRefreshes: number;
  readonly activeReloads: number;
  readonly unresolvedAuthorityFences: number;
  readonly unresolvedMutationFences: number;
  readonly reservedAuthoritySlots: number;
  readonly authorityCapacityCeiling: number;
  readonly settledJobHistorySize: number;
  readonly peakSettledJobHistorySize: number;
  readonly peakUnresolvedFences: number;
  readonly trackedRetiredHosts: number;
  readonly trackedRetiredSessions: number;
}

export class BoundedSettledJobHistory {
  private readonly entries = new Map<string, SaveAttemptOutcome>();
  private readonly maxSize: number;
  private peak = 0;

  constructor(maxSize = MAX_SETTLED_JOB_HISTORY) {
    this.maxSize = maxSize;
  }

  has(jobId: string): boolean {
    return this.entries.has(jobId);
  }

  record(jobId: string, outcome: SaveAttemptOutcome): void {
    if (this.entries.has(jobId)) {
      this.entries.delete(jobId);
    } else if (this.entries.size >= this.maxSize) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) {
        this.entries.delete(oldestKey);
      }
    }
    this.entries.set(jobId, outcome);
    if (this.entries.size > this.peak) {
      this.peak = this.entries.size;
    }
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }

  get peakSize(): number {
    return this.peak;
  }
}

export class BoundedFifoSet<T> {
  private readonly items = new Set<T>();
  private readonly maxSize: number;

  constructor(maxSize: number) {
    this.maxSize = maxSize;
  }

  has(value: T): boolean {
    return this.items.has(value);
  }

  add(value: T): void {
    if (this.items.has(value)) {
      this.items.delete(value);
    } else if (this.items.size >= this.maxSize) {
      const oldest = this.items.values().next().value;
      if (oldest !== undefined) {
        this.items.delete(oldest);
      }
    }
    this.items.add(value);
  }

  delete(value: T): boolean {
    return this.items.delete(value);
  }

  clear(): void {
    this.items.clear();
  }

  get size(): number {
    return this.items.size;
  }
}

export function retiredHostSessionKey(hostId: string, hostSessionId: string): string {
  return `${hostId}:hs:${hostSessionId}`;
}

export function retiredSftpSessionKey(
  hostId: string,
  hostSessionId: string,
  sftpSessionId: string,
): string {
  return `${hostId}:sftp:${hostSessionId}:${sftpSessionId}`;
}

export function sameSessionOwnerTuple(left: SessionOwnerTuple, right: SessionOwnerTuple): boolean {
  return (
    left.hostId === right.hostId &&
    left.hostSessionId === right.hostSessionId &&
    left.id === right.id
  );
}

export function authorityFenceKey(
  authority: Pick<EditorAuthorityHandle, 'session' | 'path' | 'documentId'>,
): string {
  return `${authority.session.hostId}:${authority.session.hostSessionId}:${authority.session.id}:${authority.path}:${authority.documentId}`;
}

export function mutationDestinationKey(
  hostId: string,
  hostSessionId: string,
  sftpSessionId: string,
  path: string,
): string {
  return `${hostId}:${hostSessionId}:${sftpSessionId}:${path}`;
}

export function isSessionOwnerMatching(
  authSession: SessionOwnerTuple,
  hostId: string,
  connected: boolean,
  hostSessionId: string | null,
  sftpSessionId: string | null,
): boolean {
  if (authSession.hostId !== hostId) return true;
  return (
    connected &&
    hostSessionId !== null &&
    sftpSessionId !== null &&
    authSession.hostSessionId === hostSessionId &&
    authSession.id === sftpSessionId
  );
}
