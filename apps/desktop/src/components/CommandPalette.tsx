import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { Host } from '@ubgops/protocol';
import { Icon, type IconName } from './Icon';
import type { WorkspaceSection } from './HostSidebar';
import type { WorkspacePaneId, WorkspaceVisibility } from '../features/workspace/WorkspaceSplitLayout';

export type PaletteAction = {
  id: string;
  category: string;
  label: string;
  detail: string;
  icon: IconName;
  keywords?: string;
  disabled?: boolean;
  run: () => void;
};

export function CommandPalette({
  open,
  onClose,
  hosts,
  selectedHost,
  activeSection,
  sidebarCollapsed,
  terminalFocus,
  editorFocus = false,
  canEditorFocus: _canEditorFocus = false,
  unifiedConnected = false,
  systemInfoOpen = false,
  terminalMonitoringOpen = false,
  workspaceVisible,
  workspaceEffectiveVisible,
  maximizedPane = null,
  canNewTerminal = false,
  canToggleMonitoring = true,
  onSelectHost,
  onSelectSection,
  onShowAllHosts,
  onAddHost,
  onToggleSidebar,
  onToggleTerminalFocus,
  onToggleEditorFocus: _onToggleEditorFocus,
  onToggleSystemInfo,
  onToggleTerminalMonitoring,
  onToggleWorkspacePanel,
  onShowThreePane,
  onToggleMaximizePane,
  onRestoreSplit,
  onNewTerminal,
}: {
  open: boolean;
  onClose: () => void;
  hosts: Host[];
  selectedHost: Host | null;
  activeSection: WorkspaceSection;
  sidebarCollapsed: boolean;
  terminalFocus: boolean;
  editorFocus?: boolean;
  canEditorFocus?: boolean;
  unifiedConnected?: boolean;
  systemInfoOpen?: boolean;
  terminalMonitoringOpen?: boolean;
  workspaceVisible?: WorkspaceVisibility;
  workspaceEffectiveVisible?: WorkspaceVisibility;
  maximizedPane?: WorkspacePaneId | null;
  canNewTerminal?: boolean;
  canToggleMonitoring?: boolean;
  onSelectHost: (id: string | null) => void;
  onSelectSection: (section: WorkspaceSection) => void;
  onShowAllHosts?: () => void;
  onAddHost: () => void;
  onToggleSidebar: () => void;
  onToggleTerminalFocus: () => void;
  onToggleEditorFocus?: () => void;
  onToggleSystemInfo?: () => void;
  onToggleTerminalMonitoring?: () => void;
  onToggleWorkspacePanel?: (pane: WorkspacePaneId) => void;
  onShowThreePane?: () => void;
  onToggleMaximizePane?: (pane: WorkspacePaneId) => void;
  onRestoreSplit?: () => void;
  onNewTerminal?: () => void;
}) {
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const listboxId = useId();

  useEffect(() => {
    if (!open) return;
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    queueMicrotask(() => {
      setQuery('');
      setActiveIndex(0);
      inputRef.current?.focus();
    });
    return () => {
      const previous = previousFocusRef.current;
      previousFocusRef.current = null;
      if (previous && previous.isConnected) {
        previous.focus();
      }
    };
  }, [open]);

  const actions = useMemo<PaletteAction[]>(() => {
    const items: PaletteAction[] = [];

    const hostRequired = !selectedHost;
    const sections: Array<{
      id: WorkspaceSection;
      label: string;
      icon: IconName;
      disabled?: boolean;
    }> = [
      { id: 'overview', label: 'Go to Overview', icon: 'overview', disabled: false },
      { id: 'terminal', label: 'Go to Terminal', icon: 'terminal', disabled: hostRequired },
      { id: 'files', label: 'Go to Files (SFTP)', icon: 'files', disabled: hostRequired },
      { id: 'services', label: 'Go to Services', icon: 'services', disabled: hostRequired },
      { id: 'network', label: 'Go to Network', icon: 'network', disabled: hostRequired },
      { id: 'logs', label: 'Go to Logs', icon: 'logs', disabled: hostRequired },
      { id: 'containers', label: 'Go to Containers', icon: 'containers', disabled: hostRequired },
      { id: 'security', label: 'Go to Security', icon: 'security', disabled: hostRequired },
    ];

    for (const item of sections) {
      items.push({
        id: `section:${item.id}`,
        category: 'Workspace',
        label: item.label,
        detail: item.disabled
          ? 'Select a host first'
          : activeSection === item.id
            ? `Active · ${selectedHost?.displayName ?? 'All hosts'}`
            : selectedHost
              ? selectedHost.displayName
              : 'All hosts',
        icon: item.icon,
        keywords: `${item.id} section navigation`,
        disabled: item.disabled,
        run: () => onSelectSection(item.id),
      });
    }

    items.push({
      id: 'action:all-hosts',
      category: 'Navigation',
      label: 'Show all hosts inventory',
      detail: 'Clear host selection and open fleet table',
      icon: 'overview',
      keywords: 'all hosts workspace inventory list',
      run: () => {
        if (onShowAllHosts) {
          onShowAllHosts();
          return;
        }
        onSelectHost(null);
        onSelectSection('overview');
      },
    });

    items.push({
      id: 'action:add-host',
      category: 'Hosts',
      label: 'Add a host',
      detail: 'Open new SSH host profile dialog',
      icon: 'plus',
      keywords: 'new host profile ssh',
      run: onAddHost,
    });

    items.push({
      id: 'action:toggle-sidebar',
      category: 'View',
      label: sidebarCollapsed ? 'Expand hosts sidebar' : 'Collapse hosts sidebar',
      detail: 'Toggle the saved hosts drawer',
      icon: sidebarCollapsed ? 'expand' : 'collapse',
      keywords: 'sidebar drawer hosts toggle',
      run: onToggleSidebar,
    });

    const inIntegratedWorkspace = Boolean(
      selectedHost && (activeSection === 'terminal' || activeSection === 'files' || unifiedConnected),
    );

    if (inIntegratedWorkspace) {
      if (onShowThreePane) {
        items.push({
          id: 'action:workspace-3pane',
          category: 'Workspace Layout',
          label: 'Show 3-pane workspace',
          detail: 'Display Files, Editor, and Terminal simultaneously',
          icon: 'overview',
          keywords: '3-pane split layout files editor terminal workspace',
          run: onShowThreePane,
        });
      }
      if (onToggleWorkspacePanel && workspaceVisible) {
        const visibleCount =
          Number(workspaceVisible.files) +
          Number(workspaceVisible.editor) +
          Number(workspaceVisible.terminal);
        const describePaneToggle = (pane: WorkspacePaneId, paneLabel: string) => {
          const isMaximized = maximizedPane === pane;
          const isLastVisible =
            maximizedPane === null && visibleCount <= 1 && workspaceVisible[pane];
          const isShown = isMaximized || (maximizedPane === null && workspaceVisible[pane]);
          const isCollapsedNow =
            maximizedPane === null &&
            workspaceVisible[pane] &&
            workspaceEffectiveVisible !== undefined &&
            !workspaceEffectiveVisible[pane];
          return {
            label: isCollapsedNow
              ? `Hide ${paneLabel} panel (collapsed)`
              : isShown
                ? `Hide ${paneLabel} panel`
                : `Show ${paneLabel} panel`,
            detail: isMaximized
              ? `Currently maximized (${paneLabel})`
              : isLastVisible
                ? 'Cannot hide the only visible panel'
                : isCollapsedNow
                  ? `Requested, currently collapsed by narrow viewport — select to disable ${paneLabel}`
                  : `Toggle ${paneLabel} panel in workspace`,
            disabled: isMaximized || isLastVisible,
          };
        };
        const filesToggle = describePaneToggle('files', 'Files');
        const editorToggle = describePaneToggle('editor', 'Editor');
        const terminalToggle = describePaneToggle('terminal', 'Terminal');
        items.push(
          {
            id: 'action:toggle-files-panel',
            category: 'Workspace Layout',
            label: filesToggle.label,
            detail: filesToggle.detail,
            icon: 'files',
            keywords: 'files panel toggle split',
            disabled: filesToggle.disabled,
            run: () => onToggleWorkspacePanel('files'),
          },
          {
            id: 'action:toggle-editor-panel',
            category: 'Workspace Layout',
            label: editorToggle.label,
            detail: editorToggle.detail,
            icon: 'files',
            keywords: 'editor monaco panel toggle split',
            disabled: editorToggle.disabled,
            run: () => onToggleWorkspacePanel('editor'),
          },
          {
            id: 'action:toggle-terminal-panel',
            category: 'Workspace Layout',
            label: terminalToggle.label,
            detail: terminalToggle.detail,
            icon: 'terminal',
            keywords: 'terminal pty panel toggle split',
            disabled: terminalToggle.disabled,
            run: () => onToggleWorkspacePanel('terminal'),
          },
        );
      }
      if (maximizedPane && onRestoreSplit) {
        items.push({
          id: 'action:restore-split',
          category: 'Workspace Layout',
          label: 'Restore split layout',
          detail: `Exit maximized ${maximizedPane} panel`,
          icon: 'minimize',
          keywords: 'restore split unmaximize layout',
          run: onRestoreSplit,
        });
      } else if (onToggleMaximizePane) {
        items.push(
          {
            id: 'action:maximize-files',
            category: 'Workspace Layout',
            label: 'Maximize Files panel',
            detail: 'Expand Files panel across the workspace',
            icon: 'maximize',
            keywords: 'maximize files panel',
            run: () => onToggleMaximizePane('files'),
          },
          {
            id: 'action:maximize-editor',
            category: 'Workspace Layout',
            label: 'Maximize Editor panel',
            detail: 'Expand Monaco Editor panel across the workspace',
            icon: 'maximize',
            keywords: 'maximize editor monaco panel',
            run: () => onToggleMaximizePane('editor'),
          },
          {
            id: 'action:maximize-terminal',
            category: 'Workspace Layout',
            label: 'Maximize Terminal panel',
            detail: 'Expand Terminal panel across the workspace',
            icon: 'maximize',
            keywords: 'maximize terminal panel',
            run: () => onToggleMaximizePane('terminal'),
          },
        );
      }
      if (onNewTerminal) {
        items.push({
          id: 'action:new-terminal',
          category: 'Workspace Layout',
          label: 'New terminal',
          detail: canNewTerminal ? 'Open a new SSH terminal session' : 'Connect this host first',
          icon: 'plus',
          keywords: 'new terminal shell pty open',
          disabled: !canNewTerminal,
          run: onNewTerminal,
        });
      }
      items.push({
        id: 'action:workspace-focus',
        category: 'Workspace Layout',
        label: terminalFocus || editorFocus ? 'Exit focus mode' : 'Enter focus mode',
        detail:
          terminalFocus || editorFocus
            ? 'Restore sidebar and command chrome'
            : 'Hide sidebar and chrome to expand active workspace',
        icon: terminalFocus || editorFocus ? 'minimize' : 'maximize',
        keywords: 'focus maximize terminal editor fullscreen',
        run: onToggleTerminalFocus,
      });
    }

    if (selectedHost && (activeSection === 'terminal' || activeSection === 'files') && onToggleTerminalMonitoring) {
      items.push({
        id: 'action:terminal-monitoring',
        category: 'Monitoring',
        label: terminalMonitoringOpen ? 'Hide live monitoring' : 'Show live monitoring',
        detail: canToggleMonitoring
          ? 'Toggle the opt-in telemetry strip in workspace'
          : 'Unavailable while host is disconnected or focused',
        icon: 'activity',
        keywords: 'monitoring telemetry charts cpu memory disk network',
        disabled: !canToggleMonitoring,
        run: onToggleTerminalMonitoring,
      });
    }

    if (selectedHost && unifiedConnected && onToggleSystemInfo) {
      items.push({
        id: 'action:system-info',
        category: 'Host',
        label: systemInfoOpen ? 'Hide system info panel' : 'Show system info panel',
        detail: 'Inspect SSH trust fingerprint, capabilities, and OS snapshot',
        icon: 'overview',
        keywords: 'system info discovery fingerprint capabilities snapshot',
        run: onToggleSystemInfo,
      });
    }

    for (const host of hosts) {
      items.push({
        id: `host:${host.id}`,
        category: 'Hosts',
        label: host.displayName,
        detail: `${host.connection.username}@${host.connection.hostname}:${host.connection.port}`,
        icon: 'server',
        keywords: `${host.displayName} ${host.connection.hostname} ${host.connection.username}`,
        run: () => onSelectHost(host.id),
      });
    }

    return items;
  }, [
    activeSection,
    canNewTerminal,
    canToggleMonitoring,
    editorFocus,
    hosts,
    maximizedPane,
    onAddHost,
    onNewTerminal,
    onRestoreSplit,
    onSelectHost,
    onSelectSection,
    onShowAllHosts,
    onShowThreePane,
    onToggleMaximizePane,
    onToggleSidebar,
    onToggleSystemInfo,
    onToggleTerminalFocus,
    onToggleTerminalMonitoring,
    onToggleWorkspacePanel,
    selectedHost,
    sidebarCollapsed,
    systemInfoOpen,
    terminalFocus,
    terminalMonitoringOpen,
    unifiedConnected,
    workspaceEffectiveVisible,
    workspaceVisible,
  ]);

  const filtered = useMemo(() => {
    const term = query.trim().toLowerCase();
    if (!term) return actions;
    return actions.filter((action) =>
      [action.label, action.detail, action.category, action.keywords ?? ''].some((value) =>
        value.toLowerCase().includes(term),
      ),
    );
  }, [actions, query]);

  const safeActiveIndex = filtered.length ? Math.min(activeIndex, filtered.length - 1) : -1;

  function execute(action: PaletteAction | undefined) {
    if (!action || action.disabled) return;
    onClose();
    action.run();
  }

  function moveActive(delta: number) {
    if (!filtered.length) return;
    const base = safeActiveIndex < 0 ? 0 : safeActiveIndex;
    const next = (base + delta + filtered.length) % filtered.length;
    setActiveIndex(next);
  }

  if (!open) return null;

  const activeItem = safeActiveIndex >= 0 ? filtered[safeActiveIndex] : undefined;

  return (
    <div
      className="command-palette-backdrop"
      role="presentation"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="command-palette"
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            onClose();
          } else if (event.key === 'ArrowDown') {
            event.preventDefault();
            moveActive(1);
          } else if (event.key === 'ArrowUp') {
            event.preventDefault();
            moveActive(-1);
          } else if (event.key === 'Enter') {
            event.preventDefault();
            execute(activeItem);
          }
        }}
      >
        <div className="command-palette-input-row">
          <span className="command-palette-icon" aria-hidden="true">
            <Icon name="search" size={16} />
          </span>
          <input
            ref={inputRef}
            type="search"
            className="command-palette-input"
            aria-label="Filter commands and hosts"
            aria-controls={listboxId}
            aria-activedescendant={activeItem ? `palette-opt-${activeItem.id}` : undefined}
            placeholder="Type a host name, workspace, or UI action…"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setActiveIndex(0);
            }}
          />
          <button
            type="button"
            className="command-palette-esc"
            onClick={onClose}
            aria-label="Close command palette"
          >
            Esc
          </button>
        </div>

        <div id={listboxId} className="command-palette-list" role="listbox" aria-label="Actions">
          {filtered.length === 0 ? (
            <div className="command-palette-empty" role="status">
              No matching hosts or navigation actions.
            </div>
          ) : (
            filtered.map((item, index) => {
              const active = index === safeActiveIndex;
              return (
                <button
                  key={item.id}
                  id={`palette-opt-${item.id}`}
                  type="button"
                  role="option"
                  aria-selected={active}
                  disabled={item.disabled}
                  className={`command-palette-item ${active ? 'command-palette-item--active' : ''}`}
                  onMouseEnter={() => setActiveIndex(index)}
                  onClick={() => execute(item)}
                >
                  <span className="command-palette-item-icon">
                    <Icon name={item.icon} size={15} />
                  </span>
                  <span className="command-palette-item-text">
                    <span className="command-palette-item-label">{item.label}</span>
                    <span className="command-palette-item-detail">{item.detail}</span>
                  </span>
                  <span className="command-palette-item-category">{item.category}</span>
                </button>
              );
            })
          )}
        </div>

        <div className="command-palette-footer">
          <span>↑↓ Navigate</span>
          <span>Enter Open</span>
          <span>Esc Close</span>
          <span className="command-palette-safety">UI navigation only</span>
        </div>
      </div>
    </div>
  );
}
