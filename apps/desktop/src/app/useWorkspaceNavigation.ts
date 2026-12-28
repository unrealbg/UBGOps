import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Host } from '@ubgops/protocol';
import type { WorkspaceSection } from '../components/HostSidebar';
import type { ReadOnlyDocumentTab } from '../features/editor/editorRegistryTypes';
import type {
  WorkspacePaneId,
  WorkspaceVisibility,
} from '../features/workspace/WorkspaceSplitLayout';
import type { PersistedWorkspaceLayoutPreferences } from '../features/workspace/workspaceLayoutPersistence';
import {
  admitHostSwitchTransition,
  admitSectionTransition,
  evaluateHostTransitionGuard,
  type HostLocalGuardState,
} from '../features/workspace/workspaceTransitionAdmission';
import {
  createDefaultHostLayout,
  sectionPresetPanels,
  type WorkspaceHostLayoutState,
} from './appWorkspaceTypes';
import {
  performRestoreSelectedHostSplit,
  performShowSelectedHostThreePane,
  performToggleSelectedHostMaximizePane,
  performToggleSelectedHostPanel,
} from './workspaceLayoutActions';

export function useWorkspaceNavigation({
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
}: {
  initialSection: WorkspaceSection;
  initialTerminalMonitoring: boolean;
  hosts: Host[];
  hostId: string | null;
  selectedHost: Host | null;
  isSelectedConnected: boolean;
  documents: readonly ReadOnlyDocumentTab[];
  globalLayoutPrefs: PersistedWorkspaceLayoutPreferences;
  getLatestLayoutPrefs: () => PersistedWorkspaceLayoutPreferences;
  persistDefaultPanels: (panels: WorkspaceVisibility) => void;
  select: (id: string | null) => void;
}) {
  const [section, setSection] = useState<WorkspaceSection>(initialSection);
  const [workspaceHosts, setWorkspaceHosts] = useState<string[]>(() =>
    (initialSection === 'terminal' || initialSection === 'files') && hostId ? [hostId] : [],
  );
  const [layoutByHost, setLayoutByHost] = useState<Record<string, WorkspaceHostLayoutState>>(() =>
    (initialSection === 'terminal' || initialSection === 'files') && hostId
      ? {
          [hostId]: createDefaultHostLayout(
            sectionPresetPanels(initialSection, globalLayoutPrefs.defaultPanels),
            globalLayoutPrefs,
          ),
        }
      : {},
  );
  const [effectivePanelsByHost, setEffectivePanelsByHost] = useState<
    Record<string, WorkspaceVisibility>
  >({});
  const [modalGuardByHost, setModalGuardByHost] = useState<Record<string, HostLocalGuardState>>(
    {},
  );
  const modalGuardByHostRef = useRef<Record<string, HostLocalGuardState>>({});
  const documentsRef = useRef(documents);
  const terminalHandlersByHostRef = useRef<Record<string, () => void>>({});

  const [navigationBlockedNotice, setNavigationBlockedNotice] = useState<string | null>(null);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [chromeFocus, setChromeFocus] = useState(false);
  const [systemInfoOpen, setSystemInfoOpen] = useState(false);
  const [terminalMonitoringOpen, setTerminalMonitoringOpen] = useState(initialTerminalMonitoring);

  useLayoutEffect(() => {
    documentsRef.current = documents;
  }, [documents]);

  const overviewUnifiedMode = Boolean(
    selectedHost && isSelectedConnected && section === 'overview',
  );

  useEffect(() => {
    if (!overviewUnifiedMode || !selectedHost) return;
    const targetHostId = selectedHost.id;
    let active = true;
    void Promise.resolve().then(() => {
      if (!active) return;
      setWorkspaceHosts((current) =>
        current.includes(targetHostId) ? current : [...current, targetHostId],
      );
    });
    return () => {
      active = false;
    };
  }, [overviewUnifiedMode, selectedHost]);

  const inIntegratedSection = Boolean(
    selectedHost && (section === 'terminal' || section === 'files' || overviewUnifiedMode),
  );
  const activeChromeFocus = Boolean(chromeFocus && inIntegratedSection);

  const selectedHostLayout: WorkspaceHostLayoutState | null = selectedHost
    ? (layoutByHost[selectedHost.id] ??
        createDefaultHostLayout(
          sectionPresetPanels(section, globalLayoutPrefs.defaultPanels),
          globalLayoutPrefs,
        ))
    : null;

  const getLiveHostGuard = useCallback(
    (targetHostId: string | null | undefined) =>
      evaluateHostTransitionGuard(
        targetHostId,
        documentsRef.current,
        targetHostId ? modalGuardByHostRef.current[targetHostId] : undefined,
      ),
    [],
  );

  const selectedModalGuard = evaluateHostTransitionGuard(
    selectedHost?.id,
    documents,
    selectedHost ? modalGuardByHost[selectedHost.id] : undefined,
  );

  useEffect(() => {
    if (!selectedModalGuard.active && navigationBlockedNotice !== null) {
      let active = true;
      void Promise.resolve().then(() => {
        if (active) setNavigationBlockedNotice(null);
      });
      return () => {
        active = false;
      };
    }
  }, [navigationBlockedNotice, selectedModalGuard.active]);

  const handleHostEffectivePanelsChange = useCallback(
    (targetHostId: string, next: WorkspaceVisibility) => {
      setEffectivePanelsByHost((current) => {
        const prev = current[targetHostId];
        if (
          prev &&
          prev.files === next.files &&
          prev.editor === next.editor &&
          prev.terminal === next.terminal
        ) {
          return current;
        }
        return { ...current, [targetHostId]: next };
      });
    },
    [],
  );

  const updateHostLayout = useCallback(
    (
      targetHostId: string,
      updater: (current: WorkspaceHostLayoutState) => WorkspaceHostLayoutState,
      fallbackPanels?: WorkspaceVisibility,
    ) => {
      setLayoutByHost((current) => {
        const prefs = getLatestLayoutPrefs();
        const existing =
          current[targetHostId] ??
          createDefaultHostLayout(fallbackPanels ?? prefs.defaultPanels, prefs);
        const next = updater(existing);
        if (next === existing) return current;
        return { ...current, [targetHostId]: next };
      });
    },
    [getLatestLayoutPrefs],
  );

  const handleModalGuardChange = useCallback(
    (targetHostId: string, guard: HostLocalGuardState) => {
      const prevRef = modalGuardByHostRef.current[targetHostId];
      if (!guard.editorConfirmOpen && !guard.filesGuardActive) {
        if (prevRef) {
          const nextRef = { ...modalGuardByHostRef.current };
          delete nextRef[targetHostId];
          modalGuardByHostRef.current = nextRef;
        }
      } else {
        modalGuardByHostRef.current = { ...modalGuardByHostRef.current, [targetHostId]: guard };
      }

      setModalGuardByHost((current) => {
        const prev = current[targetHostId];
        if (
          prev &&
          prev.editorConfirmOpen === guard.editorConfirmOpen &&
          prev.filesGuardActive === guard.filesGuardActive
        ) {
          return current;
        }
        if (!guard.editorConfirmOpen && !guard.filesGuardActive) {
          if (!prev) return current;
          const next = { ...current };
          delete next[targetHostId];
          return next;
        }
        return { ...current, [targetHostId]: guard };
      });
    },
    [],
  );

  const registerHostTerminalHandler = useCallback(
    (targetHostId: string, handler: (() => void) | null) => {
      if (handler) {
        terminalHandlersByHostRef.current[targetHostId] = handler;
      } else {
        delete terminalHandlersByHostRef.current[targetHostId];
      }
    },
    [],
  );

  const triggerHostTerminal = useCallback((targetHostId: string) => {
    terminalHandlersByHostRef.current[targetHostId]?.();
  }, []);

  const toggleChromeFocus = useCallback(() => {
    setChromeFocus((current) => !current);
  }, []);

  const togglePalette = useCallback(() => {
    setPaletteOpen((current) => !current);
  }, []);

  const visitWorkspace = useCallback(
    (targetHostId: string, presetSection: WorkspaceSection) => {
      setWorkspaceHosts((current) =>
        current.includes(targetHostId) ? current : [...current, targetHostId],
      );
      setLayoutByHost((current) => {
        if (current[targetHostId]) return current;
        const prefs = getLatestLayoutPrefs();
        return {
          ...current,
          [targetHostId]: createDefaultHostLayout(
            sectionPresetPanels(presetSection, prefs.defaultPanels),
            prefs,
          ),
        };
      });
    },
    [getLatestLayoutPrefs],
  );

  const applySectionPreset = useCallback(
    (targetHostId: string, nextSection: WorkspaceSection) => {
      if (nextSection !== 'terminal' && nextSection !== 'files' && nextSection !== 'overview') {
        return;
      }
      const preset = sectionPresetPanels(nextSection, getLatestLayoutPrefs().defaultPanels);
      setWorkspaceHosts((current) =>
        current.includes(targetHostId) ? current : [...current, targetHostId],
      );
      updateHostLayout(
        targetHostId,
        (current) => ({
          ...current,
          requestedPanels: preset,
          maximizedPane: null,
          filesVisited: current.filesVisited || preset.files,
          terminalVisited: current.terminalVisited || preset.terminal,
        }),
        preset,
      );
    },
    [getLatestLayoutPrefs, updateHostLayout],
  );

  function selectHost(id: string | null): boolean {
    if (selectedHost && id !== selectedHost.id) {
      const admission = admitHostSwitchTransition(
        getLiveHostGuard(selectedHost.id),
        selectedHost.id,
        id,
      );
      if (!admission.allowed) {
        setNavigationBlockedNotice(admission.reason);
        return false;
      }
    }
    setNavigationBlockedNotice(null);
    if (overviewUnifiedMode && selectedHost) visitWorkspace(selectedHost.id, 'overview');
    select(id);
    setSystemInfoOpen(false);
    const host = hosts.find((candidate) => candidate.id === id);
    if (!host) {
      setChromeFocus(false);
      setTerminalMonitoringOpen(false);
      return true;
    }
    if (section === 'terminal' || section === 'files') {
      visitWorkspace(host.id, section);
    }
    return true;
  }

  function selectSection(next: WorkspaceSection) {
    if (selectedHost) {
      const targetPreset = sectionPresetPanels(next, getLatestLayoutPrefs().defaultPanels);
      const admission = admitSectionTransition(
        getLiveHostGuard(selectedHost.id),
        section,
        next,
        targetPreset,
      );
      if (!admission.allowed) {
        setNavigationBlockedNotice(admission.reason);
        return;
      }
    }
    setNavigationBlockedNotice(null);
    if (overviewUnifiedMode && selectedHost) visitWorkspace(selectedHost.id, 'overview');
    setSection(next);
    if (next !== 'overview') setSystemInfoOpen(false);
    if (next !== 'terminal' && next !== 'files' && !(next === 'overview' && isSelectedConnected)) {
      setChromeFocus(false);
    }
    if (selectedHost && (next === 'terminal' || next === 'files')) {
      applySectionPreset(selectedHost.id, next);
    } else if (selectedHost && next === 'overview' && isSelectedConnected) {
      applySectionPreset(selectedHost.id, 'overview');
    }
  }

  function showAllHosts() {
    if (selectHost(null)) {
      selectSection('overview');
    }
  }

  const layoutActionCtx = {
    selectedHost,
    section,
    layoutByHost,
    getLatestLayoutPrefs,
    getLiveHostGuard,
    persistDefaultPanels,
    updateHostLayout,
    setNavigationBlockedNotice,
  };

  const cleanupDeletedHostState = useCallback((deletedHostId: string) => {
    setWorkspaceHosts((current) => current.filter((id) => id !== deletedHostId));
    setLayoutByHost((current) => {
      if (!(deletedHostId in current)) return current;
      const next = { ...current };
      delete next[deletedHostId];
      return next;
    });
    setEffectivePanelsByHost((current) => {
      if (!(deletedHostId in current)) return current;
      const next = { ...current };
      delete next[deletedHostId];
      return next;
    });
    if (deletedHostId in modalGuardByHostRef.current) {
      const nextRef = { ...modalGuardByHostRef.current };
      delete nextRef[deletedHostId];
      modalGuardByHostRef.current = nextRef;
    }
    setModalGuardByHost((current) => {
      if (!(deletedHostId in current)) return current;
      const next = { ...current };
      delete next[deletedHostId];
      return next;
    });
  }, []);

  return {
    section,
    workspaceHosts,
    layoutByHost,
    effectivePanelsByHost,
    modalGuardByHost,
    navigationBlockedNotice,
    setNavigationBlockedNotice,
    sidebarCollapsed,
    setSidebarCollapsed,
    paletteOpen,
    setPaletteOpen,
    togglePalette,
    chromeFocus,
    setChromeFocus,
    activeChromeFocus,
    systemInfoOpen,
    setSystemInfoOpen,
    terminalMonitoringOpen,
    setTerminalMonitoringOpen,
    overviewUnifiedMode,
    inIntegratedSection,
    selectedHostLayout,
    getLiveHostGuard,
    updateHostLayout,
    handleHostEffectivePanelsChange,
    handleModalGuardChange,
    registerHostTerminalHandler,
    triggerHostTerminal,
    toggleChromeFocus,
    applySectionPreset,
    selectHost,
    showAllHosts,
    selectSection,
    toggleSelectedHostPanel: (pane: WorkspacePaneId) =>
      performToggleSelectedHostPanel(layoutActionCtx, pane),
    showSelectedHostThreePane: () => performShowSelectedHostThreePane(layoutActionCtx),
    toggleSelectedHostMaximizePane: (pane: WorkspacePaneId) =>
      performToggleSelectedHostMaximizePane(layoutActionCtx, pane),
    restoreSelectedHostSplit: () => performRestoreSelectedHostSplit(layoutActionCtx),
    cleanupDeletedHostState,
  };
}
