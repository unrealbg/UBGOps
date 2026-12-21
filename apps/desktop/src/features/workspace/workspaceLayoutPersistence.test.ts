import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_EDITOR_FRACTION,
  DEFAULT_LEFT_FRACTION,
} from './WorkspaceSplitLayout';
import {
  DEFAULT_WORKSPACE_LAYOUT_PREFERENCES,
  LEGACY_WORKSPACE_LAYOUT_STORAGE_KEY_V1,
  MAX_EDITOR_FRACTION,
  MAX_LEFT_FRACTION,
  MIN_EDITOR_FRACTION,
  MIN_LEFT_FRACTION,
  WORKSPACE_LAYOUT_SCHEMA_VERSION,
  WORKSPACE_LAYOUT_STORAGE_KEY,
  loadWorkspaceLayoutPreferences,
  parseWorkspaceLayoutPreferences,
  sanitizeWorkspaceLayoutPreferences,
  saveWorkspaceLayoutPreferences,
} from './workspaceLayoutPersistence';

describe('workspaceLayoutPersistence (D2 global schema-validated layout preferences)', () => {
  it('1. round-trips valid ratios and default panels without persisting host/path/content keys', () => {
    const store = new Map<string, string>();
    const memoryStorage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
    } as unknown as Storage;

    const saved = saveWorkspaceLayoutPreferences(
      {
        version: WORKSPACE_LAYOUT_SCHEMA_VERSION,
        leftFraction: 0.34,
        editorFraction: 0.55,
        defaultPanels: { files: true, editor: true, terminal: false },
      },
      memoryStorage,
    );

    expect(saved).toBe(true);
    const raw = store.get(WORKSPACE_LAYOUT_STORAGE_KEY);
    expect(raw).toBeDefined();
    expect(Object.keys(JSON.parse(raw!))).toEqual([
      'version',
      'leftFraction',
      'editorFraction',
      'defaultPanels',
    ]);
    expect(loadWorkspaceLayoutPreferences(memoryStorage)).toEqual({
      version: 2,
      leftFraction: 0.34,
      editorFraction: 0.55,
      defaultPanels: { files: true, editor: true, terminal: false },
    });
  });

  it('2. clamps out-of-bounds valid ratios and rejects corrupted, non-finite, empty, or unsupported records', () => {
    expect(
      sanitizeWorkspaceLayoutPreferences({
        version: 2,
        leftFraction: 0.02,
        editorFraction: 0.99,
        defaultPanels: { files: true, editor: true, terminal: true },
      }),
    ).toEqual({
      version: 2,
      leftFraction: MIN_LEFT_FRACTION,
      editorFraction: MAX_EDITOR_FRACTION,
      defaultPanels: { files: true, editor: true, terminal: true },
    });

    expect(
      sanitizeWorkspaceLayoutPreferences({
        version: 2,
        leftFraction: 0.95,
        editorFraction: 0.05,
        defaultPanels: { files: false, editor: false, terminal: false },
      }),
    ).toEqual({
      version: 2,
      leftFraction: MAX_LEFT_FRACTION,
      editorFraction: MIN_EDITOR_FRACTION,
      defaultPanels: { files: true, editor: false, terminal: true },
    });

    expect(
      sanitizeWorkspaceLayoutPreferences({
        version: 2,
        leftFraction: Number.NaN,
        editorFraction: Number.POSITIVE_INFINITY,
        defaultPanels: { files: 'yes', editor: true, terminal: false },
      }),
    ).toEqual(DEFAULT_WORKSPACE_LAYOUT_PREFERENCES);

    expect(
      sanitizeWorkspaceLayoutPreferences({
        version: 2,
        leftFraction: -0.2,
        editorFraction: 1.5,
        defaultPanels: null,
      }),
    ).toEqual({
      version: 2,
      leftFraction: DEFAULT_LEFT_FRACTION,
      editorFraction: DEFAULT_EDITOR_FRACTION,
      defaultPanels: { files: true, editor: false, terminal: true },
    });

    expect(
      sanitizeWorkspaceLayoutPreferences({
        version: 99,
        leftFraction: 0.4,
        editorFraction: 0.4,
        defaultPanels: { files: true, editor: false, terminal: false },
      }),
    ).toEqual(DEFAULT_WORKSPACE_LAYOUT_PREFERENCES);

    expect(parseWorkspaceLayoutPreferences('{corrupted json')).toEqual(
      DEFAULT_WORKSPACE_LAYOUT_PREFERENCES,
    );
    expect(parseWorkspaceLayoutPreferences('[]')).toEqual(DEFAULT_WORKSPACE_LAYOUT_PREFERENCES);
  });

  it('3. migrates v1 preferences to v2 preserving clamped split ratios and applying MobaXterm default panels', () => {
    const store = new Map<string, string>();
    store.set(
      LEGACY_WORKSPACE_LAYOUT_STORAGE_KEY_V1,
      JSON.stringify({
        version: 1,
        leftFraction: 0.31,
        editorFraction: 0.95,
        defaultPanels: { files: false, editor: false, terminal: true },
      }),
    );
    const memoryStorage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
    } as unknown as Storage;

    const migrated = loadWorkspaceLayoutPreferences(memoryStorage);
    expect(migrated).toEqual({
      version: 2,
      leftFraction: 0.31,
      editorFraction: MAX_EDITOR_FRACTION,
      defaultPanels: { files: true, editor: false, terminal: true },
    });
    expect(store.get(WORKSPACE_LAYOUT_STORAGE_KEY)).toBe(JSON.stringify(migrated));
  });

  it('4. handles unavailable or throwing localStorage gracefully without throwing', () => {
    const throwingStorage = {
      getItem: vi.fn(() => {
        throw new Error('SecurityError');
      }),
      setItem: vi.fn(() => {
        throw new Error('QuotaExceededError');
      }),
    } as unknown as Storage;

    expect(loadWorkspaceLayoutPreferences(null)).toEqual(DEFAULT_WORKSPACE_LAYOUT_PREFERENCES);
    expect(loadWorkspaceLayoutPreferences(throwingStorage)).toEqual(
      DEFAULT_WORKSPACE_LAYOUT_PREFERENCES,
    );
    expect(saveWorkspaceLayoutPreferences(DEFAULT_WORKSPACE_LAYOUT_PREFERENCES, null)).toBe(false);
    expect(
      saveWorkspaceLayoutPreferences(DEFAULT_WORKSPACE_LAYOUT_PREFERENCES, throwingStorage),
    ).toBe(false);
  });
});
