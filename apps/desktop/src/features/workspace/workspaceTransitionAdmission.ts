import type { WorkspaceSection } from '../../components/HostSidebar';
import type { ReadOnlyDocumentTab } from '../editor/ReadOnlyEditorRegistry';
import type { WorkspacePaneId, WorkspaceVisibility } from './WorkspaceSplitLayout';

export interface HostLocalGuardState {
  readonly editorConfirmOpen: boolean;
  readonly filesGuardActive: boolean;
}

export interface HostTransitionGuardEvaluation {
  readonly active: boolean;
  readonly editorActive: boolean;
  readonly filesActive: boolean;
  readonly reason: string | null;
}

export type TransitionAdmissionResult =
  | { readonly allowed: true; readonly reason: null }
  | { readonly allowed: false; readonly reason: string };

const EDITOR_TRANSITION_BLOCK_REASON =
  'Complete or cancel the active Save Approval, confirmation dialog, or Conflict Recovery before hiding or leaving the Editor panel.';

const FILES_TRANSITION_BLOCK_REASON =
  'Complete or cancel the active file operation dialog, approval, or quick-editor modal before hiding or leaving the Files panel.';

export function evaluateHostTransitionGuard(
  hostId: string | null | undefined,
  documents: readonly ReadOnlyDocumentTab[],
  localGuard?: HostLocalGuardState,
): HostTransitionGuardEvaluation {
  if (!hostId) {
    return {
      active: false,
      editorActive: false,
      filesActive: false,
      reason: null,
    };
  }
  const editorRegistryActive = documents.some(
    (doc) =>
      doc.hostId === hostId &&
      (doc.savePlan !== null ||
        doc.editState === 'savePreparation' ||
        doc.editState === 'cancellingSave' ||
        Boolean(doc.conflictRecovery)),
  );
  const editorActive = Boolean(editorRegistryActive || localGuard?.editorConfirmOpen);
  const filesActive = Boolean(localGuard?.filesGuardActive);

  if (editorActive) {
    return {
      active: true,
      editorActive: true,
      filesActive,
      reason: EDITOR_TRANSITION_BLOCK_REASON,
    };
  }
  if (filesActive) {
    return {
      active: true,
      editorActive: false,
      filesActive: true,
      reason: FILES_TRANSITION_BLOCK_REASON,
    };
  }
  return {
    active: false,
    editorActive: false,
    filesActive: false,
    reason: null,
  };
}

export function admitPanelLayoutTransition(
  guard: HostTransitionGuardEvaluation,
  targetPanels: WorkspaceVisibility,
  targetMaximized: WorkspacePaneId | null,
): TransitionAdmissionResult {
  const nextWillShowEditor =
    targetMaximized !== null ? targetMaximized === 'editor' : targetPanels.editor;
  const nextWillShowFiles =
    targetMaximized !== null ? targetMaximized === 'files' : targetPanels.files;

  if (guard.editorActive && !nextWillShowEditor) {
    return { allowed: false, reason: EDITOR_TRANSITION_BLOCK_REASON };
  }
  if (guard.filesActive && !nextWillShowFiles) {
    return { allowed: false, reason: FILES_TRANSITION_BLOCK_REASON };
  }
  return { allowed: true, reason: null };
}

export function admitHostSwitchTransition(
  guard: HostTransitionGuardEvaluation,
  currentHostId: string | null | undefined,
  nextHostId: string | null,
): TransitionAdmissionResult {
  if (currentHostId && nextHostId !== currentHostId && guard.active) {
    return {
      allowed: false,
      reason: guard.reason ?? EDITOR_TRANSITION_BLOCK_REASON,
    };
  }
  return { allowed: true, reason: null };
}

export function admitSectionTransition(
  guard: HostTransitionGuardEvaluation,
  currentSection: WorkspaceSection,
  nextSection: WorkspaceSection,
  targetPreset: WorkspaceVisibility,
): TransitionAdmissionResult {
  if (!guard.active) {
    return { allowed: true, reason: null };
  }
  const wouldCollapseGuarded =
    nextSection !== currentSection ||
    (guard.editorActive && !targetPreset.editor) ||
    (guard.filesActive && !targetPreset.files);
  if (wouldCollapseGuarded) {
    return {
      allowed: false,
      reason: guard.reason ?? EDITOR_TRANSITION_BLOCK_REASON,
    };
  }
  return { allowed: true, reason: null };
}
