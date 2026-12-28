import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { WorkspaceVisibility } from '../features/workspace/WorkspaceSplitLayout';
import {
  clampEditorFraction,
  clampLeftFraction,
  loadWorkspaceLayoutPreferences,
  sameWorkspaceLayoutPreferences,
  sanitizeWorkspaceLayoutPreferences,
  saveWorkspaceLayoutPreferences,
  type PersistedWorkspaceLayoutPreferences,
} from '../features/workspace/workspaceLayoutPersistence';
import {
  loadWorkspaceFeaturePreferences,
  sameWorkspaceFeaturePreferences,
  sanitizeWorkspaceFeaturePreferences,
  saveWorkspaceFeaturePreferences,
  type PersistedWorkspaceFeaturePreferences,
} from '../features/workspace/workspaceFeaturePreferences';

export function useWorkspacePreferences() {
  const [globalLayoutPrefs, setGlobalLayoutPrefs] = useState<PersistedWorkspaceLayoutPreferences>(
    () => loadWorkspaceLayoutPreferences(),
  );
  const [featurePrefs, setFeaturePrefs] = useState<PersistedWorkspaceFeaturePreferences>(
    () => loadWorkspaceFeaturePreferences(),
  );
  const featurePrefsRef = useRef<PersistedWorkspaceFeaturePreferences>(featurePrefs);
  const globalLayoutPrefsRef = useRef<PersistedWorkspaceLayoutPreferences>(globalLayoutPrefs);

  useLayoutEffect(() => {
    featurePrefsRef.current = featurePrefs;
  }, [featurePrefs]);

  useLayoutEffect(() => {
    globalLayoutPrefsRef.current = globalLayoutPrefs;
  }, [globalLayoutPrefs]);

  const getLatestLayoutPrefs = useCallback(() => globalLayoutPrefsRef.current, []);

  const persistFeaturePrefs = useCallback(
    (
      updater: (
        current: PersistedWorkspaceFeaturePreferences,
      ) => PersistedWorkspaceFeaturePreferences,
    ) => {
      const current = featurePrefsRef.current;
      const candidate = sanitizeWorkspaceFeaturePreferences(updater(current));
      if (sameWorkspaceFeaturePreferences(current, candidate)) {
        return;
      }
      featurePrefsRef.current = candidate;
      setFeaturePrefs(candidate);
      saveWorkspaceFeaturePreferences(candidate);
    },
    [],
  );

  const toggleFollowTerminalFolder = useCallback(() => {
    persistFeaturePrefs((current) => ({
      ...current,
      followTerminalFolder: !current.followTerminalFolder,
    }));
  }, [persistFeaturePrefs]);

  const toggleTerminalSyntaxHighlighting = useCallback(() => {
    persistFeaturePrefs((current) => ({
      ...current,
      terminalSyntaxHighlighting: !current.terminalSyntaxHighlighting,
    }));
  }, [persistFeaturePrefs]);

  const persistGlobalLayoutPrefs = useCallback(
    (
      updater: (
        current: PersistedWorkspaceLayoutPreferences,
      ) => PersistedWorkspaceLayoutPreferences,
    ) => {
      const current = globalLayoutPrefsRef.current;
      const candidate = sanitizeWorkspaceLayoutPreferences(updater(current));
      if (sameWorkspaceLayoutPreferences(current, candidate)) {
        return;
      }
      globalLayoutPrefsRef.current = candidate;
      setGlobalLayoutPrefs(candidate);
      saveWorkspaceLayoutPreferences(candidate);
    },
    [],
  );

  const persistDefaultPanels = useCallback(
    (panels: WorkspaceVisibility) => {
      persistGlobalLayoutPrefs((current) => ({
        ...current,
        defaultPanels: {
          files: panels.files,
          editor: panels.editor,
          terminal: panels.terminal,
        },
      }));
    },
    [persistGlobalLayoutPrefs],
  );

  const commitGlobalFractions = useCallback(
    (patch: { leftFraction?: number; editorFraction?: number }) => {
      persistGlobalLayoutPrefs((current) => ({
        ...current,
        leftFraction:
          patch.leftFraction !== undefined
            ? clampLeftFraction(patch.leftFraction)
            : current.leftFraction,
        editorFraction:
          patch.editorFraction !== undefined
            ? clampEditorFraction(patch.editorFraction)
            : current.editorFraction,
      }));
    },
    [persistGlobalLayoutPrefs],
  );

  return {
    globalLayoutPrefs,
    featurePrefs,
    getLatestLayoutPrefs,
    toggleFollowTerminalFolder,
    toggleTerminalSyntaxHighlighting,
    persistDefaultPanels,
    commitGlobalFractions,
  };
}
