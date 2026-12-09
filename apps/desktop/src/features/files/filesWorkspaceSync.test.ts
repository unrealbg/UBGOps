import type { SftpSessionInfo, TransferJob } from '@ubgops/protocol';
import { describe, expect, it } from 'vitest';
import type {
  ReadOnlyDocumentTab,
  SessionProtectionSnapshot,
} from '../editor/ReadOnlyEditorRegistry';
import {
  buildRenameDestinationPath,
  computeVisibleBreadcrumbs,
  evaluateFileMutationProtection,
  hasUnsafeClipboardPathChars,
} from './filesWorkspaceSync';
import { buildRemoteBreadcrumbs } from './remotePath';

const session: SftpSessionInfo = {
  id: 'sftp-1',
  hostId: 'host-a',
  hostSessionId: 'hs-1',
  protocolVersion: 3,
  rootPath: '/srv',
  extensions: [],
  limits: {
    maxPacketBytes: '262144',
    maxReadBytes: '65536',
    maxWriteBytes: '65536',
    maxOpenHandles: '64',
    clientChunkBytes: '65536',
    listingEntryCap: 5000,
  },
  observationRevision: 2,
};

function makeTab(overrides: Partial<ReadOnlyDocumentTab> = {}): ReadOnlyDocumentTab {
  return {
    id: 'ro-1',
    hostId: session.hostId,
    hostSessionId: session.hostSessionId,
    sftpSessionId: session.id,
    path: '/srv/app/config.json',
    displayName: '/srv/app/config.json',
    text: 'a=1\n',
    originalBytes: 4,
    newline: 'lf',
    bom: false,
    maxBytes: 1_048_576,
    modifiedAt: null,
    permissions: '-rw-r--r--',
    languageId: 'json',
    languageLabel: 'JSON',
    disconnected: false,
    editable: false,
    editState: 'readOnly',
    lastSaveOutcome: 'none',
    activeSaveOpId: null,
    refreshPending: false,
    reloadPending: false,
    editDocumentId: null,
    retainedAuthority: null,
    baselineText: 'a=1\n',
    draftText: 'a=1\n',
    dirty: false,
    bufferGeneration: 0,
    modelRevision: 0,
    savePlan: null,
    activeTransferJobId: null,
    editError: null,
    staleRevision: false,
    canUndo: false,
    canRedo: false,
    lastSavedAt: null,
    lastSettledSave: null,
    conflictRecovery: null,
    ...overrides,
  };
}

function emptySnapshot(
  overrides: Partial<SessionProtectionSnapshot> = {},
): SessionProtectionSnapshot {
  return {
    documents: [],
    pendingOpens: [],
    pendingEditOpenPaths: [],
    externalEdits: [],
    externalReservationPaths: [],
    unresolvedMutationFences: [],
    authorityFencePaths: [],
    ...overrides,
  };
}

