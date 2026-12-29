import type { RemoteEntry, SftpSessionInfo, TransferJob } from '@ubgops/protocol';
import {
  canonicalDisplayPath,
  sameSessionOwnerTuple,
} from '../editor/editorLifecycle';
import type {
  ReadOnlyDocumentTab,
  SessionProtectionSnapshot,
} from '../editor/ReadOnlyEditorRegistry';
import { hasUnsafeRemotePathChars, parentRemotePath, type RemoteBreadcrumb } from './remotePath';

export { hasUnsafeRemotePathChars };

export interface FileMutationTarget {
  readonly sourcePath: string;
  readonly destinationPath?: string;
  readonly kind?: RemoteEntry['kind'];
}

export interface FileMutationProtectionResult {
  readonly blocked: boolean;
  readonly blockingReasons: readonly string[];
  readonly warnings: readonly string[];
  readonly hasMonacoBlocker: boolean;
  readonly hasRetainedUnresolvedBlocker: boolean;
  readonly affectedPaths: readonly string[];
}

export interface DetachedPresentationProtectionState {
  readonly hostId: string;
  readonly windowEpoch: number;
  readonly phase: 'detaching' | 'detached' | 'reattaching';
  readonly syncUncertain: boolean;
  readonly pendingSyncDocIds: readonly string[];
}

export interface ComputedBreadcrumbs {
  readonly shouldCollapse: boolean;
  readonly rootCrumb: RemoteBreadcrumb | null;
  readonly collapsedCrumbs: readonly RemoteBreadcrumb[];
  readonly visibleTailCrumbs: readonly RemoteBreadcrumb[];
}

export interface FilesWorkspaceDensity {
  readonly measured: boolean;
  readonly narrow: boolean;
  readonly veryNarrow: boolean;
  readonly short: boolean;
  readonly veryShort: boolean;
  readonly consolidateActions: boolean;
  readonly compactHeading: boolean;
  readonly condenseViewOptions: boolean;
  readonly hideSecondaryColumns: boolean;
  readonly noticesMaxHeightPx: number | null;
}

export interface OverflowMenuLayout {
  readonly placement: 'below' | 'above';
  readonly maxHeightPx: number;
}

export const OVERFLOW_MENU_MAX_HEIGHT_PX = 280;
export const OVERFLOW_MENU_MIN_HEIGHT_PX = 96;
export const OVERFLOW_MENU_DEFAULT_PREFERRED_HEIGHT_PX = 236;
export const OVERFLOW_MENU_EDGE_PADDING_PX = 4;
export const OVERFLOW_MENU_TRIGGER_GAP_PX = 4;

const ACTIVE_TRANSFER_STATES = new Set<TransferJob['state']>([
  'queued',
  'preparing',
  'transferring',
]);

const BLOCKING_MONACO_EDIT_STATES = new Set<ReadOnlyDocumentTab['editState']>([
  'openingForEdit',
  'savePreparation',
  'cancellingSave',
  'saving',
  'reloading',
  'outcomeUnknown',
]);

export const hasUnsafeClipboardPathChars = hasUnsafeRemotePathChars;

export function isSafeAbsoluteRemotePath(path: string): boolean {
  if (!path || !path.startsWith('/')) return false;
  if (hasUnsafeRemotePathChars(path)) return false;
  const trimmed = path.replace(/\/+$/, '');
  if (!trimmed) return true; // '/'
  const segments = trimmed.split('/').slice(1);
  return segments.every((segment) => segment.length > 0 && segment !== '.' && segment !== '..');
}

export function normalizeRemotePathForMatch(path: string): string {
  if (path === '/') return '/';
  const trimmed = path.replace(/\/+$/, '');
  return trimmed || '/';
}

export function isPathSameOrDescendant(candidatePath: string, targetPath: string): boolean {
  if (!isSafeAbsoluteRemotePath(candidatePath) || !isSafeAbsoluteRemotePath(targetPath)) {
    return false;
  }
  const candidate = normalizeRemotePathForMatch(candidatePath);
  const target = normalizeRemotePathForMatch(targetPath);
  if (candidate === target) return true;
  if (target === '/') return candidate.startsWith('/');
  return candidate.startsWith(`${target}/`);
}

