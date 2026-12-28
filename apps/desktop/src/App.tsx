import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Button, Notice, Spinner } from '@ubgops/ui';
import { applicationError } from './api/client';
import { useHosts, useHostSession } from './api/queries';
import { useSelection } from './state/selection';
import { HostSidebar, type WorkspaceSection } from './components/HostSidebar';
import { HostList } from './features/hosts/HostList';
import { HostOverview } from './features/overview/HostOverview';
import { LiveMonitoring } from './features/overview/LiveMonitoring';
import { ReadOnlyEditorProvider, useReadOnlyEditor } from './features/editor/ReadOnlyEditorRegistry';
import { useDetachedEditorBridge } from './features/editor/useDetachedEditorBridge';
import { SshWorkspace } from './features/workspace/SshWorkspace';
import { evaluateHostTransitionGuard } from './features/workspace/workspaceTransitionAdmission';
import { ServicesWorkspace } from './features/services/ServicesWorkspace';
import { LogsWorkspace } from './features/logs/LogsWorkspace';
import { ContainersWorkspace } from './features/containers/ContainersWorkspace';
import { NetworkWorkspace } from './features/network/NetworkWorkspace';
import { SecurityWorkspace } from './features/security/SecurityWorkspace';
import {
  CLEAN_ACK_RESPONSE_TIMEOUT_MS,
  createDefaultHostLayout,
  sectionPresetPanels,
} from './app/appWorkspaceTypes';
import { useWorkspacePreferences } from './app/useWorkspacePreferences';
import { useWorkspaceNavigation } from './app/useWorkspaceNavigation';
import { useDesktopShellGuards } from './app/useDesktopShellGuards';
import { useWindowCloseGuard } from './app/useWindowCloseGuard';
import { useHostCrudActions } from './app/useHostCrudActions';
import { AppBanners, AppFooter, AppTopbar } from './app/AppShellChrome';
import { AppDialogs } from './app/AppDialogs';

