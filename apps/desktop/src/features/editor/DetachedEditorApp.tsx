import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { listen } from '@tauri-apps/api/event';
import { Notice, Spinner } from '@ubgops/ui';
import { applicationError, detachedEditorApi } from '../../api/client';
import { isBrowserReloadOrNavigationKey } from '../../browserNavigationGuard';
import {
  ReadOnlyEditorPanel,
  type ReadOnlyEditorPanelHandle,
} from './ReadOnlyEditorPanel';
import type { ReadOnlyDocumentTab } from './ReadOnlyEditorRegistry';
import {
  EDITOR_WINDOW_CLOSE_REQUESTED_EVENT,
  EDITOR_WINDOW_LIFECYCLE_EVENT,
  EDITOR_WINDOW_STATE_EVENT,
  type DetachedDocumentFlushEntry,
  type DetachedEditorIntent,
  type DetachedEditorIntentEnvelope,
  type DetachedEditorReadyAck,
  type DetachedEditorStateEnvelope,
  type EditorWindowCloseRequestedPayload,
  type EditorWindowLifecycleEvent,
} from './detachedEditorProtocol';
import {
  clearAllRetainedViewStates,
  disposeAllLoadedModelsIfLoaded,
  disposeReadOnlyModelIfLoaded,
  getLoadedModelCountIfLoaded,
  seedRetainedViewState,
} from './monacoViewStateCache';

const DRAFT_SYNC_DEBOUNCE_MS = 50;
const BARRIER_ACK_TIMEOUT_MS = 3_000;
const SAVE_PREPARE_ACK_TIMEOUT_MS = 15_000;

export interface DetachedEditorWindowTransport {
  readonly signalReady: () => Promise<DetachedEditorReadyAck>;
  readonly dispatchIntent: (envelope: DetachedEditorIntentEnvelope) => Promise<void>;
  readonly listenState: (
    handler: (envelope: DetachedEditorStateEnvelope) => void,
  ) => Promise<() => void>;
  readonly listenCloseRequested: (
    handler: (payload: EditorWindowCloseRequestedPayload) => void,
  ) => Promise<() => void>;
  readonly listenLifecycle?: (
    handler: (event: EditorWindowLifecycleEvent) => void,
  ) => Promise<() => void>;
}

const tauriDetachedTransport: DetachedEditorWindowTransport = {
  signalReady: () => detachedEditorApi.signalReady(),
  dispatchIntent: (envelope) => detachedEditorApi.dispatchIntent(envelope),
  listenState: (handler) =>
    listen<DetachedEditorStateEnvelope>(EDITOR_WINDOW_STATE_EVENT, (event) => {
      handler(event.payload);
    }),
  listenCloseRequested: (handler) =>
    listen<EditorWindowCloseRequestedPayload>(EDITOR_WINDOW_CLOSE_REQUESTED_EVENT, (event) => {
      handler(event.payload);
    }),
  listenLifecycle: (handler) =>
    listen<EditorWindowLifecycleEvent>(EDITOR_WINDOW_LIFECYCLE_EVENT, (event) => {
      handler(event.payload);
    }),
};

interface LocalDraftOverlay {
  readonly draftText: string;
  readonly dirty: boolean;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly baseBufferGeneration: number;
}

interface PendingFlushWaiter {
  readonly resolve: (ok: boolean, errorMessage: string | null, retired?: boolean) => void;
  readonly timerId: number;
}

