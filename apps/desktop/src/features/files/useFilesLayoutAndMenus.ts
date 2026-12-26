import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import { applicationError } from '../../api/client';
import { canonicalDisplayPath } from '../editor/editorLifecycle';
import {
  OVERFLOW_MENU_MAX_HEIGHT_PX,
  computeFilesWorkspaceDensity,
  computeOverflowMenuLayout,
  computeVisibleBreadcrumbs,
  hasUnsafeClipboardPathChars,
  type OverflowMenuLayout,
} from './filesWorkspaceSync';
import type { BreadcrumbItem } from './FilesWorkspaceToolbar';
import type { CopyStatusState, RefreshErrorState } from './filesWorkspaceTypes';

export interface UseFilesLayoutAndMenusParams {
  hostId: string;
  compact: boolean;
  visible: boolean;
  showReadOnlyViewer: boolean;
  hasBreadcrumbs: boolean;
  breadcrumbs: readonly BreadcrumbItem[];
  hasNotices: boolean;
  displayedError: string | null;
  refreshError: RefreshErrorState | null;
  copyStatus: CopyStatusState | null;
  copyTargetPath: string | null;
  canCopyRemotePath: boolean;
  breadcrumbMenuOpen: boolean;
  setBreadcrumbMenuOpen: Dispatch<SetStateAction<boolean>>;
  setCopyStatus: Dispatch<SetStateAction<CopyStatusState | null>>;
  mounted: MutableRefObject<boolean>;
  workspaceRef: MutableRefObject<HTMLElement | null>;
  controlsRef: MutableRefObject<HTMLDivElement | null>;
  breadcrumbNavRef: MutableRefObject<HTMLElement | null>;
  breadcrumbOverflowRef: MutableRefObject<HTMLDivElement | null>;
  breadcrumbMenuRef: MutableRefObject<HTMLDivElement | null>;
  breadcrumbMenuFocusTargetRef: MutableRefObject<'first' | 'last'>;
  actionsOverflowRef: MutableRefObject<HTMLDivElement | null>;
  actionsTriggerRef: MutableRefObject<HTMLButtonElement | null>;
  actionsMenuRef: MutableRefObject<HTMLDivElement | null>;
  actionsMenuFocusTargetRef: MutableRefObject<'first' | 'last'>;
  copyStatusTimerRef: MutableRefObject<number | null>;
}

