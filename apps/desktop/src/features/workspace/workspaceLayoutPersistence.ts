import {
  DEFAULT_EDITOR_FRACTION,
  DEFAULT_LEFT_FRACTION,
  type WorkspaceVisibility,
} from './WorkspaceSplitLayout';

export const LEGACY_WORKSPACE_LAYOUT_STORAGE_KEY_V1 = 'ubgops.workspace.layout.v1';
export const WORKSPACE_LAYOUT_STORAGE_KEY = 'ubgops.workspace.layout.v2';
export const WORKSPACE_LAYOUT_SCHEMA_VERSION = 2 as const;

export const MIN_LEFT_FRACTION = 0.15;
export const MAX_LEFT_FRACTION = 0.65;
export const MIN_EDITOR_FRACTION = 0.2;
export const MAX_EDITOR_FRACTION = 0.8;

export interface PersistedWorkspaceLayoutPreferences {
  readonly version: typeof WORKSPACE_LAYOUT_SCHEMA_VERSION;
  readonly leftFraction: number;
  readonly editorFraction: number;
  readonly defaultPanels: WorkspaceVisibility;
}

export const DEFAULT_WORKSPACE_LAYOUT_PREFERENCES: PersistedWorkspaceLayoutPreferences = {
  version: WORKSPACE_LAYOUT_SCHEMA_VERSION,
  leftFraction: DEFAULT_LEFT_FRACTION,
  editorFraction: DEFAULT_EDITOR_FRACTION,
  defaultPanels: {
    files: true,
    editor: false,
    terminal: true,
  },
};

export function clampLeftFraction(value: number): number {
  return Math.min(MAX_LEFT_FRACTION, Math.max(MIN_LEFT_FRACTION, value));
}

export function clampEditorFraction(value: number): number {
  return Math.min(MAX_EDITOR_FRACTION, Math.max(MIN_EDITOR_FRACTION, value));
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sanitizeRatio(
  value: unknown,
  fallback: number,
  clamp: (ratio: number) => number,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value >= 1) {
    return fallback;
  }
  return clamp(value);
}

function sanitizePanels(value: unknown): WorkspaceVisibility {
  if (!isPlainRecord(value)) {
    return { ...DEFAULT_WORKSPACE_LAYOUT_PREFERENCES.defaultPanels };
  }
  const { files, editor, terminal } = value;
  if (
    typeof files !== 'boolean' ||
    typeof editor !== 'boolean' ||
    typeof terminal !== 'boolean'
  ) {
    return { ...DEFAULT_WORKSPACE_LAYOUT_PREFERENCES.defaultPanels };
  }
  if (!files && !editor && !terminal) {
    return { ...DEFAULT_WORKSPACE_LAYOUT_PREFERENCES.defaultPanels };
  }
  return { files, editor, terminal };
}

/**
 * Validates and clamps a persisted global workspace layout object against the
 * minimal v2 schema. Strictly retains only ratios and default visibility flags.
 * Migrates valid v1 records by preserving clamped split ratios and resetting
 * defaultPanels to the v2 MobaXterm layout ({ files: true, editor: false, terminal: true }).
 */
