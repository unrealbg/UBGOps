import { useRef } from 'react';
import { CompactMonitorStrip } from '../overview/CompactMonitorStrip';
import { TerminalWorkspace, type TerminalWorkspaceHandle } from '../terminal/TerminalWorkspace';
import { FilesWorkspace } from '../files/FilesWorkspace';
import type { ReadOnlyEditorPanelHandle } from '../editor/ReadOnlyEditorPanel';
import { WorkspaceSplitLayout } from './WorkspaceSplitLayout';
import { SshWorkspaceEditorSlot } from './SshWorkspaceEditorSlot';
import { SshWorkspaceToolbar } from './SshWorkspaceToolbar';
import { useSshWorkspaceController, type SshWorkspaceProps } from './useSshWorkspaceController';

// A host's three integrated workspaces always occupy these same parent slots inside
// WorkspaceSplitLayout. Visibility and maximize states change presentation only,
// never component ownership, Monaco models, PTY sessions, or SFTP authority.
export function SshWorkspace(props: SshWorkspaceProps) {
  const {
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
    onCommitFractions,
    followTerminalFolder = true,
    onToggleFollowTerminalFolder,
    terminalSyntaxHighlighting = true,
    onToggleTerminalSyntaxHighlighting,
    detachedPhase = 'docked',
    detachedInitialUiState,
    onRequestDetach,
    onRequestReattach,
    onFocusDetachedWindow,
  } = props;

  const terminalActionsRef = useRef<TerminalWorkspaceHandle | null>(null);
  const editorPanelRef = useRef<ReadOnlyEditorPanelHandle | null>(null);
  const filesToggleBtnRef = useRef<HTMLButtonElement | null>(null);
  const editorToggleBtnRef = useRef<HTMLButtonElement | null>(null);
  const terminalToggleBtnRef = useRef<HTMLButtonElement | null>(null);

  const ctrl = useSshWorkspaceController(props, {
    terminalActionsRef,
    editorPanelRef,
    filesToggleBtnRef,
    editorToggleBtnRef,
    terminalToggleBtnRef,
  });

  return (
    <div
      className="ssh-host-root"
      hidden={!hostVisible}
      aria-hidden={!hostVisible || undefined}
      inert={!hostVisible || undefined}
    >
      <SshWorkspaceToolbar
        host={host}
        hostVisible={hostVisible}
        embedded={embedded}
        connected={ctrl.connected}
        connectionState={ctrl.connection.data?.state ?? 'disconnected'}
        layoutState={layoutState}
        effectivePanels={ctrl.effectivePanels}
        threePaneActive={ctrl.threePaneActive}
        chromeFocus={chromeFocus}
        monitoringOpen={monitoringOpen}
        hasToggleMonitoring={Boolean(onToggleMonitoring)}
        terminalOpening={ctrl.terminalOpening}
        editorModalGuard={ctrl.editorModalGuard}
        legacyModalGuard={ctrl.legacyModalGuard}
        hostPendingCount={ctrl.hostPending.length}
        hiddenEditorSummary={ctrl.hiddenEditorSummary}
        isDetachedActive={ctrl.isDetachedActive}
        layoutGuardNotice={ctrl.layoutGuardNotice}
        sftpCoordinator={ctrl.sftpCoordinator}
        sftpPresent={Boolean(ctrl.sftp)}
        filesToggleBtnRef={filesToggleBtnRef}
        editorToggleBtnRef={editorToggleBtnRef}
        terminalToggleBtnRef={terminalToggleBtnRef}
        isLastVisible={ctrl.isLastVisible}
        onTogglePanel={ctrl.togglePanel}
        onSelectThreePane={ctrl.selectThreePane}
        onRestoreSplit={ctrl.restoreSplit}
        onToggleMonitoring={onToggleMonitoring}
        onToggleChromeFocus={onToggleChromeFocus}
        onShowOverview={onShowOverview}
        onOpenNewTerminal={ctrl.openNewTerminal}
        onDismissLayoutGuardNotice={() => ctrl.setLayoutGuardNotice(null)}
        onRevealEditorAttention={ctrl.revealEditorAttention}
      />

      {monitoringSlot}

      <WorkspaceSplitLayout
        requested={layoutState.requestedPanels}
        maximizedPane={layoutState.maximizedPane}
        leftFraction={layoutState.leftFraction}
        editorFraction={layoutState.editorFraction}
        forceEditorVisible={ctrl.editorModalGuard && !ctrl.isDetachedActive}
        forceFilesVisible={ctrl.legacyModalGuard}
        sidebarCollapsed={sidebarCollapsed}
        onCollapseSidebar={onCollapseSidebar}
        onMaximizePane={ctrl.maximizePane}
        onLeftFractionChange={(fraction) =>
          onUpdateLayout(host.id, (current) => ({ ...current, leftFraction: fraction }))
        }
        onEditorFractionChange={(fraction) =>
          onUpdateLayout(host.id, (current) => ({ ...current, editorFraction: fraction }))
        }
        onLeftFractionCommit={(fraction) => onCommitFractions({ leftFraction: fraction })}
        onEditorFractionCommit={(fraction) => onCommitFractions({ editorFraction: fraction })}
        onEffectiveVisibilityChange={ctrl.handleEffectiveVisibilityChange}
        onHiddenPaneHadFocus={ctrl.handleHiddenPaneHadFocus}
        filesSlot={
          layoutState.filesVisited || ctrl.effectivePanels.files ? (
            <FilesWorkspace
              host={host}
              visible={hostVisible && ctrl.effectivePanels.files}
              presentation={
                ctrl.effectivePanels.editor || ctrl.effectivePanels.terminal ? 'compact' : 'full'
              }
              sftpCoordinator={ctrl.sftpCoordinator}
              editorHoisted
              onRevealEditor={ctrl.revealEditor}
              onOpenInDetachedEditor={ctrl.openInDetachedEditor}
              onTextEditorOpenChange={ctrl.setLegacyEditorOpen}
              onLegacyModalGuardChange={ctrl.handleFilesGuardChange}
              onDirectorySnapshotChange={ctrl.setDirectorySnapshot}
              onTransfersCountChange={ctrl.setTransfersCount}
              onShowFull={() => ctrl.maximizePane('files')}
              onShowOverview={onShowOverview}
              followTerminalFolder={followTerminalFolder}
              onToggleFollowTerminalFolder={onToggleFollowTerminalFolder}
              terminalCwd={ctrl.activeTerminalCwd}
            />
          ) : null
        }
        editorSlot={
          <SshWorkspaceEditorSlot
            host={host}
            isDetachedActive={ctrl.isDetachedActive}
            detachedPhase={detachedPhase}
            detachedInitialUiState={detachedInitialUiState}
            hostTabs={ctrl.hostTabs}
            activeHostTab={ctrl.activeHostTab}
            hostPending={ctrl.hostPending}
            hostViewerError={ctrl.hostViewerError}
            hiddenEditorSummary={ctrl.hiddenEditorSummary}
            visible={hostVisible && ctrl.effectivePanels.editor}
            filesPanelVisible={ctrl.effectivePanels.files}
            canMutateEditor={ctrl.canMutateEditor}
            sftp={ctrl.sftp}
            editingFrozenInDocked={ctrl.editingFrozenInDocked}
            editorModalGuard={ctrl.editorModalGuard}
            maximized={layoutState.maximizedPane === 'editor'}
            chromeFocus={chromeFocus}
            directorySnapshot={ctrl.directorySnapshot}
            transfersCount={ctrl.transfersCount}
            editorPanelRef={editorPanelRef}
            onFocusDetachedWindow={onFocusDetachedWindow}
            onRequestReattach={onRequestReattach}
            onRequestDetach={onRequestDetach}
            onBrowseFiles={ctrl.revealFiles}
            onConfirmDialogChange={ctrl.handleEditorConfirmChange}
            onToggleMaximize={() => ctrl.toggleMaximizePane('editor')}
            onToggleFocus={onToggleChromeFocus}
          />
        }
        terminalSlot={
          layoutState.terminalVisited || ctrl.effectivePanels.terminal ? (
            <TerminalWorkspace
              host={host}
              visible={hostVisible && ctrl.effectivePanels.terminal}
              onShowOverview={onShowOverview}
              focused={chromeFocus}
              hideHeading
              actionsRef={terminalActionsRef}
              onOpeningChange={ctrl.setTerminalOpening}
              discoveryHostname={ctrl.connection.data?.discovery?.hostname ?? null}
              syntaxHighlighting={terminalSyntaxHighlighting}
              onToggleSyntaxHighlighting={onToggleTerminalSyntaxHighlighting}
              onActiveWorkingDirectoryChange={ctrl.handleActiveTerminalCwdChange}
            />
          ) : null
        }
      />

      {embedded && !monitoringSlot && (
        <CompactMonitorStrip
          hostId={host.id}
          hostSessionId={hostSessionId}
          connected={ctrl.connected}
          visible={hostVisible && !chromeFocus}
          discovery={
            ctrl.connected && ctrl.connection.data?.hostSessionId === hostSessionId
              ? (ctrl.connection.data?.discovery ?? null)
              : null
          }
          hostLabel={host.displayName}
        />
      )}
    </div>
  );
}
