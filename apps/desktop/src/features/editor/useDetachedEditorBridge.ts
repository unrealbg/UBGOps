import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { listen } from '@tauri-apps/api/event';
import type { Host, SftpSessionInfo } from '@ubgops/protocol';
import { applicationError, detachedEditorApi } from '../../api/client';
import type {
  QuickOpenRemoteFile,
  ReadOnlyEditorPanelHandle,
  ReadOnlyEditorPanelUiState,
} from './ReadOnlyEditorPanel';
import {
  useReadOnlyEditor,
  type ReadOnlyDocumentTab,
} from './ReadOnlyEditorRegistry';
import {
  EDITOR_WINDOW_INTENT_EVENT,
  EDITOR_WINDOW_LIFECYCLE_EVENT,
  type DetachedDocumentFlushEntry,
  type DetachedDocumentTabWire,
  type DetachedEditorIntentEnvelope,
  type DetachedEditorStateEnvelope,
  type EditorWindowLifecycleEvent,
  type OpenDetachedEditorWindowRequest,
  type OpenDetachedEditorWindowResult,
} from './detachedEditorProtocol';
import { disposeReadOnlyModelIfLoaded, seedRetainedViewState } from './monacoViewStateCache';

const DETACH_READY_TIMEOUT_MS = 8_000;
const REATTACH_FLUSH_TIMEOUT_MS = 2_000;
const WINDOW_CLOSE_FLUSH_TIMEOUT_MS = 1_500;

function projectTabForDetachedWire(doc: ReadOnlyDocumentTab): DetachedDocumentTabWire {
  const wireTab = { ...doc };
  delete wireTab.auditWarning;
  return wireTab;
}

export const DETACHED_UNDO_RESET_NOTICE =
  'Native typing Undo/Redo history resets when moving between windows. Your exact text and a pre-transfer Session History checkpoint were preserved.';

export const UNEXPECTED_DESTROY_NOTICE =
  'The detached editor window closed unexpectedly. Your latest synchronized draft and document protections were restored in the main window; any unacknowledged keystrokes typed right before exit may have been lost.';

export interface HostDetachedContext {
  readonly host: Host;
  readonly hostConnected: boolean;
  readonly canMutateEditor: boolean;
  readonly sftp: SftpSessionInfo | null;
  readonly currentDirectoryPath: string | null;
  readonly availableFiles: readonly QuickOpenRemoteFile[];
  readonly activeTransferCount: number;
  readonly hasUnbypassableGuard: boolean;
  readonly panelRef: { current: ReadOnlyEditorPanelHandle | null };
  readonly onRevealFiles: () => void;
  readonly onRevealDockedEditor: () => void;
}

export interface MainDetachedBridgeTransport {
  readonly isSupported: () => boolean;
  readonly openWindow: (req: OpenDetachedEditorWindowRequest) => Promise<OpenDetachedEditorWindowResult>;
  readonly syncState: (
    envelope: DetachedEditorStateEnvelope,
    clearCloseRequest?: boolean,
  ) => Promise<void>;
  readonly closeWindow: (expectedWindowEpoch: number, focusMain?: boolean) => Promise<boolean>;
  readonly listenIntent: (
    handler: (envelope: DetachedEditorIntentEnvelope) => void,
  ) => Promise<() => void>;
  readonly listenLifecycle: (
    handler: (event: EditorWindowLifecycleEvent) => void,
  ) => Promise<() => void>;
}