export default function DetachedEditorApp({
  transport = tauriDetachedTransport,
}: {
  readonly transport?: DetachedEditorWindowTransport;
}) {
  const [envelope, setEnvelope] = useState<DetachedEditorStateEnvelope | null>(null);
  const [bootError, setBootError] = useState<string | null>(null);
  const [retiredEpoch, setRetiredEpoch] = useState<number>(0);
  const [localBarrierFrozen, setLocalBarrierFrozen] = useState(false);
  const [localSyncError, setLocalSyncError] = useState<string | null>(null);
  const [pendingRetryAction, setPendingRetryAction] = useState<(() => void) | null>(null);
  const [localUndoNoticeDismissedEpoch, setLocalUndoNoticeDismissedEpoch] = useState<number | null>(
    null,
  );
  const [localDraftOverlays, setLocalDraftOverlays] = useState<
    Readonly<Record<string, LocalDraftOverlay>>
  >({});

  const envelopeRef = useRef<DetachedEditorStateEnvelope | null>(null);
  const panelRef = useRef<ReadOnlyEditorPanelHandle | null>(null);
  const currentEpochRef = useRef<number>(0);
  const retiredEpochRef = useRef<number>(0);
  const lastAppliedStateSeqRef = useRef<number>(0);
  const localIntentSeqRef = useRef<number>(0);
  const ackedEpochSentRef = useRef<number>(0);
  const knownDocIdsRef = useRef<Set<string>>(new Set());
  const seededDocsRef = useRef<Set<string>>(new Set());
  const prevModelRevByDocRef = useRef<Map<string, number>>(new Map());
  const lastSentEditSeqByDocRef = useRef<Map<string, number>>(new Map());
  const localDraftOverlayRef = useRef<Map<string, LocalDraftOverlay>>(new Map());
  const syncTimersByDocRef = useRef<Map<string, number>>(new Map());
  const handledFlushIdsRef = useRef<Set<string>>(new Set());
  const flushWaitersRef = useRef<Map<string, PendingFlushWaiter>>(new Map());
  const localFlushSeqRef = useRef<number>(0);
  const activePrepareSaveDocsRef = useRef<Set<string>>(new Set());
  const mountedRef = useRef(true);
  const requestReattachRef = useRef<(reason: 'dock' | 'osClose') => void>(() => {});
  const lastReportedConfirmOpenRef = useRef<boolean>(false);

  const retireActivePresentation = useCallback((epochToRetire: number) => {
    retiredEpochRef.current = Math.max(retiredEpochRef.current, epochToRetire);
    if (epochToRetire > 0 && epochToRetire < currentEpochRef.current) {
      return;
    }
    currentEpochRef.current = Math.max(currentEpochRef.current, retiredEpochRef.current);
    for (const timerId of syncTimersByDocRef.current.values()) {
      window.clearTimeout(timerId);
    }
    syncTimersByDocRef.current.clear();
    for (const waiter of flushWaitersRef.current.values()) {
      window.clearTimeout(waiter.timerId);
      waiter.resolve(false, null, true);
    }
    flushWaitersRef.current.clear();
    for (const doc of envelopeRef.current?.tabs ?? []) {
      disposeReadOnlyModelIfLoaded(doc.id);
    }
    for (const docId of knownDocIdsRef.current) {
      disposeReadOnlyModelIfLoaded(docId);
    }
    disposeAllLoadedModelsIfLoaded();
    clearAllRetainedViewStates();
    knownDocIdsRef.current.clear();
    seededDocsRef.current.clear();
    prevModelRevByDocRef.current.clear();
    lastSentEditSeqByDocRef.current.clear();
    localDraftOverlayRef.current.clear();
    handledFlushIdsRef.current.clear();
    lastReportedConfirmOpenRef.current = false;
    envelopeRef.current = null;
    if (mountedRef.current) {
      setEnvelope(null);
      setLocalDraftOverlays({});
      setLocalSyncError(null);
      setPendingRetryAction(null);
      setLocalBarrierFrozen(false);
      setBootError(null);
      setRetiredEpoch(retiredEpochRef.current);
    }
  }, []);

  useEffect(() => {
    const suppressNativeContextMenu = (event: MouseEvent) => {
      if (event.defaultPrevented) return;
      const target = event.target;
      if (
        target instanceof Element &&
        target.closest('input, textarea, [contenteditable="true"], [contenteditable=""], .monaco-editor')
      ) {
        return;
      }
      event.preventDefault();
    };
    document.addEventListener('contextmenu', suppressNativeContextMenu);
    return () => {
      document.removeEventListener('contextmenu', suppressNativeContextMenu);
    };
  }, []);

  useEffect(() => {
    const guardBrowserReloadAndNav = (event: KeyboardEvent) => {
      if (isBrowserReloadOrNavigationKey(event)) {
        event.preventDefault();
      }
    };
    window.addEventListener('keydown', guardBrowserReloadAndNav, true);
    return () => {
      window.removeEventListener('keydown', guardBrowserReloadAndNav, true);
    };
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    const syncTimers = syncTimersByDocRef.current;
    const flushWaiters = flushWaitersRef.current;
    return () => {
      mountedRef.current = false;
      for (const timerId of syncTimers.values()) {
        window.clearTimeout(timerId);
      }
      syncTimers.clear();
      for (const waiter of flushWaiters.values()) {
        window.clearTimeout(waiter.timerId);
        waiter.resolve(false, 'Detached editor window unmounted.');
      }
      flushWaiters.clear();
      for (const doc of envelopeRef.current?.tabs ?? []) {
        disposeReadOnlyModelIfLoaded(doc.id);
      }
      disposeAllLoadedModelsIfLoaded();
      clearAllRetainedViewStates();
    };
  }, []);

  const clearDocSyncTimer = useCallback((documentId: string) => {
    const timer = syncTimersByDocRef.current.get(documentId);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      syncTimersByDocRef.current.delete(documentId);
    }
  }, []);

  const nextFlushId = useCallback((prefix: string) => {
    localFlushSeqRef.current += 1;
    return `detached-${prefix}-${currentEpochRef.current}-${localFlushSeqRef.current}`;
  }, []);

  const sendIntent = useCallback(
    async (intent: DetachedEditorIntent): Promise<number | null> => {
      const epoch = currentEpochRef.current;
      if (epoch <= 0 || epoch <= retiredEpochRef.current || envelopeRef.current === null) {
        return null;
      }
      localIntentSeqRef.current += 1;
      const seq = localIntentSeqRef.current;
      await transport.dispatchIntent({
        windowEpoch: epoch,
        seq,
        intent,
      });
      return seq;
    },
    [transport],
  );

  const collectFlushDocuments = useCallback(
    (docs: readonly ReadOnlyDocumentTab[]): DetachedDocumentFlushEntry[] => {
      const viewStates = panelRef.current?.captureViewStates() ?? {};
      return docs.map((tab) => {
        const liveText =
          panelRef.current?.getLiveDraftSnapshot(tab.id) ??
          localDraftOverlayRef.current.get(tab.id)?.draftText ??
          (tab.editable ? tab.draftText : tab.text);
        const overlay = localDraftOverlayRef.current.get(tab.id);
        return {
          documentId: tab.id,
          hostSessionId: tab.hostSessionId,
          sftpSessionId: tab.sftpSessionId,
          draftTextLf: liveText,
          baseBufferGeneration: tab.bufferGeneration,
          canUndo: overlay?.canUndo ?? tab.canUndo,
          canRedo: overlay?.canRedo ?? tab.canRedo,
          viewState: viewStates[tab.id] ?? null,
        };
      });
    },
    [],
  );

  const awaitFlushAck = useCallback(
    (
      flushId: string,
      timeoutMs: number = BARRIER_ACK_TIMEOUT_MS,
    ): Promise<{ ok: boolean; error: string | null; retired?: boolean }> => {
      return new Promise((resolve) => {
        const timerId = window.setTimeout(() => {
          flushWaitersRef.current.delete(flushId);
          resolve({
            ok: false,
            error:
              'Main workspace did not acknowledge state synchronization in time. Local draft is preserved.',
          });
        }, timeoutMs);
        flushWaitersRef.current.set(flushId, {
          timerId,
          resolve: (ok, errorMessage, retired) => {
            window.clearTimeout(timerId);
            flushWaitersRef.current.delete(flushId);
            resolve({ ok, error: errorMessage, retired });
          },
        });
      });
    },
    [],
  );

  const syncDocBeforeAction = useCallback(
    async (
      documentId: string,
      actionName: string,
      keepFrozenOnSuccess = false,
    ): Promise<ReadOnlyDocumentTab | null> => {
      const env = envelopeRef.current;
      const startedEpoch = currentEpochRef.current;
      const tab = env?.tabs.find((item) => item.id === documentId);
      if (!env || !tab || startedEpoch <= retiredEpochRef.current) return null;

      clearDocSyncTimer(documentId);
      if (!tab.editable) {
        return tab;
      }

      setLocalBarrierFrozen(true);
      setLocalSyncError(null);
      setPendingRetryAction(null);

      const liveText =
        panelRef.current?.getLiveDraftSnapshot(tab.id) ??
        localDraftOverlayRef.current.get(tab.id)?.draftText ??
        tab.draftText;
      const overlay = localDraftOverlayRef.current.get(tab.id);
      localDraftOverlayRef.current.set(documentId, {
        draftText: liveText,
        dirty: liveText !== tab.baselineText,
        canUndo: overlay?.canUndo ?? tab.canUndo,
        canRedo: overlay?.canRedo ?? tab.canRedo,
        baseBufferGeneration: tab.bufferGeneration,
      });

      const flushId = nextFlushId(actionName);
      const waitPromise = awaitFlushAck(flushId);
      try {
        const seq = await sendIntent({
          kind: 'syncDraftBuffer',
          documentId,
          hostSessionId: tab.hostSessionId,
          sftpSessionId: tab.sftpSessionId,
          draftTextLf: liveText,
          baseBufferGeneration: tab.bufferGeneration,
          canUndo: overlay?.canUndo ?? tab.canUndo,
          canRedo: overlay?.canRedo ?? tab.canRedo,
          viewState: panelRef.current?.captureViewStates()[documentId] ?? null,
          flushId,
        });
        if (seq !== null) {
          lastSentEditSeqByDocRef.current.set(documentId, seq);
        }
      } catch (reason) {
        flushWaitersRef.current.get(flushId)?.resolve(false, applicationError(reason).message);
        if (
          mountedRef.current &&
          currentEpochRef.current === startedEpoch &&
          retiredEpochRef.current < startedEpoch
        ) {
          setLocalBarrierFrozen(false);
          setLocalSyncError(`Could not synchronize before ${actionName}: ${applicationError(reason).message}`);
        }
        return null;
      }

      const outcome = await waitPromise;
      if (
        !mountedRef.current ||
        outcome.retired ||
        currentEpochRef.current !== startedEpoch ||
        retiredEpochRef.current >= startedEpoch
      ) {
        return null;
      }
      if (!outcome.ok) {
        setLocalBarrierFrozen(false);
        setLocalSyncError(outcome.error ?? `Synchronization failed before ${actionName}.`);
        return null;
      }
      if (!keepFrozenOnSuccess) {
        setLocalBarrierFrozen(false);
      }
      return envelopeRef.current?.tabs.find((item) => item.id === documentId) ?? tab;
    },
    [awaitFlushAck, clearDocSyncTimer, nextFlushId, sendIntent],
  );

  const respondToMainFlushRequest = useCallback(
    async (env: DetachedEditorStateEnvelope, flushId: string) => {
      if (handledFlushIdsRef.current.has(flushId)) return;
      if (env.windowEpoch <= retiredEpochRef.current || env.windowEpoch !== currentEpochRef.current) {
        return;
      }
      handledFlushIdsRef.current.add(flushId);
      for (const tab of env.tabs) {
        clearDocSyncTimer(tab.id);
      }
      setLocalBarrierFrozen(true);
      const documents = collectFlushDocuments(env.tabs);
      const ui = panelRef.current?.getUiState();
      try {
        await sendIntent({
          kind: 'flushResponse',
          flushId,
          documents,
          activeTabId: env.activeTabId,
          viewMode: ui?.viewMode ?? null,
          fontSize: ui?.fontSize ?? null,
          wordWrap: ui?.wordWrap ?? null,
        });
      } catch (reason) {
        if (
          mountedRef.current &&
          currentEpochRef.current === env.windowEpoch &&
          retiredEpochRef.current < env.windowEpoch
        ) {
          setLocalBarrierFrozen(false);
          setLocalSyncError(
            `Failed sending requested flush to main workspace: ${applicationError(reason).message}`,
          );
        }
      }
    },
    [clearDocSyncTimer, collectFlushDocuments, sendIntent],
  );

  const applyIncomingEnvelope = useCallback(
    (incoming: DetachedEditorStateEnvelope) => {
      if (!mountedRef.current) return;

      if (
        incoming.windowEpoch <= 0 ||
        incoming.windowEpoch <= retiredEpochRef.current ||
        incoming.windowEpoch < currentEpochRef.current
      ) {
        return;
      }
      if (incoming.windowEpoch > currentEpochRef.current || envelopeRef.current === null) {
        // New window epoch binding: reset epoch-scoped tracking cleanly.
        for (const oldDoc of envelopeRef.current?.tabs ?? []) {
          disposeReadOnlyModelIfLoaded(oldDoc.id);
        }
        for (const oldDocId of knownDocIdsRef.current) {
          disposeReadOnlyModelIfLoaded(oldDocId);
        }
        disposeAllLoadedModelsIfLoaded();
        clearAllRetainedViewStates();
        for (const timerId of syncTimersByDocRef.current.values()) {
          window.clearTimeout(timerId);
        }
        syncTimersByDocRef.current.clear();
        for (const waiter of flushWaitersRef.current.values()) {
          window.clearTimeout(waiter.timerId);
          waiter.resolve(false, null, true);
        }
        flushWaitersRef.current.clear();
        currentEpochRef.current = incoming.windowEpoch;
        lastAppliedStateSeqRef.current = 0;
        localIntentSeqRef.current = 0;
        knownDocIdsRef.current.clear();
        seededDocsRef.current.clear();
        prevModelRevByDocRef.current.clear();
        lastSentEditSeqByDocRef.current.clear();
        localDraftOverlayRef.current.clear();
        handledFlushIdsRef.current.clear();
        lastReportedConfirmOpenRef.current = false;
        setRetiredEpoch(0);
        setLocalSyncError(null);
        setPendingRetryAction(null);
        setLocalBarrierFrozen(false);
      } else if (
        incoming.stateSeq <= lastAppliedStateSeqRef.current &&
        envelopeRef.current !== null
      ) {
        return;
      }

      lastAppliedStateSeqRef.current = incoming.stateSeq;

      const prevDocIds = new Set((envelopeRef.current?.tabs ?? []).map((t) => t.id));
      const nextDocIds = new Set(incoming.tabs.map((t) => t.id));
      for (const removedId of prevDocIds) {
        if (!nextDocIds.has(removedId)) {
          clearDocSyncTimer(removedId);
          disposeReadOnlyModelIfLoaded(removedId);
          knownDocIdsRef.current.delete(removedId);
          seededDocsRef.current.delete(removedId);
          prevModelRevByDocRef.current.delete(removedId);
          lastSentEditSeqByDocRef.current.delete(removedId);
          localDraftOverlayRef.current.delete(removedId);
        }
      }

      for (const tab of incoming.tabs) {
        knownDocIdsRef.current.add(tab.id);
        const prevModelRev = prevModelRevByDocRef.current.get(tab.id);
        prevModelRevByDocRef.current.set(tab.id, tab.modelRevision);
        if (!seededDocsRef.current.has(tab.id)) {
          seedRetainedViewState(tab.id, incoming.viewStateByDocId[tab.id]);
          seededDocsRef.current.add(tab.id);
        }

        const sentEditSeq = lastSentEditSeqByDocRef.current.get(tab.id) ?? 0;
        const authoritativeOverride =
          !tab.editable ||
          tab.disconnected ||
          tab.reloadPending ||
          tab.editState === 'reloading' ||
          (prevModelRev !== undefined && prevModelRev !== tab.modelRevision);
        if (authoritativeOverride || incoming.ackedIntentSeq >= sentEditSeq) {
          localDraftOverlayRef.current.delete(tab.id);
        }
      }

      envelopeRef.current = incoming;
      setLocalDraftOverlays(Object.fromEntries(localDraftOverlayRef.current));
      if (incoming.syncError) {
        setLocalSyncError(incoming.syncError);
      }
      if (!incoming.editingFrozen && incoming.presentationPhase === 'detached') {
        setLocalBarrierFrozen(false);
      }
      setEnvelope(incoming);
      setBootError(null);

      if (incoming.appliedFlushId) {
        const waiter = flushWaitersRef.current.get(incoming.appliedFlushId);
        if (waiter) {
          waiter.resolve(!incoming.syncError, incoming.syncError);
        }
      }

      if (incoming.flushRequestId) {
        void respondToMainFlushRequest(incoming, incoming.flushRequestId);
      }

      if (ackedEpochSentRef.current !== incoming.windowEpoch) {
        ackedEpochSentRef.current = incoming.windowEpoch;
        void sendIntent({ kind: 'activationAck', flushId: null }).catch((err) => {
          if (mountedRef.current) {
            setLocalSyncError(applicationError(err).message);
          }
        });
      }
    },
    [clearDocSyncTimer, respondToMainFlushRequest, sendIntent],
  );

  const handleRequestReattach = useCallback(
    (reason: 'dock' | 'osClose') => {
      const env = envelopeRef.current;
      const startedEpoch = currentEpochRef.current;
      if (!env || startedEpoch <= retiredEpochRef.current) return;

      for (const tab of env.tabs) {
        clearDocSyncTimer(tab.id);
      }
      setLocalBarrierFrozen(true);
      setLocalSyncError(null);
      const flushId = nextFlushId(reason);
      const documents = collectFlushDocuments(env.tabs);
      const ui = panelRef.current?.getUiState();
      const waitPromise = awaitFlushAck(flushId);

      void sendIntent({
        kind: 'requestReattach',
        reason,
        flushId,
        documents,
        activeTabId: env.activeTabId,
        viewMode: ui?.viewMode ?? null,
        fontSize: ui?.fontSize ?? null,
        wordWrap: ui?.wordWrap ?? null,
      })
        .then(async () => {
          const outcome = await waitPromise;
          if (
            !mountedRef.current ||
            outcome.retired ||
            currentEpochRef.current !== startedEpoch ||
            retiredEpochRef.current >= startedEpoch
          ) {
            return;
          }
          if (!outcome.ok) {
            setLocalBarrierFrozen(false);
            setLocalSyncError(
              outcome.error ??
                'Could not synchronize changes back to the main window. Keep editing or retry.',
            );
            setPendingRetryAction(() => () => requestReattachRef.current(reason));
          }
        })
        .catch((err) => {
          const waiter = flushWaitersRef.current.get(flushId);
          waiter?.resolve(false, applicationError(err).message);
          if (
            !mountedRef.current ||
            currentEpochRef.current !== startedEpoch ||
            retiredEpochRef.current >= startedEpoch
          ) {
            return;
          }
          setLocalBarrierFrozen(false);
          setLocalSyncError(applicationError(err).message);
          setPendingRetryAction(() => () => requestReattachRef.current(reason));
        });
    },
    [awaitFlushAck, clearDocSyncTimer, collectFlushDocuments, nextFlushId, sendIntent],
  );

  const applyIncomingEnvelopeRef = useRef(applyIncomingEnvelope);
  const retireActivePresentationRef = useRef(retireActivePresentation);
  useLayoutEffect(() => {
    requestReattachRef.current = handleRequestReattach;
    applyIncomingEnvelopeRef.current = applyIncomingEnvelope;
    retireActivePresentationRef.current = retireActivePresentation;
  }, [applyIncomingEnvelope, handleRequestReattach, retireActivePresentation]);

  useEffect(() => {
    let disposed = false;
    let unlistenState: (() => void) | null = null;
    let unlistenClose: (() => void) | null = null;
    let unlistenLifecycle: (() => void) | null = null;

    void (async () => {
      try {
        const [uState, uClose, uLifecycle] = await Promise.all([
          transport.listenState((next) => {
            if (!disposed) applyIncomingEnvelopeRef.current(next);
          }),
          transport.listenCloseRequested((payload) => {
            if (disposed) return;
            if (
              payload.windowEpoch === currentEpochRef.current &&
              payload.windowEpoch > retiredEpochRef.current
            ) {
              requestReattachRef.current('osClose');
            }
          }),
          transport.listenLifecycle
            ? transport.listenLifecycle((ev) => {
                if (disposed) return;
                if (ev.kind === 'closed' || ev.kind === 'destroyedUnexpectedly') {
                  retireActivePresentationRef.current(ev.windowEpoch);
                }
              })
            : Promise.resolve(() => {}),
        ]);
        if (disposed) {
          uState();
          uClose();
          uLifecycle();
          return;
        }
        unlistenState = uState;
        unlistenClose = uClose;
        unlistenLifecycle = uLifecycle;

        const readyAck = await transport.signalReady();
        if (!disposed) {
          applyIncomingEnvelopeRef.current(readyAck.initialState);
        }
      } catch (err) {
        if (!disposed) {
          setBootError(applicationError(err).message);
        }
      }
    })();

    return () => {
      disposed = true;
      unlistenState?.();
      unlistenClose?.();
      unlistenLifecycle?.();
    };
  }, [transport]);

  const projectedTabs: readonly ReadOnlyDocumentTab[] = useMemo(() => {
    if (!envelope) return [];
    return envelope.tabs.map((tab) => {
      const overlay = localDraftOverlays[tab.id];
      if (!overlay) return tab;
      return {
        ...tab,
        draftText: overlay.draftText,
        dirty: overlay.dirty,
        canUndo: overlay.canUndo,
        canRedo: overlay.canRedo,
      };
    });
  }, [envelope, localDraftOverlays]);

  const activeTab = useMemo(() => {
    if (!envelope) return null;
    return (
      projectedTabs.find((doc) => doc.id === envelope.activeTabId) ?? projectedTabs[0] ?? null
    );
  }, [envelope, projectedTabs]);

  const handleBufferChange = useCallback(
    (
      documentId: string,
      nextLfText: string,
      undoRedo: { canUndo: boolean; canRedo: boolean },
    ) => {
      const env = envelopeRef.current;
      const startedEpoch = currentEpochRef.current;
      const tab = env?.tabs.find((doc) => doc.id === documentId);
      if (
        !env ||
        !tab ||
        !tab.editable ||
        env.closeAdmissionFrozen ||
        localBarrierFrozen ||
        startedEpoch <= retiredEpochRef.current
      ) {
        return;
      }
      localDraftOverlayRef.current.set(documentId, {
        draftText: nextLfText,
        dirty: nextLfText !== tab.baselineText,
        canUndo: undoRedo.canUndo,
        canRedo: undoRedo.canRedo,
        baseBufferGeneration: tab.bufferGeneration,
      });
      setLocalDraftOverlays(Object.fromEntries(localDraftOverlayRef.current));

      clearDocSyncTimer(documentId);
      const dispatchSync = () => {
        syncTimersByDocRef.current.delete(documentId);
        if (
          currentEpochRef.current !== startedEpoch ||
          retiredEpochRef.current >= startedEpoch ||
          envelopeRef.current === null
        ) {
          return;
        }
        const currentTab = envelopeRef.current?.tabs.find((d) => d.id === documentId);
        const latestOverlay = localDraftOverlayRef.current.get(documentId);
        if (!currentTab || !latestOverlay) return;
        const viewState =
          currentTab.id === activeTab?.id
            ? (panelRef.current?.captureViewStates()[documentId] ?? null)
            : null;
        void sendIntent({
          kind: 'syncDraftBuffer',
          documentId,
          hostSessionId: currentTab.hostSessionId,
          sftpSessionId: currentTab.sftpSessionId,
          draftTextLf: latestOverlay.draftText,
          baseBufferGeneration: latestOverlay.baseBufferGeneration,
          canUndo: latestOverlay.canUndo,
          canRedo: latestOverlay.canRedo,
          viewState,
          flushId: null,
        })
          .then((seq) => {
            if (seq !== null && currentEpochRef.current === startedEpoch) {
              lastSentEditSeqByDocRef.current.set(documentId, seq);
            }
          })
          .catch((err) => {
            if (
              mountedRef.current &&
              currentEpochRef.current === startedEpoch &&
              retiredEpochRef.current < startedEpoch
            ) {
              setLocalSyncError(
                `Draft sync delayed: ${applicationError(err).message}`,
              );
            }
          });
      };

      const timer = window.setTimeout(dispatchSync, DRAFT_SYNC_DEBOUNCE_MS);
      syncTimersByDocRef.current.set(documentId, timer);
    },
    [activeTab?.id, clearDocSyncTimer, localBarrierFrozen, sendIntent],
  );

  const handleConfirmDialogChange = useCallback(
    (open: boolean) => {
      if (open === lastReportedConfirmOpenRef.current) return;
      lastReportedConfirmOpenRef.current = open;
      void sendIntent({ kind: 'reportConfirmDialogOpen', open });
    },
    [sendIntent],
  );

  if (bootError) {
    return (
      <main className="detached-editor-shell" data-testid="detached-editor-shell">
        <Notice tone="danger">
          Detached editor window failed to initialize: {bootError}
        </Notice>
      </main>
    );
  }

  if (!envelope) {
    if (retiredEpoch > 0) {
      return (
        <main
          className="detached-editor-shell"
          data-testid="detached-editor-shell"
          data-editor-active="false"
          data-retired-epoch={retiredEpoch}
          data-monaco-models={getLoadedModelCountIfLoaded()}
          aria-hidden="true"
        />
      );
    }
    return (
      <main
        className="detached-editor-shell"
        data-testid="detached-editor-shell"
        data-editor-active="false"
      >
        <div className="detached-editor-loading">
          <Spinner label="Synchronizing editor workspace…" />
        </div>
      </main>
    );
  }

  const effectiveUndoNotice =
    localUndoNoticeDismissedEpoch === envelope.windowEpoch ? null : envelope.undoResetNotice;

  return (
    <main
      className="detached-editor-shell"
      data-testid="detached-editor-shell"
      data-editor-active="true"
      data-window-epoch={envelope.windowEpoch}
    >
      <ReadOnlyEditorPanel
        hostDisplayName={envelope.hostDisplayName}
        tabs={projectedTabs}
        totalOpenCount={envelope.totalOpenCount}
        activeTab={activeTab}
        pendingOpens={envelope.pendingOpens}
        error={envelope.error}
        visible={true}
        hostConnected={envelope.hostConnected}
        canPromoteToEditable={envelope.canPromoteToEditable}
        browseFilesLabel="Show Files in Main"
        presentationModeOverride="detached"
        closeAdmissionFrozen={envelope.closeAdmissionFrozen}
        editingFrozen={envelope.editingFrozen || localBarrierFrozen}
        onReattach={() => handleRequestReattach('dock')}
        undoResetNotice={effectiveUndoNotice}
        onDismissUndoResetNotice={() => setLocalUndoNoticeDismissedEpoch(envelope.windowEpoch)}
        syncError={localSyncError}
        onRetrySyncAction={pendingRetryAction ?? undefined}
        onDismissSyncError={() => {
          setLocalSyncError(null);
          setPendingRetryAction(null);
        }}
        initialUiState={
          envelope.uiState
            ? {
                viewMode: envelope.uiState.viewMode ?? undefined,
                fontSize: envelope.uiState.fontSize ?? undefined,
                wordWrap: envelope.uiState.wordWrap ?? undefined,
              }
            : undefined
        }
        panelActionsRef={panelRef}
        onSelectTab={(documentId) => {
          void sendIntent({ kind: 'selectTab', documentId });
        }}
        onChangeLanguage={(documentId, languageId) => {
          void sendIntent({ kind: 'changeLanguage', documentId, languageId });
        }}
        onPromoteToEditable={(documentId) => {
          const tab = projectedTabs.find((d) => d.id === documentId);
          if (!tab) return;
          void sendIntent({
            kind: 'promoteToEditable',
            documentId,
            hostSessionId: tab.hostSessionId,
            sftpSessionId: tab.sftpSessionId,
          });
        }}
        onBufferChange={handleBufferChange}
        onPrepareSave={async (documentId) => {
          if (activePrepareSaveDocsRef.current.has(documentId)) return null;
          const startedEpoch = currentEpochRef.current;
          activePrepareSaveDocsRef.current.add(documentId);
          setLocalBarrierFrozen(true);
          try {
            const syncedTab = await syncDocBeforeAction(documentId, 'prepare-save', true);
            if (!syncedTab) return null;
            const liveText =
              panelRef.current?.getLiveDraftSnapshot(documentId) ?? syncedTab.draftText;
            const overlay = localDraftOverlayRef.current.get(documentId);
            const flushId = nextFlushId('save-plan');
            const waitPromise = awaitFlushAck(flushId, SAVE_PREPARE_ACK_TIMEOUT_MS);
            try {
              const seq = await sendIntent({
                kind: 'prepareSave',
                documentId,
                hostSessionId: syncedTab.hostSessionId,
                sftpSessionId: syncedTab.sftpSessionId,
                expectedBufferGeneration: syncedTab.bufferGeneration,
                flushId,
                draftTextLf: liveText,
                canUndo: overlay?.canUndo ?? syncedTab.canUndo,
                canRedo: overlay?.canRedo ?? syncedTab.canRedo,
              });
              if (seq !== null) {
                lastSentEditSeqByDocRef.current.set(documentId, seq);
              }
            } catch (reason) {
              flushWaitersRef.current.get(flushId)?.resolve(false, applicationError(reason).message);
              if (
                mountedRef.current &&
                currentEpochRef.current === startedEpoch &&
                retiredEpochRef.current < startedEpoch
              ) {
                setLocalSyncError(`Could not prepare save: ${applicationError(reason).message}`);
              }
              return null;
            }
            const outcome = await waitPromise;
            if (
              !mountedRef.current ||
              outcome.retired ||
              currentEpochRef.current !== startedEpoch ||
              retiredEpochRef.current >= startedEpoch
            ) {
              return null;
            }
            if (!outcome.ok) {
              setLocalSyncError(outcome.error ?? 'Save preparation failed.');
              return null;
            }
            return { prepared: true };
          } finally {
            activePrepareSaveDocsRef.current.delete(documentId);
            if (
              mountedRef.current &&
              currentEpochRef.current === startedEpoch &&
              retiredEpochRef.current < startedEpoch
            ) {
              setLocalBarrierFrozen(false);
            }
          }
        }}
        onCancelSaveApproval={(documentId) => {
          void sendIntent({ kind: 'cancelSaveApproval', documentId });
        }}
        onApproveSave={(documentId) => {
          const tab = projectedTabs.find((d) => d.id === documentId);
          if (!tab) return null;
          void sendIntent({
            kind: 'approveSave',
            documentId,
            hostSessionId: tab.hostSessionId,
            sftpSessionId: tab.sftpSessionId,
            expectedBufferGeneration: tab.bufferGeneration,
          });
          return Promise.resolve({ submitted: true });
        }}
        onReloadDocument={async (documentId, options) => {
          const syncedTab = await syncDocBeforeAction(documentId, 'reload');
          if (!syncedTab) return null;
          await sendIntent({
            kind: 'reloadDocument',
            documentId,
            hostSessionId: syncedTab.hostSessionId,
            sftpSessionId: syncedTab.sftpSessionId,
            allowDirtyDiscard: Boolean(options?.allowDirtyDiscard),
          });
          return true;
        }}
        onDiscardChanges={async (documentId) => {
          const syncedTab = await syncDocBeforeAction(documentId, 'discard');
          if (!syncedTab) return false;
          await sendIntent({
            kind: 'discardChanges',
            documentId,
            expectedBufferGeneration: syncedTab.bufferGeneration,
          });
          return true;
        }}
        onCanCloseTab={(documentId) => {
          const tab = projectedTabs.find((d) => d.id === documentId);
          if (!tab) return { allowed: true, reason: null };
          if (tab.dirty || tab.editState === 'outcomeUnknown' || tab.lastSaveOutcome === 'outcomeUnknown') {
            return { allowed: false, reason: 'Document has unsaved edits or unconfirmed save state.' };
          }
          return { allowed: true, reason: null };
        }}
        onCloseTab={(documentId) => {
          const tab = projectedTabs.find((d) => d.id === documentId);
          void sendIntent({
            kind: 'closeTab',
            documentId,
            forceDiscard: false,
            expectedBufferGeneration: tab?.bufferGeneration ?? null,
          });
        }}
        onConfirmForceCloseTab={(documentId) => {
          const tab = projectedTabs.find((d) => d.id === documentId);
          void sendIntent({
            kind: 'closeTab',
            documentId,
            forceDiscard: true,
            expectedBufferGeneration: tab?.bufferGeneration ?? null,
          });
        }}
        onCloseAllHostTabs={() => {
          void sendIntent({ kind: 'closeAllHostTabs', forceDiscard: false });
        }}
        onConfirmForceCloseHostTabs={() => {
          void sendIntent({ kind: 'closeAllHostTabs', forceDiscard: true });
        }}
        onStartConflictRecovery={async (documentId) => {
          const syncedTab = await syncDocBeforeAction(documentId, 'conflict-recovery');
          if (!syncedTab) return null;
          await sendIntent({
            kind: 'startConflictRecovery',
            documentId,
            hostSessionId: syncedTab.hostSessionId,
            sftpSessionId: syncedTab.sftpSessionId,
            expectedBufferGeneration: syncedTab.bufferGeneration,
          });
          return null;
        }}
        onApplyConflictRecovery={(documentId, input) => {
          const tab = projectedTabs.find((d) => d.id === documentId);
          void sendIntent({
            kind: 'applyConflictRecovery',
            documentId,
            recoveryId: input.recoveryId,
            resolvedText: input.resolvedText,
            unresolvedCount: input.unresolvedCount,
            expectedBufferGeneration:
              input.expectedBufferGeneration ?? tab?.bufferGeneration ?? 0,
            expectedHostSessionId: input.expectedHostSessionId ?? null,
            expectedSftpSessionId: input.expectedSftpSessionId ?? null,
            expectedRemoteDocumentId: input.expectedRemoteDocumentId ?? null,
          });
          return {
            ok: true,
            reason: null,
            saveLimitWarning: null,
            dirtyDraftCheckpointCreated: false,
            compactedUndoHistory: false,
          };
        }}
        onCancelConflictRecovery={(documentId) => {
          void sendIntent({ kind: 'cancelConflictRecovery', documentId });
          return true;
        }}
        onUpdateConflictRecoveryDraft={(documentId, recoveryId, patchOrUpdater) => {
          const tab = projectedTabs.find((d) => d.id === documentId);
          const currentDraft = tab?.conflictRecovery?.resolutionDraft;
          if (!currentDraft) return false;
          const patch =
            typeof patchOrUpdater === 'function' ? patchOrUpdater(currentDraft) : patchOrUpdater;
          void sendIntent({
            kind: 'updateConflictRecoveryDraft',
            documentId,
            recoveryId,
            patch,
          });
          return true;
        }}
        onRestoreHistoryVersion={(documentId, versionId, options) => {
          const tab = projectedTabs.find((d) => d.id === documentId);
          void sendIntent({
            kind: 'restoreHistoryVersion',
            documentId,
            versionId,
            expectedBufferGeneration:
              options?.expectedBufferGeneration ?? tab?.bufferGeneration ?? 0,
            expectedHostSessionId: options?.expectedHostSessionId ?? null,
            expectedSftpSessionId: options?.expectedSftpSessionId ?? null,
          });
          return {
            ok: true,
            reason: null,
            saveLimitWarning: null,
            dirtyDraftCheckpointCreated: false,
            compactedUndoHistory: false,
          };
        }}
        onCancelPending={(requestId) => {
          void sendIntent({ kind: 'cancelPendingOpen', requestId });
        }}
        onDismissError={() => {
          void sendIntent({ kind: 'dismissError' });
        }}
        onDismissAuditWarning={(documentId) => {
          void sendIntent({ kind: 'dismissAuditWarning', documentId });
        }}
        onBrowseFiles={() => {
          void sendIntent({ kind: 'revealFilesInMain' });
        }}
        onConfirmDialogChange={handleConfirmDialogChange}
        availableFiles={envelope.availableFiles}
        currentDirectoryPath={envelope.currentDirectoryPath}
        canOpenFiles={envelope.canOpenFiles}
        onOpenFile={(path) => {
          void sendIntent({ kind: 'openQuickFile', path });
        }}
        activeTransferCount={envelope.activeTransferCount}
        historyVersions={activeTab ? (envelope.historyByDocId[activeTab.id] ?? []) : []}
        historyBudget={envelope.historyBudget}
      />
    </main>
  );
}
