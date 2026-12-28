import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MutableRefObject,
  type ReactNode,
} from 'react';
import type { Host } from '@ubgops/protocol';
import { useHostSession } from '../../api/queries';
import type { TerminalWorkspaceHandle } from '../terminal/TerminalWorkspace';
import type { TerminalCwdSignal } from '../terminal/terminalCwd';
import { useReadOnlyEditor } from '../editor/ReadOnlyEditorRegistry';
import type {
  QuickOpenRemoteFile,
  ReadOnlyEditorPanelHandle,
  ReadOnlyEditorPanelUiState,
} from '../editor/ReadOnlyEditorPanel';
import type { HostDetachedContext } from '../editor/useDetachedEditorBridge';
import type { WorkspaceHostLayoutState } from '../../app/appWorkspaceTypes';
import { summarizeHostHiddenEditorState } from './hiddenEditorState';
import { useHostSftpSession } from './useHostSftpSession';
import type { WorkspacePaneId, WorkspaceVisibility } from './WorkspaceSplitLayout';
import {
  admitPanelLayoutTransition,
  evaluateHostTransitionGuard,
  type HostLocalGuardState,
} from './workspaceTransitionAdmission';
import { useSshWorkspaceActions } from './useSshWorkspaceActions';

export interface SshWorkspaceProps {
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
  onModalGuardChange?: (hostId: string, guard: HostLocalGuardState) => void;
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
}

export interface SshWorkspaceRefs {
  terminalActionsRef: MutableRefObject<TerminalWorkspaceHandle | null>;
  editorPanelRef: MutableRefObject<ReadOnlyEditorPanelHandle | null>;
  filesToggleBtnRef: MutableRefObject<HTMLButtonElement | null>;
  editorToggleBtnRef: MutableRefObject<HTMLButtonElement | null>;
  terminalToggleBtnRef: MutableRefObject<HTMLButtonElement | null>;
}

export function useSshWorkspaceController(props: SshWorkspaceProps, refs: SshWorkspaceRefs) {
  const {
    host,
    hostVisible,
    layoutState,
    onUpdateLayout,
    onPersistDefaultPanels,
    onEffectivePanelsChange,
    onModalGuardChange,
    onRegisterNewTerminal,
    detachedHostId = null,
    detachedPhase = 'docked',
    onRegisterDetachedContext,
    onNotifyDetachedContextUpdated,
    onRequestDetach,
    onFocusDetachedWindow,
  } = props;
  const {
    terminalActionsRef,
    editorPanelRef,
    filesToggleBtnRef,
    editorToggleBtnRef,
    terminalToggleBtnRef,
  } = refs;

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

  const isDetachedForHost = detachedHostId === host.id;
  const isDetachedActive =
    isDetachedForHost && (detachedPhase === 'detached' || detachedPhase === 'reattaching');
  const editingFrozenInDocked = isDetachedForHost && detachedPhase === 'detaching';
  const documentsRef = useRef(editorRegistry.documents);
  const editorConfirmOpenRef = useRef(false);
  const filesGuardActiveRef = useRef(false);
  const hostVisibleRef = useRef(hostVisible);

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
    onModalGuardChange?.(host.id, { editorConfirmOpen, filesGuardActive });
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

  const handleHiddenPaneHadFocus = useCallback(
    (pane: WorkspacePaneId) => {
      if (!hostVisibleRef.current) return;
      if (pane === 'files') {
        filesToggleBtnRef.current?.focus();
      } else if (pane === 'editor') {
        editorToggleBtnRef.current?.focus();
      } else {
        terminalToggleBtnRef.current?.focus();
      }
    },
    [editorToggleBtnRef, filesToggleBtnRef, terminalToggleBtnRef],
  );

  const actions = useSshWorkspaceActions({
    hostId: host.id,
    connected,
    terminalOpening,
    layoutState,
    effectivePanels,
    isDetachedActive,
    attentionTabId: hiddenEditorSummary.attentionTabId,
    isLastVisible,
    guardTransition,
    onUpdateLayout,
    onPersistDefaultPanels,
    onRegisterNewTerminal,
    onRequestDetach,
    onFocusDetachedWindow,
    onSelectEditorDocument: editorRegistry.selectDocument,
    terminalActionsRef,
  });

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
      onRevealFiles: actions.revealFiles,
      onRevealDockedEditor: actions.revealDockedEditorOnReattach,
    });
    onNotifyDetachedContextUpdated?.(host.id);
  }, [
    actions.revealDockedEditorOnReattach,
    actions.revealFiles,
    canMutateEditor,
    directorySnapshot.currentPath,
    directorySnapshot.files,
    editorModalGuard,
    editorPanelRef,
    host,
    legacyModalGuard,
    onNotifyDetachedContextUpdated,
    onRegisterDetachedContext,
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

  return {
    connection,
    connected,
    effectivePanels,
    isDetachedActive,
    editingFrozenInDocked,
    hostTabs,
    hostPending,
    hostViewerError,
    activeHostTab,
    hiddenEditorSummary,
    editorModalGuard,
    legacyModalGuard,
    layoutGuardNotice,
    setLayoutGuardNotice,
    directorySnapshot,
    setDirectorySnapshot,
    transfersCount,
    setTransfersCount,
    terminalOpening,
    setTerminalOpening,
    setLegacyEditorOpen,
    activeTerminalCwd,
    handleActiveTerminalCwdChange,
    sftpCoordinator,
    sftp,
    canMutateEditor,
    handleEditorConfirmChange,
    handleFilesGuardChange,
    handleEffectiveVisibilityChange,
    isLastVisible,
    handleHiddenPaneHadFocus,
    threePaneActive,
    ...actions,
  };
}