const tauriMainBridgeTransport: MainDetachedBridgeTransport = {
  isSupported: () =>
    typeof window !== 'undefined' &&
    Boolean((window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__),
  openWindow: (req) => detachedEditorApi.openWindow(req),
  syncState: (envelope, clearCloseRequest = false) =>
    detachedEditorApi.syncState(envelope, clearCloseRequest),
  closeWindow: (expectedEpoch, focusMain = true) =>
    detachedEditorApi.closeWindow(expectedEpoch, focusMain),
  listenIntent: (handler) =>
    listen<DetachedEditorIntentEnvelope>(EDITOR_WINDOW_INTENT_EVENT, (event) => {
      handler(event.payload);
    }),
  listenLifecycle: (handler) =>
    listen<EditorWindowLifecycleEvent>(EDITOR_WINDOW_LIFECYCLE_EVENT, (event) => {
      handler(event.payload);
    }),
};

export interface DetachedBridgeHostView {
  readonly detachedHostId: string | null;
  readonly phase: 'docked' | 'detaching' | 'detached' | 'reattaching';
  readonly notice: string | null;
  readonly detachedTabCount: number;
  readonly detachedDirtyCount: number;
  readonly detachedConfirmOpen: boolean;
  readonly initialUiStateByHost: Readonly<Record<string, Partial<ReadOnlyEditorPanelUiState>>>;
}

interface InternalDetachedSession {
  readonly hostId: string;
  readonly hostDisplayName: string;
  windowEpoch: number;
  phase: 'detaching' | 'detached' | 'reattaching';
  stateSeq: number;
  lastIntentSeq: number;
  ackedIntentSeq: number;
  appliedFlushId: string | null;
  flushRequestId: string | null;
  syncError: string | null;
  undoResetNotice: string | null;
  detachedConfirmOpen: boolean;
  viewStatesByDocId: Record<string, unknown>;
  uiState: ReadOnlyEditorPanelUiState | null;
}

export function useDetachedEditorBridge({
  transport = tauriMainBridgeTransport,
  onClearHostEditorNotice,
}: {
  readonly transport?: MainDetachedBridgeTransport;
  readonly onClearHostEditorNotice?: () => void;
} = {}) {
  const registry = useReadOnlyEditor();
  const registryRef = useRef(registry);
  useLayoutEffect(() => {
    registryRef.current = registry;
  }, [registry]);

  const [sessionState, setSessionState] = useState<InternalDetachedSession | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [uiRestoreByHost, setUiRestoreByHost] = useState<
    Record<string, Partial<ReadOnlyEditorPanelUiState>>
  >({});

  const sessionRef = useRef<InternalDetachedSession | null>(null);
  const stateSeqRef = useRef(0);
  const hostContextsRef = useRef<Map<string, HostDetachedContext>>(new Map());
  const detachTimerRef = useRef<number | null>(null);
  const detachWaitersRef = useRef<Map<number, (ok: boolean, reason: string | null) => void>>(
    new Map(),
  );
  const earlyActivationSeqByEpochRef = useRef<Map<number, number>>(new Map());
  const flushWaitersRef = useRef<Map<string, (ok: boolean, reason: string | null) => void>>(
    new Map(),
  );
  const mainFlushSeqRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    const detachWaiters = detachWaitersRef.current;
    const flushWaiters = flushWaitersRef.current;
    return () => {
      mountedRef.current = false;
      if (detachTimerRef.current !== null) {
        window.clearTimeout(detachTimerRef.current);
      }
      for (const resolve of detachWaiters.values()) {
        resolve(false, 'Application unmounted.');
      }
      detachWaiters.clear();
      for (const resolve of flushWaiters.values()) {
        resolve(false, 'Application unmounted.');
      }
      flushWaiters.clear();
    };
  }, []);

  const commitSession = useCallback((next: InternalDetachedSession | null) => {
    sessionRef.current = next;
    if (mountedRef.current) {
      setSessionState(next);
    }
    const reg = registryRef.current;
    if (!next) {
      reg.setDetachedPresentationState(null);
      return;
    }
    const hostTabs = reg.documents.filter((doc) => doc.hostId === next.hostId);
    reg.setDetachedPresentationState({
      hostId: next.hostId,
      windowEpoch: next.windowEpoch,
      phase: next.phase,
      syncUncertain: next.phase !== 'detached' || Boolean(next.flushRequestId),
      pendingSyncDocIds:
        next.phase !== 'detached' || next.flushRequestId
          ? hostTabs.map((doc) => doc.id)
          : [],
    });
  }, []);

  const registerHostContext = useCallback((hostId: string, ctx: HostDetachedContext | null) => {
    if (ctx) {
      hostContextsRef.current.set(hostId, ctx);
    } else {
      hostContextsRef.current.delete(hostId);
    }
  }, []);

  const buildEnvelope = useCallback(
    (
      session: InternalDetachedSession,
      overrides?: Partial<DetachedEditorStateEnvelope>,
    ): DetachedEditorStateEnvelope => {
      const reg = registryRef.current;
      const ctx = hostContextsRef.current.get(session.hostId);
      const hostTabs = reg.documents.filter((doc) => doc.hostId === session.hostId);
      const hostPending = reg.pendingOpens.filter((item) => item.hostId === session.hostId);
      const activeTabId =
        reg.activeByHost[session.hostId] ?? hostTabs[0]?.id ?? null;
      const historyByDocId: Record<string, ReturnType<typeof reg.getDocumentHistory>> = {};
      for (const tab of hostTabs) {
        historyByDocId[tab.id] = reg.getDocumentHistory(tab.id);
      }
      const base: DetachedEditorStateEnvelope = {
        windowEpoch: session.windowEpoch,
        stateSeq: session.stateSeq,
        ackedIntentSeq: session.ackedIntentSeq,
        appliedFlushId: session.appliedFlushId,
        flushRequestId: session.flushRequestId,
        presentationPhase: session.phase,
        hostId: session.hostId,
        hostDisplayName: ctx?.host.displayName ?? session.hostDisplayName,
        hostConnected: ctx?.hostConnected ?? false,
        canPromoteToEditable: ctx?.canMutateEditor ?? false,
        canOpenFiles: Boolean(ctx?.sftp && ctx.canMutateEditor),
        currentDirectoryPath: ctx?.currentDirectoryPath ?? null,
        availableFiles: ctx?.availableFiles ?? [],
        activeTransferCount: ctx?.activeTransferCount ?? 0,
        closeAdmissionFrozen: reg.closeAdmissionFrozen,
        editingFrozen: session.phase !== 'detached',
        undoResetNotice: session.undoResetNotice,
        syncError: session.syncError,
        totalOpenCount: reg.documents.length,
        activeTabId,
        error: reg.errorsByHost[session.hostId] ?? null,
        tabs: hostTabs.map(projectTabForDetachedWire),
        pendingOpens: hostPending,
        historyByDocId,
        historyBudget: reg.getHistoryBudgetStats(),
        viewStateByDocId: session.viewStatesByDocId,
        uiState: session.uiState
          ? {
              viewMode: session.uiState.viewMode,
              fontSize: session.uiState.fontSize,
              wordWrap: session.uiState.wordWrap,
            }
          : null,
      };
      return {
        ...base,
        ...overrides,
      };
    },
    [],
  );

  const pushStateToDetached = useCallback(
    async (
      session: InternalDetachedSession,
      options?: { clearCloseRequest?: boolean; flushRequestId?: string | null },
    ): Promise<boolean> => {
      if (session.windowEpoch <= 0) return false;
      stateSeqRef.current += 1;
      const nextSeq = stateSeqRef.current;
      const updated: InternalDetachedSession = {
        ...session,
        stateSeq: nextSeq,
        flushRequestId:
          options?.flushRequestId !== undefined
            ? options.flushRequestId
            : session.flushRequestId,
      };
      commitSession(updated);
      const envelope = buildEnvelope(updated);
      try {
        await transport.syncState(envelope, Boolean(options?.clearCloseRequest));
        return true;
      } catch (err) {
        if (mountedRef.current && sessionRef.current?.windowEpoch === updated.windowEpoch) {
          commitSession({
            ...updated,
            syncError: applicationError(err).message,
          });
        }
        return false;
      }
    },
    [buildEnvelope, commitSession, transport],
  );

  const applyFlushedDocuments = useCallback(
    (
      hostId: string,
      entries: readonly DetachedDocumentFlushEntry[],
      forceFlush: boolean,
    ): { ok: boolean; reason: string | null } => {
      const reg = registryRef.current;
      const hostTabs = reg.documents.filter((doc) => doc.hostId === hostId);
      const nextViewStates: Record<string, unknown> = {
        ...(sessionRef.current?.viewStatesByDocId ?? {}),
      };
      for (const entry of entries) {
        const matched = hostTabs.find((t) => t.id === entry.documentId);
        if (!matched) continue;
        if (entry.viewState !== null && entry.viewState !== undefined) {
          nextViewStates[entry.documentId] = entry.viewState;
          seedRetainedViewState(entry.documentId, entry.viewState);
        }
        if (matched.editable && !matched.disconnected) {
          const syncRes = reg.applyDetachedDraftSync({
            documentId: matched.id,
            hostId: matched.hostId,
            hostSessionId: entry.hostSessionId,
            sftpSessionId: entry.sftpSessionId,
            nextLfText: entry.draftTextLf,
            canUndo: entry.canUndo,
            canRedo: entry.canRedo,
            forceFlush,
          });
          if (!syncRes.ok) {
            return { ok: false, reason: syncRes.reason };
          }
        }
      }
      if (sessionRef.current && sessionRef.current.hostId === hostId) {
        sessionRef.current = {
          ...sessionRef.current,
          viewStatesByDocId: nextViewStates,
        };
      }
      return { ok: true, reason: null };
    },
    [],
  );

  const finalizeReattachToDocked = useCallback(
    async (
      session: InternalDetachedSession,
      options: {
        readonly activeTabId?: string | null;
        readonly viewMode?: ReadOnlyEditorPanelUiState['viewMode'] | null;
        readonly fontSize?: number | null;
        readonly wordWrap?: 'off' | 'on' | null;
        readonly focusMain?: boolean;
        readonly unexpectedNotice?: string | null;
        readonly reason?: 'dock' | 'osClose' | 'hostSwitch';
      },
    ) => {
      const reg = registryRef.current;
      const ctx = hostContextsRef.current.get(session.hostId);
      const hostTabs = reg.documents.filter((doc) => doc.hostId === session.hostId);
      const hasDirtyTabs = hostTabs.some((doc) => doc.dirty);
      const hasProtectedTabs =
        hasDirtyTabs ||
        hostTabs.some(
          (doc) =>
            doc.savePlan !== null ||
            Boolean(doc.conflictRecovery) ||
            doc.lastSettledSave?.outcome === 'outcomeUnknown',
        );
      const isCleanOsClose =
        options.reason === 'osClose' && !hasProtectedTabs && !options.unexpectedNotice;

      if (!isCleanOsClose) {
        for (const tab of hostTabs) {
          reg.captureLocalDraftCheckpoint(tab.id);
          seedRetainedViewState(tab.id, session.viewStatesByDocId[tab.id]);
        }
        if (options.activeTabId && hostTabs.some((t) => t.id === options.activeTabId)) {
          reg.selectDocument(session.hostId, options.activeTabId);
        }
      }

      if (options.viewMode || options.fontSize || options.wordWrap) {
        setUiRestoreByHost((prev) => ({
          ...prev,
          [session.hostId]: {
            viewMode: options.viewMode ?? prev[session.hostId]?.viewMode ?? 'editor',
            fontSize: options.fontSize ?? prev[session.hostId]?.fontSize ?? 13,
            wordWrap: options.wordWrap ?? prev[session.hostId]?.wordWrap ?? 'off',
          },
        }));
      }

      const epochToClose = session.windowEpoch;
      commitSession(null);

      if (isCleanOsClose) {
        reg.closeHostDocuments(session.hostId);
        reg.clearHostError(session.hostId);
        setNotice(null);
      } else {
        ctx?.onRevealDockedEditor();
        if (options.unexpectedNotice) {
          setNotice(options.unexpectedNotice);
        } else if (hasDirtyTabs) {
          setNotice(DETACHED_UNDO_RESET_NOTICE);
        } else {
          setNotice(null);
        }
      }

      if (epochToClose > 0 && !options.unexpectedNotice) {
        try {
          await transport.closeWindow(epochToClose, options.focusMain ?? true);
        } catch {
          // Best-effort close after main dock restoration completed safely.
        }
      }
    },
    [commitSession, transport],
  );

  const requestReattach = useCallback(
    async (reason: 'dock' | 'hostSwitch' = 'dock', focusMain = true): Promise<boolean> => {
      const current = sessionRef.current;
      if (!current) return true;
      const reg = registryRef.current;
      const hostTabs = reg.documents.filter((doc) => doc.hostId === current.hostId);
      const ctx = hostContextsRef.current.get(current.hostId);
      const blockedByRegistry = hostTabs.some(
        (doc) =>
          doc.savePlan !== null ||
          doc.editState === 'savePreparation' ||
          doc.editState === 'cancellingSave' ||
          doc.editState === 'saving' ||
          Boolean(doc.conflictRecovery),
      );
      if (blockedByRegistry || current.detachedConfirmOpen || ctx?.hasUnbypassableGuard) {
        setNotice(
          'Complete or cancel the active Save Approval, Conflict Recovery, or confirmation dialog in the detached editor before docking.',
        );
        return false;
      }

      mainFlushSeqRef.current += 1;
      const flushId = `main-reattach-${current.windowEpoch}-${mainFlushSeqRef.current}`;
      const reattaching: InternalDetachedSession = {
        ...current,
        phase: 'reattaching',
        flushRequestId: flushId,
        syncError: null,
      };
      const waitPromise = new Promise<{ ok: boolean; reason: string | null }>((resolve) => {
        const timerId = window.setTimeout(() => {
          flushWaitersRef.current.delete(flushId);
          resolve({
            ok: false,
            reason:
              'Detached editor window did not flush pending state in time. Your draft remains open in the secondary window.',
          });
        }, REATTACH_FLUSH_TIMEOUT_MS);
        flushWaitersRef.current.set(flushId, (ok, errReason) => {
          window.clearTimeout(timerId);
          flushWaitersRef.current.delete(flushId);
          resolve({ ok, reason: errReason });
        });
      });

      const delivered = await pushStateToDetached(reattaching, { flushRequestId: flushId });
      if (!delivered) {
        flushWaitersRef.current.get(flushId)?.(false, 'Could not reach detached editor window.');
      }

      const outcome = await waitPromise;
      const latest = sessionRef.current;
      if (!latest || latest.windowEpoch !== current.windowEpoch) {
        return true;
      }
      if (!outcome.ok) {
        const restoredDetached: InternalDetachedSession = {
          ...latest,
          phase: 'detached',
          flushRequestId: null,
          syncError: outcome.reason ?? 'Reattach synchronization failed.',
        };
        await pushStateToDetached(restoredDetached, { clearCloseRequest: true, flushRequestId: null });
        setNotice(
          outcome.reason ??
            `Reattach aborted (${reason}): detached editor draft could not be flushed safely.`,
        );
        return false;
      }

      await finalizeReattachToDocked(latest, { focusMain, reason });
      return true;
    },
    [finalizeReattachToDocked, pushStateToDetached],
  );

  const requestDetach = useCallback(
    async (hostId: string): Promise<boolean> => {
      if (!transport.isSupported()) {
        setNotice('Detaching into a native window requires the UBGOps desktop runtime.');
        return false;
      }
      const reg = registryRef.current;
      if (reg.closeAdmissionFrozen) return false;
      const ctx = hostContextsRef.current.get(hostId);
      if (!ctx) return false;

      const hostTabs = reg.documents.filter((doc) => doc.hostId === hostId);
      const hasUnbypassable =
        ctx.hasUnbypassableGuard ||
        hostTabs.some(
          (doc) =>
            doc.savePlan !== null ||
            doc.editState === 'openingForEdit' ||
            doc.editState === 'savePreparation' ||
            doc.editState === 'cancellingSave' ||
            doc.editState === 'saving' ||
            doc.editState === 'reloading' ||
            doc.reloadPending ||
            Boolean(doc.conflictRecovery),
        );
      if (hasUnbypassable) {
        setNotice(
          'Complete or cancel the active Save Approval, operation, or Conflict Recovery before detaching the Editor window.',
        );
        return false;
      }

      const existing = sessionRef.current;
      if (existing && existing.hostId === hostId) {
        // Re-focus already detached window cleanly.
        try {
          await transport.openWindow({
            hostId,
            hostDisplayName: ctx.host.displayName,
            initialState: buildEnvelope(existing),
          });
        } catch {
          // Ignore focus error if already closing.
        }
        return true;
      }
      if (existing && existing.hostId !== hostId) {
        const reattached = await requestReattach('hostSwitch', false);
        if (!reattached) {
          return false;
        }
      }

      onClearHostEditorNotice?.();
      setNotice(null);

      // Capture pre-detach checkpoints and live view states before mounting secondary window.
      const viewStates = ctx.panelRef.current?.captureViewStates() ?? {};
      const uiState = ctx.panelRef.current?.getUiState() ?? null;
      for (const tab of hostTabs) {
        reg.captureLocalDraftCheckpoint(tab.id);
      }

      const pendingSession: InternalDetachedSession = {
        hostId,
        hostDisplayName: ctx.host.displayName,
        windowEpoch: 0,
        phase: 'detaching',
        stateSeq: 1,
        lastIntentSeq: 0,
        ackedIntentSeq: 0,
        appliedFlushId: null,
        flushRequestId: null,
        syncError: null,
        undoResetNotice: hostTabs.some((doc) => doc.dirty) ? DETACHED_UNDO_RESET_NOTICE : null,
        detachedConfirmOpen: false,
        viewStatesByDocId: viewStates,
        uiState,
      };
      stateSeqRef.current = 1;
      commitSession(pendingSession);

      let openResult: OpenDetachedEditorWindowResult;
      try {
        const initialEnvelope = buildEnvelope({
          ...pendingSession,
          windowEpoch: 1,
          stateSeq: 1,
        });
        openResult = await transport.openWindow({
          hostId,
          hostDisplayName: ctx.host.displayName,
          initialState: initialEnvelope,
        });
      } catch (err) {
        commitSession(null);
        setNotice(
          `Could not open secondary Monaco window (${applicationError(err).message}). Docked editor retained.`,
        );
        return false;
      }

      const activeEpoch = openResult.windowEpoch;
      const earlyAckSeq = earlyActivationSeqByEpochRef.current.get(activeEpoch) ?? 0;
      for (const staleEpoch of Array.from(earlyActivationSeqByEpochRef.current.keys())) {
        if (staleEpoch <= activeEpoch) {
          earlyActivationSeqByEpochRef.current.delete(staleEpoch);
        }
      }
      const epochSession: InternalDetachedSession = {
        ...pendingSession,
        windowEpoch: activeEpoch,
        lastIntentSeq: Math.max(pendingSession.lastIntentSeq, earlyAckSeq),
        ackedIntentSeq: Math.max(pendingSession.ackedIntentSeq, earlyAckSeq),
      };
      commitSession(epochSession);

      const activationOutcome =
        earlyAckSeq > 0
          ? { ok: true, reason: null }
          : await new Promise<{ ok: boolean; reason: string | null }>((resolve) => {
              const timerId = window.setTimeout(() => {
                detachWaitersRef.current.delete(activeEpoch);
                resolve({
                  ok: false,
                  reason:
                    'Secondary editor window did not confirm readiness within 8 seconds. Docked editor restored cleanly.',
                });
              }, DETACH_READY_TIMEOUT_MS);
              detachTimerRef.current = timerId;
              detachWaitersRef.current.set(activeEpoch, (ok, reason) => {
                window.clearTimeout(timerId);
                if (detachTimerRef.current === timerId) {
                  detachTimerRef.current = null;
                }
                detachWaitersRef.current.delete(activeEpoch);
                resolve({ ok, reason });
              });
            });

      if (!activationOutcome.ok) {
        if (sessionRef.current?.windowEpoch === activeEpoch) {
          commitSession(null);
        }
        try {
          await transport.closeWindow(activeEpoch, true);
        } catch {
          // Best-effort cleanup of half-initialized secondary window.
        }
        setNotice(
          activationOutcome.reason ??
            'Secondary editor initialization did not complete cleanly; docked editor restored.',
        );
        return false;
      }

      // Destination confirmed ready: safely dispose docked Monaco models in main so zero dual
      // writable surfaces remain active.
      for (const tab of reg.documents.filter((doc) => doc.hostId === hostId)) {
        disposeReadOnlyModelIfLoaded(tab.id);
      }

      const activeSession: InternalDetachedSession = {
        ...(sessionRef.current ?? epochSession),
        windowEpoch: activeEpoch,
        phase: 'detached',
      };
      await pushStateToDetached(activeSession, { flushRequestId: null });
      return true;
    },
    [
      buildEnvelope,
      commitSession,
      onClearHostEditorNotice,
      pushStateToDetached,
      requestReattach,
      transport,
    ],
  );

  const flushDetachedForWindowClose = useCallback(async (): Promise<{
    readonly ok: boolean;
    readonly reason: string | null;
  }> => {
    const current = sessionRef.current;
    if (!current || current.windowEpoch <= 0) {
      return { ok: true, reason: null };
    }
    mainFlushSeqRef.current += 1;
    const flushId = `winclose-${current.windowEpoch}-${mainFlushSeqRef.current}`;
    const waitPromise = new Promise<{ ok: boolean; reason: string | null }>((resolve) => {
      const timerId = window.setTimeout(() => {
        flushWaitersRef.current.delete(flushId);
        resolve({
          ok: false,
          reason:
            'Detached editor window did not finish flushing edits before application close.',
        });
      }, WINDOW_CLOSE_FLUSH_TIMEOUT_MS);
      flushWaitersRef.current.set(flushId, (ok, errReason) => {
        window.clearTimeout(timerId);
        flushWaitersRef.current.delete(flushId);
        resolve({ ok, reason: errReason });
      });
    });

    const pushed = await pushStateToDetached(current, { flushRequestId: flushId });
    if (!pushed) {
      flushWaitersRef.current.get(flushId)?.(
        false,
        'Could not contact detached editor window for close flush.',
      );
    }
    return waitPromise;
  }, [pushStateToDetached]);

  const handleIntentEnvelope = useCallback(
    async (incoming: DetachedEditorIntentEnvelope) => {
      const current = sessionRef.current;
      if (
        incoming.intent.kind === 'activationAck' &&
        incoming.windowEpoch > 0 &&
        current?.phase === 'detaching' &&
        current.windowEpoch === 0
      ) {
        const prevEarly = earlyActivationSeqByEpochRef.current.get(incoming.windowEpoch) ?? 0;
        if (incoming.seq > prevEarly) {
          earlyActivationSeqByEpochRef.current.set(incoming.windowEpoch, incoming.seq);
        }
        return;
      }
      if (!current || incoming.windowEpoch !== current.windowEpoch) {
        return;
      }
      if (incoming.seq <= current.lastIntentSeq) {
        return;
      }
      const nextSessionBase: InternalDetachedSession = {
        ...current,
        lastIntentSeq: incoming.seq,
        ackedIntentSeq: Math.max(current.ackedIntentSeq, incoming.seq),
      };
      sessionRef.current = nextSessionBase;

      const reg = registryRef.current;
      const ctx = hostContextsRef.current.get(current.hostId);
      const intent = incoming.intent;
      const isDocOnDetachedHost = (docId: string) =>
        reg.documents.some((doc) => doc.id === docId && doc.hostId === current.hostId);

      switch (intent.kind) {
        case 'activationAck': {
          detachWaitersRef.current.get(incoming.windowEpoch)?.(true, null);
          break;
        }
        case 'syncDraftBuffer': {
          if (!isDocOnDetachedHost(intent.documentId)) return;
          if (intent.viewState !== null && intent.viewState !== undefined) {
            nextSessionBase.viewStatesByDocId = {
              ...nextSessionBase.viewStatesByDocId,
              [intent.documentId]: intent.viewState,
            };
            seedRetainedViewState(intent.documentId, intent.viewState);
          }
          const syncRes = reg.applyDetachedDraftSync({
            documentId: intent.documentId,
            hostId: current.hostId,
            hostSessionId: intent.hostSessionId,
            sftpSessionId: intent.sftpSessionId,
            nextLfText: intent.draftTextLf,
            canUndo: intent.canUndo,
            canRedo: intent.canRedo,
          });
          if (intent.flushId) {
            const flushedSession: InternalDetachedSession = {
              ...nextSessionBase,
              appliedFlushId: intent.flushId,
              syncError: syncRes.ok ? null : (syncRes.reason ?? 'Draft sync rejected.'),
            };
            await pushStateToDetached(flushedSession, { flushRequestId: null });
          } else {
            commitSession({
              ...nextSessionBase,
              syncError: syncRes.ok ? null : syncRes.reason,
            });
          }
          break;
        }
        case 'flushResponse': {
          const forceFlush = reg.closeAdmissionFrozen;
          const flushOutcome = applyFlushedDocuments(current.hostId, intent.documents, forceFlush);
          if (flushOutcome.ok && intent.viewMode && intent.fontSize && intent.wordWrap) {
            sessionRef.current = {
              ...(sessionRef.current ?? nextSessionBase),
              uiState: {
                viewMode: intent.viewMode,
                fontSize: intent.fontSize,
                wordWrap: intent.wordWrap,
              },
            };
          }
          if (intent.activeTabId && isDocOnDetachedHost(intent.activeTabId)) {
            reg.selectDocument(current.hostId, intent.activeTabId);
          }
          flushWaitersRef.current.get(intent.flushId)?.(flushOutcome.ok, flushOutcome.reason);
          if (flushOutcome.ok && !flushWaitersRef.current.has(intent.flushId)) {
            await pushStateToDetached(
              {
                ...(sessionRef.current ?? nextSessionBase),
                appliedFlushId: intent.flushId,
                flushRequestId: null,
                syncError: null,
              },
              { flushRequestId: null },
            );
          }
          break;
        }
        case 'requestReattach': {
          const hostTabs = reg.documents.filter((doc) => doc.hostId === current.hostId);
          const blocked = hostTabs.some(
            (doc) =>
              doc.savePlan !== null ||
              doc.editState === 'savePreparation' ||
              doc.editState === 'cancellingSave' ||
              doc.editState === 'saving' ||
              Boolean(doc.conflictRecovery),
          );
          if (blocked || reg.closeAdmissionFrozen) {
            await pushStateToDetached(
              {
                ...nextSessionBase,
                phase: 'detached',
                appliedFlushId: intent.flushId,
                syncError:
                  'Complete or cancel the active Save Approval, save operation, or Conflict Recovery before closing or docking the editor window.',
              },
              { clearCloseRequest: true, flushRequestId: null },
            );
            return;
          }
          const flushOutcome = applyFlushedDocuments(current.hostId, intent.documents, false);
          if (!flushOutcome.ok) {
            await pushStateToDetached(
              {
                ...nextSessionBase,
                phase: 'detached',
                appliedFlushId: intent.flushId,
                syncError: flushOutcome.reason ?? 'Could not synchronize detached buffer.',
              },
              { clearCloseRequest: true, flushRequestId: null },
            );
            return;
          }
          const resolvedSession: InternalDetachedSession = {
            ...(sessionRef.current ?? nextSessionBase),
            appliedFlushId: intent.flushId,
            syncError: null,
          };
          commitSession(resolvedSession);
          await finalizeReattachToDocked(resolvedSession, {
            activeTabId: intent.activeTabId,
            viewMode: intent.viewMode,
            fontSize: intent.fontSize,
            wordWrap: intent.wordWrap,
            focusMain: true,
            reason: intent.reason,
          });
          break;
        }
        case 'selectTab': {
          if (isDocOnDetachedHost(intent.documentId)) {
            reg.selectDocument(current.hostId, intent.documentId);
          }
          break;
        }
        case 'changeLanguage': {
          if (isDocOnDetachedHost(intent.documentId)) {
            reg.setDocumentLanguage(intent.documentId, intent.languageId);
          }
          break;
        }
        case 'promoteToEditable': {
          if (!isDocOnDetachedHost(intent.documentId)) return;
          if (
            ctx?.sftp &&
            ctx.canMutateEditor &&
            ctx.sftp.hostSessionId === intent.hostSessionId &&
            ctx.sftp.id === intent.sftpSessionId
          ) {
            await reg.promoteToEditable(intent.documentId, ctx.sftp);
          }
          break;
        }
        case 'prepareSave': {
          if (!isDocOnDetachedHost(intent.documentId)) return;
          const syncRes = reg.applyDetachedDraftSync({
            documentId: intent.documentId,
            hostId: current.hostId,
            hostSessionId: intent.hostSessionId,
            sftpSessionId: intent.sftpSessionId,
            nextLfText: intent.draftTextLf,
            canUndo: intent.canUndo,
            canRedo: intent.canRedo,
          });
          if (!syncRes.ok || syncRes.appliedBufferGeneration === null) {
            await pushStateToDetached({
              ...nextSessionBase,
              appliedFlushId: intent.flushId,
              syncError: syncRes.reason ?? 'Save aborted: failed to synchronize latest buffer.',
            });
            return;
          }
          if (
            !ctx?.sftp ||
            !ctx.canMutateEditor ||
            ctx.sftp.hostSessionId !== intent.hostSessionId ||
            ctx.sftp.id !== intent.sftpSessionId
          ) {
            await pushStateToDetached({
              ...nextSessionBase,
              appliedFlushId: intent.flushId,
              syncError: 'Save aborted: SFTP authority is no longer active on this host.',
            });
            return;
          }
          const plan = await reg.prepareSave(intent.documentId, ctx.sftp);
          const updatedTab = registryRef.current.documents.find((d) => d.id === intent.documentId);
          const handledViaTabState = Boolean(
            plan || updatedTab?.conflictRecovery || updatedTab?.editError,
          );
          const latest = sessionRef.current ?? nextSessionBase;
          await pushStateToDetached({
            ...latest,
            appliedFlushId: intent.flushId,
            syncError: handledViaTabState ? null : latest.syncError,
          });
          break;
        }
        case 'cancelSaveApproval': {
          if (isDocOnDetachedHost(intent.documentId)) {
            await reg.cancelSavePreparation(intent.documentId);
          }
          break;
        }
        case 'approveSave': {
          if (!isDocOnDetachedHost(intent.documentId)) return;
          const tab = reg.documents.find((doc) => doc.id === intent.documentId);
          if (
            !tab ||
            !tab.savePlan ||
            tab.bufferGeneration !== intent.expectedBufferGeneration ||
            !ctx?.sftp ||
            !ctx.canMutateEditor ||
            ctx.sftp.hostSessionId !== intent.hostSessionId ||
            ctx.sftp.id !== intent.sftpSessionId
          ) {
            return;
          }
          await reg.executeSave(intent.documentId, ctx.sftp);
          break;
        }
        case 'reloadDocument': {
          if (!isDocOnDetachedHost(intent.documentId)) return;
          if (
            ctx?.sftp &&
            ctx.canMutateEditor &&
            ctx.sftp.hostSessionId === intent.hostSessionId &&
            ctx.sftp.id === intent.sftpSessionId
          ) {
            await reg.reloadDocument(intent.documentId, ctx.sftp, {
              allowDirtyDiscard: intent.allowDirtyDiscard,
            });
          }
          break;
        }
        case 'discardChanges': {
          if (!isDocOnDetachedHost(intent.documentId)) return;
          const tab = reg.documents.find((doc) => doc.id === intent.documentId);
          if (!tab || tab.bufferGeneration !== intent.expectedBufferGeneration) return;
          await reg.discardChanges(intent.documentId);
          break;
        }
        case 'closeTab': {
          if (!isDocOnDetachedHost(intent.documentId)) return;
          reg.closeDocument(intent.documentId, { confirmDiscard: intent.forceDiscard });
          break;
        }
        case 'closeAllHostTabs': {
          if (reg.closeHostDocuments(current.hostId, { confirmDiscard: intent.forceDiscard })) {
            reg.clearHostError(current.hostId);
          }
          break;
        }
        case 'startConflictRecovery': {
          if (!isDocOnDetachedHost(intent.documentId)) return;
          if (
            ctx?.sftp &&
            ctx.canMutateEditor &&
            ctx.sftp.hostSessionId === intent.hostSessionId &&
            ctx.sftp.id === intent.sftpSessionId
          ) {
            await reg.startConflictRecovery(intent.documentId, ctx.sftp);
          }
          break;
        }
        case 'updateConflictRecoveryDraft': {
          if (!isDocOnDetachedHost(intent.documentId)) return;
          reg.updateConflictRecoveryDraft(intent.documentId, intent.recoveryId, intent.patch);
          break;
        }
        case 'applyConflictRecovery': {
          if (!isDocOnDetachedHost(intent.documentId)) return;
          reg.applyConflictRecovery(intent.documentId, {
            recoveryId: intent.recoveryId,
            resolvedText: intent.resolvedText,
            unresolvedCount: intent.unresolvedCount,
            expectedBufferGeneration: intent.expectedBufferGeneration,
            expectedHostSessionId: intent.expectedHostSessionId,
            expectedSftpSessionId: intent.expectedSftpSessionId,
            expectedRemoteDocumentId: intent.expectedRemoteDocumentId,
          });
          break;
        }
        case 'cancelConflictRecovery': {
          if (isDocOnDetachedHost(intent.documentId)) {
            await reg.cancelConflictRecovery(intent.documentId);
          }
          break;
        }
        case 'restoreHistoryVersion': {
          if (!isDocOnDetachedHost(intent.documentId)) return;
          reg.restoreHistoryVersion(intent.documentId, intent.versionId, {
            expectedBufferGeneration: intent.expectedBufferGeneration,
            expectedHostSessionId: intent.expectedHostSessionId,
            expectedSftpSessionId: intent.expectedSftpSessionId,
          });
          break;
        }
        case 'openQuickFile': {
          if (
            ctx?.sftp &&
            ctx.canMutateEditor &&
            ctx.availableFiles.some((file) => file.path === intent.path)
          ) {
            await reg.openDocument(ctx.sftp, intent.path);
          }
          break;
        }
        case 'cancelPendingOpen': {
          await reg.cancelOpen(current.hostId, intent.requestId);
          break;
        }
        case 'dismissError': {
          reg.clearHostError(current.hostId);
          break;
        }
        case 'revealFilesInMain': {
          ctx?.onRevealFiles();
          break;
        }
        case 'reportConfirmDialogOpen': {
          if (intent.open !== nextSessionBase.detachedConfirmOpen) {
            commitSession({
              ...nextSessionBase,
              detachedConfirmOpen: intent.open,
            });
          }
          break;
        }
      }
    },
    [
      applyFlushedDocuments,
      commitSession,
      finalizeReattachToDocked,
      pushStateToDetached,
    ],
  );

  const handleLifecycleEvent = useCallback(
    async (event: EditorWindowLifecycleEvent) => {
      const current = sessionRef.current;
      if (!current || event.windowEpoch !== current.windowEpoch) {
        return;
      }
      if (event.kind === 'destroyedUnexpectedly') {
        detachWaitersRef.current.get(event.windowEpoch)?.(
          false,
          UNEXPECTED_DESTROY_NOTICE,
        );
        for (const [flushId, resolve] of flushWaitersRef.current.entries()) {
          flushWaitersRef.current.delete(flushId);
          resolve(false, UNEXPECTED_DESTROY_NOTICE);
        }
        if (sessionRef.current?.windowEpoch === event.windowEpoch) {
          await finalizeReattachToDocked(sessionRef.current, {
            focusMain: true,
            unexpectedNotice: UNEXPECTED_DESTROY_NOTICE,
          });
        }
      }
    },
    [finalizeReattachToDocked],
  );

  const handleIntentRef = useRef(handleIntentEnvelope);
  const handleLifecycleRef = useRef(handleLifecycleEvent);
  useLayoutEffect(() => {
    handleIntentRef.current = handleIntentEnvelope;
    handleLifecycleRef.current = handleLifecycleEvent;
  }, [handleIntentEnvelope, handleLifecycleEvent]);

  useEffect(() => {
    if (!transport.isSupported()) return;
    let disposed = false;
    let unlistenIntent: (() => void) | null = null;
    let unlistenLifecycle: (() => void) | null = null;

    void Promise.all([
      transport.listenIntent((env) => {
        if (!disposed) void handleIntentRef.current(env);
      }),
      transport.listenLifecycle((ev) => {
        if (!disposed) void handleLifecycleRef.current(ev);
      }),
    ]).then(([uIntent, uLifecycle]) => {
      if (disposed) {
        uIntent();
        uLifecycle();
      } else {
        unlistenIntent = uIntent;
        unlistenLifecycle = uLifecycle;
      }
    });

    return () => {
      disposed = true;
      unlistenIntent?.();
      unlistenLifecycle?.();
    };
  }, [transport]);

  // Synchronize registry/connection/history/closeFreeze updates to active detached window.
  const activeDetachedHostId = sessionState?.hostId ?? null;
  const activeDetachedPhase = sessionState?.phase ?? null;
  const activeDetachedEpoch = sessionState?.windowEpoch ?? 0;

  const notifyHostContextUpdated = useCallback(
    (hostId: string) => {
      const current = sessionRef.current;
      if (
        !current ||
        current.hostId !== hostId ||
        current.phase !== 'detached' ||
        current.windowEpoch <= 0
      ) {
        return;
      }
      void pushStateToDetached(current);
    },
    [pushStateToDetached],
  );

  useEffect(() => {
    if (!activeDetachedHostId || activeDetachedPhase !== 'detached' || activeDetachedEpoch <= 0) {
      return;
    }
    const current = sessionRef.current;
    if (!current || current.windowEpoch !== activeDetachedEpoch) return;
    void pushStateToDetached(current);
  }, [
    activeDetachedHostId,
    activeDetachedPhase,
    activeDetachedEpoch,
    registry.documents,
    registry.pendingOpens,
    registry.activeByHost,
    registry.errorsByHost,
    registry.historyRevision,
    registry.closeAdmissionFrozen,
    pushStateToDetached,
  ]);

  const detachedTabs: readonly ReadOnlyDocumentTab[] = sessionState
    ? registry.documents.filter((doc) => doc.hostId === sessionState.hostId)
    : [];

  return {
    detachedHostId: sessionState?.hostId ?? null,
    phase: (sessionState?.phase ?? 'docked') as 'docked' | 'detaching' | 'detached' | 'reattaching',
    notice,
    dismissNotice: useCallback(() => setNotice(null), []),
    detachedTabCount: detachedTabs.length,
    detachedDirtyCount: detachedTabs.filter((t) => t.dirty).length,
    detachedConfirmOpen: sessionState?.detachedConfirmOpen ?? false,
    initialUiStateByHost: uiRestoreByHost,
    registerHostContext,
    notifyHostContextUpdated,
    requestDetach,
    requestReattach,
    focusDetachedWindow: useCallback(async () => {
      const current = sessionRef.current;
      if (!current) return;
      const ctx = hostContextsRef.current.get(current.hostId);
      if (!ctx) return;
      try {
        const res = await transport.openWindow({
          hostId: current.hostId,
          hostDisplayName: ctx.host.displayName,
          initialState: buildEnvelope(current),
        });
        const latest = sessionRef.current;
        if (latest && res.windowEpoch !== latest.windowEpoch) {
          stateSeqRef.current = 1;
          commitSession({
            ...latest,
            windowEpoch: res.windowEpoch,
            stateSeq: 1,
            lastIntentSeq: 0,
            ackedIntentSeq: 0,
          });
        }
      } catch {
        // Ignore if window already closing.
      }
    }, [buildEnvelope, commitSession, transport]),
    flushDetachedForWindowClose,
    closeIfBoundToDeletedHost: useCallback(
      async (hostId: string) => {
        const current = sessionRef.current;
        if (!current || current.hostId !== hostId) return;
        const epochToClose = current.windowEpoch;
        commitSession(null);
        if (epochToClose > 0) {
          try {
            await transport.closeWindow(epochToClose, true);
          } catch {
            // Ignore close error during host deletion.
          }
        }
      },
      [commitSession, transport],
    ),
  };
}