export function buildRenameDestinationPath(sourcePath: string, newName: string): string {
  if (
    !newName ||
    newName === '.' ||
    newName === '..' ||
    newName.includes('/') ||
    hasUnsafeRemotePathChars(newName)
  ) {
    return newName;
  }
  const parent = parentRemotePath(sourcePath);
  if (!parent || !isSafeAbsoluteRemotePath(parent)) {
    return newName;
  }
  return parent === '/' ? `/${newName}` : `${parent}/${newName}`;
}

function isProtectedMonacoTabBlocking(tab: ReadOnlyDocumentTab): boolean {
  return Boolean(
    tab.dirty ||
      tab.editable ||
      tab.editDocumentId !== null ||
      tab.savePlan !== null ||
      tab.activeSaveOpId !== null ||
      tab.activeTransferJobId !== null ||
      tab.refreshPending ||
      tab.reloadPending ||
      tab.conflictRecovery ||
      tab.lastSaveOutcome === 'outcomeUnknown' ||
      BLOCKING_MONACO_EDIT_STATES.has(tab.editState),
  );
}

function describeMonacoBlockState(tab: ReadOnlyDocumentTab): string {
  if (tab.savePlan !== null || tab.editState === 'savePreparation' || tab.editState === 'cancellingSave') {
    return 'an active save approval plan';
  }
  if (tab.conflictRecovery || tab.editState === 'conflictDetected') {
    return 'active Conflict Recovery';
  }
  if (tab.editState === 'outcomeUnknown' || tab.lastSaveOutcome === 'outcomeUnknown') {
    return 'an unconfirmed save outcome';
  }
  if (
    tab.editState === 'saving' ||
    tab.activeSaveOpId !== null ||
    tab.activeTransferJobId !== null ||
    tab.refreshPending
  ) {
    return 'an active save operation';
  }
  if (tab.editState === 'reloading' || tab.reloadPending) {
    return 'an active reload operation';
  }
  if (tab.editState === 'openingForEdit') {
    return 'an active edit-authority request';
  }
  if (tab.dirty) {
    return 'unsaved changes';
  }
  return 'active Monaco edit authority';
}

function addUnique(list: string[], value: string): void {
  if (!list.includes(value)) {
    list.push(value);
  }
}

function matchesTargetOrDescendant(
  candidatePath: string,
  target: FileMutationTarget,
): boolean {
  if (isPathSameOrDescendant(candidatePath, target.sourcePath)) {
    return true;
  }
  if (target.destinationPath && isPathSameOrDescendant(candidatePath, target.destinationPath)) {
    return true;
  }
  return false;
}

function matchesTargetOrAncestorOrDescendant(
  candidatePath: string,
  target: FileMutationTarget,
): boolean {
  if (
    isPathSameOrDescendant(candidatePath, target.sourcePath) ||
    isPathSameOrDescendant(target.sourcePath, candidatePath)
  ) {
    return true;
  }
  if (
    target.destinationPath &&
    (isPathSameOrDescendant(candidatePath, target.destinationPath) ||
      isPathSameOrDescendant(target.destinationPath, candidatePath))
  ) {
    return true;
  }
  return false;
}

/**
 * Evaluates Files rename/delete admission against all live session editor,
 * legacy editor, fence, and transfer state before planning or executing a
 * remote filesystem mutation.
 */