export function sanitizeWorkspaceLayoutPreferences(
  candidate: unknown,
): PersistedWorkspaceLayoutPreferences {
  if (!isPlainRecord(candidate)) {
    return {
      ...DEFAULT_WORKSPACE_LAYOUT_PREFERENCES,
      defaultPanels: { ...DEFAULT_WORKSPACE_LAYOUT_PREFERENCES.defaultPanels },
    };
  }
  if (candidate.version === 1) {
    return {
      version: WORKSPACE_LAYOUT_SCHEMA_VERSION,
      leftFraction: sanitizeRatio(
        candidate.leftFraction,
        DEFAULT_LEFT_FRACTION,
        clampLeftFraction,
      ),
      editorFraction: sanitizeRatio(
        candidate.editorFraction,
        DEFAULT_EDITOR_FRACTION,
        clampEditorFraction,
      ),
      defaultPanels: { ...DEFAULT_WORKSPACE_LAYOUT_PREFERENCES.defaultPanels },
    };
  }
  if (candidate.version !== WORKSPACE_LAYOUT_SCHEMA_VERSION) {
    return {
      ...DEFAULT_WORKSPACE_LAYOUT_PREFERENCES,
      defaultPanels: { ...DEFAULT_WORKSPACE_LAYOUT_PREFERENCES.defaultPanels },
    };
  }
  return {
    version: WORKSPACE_LAYOUT_SCHEMA_VERSION,
    leftFraction: sanitizeRatio(
      candidate.leftFraction,
      DEFAULT_LEFT_FRACTION,
      clampLeftFraction,
    ),
    editorFraction: sanitizeRatio(
      candidate.editorFraction,
      DEFAULT_EDITOR_FRACTION,
      clampEditorFraction,
    ),
    defaultPanels: sanitizePanels(candidate.defaultPanels),
  };
}

export function parseWorkspaceLayoutPreferences(
  raw: string | null,
): PersistedWorkspaceLayoutPreferences {
  if (typeof raw !== 'string' || !raw.trim()) {
    return sanitizeWorkspaceLayoutPreferences(null);
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return sanitizeWorkspaceLayoutPreferences(parsed);
  } catch {
    return sanitizeWorkspaceLayoutPreferences(null);
  }
}

function resolveStorage(explicitStorage?: Storage | null): Storage | null {
  if (explicitStorage !== undefined) {
    return explicitStorage;
  }
  try {
    if (typeof window === 'undefined') return null;
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

export function loadWorkspaceLayoutPreferences(
  explicitStorage?: Storage | null,
): PersistedWorkspaceLayoutPreferences {
  const storage = resolveStorage(explicitStorage);
  if (!storage) {
    return sanitizeWorkspaceLayoutPreferences(null);
  }
  try {
    const rawV2 = storage.getItem(WORKSPACE_LAYOUT_STORAGE_KEY);
    if (typeof rawV2 === 'string' && rawV2.trim()) {
      return parseWorkspaceLayoutPreferences(rawV2);
    }
    const rawV1 = storage.getItem(LEGACY_WORKSPACE_LAYOUT_STORAGE_KEY_V1);
    if (typeof rawV1 === 'string' && rawV1.trim()) {
      const migrated = parseWorkspaceLayoutPreferences(rawV1);
      saveWorkspaceLayoutPreferences(migrated, storage);
      return migrated;
    }
    return sanitizeWorkspaceLayoutPreferences(null);
  } catch {
    return sanitizeWorkspaceLayoutPreferences(null);
  }
}

export function saveWorkspaceLayoutPreferences(
  prefs:
    | Omit<PersistedWorkspaceLayoutPreferences, 'version'>
    | PersistedWorkspaceLayoutPreferences,
  explicitStorage?: Storage | null,
): boolean {
  const storage = resolveStorage(explicitStorage);
  if (!storage) return false;
  try {
    const sanitized = sanitizeWorkspaceLayoutPreferences({
      version: WORKSPACE_LAYOUT_SCHEMA_VERSION,
      leftFraction: prefs.leftFraction,
      editorFraction: prefs.editorFraction,
      defaultPanels: prefs.defaultPanels,
    });
    storage.setItem(WORKSPACE_LAYOUT_STORAGE_KEY, JSON.stringify(sanitized));
    return true;
  } catch {
    return false;
  }
}

export function sameWorkspaceLayoutPreferences(
  left: PersistedWorkspaceLayoutPreferences,
  right: PersistedWorkspaceLayoutPreferences,
): boolean {
  return (
    left.version === right.version &&
    left.leftFraction === right.leftFraction &&
    left.editorFraction === right.editorFraction &&
    left.defaultPanels.files === right.defaultPanels.files &&
    left.defaultPanels.editor === right.defaultPanels.editor &&
    left.defaultPanels.terminal === right.defaultPanels.terminal
  );
}
