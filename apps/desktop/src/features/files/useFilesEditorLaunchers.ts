import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MutableRefObject,
} from 'react';
import type { RemoteEntry, RemoteTextDocument, SftpSessionInfo } from '@ubgops/protocol';
import { applicationError, filesApi } from '../../api/client';
import { hasBinaryExtension } from '../../components/FileTypeIcon';
import { canonicalDisplayPath } from '../editor/editorLifecycle';
import type { useReadOnlyEditor } from '../editor/ReadOnlyEditorRegistry';

type ReadOnlyEditorRegistryValue = ReturnType<typeof useReadOnlyEditor>;
import {
  MAX_REMOTE_EDITOR_BYTES,
  type BinaryOpenPrompt,
  type FilesWorkspaceProps,
  type RowContextMenuState,
} from './filesWorkspaceTypes';

export interface UseFilesEditorLaunchersParams {
  readonly hostId: string;
  readonly sftp: SftpSessionInfo | null;
  readonly connected: boolean;
  readonly ownsConnection: boolean;
  readonly stale: boolean;
  readonly canMutate: boolean;
  readonly editorHoisted: boolean;
  readonly controlledViewerOpen: boolean | undefined;
  readonly onViewerOpenChange?: FilesWorkspaceProps['onViewerOpenChange'];
  readonly onTextEditorOpenChange?: FilesWorkspaceProps['onTextEditorOpenChange'];
  readonly onExitEditorFocus?: FilesWorkspaceProps['onExitEditorFocus'];
  readonly onRevealEditor?: FilesWorkspaceProps['onRevealEditor'];
  readonly onOpenInDetachedEditor?: FilesWorkspaceProps['onOpenInDetachedEditor'];
  readonly editor: RemoteTextDocument | null;
  readonly setEditor: (next: RemoteTextDocument | null) => void;
  readonly registry: ReadOnlyEditorRegistryValue;
  readonly mounted: MutableRefObject<boolean>;
  readonly visibleNow: MutableRefObject<boolean>;
  readonly approvalGeneration: MutableRefObject<number>;
  readonly legacyEditorGuardRef: MutableRefObject<boolean>;
  readonly owner: () => SftpSessionInfo;
  readonly isCurrent: (session: SftpSessionInfo, generation: number) => boolean;
  readonly loadDirectory: (session: SftpSessionInfo, target: string) => Promise<boolean>;
  readonly setError: (next: string | null) => void;
  readonly setBlockedByMonacoEditor: (next: boolean) => void;
  readonly setRowContextMenu: (next: RowContextMenuState | null) => void;
  readonly reportFilesGuardNow: (forcedActive?: boolean) => void;
}