export function evaluateFileMutationProtection({
  operation,
  targets,
  snapshot,
  transfers,
  session,
}: {
  operation: 'delete' | 'rename';
  targets: readonly FileMutationTarget[];
  snapshot: SessionProtectionSnapshot;
  transfers: readonly TransferJob[];
  session: Pick<SftpSessionInfo, 'hostId' | 'hostSessionId' | 'id'>;
}): FileMutationProtectionResult {
  const blockingReasons: string[] = [];
  const warnings: string[] = [];
  const affectedPaths: string[] = [];
  let hasMonacoBlocker = false;
  let hasRetainedUnresolvedBlocker = false;

  const verb = operation === 'delete' ? 'delete' : 'rename';
  const retainedHostDocs = snapshot.retainedHostDocuments ?? [];
  const retainedHostExternalEdits = snapshot.retainedHostExternalEdits ?? [];
  const retainedHostUnresolvedMutations = snapshot.retainedHostUnresolvedMutations ?? [];
  const retainedHostProtectionOverflow = snapshot.retainedHostProtectionOverflow === true;
  const globalHostCapacityFull =
    snapshot.globalHostCapacityFull === true ||
    snapshot.globalRetainedHostCapacityFull === true;

  if (retainedHostProtectionOverflow) {
    hasMonacoBlocker = true;
    hasRetainedUnresolvedBlocker = true;
    addUnique(
      blockingReasons,
      snapshot.retainedHostProtectionOverflowReason ??
        `Cannot ${verb}: retained unresolved-mutation protection reached capacity on this host, so affected documents cannot be verified safely. Disconnect or resolve host state before retrying.`,
    );
  } else if (globalHostCapacityFull) {
    hasMonacoBlocker = true;
    hasRetainedUnresolvedBlocker = true;
    addUnique(
      blockingReasons,
      `Cannot ${verb}: global retained unresolved-mutation host capacity is full across other hosts. Resolve or purge another host before dispatching mutations on this host.`,
    );
  } else if (
    snapshot.retainedHostReservedSlots !== undefined &&
    snapshot.retainedHostCapacityLimit !== undefined
  ) {
    const requiredSlots = targets.reduce(
      (sum, target) =>
        sum +
        (target.destinationPath !== undefined && target.destinationPath !== target.sourcePath
          ? 2
          : 1),
      0,
    );
    if (
      requiredSlots > 0 &&
      snapshot.retainedHostReservedSlots + requiredSlots > snapshot.retainedHostCapacityLimit
    ) {
      hasMonacoBlocker = true;
      hasRetainedUnresolvedBlocker = true;
      addUnique(
        blockingReasons,
        `Cannot ${verb}: host unresolved-mutation protection capacity (${snapshot.retainedHostCapacityLimit}) is full (${snapshot.retainedHostReservedSlots} reserved). Resolve or purge unresolved mutations on this host before retrying.`,
      );
    }
  }

  const sessionActiveTransfers = transfers.filter(
    (job) =>
      ACTIVE_TRANSFER_STATES.has(job.state) &&
      sameSessionOwnerTuple(
        { hostId: job.hostId, hostSessionId: job.hostSessionId, id: job.sftpSessionId },
        session,
      ),
  );

  const hasAnySessionProtection =
    snapshot.documents.length > 0 ||
    snapshot.pendingOpens.length > 0 ||
    snapshot.pendingEditOpenPaths.length > 0 ||
    snapshot.externalEdits.length > 0 ||
    snapshot.externalReservationPaths.length > 0 ||
    snapshot.unresolvedMutationFences.length > 0 ||
    snapshot.authorityFencePaths.length > 0 ||
    retainedHostDocs.length > 0 ||
    retainedHostExternalEdits.length > 0 ||
    retainedHostUnresolvedMutations.length > 0 ||
    sessionActiveTransfers.length > 0;

  if (hasAnySessionProtection) {
    for (const target of targets) {
      if (!isSafeAbsoluteRemotePath(target.sourcePath)) {
        hasMonacoBlocker = snapshot.documents.length > 0 || retainedHostDocs.length > 0;
        addUnique(
          blockingReasons,
          `Cannot ${verb} "${canonicalDisplayPath(target.sourcePath)}": the affected open-document set cannot be verified safely for this path. Save or close active editor sessions before retrying.`,
        );
      }
      if (target.destinationPath !== undefined && !isSafeAbsoluteRemotePath(target.destinationPath)) {
        hasMonacoBlocker = snapshot.documents.length > 0 || retainedHostDocs.length > 0;
        addUnique(
          blockingReasons,
          `Cannot rename to "${canonicalDisplayPath(target.destinationPath)}": the destination path cannot be verified safely against open editor documents. Use a plain entry name or close active editor sessions before retrying.`,
        );
      }
    }

    const unsafeDoc = [...snapshot.documents, ...retainedHostDocs].find(
      (doc) => !isSafeAbsoluteRemotePath(doc.path),
    );
    if (unsafeDoc) {
      hasMonacoBlocker = true;
      addUnique(
        blockingReasons,
        `Cannot ${verb}: open Editor document "${canonicalDisplayPath(unsafeDoc.path)}" cannot be verified safely against this operation. Close or resolve it before retrying.`,
      );
    }

    const unsafeExt = [...snapshot.externalEdits, ...retainedHostExternalEdits].find(
      (ext) => !isSafeAbsoluteRemotePath(ext.path),
    );
    if (unsafeExt) {
      addUnique(
        blockingReasons,
        `Cannot ${verb}: active quick-editor document "${canonicalDisplayPath(unsafeExt.path)}" cannot be verified safely against this operation. Close it before retrying.`,
      );
    }

    const unsafeFence = [
      ...snapshot.unresolvedMutationFences,
      ...retainedHostUnresolvedMutations,
    ].find((fence) => !isSafeAbsoluteRemotePath(fence.path));
    if (unsafeFence) {
      hasMonacoBlocker = true;
      addUnique(
        blockingReasons,
        `Cannot ${verb}: an unresolved write fence on "${canonicalDisplayPath(unsafeFence.path)}" prevents safely verifying affected documents.`,
      );
    }
  }

  for (const target of targets) {
    for (const doc of snapshot.documents) {
      if (!matchesTargetOrDescendant(doc.path, target)) continue;
      addUnique(affectedPaths, doc.path);
      if (isProtectedMonacoTabBlocking(doc)) {
        hasMonacoBlocker = true;
        const reason = describeMonacoBlockState(doc);
        addUnique(
          blockingReasons,
          `Cannot ${verb} "${canonicalDisplayPath(target.sourcePath)}": "${canonicalDisplayPath(doc.path)}" has ${reason} in the Editor. Save, resolve, or close the Editor tab before retrying.`,
        );
      } else if (
        snapshot.detachedPresentation &&
        snapshot.detachedPresentation.hostId === session.hostId &&
        (snapshot.detachedPresentation.phase !== 'detached' ||
          snapshot.detachedPresentation.syncUncertain ||
          snapshot.detachedPresentation.pendingSyncDocIds.includes(doc.id))
      ) {
        hasMonacoBlocker = true;
        addUnique(
          blockingReasons,
          `Cannot ${verb} "${canonicalDisplayPath(target.sourcePath)}": "${canonicalDisplayPath(doc.path)}" has a pending detached Editor handoff or draft synchronization. Wait for synchronization to complete before retrying.`,
        );
      } else {
        const isDescendant =
          normalizeRemotePathForMatch(doc.path) !==
          normalizeRemotePathForMatch(target.sourcePath);
        addUnique(
          warnings,
          isDescendant
            ? `Descendant file "${canonicalDisplayPath(doc.path)}" is open read-only in the Editor. Confirming will not close, reload, or retarget that tab.`
            : `File "${canonicalDisplayPath(doc.path)}" is open read-only in the Editor. Confirming will not close, reload, or retarget that tab.`,
        );
      }
    }

    for (const doc of retainedHostDocs) {
      if (!matchesTargetOrDescendant(doc.path, target)) continue;
      addUnique(affectedPaths, doc.path);
      const isProtectedRetained =
        doc.dirty ||
        doc.editState === 'outcomeUnknown' ||
        doc.lastSaveOutcome === 'outcomeUnknown' ||
        doc.editState === 'conflictDetected' ||
        Boolean(doc.conflictRecovery) ||
        doc.savePlan !== null ||
        doc.activeSaveOpId !== null ||
        doc.activeTransferJobId !== null;
      if (isProtectedRetained) {
        hasMonacoBlocker = true;
        const reason =
          doc.editState === 'outcomeUnknown' || doc.lastSaveOutcome === 'outcomeUnknown'
            ? 'an unconfirmed save outcome from an earlier session'
            : doc.conflictRecovery || doc.editState === 'conflictDetected'
              ? 'an unresolved revision conflict from an earlier session'
              : doc.dirty
                ? 'unsaved changes retained from an earlier session'
                : 'an active or interrupted editor state from an earlier session';
        addUnique(
          blockingReasons,
          `Cannot ${verb} "${canonicalDisplayPath(target.sourcePath)}": "${canonicalDisplayPath(doc.path)}" has ${reason} on this host. Discard, resolve, or close the Editor tab before retrying.`,
        );
      } else {
        const isDescendant =
          normalizeRemotePathForMatch(doc.path) !==
          normalizeRemotePathForMatch(target.sourcePath);
        addUnique(
          warnings,
          isDescendant
            ? `Descendant file "${canonicalDisplayPath(doc.path)}" is open from an earlier session in the Editor. Confirming will not close, reload, or retarget that tab.`
            : `File "${canonicalDisplayPath(doc.path)}" is open from an earlier session in the Editor. Confirming will not close, reload, or retarget that tab.`,
        );
      }
    }

    for (const ext of retainedHostExternalEdits) {
      if (!matchesTargetOrDescendant(ext.path, target)) continue;
      addUnique(affectedPaths, ext.path);
      const detail = ext.outcomeUnknown
        ? 'an unconfirmed quick-editor save outcome from an earlier session'
        : ext.dirty
          ? 'unsaved quick-editor changes retained from an earlier session'
          : 'an earlier quick-editor session still open on this host';
      addUnique(
        blockingReasons,
        `Cannot ${verb} "${canonicalDisplayPath(target.sourcePath)}": "${canonicalDisplayPath(ext.path)}" has ${detail}. Close or resolve it before retrying.`,
      );
    }

    for (const retainedMutation of retainedHostUnresolvedMutations) {
      if (!matchesTargetOrAncestorOrDescendant(retainedMutation.path, target)) continue;
      addUnique(affectedPaths, retainedMutation.path);
      hasRetainedUnresolvedBlocker = true;
      if (retainedMutation.source === 'editorSave') {
        hasMonacoBlocker = true;
      }
      addUnique(
        blockingReasons,
        `Cannot ${verb} "${canonicalDisplayPath(target.sourcePath)}": "${canonicalDisplayPath(retainedMutation.path)}" has a retained unresolved mutation from an earlier session on this host. Resolve or wait for settlement before retrying.`,
      );
    }

    for (const pending of snapshot.pendingOpens) {
      if (!matchesTargetOrDescendant(pending.path, target)) continue;
      addUnique(affectedPaths, pending.path);
      hasMonacoBlocker = true;
      addUnique(
        blockingReasons,
        `Cannot ${verb} "${canonicalDisplayPath(target.sourcePath)}": "${canonicalDisplayPath(pending.path)}" is currently opening in the Editor. Wait or cancel the load before retrying.`,
      );
    }

    for (const pendingPath of snapshot.pendingEditOpenPaths) {
      if (!matchesTargetOrDescendant(pendingPath, target)) continue;
      addUnique(affectedPaths, pendingPath);
      hasMonacoBlocker = true;
      addUnique(
        blockingReasons,
        `Cannot ${verb} "${canonicalDisplayPath(target.sourcePath)}": "${canonicalDisplayPath(pendingPath)}" is acquiring Editor write authority. Wait before retrying.`,
      );
    }

    for (const ext of snapshot.externalEdits) {
      if (!matchesTargetOrDescendant(ext.path, target)) continue;
      addUnique(affectedPaths, ext.path);
      const detail = ext.outcomeUnknown
        ? 'an unconfirmed quick-editor save outcome'
        : ext.phase !== 'idle'
          ? 'an active quick-editor operation'
          : ext.dirty
            ? 'unsaved quick-editor changes'
            : 'an active quick-editor session';
      addUnique(
        blockingReasons,
        `Cannot ${verb} "${canonicalDisplayPath(target.sourcePath)}": "${canonicalDisplayPath(ext.path)}" has ${detail}. Save or close the quick editor before retrying.`,
      );
    }

    for (const reservedPath of snapshot.externalReservationPaths) {
      if (!matchesTargetOrDescendant(reservedPath, target)) continue;
      addUnique(affectedPaths, reservedPath);
      addUnique(
        blockingReasons,
        `Cannot ${verb} "${canonicalDisplayPath(target.sourcePath)}": "${canonicalDisplayPath(reservedPath)}" is opening in the quick editor. Wait before retrying.`,
      );
    }

    for (const fence of snapshot.unresolvedMutationFences) {
      if (!matchesTargetOrAncestorOrDescendant(fence.path, target)) continue;
      addUnique(affectedPaths, fence.path);
      hasMonacoBlocker = true;
      hasRetainedUnresolvedBlocker = true;
      addUnique(
        blockingReasons,
        `Cannot ${verb} "${canonicalDisplayPath(target.sourcePath)}": "${canonicalDisplayPath(fence.path)}" has an unresolved mutation fence from an unconfirmed save. Reload or resolve the fenced document before retrying.`,
      );
    }

    for (const fencePath of snapshot.authorityFencePaths) {
      if (!matchesTargetOrDescendant(fencePath, target)) continue;
      addUnique(affectedPaths, fencePath);
      hasMonacoBlocker = true;
      addUnique(
        blockingReasons,
        `Cannot ${verb} "${canonicalDisplayPath(target.sourcePath)}": "${canonicalDisplayPath(fencePath)}" has a stale edit-authority fence pending cleanup.`,
      );
    }

    for (const job of sessionActiveTransfers) {
      const targetDisplay = canonicalDisplayPath(target.sourcePath);
      const destDisplay = target.destinationPath
        ? canonicalDisplayPath(target.destinationPath)
        : null;
      const matchesSource =
        job.sourceDisplay === targetDisplay ||
        job.destinationDisplay === targetDisplay ||
        (isSafeAbsoluteRemotePath(job.destinationDisplay) &&
          isPathSameOrDescendant(job.destinationDisplay, target.sourcePath)) ||
        (isSafeAbsoluteRemotePath(job.sourceDisplay) &&
          isPathSameOrDescendant(job.sourceDisplay, target.sourcePath));
      const matchesDest =
        destDisplay !== null &&
        (job.sourceDisplay === destDisplay ||
          job.destinationDisplay === destDisplay ||
          (isSafeAbsoluteRemotePath(job.destinationDisplay) &&
            target.destinationPath !== undefined &&
            isPathSameOrDescendant(job.destinationDisplay, target.destinationPath)) ||
          (isSafeAbsoluteRemotePath(job.sourceDisplay) &&
            target.destinationPath !== undefined &&
            isPathSameOrDescendant(job.sourceDisplay, target.destinationPath)));
      if (matchesSource || matchesDest) {
        addUnique(affectedPaths, target.sourcePath);
        addUnique(
          blockingReasons,
          `Cannot ${verb} "${canonicalDisplayPath(target.sourcePath)}": an active transfer (${job.state}) targets this path or its contents. Wait for or cancel the transfer before retrying.`,
        );
      }
    }

    if (target.kind === 'symlink' && hasAnySessionProtection && blockingReasons.length === 0) {
      addUnique(
        warnings,
        `Selected entry "${canonicalDisplayPath(target.sourcePath)}" is a symbolic link; link target aliases are not resolved by the UI.`,
      );
    }
  }

  return {
    blocked: blockingReasons.length > 0,
    blockingReasons,
    warnings,
    hasMonacoBlocker,
    hasRetainedUnresolvedBlocker,
    affectedPaths,
  };
}

