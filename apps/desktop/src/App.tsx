import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type { CredentialInput, Host, HostInput } from '@ubgops/protocol';
import { SecurityWorkspace } from './features/security/SecurityWorkspace';
import { Button, Modal, Notice, Spinner } from '@ubgops/ui';
import { hostApi, applicationError, windowCloseApi, type WindowCloseChallenge } from './api/client';
import { hostKeys, useHosts, useHostSession } from './api/queries';
import { useSelection } from './state/selection';
import { CommandPalette } from './components/CommandPalette';
import { ConnectionBadge } from './components/ConnectionBadge';
import { HostSidebar, type WorkspaceSection } from './components/HostSidebar';
import { Icon } from './components/Icon';
import { UpdateCheck } from './components/UpdateCheck';
import { isBrowserReloadOrNavigationKey } from './browserNavigationGuard';
import { HostForm } from './features/hosts/HostForm';
import { HostList } from './features/hosts/HostList';
import { HostOverview } from './features/overview/HostOverview';
import { CompactMonitorStrip } from './features/overview/CompactMonitorStrip';
import { LiveMonitoring } from './features/overview/LiveMonitoring';
import { TerminalWorkspace, type TerminalWorkspaceHandle } from './features/terminal/TerminalWorkspace';
import type { TerminalCwdSignal } from './features/terminal/terminalCwd';
import { FilesWorkspace } from './features/files/FilesWorkspace';
import type { ProtectedWorkSnapshot } from './features/editor/editorLifecycle';
import { ReadOnlyEditorProvider, useReadOnlyEditor } from './features/editor/ReadOnlyEditorRegistry';
import {
  ReadOnlyEditorPanel,
  type QuickOpenRemoteFile,
  type ReadOnlyEditorPanelHandle,
  type ReadOnlyEditorPanelUiState,
} from './features/editor/ReadOnlyEditorPanel';
import {
  useDetachedEditorBridge,
  type HostDetachedContext,
} from './features/editor/useDetachedEditorBridge';
import {
  WorkspaceSplitLayout,
  type WorkspacePaneId,
  type WorkspaceVisibility,
} from './features/workspace/WorkspaceSplitLayout';
import {
  clampEditorFraction,
  clampLeftFraction,
  loadWorkspaceLayoutPreferences,
  sameWorkspaceLayoutPreferences,
  sanitizeWorkspaceLayoutPreferences,
  saveWorkspaceLayoutPreferences,
  type PersistedWorkspaceLayoutPreferences,
} from './features/workspace/workspaceLayoutPersistence';
import {
  loadWorkspaceFeaturePreferences,
  sameWorkspaceFeaturePreferences,
  sanitizeWorkspaceFeaturePreferences,
  saveWorkspaceFeaturePreferences,
  type PersistedWorkspaceFeaturePreferences,
} from './features/workspace/workspaceFeaturePreferences';
import { summarizeHostHiddenEditorState } from './features/workspace/hiddenEditorState';
import { useHostSftpSession } from './features/workspace/useHostSftpSession';
import {
  admitHostSwitchTransition,
  admitPanelLayoutTransition,
  admitSectionTransition,
  evaluateHostTransitionGuard,
  type HostLocalGuardState,
} from './features/workspace/workspaceTransitionAdmission';
import { ServicesWorkspace } from './features/services/ServicesWorkspace';
import { LogsWorkspace } from './features/logs/LogsWorkspace';
import { ContainersWorkspace } from './features/containers/ContainersWorkspace';
import { NetworkWorkspace } from './features/network/NetworkWorkspace';

export const CLEAN_ACK_RESPONSE_TIMEOUT_MS = 4000;

type ClosePromptPhase = 'confirm' | 'reconciling' | 'committed';

interface ClosePromptState {
  readonly challenge: WindowCloseChallenge | null;
  readonly snapshot: ProtectedWorkSnapshot;
  readonly protectedWorkRevision: number;
  readonly phase: ClosePromptPhase;
  readonly error: string | null;
}

type DialogState =
  | { type: 'add' }
  | { type: 'edit'; host: Host }
  | { type: 'delete'; host: Host }
  | null;

interface WorkspaceHostLayoutState {
  readonly requestedPanels: WorkspaceVisibility;
  readonly maximizedPane: WorkspacePaneId | null;
  readonly leftFraction: number;
  readonly editorFraction: number;
  readonly filesVisited: boolean;
  readonly terminalVisited: boolean;
}

function createDefaultHostLayout(
  initialPanels: WorkspaceVisibility,
  prefs: Pick<PersistedWorkspaceLayoutPreferences, 'leftFraction' | 'editorFraction'>,
): WorkspaceHostLayoutState {
  return {
    requestedPanels: initialPanels,
    maximizedPane: null,
    leftFraction: prefs.leftFraction,
    editorFraction: prefs.editorFraction,
    filesVisited: initialPanels.files,
    terminalVisited: initialPanels.terminal,
  };
}

function sectionPresetPanels(
  section: WorkspaceSection,
  defaultPanels: WorkspaceVisibility = { files: true, editor: false, terminal: true },
): WorkspaceVisibility {
  if (section === 'files') {
    return { files: true, editor: false, terminal: false };
  }
  if (section === 'terminal') {
    return { files: false, editor: false, terminal: true };
  }
  return defaultPanels;
}

const SECTION_LABELS: Record<WorkspaceSection, string> = {
  overview: 'Overview',
  terminal: 'Terminal',
  files: 'Files',
  services: 'Services',
  network: 'Network',
  security: 'Security',
  logs: 'Logs',
  containers: 'Containers',
};

