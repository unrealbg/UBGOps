import { useCallback, useEffect, type MutableRefObject } from 'react';
import { isTauri } from '@tauri-apps/api/core';
import type { TerminalWorkspaceHandle } from '../terminal/TerminalWorkspace';
import type { WorkspaceHostLayoutState } from '../../app/appWorkspaceTypes';
import type { WorkspacePaneId, WorkspaceVisibility } from './WorkspaceSplitLayout';

export function useSshWorkspaceActions({
  hostId,
  connected,
  terminalOpening,
  layoutState,
  effectivePanels,
  isDetachedActive,
  attentionTabId,
  isLastVisible,
  guardTransition,
  onUpdateLayout,
  onPersistDefaultPanels,
  onRegisterNewTerminal,
  onRequestDetach,
  onFocusDetachedWindow,
  onSelectEditorDocument,
  terminalActionsRef,
}: {
  hostId: string;
  connected: boolean;
  terminalOpening: boolean;
  layoutState: WorkspaceHostLayoutState;
  effectivePanels: WorkspaceVisibility;
  isDetachedActive: boolean;
  attentionTabId: string | null;
  isLastVisible: (pane: WorkspacePaneId) => boolean;
  guardTransition: (
    targetPanels: WorkspaceVisibility,
    targetMaximized: WorkspacePaneId | null,
  ) => boolean;
  onUpdateLayout: (
    hostId: string,
    updater: (current: WorkspaceHostLayoutState) => WorkspaceHostLayoutState,
  ) => void;
  onPersistDefaultPanels: (panels: WorkspaceVisibility) => void;
  onRegisterNewTerminal?: (hostId: string, handler: (() => void) | null) => void;
  onRequestDetach?: (hostId: string) => Promise<boolean> | void;
  onFocusDetachedWindow?: () => void;
  onSelectEditorDocument: (hostId: string, documentId: string) => void;
  terminalActionsRef: MutableRefObject<TerminalWorkspaceHandle | null>;
}) {
  const togglePanel = (pane: WorkspacePaneId) => {
    if (layoutState.maximizedPane !== null) {
      if (layoutState.maximizedPane === pane) return;
      const nextPanels: WorkspaceVisibility = {
        files: pane === 'files' || layoutState.maximizedPane === 'files',
        editor: pane === 'editor' || layoutState.maximizedPane === 'editor',
        terminal: pane === 'terminal' || layoutState.maximizedPane === 'terminal',
      };
      if (!guardTransition(nextPanels, null)) return;
      onUpdateLayout(hostId, (current) => ({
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
    onUpdateLayout(hostId, (current) => ({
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
    onUpdateLayout(hostId, (current) => ({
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
    onUpdateLayout(hostId, (current) => ({
      ...current,
      maximizedPane: pane,
      filesVisited: current.filesVisited || pane === 'files',
      terminalVisited: current.terminalVisited || pane === 'terminal',
    }));
  };

  const restoreSplit = () => {
    if (!guardTransition(layoutState.requestedPanels, null)) return;
    onUpdateLayout(hostId, (current) => ({
      ...current,
      maximizedPane: null,
    }));
  };

  const toggleMaximizePane = (pane: WorkspacePaneId) => {
    if (layoutState.maximizedPane === pane) {
      restoreSplit();
      return;
    }
    maximizePane(pane);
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
      onUpdateLayout(hostId, (current) => ({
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
    hostId,
    layoutState.maximizedPane,
    layoutState.requestedPanels,
    onUpdateLayout,
    terminalActionsRef,
    terminalOpening,
  ]);

  useEffect(() => {
    onRegisterNewTerminal?.(hostId, openNewTerminal);
    return () => {
      onRegisterNewTerminal?.(hostId, null);
    };
  }, [hostId, onRegisterNewTerminal, openNewTerminal]);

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
    onUpdateLayout(hostId, (current) => ({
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
    hostId,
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
    const detached = await onRequestDetach(hostId);
    return detached === true;
  }, [hostId, isDetachedActive, onFocusDetachedWindow, onRequestDetach]);

  const revealEditorAttention = useCallback(() => {
    if (!revealEditor()) return;
    if (attentionTabId) {
      onSelectEditorDocument(hostId, attentionTabId);
    }
  }, [attentionTabId, hostId, onSelectEditorDocument, revealEditor]);

  const revealFiles = useCallback(() => {
    const isAutoCollapsedAtNarrowWidth =
      !effectivePanels.files &&
      layoutState.requestedPanels.files &&
      layoutState.maximizedPane === null;
    const nextPanels: WorkspaceVisibility = { ...layoutState.requestedPanels, files: true };
    const nextMaximized: WorkspacePaneId | null = isAutoCollapsedAtNarrowWidth
      ? 'files'
      : layoutState.maximizedPane !== null && layoutState.maximizedPane !== 'files'
        ? null
        : layoutState.maximizedPane;
    if (!guardTransition(nextPanels, nextMaximized)) return;
    onUpdateLayout(hostId, (current) => ({
      ...current,
      requestedPanels: { ...current.requestedPanels, files: true },
      maximizedPane: isAutoCollapsedAtNarrowWidth
        ? 'files'
        : current.maximizedPane !== null && current.maximizedPane !== 'files'
          ? null
          : current.maximizedPane,
      filesVisited: true,
    }));
  }, [
    effectivePanels.files,
    guardTransition,
    hostId,
    layoutState.maximizedPane,
    layoutState.requestedPanels,
    onUpdateLayout,
  ]);

  const revealDockedEditorOnReattach = useCallback(() => {
    onUpdateLayout(hostId, (current) => ({
      ...current,
      requestedPanels: { ...current.requestedPanels, editor: true },
      maximizedPane:
        current.maximizedPane !== null && current.maximizedPane !== 'editor'
          ? null
          : current.maximizedPane,
    }));
  }, [hostId, onUpdateLayout]);

  return {
    togglePanel,
    selectThreePane,
    maximizePane,
    toggleMaximizePane,
    restoreSplit,
    openNewTerminal,
    revealEditor,
    openInDetachedEditor,
    revealEditorAttention,
    revealFiles,
    revealDockedEditorOnReattach,
  };
}