export function computeVisibleBreadcrumbs(
  breadcrumbs: readonly RemoteBreadcrumb[],
  containerWidthPx: number,
  compact: boolean,
): ComputedBreadcrumbs {
  if (breadcrumbs.length === 0) {
    return {
      shouldCollapse: false,
      rootCrumb: null,
      collapsedCrumbs: [],
      visibleTailCrumbs: [],
    };
  }

  let maxVisible: number;
  let tailCount: number;
  if (containerWidthPx > 0) {
    if (containerWidthPx < 280) {
      maxVisible = 2;
      tailCount = 1;
    } else if (containerWidthPx < 420) {
      maxVisible = 3;
      tailCount = 2;
    } else if (containerWidthPx < 600) {
      maxVisible = 4;
      tailCount = 2;
    } else if (containerWidthPx < 780) {
      maxVisible = 5;
      tailCount = 3;
    } else {
      maxVisible = 6;
      tailCount = 3;
    }
  } else {
    maxVisible = compact ? 4 : 6;
    tailCount = compact ? 2 : 3;
  }

  const shouldCollapse = breadcrumbs.length > maxVisible && breadcrumbs.length >= 3;
  if (!shouldCollapse) {
    return {
      shouldCollapse: false,
      rootCrumb: null,
      collapsedCrumbs: [],
      visibleTailCrumbs: breadcrumbs,
    };
  }

  const safeTailCount = Math.min(tailCount, Math.max(1, breadcrumbs.length - 2));
  return {
    shouldCollapse: true,
    rootCrumb: breadcrumbs[0] ?? null,
    collapsedCrumbs: breadcrumbs.slice(1, breadcrumbs.length - safeTailCount),
    visibleTailCrumbs: breadcrumbs.slice(breadcrumbs.length - safeTailCount),
  };
}