describe('filesWorkspaceSync (Task D protection, breadcrumbs, and clipboard safety)', () => {
  it('blocks rename/delete on dirty, editable, active-plan, conflict-recovery, legacy, fenced, transfer, and descendant documents', () => {
    const dirtyRes = evaluateFileMutationProtection({
      operation: 'delete',
      targets: [{ sourcePath: '/srv/app', kind: 'directory' }],
      snapshot: emptySnapshot({ documents: [makeTab({ dirty: true, editable: true })] }),
      transfers: [],
      session,
    });
    expect(dirtyRes.blocked).toBe(true);
    expect(dirtyRes.hasMonacoBlocker).toBe(true);
    expect(dirtyRes.blockingReasons[0]).toContain('/srv/app/config.json');

    const legacyRes = evaluateFileMutationProtection({
      operation: 'rename',
      targets: [
        {
          sourcePath: '/srv/app/legacy.txt',
          destinationPath: buildRenameDestinationPath('/srv/app/legacy.txt', 'legacy-2.txt'),
          kind: 'file',
        },
      ],
      snapshot: emptySnapshot({
        externalEdits: [
          {
            id: 'ext-1',
            path: '/srv/app/legacy.txt',
            dirty: false,
            phase: 'idle',
            activePlanId: null,
            activeJobId: null,
            outcomeUnknown: false,
          },
        ],
      }),
      transfers: [],
      session,
    });
    expect(legacyRes.blocked).toBe(true);
    expect(legacyRes.blockingReasons[0]).toContain('quick-editor');

    const fencedRes = evaluateFileMutationProtection({
      operation: 'delete',
      targets: [{ sourcePath: '/srv/app/config.json', kind: 'file' }],
      snapshot: emptySnapshot({
        unresolvedMutationFences: [
          {
            key: 'k1',
            hostId: session.hostId,
            hostSessionId: session.hostSessionId,
            sftpSessionId: session.id,
            path: '/srv/app/config.json',
            saveOpId: 1,
            jobId: null,
            expectedDestinationDisplay: '/srv/app/config.json',
            terminalOutcomeUnknown: true,
            reason: 'unknown',
            createdAtMs: 1,
          },
        ],
      }),
      transfers: [],
      session,
    });
    expect(fencedRes.blocked).toBe(true);
    expect(fencedRes.blockingReasons[0]).toContain('unresolved mutation fence');

    const transferJob: TransferJob = {
      id: 'job-1',
      hostId: session.hostId,
      hostSessionId: session.hostSessionId,
      sftpSessionId: session.id,
      direction: 'upload',
      sourceDisplay: 'local.txt',
      destinationDisplay: '/srv/app/upload.bin',
      state: 'transferring',
      confirmedBytes: '10',
      totalBytes: '100',
      error: null,
      retryable: false,
    };
    const transferRes = evaluateFileMutationProtection({
      operation: 'delete',
      targets: [{ sourcePath: '/srv/app', kind: 'directory' }],
      snapshot: emptySnapshot(),
      transfers: [transferJob],
      session,
    });
    expect(transferRes.blocked).toBe(true);
    expect(transferRes.blockingReasons[0]).toContain('active transfer');
  });

  it('uses conservative blocking for unsafe/unnormalized rename paths when protected editor state exists and warns cleanly for read-only tabs', () => {
    const conservativeBlock = evaluateFileMutationProtection({
      operation: 'rename',
      targets: [
        {
          sourcePath: '/srv/app/notes.txt',
          destinationPath: buildRenameDestinationPath('/srv/app/notes.txt', '../escape.txt'),
          kind: 'file',
        },
      ],
      snapshot: emptySnapshot({ documents: [makeTab()] }),
      transfers: [],
      session,
    });
    expect(conservativeBlock.blocked).toBe(true);

    const readOnlyWarn = evaluateFileMutationProtection({
      operation: 'rename',
      targets: [
        {
          sourcePath: '/srv/app/config.json',
          destinationPath: '/srv/app/config.bak',
          kind: 'file',
        },
      ],
      snapshot: emptySnapshot({ documents: [makeTab()] }),
      transfers: [],
      session,
    });
    expect(readOnlyWarn.blocked).toBe(false);
    expect(readOnlyWarn.warnings).toHaveLength(1);
    expect(readOnlyWarn.warnings[0]).toContain('will not close, reload, or retarget');
  });

  it('collapses breadcrumbs progressively across narrow container widths and rejects unsafe clipboard characters', () => {
    const crumbs = buildRemoteBreadcrumbs('/var/www/ubgops/releases/2026-12/config');
    const narrow = computeVisibleBreadcrumbs(crumbs, 240, false);
    expect(narrow.shouldCollapse).toBe(true);
    expect(narrow.visibleTailCrumbs.map((c) => c.label)).toEqual(['config']);
    expect(narrow.collapsedCrumbs.length).toBe(crumbs.length - 2);

    const medium = computeVisibleBreadcrumbs(crumbs, 380, false);
    expect(medium.shouldCollapse).toBe(true);
    expect(medium.visibleTailCrumbs.map((c) => c.label)).toEqual(['2026-12', 'config']);

    expect(hasUnsafeClipboardPathChars('/srv/safe/app.conf')).toBe(false);
    expect(hasUnsafeClipboardPathChars('/srv/bad\nrm -rf /')).toBe(true);
    expect(hasUnsafeClipboardPathChars('/srv/bidi\u202Etxt')).toBe(true);
  });
});
