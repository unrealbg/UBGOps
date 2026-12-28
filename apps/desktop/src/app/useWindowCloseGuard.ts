import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { applicationError, windowCloseApi, type WindowCloseChallenge } from '../api/client';
import type { ProtectedWorkSnapshot } from '../features/editor/editorLifecycle';
import type { ClosePromptState } from './appWorkspaceTypes';
import {
  resolveCancelClose,
  resolveCleanAckClose,
  resolveConfirmDiscardClose,
} from './windowCloseResolution';

interface DetachedCloseBridgeSlice {
  readonly detachedHostId: string | null;
  readonly flushDetachedForWindowClose: () => Promise<{
    readonly ok: boolean;
    readonly reason: string | null;
  }>;
}

export function useWindowCloseGuard({
  documents,
  pendingOpens,
  protectedWorkVersion,
  getProtectedWorkSnapshot,
  setCloseAdmissionFrozen,
  detachedHostId,
  flushDetachedForWindowClose,
}: {
  documents: unknown;
  pendingOpens: unknown;
  protectedWorkVersion: number;
  getProtectedWorkSnapshot: () => ProtectedWorkSnapshot;
  setCloseAdmissionFrozen: (frozen: boolean) => void;
  detachedHostId: string | null;
  flushDetachedForWindowClose: () => Promise<{
    readonly ok: boolean;
    readonly reason: string | null;
  }>;
}) {
  const [closeListenerReady, setCloseListenerReady] = useState(false);
  const [closePrompt, setClosePrompt] = useState<ClosePromptState | null>(null);
  const [resolvingClose, setResolvingClose] = useState(false);

  const detachedBridgeRef = useRef<DetachedCloseBridgeSlice>({
    detachedHostId,
    flushDetachedForWindowClose,
  });
  useLayoutEffect(() => {
    detachedBridgeRef.current = { detachedHostId, flushDetachedForWindowClose };
  }, [detachedHostId, flushDetachedForWindowClose]);

  const rendererSessionIdRef = useRef<string | null>(null);
  const getRendererSessionId = useCallback((): string => {
    if (!rendererSessionIdRef.current) {
      rendererSessionIdRef.current =
        typeof globalThis.crypto?.randomUUID === 'function'
          ? globalThis.crypto.randomUUID()
          : `renderer-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    }
    return rendererSessionIdRef.current;
  }, []);

  const guardSeqRef = useRef(0);
  const latestCloseRequestIdRef = useRef(0);
  const protectedWorkRevisionRef = useRef(0);

  const syncCloseGuard = useCallback(
    async (ready: boolean) => {
      const snapshot = getProtectedWorkSnapshot();
      guardSeqRef.current += 1;
      const ack = await windowCloseApi.setGuard(
        getRendererSessionId(),
        guardSeqRef.current,
        snapshot.hasAnyProtectedWork,
        snapshot.unbypassableActiveCount > 0,
        ready,
      );
      if (ack && typeof ack.protectedWorkRevision === 'number') {
        protectedWorkRevisionRef.current = Math.max(
          protectedWorkRevisionRef.current,
          ack.protectedWorkRevision,
        );
      }
      return { ack, snapshot };
    },
    [getProtectedWorkSnapshot, getRendererSessionId],
  );

  const reconcileCloseChallenge = useCallback(
    async (originalRequestId?: number) => {
      setCloseAdmissionFrozen(true);
      setClosePrompt({
        challenge: null,
        snapshot: getProtectedWorkSnapshot(),
        protectedWorkRevision: protectedWorkRevisionRef.current,
        phase: 'reconciling',
        error: 'Verifying window close status with the native guard…',
      });
      try {
        const { ack, snapshot: liveSnap } = await syncCloseGuard(true);
        if (ack.closeCommitted) {
          setCloseAdmissionFrozen(true);
          setClosePrompt({
            challenge: null,
            snapshot: liveSnap,
            protectedWorkRevision: ack.protectedWorkRevision,
            phase: 'committed',
            error: null,
          });
          return;
        }
        if (ack.activeRequestId !== null) {
          const nextChallenge: WindowCloseChallenge = {
            requestId: ack.activeRequestId,
            rendererGeneration: ack.rendererGeneration,
            protectedWorkRevision: ack.protectedWorkRevision,
          };
          const errorMessage =
            originalRequestId !== undefined
              ? ack.activeRequestId === originalRequestId
                ? 'Automatic close check timed out before reaching native verification (request still pending). Confirm closing or return to the editor.'
                : 'Automatic close verification was rejected or updated natively. Review status or return to the editor.'
              : 'Active close request recovered. Review status or return to the editor.';
          setClosePrompt({
            challenge: nextChallenge,
            snapshot: liveSnap,
            protectedWorkRevision: ack.protectedWorkRevision,
            phase: 'confirm',
            error: errorMessage,
          });
          return;
        }
        // Authoritatively verified Idle by Rust (no active challenge and not committed).
        setCloseAdmissionFrozen(false);
        setClosePrompt(null);
      } catch (reason) {
        setCloseAdmissionFrozen(true);
        setClosePrompt({
          challenge: null,
          snapshot: getProtectedWorkSnapshot(),
          protectedWorkRevision: protectedWorkRevisionRef.current,
          phase: 'confirm',
          error: `Could not verify close state with the native guard (${applicationError(reason).message}). Retry status check.`,
        });
      }
    },
    [getProtectedWorkSnapshot, setCloseAdmissionFrozen, syncCloseGuard],
  );

  useEffect(() => {
    if (!isTauri() || !closeListenerReady) return;
    void syncCloseGuard(true).catch(() => undefined);
  }, [closeListenerReady, documents, pendingOpens, protectedWorkVersion, syncCloseGuard]);

  useEffect(() => {
    if (!isTauri()) return;
    let disposed = false;
    let unlistenFn: (() => void) | null = null;
    void listen<WindowCloseChallenge>('ubgops://window-close-requested', async (event) => {
      if (disposed) return;
      const incomingChallenge = event.payload;
      if (incomingChallenge.requestId < latestCloseRequestIdRef.current) return;
      latestCloseRequestIdRef.current = incomingChallenge.requestId;

      setCloseAdmissionFrozen(true);
      let detachedFlushError: string | null = null;
      if (detachedBridgeRef.current.detachedHostId !== null) {
        const flushRes = await detachedBridgeRef.current.flushDetachedForWindowClose();
        if (disposed) return;
        if (!flushRes.ok) {
          detachedFlushError =
            flushRes.reason ??
            'Could not verify detached editor changes before closing. Confirm discarding or return to the editor.';
        }
      }
      let activeChallenge: WindowCloseChallenge = incomingChallenge;
      let syncedRevision =
        typeof incomingChallenge.protectedWorkRevision === 'number'
          ? incomingChallenge.protectedWorkRevision
          : protectedWorkRevisionRef.current;
      try {
        const { ack } = await syncCloseGuard(true);
        if (disposed) return;
        if (ack.closeCommitted) {
          setClosePrompt({
            challenge: null,
            snapshot: getProtectedWorkSnapshot(),
            protectedWorkRevision: ack.protectedWorkRevision,
            phase: 'committed',
            error: null,
          });
          return;
        }
        if (typeof ack.protectedWorkRevision === 'number') {
          syncedRevision = ack.protectedWorkRevision;
        }
        if (ack.activeRequestId !== null) {
          activeChallenge = {
            requestId: ack.activeRequestId,
            rendererGeneration: ack.rendererGeneration,
            protectedWorkRevision: syncedRevision,
          };
          latestCloseRequestIdRef.current = Math.max(
            latestCloseRequestIdRef.current,
            ack.activeRequestId,
          );
        }
      } catch {
        // Proceed conservatively with live snapshot inspection
      }
      if (disposed) return;

      const latestSnapshot = getProtectedWorkSnapshot();
      if (!latestSnapshot.hasAnyProtectedWork && detachedFlushError === null) {
        const outcome = await resolveCleanAckClose({
          activeChallenge,
          syncedRevision,
          isDisposed: () => disposed,
          getProtectedWorkSnapshot,
        });
        if (outcome.kind === 'disposed') return;
        if (outcome.kind === 'reconcile') {
          await reconcileCloseChallenge(outcome.requestId);
          return;
        }
        if (outcome.kind === 'approved') {
          setCloseAdmissionFrozen(true);
          setClosePrompt(null);
          return;
        }
        if (outcome.kind === 'idle') {
          setCloseAdmissionFrozen(false);
          setClosePrompt(null);
          return;
        }
        latestCloseRequestIdRef.current = Math.max(
          latestCloseRequestIdRef.current,
          outcome.latestRequestId,
        );
        setClosePrompt(outcome.prompt);
        return;
      }

      setClosePrompt({
        challenge: activeChallenge,
        snapshot: latestSnapshot,
        protectedWorkRevision: syncedRevision,
        phase: 'confirm',
        error: detachedFlushError,
      });
    })
      .then((unlisten) => {
        if (disposed) {
          unlisten();
        } else {
          unlistenFn = unlisten;
          setCloseListenerReady(true);
        }
      })
      .catch(() => undefined);

    return () => {
      disposed = true;
      setCloseListenerReady(false);
      if (unlistenFn) unlistenFn();
    };
  }, [getProtectedWorkSnapshot, reconcileCloseChallenge, setCloseAdmissionFrozen, syncCloseGuard]);

  const handleCancelClose = useCallback(async () => {
    if (!closePrompt) return;
    const isCommitted = closePrompt.phase === 'committed';
    const isReconciling = closePrompt.phase === 'reconciling';
    if (resolvingClose || isCommitted || isReconciling) return;
    if (!closePrompt.challenge) {
      setResolvingClose(true);
      try {
        await reconcileCloseChallenge();
      } finally {
        setResolvingClose(false);
      }
      return;
    }
    setResolvingClose(true);
    try {
      const outcome = await resolveCancelClose({
        challenge: closePrompt.challenge,
        protectedWorkRevision: closePrompt.protectedWorkRevision,
        getProtectedWorkSnapshot,
      });
      if (outcome.kind === 'committed') {
        setCloseAdmissionFrozen(true);
        setClosePrompt(outcome.prompt);
      } else if (outcome.kind === 'idle') {
        setCloseAdmissionFrozen(false);
        setClosePrompt(null);
      } else if (outcome.kind === 'prompt') {
        if (outcome.latestRequestId !== undefined) {
          latestCloseRequestIdRef.current = Math.max(
            latestCloseRequestIdRef.current,
            outcome.latestRequestId,
          );
        }
        setClosePrompt(outcome.prompt);
      } else {
        setClosePrompt((current) =>
          current
            ? {
                ...current,
                snapshot: outcome.snapshot,
                error: outcome.error,
              }
            : null,
        );
      }
    } finally {
      setResolvingClose(false);
    }
  }, [
    closePrompt,
    getProtectedWorkSnapshot,
    reconcileCloseChallenge,
    resolvingClose,
    setCloseAdmissionFrozen,
  ]);

  const handleConfirmDiscardClose = useCallback(async () => {
    if (!closePrompt) return;
    const isCommitted = closePrompt.phase === 'committed';
    const isReconciling = closePrompt.phase === 'reconciling';
    if (resolvingClose || isCommitted || isReconciling) return;
    if (!closePrompt.challenge) {
      setResolvingClose(true);
      try {
        await reconcileCloseChallenge();
      } finally {
        setResolvingClose(false);
      }
      return;
    }
    setResolvingClose(true);
    setCloseAdmissionFrozen(true);
    try {
      const outcome = await resolveConfirmDiscardClose({
        challenge: closePrompt.challenge,
        protectedWorkRevision: closePrompt.protectedWorkRevision,
        syncCloseGuard,
        getProtectedWorkSnapshot,
      });
      if (outcome.kind === 'committed') {
        setCloseAdmissionFrozen(true);
        setClosePrompt(outcome.prompt);
      } else if (outcome.kind === 'idle') {
        setCloseAdmissionFrozen(false);
        setClosePrompt(null);
      } else if (outcome.kind === 'prompt') {
        if (outcome.latestRequestId !== undefined) {
          latestCloseRequestIdRef.current = Math.max(
            latestCloseRequestIdRef.current,
            outcome.latestRequestId,
          );
        }
        setClosePrompt(outcome.prompt);
      } else {
        setClosePrompt((current) =>
          current
            ? {
                ...current,
                snapshot: outcome.snapshot,
                error: outcome.error,
              }
            : null,
        );
      }
    } finally {
      setResolvingClose(false);
    }
  }, [
    closePrompt,
    getProtectedWorkSnapshot,
    reconcileCloseChallenge,
    resolvingClose,
    setCloseAdmissionFrozen,
    syncCloseGuard,
  ]);

  return {
    closePrompt,
    resolvingClose,
    handleCancelClose,
    handleConfirmDiscardClose,
  };
}
