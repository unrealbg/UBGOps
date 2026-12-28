import type { RefObject } from 'react';
import type { Host, ConnectionState } from '@ubgops/protocol';
import { Button, Notice } from '@ubgops/ui';
import { ConnectionBadge } from '../../components/ConnectionBadge';
import { Icon } from '../../components/Icon';
import type { WorkspaceHostLayoutState } from '../../app/appWorkspaceTypes';
import type { HostHiddenEditorSummary } from './hiddenEditorState';
import type { HostSftpCoordinatorState } from './useHostSftpSession';
import type { WorkspacePaneId, WorkspaceVisibility } from './WorkspaceSplitLayout';

export function SshWorkspaceToolbar({
  host,
  hostVisible,
  embedded,
  connected,
  connectionState,
  layoutState,
  effectivePanels,
  threePaneActive,
  chromeFocus,
  monitoringOpen,
  hasToggleMonitoring,
  terminalOpening,
  editorModalGuard,
  legacyModalGuard,
  hostPendingCount,
  hiddenEditorSummary,
  isDetachedActive,
  layoutGuardNotice,
  sftpCoordinator,
  sftpPresent,
  filesToggleBtnRef,
  editorToggleBtnRef,
  terminalToggleBtnRef,
  isLastVisible,
  onTogglePanel,
  onSelectThreePane,
  onRestoreSplit,
  onToggleMonitoring,
  onToggleChromeFocus,
  onShowOverview,
  onOpenNewTerminal,
  onDismissLayoutGuardNotice,
  onRevealEditorAttention,
}: {
  host: Host;
  hostVisible: boolean;
  embedded: boolean;
  connected: boolean;
  connectionState: ConnectionState;
  layoutState: WorkspaceHostLayoutState;
  effectivePanels: WorkspaceVisibility;
  threePaneActive: boolean;
  chromeFocus: boolean;
  monitoringOpen: boolean;
  hasToggleMonitoring: boolean;
  terminalOpening: boolean;
  editorModalGuard: boolean;
  legacyModalGuard: boolean;
  hostPendingCount: number;
  hiddenEditorSummary: HostHiddenEditorSummary;
  isDetachedActive: boolean;
  layoutGuardNotice: string | null;
  sftpCoordinator: HostSftpCoordinatorState;
  sftpPresent: boolean;
  filesToggleBtnRef: RefObject<HTMLButtonElement | null>;
  editorToggleBtnRef: RefObject<HTMLButtonElement | null>;
  terminalToggleBtnRef: RefObject<HTMLButtonElement | null>;
  isLastVisible: (pane: WorkspacePaneId) => boolean;
  onTogglePanel: (pane: WorkspacePaneId) => void;
  onSelectThreePane: () => void;
  onRestoreSplit: () => void;
  onToggleMonitoring?: () => void;
  onToggleChromeFocus: () => void;
  onShowOverview: () => void;
  onOpenNewTerminal: () => void;
  onDismissLayoutGuardNotice: () => void;
  onRevealEditorAttention: () => void;
}) {
  const editorBadgeTone = hiddenEditorSummary.badgeTone;

  return (
    <>
      <header
        className={`workspace-bar ${embedded ? 'workspace-bar--embedded' : ''}`}
        aria-label={`${host.displayName} workspace toolbar`}
      >
        {!embedded && (
          <div className="workspace-bar-identity">
            <div className="eyebrow">INTEGRATED WORKSPACE</div>
            <div className="terminal-title-line">
              <h1>{host.displayName}</h1>
              <ConnectionBadge state={connectionState} />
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
              onClick={() => onTogglePanel('files')}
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
              onClick={() => onTogglePanel('editor')}
            >
              Editor
              {(hiddenEditorSummary.openTabCount > 0 ||
                hostPendingCount > 0 ||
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
              onClick={() => onTogglePanel('terminal')}
            >
              Terminal
            </button>
            <Button
              variant="ghost"
              aria-pressed={threePaneActive}
              title="Show Files, Editor, and Terminal side by side"
              onClick={onSelectThreePane}
            >
              3-pane
            </Button>
          </div>

          <div className="heading-actions terminal-workspace-actions">
            {layoutState.maximizedPane !== null && (
              <Button variant="ghost" onClick={onRestoreSplit}>
                <Icon name="minimize" size={14} />
                Restore split
              </Button>
            )}
            {!embedded && hasToggleMonitoring && (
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
              onClick={onOpenNewTerminal}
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
            <Button onClick={onDismissLayoutGuardNotice}>Dismiss</Button>
          </div>
        </Notice>
      )}

      {!effectivePanels.files &&
        effectivePanels.editor &&
        connected &&
        !sftpPresent &&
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
            <strong>{host.displayName}</strong>: {hiddenEditorSummary.summaryText}
          </span>
          <Button onClick={onRevealEditorAttention}>
            {isDetachedActive ? 'Focus Editor Window' : 'Show Editor'}
          </Button>
        </div>
      )}
    </>
  );
}
