import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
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
import { HostForm } from './features/hosts/HostForm';
import { HostList } from './features/hosts/HostList';
import { HostOverview } from './features/overview/HostOverview';
import { LiveMonitoring } from './features/overview/LiveMonitoring';
import { TerminalWorkspace, type TerminalWorkspaceHandle } from './features/terminal/TerminalWorkspace';
import { FilesWorkspace } from './features/files/FilesWorkspace';
import type { ProtectedWorkSnapshot } from './features/editor/editorLifecycle';
import { ReadOnlyEditorProvider, useReadOnlyEditor } from './features/editor/ReadOnlyEditorRegistry';
import { ServicesWorkspace } from './features/services/ServicesWorkspace';
import { LogsWorkspace } from './features/logs/LogsWorkspace';
import { ContainersWorkspace } from './features/containers/ContainersWorkspace';
import { NetworkWorkspace } from './features/network/NetworkWorkspace';
import { CompactMonitorStrip } from './features/overview/CompactMonitorStrip';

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

const FILES_MIN_WIDTH = 280;
const TERMINAL_MIN_WIDTH = 400;
const SPLIT_HANDLE_WIDTH = 8;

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

// A host's two workspaces always occupy these same parent slots. Modes change
// visibility and presentation, never the owner or parent of a mounted pane.
function SshWorkspace({
  host,
  mode,
  terminalVisited,
  filesVisited,
  focused,
  editorFocused = false,
  viewerOpen = false,
  embedded = false,
  showCompactMonitor = false,
  monitoringOpen = false,
  monitoringSlot,
  onToggleMonitoring,
  onToggleFocus,
  onToggleEditorFocus,
  onExitEditorFocus,
  onViewerOpenChange,
  onTextEditorOpenChange,
  onShowOverview,
  onShowFiles,
}: {
  host: Host;
  mode: 'terminal' | 'files' | null;
  terminalVisited: boolean;
  filesVisited: boolean;
  focused: boolean;
  editorFocused?: boolean;
  viewerOpen?: boolean;
  embedded?: boolean;
  showCompactMonitor?: boolean;
  monitoringOpen?: boolean;
  monitoringSlot?: ReactNode;
  onToggleMonitoring?: () => void;
  onToggleFocus: () => void;
  onToggleEditorFocus?: () => void;
  onExitEditorFocus?: () => void;
  onViewerOpenChange?: (open: boolean) => void;
  onTextEditorOpenChange?: (open: boolean) => void;
  onShowOverview: () => void;
  onShowFiles: () => void;
}) {
  const editorRegistry = useReadOnlyEditor();
  const connection = useHostSession(host.id);
  useEffect(() => {
    const data = connection.data;
    if (!data || connection.isError || data.hostId !== host.id) return;
    editorRegistry.syncHostConnection({
      hostId: data.hostId,
      connected: data.state === 'connected',
      hostSessionId: data.hostSessionId,
      sftpSessionId: data.sftpChannel.sftpSessionId,
      sftpChannelState: data.sftpChannel.state,
      observationRevision: data.observationRevision,
      authoritative: true,
    });
  }, [connection.data, connection.isError, editorRegistry, host.id]);
  const [combined, setCombined] = useState(false);
  const [filesRequested, setFilesRequested] = useState(false);
  const [terminalOpening, setTerminalOpening] = useState(false);
  const [fraction, setFraction] = useState(0.33);
  const [width, setWidth] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const terminalActionsRef = useRef<TerminalWorkspaceHandle | null>(null);
  const drag = useRef<{
    pointer: number;
    element: HTMLElement;
    startX: number;
    startLeft: number;
  } | null>(null);
  const panelId = useId();
  const narrow = width < FILES_MIN_WIDTH + TERMINAL_MIN_WIDTH + SPLIT_HANDLE_WIDTH;
  const split = mode === 'terminal' && combined && !narrow;
  const filesVisible = mode === 'files' || split;
  const maximum = Math.max(FILES_MIN_WIDTH, width - TERMINAL_MIN_WIDTH - SPLIT_HANDLE_WIDTH);
  const left = Math.min(
    maximum,
    Math.max(FILES_MIN_WIDTH, (width - SPLIT_HANDLE_WIDTH) * fraction),
  );

  const stopDrag = useCallback(() => {
    const current = drag.current;
    drag.current = null;
    if (current?.element.hasPointerCapture(current.pointer)) {
      current.element.releasePointerCapture(current.pointer);
    }
  }, []);

  useLayoutEffect(() => {
    const element = root.current;
    if (!element) return;
    const measure = () => setWidth(element.getBoundingClientRect().width);
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    measure();
    return () => observer.disconnect();
  }, []);
  useEffect(() => stopDrag, [split, stopDrag]);

  function resize(next: number) {
    if (!split) return;
    setFraction(Math.min(maximum, Math.max(FILES_MIN_WIDTH, next)) / (width - SPLIT_HANDLE_WIDTH));
  }

  const connected = connection.data?.state === 'connected';
  const toggleFiles = () => {
    setFilesRequested(true);
    setCombined((current) => !current);
  };

  return (
    <div className="ssh-host-root" hidden={mode === null}>
      {mode === 'terminal' && !embedded && (
        <header className="terminal-heading" aria-label={`${host.displayName} terminal toolbar`}>
          <div className="terminal-heading-identity">
            <div className="eyebrow">REMOTE TERMINAL</div>
            <div className="terminal-title-line">
              <h1>{host.displayName}</h1>
              <ConnectionBadge state={connection.data?.state ?? 'disconnected'} />
              <span className="terminal-endpoint mono">
                {host.connection.username}@{host.connection.hostname}:{host.connection.port}
              </span>
            </div>
          </div>
          <div className="heading-actions terminal-workspace-actions">
            {onToggleMonitoring && (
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
            <Button aria-pressed={combined} onClick={toggleFiles}>
              {combined ? 'Hide files panel' : 'Combine Terminal + Files'}
            </Button>
            <Button
              variant="ghost"
              aria-pressed={focused}
              title={focused ? 'Exit terminal focus mode' : 'Focus terminal workspace'}
              onClick={onToggleFocus}
            >
              <Icon name={focused ? 'minimize' : 'maximize'} size={14} />
              {focused ? 'Exit focus' : 'Focus'}
            </Button>
            <Button variant="ghost" onClick={onShowOverview}>
              Overview
            </Button>
            <Button
              variant="primary"
              disabled={!connected || terminalOpening}
              onClick={() => terminalActionsRef.current?.openTerminal()}
            >
              <Icon name="plus" size={14} />
              {terminalOpening ? 'Opening…' : 'New terminal'}
            </Button>
          </div>
        </header>
      )}
      {monitoringSlot}
      <div
        ref={root}
        className={`ssh-layout ${split ? 'ssh-layout--split' : ''}`}
        style={
          split
            ? { gridTemplateColumns: `${left}px ${SPLIT_HANDLE_WIDTH}px minmax(0, 1fr)` }
            : undefined
        }
      >
        <div id={`${panelId}-files`} className="ssh-files-slot" hidden={!filesVisible}>
          {(filesVisited || filesRequested) && (
            <FilesWorkspace
              host={host}
              visible={filesVisible}
              presentation={mode === 'files' ? 'full' : 'compact'}
              viewerOpen={viewerOpen}
              editorFocused={mode === 'files' && editorFocused}
              onViewerOpenChange={onViewerOpenChange}
              onTextEditorOpenChange={onTextEditorOpenChange}
              onToggleEditorFocus={onToggleEditorFocus}
              onExitEditorFocus={onExitEditorFocus}
              onShowFull={onShowFiles}
              onShowOverview={onShowOverview}
            />
          )}
        </div>
        <div
          className="ssh-separator"
          hidden={!split}
          role="separator"
          aria-label="Resize files panel"
          aria-orientation="vertical"
          aria-controls={`${panelId}-files ${panelId}-terminal`}
          aria-valuemin={FILES_MIN_WIDTH}
          aria-valuemax={Math.round(maximum)}
          aria-valuenow={Math.round(left)}
          aria-valuetext={`${Math.round(left)} pixels for files`}
          tabIndex={split ? 0 : -1}
          onKeyDown={(event) => {
            const next =
              event.key === 'ArrowLeft'
                ? left - 16
                : event.key === 'ArrowRight'
                  ? left + 16
                  : event.key === 'Home'
                    ? FILES_MIN_WIDTH
                    : event.key === 'End'
                      ? maximum
                      : null;
            if (next !== null) {
              event.preventDefault();
              resize(next);
            }
          }}
          onPointerDown={(event) => {
            if (!split || event.button !== 0) return;
            event.preventDefault();
            event.currentTarget.focus();
            event.currentTarget.setPointerCapture(event.pointerId);
            drag.current = {
              pointer: event.pointerId,
              element: event.currentTarget,
              startX: event.clientX,
              startLeft: left,
            };
          }}
          onPointerMove={(event) => {
            if (drag.current?.pointer === event.pointerId) {
              resize(drag.current.startLeft + event.clientX - drag.current.startX);
            }
          }}
          onPointerUp={stopDrag}
          onPointerCancel={stopDrag}
          onLostPointerCapture={stopDrag}
        />
        <div id={`${panelId}-terminal`} className="ssh-terminal-slot" hidden={mode !== 'terminal'}>
          {terminalVisited && (
            <TerminalWorkspace
              host={host}
              visible={mode === 'terminal'}
              onShowOverview={onShowOverview}
              combined={combined}
              focused={focused}
              embedded={embedded}
              hideHeading={!embedded}
              monitoringOpen={monitoringOpen}
              onToggleMonitoring={onToggleMonitoring}
              onToggleFocus={onToggleFocus}
              onToggleFiles={toggleFiles}
              actionsRef={terminalActionsRef}
              onOpeningChange={setTerminalOpening}
            />
          )}
        </div>
      </div>
      {mode === 'terminal' && combined && narrow && (
        <div className="ssh-collapsed-files" role="status">
          Files panel collapsed to keep the terminal usable.{' '}
          <Button onClick={onShowFiles}>Open full Files view</Button>
        </div>
      )}
      <CompactMonitorStrip
        hostId={host.id}
        hostSessionId={connection.data?.hostSessionId ?? null}
        connected={connection.data?.state === 'connected'}
        visible={showCompactMonitor && mode === 'terminal' && combined}
      />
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
  const [terminalHosts, setTerminalHosts] = useState<string[]>(() =>
    initialSection === 'terminal' && hostId ? [hostId] : [],
  );
  const [fileHosts, setFileHosts] = useState<string[]>([]);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [terminalFocus, setTerminalFocus] = useState(false);
  const [editorFocus, setEditorFocus] = useState(false);
  const [viewerOpenByHost, setViewerOpenByHost] = useState<Record<string, boolean>>({});
  const [textEditorOpenByHost, setTextEditorOpenByHost] = useState<Record<string, boolean>>({});
  const [systemInfoOpen, setSystemInfoOpen] = useState(false);
  const [terminalMonitoringOpen, setTerminalMonitoringOpen] = useState(initialTerminalMonitoring);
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
  const isSelectedConnected = Boolean(selectedHost && selectedSession.data?.state === 'connected');
  const overviewUnifiedMode = Boolean(
    selectedHost && isSelectedConnected && section === 'overview',
  );
  const selectedHostHasReadOnlyTabs = Boolean(
    selectedHost && documents.some((doc) => doc.hostId === selectedHost.id),
  );
  const canEditorFocus = Boolean(
    selectedHost &&
      section === 'files' &&
      viewerOpenByHost[selectedHost.id] &&
      selectedHostHasReadOnlyTabs &&
      !textEditorOpenByHost[selectedHost.id],
  );
  const activeEditorFocus = Boolean(editorFocus && canEditorFocus);
  const activeTerminalFocus = Boolean(
    !activeEditorFocus && terminalFocus && selectedHost && (section === 'terminal' || overviewUnifiedMode),
  );
  const terminalViewportLocked = Boolean(
    selectedHost && (section === 'terminal' || section === 'files' || overviewUnifiedMode),
  );

  const toggleTerminalFocus = useCallback(() => {
    setTerminalFocus((current) => {
      const next = !current;
      if (next) setEditorFocus(false);
      return next;
    });
  }, []);

  const toggleEditorFocus = useCallback(() => {
    setEditorFocus((current) => {
      if (current) return false;
      if (!canEditorFocus) return false;
      setTerminalFocus(false);
      return true;
    });
  }, [canEditorFocus]);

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
      if (!latestSnapshot.hasAnyProtectedWork) {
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
        error: null,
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

  function visitTerminal(host: Host) {
    setTerminalHosts((current) => (current.includes(host.id) ? current : [...current, host.id]));
  }

  function selectHost(id: string | null) {
    if (overviewUnifiedMode && selectedHost) visitTerminal(selectedHost);
    select(id);
    setSystemInfoOpen(false);
    setEditorFocus(false);
    const host = hosts.find((candidate) => candidate.id === id);
    if (!host) {
      setTerminalFocus(false);
      setTerminalMonitoringOpen(false);
    }
    if (host && section === 'terminal') visitTerminal(host);
    if (host && section === 'files') {
      setFileHosts((current) => (current.includes(host.id) ? current : [...current, host.id]));
    }
  }

  function selectSection(next: WorkspaceSection) {
    if (overviewUnifiedMode && selectedHost) visitTerminal(selectedHost);
    setSection(next);
    if (next !== 'overview') setSystemInfoOpen(false);
    if (next !== 'files') setEditorFocus(false);
    if (next !== 'terminal' && !(next === 'overview' && isSelectedConnected)) {
      setTerminalFocus(false);
    }
    if (next === 'terminal' && selectedHost) visitTerminal(selectedHost);
    if (next === 'files' && selectedHost) {
      setFileHosts((current) =>
        current.includes(selectedHost.id) ? current : [...current, selectedHost.id],
      );
    }
  }

  // Do not move this into useMutation: its cache retains mutation variables, including secrets.
  async function saveHost(input: HostInput, credential: CredentialInput | null) {
    const saved = await hostApi.save(input, credential);
    registerHost(saved.id);
    await queryClient.invalidateQueries({ queryKey: hostKeys.all });
    await queryClient.invalidateQueries({ queryKey: hostKeys.session(saved.id) });
    select(saved.id);
    if (section === 'terminal') visitTerminal(saved);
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
      await hostApi.delete(host.id);
      purgeHost(host.id);
      if (hostId === host.id) {
        setEditorFocus(false);
      }
      setViewerOpenByHost((current) => {
        if (!(host.id in current)) return current;
        const next = { ...current };
        delete next[host.id];
        return next;
      });
      setTextEditorOpenByHost((current) => {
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
  const terminalMonitoringVisible = Boolean(
    selectedHost &&
      isSelectedConnected &&
      section === 'terminal' &&
      terminalMonitoringOpen &&
      !activeTerminalFocus,
  );

  return (
    <div
      className={`app-shell ${terminalViewportLocked ? 'app-shell--viewport-locked' : ''} ${activeTerminalFocus ? 'app-shell--terminal-focus' : ''} ${activeEditorFocus ? 'app-shell--editor-focus' : ''}`}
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
              onClick={() => {
                selectHost(null);
                selectSection('overview');
              }}
            >
              Workspace
            </button>
            <span className="breadcrumb-sep">/</span>
            <span className="breadcrumb-host">{selectedHost?.displayName ?? 'Overview'}</span>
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
              monitoringVisible={!activeTerminalFocus}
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
              ...terminalHosts,
              ...fileHosts,
              ...(overviewUnifiedMode && selectedHost ? [selectedHost.id] : []),
            ]),
          ].map((id) => {
            const host = hosts.find((candidate) => candidate.id === id);
            if (!host) return null;
            const isSelected = selectedHost?.id === id;
            const hostUnified = isSelected && overviewUnifiedMode;
            const mode: 'terminal' | 'files' | null = isSelected
              ? section === 'files'
                ? 'files'
                : section === 'terminal' || hostUnified
                  ? 'terminal'
                  : null
              : null;
            const showMonitoringHere = isSelected && terminalMonitoringVisible && mode === 'terminal';
            return (
              <SshWorkspace
                key={host.id}
                host={host}
                mode={mode}
                terminalVisited={terminalHosts.includes(id) || hostUnified}
                filesVisited={fileHosts.includes(id)}
                focused={activeTerminalFocus && isSelected}
                editorFocused={activeEditorFocus && isSelected}
                viewerOpen={Boolean(viewerOpenByHost[host.id])}
                embedded={hostUnified}
                showCompactMonitor={false}
                monitoringOpen={terminalMonitoringOpen}
                monitoringSlot={
                  showMonitoringHere ? (
                    <LiveMonitoring
                      key={`term-mon:${host.id}`}
                      hostId={host.id}
                      hostSessionId={selectedSession.data?.hostSessionId ?? null}
                      connected
                      visible
                      compact
                    />
                  ) : null
                }
                onToggleMonitoring={() => setTerminalMonitoringOpen((current) => !current)}
                onToggleFocus={toggleTerminalFocus}
                onToggleEditorFocus={toggleEditorFocus}
                onExitEditorFocus={() => setEditorFocus(false)}
                onViewerOpenChange={(open) =>
                  setViewerOpenByHost((current) =>
                    Boolean(current[host.id]) === open ? current : { ...current, [host.id]: open },
                  )
                }
                onTextEditorOpenChange={(open) =>
                  setTextEditorOpenByHost((current) =>
                    Boolean(current[host.id]) === open ? current : { ...current, [host.id]: open },
                  )
                }
                onShowOverview={() => selectSection('overview')}
                onShowFiles={() => selectSection('files')}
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
        terminalFocus={activeTerminalFocus}
        editorFocus={activeEditorFocus}
        canEditorFocus={canEditorFocus}
        unifiedConnected={overviewUnifiedMode}
        systemInfoOpen={systemInfoOpen}
        terminalMonitoringOpen={terminalMonitoringOpen}
        onSelectHost={selectHost}
        onSelectSection={selectSection}
        onAddHost={() => setDialog({ type: 'add' })}
        onToggleSidebar={() => setSidebarCollapsed((current) => !current)}
        onToggleTerminalFocus={toggleTerminalFocus}
        onToggleEditorFocus={toggleEditorFocus}
        onToggleSystemInfo={() => setSystemInfoOpen((current) => !current)}
        onToggleTerminalMonitoring={() => setTerminalMonitoringOpen((current) => !current)}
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
