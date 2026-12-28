import type { CredentialInput, Host, HostInput } from '@ubgops/protocol';
import { Button, Modal, Notice } from '@ubgops/ui';
import { CommandPalette } from '../components/CommandPalette';
import type { WorkspaceSection } from '../components/HostSidebar';
import type { ProtectedWorkSnapshot } from '../features/editor/editorLifecycle';
import { HostForm } from '../features/hosts/HostForm';
import type {
  WorkspacePaneId,
  WorkspaceVisibility,
} from '../features/workspace/WorkspaceSplitLayout';
import type { ClosePromptState, DialogState, WorkspaceHostLayoutState } from './appWorkspaceTypes';
import { AppWindowCloseModal } from './AppWindowCloseModal';

export function AppDialogs({
  paletteOpen,
  onClosePalette,
  hosts,
  selectedHost,
  section,
  sidebarCollapsed,
  activeChromeFocus,
  overviewUnifiedMode,
  systemInfoOpen,
  terminalMonitoringOpen,
  selectedHostLayout,
  effectivePanelsByHost,
  isSelectedConnected,
  inIntegratedSection,
  onSelectHost,
  onSelectSection,
  onShowAllHosts,
  onAddHost,
  onToggleSidebar,
  onToggleChromeFocus,
  onToggleSystemInfo,
  onToggleTerminalMonitoring,
  onToggleWorkspacePanel,
  onShowThreePane,
  onToggleMaximizePane,
  onRestoreSplit,
  onNewTerminal,
  dialog,
  onCloseDialog,
  onSaveHost,
  deleting,
  deleteError,
  onDeleteHost,
  closePrompt,
  getProtectedWorkSnapshot,
  resolvingClose,
  onCancelClose,
  onConfirmDiscardClose,
}: {
  paletteOpen: boolean;
  onClosePalette: () => void;
  hosts: Host[];
  selectedHost: Host | null;
  section: WorkspaceSection;
  sidebarCollapsed: boolean;
  activeChromeFocus: boolean;
  overviewUnifiedMode: boolean;
  systemInfoOpen: boolean;
  terminalMonitoringOpen: boolean;
  selectedHostLayout: WorkspaceHostLayoutState | null;
  effectivePanelsByHost: Record<string, WorkspaceVisibility>;
  isSelectedConnected: boolean;
  inIntegratedSection: boolean;
  onSelectHost: (id: string | null) => boolean;
  onSelectSection: (section: WorkspaceSection) => void;
  onShowAllHosts: () => void;
  onAddHost: () => void;
  onToggleSidebar: () => void;
  onToggleChromeFocus: () => void;
  onToggleSystemInfo: () => void;
  onToggleTerminalMonitoring: () => void;
  onToggleWorkspacePanel: (pane: WorkspacePaneId) => void;
  onShowThreePane: () => void;
  onToggleMaximizePane: (pane: WorkspacePaneId) => void;
  onRestoreSplit: () => void;
  onNewTerminal?: () => void;
  dialog: DialogState;
  onCloseDialog: () => void;
  onSaveHost: (
    input: HostInput,
    credential: CredentialInput | null,
    keyImportGrantId?: string | null,
  ) => Promise<void>;
  deleting: boolean;
  deleteError: string | null;
  onDeleteHost: (host: Host) => void;
  closePrompt: ClosePromptState | null;
  getProtectedWorkSnapshot: () => ProtectedWorkSnapshot;
  resolvingClose: boolean;
  onCancelClose: () => void;
  onConfirmDiscardClose: () => void;
}) {
  return (
    <>
      <CommandPalette
        open={paletteOpen}
        onClose={onClosePalette}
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
        onSelectHost={onSelectHost}
        onSelectSection={onSelectSection}
        onShowAllHosts={onShowAllHosts}
        onAddHost={onAddHost}
        onToggleSidebar={onToggleSidebar}
        onToggleTerminalFocus={onToggleChromeFocus}
        onToggleSystemInfo={onToggleSystemInfo}
        onToggleTerminalMonitoring={onToggleTerminalMonitoring}
        onToggleWorkspacePanel={onToggleWorkspacePanel}
        onShowThreePane={onShowThreePane}
        onToggleMaximizePane={onToggleMaximizePane}
        onRestoreSplit={onRestoreSplit}
        onNewTerminal={onNewTerminal}
      />
      {dialog && dialog.type !== 'delete' && (
        <HostForm
          key={dialog.type === 'edit' ? dialog.host.id : 'new'}
          host={dialog.type === 'edit' ? dialog.host : null}
          onSave={onSaveHost}
          onClose={onCloseDialog}
        />
      )}
      {dialog?.type === 'delete' && (
        <Modal
          title="Delete this host?"
          onClose={() => {
            if (!deleting) onCloseDialog();
          }}
        >
          <p className="dialog-description">
            <strong>{dialog.host.displayName}</strong> and its saved credentials will be removed
            from this workspace. This does not make any changes to the remote server.
          </p>
          {deleteError && <Notice>{deleteError}</Notice>}
          <div className="modal-actions">
            <Button disabled={deleting} onClick={onCloseDialog}>
              Cancel
            </Button>
            <Button
              variant="danger"
              disabled={deleting}
              onClick={() => onDeleteHost(dialog.host)}
            >
              {deleting ? 'Deleting…' : 'Delete host'}
            </Button>
          </div>
        </Modal>
      )}
      {closePrompt && (
        <AppWindowCloseModal
          closePrompt={closePrompt}
          liveSnapshot={getProtectedWorkSnapshot()}
          resolvingClose={resolvingClose}
          onCancelClose={onCancelClose}
          onConfirmDiscardClose={onConfirmDiscardClose}
        />
      )}
    </>
  );
}