export { CLEAN_ACK_RESPONSE_TIMEOUT_MS };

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

  const {
    globalLayoutPrefs,
    featurePrefs,
    getLatestLayoutPrefs,
    toggleFollowTerminalFolder,
    toggleTerminalSyntaxHighlighting,
    persistDefaultPanels,
    commitGlobalFractions,
  } = useWorkspacePreferences();

  const hosts = hostsQuery.data ?? [];
  const selectedHost = hosts.find((host) => host.id === hostId) ?? null;
  const selectedSession = useHostSession(selectedHost?.id ?? '');
  const isSelectedConnected = Boolean(selectedHost && selectedSession.data?.state === 'connected');

  useEffect(() => {
    if (!hostsQuery.isSuccess) return;
    syncRegisteredHosts(hostsQuery.data.map((item) => item.id));
  }, [hostsQuery.data, hostsQuery.isSuccess, syncRegisteredHosts]);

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

  const nav = useWorkspaceNavigation({
    initialSection,
    initialTerminalMonitoring,
    hosts,
    hostId,
    selectedHost,
    isSelectedConnected,
    documents,
    globalLayoutPrefs,
    getLatestLayoutPrefs,
    persistDefaultPanels,
    select,
  });

  const detachedBridge = useDetachedEditorBridge({
    onClearHostEditorNotice: () => nav.setNavigationBlockedNotice(null),
  });

  useDesktopShellGuards({ onTogglePalette: nav.togglePalette });

  const closeGuard = useWindowCloseGuard({
    documents,
    pendingOpens,
    protectedWorkVersion,
    getProtectedWorkSnapshot,
    setCloseAdmissionFrozen,
    detachedHostId: detachedBridge.detachedHostId,
    flushDetachedForWindowClose: detachedBridge.flushDetachedForWindowClose,
  });

  const hostCrud = useHostCrudActions({
    hostId,
    section: nav.section,
    queryClient,
    select,
    registerHost,
    canPurgeHost,
    purgeHost,
    closeIfBoundToDeletedHost: detachedBridge.closeIfBoundToDeletedHost,
    getLiveHostGuard: nav.getLiveHostGuard,
    setNavigationBlockedNotice: nav.setNavigationBlockedNotice,
    applySectionPreset: nav.applySectionPreset,
    setChromeFocus: nav.setChromeFocus,
    cleanupDeletedHostState: nav.cleanupDeletedHostState,
  });

  const showHostOverview = Boolean(selectedHost && nav.section === 'overview');
  const workspaceMonitoringMounted = Boolean(
    selectedHost &&
      isSelectedConnected &&
      (nav.section === 'terminal' || nav.section === 'files') &&
      nav.terminalMonitoringOpen,
  );
  const workspaceMonitoringVisible = Boolean(
    workspaceMonitoringMounted && !nav.activeChromeFocus,
  );

  return (
    <div
      className={`app-shell ${nav.inIntegratedSection ? 'app-shell--viewport-locked' : ''} ${nav.activeChromeFocus ? 'app-shell--terminal-focus app-shell--workspace-focus' : ''}`}
    >
      <a className="skip-link" href="#main-content">
        Skip to main content
      </a>
      <HostSidebar
        hosts={hosts}
        selectedId={selectedHost?.id ?? null}
        onSelect={nav.selectHost}
        onAdd={() => hostCrud.setDialog({ type: 'add' })}
        activeSection={nav.section}
        onSection={nav.selectSection}
        loading={hostsQuery.isPending}
        collapsed={nav.sidebarCollapsed}
        onToggleCollapse={() => nav.setSidebarCollapsed((current) => !current)}
      />
      <div className="main-shell">
        <AppTopbar
          selectedHost={selectedHost}
          section={nav.section}
          onShowAllHosts={nav.showAllHosts}
          onOpenPalette={() => nav.setPaletteOpen(true)}
        />
        <main
          id="main-content"
          tabIndex={-1}
          className={`main-content ${nav.overviewUnifiedMode ? 'main-content--unified' : ''} ${nav.section === 'terminal' ? 'main-content--terminal' : ''} ${nav.section === 'files' ? 'main-content--files' : ''}`}
        >
          <AppBanners
            navigationBlockedNotice={nav.navigationBlockedNotice}
            onDismissNavigationNotice={() => nav.setNavigationBlockedNotice(null)}
            auditWarningNotice={hostCrud.auditWarningNotice}
            onDismissAuditWarning={() => hostCrud.setAuditWarningNotice(null)}
            detachedBridgeNotice={detachedBridge.notice}
            onDismissDetachedBridgeNotice={detachedBridge.dismissNotice}
          />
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
              monitoringVisible={!nav.activeChromeFocus}
              systemInfoOpen={nav.systemInfoOpen}
              onToggleSystemInfo={() => nav.setSystemInfoOpen((current) => !current)}
              onEdit={() => hostCrud.setDialog({ type: 'edit', host: selectedHost })}
              onDelete={() => {
                hostCrud.setDeleteError(null);
                hostCrud.setDialog({ type: 'delete', host: selectedHost });
              }}
            />
          ) : !selectedHost ? (
            <HostList
              hosts={hosts}
              onSelect={nav.selectHost}
              onAdd={() => hostCrud.setDialog({ type: 'add' })}
            />
          ) : null}
          {[
            ...new Set([
              ...nav.workspaceHosts,
              ...(nav.overviewUnifiedMode && selectedHost ? [selectedHost.id] : []),
            ]),
          ].map((id) => {
            const host = hosts.find((candidate) => candidate.id === id);
            if (!host) return null;
            const isSelected = selectedHost?.id === id;
            const hostUnified = isSelected && nav.overviewUnifiedMode;
            const hostGuard = evaluateHostTransitionGuard(
              host.id,
              documents,
              nav.modalGuardByHost[host.id],
            );
            const hostVisible = Boolean(
              isSelected &&
                (nav.section === 'terminal' ||
                  nav.section === 'files' ||
                  hostUnified ||
                  hostGuard.active),
            );
            const hostLayout =
              nav.layoutByHost[host.id] ??
              createDefaultHostLayout(
                sectionPresetPanels(nav.section, globalLayoutPrefs.defaultPanels),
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
                chromeFocus={nav.activeChromeFocus && isSelected}
                sidebarCollapsed={nav.sidebarCollapsed}
                onCollapseSidebar={() => nav.setSidebarCollapsed(true)}
                hostSessionId={isSelected ? (selectedSession.data?.hostSessionId ?? null) : null}
                monitoringOpen={nav.terminalMonitoringOpen}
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
                onToggleMonitoring={() => nav.setTerminalMonitoringOpen((current) => !current)}
                onToggleChromeFocus={nav.toggleChromeFocus}
                onShowOverview={() => nav.selectSection('overview')}
                onUpdateLayout={nav.updateHostLayout}
                onPersistDefaultPanels={persistDefaultPanels}
                onCommitFractions={commitGlobalFractions}
                onEffectivePanelsChange={nav.handleHostEffectivePanelsChange}
                onModalGuardChange={nav.handleModalGuardChange}
                onRegisterNewTerminal={nav.registerHostTerminalHandler}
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
          {selectedHost && nav.section === 'services' && (
            <ServicesWorkspace key={selectedHost.id} host={selectedHost} />
          )}
          {selectedHost && nav.section === 'logs' && (
            <LogsWorkspace key={selectedHost.id} host={selectedHost} />
          )}
          {selectedHost && nav.section === 'containers' && (
            <ContainersWorkspace key={selectedHost.id} host={selectedHost} />
          )}
          {selectedHost && nav.section === 'network' && (
            <NetworkWorkspace key={selectedHost.id} host={selectedHost} />
          )}
          {selectedHost && nav.section === 'security' && (
            <SecurityWorkspace key={selectedHost.id} host={selectedHost} />
          )}
        </main>
        <AppFooter overviewUnifiedMode={nav.overviewUnifiedMode} section={nav.section} />
      </div>
      <AppDialogs
        paletteOpen={nav.paletteOpen}
        onClosePalette={() => nav.setPaletteOpen(false)}
        hosts={hosts}
        selectedHost={selectedHost}
        section={nav.section}
        sidebarCollapsed={nav.sidebarCollapsed}
        activeChromeFocus={nav.activeChromeFocus}
        overviewUnifiedMode={nav.overviewUnifiedMode}
        systemInfoOpen={nav.systemInfoOpen}
        terminalMonitoringOpen={nav.terminalMonitoringOpen}
        selectedHostLayout={nav.selectedHostLayout}
        effectivePanelsByHost={nav.effectivePanelsByHost}
        isSelectedConnected={isSelectedConnected}
        inIntegratedSection={nav.inIntegratedSection}
        onSelectHost={nav.selectHost}
        onSelectSection={nav.selectSection}
        onShowAllHosts={nav.showAllHosts}
        onAddHost={() => hostCrud.setDialog({ type: 'add' })}
        onToggleSidebar={() => nav.setSidebarCollapsed((current) => !current)}
        onToggleChromeFocus={nav.toggleChromeFocus}
        onToggleSystemInfo={() => nav.setSystemInfoOpen((current) => !current)}
        onToggleTerminalMonitoring={() => nav.setTerminalMonitoringOpen((current) => !current)}
        onToggleWorkspacePanel={nav.toggleSelectedHostPanel}
        onShowThreePane={nav.showSelectedHostThreePane}
        onToggleMaximizePane={nav.toggleSelectedHostMaximizePane}
        onRestoreSplit={nav.restoreSelectedHostSplit}
        onNewTerminal={
          selectedHost && nav.inIntegratedSection
            ? () => nav.triggerHostTerminal(selectedHost.id)
            : undefined
        }
        dialog={hostCrud.dialog}
        onCloseDialog={() => hostCrud.setDialog(null)}
        onSaveHost={hostCrud.saveHost}
        deleting={hostCrud.deleting}
        deleteError={hostCrud.deleteError}
        onDeleteHost={(host) => {
          void hostCrud.deleteHost(host);
        }}
        closePrompt={closeGuard.closePrompt}
        getProtectedWorkSnapshot={getProtectedWorkSnapshot}
        resolvingClose={closeGuard.resolvingClose}
        onCancelClose={() => {
          void closeGuard.handleCancelClose();
        }}
        onConfirmDiscardClose={() => {
          void closeGuard.handleConfirmDiscardClose();
        }}
      />
    </div>
  );
}