// A host's three integrated workspaces always occupy these same parent slots inside
// WorkspaceSplitLayout. Visibility and maximize states change presentation only,
// never component ownership, Monaco models, PTY sessions, or SFTP authority.
function SshWorkspace({
  host,
  hostVisible,
  embedded = false,
  layoutState,
  chromeFocus,
  sidebarCollapsed,
  onCollapseSidebar,
  hostSessionId = null,
  monitoringOpen = false,
  monitoringSlot,
  onToggleMonitoring,
  onToggleChromeFocus,
  onShowOverview,
  onUpdateLayout,
  onPersistDefaultPanels,
  onCommitFractions,
  onEffectivePanelsChange,
  onModalGuardChange,
  onRegisterNewTerminal,
  followTerminalFolder = true,
  onToggleFollowTerminalFolder,
  terminalSyntaxHighlighting = true,
  onToggleTerminalSyntaxHighlighting,
  detachedHostId = null,
  detachedPhase = 'docked',
  detachedInitialUiState,
  onRegisterDetachedContext,
  onNotifyDetachedContextUpdated,
  onRequestDetach,
  onRequestReattach,
  onFocusDetachedWindow,
}: {
  host: Host;
  hostVisible: boolean;
  embedded?: boolean;
  layoutState: WorkspaceHostLayoutState;
  chromeFocus: boolean;
  sidebarCollapsed: boolean;
  onCollapseSidebar: () => void;
  hostSessionId?: string | null;
  monitoringOpen?: boolean;
  monitoringSlot?: ReactNode;
  onToggleMonitoring?: () => void;
  onToggleChromeFocus: () => void;
  onShowOverview: () => void;
  onUpdateLayout: (
    hostId: string,
    updater: (current: WorkspaceHostLayoutState) => WorkspaceHostLayoutState,
  ) => void;
  onPersistDefaultPanels: (panels: WorkspaceVisibility) => void;
  onCommitFractions: (patch: { leftFraction?: number; editorFraction?: number }) => void;
  onEffectivePanelsChange?: (hostId: string, panels: WorkspaceVisibility) => void;
  onModalGuardChange?: (
    hostId: string,
    guard: HostLocalGuardState,
  ) => void;
  onRegisterNewTerminal?: (hostId: string, handler: (() => void) | null) => void;
  followTerminalFolder?: boolean;
  onToggleFollowTerminalFolder?: () => void;
  terminalSyntaxHighlighting?: boolean;
  onToggleTerminalSyntaxHighlighting?: () => void;
  detachedHostId?: string | null;
  detachedPhase?: 'docked' | 'detaching' | 'detached' | 'reattaching';
  detachedInitialUiState?: Partial<ReadOnlyEditorPanelUiState>;
  onRegisterDetachedContext?: (hostId: string, ctx: HostDetachedContext | null) => void;
  onNotifyDetachedContextUpdated?: (hostId: string) => void;
  onRequestDetach?: (hostId: string) => Promise<boolean> | void;
  onRequestReattach?: () => void;
  onFocusDetachedWindow?: () => void;
}) {
  const editorRegistry = useReadOnlyEditor();
  const connection = useHostSession(host.id);
  const [effectivePanels, setEffectivePanels] = useState<WorkspaceVisibility>(
    layoutState.requestedPanels,
  );
  const [editorConfirmOpen, setEditorConfirmOpen] = useState(false);
  const [legacyEditorOpen, setLegacyEditorOpen] = useState(false);
  const [filesGuardActive, setFilesGuardActive] = useState(false);
  const [layoutGuardNotice, setLayoutGuardNotice] = useState<string | null>(null);
  const [directorySnapshot, setDirectorySnapshot] = useState<{
    currentPath: string | null;
    files: QuickOpenRemoteFile[];
  }>({ currentPath: null, files: [] });
  const [transfersCount, setTransfersCount] = useState(0);
  const [terminalOpening, setTerminalOpening] = useState(false);
  const [activeTerminalCwdState, setActiveTerminalCwdState] = useState<{
    hostSessionId: string | null;
    signal: TerminalCwdSignal;
  } | null>(null);
  const terminalActionsRef = useRef<TerminalWorkspaceHandle | null>(null);
  const editorPanelRef = useRef<ReadOnlyEditorPanelHandle | null>(null);
  const isDetachedForHost = detachedHostId === host.id;
  const isDetachedActive =
    isDetachedForHost && (detachedPhase === 'detached' || detachedPhase === 'reattaching');
  const editingFrozenInDocked = isDetachedForHost && detachedPhase === 'detaching';
  const documentsRef = useRef(editorRegistry.documents);
  const editorConfirmOpenRef = useRef(false);
  const filesGuardActiveRef = useRef(false);
  const hostVisibleRef = useRef(hostVisible);
  const filesToggleBtnRef = useRef<HTMLButtonElement | null>(null);
  const editorToggleBtnRef = useRef<HTMLButtonElement | null>(null);
  const terminalToggleBtnRef = useRef<HTMLButtonElement | null>(null);

  useLayoutEffect(() => {
    documentsRef.current = editorRegistry.documents;
  }, [editorRegistry.documents]);

  useLayoutEffect(() => {
    hostVisibleRef.current = hostVisible;
  }, [hostVisible]);

  const hostTabs = editorRegistry.documents.filter((doc) => doc.hostId === host.id);
  const hostPending = editorRegistry.pendingOpens.filter((item) => item.hostId === host.id);
  const hostViewerError = editorRegistry.errorsByHost[host.id] ?? null;
  const activeHostTab =
    hostTabs.find((doc) => doc.id === editorRegistry.activeByHost[host.id]) ?? hostTabs[0] ?? null;

  const hiddenEditorSummary = summarizeHostHiddenEditorState(
    host.id,
    editorRegistry.documents,
    editorRegistry.unresolvedMutationFences,
  );

  const guardEval = evaluateHostTransitionGuard(host.id, editorRegistry.documents, {
    editorConfirmOpen,
    filesGuardActive,
  });
  const editorModalGuard = guardEval.editorActive;
  const legacyModalGuard = guardEval.filesActive;

  const handleEditorConfirmChange = useCallback(
    (active: boolean) => {
      editorConfirmOpenRef.current = active;
      setEditorConfirmOpen(active);
      onModalGuardChange?.(host.id, {
        editorConfirmOpen: active,
        filesGuardActive: filesGuardActiveRef.current,
      });
    },
    [host.id, onModalGuardChange],
  );

  const handleFilesGuardChange = useCallback(
    (active: boolean) => {
      filesGuardActiveRef.current = active;
      setFilesGuardActive(active);
      onModalGuardChange?.(host.id, {
        editorConfirmOpen: editorConfirmOpenRef.current,
        filesGuardActive: active,
      });
    },
    [host.id, onModalGuardChange],
  );

  useLayoutEffect(() => {
    onModalGuardChange?.(host.id, {
      editorConfirmOpen,
      filesGuardActive,
    });
  }, [editorConfirmOpen, filesGuardActive, host.id, onModalGuardChange]);

  useEffect(
    () => () => {
      onModalGuardChange?.(host.id, { editorConfirmOpen: false, filesGuardActive: false });
    },
    [host.id, onModalGuardChange],
  );

  useEffect(() => {
    if (!editorModalGuard && !legacyModalGuard) {
      let active = true;
      void Promise.resolve().then(() => {
        if (active) setLayoutGuardNotice(null);
      });
      return () => {
        active = false;
      };
    }
  }, [editorModalGuard, legacyModalGuard]);

  const connected = connection.data?.state === 'connected';
  const liveHostSessionId = connected ? (connection.data?.hostSessionId ?? null) : null;
  const activeTerminalCwd =
    connected &&
    activeTerminalCwdState !== null &&
    activeTerminalCwdState.hostSessionId === liveHostSessionId
      ? activeTerminalCwdState.signal
      : null;
  const handleActiveTerminalCwdChange = useCallback(
    (signal: TerminalCwdSignal | null) => {
      setActiveTerminalCwdState(signal ? { hostSessionId: liveHostSessionId, signal } : null);
    },
    [liveHostSessionId],
  );
  const shouldEnsureSftp =
    connected &&
    ((hostVisible && (effectivePanels.files || effectivePanels.editor)) ||
      hostTabs.length > 0 ||
      hostPending.length > 0 ||
      legacyEditorOpen);

  const sftpCoordinator = useHostSftpSession({
    hostId: host.id,
    connection: connection.data,
    connectionIsError: connection.isError,
    shouldEnsureOpen: shouldEnsureSftp,
    enabled: true,
    syncRegistry: true,
  });

  const sftp = sftpCoordinator.sftp;
  const canMutateEditor =
    connected && sftpCoordinator.ownsConnection && !sftpCoordinator.sftpStale;

  const handleEffectiveVisibilityChange = useCallback(
    (next: WorkspaceVisibility) => {
      setEffectivePanels(next);
      onEffectivePanelsChange?.(host.id, next);
      if (next.files || next.terminal) {
        onUpdateLayout(host.id, (current) => {
          const nextFilesVisited = current.filesVisited || next.files;
          const nextTerminalVisited = current.terminalVisited || next.terminal;
          if (
            nextFilesVisited === current.filesVisited &&
            nextTerminalVisited === current.terminalVisited
          ) {
            return current;
          }
          return {
            ...current,
            filesVisited: nextFilesVisited,
            terminalVisited: nextTerminalVisited,
          };
        });
      }
    },
    [host.id, onEffectivePanelsChange, onUpdateLayout],
  );

  const visibleCount =
    Number(effectivePanels.files) +
    Number(effectivePanels.editor) +
    Number(effectivePanels.terminal);
  const isLastVisible = (pane: WorkspacePaneId) =>
    visibleCount <= 1 && effectivePanels[pane];

  const guardTransition = useCallback(
    (targetPanels: WorkspaceVisibility, targetMaximized: WorkspacePaneId | null) => {
      const liveGuard = evaluateHostTransitionGuard(host.id, documentsRef.current, {
        editorConfirmOpen: editorConfirmOpenRef.current,
        filesGuardActive: filesGuardActiveRef.current,
      });
      const admission = admitPanelLayoutTransition(liveGuard, targetPanels, targetMaximized);
      if (!admission.allowed) {
        setLayoutGuardNotice(admission.reason);
        return false;
      }
      setLayoutGuardNotice(null);
      return true;
    },
    [host.id],
  );

  const handleHiddenPaneHadFocus = useCallback((pane: WorkspacePaneId) => {
    if (!hostVisibleRef.current) return;
    if (pane === 'files') {
      filesToggleBtnRef.current?.focus();
    } else if (pane === 'editor') {
      editorToggleBtnRef.current?.focus();
    } else {
      terminalToggleBtnRef.current?.focus();
    }
  }, []);

  const togglePanel = (pane: WorkspacePaneId) => {
    if (layoutState.maximizedPane !== null) {
      if (layoutState.maximizedPane === pane) return;
      const nextPanels: WorkspaceVisibility = {
        files: pane === 'files' || layoutState.maximizedPane === 'files',
        editor: pane === 'editor' || layoutState.maximizedPane === 'editor',
        terminal: pane === 'terminal' || layoutState.maximizedPane === 'terminal',
      };
      if (!guardTransition(nextPanels, null)) return;
      onUpdateLayout(host.id, (current) => ({
        ...current,
        requestedPanels: nextPanels,
        maximizedPane: null,
        filesVisited: current.filesVisited || nextPanels.files,
        terminalVisited: current.terminalVisited || nextPanels.terminal,
      }));
      onPersistDefaultPanels(nextPanels);
      return;
    }

    if (isLastVisible(pane)) return;
    const nextPanels: WorkspaceVisibility = {
      ...layoutState.requestedPanels,
      [pane]: !effectivePanels[pane],
    };
    if (!nextPanels.files && !nextPanels.editor && !nextPanels.terminal) return;
    if (!guardTransition(nextPanels, null)) return;
    onUpdateLayout(host.id, (current) => ({
      ...current,
      requestedPanels: nextPanels,
      filesVisited: current.filesVisited || nextPanels.files,
      terminalVisited: current.terminalVisited || nextPanels.terminal,
    }));
    onPersistDefaultPanels(nextPanels);
  };

  const selectThreePane = () => {
    const nextPanels: WorkspaceVisibility = { files: true, editor: true, terminal: true };
    if (!guardTransition(nextPanels, null)) return;
    onUpdateLayout(host.id, (current) => ({
      ...current,
      requestedPanels: nextPanels,
      maximizedPane: null,
      filesVisited: true,
      terminalVisited: true,
    }));
    onPersistDefaultPanels(nextPanels);
  };

  const maximizePane = (pane: WorkspacePaneId) => {
    if (!guardTransition(layoutState.requestedPanels, pane)) return;
    onUpdateLayout(host.id, (current) => ({
      ...current,
      maximizedPane: pane,
      filesVisited: current.filesVisited || pane === 'files',
      terminalVisited: current.terminalVisited || pane === 'terminal',
    }));
  };

  const toggleMaximizePane = (pane: WorkspacePaneId) => {
    if (layoutState.maximizedPane === pane) {
      restoreSplit();
      return;
    }
    maximizePane(pane);
  };

  const restoreSplit = () => {
    if (!guardTransition(layoutState.requestedPanels, null)) return;
    onUpdateLayout(host.id, (current) => ({
      ...current,
      maximizedPane: null,
    }));
  };

  const openNewTerminal = useCallback(() => {
    if (!connected || terminalOpening) return;
    const nextPanels = effectivePanels.terminal
      ? layoutState.requestedPanels
      : { ...layoutState.requestedPanels, terminal: true };
    const nextMaximized =
      layoutState.maximizedPane !== null && layoutState.maximizedPane !== 'terminal'
        ? null
        : layoutState.maximizedPane;
    if (!guardTransition(nextPanels, nextMaximized)) return;
    if (!effectivePanels.terminal || layoutState.maximizedPane !== nextMaximized) {
      onUpdateLayout(host.id, (current) => ({
        ...current,
        requestedPanels: { ...current.requestedPanels, terminal: true },
        maximizedPane:
          current.maximizedPane !== null && current.maximizedPane !== 'terminal'
            ? null
            : current.maximizedPane,
        terminalVisited: true,
      }));
    }
    terminalActionsRef.current?.openTerminal(true);
  }, [
    connected,
    effectivePanels.terminal,
    guardTransition,
    host.id,
    layoutState.maximizedPane,
    layoutState.requestedPanels,
    onUpdateLayout,
    terminalOpening,
  ]);

  useEffect(() => {
    onRegisterNewTerminal?.(host.id, openNewTerminal);
    return () => {
      onRegisterNewTerminal?.(host.id, null);
    };
  }, [host.id, onRegisterNewTerminal, openNewTerminal]);

  const revealEditor = useCallback((): boolean => {
    if (isDetachedActive) {
      onFocusDetachedWindow?.();
      return true;
    }
    const nextPanels: WorkspaceVisibility = {
      ...layoutState.requestedPanels,
      editor: true,
    };
    const nextMaximized: WorkspacePaneId | null =
      layoutState.maximizedPane !== null && layoutState.maximizedPane !== 'editor'
        ? null
        : layoutState.maximizedPane;
    if (!guardTransition(nextPanels, nextMaximized)) {
      return false;
    }
    onUpdateLayout(host.id, (current) => ({
      ...current,
      requestedPanels: { ...current.requestedPanels, editor: true },
      maximizedPane:
        current.maximizedPane !== null && current.maximizedPane !== 'editor'
          ? null
          : current.maximizedPane,
    }));
    return true;
  }, [
    guardTransition,
    host.id,
    isDetachedActive,
    layoutState.maximizedPane,
    layoutState.requestedPanels,
    onFocusDetachedWindow,
    onUpdateLayout,
  ]);

  const openInDetachedEditor = useCallback(async (): Promise<boolean> => {
    if (isDetachedActive) {
      onFocusDetachedWindow?.();
      return true;
    }
    if (!isTauri() || !onRequestDetach) {
      return false;
    }
    const detached = await onRequestDetach(host.id);
    return detached === true;
  }, [host.id, isDetachedActive, onFocusDetachedWindow, onRequestDetach]);

  const revealEditorAttention = useCallback(() => {
    if (!revealEditor()) return;
    if (hiddenEditorSummary.attentionTabId) {
      editorRegistry.selectDocument(host.id, hiddenEditorSummary.attentionTabId);
    }
  }, [editorRegistry, hiddenEditorSummary.attentionTabId, host.id, revealEditor]);

  const revealFiles = useCallback(() => {
    const nextPanels: WorkspaceVisibility = { ...layoutState.requestedPanels, files: true };
    const nextMaximized: WorkspacePaneId | null =
      layoutState.maximizedPane !== null && layoutState.maximizedPane !== 'files'
        ? null
        : layoutState.maximizedPane;
    if (!guardTransition(nextPanels, nextMaximized)) return;
    onUpdateLayout(host.id, (current) => ({
      ...current,
      requestedPanels: { ...current.requestedPanels, files: true },
      maximizedPane:
        current.maximizedPane !== null && current.maximizedPane !== 'files'
          ? null
          : current.maximizedPane,
      filesVisited: true,
    }));
  }, [guardTransition, host.id, layoutState.maximizedPane, layoutState.requestedPanels, onUpdateLayout]);

  const revealDockedEditorOnReattach = useCallback(() => {
    onUpdateLayout(host.id, (current) => ({
      ...current,
      requestedPanels: { ...current.requestedPanels, editor: true },
      maximizedPane:
        current.maximizedPane !== null && current.maximizedPane !== 'editor'
          ? null
          : current.maximizedPane,
    }));
  }, [host.id, onUpdateLayout]);

  useEffect(() => {
    onRegisterDetachedContext?.(host.id, {
      host,
      hostConnected: canMutateEditor,
      canMutateEditor,
      sftp,
      currentDirectoryPath: directorySnapshot.currentPath,
      availableFiles: directorySnapshot.files,
      activeTransferCount: transfersCount,
      hasUnbypassableGuard: editorModalGuard || legacyModalGuard,
      panelRef: editorPanelRef,
      onRevealFiles: revealFiles,
      onRevealDockedEditor: revealDockedEditorOnReattach,
    });
    onNotifyDetachedContextUpdated?.(host.id);
  }, [
    canMutateEditor,
    directorySnapshot.currentPath,
    directorySnapshot.files,
    editorModalGuard,
    host,
    legacyModalGuard,
    onNotifyDetachedContextUpdated,
    onRegisterDetachedContext,
    revealDockedEditorOnReattach,
    revealFiles,
    sftp,
    transfersCount,
  ]);

  useEffect(
    () => () => {
      onRegisterDetachedContext?.(host.id, null);
    },
    [host.id, onRegisterDetachedContext],
  );

  const threePaneActive =
    layoutState.maximizedPane === null &&
    effectivePanels.files &&
    effectivePanels.editor &&
    effectivePanels.terminal;

  const editorBadgeTone = hiddenEditorSummary.badgeTone;

  return (
    <div
      className="ssh-host-root"
      hidden={!hostVisible}
      aria-hidden={!hostVisible || undefined}
      inert={!hostVisible || undefined}
    >
      <header
        className={`workspace-bar ${embedded ? 'workspace-bar--embedded' : ''}`}
        aria-label={`${host.displayName} workspace toolbar`}
      >
        {!embedded && (
          <div className="workspace-bar-identity">
            <div className="eyebrow">INTEGRATED WORKSPACE</div>
            <div className="terminal-title-line">
              <h1>{host.displayName}</h1>
              <ConnectionBadge state={connection.data?.state ?? 'disconnected'} />
              <span className="terminal-endpoint mono">
                {host.connection.username}@{host.connection.hostname}:{host.connection.port}
              </span>
            </div>
          </div>
        )}
        <div className="workspace-bar-controls">
          <div className="workspace-pane-toggles" role="group" aria-label="Workspace panels">
            <button
              ref={filesToggleBtnRef}
              type="button"
              className={`button button--${effectivePanels.files ? 'primary' : 'secondary'} `}
              aria-label="Files panel"
              aria-pressed={effectivePanels.files}
              disabled={isLastVisible('files') || (legacyModalGuard && effectivePanels.files)}
              title={
                isLastVisible('files')
                  ? 'At least one workspace panel must remain visible'
                  : effectivePanels.files
                    ? 'Hide Files panel'
                    : 'Show Files panel'
              }
              onClick={() => togglePanel('files')}
            >
              Files
            </button>
            <button
              ref={editorToggleBtnRef}
              type="button"
              className={`button button--${effectivePanels.editor ? 'primary' : 'secondary'} `}
              aria-label="Editor panel"
              aria-pressed={effectivePanels.editor}
              disabled={isLastVisible('editor') || (editorModalGuard && effectivePanels.editor)}
              title={
                isLastVisible('editor')
                  ? 'At least one workspace panel must remain visible'
                  : effectivePanels.editor
                    ? 'Hide Editor panel'
                    : 'Show Editor panel'
              }
              onClick={() => togglePanel('editor')}
            >
              Editor
              {(hiddenEditorSummary.openTabCount > 0 ||
                hostPending.length > 0 ||
                hiddenEditorSummary.unresolvedFenceCount > 0) && (
                <span
                  className={`workspace-pane-badge workspace-pane-badge--${editorBadgeTone}`}
                  data-testid="editor-tab-indicator"
                  data-dirty={hiddenEditorSummary.dirtyCount > 0 ? 'true' : 'false'}
                  data-conflict={hiddenEditorSummary.conflictCount > 0 ? 'true' : 'false'}
                  data-unknown={hiddenEditorSummary.outcomeUnknownCount > 0 ? 'true' : 'false'}
                  data-fenced={hiddenEditorSummary.unresolvedFenceCount > 0 ? 'true' : 'false'}
                  data-saving={hiddenEditorSummary.savingCount > 0 ? 'true' : 'false'}
                  data-hidden-attention={
                    !effectivePanels.editor && hiddenEditorSummary.requiresAttention
                      ? 'true'
                      : 'false'
                  }
                  title={
                    hiddenEditorSummary.summaryText
                      ? `${hiddenEditorSummary.openTabCount} open (${hiddenEditorSummary.summaryText})`
                      : `${hiddenEditorSummary.openTabCount} open`
                  }
                >
                  {hiddenEditorSummary.openTabCount}
                </span>
              )}
            </button>
            <button
              ref={terminalToggleBtnRef}
              type="button"
              className={`button button--${effectivePanels.terminal ? 'primary' : 'secondary'} `}
              aria-label="Terminal panel"
              aria-pressed={effectivePanels.terminal}
              disabled={isLastVisible('terminal')}
              title={
                isLastVisible('terminal')
                  ? 'At least one workspace panel must remain visible'
                  : effectivePanels.terminal
                    ? 'Hide Terminal panel'
                    : 'Show Terminal panel'
              }
              onClick={() => togglePanel('terminal')}
            >
              Terminal
            </button>
            <Button
              variant="ghost"
              aria-pressed={threePaneActive}
              title="Show Files, Editor, and Terminal side by side"
              onClick={selectThreePane}
            >
              3-pane
            </Button>
          </div>

          <div className="heading-actions terminal-workspace-actions">
            {layoutState.maximizedPane !== null && (
              <Button variant="ghost" onClick={restoreSplit}>
                <Icon name="minimize" size={14} />
                Restore split
              </Button>
            )}
            {!embedded && onToggleMonitoring && (
              <Button
                variant="ghost"
                aria-pressed={monitoringOpen}
                disabled={!connected}
                onClick={onToggleMonitoring}
              >
                <Icon name="activity" size={14} />
                {monitoringOpen ? 'Hide monitoring' : 'Show monitoring'}
              </Button>
            )}
            <Button
              variant="ghost"
              aria-pressed={chromeFocus}
              title={chromeFocus ? 'Exit focus mode' : 'Focus active workspace'}
              onClick={onToggleChromeFocus}
            >
              <Icon name={chromeFocus ? 'minimize' : 'maximize'} size={14} />
              {chromeFocus ? 'Exit focus' : 'Focus'}
            </Button>
            {!embedded && (
              <Button variant="ghost" onClick={onShowOverview}>
                Overview
              </Button>
            )}
            <Button
              variant="primary"
              disabled={!connected || terminalOpening}
              onClick={openNewTerminal}
            >
              <Icon name="plus" size={14} />
              {terminalOpening ? 'Opening…' : 'New terminal'}
            </Button>
          </div>
        </div>
      </header>

      {layoutGuardNotice && (
        <Notice>
          {layoutGuardNotice}
          <div className="notice-action">
            <Button onClick={() => setLayoutGuardNotice(null)}>Dismiss</Button>
          </div>
        </Notice>
      )}

      {!effectivePanels.files &&
        effectivePanels.editor &&
        connected &&
        !sftp &&
        (sftpCoordinator.sftpError ||
          (!sftpCoordinator.opening && sftpCoordinator.sftpStale)) && (
          <Notice>
            {sftpCoordinator.sftpError ??
              'SFTP channel is unavailable or retired on this connection.'}
            <div className="notice-action">
              <Button disabled={sftpCoordinator.opening} onClick={sftpCoordinator.retryOpen}>
                Retry SFTP
              </Button>
              {sftpCoordinator.sftpError && (
                <Button onClick={sftpCoordinator.clearError}>Dismiss</Button>
              )}
            </div>
          </Notice>
        )}

      {hostVisible && !effectivePanels.editor && hiddenEditorSummary.requiresAttention && (
        <div
          className="workspace-hidden-editor-banner"
          role="status"
          data-testid="hidden-editor-attention-banner"
        >
          <span>
            {isDetachedActive ? 'Detached Editor on ' : 'Hidden Editor on '}
            <strong>{host.displayName}</strong>:{' '}
            {hiddenEditorSummary.summaryText}
          </span>
          <Button onClick={revealEditorAttention}>
            {isDetachedActive ? 'Focus Editor Window' : 'Show Editor'}
          </Button>
        </div>
      )}

      {monitoringSlot}

      <WorkspaceSplitLayout
        requested={layoutState.requestedPanels}
        maximizedPane={layoutState.maximizedPane}
        leftFraction={layoutState.leftFraction}
        editorFraction={layoutState.editorFraction}
        forceEditorVisible={editorModalGuard && !isDetachedActive}
        forceFilesVisible={legacyModalGuard}
        sidebarCollapsed={sidebarCollapsed}
        onCollapseSidebar={onCollapseSidebar}
        onMaximizePane={maximizePane}
        onLeftFractionChange={(fraction) =>
          onUpdateLayout(host.id, (current) => ({ ...current, leftFraction: fraction }))
        }
        onEditorFractionChange={(fraction) =>
          onUpdateLayout(host.id, (current) => ({ ...current, editorFraction: fraction }))
        }
        onLeftFractionCommit={(fraction) => onCommitFractions({ leftFraction: fraction })}
        onEditorFractionCommit={(fraction) => onCommitFractions({ editorFraction: fraction })}
        onEffectiveVisibilityChange={handleEffectiveVisibilityChange}
        onHiddenPaneHadFocus={handleHiddenPaneHadFocus}
        filesSlot={
          layoutState.filesVisited || effectivePanels.files ? (
            <FilesWorkspace
              host={host}
              visible={hostVisible && effectivePanels.files}
              presentation={effectivePanels.editor || effectivePanels.terminal ? 'compact' : 'full'}
              sftpCoordinator={sftpCoordinator}
              editorHoisted
              onRevealEditor={revealEditor}
              onOpenInDetachedEditor={openInDetachedEditor}
              onTextEditorOpenChange={setLegacyEditorOpen}
              onLegacyModalGuardChange={handleFilesGuardChange}
              onDirectorySnapshotChange={setDirectorySnapshot}
              onTransfersCountChange={setTransfersCount}
              onShowFull={() => maximizePane('files')}
              onShowOverview={onShowOverview}
              followTerminalFolder={followTerminalFolder}
              onToggleFollowTerminalFolder={onToggleFollowTerminalFolder}
              terminalCwd={activeTerminalCwd}
            />
          ) : null
        }
        editorSlot={
          isDetachedActive ? (
            <div className="editor-detached-placeholder" data-testid="editor-detached-placeholder">
              <div className="editor-detached-placeholder-card">
                <div className="eyebrow">SECONDARY EDITOR WINDOW</div>
                <h3>
                  {host.displayName} — Detached Monaco Window
                </h3>
                <p>
                  {hostTabs.length} open document{hostTabs.length === 1 ? '' : 's'}
                  {hiddenEditorSummary.dirtyCount > 0
                    ? ` · ${hiddenEditorSummary.dirtyCount} modified`
                    : ''}
                  {activeHostTab ? ` · Active: ${activeHostTab.displayName}` : ''}
                </p>
                <div className="editor-detached-placeholder-actions">
                  <Button
                    variant="primary"
                    data-testid="focus-detached-editor-btn"
                    onClick={() => onFocusDetachedWindow?.()}
                  >
                    Focus Editor Window
                  </Button>
                  <Button
                    data-testid="dock-detached-editor-btn"
                    disabled={detachedPhase === 'reattaching'}
                    onClick={() => onRequestReattach?.()}
                  >
                    {detachedPhase === 'reattaching' ? 'Docking…' : 'Dock into Main'}
                  </Button>
                </div>
              </div>
            </div>
          ) : (
            <ReadOnlyEditorPanel
              hostDisplayName={host.displayName}
              tabs={hostTabs}
              totalOpenCount={editorRegistry.documents.length}
              activeTab={activeHostTab}
              pendingOpens={hostPending}
              error={hostViewerError}
              visible={hostVisible && effectivePanels.editor}
              hostConnected={canMutateEditor}
              canPromoteToEditable={canMutateEditor}
              browseFilesLabel="Show Files"
              editingFrozen={editingFrozenInDocked}
              canDetach={isTauri()}
              detachDisabledReason={
                editorModalGuard
                  ? 'Complete or cancel active Save Approval or Conflict Recovery before detaching.'
                  : editingFrozenInDocked
                    ? 'Detaching editor window…'
                    : null
              }
              onDetach={() => onRequestDetach?.(host.id)}
              initialUiState={detachedInitialUiState}
              panelActionsRef={editorPanelRef}
              onSelectTab={(documentId) => editorRegistry.selectDocument(host.id, documentId)}
              onChangeLanguage={editorRegistry.setDocumentLanguage}
              onCanCloseTab={(documentId) => editorRegistry.canCloseTab(documentId)}
              onCloseTab={(documentId) => {
                if (editorRegistry.closeDocument(documentId)) {
                  const remaining = hostTabs.filter((tab) => tab.id !== documentId);
                  if (remaining.length === 0 && hostPending.length === 0 && !hostViewerError) {
                    // Keep Editor slot open cleanly with its empty state unless user hides it.
                  }
                }
              }}
              onConfirmForceCloseTab={(documentId) => {
                editorRegistry.closeDocument(documentId, { confirmDiscard: true });
              }}
              onCloseAllHostTabs={() => {
                if (editorRegistry.closeHostDocuments(host.id)) {
                  editorRegistry.clearHostError(host.id);
                }
              }}
              onConfirmForceCloseHostTabs={() => {
                if (editorRegistry.closeHostDocuments(host.id, { confirmDiscard: true })) {
                  editorRegistry.clearHostError(host.id);
                }
              }}
              onPromoteToEditable={(documentId) => {
                if (sftp && canMutateEditor) {
                  void editorRegistry.promoteToEditable(documentId, sftp);
                }
              }}
              onBufferChange={(documentId, nextLfText, undoRedo) => {
                editorRegistry.updateEditableBuffer(documentId, nextLfText, undoRedo);
              }}
              onPrepareSave={(documentId) => {
                if (!sftp || !canMutateEditor) return Promise.resolve(null);
                return editorRegistry.prepareSave(documentId, sftp);
              }}
              onCancelSaveApproval={(documentId) => editorRegistry.cancelSavePreparation(documentId)}
              onApproveSave={(documentId) => {
                if (!sftp || !canMutateEditor) return Promise.resolve(null);
                return editorRegistry.executeSave(documentId, sftp);
              }}
              onReloadDocument={(documentId, options) => {
                if (!sftp || !canMutateEditor) return Promise.resolve(null);
                return editorRegistry.reloadDocument(documentId, sftp, options);
              }}
              onDiscardChanges={(documentId) => editorRegistry.discardChanges(documentId)}
              onStartConflictRecovery={(documentId, options) => {
                if (!sftp || !canMutateEditor) return Promise.resolve(null);
                return editorRegistry.startConflictRecovery(documentId, sftp, options);
              }}
              onApplyConflictRecovery={editorRegistry.applyConflictRecovery}
              onCancelConflictRecovery={editorRegistry.cancelConflictRecovery}
              onUpdateConflictRecoveryDraft={editorRegistry.updateConflictRecoveryDraft}
              onCancelPending={(requestId) => {
                void editorRegistry.cancelOpen(host.id, requestId);
              }}
              onDismissError={() => {
                editorRegistry.clearHostError(host.id);
              }}
              onDismissAuditWarning={editorRegistry.dismissAuditWarning}
              onBrowseFiles={revealFiles}
              onConfirmDialogChange={handleEditorConfirmChange}
              maximized={layoutState.maximizedPane === 'editor'}
              onToggleMaximize={() => toggleMaximizePane('editor')}
              focused={chromeFocus}
              onToggleFocus={onToggleChromeFocus}
              availableFiles={directorySnapshot.files}
              currentDirectoryPath={directorySnapshot.currentPath}
              canOpenFiles={Boolean(sftp && canMutateEditor)}
              onOpenFile={(path) => {
                if (sftp && canMutateEditor) {
                  void editorRegistry.openDocument(sftp, path);
                }
              }}
              activeTransferCount={transfersCount}
              historyVersions={activeHostTab ? editorRegistry.getDocumentHistory(activeHostTab.id) : []}
              historyBudget={editorRegistry.getHistoryBudgetStats()}
              onRestoreHistoryVersion={(documentId, versionId, options) =>
                editorRegistry.restoreHistoryVersion(documentId, versionId, options)
              }
            />
          )
        }
        terminalSlot={
          layoutState.terminalVisited || effectivePanels.terminal ? (
            <TerminalWorkspace
              host={host}
              visible={hostVisible && effectivePanels.terminal}
              onShowOverview={onShowOverview}
              focused={chromeFocus}
              hideHeading
              actionsRef={terminalActionsRef}
              onOpeningChange={setTerminalOpening}
              discoveryHostname={connection.data?.discovery?.hostname ?? null}
              syntaxHighlighting={terminalSyntaxHighlighting}
              onToggleSyntaxHighlighting={onToggleTerminalSyntaxHighlighting}
              onActiveWorkingDirectoryChange={handleActiveTerminalCwdChange}
            />
          ) : null
        }
      />
      {embedded && !monitoringSlot && (
        <CompactMonitorStrip
          hostId={host.id}
          hostSessionId={hostSessionId}
          connected={connected}
          visible={hostVisible && !chromeFocus}
          discovery={
            connected && connection.data?.hostSessionId === hostSessionId
              ? (connection.data?.discovery ?? null)
              : null
          }
          hostLabel={host.displayName}
        />
      )}
    </div>
  );
}