/**
 * Computes Files workspace layout density from the live panel dimensions
 * rather than viewport width so embedded/split panels adapt independently.
 */
export function computeFilesWorkspaceDensity({
  panelWidthPx,
  panelHeightPx,
  compact,
}: {
  panelWidthPx: number;
  panelHeightPx: number;
  compact: boolean;
}): FilesWorkspaceDensity {
  const measured = panelWidthPx > 0 || panelHeightPx > 0;
  const narrow = panelWidthPx > 0 && panelWidthPx < 560;
  const veryNarrow = panelWidthPx > 0 && panelWidthPx < 360;
  const short = panelHeightPx > 0 && panelHeightPx < 580;
  const veryShort = panelHeightPx > 0 && panelHeightPx < 460;
  const consolidateActions = measured ? narrow || short : false;
  const condenseViewOptions = measured ? narrow || short : false;
  const hideSecondaryColumns =
    panelWidthPx > 0 ? panelWidthPx < 600 : compact;
  const noticesMaxHeightPx =
    measured && (narrow || short) && panelHeightPx > 0
      ? Math.max(64, Math.min(116, Math.floor(panelHeightPx * 0.24)))
      : null;

  return {
    measured,
    narrow,
    veryNarrow,
    short,
    veryShort,
    consolidateActions,
    compactHeading: compact || narrow || short,
    condenseViewOptions,
    hideSecondaryColumns,
    noticesMaxHeightPx,
  };
}

