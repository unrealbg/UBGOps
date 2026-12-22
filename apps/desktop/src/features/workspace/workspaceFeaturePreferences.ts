export const WORKSPACE_FEATURE_PREFERENCES_STORAGE_KEY = 'ubgops.workspace.features.v1';
export const WORKSPACE_FEATURE_PREFERENCES_VERSION = 1 as const;

export interface PersistedWorkspaceFeaturePreferences {
  readonly version: typeof WORKSPACE_FEATURE_PREFERENCES_VERSION;
  readonly followTerminalFolder: boolean;
  readonly terminalSyntaxHighlighting: boolean;
}

export const DEFAULT_WORKSPACE_FEATURE_PREFERENCES: PersistedWorkspaceFeaturePreferences = {
  version: WORKSPACE_FEATURE_PREFERENCES_VERSION,
  followTerminalFolder: true,
  terminalSyntaxHighlighting: true,
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function sanitizeWorkspaceFeaturePreferences(
  candidate: unknown,
): PersistedWorkspaceFeaturePreferences {
  if (!isPlainRecord(candidate) || candidate.version !== WORKSPACE_FEATURE_PREFERENCES_VERSION) {
    return { ...DEFAULT_WORKSPACE_FEATURE_PREFERENCES };
  }
  return {
    version: WORKSPACE_FEATURE_PREFERENCES_VERSION,
    followTerminalFolder:
      typeof candidate.followTerminalFolder === 'boolean'
        ? candidate.followTerminalFolder
        : DEFAULT_WORKSPACE_FEATURE_PREFERENCES.followTerminalFolder,
    terminalSyntaxHighlighting:
      typeof candidate.terminalSyntaxHighlighting === 'boolean'
        ? candidate.terminalSyntaxHighlighting
        : DEFAULT_WORKSPACE_FEATURE_PREFERENCES.terminalSyntaxHighlighting,
  };
}

export function parseWorkspaceFeaturePreferences(
  raw: string | null,
): PersistedWorkspaceFeaturePreferences {
  if (typeof raw !== 'string' || !raw.trim()) {
    return { ...DEFAULT_WORKSPACE_FEATURE_PREFERENCES };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return sanitizeWorkspaceFeaturePreferences(parsed);
  } catch {
    return { ...DEFAULT_WORKSPACE_FEATURE_PREFERENCES };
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

export function loadWorkspaceFeaturePreferences(
  explicitStorage?: Storage | null,
): PersistedWorkspaceFeaturePreferences {
  const storage = resolveStorage(explicitStorage);
  if (!storage) {
    return { ...DEFAULT_WORKSPACE_FEATURE_PREFERENCES };
  }
  try {
    const raw = storage.getItem(WORKSPACE_FEATURE_PREFERENCES_STORAGE_KEY);
    return parseWorkspaceFeaturePreferences(raw);
  } catch {
    return { ...DEFAULT_WORKSPACE_FEATURE_PREFERENCES };
  }
}

export function saveWorkspaceFeaturePreferences(
  prefs:
    | Omit<PersistedWorkspaceFeaturePreferences, 'version'>
    | PersistedWorkspaceFeaturePreferences,
  explicitStorage?: Storage | null,
): boolean {
  const storage = resolveStorage(explicitStorage);
  if (!storage) return false;
  try {
    const sanitized = sanitizeWorkspaceFeaturePreferences({
      version: WORKSPACE_FEATURE_PREFERENCES_VERSION,
      followTerminalFolder: prefs.followTerminalFolder,
      terminalSyntaxHighlighting: prefs.terminalSyntaxHighlighting,
    });
    storage.setItem(WORKSPACE_FEATURE_PREFERENCES_STORAGE_KEY, JSON.stringify(sanitized));
    return true;
  } catch {
    return false;
  }
}

export function sameWorkspaceFeaturePreferences(
  left: PersistedWorkspaceFeaturePreferences,
  right: PersistedWorkspaceFeaturePreferences,
): boolean {
  return (
    left.version === right.version &&
    left.followTerminalFolder === right.followTerminalFolder &&
    left.terminalSyntaxHighlighting === right.terminalSyntaxHighlighting
  );
}
