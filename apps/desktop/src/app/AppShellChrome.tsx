import type { Host } from '@ubgops/protocol';
import { Button, Notice } from '@ubgops/ui';
import type { WorkspaceSection } from '../components/HostSidebar';
import { Icon } from '../components/Icon';
import { UpdateCheck } from '../components/UpdateCheck';
import { SECTION_LABELS } from './appWorkspaceTypes';

export function AppTopbar({
  selectedHost,
  section,
  onShowAllHosts,
  onOpenPalette,
}: {
  selectedHost: Host | null;
  section: WorkspaceSection;
  onShowAllHosts: () => void;
  onOpenPalette: () => void;
}) {
  return (
    <header className="topbar">
      <div className="breadcrumbs">
        <button type="button" onClick={onShowAllHosts}>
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
          onClick={onOpenPalette}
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
  );
}

export function AppBanners({
  navigationBlockedNotice,
  onDismissNavigationNotice,
  auditWarningNotice,
  onDismissAuditWarning,
  detachedBridgeNotice,
  onDismissDetachedBridgeNotice,
}: {
  navigationBlockedNotice: string | null;
  onDismissNavigationNotice: () => void;
  auditWarningNotice: string | null;
  onDismissAuditWarning: () => void;
  detachedBridgeNotice: string | null;
  onDismissDetachedBridgeNotice: () => void;
}) {
  return (
    <>
      {navigationBlockedNotice && (
        <Notice>
          {navigationBlockedNotice}
          <div className="notice-action">
            <Button onClick={onDismissNavigationNotice}>Dismiss</Button>
          </div>
        </Notice>
      )}
      {auditWarningNotice && (
        <Notice tone="warning" data-testid="app-audit-warning-notice">
          {auditWarningNotice}
          <div className="notice-action">
            <Button onClick={onDismissAuditWarning}>Dismiss</Button>
          </div>
        </Notice>
      )}
      {detachedBridgeNotice && (
        <Notice tone="neutral">
          <span data-testid="detached-bridge-notice">{detachedBridgeNotice}</span>
          <div className="notice-action">
            <Button onClick={onDismissDetachedBridgeNotice}>Dismiss</Button>
          </div>
        </Notice>
      )}
    </>
  );
}

export function AppFooter({
  overviewUnifiedMode,
  section,
}: {
  overviewUnifiedMode: boolean;
  section: WorkspaceSection;
}) {
  return (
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
  );
}
