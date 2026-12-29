import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import type { Host, TerminalSession } from '@ubgops/protocol';
import { Button, Notice, Spinner } from '@ubgops/ui';
import { applicationError, terminalApi } from '../../api/client';
import { useHostSession } from '../../api/queries';
import { ConnectionBadge } from '../../components/ConnectionBadge';
import { Icon } from '../../components/Icon';
import {
  loadWorkspaceFeaturePreferences,
  saveWorkspaceFeaturePreferences,
} from '../workspace/workspaceFeaturePreferences';
import type { TerminalCwdSignal } from './terminalCwd';
import { TerminalPane } from './TerminalPane';
import { mergeTerminalSession, type SessionUpdateSource } from './terminalFlow';

export type TerminalWorkspaceHandle = {
  openTerminal: (focusOnOpen?: boolean) => void;
  focusActiveTerminal?: () => void;
};

type SearchRequest = {
  text: string;
  direction: 'next' | 'previous';
  nonce: number;
};

function isTerminalSessionEnded(state: TerminalSession['state']): boolean {
  return state === 'closed' || state === 'failed' || state === 'disconnected';
}

function terminalEndedStatusLabel(state: TerminalSession['state']): string {
  if (state === 'failed') return 'Failed';
  if (state === 'disconnected') return 'Disconnected';
  return 'Closed';
}