export function useFilesLayoutAndMenus({
  hostId,
  compact,
  visible,
  showReadOnlyViewer,
  hasBreadcrumbs,
  breadcrumbs,
  hasNotices,
  displayedError,
  refreshError,
  copyStatus,
  copyTargetPath,
  canCopyRemotePath,
  breadcrumbMenuOpen,
  setBreadcrumbMenuOpen,
  setCopyStatus,
  mounted,
  workspaceRef,
  controlsRef,
  breadcrumbNavRef,
  breadcrumbOverflowRef,
  breadcrumbMenuRef,
  breadcrumbMenuFocusTargetRef,
  actionsOverflowRef,
  actionsTriggerRef,
  actionsMenuRef,
  actionsMenuFocusTargetRef,
  copyStatusTimerRef,
}: UseFilesLayoutAndMenusParams) {
  const [breadcrumbWidth, setBreadcrumbWidth] = useState(0);
  const [panelSize, setPanelSize] = useState<{ width: number; height: number }>({
    width: 0,
    height: 0,
  });
  const [actionsMenuHostId, setActionsMenuHostId] = useState<string | null>(null);
  const [actionsMenuLayout, setActionsMenuLayout] = useState<OverflowMenuLayout>({
    placement: 'below',
    maxHeightPx: OVERFLOW_MENU_MAX_HEIGHT_PX,
  });

  const density = useMemo(
    () =>
      computeFilesWorkspaceDensity({
        panelWidthPx: panelSize.width,
        panelHeightPx: panelSize.height,
        compact,
      }),
    [compact, panelSize.height, panelSize.width],
  );

  const actionsMenuOpen =
    actionsMenuHostId === hostId &&
    visible &&
    !showReadOnlyViewer &&
    density.consolidateActions;

  useLayoutEffect(() => {
    const element = workspaceRef.current;
    if (!element) return;
    const measure = () => {
      const rect = element.getBoundingClientRect();
      // Ignore 0x0 measurements while the panel is hidden so hidden panels retain
      // their last measured density without spurious transitions.
      if (rect.width <= 0 || rect.height <= 0) return;
      const nextDensity = computeFilesWorkspaceDensity({
        panelWidthPx: rect.width,
        panelHeightPx: rect.height,
        compact,
      });
      if (!nextDensity.consolidateActions) {
        setActionsMenuHostId(null);
      }
      setPanelSize((prev) =>
        prev.width === rect.width && prev.height === rect.height
          ? prev
          : { width: rect.width, height: rect.height },
      );
    };
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    measure();
    return () => observer.disconnect();
  }, [compact, visible, workspaceRef]);

  const closeActionsMenu = useCallback(
    (restoreTriggerFocus = false) => {
      setActionsMenuHostId(null);
      if (restoreTriggerFocus) {
        actionsTriggerRef.current?.focus();
      }
    },
    [actionsTriggerRef],
  );

  useEffect(() => {
    if (!actionsMenuOpen) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Node && actionsOverflowRef.current?.contains(target)) {
        return;
      }
      closeActionsMenu(false);
    };
    const handleDocumentKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (document.querySelector('dialog[open]')) return;
      event.preventDefault();
      closeActionsMenu(true);
    };
    document.addEventListener('pointerdown', handlePointerDown, true);
    document.addEventListener('keydown', handleDocumentKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true);
      document.removeEventListener('keydown', handleDocumentKeyDown);
    };
  }, [actionsMenuOpen, actionsOverflowRef, closeActionsMenu]);

  useEffect(() => {
    if (!actionsMenuOpen) return;
    let active = true;
    queueMicrotask(() => {
      if (!active) return;
      const items = Array.from(
        actionsMenuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? [],
      );
      if (items.length === 0) return;
      const target =
        actionsMenuFocusTargetRef.current === 'last' ? items[items.length - 1] : items[0];
      target?.focus();
    });
    return () => {
      active = false;
    };
  }, [actionsMenuFocusTargetRef, actionsMenuOpen, actionsMenuRef]);

  useLayoutEffect(() => {
    const element = breadcrumbNavRef.current;
    if (!element) return;
    const measure = () => {
      const width = element.getBoundingClientRect().width;
      if (width <= 0) return;
      setBreadcrumbWidth((prev) => (prev === width ? prev : width));
    };
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    measure();
    return () => observer.disconnect();
  }, [breadcrumbNavRef, hasBreadcrumbs]);

  useEffect(() => {
    if (!breadcrumbMenuOpen) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Node && breadcrumbOverflowRef.current?.contains(target)) {
        return;
      }
      setBreadcrumbMenuOpen(false);
    };
    document.addEventListener('pointerdown', handlePointerDown, true);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true);
    };
  }, [breadcrumbMenuOpen, breadcrumbOverflowRef, setBreadcrumbMenuOpen]);

  useEffect(() => {
    if (!breadcrumbMenuOpen) return;
    let active = true;
    queueMicrotask(() => {
      if (!active) return;
      const items = Array.from(
        breadcrumbMenuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? [],
      );
      if (items.length === 0) return;
      const target =
        breadcrumbMenuFocusTargetRef.current === 'last' ? items[items.length - 1] : items[0];
      target?.focus();
    });
    return () => {
      active = false;
    };
  }, [breadcrumbMenuFocusTargetRef, breadcrumbMenuOpen, breadcrumbMenuRef]);

  useLayoutEffect(() => {
    if (!actionsMenuOpen) return;
    const updateMenuLayout = () => {
      const workspaceEl = workspaceRef.current;
      const triggerEl = actionsTriggerRef.current;
      if (!workspaceEl || !triggerEl) return;
      const workspaceRect = workspaceEl.getBoundingClientRect();
      const triggerRect = triggerEl.getBoundingClientRect();
      if (workspaceRect.height <= 0 || triggerRect.height <= 0) return;
      const next = computeOverflowMenuLayout({
        workspaceTop: workspaceRect.top,
        workspaceBottom: workspaceRect.bottom,
        triggerTop: triggerRect.top,
        triggerBottom: triggerRect.bottom,
        viewportHeight: window.innerHeight,
        contentHeightPx: actionsMenuRef.current?.scrollHeight || undefined,
      });
      setActionsMenuLayout((prev) =>
        prev.placement === next.placement && prev.maxHeightPx === next.maxHeightPx ? prev : next,
      );
    };
    updateMenuLayout();
    const observer = new ResizeObserver(updateMenuLayout);
    if (workspaceRef.current) observer.observe(workspaceRef.current);
    if (controlsRef.current) observer.observe(controlsRef.current);
    if (actionsMenuRef.current) observer.observe(actionsMenuRef.current);
    window.addEventListener('resize', updateMenuLayout);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', updateMenuLayout);
    };
  }, [
    actionsMenuOpen,
    actionsMenuRef,
    actionsTriggerRef,
    panelSize.width,
    panelSize.height,
    hasNotices,
    displayedError,
    refreshError,
    copyStatus,
    hasBreadcrumbs,
    breadcrumbs.length,
    controlsRef,
    density.consolidateActions,
    density.narrow,
    density.veryNarrow,
    density.short,
    density.veryShort,
    workspaceRef,
  ]);

  const {
    shouldCollapse: shouldCollapseCrumbs,
    rootCrumb,
    collapsedCrumbs,
    visibleTailCrumbs,
  } = useMemo(
    () => computeVisibleBreadcrumbs(breadcrumbs, breadcrumbWidth, compact),
    [breadcrumbWidth, breadcrumbs, compact],
  );

  async function handleCopyRemotePath(explicitPath?: string) {
    const targetPath = explicitPath ?? copyTargetPath;
    if (!targetPath || (!explicitPath && !canCopyRemotePath)) return;
    if (copyStatusTimerRef.current !== null) {
      window.clearTimeout(copyStatusTimerRef.current);
      copyStatusTimerRef.current = null;
    }
    if (hasUnsafeClipboardPathChars(targetPath)) {
      setCopyStatus({
        tone: 'warning',
        message: 'Cannot copy a remote path containing control or bidirectional override characters.',
      });
      return;
    }
    try {
      await writeText(targetPath);
      if (!mounted.current) return;
      setCopyStatus({
        tone: 'neutral',
        message: `Copied path: ${canonicalDisplayPath(targetPath)}`,
      });
      copyStatusTimerRef.current = window.setTimeout(() => {
        if (mounted.current) setCopyStatus(null);
      }, 2500);
    } catch (reason) {
      if (!mounted.current) return;
      setCopyStatus({
        tone: 'warning',
        message: `Could not copy remote path: ${applicationError(reason).message}`,
      });
    }
  }

  return {
    density,
    actionsMenuOpen,
    actionsMenuLayout,
    setActionsMenuHostId,
    closeActionsMenu,
    shouldCollapseCrumbs,
    rootCrumb,
    collapsedCrumbs,
    visibleTailCrumbs,
    handleCopyRemotePath,
  };
}
