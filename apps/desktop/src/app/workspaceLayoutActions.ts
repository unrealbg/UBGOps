import type { Host } from '@ubgops/protocol';
import type { WorkspaceSection } from '../components/HostSidebar';
import type {
  WorkspacePaneId,
  WorkspaceVisibility,
} from '../features/workspace/WorkspaceSplitLayout';
import type { PersistedWorkspaceLayoutPreferences } from '../features/workspace/workspaceLayoutPersistence';
import {
  admitPanelLayoutTransition,
  type HostTransitionGuardEvaluation,
} from '../features/workspace/workspaceTransitionAdmission';
import {
  createDefaultHostLayout,
  sectionPresetPanels,
  type WorkspaceHostLayoutState,
} from './appWorkspaceTypes';

export interface SelectedHostLayoutActionContext {
  selectedHost: Host | null;
  section: WorkspaceSection;
  layoutByHost: Record<string, WorkspaceHostLayoutState>;
  getLatestLayoutPrefs: () => PersistedWorkspaceLayoutPreferences;
  getLiveHostGuard: (targetHostId: string | null | undefined) => HostTransitionGuardEvaluation;
  persistDefaultPanels: (panels: WorkspaceVisibility) => void;
  updateHostLayout: (
    targetHostId: string,
    updater: (current: WorkspaceHostLayoutState) => WorkspaceHostLayoutState,
    fallbackPanels?: WorkspaceVisibility,
  ) => void;
  setNavigationBlockedNotice: (notice: string | null) => void;
}

export function performToggleSelectedHostPanel(
  ctx: SelectedHostLayoutActionContext,
  pane: WorkspacePaneId,
) {
  const {
    selectedHost,
    section,
    layoutByHost,
    getLatestLayoutPrefs,
    getLiveHostGuard,
    persistDefaultPanels,
    updateHostLayout,
    setNavigationBlockedNotice,
  } = ctx;
  if (!selectedHost) return;
  const guard = getLiveHostGuard(selectedHost.id);
  const prefs = getLatestLayoutPrefs();
  const current =
    layoutByHost[selectedHost.id] ??
    createDefaultHostLayout(sectionPresetPanels(section, prefs.defaultPanels), prefs);
  if (current.maximizedPane !== null) {
    if (current.maximizedPane === pane) return;
    const nextPanels: WorkspaceVisibility = {
      files: pane === 'files' || current.maximizedPane === 'files',
      editor: pane === 'editor' || current.maximizedPane === 'editor',
      terminal: pane === 'terminal' || current.maximizedPane === 'terminal',
    };
    const admission = admitPanelLayoutTransition(guard, nextPanels, null);
    if (!admission.allowed) {
      setNavigationBlockedNotice(admission.reason);
      return;
    }
    setNavigationBlockedNotice(null);
    updateHostLayout(selectedHost.id, (prev) => ({
      ...prev,
      requestedPanels: nextPanels,
      maximizedPane: null,
      filesVisited: prev.filesVisited || nextPanels.files,
      terminalVisited: prev.terminalVisited || nextPanels.terminal,
    }));
    persistDefaultPanels(nextPanels);
    return;
  }
  const nextPanels: WorkspaceVisibility = {
    ...current.requestedPanels,
    [pane]: !current.requestedPanels[pane],
  };
  if (!nextPanels.files && !nextPanels.editor && !nextPanels.terminal) return;
  const admission = admitPanelLayoutTransition(guard, nextPanels, null);
  if (!admission.allowed) {
    setNavigationBlockedNotice(admission.reason);
    return;
  }
  setNavigationBlockedNotice(null);
  updateHostLayout(selectedHost.id, (prev) => ({
    ...prev,
    requestedPanels: nextPanels,
    filesVisited: prev.filesVisited || nextPanels.files,
    terminalVisited: prev.terminalVisited || nextPanels.terminal,
  }));
  persistDefaultPanels(nextPanels);
}

export function performShowSelectedHostThreePane(ctx: SelectedHostLayoutActionContext) {
  const {
    selectedHost,
    getLiveHostGuard,
    persistDefaultPanels,
    updateHostLayout,
    setNavigationBlockedNotice,
  } = ctx;
  if (!selectedHost) return;
  const nextPanels: WorkspaceVisibility = { files: true, editor: true, terminal: true };
  const admission = admitPanelLayoutTransition(
    getLiveHostGuard(selectedHost.id),
    nextPanels,
    null,
  );
  if (!admission.allowed) {
    setNavigationBlockedNotice(admission.reason);
    return;
  }
  setNavigationBlockedNotice(null);
  updateHostLayout(selectedHost.id, (prev) => ({
    ...prev,
    requestedPanels: nextPanels,
    maximizedPane: null,
    filesVisited: true,
    terminalVisited: true,
  }));
  persistDefaultPanels(nextPanels);
}

export function performToggleSelectedHostMaximizePane(
  ctx: SelectedHostLayoutActionContext,
  pane: WorkspacePaneId,
) {
  const {
    selectedHost,
    section,
    layoutByHost,
    getLatestLayoutPrefs,
    getLiveHostGuard,
    updateHostLayout,
    setNavigationBlockedNotice,
  } = ctx;
  if (!selectedHost) return;
  const prefs = getLatestLayoutPrefs();
  const current =
    layoutByHost[selectedHost.id] ??
    createDefaultHostLayout(sectionPresetPanels(section, prefs.defaultPanels), prefs);
  const nextMaximized = current.maximizedPane === pane ? null : pane;
  const admission = admitPanelLayoutTransition(
    getLiveHostGuard(selectedHost.id),
    current.requestedPanels,
    nextMaximized,
  );
  if (!admission.allowed) {
    setNavigationBlockedNotice(admission.reason);
    return;
  }
  setNavigationBlockedNotice(null);
  updateHostLayout(selectedHost.id, (prev) => ({
    ...prev,
    maximizedPane: prev.maximizedPane === pane ? null : pane,
    filesVisited: prev.filesVisited || pane === 'files',
    terminalVisited: prev.terminalVisited || pane === 'terminal',
  }));
}

export function performRestoreSelectedHostSplit(ctx: SelectedHostLayoutActionContext) {
  const {
    selectedHost,
    section,
    layoutByHost,
    getLatestLayoutPrefs,
    getLiveHostGuard,
    updateHostLayout,
    setNavigationBlockedNotice,
  } = ctx;
  if (!selectedHost) return;
  const prefs = getLatestLayoutPrefs();
  const current =
    layoutByHost[selectedHost.id] ??
    createDefaultHostLayout(sectionPresetPanels(section, prefs.defaultPanels), prefs);
  const admission = admitPanelLayoutTransition(
    getLiveHostGuard(selectedHost.id),
    current.requestedPanels,
    null,
  );
  if (!admission.allowed) {
    setNavigationBlockedNotice(admission.reason);
    return;
  }
  setNavigationBlockedNotice(null);
  updateHostLayout(selectedHost.id, (prev) => ({
    ...prev,
    maximizedPane: null,
  }));
}
