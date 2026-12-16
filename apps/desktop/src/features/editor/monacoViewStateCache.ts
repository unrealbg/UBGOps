// Lightweight view-state cache and lazy Monaco disposer bridge.
// Intentionally imports zero Monaco modules so the main bundle and headless jsdom
// suites never initialize monaco-editor eagerly before an editor surface mounts.

const retainedViewStateCache = new Map<string, unknown>();
let registeredModelDisposer: ((documentId: string) => void) | null = null;
let registeredMetadataViewStateUpdater:
  | ((documentId: string, viewState: unknown | null) => void)
  | null = null;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

export function registerLazyModelDisposer(disposer: (documentId: string) => void): void {
  registeredModelDisposer = disposer;
}

export function registerLazyViewStateUpdater(
  updater: (documentId: string, viewState: unknown | null) => void,
): void {
  registeredMetadataViewStateUpdater = updater;
}

export function setRetainedViewStateMirror(
  documentId: string,
  viewState: unknown | null,
): void {
  if (isPlainObject(viewState)) {
    retainedViewStateCache.set(documentId, viewState);
  } else {
    retainedViewStateCache.delete(documentId);
  }
}

export function clearRetainedViewStateMirror(documentId: string): void {
  retainedViewStateCache.delete(documentId);
}

export function exportRetainedViewState(documentId: string): unknown | null {
  return retainedViewStateCache.get(documentId) ?? null;
}

export function seedRetainedViewState(
  documentId: string,
  viewState: unknown | null | undefined,
): void {
  const normalized = isPlainObject(viewState) ? viewState : null;
  if (normalized) {
    retainedViewStateCache.set(documentId, normalized);
  } else {
    retainedViewStateCache.delete(documentId);
  }
  registeredMetadataViewStateUpdater?.(documentId, normalized);
}

export function disposeReadOnlyModelIfLoaded(documentId: string): void {
  retainedViewStateCache.delete(documentId);
  registeredModelDisposer?.(documentId);
}