export default function App({
  initialSection = 'overview',
  initialTerminalMonitoring = false,
}: {
  initialSection?: WorkspaceSection;
  initialTerminalMonitoring?: boolean;
} = {}) {
  return (
    <ReadOnlyEditorProvider>
      <AppShellContent
        initialSection={initialSection}
        initialTerminalMonitoring={initialTerminalMonitoring}
      />
    </ReadOnlyEditorProvider>
  );
}

function AppShellContent({
  initialSection = 'overview',
  initialTerminalMonitoring = false,
}: {
  initialSection?: WorkspaceSection;
  initialTerminalMonitoring?: boolean;
}) {
  const {
    documents,
    pendingOpens,
    protectedWorkVersion,
    canPurgeHost,
    purgeHost,
    getProtectedWorkSnapshot,
    setCloseAdmissionFrozen,
    syncHostConnection,
    registerHost,
    syncRegisteredHosts,
  } = useReadOnlyEditor();
  const hostsQuery = useHosts();
  const queryClient = useQueryClient();
  const { hostId, select } = useSelection();
  const [dialog, setDialog] = useState<DialogState>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [section, setSection] = useState<WorkspaceSection>(initialSection);
  const [globalLayoutPrefs, setGlobalLayoutPrefs] = useState<PersistedWorkspaceLayoutPreferences>(
    () => loadWorkspaceLayoutPreferences(),
  );
  const [featurePrefs, setFeaturePrefs] = useState<PersistedWorkspaceFeaturePreferences>(
    () => loadWorkspaceFeaturePreferences(),
  );
  const featurePrefsRef = useRef<PersistedWorkspaceFeaturePreferences>(featurePrefs);
  useLayoutEffect(() => {
    featurePrefsRef.current = featurePrefs;
  }, [featurePrefs]);
  const persistFeaturePrefs = useCallback(
    (
      updater: (
        current: PersistedWorkspaceFeaturePreferences,
      ) => PersistedWorkspaceFeaturePreferences,
    ) => {
      const current = featurePrefsRef.current;
      const candidate = sanitizeWorkspaceFeaturePreferences(updater(current));
      if (sameWorkspaceFeaturePreferences(current, candidate)) {
        return;
      }
      featurePrefsRef.current = candidate;
      setFeaturePrefs(candidate);
      saveWorkspaceFeaturePreferences(candidate);
    },
    [],
  );
  const toggleFollowTerminalFolder = useCallback(() => {
    persistFeaturePrefs((current) => ({
      ...current,
      followTerminalFolder: !current.followTerminalFolder,
    }));
  }, [persistFeaturePrefs]);
  const toggleTerminalSyntaxHighlighting = useCallback(() => {
    persistFeaturePrefs((current) => ({
      ...current,
      terminalSyntaxHighlighting: !current.terminalSyntaxHighlighting,
    }));
  }, [persistFeaturePrefs]);
  const globalLayoutPrefsRef = useRef<PersistedWorkspaceLayoutPreferences>(globalLayoutPrefs);
  useLayoutEffect(() => {
    globalLayoutPrefsRef.current = globalLayoutPrefs;
  }, [globalLayoutPrefs]);

  const persistGlobalLayoutPrefs = useCallback(
    (
      updater: (
        current: PersistedWorkspaceLayoutPreferences,
      ) => PersistedWorkspaceLayoutPreferences,
    ) => {
      const current = globalLayoutPrefsRef.current;
      const candidate = sanitizeWorkspaceLayoutPreferences(updater(current));
      if (sameWorkspaceLayoutPreferences(current, candidate)) {
        return;
      }
      globalLayoutPrefsRef.current = candidate;
      setGlobalLayoutPrefs(candidate);
      saveWorkspaceLayoutPreferences(candidate);
    },
    [],
  );

  const persistDefaultPanels = useCallback(
    (panels: WorkspaceVisibility) => {
      persistGlobalLayoutPrefs((current) => ({
        ...current,
        defaultPanels: {
          files: panels.files,
          editor: panels.editor,
          terminal: panels.terminal,
        },
      }));
    },
    [persistGlobalLayoutPrefs],
  );

  const commitGlobalFractions = useCallback(
    (patch: { leftFraction?: number; editorFraction?: number }) => {
      persistGlobalLayoutPrefs((current) => ({
        ...current,
        leftFraction:
          patch.leftFraction !== undefined
            ? clampLeftFraction(patch.leftFraction)
            : current.leftFraction,
        editorFraction:
          patch.editorFraction !== undefined
            ? clampEditorFraction(patch.editorFraction)
            : current.editorFraction,
      }));
    },
    [persistGlobalLayoutPrefs],
  );

  const [workspaceHosts, setWorkspaceHosts] = useState<string[]>(() =>
    (initialSection === 'terminal' || initialSection === 'files') && hostId ? [hostId] : [],
  );
  const [layoutByHost, setLayoutByHost] = useState<Record<string, WorkspaceHostLayoutState>>(() =>
    (initialSection === 'terminal' || initialSection === 'files') && hostId
      ? {
          [hostId]: createDefaultHostLayout(
            sectionPresetPanels(initialSection, globalLayoutPrefs.defaultPanels),
            globalLayoutPrefs,
          ),
        }
      : {},
  );
  const [effectivePanelsByHost, setEffectivePanelsByHost] = useState<
    Record<string, WorkspaceVisibility>
  >({});
  const handleHostEffectivePanelsChange = useCallback(
    (targetHostId: string, next: WorkspaceVisibility) => {
      setEffectivePanelsByHost((current) => {
        const prev = current[targetHostId];
        if (
          prev &&
          prev.files === next.files &&
          prev.editor === next.editor &&
          prev.terminal === next.terminal
        ) {
          return current;
        }
        return { ...current, [targetHostId]: next };
      });
    },
    [],
  );
  const [modalGuardByHost, setModalGuardByHost] = useState<
    Record<string, HostLocalGuardState>
  >({});
  const modalGuardByHostRef = useRef<Record<string, HostLocalGuardState>>({});
  const documentsRef = useRef(documents);
  const terminalHandlersByHostRef = useRef<Record<string, () => void>>({});
  const [navigationBlockedNotice, setNavigationBlockedNotice] = useState<string | null>(null);
  const [auditWarningNotice, setAuditWarningNotice] = useState<string | null>(null);
  const detachedBridge = useDetachedEditorBridge({
    onClearHostEditorNotice: () => setNavigationBlockedNotice(null),
  });
  const detachedBridgeRef = useRef(detachedBridge);
  detachedBridgeRef.current = detachedBridge;
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [chromeFocus, setChromeFocus] = useState(false);
  const [systemInfoOpen, setSystemInfoOpen] = useState(false);
  const [terminalMonitoringOpen, setTerminalMonitoringOpen] = useState(initialTerminalMonitoring);
  useEffect(() => {
    const suppressNativeContextMenu = (event: MouseEvent) => {
      if (event.defaultPrevented) return;
      const target = event.target;
      if (
        target instanceof Element &&
        target.closest('input, textarea, [contenteditable="true"], [contenteditable=""], .monaco-editor')
      ) {
        return;
      }
      event.preventDefault();
    };
    document.addEventListener('contextmenu', suppressNativeContextMenu);
    return () => {
      document.removeEventListener('contextmenu', suppressNativeContextMenu);
    };
  }, []);
  const [closeListenerReady, setCloseListenerReady] = useState(false);
  const [closePrompt, setClosePrompt] = useState<ClosePromptState | null>(null);
  const [resolvingClose, setResolvingClose] = useState(false);
  const rendererSessionIdRef = useRef<string | null>(null);
  function getRendererSessionId(): string {
    if (!rendererSessionIdRef.current) {
      rendererSessionIdRef.current =
        typeof globalThis.crypto?.randomUUID === 'function'
          ? globalThis.crypto.randomUUID()
          : `renderer-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    }
    return rendererSessionIdRef.current;
  }
  const guardSeqRef = useRef(0);
  const latestCloseRequestIdRef = useRef(0);
  const protectedWorkRevisionRef = useRef(0);
  const syncCloseGuard = useCallback(
    async (ready: boolean) => {
      const snapshot = getProtectedWorkSnapshot();
      guardSeqRef.current += 1;
      const ack = await windowCloseApi.setGuard(
        getRendererSessionId(),
        guardSeqRef.current,
        snapshot.hasAnyProtectedWork,
        snapshot.unbypassableActiveCount > 0,
        ready,
      );
      if (ack && typeof ack.protectedWorkRevision === 'number') {
        protectedWorkRevisionRef.current = Math.max(
          protectedWorkRevisionRef.current,
          ack.protectedWorkRevision,
        );
      }
      return { ack, snapshot };
    },
    [getProtectedWorkSnapshot],
  );

  const hosts = hostsQuery.data ?? [];
  useEffect(() => {
    if (!hostsQuery.isSuccess) return;
    syncRegisteredHosts(hostsQuery.data.map((item) => item.id));
  }, [hostsQuery.data, hostsQuery.isSuccess, syncRegisteredHosts]);
  const selectedHost = hosts.find((host) => host.id === hostId) ?? null;
  const selectedSession = useHostSession(selectedHost?.id ?? '');
  useEffect(() => {
    const data = selectedSession.data;
    if (!selectedHost || !data || selectedSession.isError || data.hostId !== selectedHost.id) {
      return;
    }
    syncHostConnection({
      hostId: data.hostId,
      connected: data.state === 'connected',
      hostSessionId: data.hostSessionId,
      sftpSessionId: data.sftpChannel.sftpSessionId,
      sftpChannelState: data.sftpChannel.state,
      observationRevision: data.observationRevision,
      authoritative: true,
    });
  }, [selectedHost, selectedSession.data, selectedSession.isError, syncHostConnection]);
  useLayoutEffect(() => {
    documentsRef.current = documents;
  }, [documents]);

  const isSelectedConnected = Boolean(selectedHost && selectedSession.data?.state === 'connected');
  const overviewUnifiedMode = Boolean(
    selectedHost && isSelectedConnected && section === 'overview',
  );
  useEffect(() => {
    if (!overviewUnifiedMode || !selectedHost) return;
    const targetHostId = selectedHost.id;
    let active = true;
    void Promise.resolve().then(() => {
      if (!active) return;
      setWorkspaceHosts((current) =>
        current.includes(targetHostId) ? current : [...current, targetHostId],
      );
    });
    return () => {
      active = false;
    };
  }, [overviewUnifiedMode, selectedHost]);
  const inIntegratedSection = Boolean(
    selectedHost && (section === 'terminal' || section === 'files' || overviewUnifiedMode),
  );
  const activeChromeFocus = Boolean(chromeFocus && inIntegratedSection);
  const terminalViewportLocked = inIntegratedSection;

  const selectedHostLayout: WorkspaceHostLayoutState | null = selectedHost
    ? (layoutByHost[selectedHost.id] ??
        createDefaultHostLayout(
          sectionPresetPanels(section, globalLayoutPrefs.defaultPanels),
          globalLayoutPrefs,
        ))
    : null;

  const getLiveHostGuard = useCallback(
    (targetHostId: string | null | undefined) =>
      evaluateHostTransitionGuard(
        targetHostId,
        documentsRef.current,
        targetHostId ? modalGuardByHostRef.current[targetHostId] : undefined,
      ),
    [],
  );

  const selectedModalGuard = evaluateHostTransitionGuard(
    selectedHost?.id,
    documents,
    selectedHost ? modalGuardByHost[selectedHost.id] : undefined,
  );
  useEffect(() => {
    if (!selectedModalGuard.active && navigationBlockedNotice !== null) {
      let active = true;
      void Promise.resolve().then(() => {
        if (active) setNavigationBlockedNotice(null);
      });
      return () => {
        active = false;
      };
    }
  }, [navigationBlockedNotice, selectedModalGuard.active]);

  const updateHostLayout = useCallback(
    (
      targetHostId: string,
      updater: (current: WorkspaceHostLayoutState) => WorkspaceHostLayoutState,
      fallbackPanels: WorkspaceVisibility = globalLayoutPrefsRef.current.defaultPanels,
    ) => {
      setLayoutByHost((current) => {
        const existing =
          current[targetHostId] ??
          createDefaultHostLayout(fallbackPanels, globalLayoutPrefsRef.current);
        const next = updater(existing);
        if (next === existing) return current;
        return { ...current, [targetHostId]: next };
      });
    },
    [],
  );

  const handleModalGuardChange = useCallback(
    (targetHostId: string, guard: HostLocalGuardState) => {
      const prevRef = modalGuardByHostRef.current[targetHostId];
      if (!guard.editorConfirmOpen && !guard.filesGuardActive) {
        if (prevRef) {
          const nextRef = { ...modalGuardByHostRef.current };
          delete nextRef[targetHostId];
          modalGuardByHostRef.current = nextRef;
        }
      } else {
        modalGuardByHostRef.current = { ...modalGuardByHostRef.current, [targetHostId]: guard };
      }

      setModalGuardByHost((current) => {
        const prev = current[targetHostId];
        if (
          prev &&
          prev.editorConfirmOpen === guard.editorConfirmOpen &&
          prev.filesGuardActive === guard.filesGuardActive
        ) {
          return current;
        }
        if (!guard.editorConfirmOpen && !guard.filesGuardActive) {
          if (!prev) return current;
          const next = { ...current };
          delete next[targetHostId];
          return next;
        }
        return { ...current, [targetHostId]: guard };
      });
    },
    [],
  );

  const registerHostTerminalHandler = useCallback(
    (targetHostId: string, handler: (() => void) | null) => {
      if (handler) {
        terminalHandlersByHostRef.current[targetHostId] = handler;
      } else {
        delete terminalHandlersByHostRef.current[targetHostId];
      }
    },
    [],
  );

  const toggleChromeFocus = useCallback(() => {
    setChromeFocus((current) => !current);
  }, []);

  const reconcileCloseChallenge = useCallback(
    async (originalRequestId?: number) => {
      setCloseAdmissionFrozen(true);
      setClosePrompt({
        challenge: null,
        snapshot: getProtectedWorkSnapshot(),
        protectedWorkRevision: protectedWorkRevisionRef.current,
        phase: 'reconciling',
        error: 'Verifying window close status with the native guard…',
      });
      try {
        const { ack, snapshot: liveSnap } = await syncCloseGuard(true);
        if (ack.closeCommitted) {
          setCloseAdmissionFrozen(true);
          setClosePrompt({
            challenge: null,
            snapshot: liveSnap,
            protectedWorkRevision: ack.protectedWorkRevision,
            phase: 'committed',
            error: null,
          });
          return;
        }
        if (ack.activeRequestId !== null) {
          const nextChallenge: WindowCloseChallenge = {
            requestId: ack.activeRequestId,
            rendererGeneration: ack.rendererGeneration,
            protectedWorkRevision: ack.protectedWorkRevision,
          };
          const errorMessage =
            originalRequestId !== undefined
              ? ack.activeRequestId === originalRequestId
                ? 'Automatic close check timed out before reaching native verification (request still pending). Confirm closing or return to the editor.'
                : 'Automatic close verification was rejected or updated natively. Review status or return to the editor.'
              : 'Active close request recovered. Review status or return to the editor.';
          setClosePrompt({
            challenge: nextChallenge,
            snapshot: liveSnap,
            protectedWorkRevision: ack.protectedWorkRevision,
            phase: 'confirm',
            error: errorMessage,
          });
          return;
        }
        // Authoritatively verified Idle by Rust (no active challenge and not committed).
        setCloseAdmissionFrozen(false);
        setClosePrompt(null);
      } catch (reason) {
        setCloseAdmissionFrozen(true);
        setClosePrompt({
          challenge: null,
          snapshot: getProtectedWorkSnapshot(),
          protectedWorkRevision: protectedWorkRevisionRef.current,
          phase: 'confirm',
          error: `Could not verify close state with the native guard (${applicationError(reason).message}). Retry status check.`,
        });
      }
    },
    [getProtectedWorkSnapshot, setCloseAdmissionFrozen, syncCloseGuard],
  );

  useEffect(() => {
    if (!isTauri() || !closeListenerReady) return;
    void syncCloseGuard(true).catch(() => undefined);
  }, [closeListenerReady, documents, pendingOpens, protectedWorkVersion, syncCloseGuard]);

  useEffect(() => {
    if (!isTauri()) return;
    let disposed = false;
    let unlistenFn: (() => void) | null = null;
    void listen<WindowCloseChallenge>('ubgops://window-close-requested', async (event) => {
      if (disposed) return;
      const incomingChallenge = event.payload;
      if (incomingChallenge.requestId < latestCloseRequestIdRef.current) return;
      latestCloseRequestIdRef.current = incomingChallenge.requestId;

      setCloseAdmissionFrozen(true);
      let detachedFlushError: string | null = null;
      if (detachedBridgeRef.current.detachedHostId !== null) {
        const flushRes = await detachedBridgeRef.current.flushDetachedForWindowClose();
        if (disposed) return;
        if (!flushRes.ok) {
          detachedFlushError =
            flushRes.reason ??
            'Could not verify detached editor changes before closing. Confirm discarding or return to the editor.';
        }
      }
      let activeChallenge: WindowCloseChallenge = incomingChallenge;
      let syncedRevision =
        typeof incomingChallenge.protectedWorkRevision === 'number'
          ? incomingChallenge.protectedWorkRevision
          : protectedWorkRevisionRef.current;
      try {
        const { ack } = await syncCloseGuard(true);
        if (disposed) return;
        if (ack.closeCommitted) {
          setClosePrompt({
            challenge: null,
            snapshot: getProtectedWorkSnapshot(),
            protectedWorkRevision: ack.protectedWorkRevision,
            phase: 'committed',
            error: null,
          });
          return;
        }
        if (typeof ack.protectedWorkRevision === 'number') {
          syncedRevision = ack.protectedWorkRevision;
        }
        if (ack.activeRequestId !== null) {
          activeChallenge = {
            requestId: ack.activeRequestId,
            rendererGeneration: ack.rendererGeneration,
            protectedWorkRevision: syncedRevision,
          };
          latestCloseRequestIdRef.current = Math.max(
            latestCloseRequestIdRef.current,
            ack.activeRequestId,
          );
        }
      } catch {
        // Proceed conservatively with live snapshot inspection
      }
      if (disposed) return;

      const latestSnapshot = getProtectedWorkSnapshot();
      if (!latestSnapshot.hasAnyProtectedWork && detachedFlushError === null) {
        let timerId: number | null = null;
        try {
          const raceOutcome = await Promise.race([
            windowCloseApi
              .resolve(
                activeChallenge.requestId,
                activeChallenge.rendererGeneration,
                'cleanAck',
                syncedRevision,
              )
              .then((result) => ({ kind: 'resolved' as const, result })),
            new Promise<{ kind: 'timeout' }>((resolve) => {
              timerId = window.setTimeout(() => resolve({ kind: 'timeout' }), CLEAN_ACK_RESPONSE_TIMEOUT_MS);
            }),
          ]);
          if (disposed) return;
          if (raceOutcome.kind === 'timeout') {
            await reconcileCloseChallenge(activeChallenge.requestId);
            return;
          }
          const result = raceOutcome.result;
          if (result.status === 'approved' || result.closeCommitted) {
            setCloseAdmissionFrozen(true);
            setClosePrompt(null);
            return;
          }
          if (result.activeRequestId !== null) {
            const refreshed = getProtectedWorkSnapshot();
            const nextChallenge: WindowCloseChallenge = {
              requestId: result.activeRequestId,
              rendererGeneration: result.rendererGeneration,
              protectedWorkRevision: result.protectedWorkRevision,
            };
            latestCloseRequestIdRef.current = Math.max(
              latestCloseRequestIdRef.current,
              result.activeRequestId,
            );
            const errorMessage =
              result.status === 'closeFailed'
                ? 'The native desktop window could not close automatically. Try closing again or return to the editor.'
                : result.status === 'rejectedBlocked'
                  ? 'A remote editor operation or cleanup is still active and blocked closing.'
                  : refreshed.hasAnyProtectedWork
                    ? null
                    : result.status === 'rejectedStale'
                      ? 'Close request state updated natively; confirm closing or return to the editor.'
                      : 'Close verification detected active protected work. Review status or return to the editor.';
            setClosePrompt({
              challenge: nextChallenge,
              snapshot: refreshed,
              protectedWorkRevision: result.protectedWorkRevision,
              phase: 'confirm',
              error: errorMessage,
            });
            return;
          }
          // Confirmed Idle (cancelled or stale with no active challenge and not committed)
          setCloseAdmissionFrozen(false);
          setClosePrompt(null);
        } catch {
          if (!disposed) {
            await reconcileCloseChallenge(activeChallenge.requestId);
          }
        } finally {
          if (timerId !== null) {
            window.clearTimeout(timerId);
          }
        }
        return;
      }

      setClosePrompt({
        challenge: activeChallenge,
        snapshot: latestSnapshot,
        protectedWorkRevision: syncedRevision,
        phase: 'confirm',
        error: detachedFlushError,
      });
    })
      .then((unlisten) => {
        if (disposed) {
          unlisten();
        } else {
          unlistenFn = unlisten;
          setCloseListenerReady(true);
        }
      })
      .catch(() => undefined);

    return () => {
      disposed = true;
      setCloseListenerReady(false);
      if (unlistenFn) unlistenFn();
    };
  }, [getProtectedWorkSnapshot, reconcileCloseChallenge, setCloseAdmissionFrozen, syncCloseGuard]);

  useEffect(() => {
    const handleGlobalKey = (event: KeyboardEvent) => {
      if (isBrowserReloadOrNavigationKey(event)) {
        event.preventDefault();
        return;
      }
      if (
        (event.ctrlKey || event.metaKey) &&
        !event.shiftKey &&
        !event.altKey &&
        event.key.toLowerCase() === 'k'
      ) {
        event.preventDefault();
        setPaletteOpen((current) => !current);
      }
    };
    window.addEventListener('keydown', handleGlobalKey, true);
    return () => window.removeEventListener('keydown', handleGlobalKey, true);
  }, []);

  function visitWorkspace(targetHostId: string, presetSection: WorkspaceSection) {
    setWorkspaceHosts((current) =>
      current.includes(targetHostId) ? current : [...current, targetHostId],
    );
    setLayoutByHost((current) => {
      if (current[targetHostId]) return current;
      const prefs = globalLayoutPrefsRef.current;
      return {
        ...current,
        [targetHostId]: createDefaultHostLayout(
          sectionPresetPanels(presetSection, prefs.defaultPanels),
          prefs,
        ),
      };
    });
  }

  function applySectionPreset(targetHostId: string, nextSection: WorkspaceSection) {
    if (nextSection !== 'terminal' && nextSection !== 'files' && nextSection !== 'overview') {
      return;
    }
    const preset = sectionPresetPanels(nextSection, globalLayoutPrefsRef.current.defaultPanels);
    setWorkspaceHosts((current) =>
      current.includes(targetHostId) ? current : [...current, targetHostId],
    );
    updateHostLayout(
      targetHostId,
      (current) => ({
        ...current,
        requestedPanels: preset,
        maximizedPane: null,
        filesVisited: current.filesVisited || preset.files,
        terminalVisited: current.terminalVisited || preset.terminal,
      }),
      preset,
    );
  }

  function selectHost(id: string | null): boolean {
    if (selectedHost && id !== selectedHost.id) {
      const admission = admitHostSwitchTransition(
        getLiveHostGuard(selectedHost.id),
        selectedHost.id,
        id,
      );
      if (!admission.allowed) {
        setNavigationBlockedNotice(admission.reason);
        return false;
      }
    }
    setNavigationBlockedNotice(null);
    if (overviewUnifiedMode && selectedHost) visitWorkspace(selectedHost.id, 'overview');
    select(id);
    setSystemInfoOpen(false);
    const host = hosts.find((candidate) => candidate.id === id);
    if (!host) {
      setChromeFocus(false);
      setTerminalMonitoringOpen(false);
      return true;
    }
    if (section === 'terminal' || section === 'files') {
      visitWorkspace(host.id, section);
    }
    return true;
  }

  function showAllHosts() {
    if (selectHost(null)) {
      selectSection('overview');
    }
  }

  function selectSection(next: WorkspaceSection) {
    if (selectedHost) {
      const targetPreset = sectionPresetPanels(next, globalLayoutPrefsRef.current.defaultPanels);
      const admission = admitSectionTransition(
        getLiveHostGuard(selectedHost.id),
        section,
        next,
        targetPreset,
      );
      if (!admission.allowed) {
        setNavigationBlockedNotice(admission.reason);
        return;
      }
    }
    setNavigationBlockedNotice(null);
    if (overviewUnifiedMode && selectedHost) visitWorkspace(selectedHost.id, 'overview');
    setSection(next);
    if (next !== 'overview') setSystemInfoOpen(false);
    if (next !== 'terminal' && next !== 'files' && !(next === 'overview' && isSelectedConnected)) {
      setChromeFocus(false);
    }
    if (selectedHost && (next === 'terminal' || next === 'files')) {
      applySectionPreset(selectedHost.id, next);
    } else if (selectedHost && next === 'overview' && isSelectedConnected) {
      applySectionPreset(selectedHost.id, 'overview');
    }
  }

  function toggleSelectedHostPanel(pane: WorkspacePaneId) {
    if (!selectedHost) return;
    const guard = getLiveHostGuard(selectedHost.id);
    const prefs = globalLayoutPrefsRef.current;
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

  function showSelectedHostThreePane() {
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

  function toggleSelectedHostMaximizePane(pane: WorkspacePaneId) {
    if (!selectedHost) return;
    const prefs = globalLayoutPrefsRef.current;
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

  function restoreSelectedHostSplit() {
    if (!selectedHost) return;
    const prefs = globalLayoutPrefsRef.current;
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

  // Do not move this into useMutation: its cache retains mutation variables, including secrets.
  async function saveHost(
    input: HostInput,
    credential: CredentialInput | null,
    keyImportGrantId?: string | null,
  ) {
    const { host: saved, auditStatus, cleanupWarning } = keyImportGrantId
      ? await hostApi.save(input, credential, keyImportGrantId)
      : await hostApi.save(input, credential);
    const saveWarnings: string[] = [];
    if (auditStatus === 'failed') {
      saveWarnings.push(
        `Saved host "${saved.displayName}", but the local audit record could not be persisted.`,
      );
    }
    if (cleanupWarning) {
      saveWarnings.push(cleanupWarning);
    }
    setAuditWarningNotice(saveWarnings.length > 0 ? saveWarnings.join(' ') : null);
    registerHost(saved.id);
    await queryClient.invalidateQueries({ queryKey: hostKeys.all });
    await queryClient.invalidateQueries({ queryKey: hostKeys.session(saved.id) });
    const currentHostId = useSelection.getState().hostId;
    if (currentHostId && currentHostId !== saved.id) {
      const admission = admitHostSwitchTransition(
        getLiveHostGuard(currentHostId),
        currentHostId,
        saved.id,
      );
      if (!admission.allowed) {
        setNavigationBlockedNotice(
          `Saved host "${saved.displayName}". Stayed on current host: ${admission.reason}`,
        );
        return;
      }
    }
    setNavigationBlockedNotice(null);
    select(saved.id);
    if (section === 'terminal' || section === 'files') {
      applySectionPreset(saved.id, section);
    }
  }
  async function deleteHost(host: Host) {
    const purgeCheck = canPurgeHost(host.id);
    if (!purgeCheck.allowed) {
      setDeleteError(
        purgeCheck.reason ??
          'Resolve or save unsaved editor work on this host before deleting it.',
      );
      return;
    }
    setDeleting(true);
    setDeleteError(null);
    try {
      const { auditStatus, cleanupWarning } = await hostApi.delete(host.id);
      const deleteWarnings: string[] = [];
      if (auditStatus === 'failed') {
        deleteWarnings.push(
          `Deleted host "${host.displayName}", but the local audit record could not be persisted.`,
        );
      }
      if (cleanupWarning) {
        deleteWarnings.push(cleanupWarning);
      }
      setAuditWarningNotice(deleteWarnings.length > 0 ? deleteWarnings.join(' ') : null);
      await detachedBridge.closeIfBoundToDeletedHost(host.id);
      purgeHost(host.id);
      if (hostId === host.id) {
        setChromeFocus(false);
      }
      setWorkspaceHosts((current) => current.filter((id) => id !== host.id));
      setLayoutByHost((current) => {
        if (!(host.id in current)) return current;
        const next = { ...current };
        delete next[host.id];
        return next;
      });
      setEffectivePanelsByHost((current) => {
        if (!(host.id in current)) return current;
        const next = { ...current };
        delete next[host.id];
        return next;
      });
      setModalGuardByHost((current) => {
        if (!(host.id in current)) return current;
        const next = { ...current };
        delete next[host.id];
        return next;
      });
      queryClient.removeQueries({ queryKey: hostKeys.session(host.id) });
      await queryClient.invalidateQueries({ queryKey: hostKeys.all });
      if (hostId === host.id) select(null);
      setDialog(null);
    } catch (error) {
      setDeleteError(applicationError(error).message);
    } finally {
      setDeleting(false);
    }
  }

  const showHostOverview = Boolean(selectedHost && section === 'overview');
  const workspaceMonitoringMounted = Boolean(
    selectedHost &&
      isSelectedConnected &&
      (section === 'terminal' || section === 'files') &&
      terminalMonitoringOpen,
  );
  const workspaceMonitoringVisible = Boolean(workspaceMonitoringMounted && !activeChromeFocus);

  return (
    <div
      className={`app-shell ${terminalViewportLocked ? 'app-shell--viewport-locked' : ''} ${activeChromeFocus ? 'app-shell--terminal-focus app-shell--workspace-focus' : ''}`}
    >
      <a className="skip-link" href="#main-content">
        Skip to main content
      </a>
      <HostSidebar
        hosts={hosts}
        selectedId={selectedHost?.id ?? null}
        onSelect={selectHost}
        onAdd={() => setDialog({ type: 'add' })}
        activeSection={section}
        onSection={selectSection}
        loading={hostsQuery.isPending}
        collapsed={sidebarCollapsed}
        onToggleCollapse={() => setSidebarCollapsed((current) => !current)}
      />
      <div className="main-shell">
        <header className="topbar">
          <div className="breadcrumbs">
            <button
              type="button"
              onClick={showAllHosts}
            >
              Workspace
            </button>
            <span className="breadcrumb-sep">/</span>
            <span className="breadcrumb-host" title={selectedHost?.displayName ?? 'Overview'}>
              {selectedHost?.displayName ?? 'Overview'}
            </span>
            {selectedHost && (
              <>
                <span className="breadcrumb-sep">/</span>
                <span className="breadcrumb-current">{SECTION_LABELS[section]}</span>
              </>
            )}
          </div>

          <div className="topbar-center">
            <button
              type="button"
              className="command-trigger"
              aria-label="Open command palette"
              aria-keyshortcuts="Control+K"
              onClick={() => setPaletteOpen(true)}
            >
              <Icon name="search" size={14} />
              <span className="command-trigger-text">Jump to host or workspace…</span>
              <kbd className="command-shortcut">Ctrl+K</kbd>
            </button>
          </div>

          <div className="topbar-actions">
            <UpdateCheck />
            <span className="topbar-label">
              <span className="local-dot" />
              Local control plane
            </span>
          </div>
        </header>
        <main
          id="main-content"
          tabIndex={-1}
          className={`main-content ${overviewUnifiedMode ? 'main-content--unified' : ''} ${section === 'terminal' ? 'main-content--terminal' : ''} ${section === 'files' ? 'main-content--files' : ''}`}
        >
          {navigationBlockedNotice && (
            <Notice>
              {navigationBlockedNotice}
              <div className="notice-action">
                <Button onClick={() => setNavigationBlockedNotice(null)}>Dismiss</Button>
              </div>
            </Notice>
          )}
          {auditWarningNotice && (
            <Notice tone="warning" data-testid="app-audit-warning-notice">
              {auditWarningNotice}
              <div className="notice-action">
                <Button onClick={() => setAuditWarningNotice(null)}>Dismiss</Button>
              </div>
            </Notice>
          )}
          {detachedBridge.notice && (
            <Notice tone="neutral">
              <span data-testid="detached-bridge-notice">{detachedBridge.notice}</span>
              <div className="notice-action">
                <Button onClick={detachedBridge.dismissNotice}>Dismiss</Button>
              </div>
            </Notice>
          )}
          {hostsQuery.isPending ? (
            <div className="state-panel">
              <Spinner label="Loading your workspace…" />
            </div>
          ) : hostsQuery.isError ? (
            <>
              <header className="page-heading">
                <div>
                  <div className="eyebrow">LOCAL WORKSPACE</div>
                  <h1>Your infrastructure</h1>
                </div>
              </header>
              <Notice>
                {applicationError(hostsQuery.error).message}
                <div className="notice-action">
                  <Button
                    onClick={() => {
                      void hostsQuery.refetch();
                    }}
                  >
                    Try again
                  </Button>
                </div>
              </Notice>
            </>
          ) : showHostOverview && selectedHost ? (
            <HostOverview
              key={selectedHost.id}
              host={selectedHost}
              compactUnified={isSelectedConnected}
              monitoringVisible={!activeChromeFocus}
              systemInfoOpen={systemInfoOpen}
              onToggleSystemInfo={() => setSystemInfoOpen((current) => !current)}
              onEdit={() => setDialog({ type: 'edit', host: selectedHost })}
              onDelete={() => {
                setDeleteError(null);
                setDialog({ type: 'delete', host: selectedHost });
              }}
            />
          ) : !selectedHost ? (
            <HostList
              hosts={hosts}
              onSelect={selectHost}
              onAdd={() => setDialog({ type: 'add' })}
            />
          ) : null}
          {[
            ...new Set([
              ...workspaceHosts,
              ...(overviewUnifiedMode && selectedHost ? [selectedHost.id] : []),
            ]),
          ].map((id) => {
            const host = hosts.find((candidate) => candidate.id === id);
            if (!host) return null;
            const isSelected = selectedHost?.id === id;
            const hostUnified = isSelected && overviewUnifiedMode;
            const hostGuard = evaluateHostTransitionGuard(
              host.id,
              documents,
              modalGuardByHost[host.id],
            );
            const hostVisible = Boolean(
              isSelected &&
                (section === 'terminal' ||
                  section === 'files' ||
                  hostUnified ||
                  hostGuard.active),
            );
            const hostLayout =
              layoutByHost[host.id] ??
              createDefaultHostLayout(
                sectionPresetPanels(section, globalLayoutPrefs.defaultPanels),
                globalLayoutPrefs,
              );
            const showMonitoringHere = isSelected && workspaceMonitoringMounted && !hostUnified;
            return (
              <SshWorkspace
                key={host.id}
                host={host}
                hostVisible={hostVisible}
                embedded={hostUnified}
                layoutState={hostLayout}
                chromeFocus={activeChromeFocus && isSelected}
                sidebarCollapsed={sidebarCollapsed}
                onCollapseSidebar={() => setSidebarCollapsed(true)}
                hostSessionId={isSelected ? (selectedSession.data?.hostSessionId ?? null) : null}
                monitoringOpen={terminalMonitoringOpen}
                monitoringSlot={
                  showMonitoringHere ? (
                    <div
                      hidden={!workspaceMonitoringVisible}
                      aria-hidden={!workspaceMonitoringVisible || undefined}
                    >
                      <LiveMonitoring
                        key={`term-mon:${host.id}`}
                        hostId={host.id}
                        hostSessionId={selectedSession.data?.hostSessionId ?? null}
                        connected
                        visible={workspaceMonitoringVisible}
                        compact
                      />
                    </div>
                  ) : null
                }
                onToggleMonitoring={() => setTerminalMonitoringOpen((current) => !current)}
                onToggleChromeFocus={toggleChromeFocus}
                onShowOverview={() => selectSection('overview')}
                onUpdateLayout={updateHostLayout}
                onPersistDefaultPanels={persistDefaultPanels}
                onCommitFractions={commitGlobalFractions}
                onEffectivePanelsChange={handleHostEffectivePanelsChange}
                onModalGuardChange={handleModalGuardChange}
                onRegisterNewTerminal={registerHostTerminalHandler}
                followTerminalFolder={featurePrefs.followTerminalFolder}
                onToggleFollowTerminalFolder={toggleFollowTerminalFolder}
                terminalSyntaxHighlighting={featurePrefs.terminalSyntaxHighlighting}
                onToggleTerminalSyntaxHighlighting={toggleTerminalSyntaxHighlighting}
                detachedHostId={detachedBridge.detachedHostId}
                detachedPhase={detachedBridge.phase}
                detachedInitialUiState={detachedBridge.initialUiStateByHost[host.id]}
                onRegisterDetachedContext={detachedBridge.registerHostContext}
                onNotifyDetachedContextUpdated={detachedBridge.notifyHostContextUpdated}
                onRequestDetach={(targetHostId) => detachedBridge.requestDetach(targetHostId)}
                onRequestReattach={() => {
                  void detachedBridge.requestReattach('dock', true);
                }}
                onFocusDetachedWindow={() => {
                  void detachedBridge.focusDetachedWindow();
                }}
              />
            );
          })}
          {selectedHost && section === 'services' && (
            <ServicesWorkspace key={selectedHost.id} host={selectedHost} />
          )}
          {selectedHost && section === 'logs' && (
            <LogsWorkspace key={selectedHost.id} host={selectedHost} />
          )}
          {selectedHost && section === 'containers' && (
            <ContainersWorkspace key={selectedHost.id} host={selectedHost} />
          )}
          {selectedHost && section === 'network' && (
            <NetworkWorkspace key={selectedHost.id} host={selectedHost} />
          )}
          {selectedHost && section === 'security' && (
            <SecurityWorkspace key={selectedHost.id} host={selectedHost} />
          )}
        </main>
        <footer className="app-footer">
          <span>
            UBGOps <span className="footer-divider">/</span>{' '}
            {overviewUnifiedMode
              ? 'Unified SSH workspace'
              : section === 'files'
                ? 'SFTP files'
                : section === 'services'
                  ? 'System services'
                  : section === 'network'
                    ? 'Network interfaces'
                    : section === 'security'
                      ? 'SSH endpoint trust'
                      : section === 'containers'
                        ? 'Docker containers'
                        : section === 'logs'
                          ? 'System journal'
                          : section === 'overview'
                            ? 'Infrastructure overview'
                            : 'Terminal workspace'}
          </span>
          <span>
            {section === 'security'
              ? 'Local trust metadata · on demand'
              : section === 'files'
                ? 'Agentless · streamed transfers'
                : section === 'services' ||
                    section === 'network' ||
                    section === 'containers' ||
                    section === 'logs'
                  ? 'Read-only · on demand'
                  : 'Interactive PTY · local scrollback'}
          </span>
        </footer>
      </div>
      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        hosts={hosts}
        selectedHost={selectedHost}
        activeSection={section}
        sidebarCollapsed={sidebarCollapsed}
        terminalFocus={activeChromeFocus}
        editorFocus={activeChromeFocus}
        canEditorFocus={false}
        unifiedConnected={overviewUnifiedMode}
        systemInfoOpen={systemInfoOpen}
        terminalMonitoringOpen={terminalMonitoringOpen}
        workspaceVisible={selectedHostLayout?.requestedPanels}
        workspaceEffectiveVisible={
          selectedHost ? effectivePanelsByHost[selectedHost.id] : undefined
        }
        maximizedPane={selectedHostLayout?.maximizedPane ?? null}
        canNewTerminal={Boolean(selectedHost && isSelectedConnected && inIntegratedSection)}
        canToggleMonitoring={Boolean(
          selectedHost &&
            isSelectedConnected &&
            (section === 'terminal' || section === 'files') &&
            !activeChromeFocus,
        )}
        onSelectHost={selectHost}
        onSelectSection={selectSection}
        onShowAllHosts={showAllHosts}
        onAddHost={() => setDialog({ type: 'add' })}
        onToggleSidebar={() => setSidebarCollapsed((current) => !current)}
        onToggleTerminalFocus={toggleChromeFocus}
        onToggleSystemInfo={() => setSystemInfoOpen((current) => !current)}
        onToggleTerminalMonitoring={() => setTerminalMonitoringOpen((current) => !current)}
        onToggleWorkspacePanel={toggleSelectedHostPanel}
        onShowThreePane={showSelectedHostThreePane}
        onToggleMaximizePane={toggleSelectedHostMaximizePane}
        onRestoreSplit={restoreSelectedHostSplit}
        onNewTerminal={
          selectedHost && inIntegratedSection
            ? () => {
                terminalHandlersByHostRef.current[selectedHost.id]?.();
              }
            : undefined
        }
      />
      {dialog && dialog.type !== 'delete' && (
        <HostForm
          key={dialog.type === 'edit' ? dialog.host.id : 'new'}
          host={dialog.type === 'edit' ? dialog.host : null}
          onSave={saveHost}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.type === 'delete' && (
        <Modal
          title="Delete this host?"
          onClose={() => {
            if (!deleting) setDialog(null);
          }}
        >
          <p className="dialog-description">
            <strong>{dialog.host.displayName}</strong> and its saved credentials will be removed
            from this workspace. This does not make any changes to the remote server.
          </p>
          {deleteError && <Notice>{deleteError}</Notice>}
          <div className="modal-actions">
            <Button disabled={deleting} onClick={() => setDialog(null)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              disabled={deleting}
              onClick={() => {
                void deleteHost(dialog.host);
              }}
            >
              {deleting ? 'Deleting…' : 'Delete host'}
            </Button>
          </div>
        </Modal>
      )}
      {closePrompt && (() => {
        const liveSnapshot = getProtectedWorkSnapshot();
        const blockedByActiveOp = liveSnapshot.unbypassableActiveCount > 0;
        const hasOutcomeUnknown =
          liveSnapshot.outcomeUnknownCount > 0 || liveSnapshot.unresolvedFenceCount > 0;
        const totalDirty = liveSnapshot.dirtyTabCount + liveSnapshot.dirtyExternalCount;
        const isCommitted = closePrompt.phase === 'committed';
        const isReconciling = closePrompt.phase === 'reconciling';
        const hasChallenge = closePrompt.challenge !== null;

        const handleCancelClose = async () => {
          if (resolvingClose || isCommitted || isReconciling) return;
          if (!closePrompt.challenge) {
            setResolvingClose(true);
            try {
              await reconcileCloseChallenge();
            } finally {
              setResolvingClose(false);
            }
            return;
          }
          setResolvingClose(true);
          const pendingChallenge = closePrompt.challenge;
          try {
            const result = await windowCloseApi.resolve(
              pendingChallenge.requestId,
              pendingChallenge.rendererGeneration,
              'cancel',
              closePrompt.protectedWorkRevision,
            );
            if (result.closeCommitted) {
              setCloseAdmissionFrozen(true);
              setClosePrompt({
                challenge: null,
                snapshot: getProtectedWorkSnapshot(),
                protectedWorkRevision: result.protectedWorkRevision,
                phase: 'committed',
                error: null,
              });
              return;
            }
            if (
              result.status === 'cancelled' ||
              (result.status === 'rejectedStale' && result.activeRequestId === null)
            ) {
              setCloseAdmissionFrozen(false);
              setClosePrompt(null);
              return;
            }
            const nextChallenge: WindowCloseChallenge | null =
              result.activeRequestId !== null
                ? {
                    requestId: result.activeRequestId,
                    rendererGeneration: result.rendererGeneration,
                    protectedWorkRevision: result.protectedWorkRevision,
                  }
                : closePrompt.challenge;
            if (result.activeRequestId !== null) {
              latestCloseRequestIdRef.current = Math.max(
                latestCloseRequestIdRef.current,
                result.activeRequestId,
              );
            }
            setClosePrompt({
              challenge: nextChallenge,
              snapshot: getProtectedWorkSnapshot(),
              protectedWorkRevision: result.protectedWorkRevision,
              phase: 'confirm',
              error: 'Native close cancellation returned an updated state. Try returning to the editor again.',
            });
          } catch (reason) {
            setClosePrompt((current) =>
              current
                ? {
                    ...current,
                    snapshot: getProtectedWorkSnapshot(),
                    error: `Failed to cancel pending window close: ${applicationError(reason).message}. Retry returning to the editor.`,
                  }
                : null,
            );
          } finally {
            setResolvingClose(false);
          }
        };

        const handleConfirmDiscardClose = async () => {
          if (resolvingClose || isCommitted || isReconciling) return;
          if (!closePrompt.challenge) {
            setResolvingClose(true);
            try {
              await reconcileCloseChallenge();
            } finally {
              setResolvingClose(false);
            }
            return;
          }
          setResolvingClose(true);
          setCloseAdmissionFrozen(true);
          const pendingChallenge = closePrompt.challenge;
          try {
            const { ack, snapshot: finalSnap } = await syncCloseGuard(true);
            if (ack.closeCommitted) {
              setClosePrompt({
                challenge: null,
                snapshot: finalSnap,
                protectedWorkRevision: ack.protectedWorkRevision,
                phase: 'committed',
                error: null,
              });
              return;
            }
            const currentRev = ack.protectedWorkRevision ?? closePrompt.protectedWorkRevision;
            const liveChallenge: WindowCloseChallenge | null =
              ack.activeRequestId !== null
                ? {
                    requestId: ack.activeRequestId,
                    rendererGeneration: ack.rendererGeneration,
                    protectedWorkRevision: currentRev,
                  }
                : pendingChallenge;
            if (ack.activeRequestId !== null) {
              latestCloseRequestIdRef.current = Math.max(
                latestCloseRequestIdRef.current,
                ack.activeRequestId,
              );
            }
            if (finalSnap.unbypassableActiveCount > 0) {
              setClosePrompt({
                challenge: liveChallenge,
                snapshot: finalSnap,
                protectedWorkRevision: currentRev,
                phase: 'confirm',
                error: null,
              });
              return;
            }
            if (currentRev !== closePrompt.protectedWorkRevision) {
              setClosePrompt({
                challenge: liveChallenge,
                snapshot: finalSnap,
                protectedWorkRevision: currentRev,
                phase: 'confirm',
                error: 'Protected editor work changed while confirmation was open. Review the updated status and confirm again.',
              });
              return;
            }
            const decision = finalSnap.hasAnyProtectedWork ? 'confirmedDiscard' : 'cleanAck';
            const result = await windowCloseApi.resolve(
              liveChallenge.requestId,
              liveChallenge.rendererGeneration,
              decision,
              currentRev,
            );
            if (result.status === 'approved' || result.closeCommitted) {
              setCloseAdmissionFrozen(true);
              setClosePrompt({
                challenge: null,
                snapshot: getProtectedWorkSnapshot(),
                protectedWorkRevision: result.protectedWorkRevision,
                phase: 'committed',
                error: null,
              });
              return;
            }
            const refreshedSnap = getProtectedWorkSnapshot();
            if (result.activeRequestId !== null) {
              const rotatedChallenge: WindowCloseChallenge = {
                requestId: result.activeRequestId,
                rendererGeneration: result.rendererGeneration,
                protectedWorkRevision: result.protectedWorkRevision,
              };
              latestCloseRequestIdRef.current = Math.max(
                latestCloseRequestIdRef.current,
                result.activeRequestId,
              );
              setClosePrompt({
                challenge: rotatedChallenge,
                snapshot: refreshedSnap,
                protectedWorkRevision: result.protectedWorkRevision,
                phase: 'confirm',
                error:
                  result.status === 'closeFailed'
                    ? 'The native window close call failed. Retry closing or return to the editor.'
                    : result.status === 'rejectedBlocked'
                      ? 'A remote editor operation or cleanup is still active and blocked closing.'
                      : result.status === 'rejectedStale'
                        ? 'Close challenge rotated; confirm again to close or return to the editor.'
                        : 'Protected editor state changed before closing; review the updated warning.',
              });
              return;
            }
            if (result.status === 'rejectedStale') {
              setCloseAdmissionFrozen(false);
              setClosePrompt(null);
              return;
            }
            setClosePrompt({
              challenge: null,
              snapshot: refreshedSnap,
              protectedWorkRevision: result.protectedWorkRevision,
              phase: 'confirm',
              error: 'The native window close state needs verification. Retry status check or return to the editor.',
            });
          } catch (reason) {
            setClosePrompt((current) =>
              current
                ? {
                    ...current,
                    snapshot: getProtectedWorkSnapshot(),
                    error: `Failed to close UBGOps: ${applicationError(reason).message}`,
                  }
                : null,
            );
          } finally {
            setResolvingClose(false);
          }
        };

        const activeOpParts = [
          liveSnapshot.inFlightSaveCount > 0 ? `${liveSnapshot.inFlightSaveCount} saving` : '',
          liveSnapshot.pendingRefreshCount > 0 ? `${liveSnapshot.pendingRefreshCount} refreshing` : '',
          liveSnapshot.pendingReloadCount > 0 ? `${liveSnapshot.pendingReloadCount} reloading` : '',
          liveSnapshot.pendingOpenCount > 0 ? `${liveSnapshot.pendingOpenCount} opening` : '',
          liveSnapshot.pendingCleanupCount > 0 ? `${liveSnapshot.pendingCleanupCount} cleaning up` : '',
        ].filter(Boolean);

        return (
          <Modal
            title="Confirm closing UBGOps"
            onClose={() => {
              void handleCancelClose();
            }}
          >
            {closePrompt.error && <Notice>{closePrompt.error}</Notice>}
            {isCommitted ? (
              <div className="loading-inline">
                <Spinner />
                <span>Closing UBGOps… Native window shutdown is in progress.</span>
              </div>
            ) : isReconciling ? (
              <div className="loading-inline">
                <Spinner />
                <span>Checking native window close status…</span>
              </div>
            ) : blockedByActiveOp ? (
              <Notice>
                <strong>Cannot close right now:</strong> A remote editor operation is still active (
                {activeOpParts.join(', ')}
                ). Return to the editor and wait for the operation to settle before quitting.
              </Notice>
            ) : (
              <>
                {hasOutcomeUnknown && (
                  <Notice>
                    <strong>Unconfirmed remote save or unsettled write authority:</strong>{' '}
                    {liveSnapshot.outcomeUnknownCount} file
                    {liveSnapshot.outcomeUnknownCount === 1 ? ' has' : 's have'} an unconfirmed save
                    outcome
                    {liveSnapshot.unresolvedFenceCount > 0
                      ? ` and ${liveSnapshot.unresolvedFenceCount} unsettled write lock${liveSnapshot.unresolvedFenceCount === 1 ? '' : 's'}`
                      : ''}
                    . Verify the remote file before quitting, or discard and close anyway.
                  </Notice>
                )}
                {totalDirty > 0 && (
                  <p className="dialog-description">
                    You have <strong>{totalDirty}</strong> unsaved edited file
                    {totalDirty === 1 ? '' : 's'}
                    {liveSnapshot.dirtyTabCount > 0 && liveSnapshot.dirtyExternalCount > 0
                      ? ` (${liveSnapshot.dirtyTabCount} in Monaco, ${liveSnapshot.dirtyExternalCount} in the quick editor)`
                      : ''}
                    . Closing now will discard those local edits.
                  </p>
                )}
                {!hasOutcomeUnknown && totalDirty === 0 && !closePrompt.error && (
                  <p className="dialog-description">
                    Protected editor work has settled. You can safely close or return to the editor.
                  </p>
                )}
              </>
            )}
            {!isCommitted && !isReconciling && (
              <div className="modal-actions">
                <Button
                  disabled={resolvingClose}
                  onClick={() => {
                    void handleCancelClose();
                  }}
                >
                  {hasChallenge ? 'Return to editor' : 'Retry status check'}
                </Button>
                {hasChallenge && !blockedByActiveOp && (
                  <Button
                    variant="danger"
                    disabled={resolvingClose}
                    onClick={() => {
                      void handleConfirmDiscardClose();
                    }}
                  >
                    {hasOutcomeUnknown
                      ? 'Discard and close anyway'
                      : totalDirty > 0
                        ? 'Discard unsaved edits and close'
                        : 'Close UBGOps'}
                  </Button>
                )}
              </div>
            )}
          </Modal>
        );
      })()}
    </div>
  );
}
