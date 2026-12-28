import type { Host } from '@ubgops/protocol';
import type { WindowCloseChallenge } from '../api/client';
import type { WorkspaceSection } from '../components/HostSidebar';
import type { ProtectedWorkSnapshot } from '../features/editor/editorLifecycle';
import type {
  WorkspacePaneId,
  WorkspaceVisibility,
} from '../features/workspace/WorkspaceSplitLayout';
import type { PersistedWorkspaceLayoutPreferences } from '../features/workspace/workspaceLayoutPersistence';

export const CLEAN_ACK_RESPONSE_TIMEOUT_MS = 4000;

export type ClosePromptPhase = 'confirm' | 'reconciling' | 'committed';

export interface ClosePromptState {
  readonly challenge: WindowCloseChallenge | null;
  readonly snapshot: ProtectedWorkSnapshot;
  readonly protectedWorkRevision: number;
  readonly phase: ClosePromptPhase;
  readonly error: string | null;
}

export type DialogState =
  | { type: 'add' }
  | { type: 'edit'; host: Host }
  | { type: 'delete'; host: Host }
  | null;

export interface WorkspaceHostLayoutState {
  readonly requestedPanels: WorkspaceVisibility;
  readonly maximizedPane: WorkspacePaneId | null;
  readonly leftFraction: number;
  readonly editorFraction: number;
  readonly filesVisited: boolean;
  readonly terminalVisited: boolean;
}

export function createDefaultHostLayout(
  initialPanels: WorkspaceVisibility,
  prefs: Pick<PersistedWorkspaceLayoutPreferences, 'leftFraction' | 'editorFraction'>,
): WorkspaceHostLayoutState {
  return {
    requestedPanels: initialPanels,
    maximizedPane: null,
    leftFraction: prefs.leftFraction,
    editorFraction: prefs.editorFraction,
    filesVisited: initialPanels.files,
    terminalVisited: initialPanels.terminal,
  };
}

export function sectionPresetPanels(
  section: WorkspaceSection,
  defaultPanels: WorkspaceVisibility = { files: true, editor: false, terminal: true },
): WorkspaceVisibility {
  if (section === 'files') {
    return { files: true, editor: false, terminal: false };
  }
  if (section === 'terminal') {
    return { files: false, editor: false, terminal: true };
  }
  return defaultPanels;
}

export const SECTION_LABELS: Record<WorkspaceSection, string> = {
  overview: 'Overview',
  terminal: 'Terminal',
  files: 'Files',
  services: 'Services',
  network: 'Network',
  security: 'Security',
  logs: 'Logs',
  containers: 'Containers',
};