export function useFilesEditorLaunchers({
  hostId,
  sftp,
  connected,
  ownsConnection,
  stale,
  canMutate,
  editorHoisted,
  controlledViewerOpen,
  onViewerOpenChange,
  onTextEditorOpenChange,
  onExitEditorFocus,
  onRevealEditor,
  onOpenInDetachedEditor,
  editor,
  setEditor,
  registry,
  mounted,
  visibleNow,
  approvalGeneration,
  legacyEditorGuardRef,
  owner,
  isCurrent,
  loadDirectory,
  setError,
  setBlockedByMonacoEditor,
  setRowContextMenu,
  reportFilesGuardNow,
}: UseFilesEditorLaunchersParams) {
  const [internalViewerOpen, setInternalViewerOpen] = useState(false);
  const viewerOpen = controlledViewerOpen !== undefined ? controlledViewerOpen : internalViewerOpen;
  const [focusTransfersExpanded, setFocusTransfersExpanded] = useState(false);
  const [binaryOpenPrompt, setBinaryOpenPrompt] = useState<BinaryOpenPrompt | null>(null);
  const [openingEditor, setOpeningEditor] = useState(false);
  const [legacyEditorGuardActive, setLegacyEditorGuardActive] = useState(false);
  const openingEditorGuard = useRef(false);

  const updateViewerOpen = useCallback(
    (next: boolean) => {
      if (controlledViewerOpen === undefined) {
        setInternalViewerOpen(next);
      }
      onViewerOpenChange?.(next);
      if (!next) {
        onExitEditorFocus?.();
      }
    },
    [controlledViewerOpen, onExitEditorFocus, onViewerOpenChange],
  );

  const { registerExternalEdit, unregisterExternalEdit, setExternalEditDirty } = registry;

  useEffect(() => {
    if (!editor) return;
    registerExternalEdit(
      { hostId: editor.hostId, hostSessionId: editor.hostSessionId, id: editor.sftpSessionId },
      editor.path,
      editor.id,
    );
    return () => {
      unregisterExternalEdit(editor.id);
    };
  }, [editor, registerExternalEdit, unregisterExternalEdit]);

  const handleExternalDirtyChange = useCallback(
    (dirty: boolean) => {
      if (editor) {
        setExternalEditDirty(editor.id, dirty);
      }
    },
    [editor, setExternalEditDirty],
  );

  const handleLegacyEditorGuardChange = useCallback(
    (active: boolean) => {
      legacyEditorGuardRef.current = active;
      setLegacyEditorGuardActive(active);
      reportFilesGuardNow(active);
    },
    [legacyEditorGuardRef, reportFilesGuardNow],
  );

  const openEditor = useCallback(
    async (entry: RemoteEntry) => {
      if (
        entry.kind !== 'file' ||
        editor ||
        openingEditorGuard.current ||
        registry.isCloseAdmissionFrozen()
      ) {
        return;
      }
      const precheckSession = owner();
      const reservationId = registry.reserveExternalEdit(precheckSession, entry.path);
      if (!reservationId) {
        setError(
          registry.hasUnresolvedMutationFence(precheckSession, entry.path)
            ? `Cannot edit "${canonicalDisplayPath(entry.path)}": an unresolved remote mutation protection is still active on this host.`
            : 'This file already has an active editable Monaco session. Close or save it before opening the modal editor.',
        );
        return;
      }
      openingEditorGuard.current = true;
      setOpeningEditor(true);
      let session: SftpSessionInfo | null = null;
      let generation = approvalGeneration.current;
      let committed = false;
      let handedOffToAbandon = false;
      try {
        session = owner();
        generation = approvalGeneration.current;
        const document = await filesApi.openText(session, entry.path);
        if (
          mounted.current &&
          visibleNow.current &&
          !registry.isCloseAdmissionFrozen() &&
          isCurrent(session, generation) &&
          document.hostId === session.hostId &&
          document.hostSessionId === session.hostSessionId &&
          document.sftpSessionId === session.id &&
          registry.commitExternalEdit(reservationId, document.id)
        ) {
          committed = true;
          setEditor(document);
          onTextEditorOpenChange?.(true);
          onExitEditorFocus?.();
        } else {
          handedOffToAbandon = true;
          registry.abandonExternalEdit(reservationId, document);
        }
      } catch (reason) {
        if (mounted.current && session && isCurrent(session, generation)) {
          setError(applicationError(reason).message);
        }
      } finally {
        if (!committed && !handedOffToAbandon) {
          registry.releaseExternalEdit(reservationId);
        }
        openingEditorGuard.current = false;
        if (mounted.current) setOpeningEditor(false);
      }
    },
    [
      approvalGeneration,
      editor,
      isCurrent,
      mounted,
      onExitEditorFocus,
      onTextEditorOpenChange,
      owner,
      registry,
      setEditor,
      setError,
      visibleNow,
    ],
  );

  const viewReadOnly = useCallback(
    async (entry: RemoteEntry) => {
      if (entry.kind !== 'file' || editor || !sftp || !connected || !ownsConnection || stale) return;
      setError(null);
      setBlockedByMonacoEditor(false);
      if (editorHoisted) {
        if (onRevealEditor?.() === false) return;
      } else {
        updateViewerOpen(true);
      }
      await registry.openDocument(sftp, entry.path);
    },
    [connected, editor, editorHoisted, onRevealEditor, ownsConnection, registry, setBlockedByMonacoEditor, setError, sftp, stale, updateViewerOpen],
  );

  const openInMonaco = useCallback(
    async (
      entry: RemoteEntry,
      options?: { onFilePolicyError?: (message: string) => void },
    ) => {
      if (entry.kind !== 'file' || editor || !sftp || !connected || !ownsConnection || stale) return;
      setError(null);
      setBlockedByMonacoEditor(false);
      setBinaryOpenPrompt(null);
      if (editorHoisted) {
        if (onRevealEditor?.() === false) return;
      } else {
        updateViewerOpen(true);
      }
      await registry.openEditableDocument(sftp, entry.path, options);
    },
    [connected, editor, editorHoisted, onRevealEditor, ownsConnection, registry, setBlockedByMonacoEditor, setError, sftp, stale, updateViewerOpen],
  );

  const openInDetachedMonaco = useCallback(
    async (
      entry: RemoteEntry,
      options?: { onFilePolicyError?: (message: string) => void },
    ) => {
      if (entry.kind !== 'file' || editor || !sftp || !connected || !ownsConnection || stale) return;
      setError(null);
      setBlockedByMonacoEditor(false);
      setBinaryOpenPrompt(null);
      const opened = await registry.openEditableDocument(sftp, entry.path, options);
      if (!opened) return;
      if (onOpenInDetachedEditor) {
        const detached = await onOpenInDetachedEditor();
        if (detached) return;
      }
      if (editorHoisted) {
        onRevealEditor?.();
      } else {
        updateViewerOpen(true);
      }
    },
    [connected, editor, editorHoisted, onOpenInDetachedEditor, onRevealEditor, ownsConnection, registry, setBlockedByMonacoEditor, setError, sftp, stale, updateViewerOpen],
  );

  const openPolicyErrorPrompt = useCallback(
    (target: RemoteEntry) => ({
      onFilePolicyError: (message: string) => {
        registry.clearHostError(hostId);
        setBinaryOpenPrompt({
          entry: target,
          reason:
            message || `"${target.displayName}" cannot be opened in the inline text editor.`,
          allowTryText: false,
        });
      },
    }),
    [hostId, registry],
  );

  const handleEntryDoubleClick = useCallback(
    (entry: RemoteEntry) => {
      if (entry.kind === 'directory' && sftp) {
        setRowContextMenu(null);
        void loadDirectory(sftp, entry.path);
        return;
      }
      if (entry.kind !== 'file' || !sftp || !canMutate || editor) return;
      setRowContextMenu(null);
      const oversized = entry.sizeBytes != null && BigInt(entry.sizeBytes) > MAX_REMOTE_EDITOR_BYTES;
      const likelyBinary = hasBinaryExtension(entry.name);
      if (oversized || likelyBinary) {
        setBinaryOpenPrompt({
          entry,
          reason: oversized
            ? `"${entry.displayName}" exceeds the 1 MiB inline editor limit.`
            : `"${entry.displayName}" appears to be a binary or archive file.`,
          allowTryText: !oversized,
        });
        return;
      }
      void openInDetachedMonaco(entry, openPolicyErrorPrompt(entry));
    },
    [canMutate, editor, loadDirectory, openInDetachedMonaco, openPolicyErrorPrompt, setRowContextMenu, sftp],
  );

  return {
    viewerOpen,
    updateViewerOpen,
    focusTransfersExpanded,
    setFocusTransfersExpanded,
    binaryOpenPrompt,
    setBinaryOpenPrompt,
    openingEditor,
    legacyEditorGuardActive,
    handleExternalDirtyChange,
    handleLegacyEditorGuardChange,
    openEditor,
    viewReadOnly,
    openInMonaco,
    openInDetachedMonaco,
    openPolicyErrorPrompt,
    handleEntryDoubleClick,
  };
}