/**
 * Computes bounded placement and height for the Files overflow menu so it stays
 * inside both the Files workspace overflow boundary and the application viewport.
 */
export function computeOverflowMenuLayout({
  workspaceTop,
  workspaceBottom,
  triggerTop,
  triggerBottom,
  viewportHeight,
  contentHeightPx,
}: {
  workspaceTop: number;
  workspaceBottom: number;
  triggerTop: number;
  triggerBottom: number;
  viewportHeight: number;
  contentHeightPx?: number;
}): OverflowMenuLayout {
  if (workspaceBottom <= workspaceTop || triggerBottom <= triggerTop || viewportHeight <= 0) {
    return {
      placement: 'below',
      maxHeightPx: OVERFLOW_MENU_MAX_HEIGHT_PX,
    };
  }

  const clipTop = Math.max(
    OVERFLOW_MENU_EDGE_PADDING_PX,
    workspaceTop + OVERFLOW_MENU_EDGE_PADDING_PX,
  );
  const clipBottom = Math.min(
    viewportHeight - OVERFLOW_MENU_EDGE_PADDING_PX,
    workspaceBottom - OVERFLOW_MENU_EDGE_PADDING_PX,
  );
  const spaceBelow = Math.max(
    0,
    Math.floor(clipBottom - (triggerBottom + OVERFLOW_MENU_TRIGGER_GAP_PX)),
  );
  const spaceAbove = Math.max(
    0,
    Math.floor(triggerTop - OVERFLOW_MENU_TRIGGER_GAP_PX - clipTop),
  );
  const preferredHeight = Math.min(
    OVERFLOW_MENU_MAX_HEIGHT_PX,
    Math.max(
      OVERFLOW_MENU_MIN_HEIGHT_PX,
      Math.ceil(contentHeightPx ?? OVERFLOW_MENU_DEFAULT_PREFERRED_HEIGHT_PX),
    ),
  );

  const placement: 'below' | 'above' =
    spaceBelow >= preferredHeight || spaceBelow >= spaceAbove ? 'below' : 'above';
  const available = placement === 'below' ? spaceBelow : spaceAbove;
  const maxHeightPx =
    available > 0
      ? Math.min(OVERFLOW_MENU_MAX_HEIGHT_PX, available)
      : OVERFLOW_MENU_MIN_HEIGHT_PX;

  return { placement, maxHeightPx };
}
