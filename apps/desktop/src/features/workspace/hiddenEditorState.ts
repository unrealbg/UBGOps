import type { UnresolvedMutationFence } from '../editor/editorLifecycle';
import type { ReadOnlyDocumentTab } from '../editor/ReadOnlyEditorRegistry';

export type EditorBadgeTone = 'clean' | 'saving' | 'dirty' | 'unknown';

export interface HostHiddenEditorSummary {
  readonly hostId: string;
  readonly openTabCount: number;
  readonly dirtyCount: number;
  readonly conflictCount: number;
  readonly outcomeUnknownCount: number;
  readonly unresolvedFenceCount: number;
  readonly savingCount: number;
  readonly failedCount: number;
  readonly approvalCount: number;
  readonly requiresAttention: boolean;
  readonly badgeTone: EditorBadgeTone;
  readonly attentionTabId: string | null;
  readonly summaryText: string | null;
}

function isTabSaving(tab: ReadOnlyDocumentTab): boolean {
  return (
    tab.editState === 'saving' ||
    tab.editState === 'savePreparation' ||
    tab.editState === 'cancellingSave' ||
    tab.editState === 'reloading' ||
    tab.editState === 'openingForEdit' ||
    tab.activeSaveOpId !== null ||
    tab.refreshPending ||
    tab.reloadPending
  );
}

function isTabOutcomeUnknown(tab: ReadOnlyDocumentTab): boolean {
  return tab.editState === 'outcomeUnknown' || tab.lastSaveOutcome === 'outcomeUnknown';
}

function isTabConflict(tab: ReadOnlyDocumentTab): boolean {
  return tab.editState === 'conflictDetected' || Boolean(tab.conflictRecovery);
}

/**
 * Summarizes hidden Editor document attention state strictly for one host.
 * Never exposes document names, paths, or contents from any host.
 */
export function summarizeHostHiddenEditorState(
  hostId: string,
  documents: readonly ReadOnlyDocumentTab[],
  unresolvedMutationFences: readonly UnresolvedMutationFence[],
): HostHiddenEditorSummary {
  const hostTabs = documents.filter((doc) => doc.hostId === hostId);
  const hostFences = unresolvedMutationFences.filter((fence) => fence.hostId === hostId);

  let dirtyCount = 0;
  let conflictCount = 0;
  let outcomeUnknownCount = 0;
  let savingCount = 0;
  let failedCount = 0;
  let approvalCount = 0;

  let firstApprovalTabId: string | null = null;
  let firstUnknownTabId: string | null = null;
  let firstConflictTabId: string | null = null;
  let firstDirtyTabId: string | null = null;
  let firstSavingTabId: string | null = null;
  let firstFailedTabId: string | null = null;

  for (const tab of hostTabs) {
    if (tab.savePlan !== null) {
      approvalCount += 1;
      firstApprovalTabId ??= tab.id;
    }
    if (isTabOutcomeUnknown(tab)) {
      outcomeUnknownCount += 1;
      firstUnknownTabId ??= tab.id;
    }
    if (isTabConflict(tab)) {
      conflictCount += 1;
      firstConflictTabId ??= tab.id;
    }
    if (tab.dirty) {
      dirtyCount += 1;
      firstDirtyTabId ??= tab.id;
    }
    if (isTabSaving(tab)) {
      savingCount += 1;
      firstSavingTabId ??= tab.id;
    }
    if (tab.editState === 'saveFailed') {
      failedCount += 1;
      firstFailedTabId ??= tab.id;
    }
  }

  const unresolvedFenceCount = hostFences.length;
  const requiresAttention =
    dirtyCount > 0 ||
    conflictCount > 0 ||
    outcomeUnknownCount > 0 ||
    unresolvedFenceCount > 0 ||
    approvalCount > 0 ||
    failedCount > 0;

  const badgeTone: EditorBadgeTone =
    outcomeUnknownCount > 0 || unresolvedFenceCount > 0
      ? 'unknown'
      : conflictCount > 0 || dirtyCount > 0 || approvalCount > 0 || failedCount > 0
        ? 'dirty'
        : savingCount > 0
          ? 'saving'
          : 'clean';

  const attentionTabId =
    firstApprovalTabId ??
    firstUnknownTabId ??
    firstConflictTabId ??
    firstDirtyTabId ??
    firstSavingTabId ??
    firstFailedTabId ??
    hostTabs[0]?.id ??
    null;

  const parts: string[] = [];
  if (approvalCount > 0) {
    parts.push(`${approvalCount} pending save approval${approvalCount === 1 ? '' : 's'}`);
  }
  if (outcomeUnknownCount > 0) {
    parts.push(`${outcomeUnknownCount} unconfirmed save outcome${outcomeUnknownCount === 1 ? '' : 's'}`);
  } else if (unresolvedFenceCount > 0) {
    parts.push(`${unresolvedFenceCount} unresolved write lock${unresolvedFenceCount === 1 ? '' : 's'}`);
  }
  if (conflictCount > 0) {
    parts.push(`${conflictCount} revision conflict${conflictCount === 1 ? '' : 's'}`);
  }
  if (dirtyCount > 0) {
    parts.push(`${dirtyCount} unsaved change${dirtyCount === 1 ? '' : 's'}`);
  }
  if (failedCount > 0) {
    parts.push(`${failedCount} failed save${failedCount === 1 ? '' : 's'}`);
  }

  return {
    hostId,
    openTabCount: hostTabs.length,
    dirtyCount,
    conflictCount,
    outcomeUnknownCount,
    unresolvedFenceCount,
    savingCount,
    failedCount,
    approvalCount,
    requiresAttention,
    badgeTone,
    attentionTabId,
    summaryText: parts.length > 0 ? parts.join(' · ') : null,
  };
}
