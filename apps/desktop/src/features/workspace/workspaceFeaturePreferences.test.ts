import { describe, expect, it } from 'vitest';
import {
  DEFAULT_WORKSPACE_FEATURE_PREFERENCES,
  loadWorkspaceFeaturePreferences,
  parseWorkspaceFeaturePreferences,
  sameWorkspaceFeaturePreferences,
  sanitizeWorkspaceFeaturePreferences,
  saveWorkspaceFeaturePreferences,
  WORKSPACE_FEATURE_PREFERENCES_STORAGE_KEY,
} from './workspaceFeaturePreferences';

function memoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
  };
}

function throwingStorage(): Storage {
  return {
    length: 0,
    clear() {
      throw new Error('blocked');
    },
    getItem() {
      throw new Error('blocked');
    },
    key() {
      throw new Error('blocked');
    },
    removeItem() {
      throw new Error('blocked');
    },
    setItem() {
      throw new Error('blocked');
    },
  };
}

describe('workspaceFeaturePreferences', () => {
  it('defaults both features to ON', () => {
    expect(DEFAULT_WORKSPACE_FEATURE_PREFERENCES).toEqual({
      version: 1,
      followTerminalFolder: true,
      terminalSyntaxHighlighting: true,
    });
    expect(loadWorkspaceFeaturePreferences(memoryStorage())).toEqual(
      DEFAULT_WORKSPACE_FEATURE_PREFERENCES,
    );
  });

  it('round-trips valid preferences cleanly', () => {
    const storage = memoryStorage();
    const saved = saveWorkspaceFeaturePreferences(
      { followTerminalFolder: false, terminalSyntaxHighlighting: true },
      storage,
    );
    expect(saved).toBe(true);
    expect(storage.getItem(WORKSPACE_FEATURE_PREFERENCES_STORAGE_KEY)).toBe(
      JSON.stringify({
        version: 1,
        followTerminalFolder: false,
        terminalSyntaxHighlighting: true,
      }),
    );
    expect(loadWorkspaceFeaturePreferences(storage)).toEqual({
      version: 1,
      followTerminalFolder: false,
      terminalSyntaxHighlighting: true,
    });
  });

  it('falls back defensively on corrupt JSON, wrong version, and invalid fields', () => {
    expect(parseWorkspaceFeaturePreferences(null)).toEqual(DEFAULT_WORKSPACE_FEATURE_PREFERENCES);
    expect(parseWorkspaceFeaturePreferences('{not-json')).toEqual(
      DEFAULT_WORKSPACE_FEATURE_PREFERENCES,
    );
    expect(
      sanitizeWorkspaceFeaturePreferences({
        version: 2,
        followTerminalFolder: false,
        terminalSyntaxHighlighting: false,
      }),
    ).toEqual(DEFAULT_WORKSPACE_FEATURE_PREFERENCES);
    expect(
      sanitizeWorkspaceFeaturePreferences({
        version: 1,
        followTerminalFolder: 'nope',
        terminalSyntaxHighlighting: false,
      }),
    ).toEqual({
      version: 1,
      followTerminalFolder: true,
      terminalSyntaxHighlighting: false,
    });
    expect(
      sanitizeWorkspaceFeaturePreferences({
        version: 1,
        followTerminalFolder: false,
      }),
    ).toEqual({
      version: 1,
      followTerminalFolder: false,
      terminalSyntaxHighlighting: true,
    });
  });

  it('handles null or throwing storage gracefully', () => {
    expect(loadWorkspaceFeaturePreferences(null)).toEqual(DEFAULT_WORKSPACE_FEATURE_PREFERENCES);
    expect(
      saveWorkspaceFeaturePreferences(
        { followTerminalFolder: false, terminalSyntaxHighlighting: false },
        null,
      ),
    ).toBe(false);
    expect(loadWorkspaceFeaturePreferences(throwingStorage())).toEqual(
      DEFAULT_WORKSPACE_FEATURE_PREFERENCES,
    );
    expect(
      saveWorkspaceFeaturePreferences(
        { followTerminalFolder: false, terminalSyntaxHighlighting: false },
        throwingStorage(),
      ),
    ).toBe(false);
  });

  it('compares preference objects structurally', () => {
    expect(
      sameWorkspaceFeaturePreferences(
        { version: 1, followTerminalFolder: true, terminalSyntaxHighlighting: true },
        { version: 1, followTerminalFolder: true, terminalSyntaxHighlighting: true },
      ),
    ).toBe(true);
    expect(
      sameWorkspaceFeaturePreferences(
        { version: 1, followTerminalFolder: true, terminalSyntaxHighlighting: true },
        { version: 1, followTerminalFolder: false, terminalSyntaxHighlighting: true },
      ),
    ).toBe(false);
  });
});