export function TerminalWorkspace({
  host,
  visible,
  onShowOverview,
  combined = false,
  onToggleFiles,
  focused = false,
  onToggleFocus,
  embedded = false,
  hideHeading = false,
  monitoringOpen = false,
  onToggleMonitoring,
  discoveryHostname = null,
  syntaxHighlighting: controlledSyntaxHighlighting,
  onToggleSyntaxHighlighting: controlledOnToggleSyntaxHighlighting,
  onActiveWorkingDirectoryChange,
  actionsRef,
  onOpeningChange,
}: {
  host: Host;
  visible: boolean;
  onShowOverview: () => void;
  combined?: boolean;
  onToggleFiles?: () => void;
  focused?: boolean;
  onToggleFocus?: () => void;
  embedded?: boolean;
  hideHeading?: boolean;
  monitoringOpen?: boolean;
  onToggleMonitoring?: () => void;
  discoveryHostname?: string | null;
  syntaxHighlighting?: boolean;
  onToggleSyntaxHighlighting?: () => void;
  onActiveWorkingDirectoryChange?: (signal: TerminalCwdSignal | null) => void;
  actionsRef?: MutableRefObject<TerminalWorkspaceHandle | null>;
  onOpeningChange?: (opening: boolean) => void;
}) {
  const hostSession = useHostSession(host.id);
  const [sessions, setSessions] = useState<TerminalSession[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchText, setSearchText] = useState('');
  const [searchRequest, setSearchRequest] = useState<SearchRequest | null>(null);
  const [focusRequest, setFocusRequest] = useState<{ sessionId: string; nonce: number } | null>(null);
  const [autoCopySelection, setAutoCopySelection] = useState(true);
  const [rightClickPaste, setRightClickPaste] = useState(true);
  const [localSyntaxHighlighting, setLocalSyntaxHighlighting] = useState(
    () => loadWorkspaceFeaturePreferences().terminalSyntaxHighlighting,
  );
  const syntaxHighlighting = controlledSyntaxHighlighting ?? localSyntaxHighlighting;
  const handleToggleSyntaxHighlighting = useCallback(() => {
    if (controlledOnToggleSyntaxHighlighting) {
      controlledOnToggleSyntaxHighlighting();
      return;
    }
    setLocalSyntaxHighlighting((current) => {
      const next = !current;
      const existing = loadWorkspaceFeaturePreferences();
      saveWorkspaceFeaturePreferences({
        followTerminalFolder: existing.followTerminalFolder,
        terminalSyntaxHighlighting: next,
      });
      return next;
    });
  }, [controlledOnToggleSyntaxHighlighting]);
  const [menuRequest, setMenuRequest] = useState<{ sessionId: string; nonce: number } | null>(null);
  const [clearRequest, setClearRequest] = useState<{ sessionId: string; nonce: number } | null>(null);
  const [tabContextMenu, setTabContextMenu] = useState<{
    sessionId: string;
    x: number;
    y: number;
  } | null>(null);
  const workspaceRef = useRef<HTMLElement | null>(null);
  const tabButtonRefs = useRef(new Map<string, HTMLButtonElement | null>());
  const tabMenuRef = useRef<HTMLDivElement | null>(null);
  const mutationRevisions = useRef(new Map<string, number>());
  const cwdBySessionRef = useRef(new Map<string, TerminalCwdSignal>());
  const onActiveWorkingDirectoryChangeRef = useRef(onActiveWorkingDirectoryChange);
  const mountedRef = useRef(true);
  const activeIdRef = useRef(activeId);

  const allowedHostnames = useMemo(
    () =>
      [host.connection.hostname, discoveryHostname].filter(
        (value): value is string => typeof value === 'string' && value.trim().length > 0,
      ),
    [discoveryHostname, host.connection.hostname],
  );

  useLayoutEffect(() => {
    activeIdRef.current = activeId;
    onActiveWorkingDirectoryChangeRef.current = onActiveWorkingDirectoryChange;
  }, [activeId, onActiveWorkingDirectoryChange]);

  useEffect(() => {
    onActiveWorkingDirectoryChangeRef.current?.(
      activeId ? (cwdBySessionRef.current.get(activeId) ?? null) : null,
    );
  }, [activeId]);

  const handlePaneWorkingDirectoryChange = useCallback(
    (sessionId: string, signal: TerminalCwdSignal) => {
      cwdBySessionRef.current.set(sessionId, signal);
      if (sessionId === activeIdRef.current) {
        onActiveWorkingDirectoryChangeRef.current?.(signal);
      }
    },
    [],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const updateSession = useCallback((next: TerminalSession, source: SessionUpdateSource) => {
    setSessions((current) => {
      let changed = false;
      const updated = current.map((item) => {
        if (item.id !== next.id) return item;
        const merged = mergeTerminalSession(item, next, source);
        changed ||= merged !== item;
        return merged;
      });
      return changed ? updated : current;
    });
  }, []);
  const acceptPolledSession = useCallback(
    (next: TerminalSession) => updateSession(next, 'poll'),
    [updateSession],
  );
  const reportError = useCallback((message: string | null) => setError(message), []);

  useEffect(() => {
    let cancelled = false;
    async function refresh() {
      try {
        const next = await terminalApi.list(host.id);
        if (cancelled) return;
        setSessions(next);
        setActiveId((current) =>
          current && next.some((session) => session.id === current) ? current : (next[0]?.id ?? null),
        );
        setError(null);
      } catch (reason) {
        if (!cancelled) setError(applicationError(reason).message);
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    void refresh();
    return () => {
      cancelled = true;
    };
  }, [host.id]);

  const activeSession = useMemo(
    () => sessions.find((session) => session.id === activeId) ?? null,
    [activeId, sessions],
  );
  const connected = hostSession.data?.state === 'connected';

  const openTerminal = useCallback(async (focusOnOpen = true) => {
    if (!connected || opening) return;
    setOpening(true);
    setError(null);
    try {
      const terminal = await terminalApi.open(host.id, {
        columns: 100,
        rows: 30,
        pixelWidth: 0,
        pixelHeight: 0,
      });
      if (!mountedRef.current) return;
      setSessions((current) => [...current, terminal]);
      setActiveId(terminal.id);
      if (focusOnOpen) {
        setFocusRequest((prev) => ({
          sessionId: terminal.id,
          nonce: (prev?.nonce ?? 0) + 1,
        }));
      }
    } catch (reason) {
      if (mountedRef.current) {
        setError(applicationError(reason).message);
      }
    } finally {
      if (mountedRef.current) {
        setOpening(false);
      }
    }
  }, [connected, host.id, opening]);

  const focusActiveTerminal = useCallback(() => {
    const targetId = activeIdRef.current;
    if (!targetId) return;
    setFocusRequest((prev) => ({
      sessionId: targetId,
      nonce: (prev?.nonce ?? 0) + 1,
    }));
  }, []);

  useEffect(() => {
    if (!actionsRef) return;
    actionsRef.current = {
      openTerminal: (focusOnOpen = true) => void openTerminal(focusOnOpen),
      focusActiveTerminal,
    };
    return () => {
      if (actionsRef.current) actionsRef.current = null;
    };
  }, [actionsRef, focusActiveTerminal, openTerminal]);

  useEffect(() => {
    onOpeningChange?.(opening);
  }, [opening, onOpeningChange]);

  async function closeTerminal(session: TerminalSession) {
    mutationRevisions.current.set(session.id, (mutationRevisions.current.get(session.id) ?? 0) + 1);
    setError(null);
    setTabContextMenu((current) => (current?.sessionId === session.id ? null : current));
    try {
      await terminalApi.close(session);
      cwdBySessionRef.current.delete(session.id);
      setSessions((current) => {
        const remaining = current.filter((item) => item.id !== session.id);
        setActiveId((active) => (active === session.id ? (remaining[0]?.id ?? null) : active));
        return remaining;
      });
    } catch (reason) {
      setError(applicationError(reason).message);
    }
  }

  async function closeOtherTerminals(keepSession: TerminalSession) {
    setTabContextMenu(null);
    setActiveId(keepSession.id);
    const others = sessions.filter((item) => item.id !== keepSession.id);
    for (const other of others) {
      await closeTerminal(other);
    }
  }

  const tabMenuSession =
    visible && tabContextMenu
      ? (sessions.find((session) => session.id === tabContextMenu.sessionId) ?? null)
      : null;
  const tabMenuEnded = tabMenuSession ? isTerminalSessionEnded(tabMenuSession.state) : false;

  useEffect(() => {
    if (!tabMenuSession) return;
    let active = true;
    queueMicrotask(() => {
      if (!active) return;
      const firstItem = tabMenuRef.current?.querySelector<HTMLButtonElement>(
        '[role="menuitem"]:not(:disabled)',
      );
      firstItem?.focus();
    });
    const closeMenu = () => setTabContextMenu(null);
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      const targetTab = tabButtonRefs.current.get(tabMenuSession.id);
      setTabContextMenu(null);
      targetTab?.focus();
    };
    window.addEventListener('pointerdown', closeMenu);
    window.addEventListener('blur', closeMenu);
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      active = false;
      window.removeEventListener('pointerdown', closeMenu);
      window.removeEventListener('blur', closeMenu);
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [tabMenuSession]);

  async function commitRename(session: TerminalSession) {
    const revision = (mutationRevisions.current.get(session.id) ?? 0) + 1;
    mutationRevisions.current.set(session.id, revision);
    try {
      const renamed = await terminalApi.rename(session, renameValue);
      if (mutationRevisions.current.get(session.id) === revision) updateSession(renamed, 'rename');
      setRenamingId(null);
    } catch (reason) {
      setError(applicationError(reason).message);
    }
  }

  function search(direction: 'next' | 'previous') {
    if (!searchText) return;
    setSearchRequest((current) => ({ text: searchText, direction, nonce: (current?.nonce ?? 0) + 1 }));
  }

  function selectRelative(direction: -1 | 1) {
    if (!sessions.length) return;
    const current = Math.max(0, sessions.findIndex((session) => session.id === activeId));
    const next = (current + direction + sessions.length) % sessions.length;
    setActiveId(sessions[next]?.id ?? null);
  }

  const tabsList = (
    <div className="terminal-tabs" role="tablist" aria-label="Terminal sessions">
      {sessions.map((session) =>
        renamingId === session.id ? (
          <form
            key={session.id}
            className="terminal-rename"
            onSubmit={(event) => {
              event.preventDefault();
              void commitRename(session);
            }}
          >
            <label className="sr-only" htmlFor={`rename-${session.id}`}>
              Terminal name
            </label>
            <input
              id={`rename-${session.id}`}
              value={renameValue}
              maxLength={64}
              autoFocus
              onChange={(event) => setRenameValue(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape') setRenamingId(null);
              }}
              onBlur={() => setRenamingId(null)}
            />
          </form>
        ) : (
          <button
            key={session.id}
            ref={(element) => {
              if (element) tabButtonRefs.current.set(session.id, element);
              else tabButtonRefs.current.delete(session.id);
            }}
            role="tab"
            aria-selected={session.id === activeId}
            className={`terminal-tab ${session.id === activeId ? 'terminal-tab--active' : ''} ${isTerminalSessionEnded(session.state) ? `terminal-tab--ended terminal-tab--${session.state}` : ''}`}
            onClick={() => setActiveId(session.id)}
            onDoubleClick={() => {
              setRenameValue(session.label);
              setRenamingId(session.id);
            }}
            onContextMenu={(event) => {
              event.preventDefault();
              event.stopPropagation();
              const bounds = workspaceRef.current?.getBoundingClientRect();
              const relX = bounds ? event.clientX - bounds.left : event.clientX;
              const relY = bounds ? event.clientY - bounds.top : event.clientY;
              const maxW = bounds ? Math.max(8, bounds.width - 210) : relX;
              const maxH = bounds ? Math.max(8, bounds.height - 240) : relY;
              setTabContextMenu({
                sessionId: session.id,
                x: Math.min(Math.max(8, relX), maxW),
                y: Math.min(Math.max(8, relY), maxH),
              });
            }}
            onKeyDown={(event) => {
              if (event.key === 'ArrowLeft') selectRelative(-1);
              if (event.key === 'ArrowRight') selectRelative(1);
            }}
          >
            <span className={`terminal-state terminal-state--${session.state}`} aria-hidden="true" />
            <span className="terminal-tab-label">{session.label}</span>
            {isTerminalSessionEnded(session.state) && (
              <span className="terminal-tab-status">
                {terminalEndedStatusLabel(session.state)}
              </span>
            )}
          </button>
        ),
      )}
    </div>
  );

  const activeSessionControls = activeSession && (
    <div className="terminal-tab-actions">
      <button
        type="button"
        aria-label="Rename active terminal"
        title="Rename terminal"
        onClick={() => {
          setRenameValue(activeSession.label);
          setRenamingId(activeSession.id);
        }}
      >
        Rename
      </button>
      <button
        type="button"
        aria-label="Search terminal"
        title="Search (Ctrl+Shift+F)"
        onClick={() => setSearchOpen(true)}
      >
        Search
      </button>
      <button
        type="button"
        className="terminal-menu-trigger"
        aria-label="Terminal menu"
        title="Terminal menu (Shift+Right-Click)"
        onClick={() => {
          setMenuRequest((prev) => ({
            sessionId: activeSession.id,
            nonce: (prev?.nonce ?? 0) + 1,
          }));
        }}
      >
        <Icon name="moreVertical" size={14} />
      </button>
      <button
        type="button"
        aria-label="Close active terminal"
        title="Close terminal (Ctrl+Shift+W)"
        onClick={() => void closeTerminal(activeSession)}
      >
        Close
      </button>
    </div>
  );

  const workspaceActionButtons = (
    <div className="heading-actions terminal-workspace-actions">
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
      {onToggleFiles && (
        <Button aria-pressed={combined} onClick={onToggleFiles}>
          {combined ? 'Hide files panel' : 'Combine Terminal + Files'}
        </Button>
      )}
      {onToggleFocus && (
        <Button
          variant="ghost"
          aria-pressed={focused}
          title={focused ? 'Exit terminal focus mode' : 'Focus terminal workspace'}
          onClick={onToggleFocus}
        >
          <Icon name={focused ? 'minimize' : 'maximize'} size={14} />
          {focused ? 'Exit focus' : 'Focus'}
        </Button>
      )}
      {!embedded && (
        <Button variant="ghost" onClick={onShowOverview}>
          Overview
        </Button>
      )}
      <Button variant="primary" disabled={!connected || opening} onClick={() => void openTerminal()}>
        <Icon name="plus" size={14} />
        {opening ? 'Opening…' : 'New terminal'}
      </Button>
    </div>
  );

  return (
    <section
      ref={workspaceRef}
      className={`terminal-workspace ${embedded ? 'terminal-workspace--embedded' : ''} ${focused ? 'terminal-workspace--focused' : ''}`}
      aria-label={`${host.displayName} terminal workspace`}
    >
      {embedded ? (
        <div className="terminal-bar-unified">
          {focused && (
            <div className="terminal-focus-identity">
              <strong>{host.displayName}</strong>
              <ConnectionBadge state={hostSession.data?.state ?? 'disconnected'} />
            </div>
          )}
          <div className="terminal-bar-tabs-scroll">{tabsList}</div>
          <div className="terminal-bar-controls">
            {activeSessionControls}
            {workspaceActionButtons}
          </div>
        </div>
      ) : (
        <>
          {!hideHeading && (
            <header className="terminal-heading">
              <div className="terminal-heading-identity">
                <div className="eyebrow">REMOTE TERMINAL</div>
                <div className="terminal-title-line">
                  <h1>{host.displayName}</h1>
                  <ConnectionBadge state={hostSession.data?.state ?? 'disconnected'} />
                  <span className="terminal-endpoint mono">
                    {host.connection.username}@{host.connection.hostname}:{host.connection.port}
                  </span>
                </div>
              </div>
              {workspaceActionButtons}
            </header>
          )}

          <div className="terminal-tabs-row">
            {tabsList}
            {activeSessionControls}
          </div>
        </>
      )}

      {searchOpen && activeSession && (
        <form
          className="terminal-search"
          role="search"
          onSubmit={(event) => {
            event.preventDefault();
            search('next');
          }}
        >
          <label className="sr-only" htmlFor={`terminal-search-${host.id}`}>
            Search terminal scrollback
          </label>
          <input
            id={`terminal-search-${host.id}`}
            value={searchText}
            autoFocus
            placeholder="Search terminal output"
            onChange={(event) => {
              setSearchText(event.target.value);
              setSearchRequest({ text: event.target.value, direction: 'next', nonce: Date.now() });
            }}
            onKeyDown={(event) => {
              if (event.key === 'Escape') setSearchOpen(false);
            }}
          />
          <button type="button" onClick={() => search('previous')} aria-label="Previous match">
            Previous
          </button>
          <button type="submit" aria-label="Next match">
            Next
          </button>
          <button
            type="button"
            aria-label="Close search"
            onClick={() => {
              setSearchOpen(false);
              setSearchText('');
              setSearchRequest(null);
            }}
          >
            ×
          </button>
        </form>
      )}

      {error && (
        <Notice>
          <strong>Terminal request failed.</strong> {error}
        </Notice>
      )}
      {loading ? (
        <div className="terminal-empty">
          <Spinner label="Loading terminal workspace…" />
        </div>
      ) : sessions.length === 0 ? (
        <div className="terminal-empty">
          <span className="large-icon"><Icon name="terminal" size={28} /></span>
          <h2>{connected ? 'Open a remote shell' : 'Connect this host first'}</h2>
          <p>
            {connected
              ? 'Each tab is an independent SSH PTY. Terminal contents stay in memory and are never saved by UBGOps.'
              : 'Open Overview to verify and connect this host, then return here to start a terminal.'}
          </p>
          {connected ? (
            <Button variant="primary" onClick={() => void openTerminal()}>Open terminal</Button>
          ) : (
            <Button onClick={onShowOverview}>Open overview</Button>
          )}
        </div>
      ) : (
        <div className="terminal-stage">
          {sessions.map((session) => (
            <TerminalPane
              key={session.id}
              session={session}
              active={session.id === activeId}
              visible={visible}
              search={session.id === activeId ? searchRequest : null}
              focusRequestNonce={focusRequest && focusRequest.sessionId === session.id ? focusRequest.nonce : 0}
              autoCopySelection={autoCopySelection}
              rightClickPaste={rightClickPaste}
              syntaxHighlighting={syntaxHighlighting}
              allowedHostnames={allowedHostnames}
              menuRequestNonce={menuRequest && menuRequest.sessionId === session.id ? menuRequest.nonce : 0}
              clearRequestNonce={clearRequest && clearRequest.sessionId === session.id ? clearRequest.nonce : 0}
              onToggleAutoCopySelection={() => setAutoCopySelection((current) => !current)}
              onToggleRightClickPaste={() => setRightClickPaste((current) => !current)}
              onToggleSyntaxHighlighting={handleToggleSyntaxHighlighting}
              onWorkingDirectoryChange={handlePaneWorkingDirectoryChange}
              onSession={acceptPolledSession}
              onError={reportError}
              onOpenSearch={() => setSearchOpen(true)}
              onNew={() => void openTerminal(false)}
              onClose={() => void closeTerminal(session)}
            />
          ))}
        </div>
      )}
      {tabMenuSession && tabContextMenu && (
        <div
          ref={tabMenuRef}
          className="terminal-context-menu terminal-tab-context-menu"
          role="menu"
          aria-label={`Actions for ${tabMenuSession.label}`}
          style={{ left: tabContextMenu.x, top: tabContextMenu.y }}
          onPointerDown={(event) => event.stopPropagation()}
          onKeyDown={(event) => {
            const items = Array.from(
              tabMenuRef.current?.querySelectorAll<HTMLButtonElement>(
                '[role="menuitem"]:not(:disabled)',
              ) ?? [],
            );
            if (!items.length) return;
            const currentIndex = items.findIndex((item) => item === document.activeElement);
            if (event.key === 'ArrowDown') {
              event.preventDefault();
              items[(currentIndex + 1 + items.length) % items.length]?.focus();
            } else if (event.key === 'ArrowUp') {
              event.preventDefault();
              items[(currentIndex - 1 + items.length) % items.length]?.focus();
            } else if (event.key === 'Home') {
              event.preventDefault();
              items[0]?.focus();
            } else if (event.key === 'End') {
              event.preventDefault();
              items[items.length - 1]?.focus();
            }
          }}
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              const target = tabMenuSession;
              setTabContextMenu(null);
              setActiveId(target.id);
              setSearchOpen(true);
            }}
          >
            Search
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              const target = tabMenuSession;
              setTabContextMenu(null);
              setRenameValue(target.label);
              setRenamingId(target.id);
            }}
          >
            Rename
          </button>
          <button
            type="button"
            role="menuitem"
            disabled={tabMenuEnded}
            onClick={() => {
              const target = tabMenuSession;
              setTabContextMenu(null);
              setActiveId(target.id);
              setClearRequest((prev) => ({
                sessionId: target.id,
                nonce: (prev?.nonce ?? 0) + 1,
              }));
            }}
          >
            Clear buffer
          </button>
          <button
            type="button"
            role="menuitem"
            disabled={!connected || opening}
            onClick={() => {
              setTabContextMenu(null);
              void openTerminal(true);
            }}
          >
            New terminal
          </button>
          <div className="terminal-context-divider" role="separator" />
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              const target = tabMenuSession;
              setTabContextMenu(null);
              void closeTerminal(target);
            }}
          >
            Close
          </button>
          {sessions.length > 1 && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                const target = tabMenuSession;
                setTabContextMenu(null);
                void closeOtherTerminals(target);
              }}
            >
              Close other tabs
            </button>
          )}
        </div>
      )}
      <div className="terminal-shortcuts" aria-label="Terminal shortcut help">
        <span>Drag to copy</span>
        <span>Right-click paste</span>
        <span>Shift+Right-click menu</span>
        <span>Ctrl+Shift+C/V</span>
        <span>Ctrl+Shift+F Search</span>
        <span>Ctrl+Shift+T New</span>
        <span>Ctrl+Shift+W Close</span>
        <span>Ctrl+K Palette</span>
      </div>
    </section>
  );
}
