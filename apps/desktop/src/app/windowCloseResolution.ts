import { applicationError, windowCloseApi, type WindowCloseChallenge } from '../api/client';
import type { ProtectedWorkSnapshot } from '../features/editor/editorLifecycle';
import { CLEAN_ACK_RESPONSE_TIMEOUT_MS, type ClosePromptState } from './appWorkspaceTypes';

export type CleanAckOutcome =
  | { kind: 'disposed' }
  | { kind: 'reconcile'; requestId: number }
  | { kind: 'approved' }
  | { kind: 'idle' }
  | {
      kind: 'prompt';
      prompt: ClosePromptState;
      latestRequestId: number;
    };

export async function resolveCleanAckClose({
  activeChallenge,
  syncedRevision,
  isDisposed,
  getProtectedWorkSnapshot,
}: {
  activeChallenge: WindowCloseChallenge;
  syncedRevision: number;
  isDisposed: () => boolean;
  getProtectedWorkSnapshot: () => ProtectedWorkSnapshot;
}): Promise<CleanAckOutcome> {
  let timerId: number | null = null;
  try {
    const raceOutcome = await Promise.race([
      windowCloseApi
        .resolve(
          activeChallenge.requestId,
          activeChallenge.rendererGeneration,
          'cleanAck',
          syncedRevision,
        )
        .then((result) => ({ kind: 'resolved' as const, result })),
      new Promise<{ kind: 'timeout' }>((resolve) => {
        timerId = window.setTimeout(
          () => resolve({ kind: 'timeout' }),
          CLEAN_ACK_RESPONSE_TIMEOUT_MS,
        );
      }),
    ]);
    if (isDisposed()) return { kind: 'disposed' };
    if (raceOutcome.kind === 'timeout') {
      return { kind: 'reconcile', requestId: activeChallenge.requestId };
    }
    const result = raceOutcome.result;
    if (result.status === 'approved' || result.closeCommitted) {
      return { kind: 'approved' };
    }
    if (result.activeRequestId !== null) {
      const refreshed = getProtectedWorkSnapshot();
      const nextChallenge: WindowCloseChallenge = {
        requestId: result.activeRequestId,
        rendererGeneration: result.rendererGeneration,
        protectedWorkRevision: result.protectedWorkRevision,
      };
      const errorMessage =
        result.status === 'closeFailed'
          ? 'The native desktop window could not close automatically. Try closing again or return to the editor.'
          : result.status === 'rejectedBlocked'
            ? 'A remote editor operation or cleanup is still active and blocked closing.'
            : refreshed.hasAnyProtectedWork
              ? null
              : result.status === 'rejectedStale'
                ? 'Close request state updated natively; confirm closing or return to the editor.'
                : 'Close verification detected active protected work. Review status or return to the editor.';
      return {
        kind: 'prompt',
        latestRequestId: result.activeRequestId,
        prompt: {
          challenge: nextChallenge,
          snapshot: refreshed,
          protectedWorkRevision: result.protectedWorkRevision,
          phase: 'confirm',
          error: errorMessage,
        },
      };
    }
    // Confirmed Idle (cancelled or stale with no active challenge and not committed)
    return { kind: 'idle' };
  } catch {
    if (!isDisposed()) {
      return { kind: 'reconcile', requestId: activeChallenge.requestId };
    }
    return { kind: 'disposed' };
  } finally {
    if (timerId !== null) {
      window.clearTimeout(timerId);
    }
  }
}

export type CloseActionResult =
  | { kind: 'idle' }
  | { kind: 'committed'; prompt: ClosePromptState }
  | { kind: 'prompt'; prompt: ClosePromptState; latestRequestId?: number }
  | { kind: 'error'; error: string; snapshot: ProtectedWorkSnapshot };

export async function resolveCancelClose({
  challenge,
  protectedWorkRevision,
  getProtectedWorkSnapshot,
}: {
  challenge: WindowCloseChallenge;
  protectedWorkRevision: number;
  getProtectedWorkSnapshot: () => ProtectedWorkSnapshot;
}): Promise<CloseActionResult> {
  try {
    const result = await windowCloseApi.resolve(
      challenge.requestId,
      challenge.rendererGeneration,
      'cancel',
      protectedWorkRevision,
    );
    if (result.closeCommitted) {
      return {
        kind: 'committed',
        prompt: {
          challenge: null,
          snapshot: getProtectedWorkSnapshot(),
          protectedWorkRevision: result.protectedWorkRevision,
          phase: 'committed',
          error: null,
        },
      };
    }
    if (
      result.status === 'cancelled' ||
      (result.status === 'rejectedStale' && result.activeRequestId === null)
    ) {
      return { kind: 'idle' };
    }
    const nextChallenge: WindowCloseChallenge | null =
      result.activeRequestId !== null
        ? {
            requestId: result.activeRequestId,
            rendererGeneration: result.rendererGeneration,
            protectedWorkRevision: result.protectedWorkRevision,
          }
        : challenge;
    return {
      kind: 'prompt',
      latestRequestId: result.activeRequestId ?? undefined,
      prompt: {
        challenge: nextChallenge,
        snapshot: getProtectedWorkSnapshot(),
        protectedWorkRevision: result.protectedWorkRevision,
        phase: 'confirm',
        error:
          'Native close cancellation returned an updated state. Try returning to the editor again.',
      },
    };
  } catch (reason) {
    return {
      kind: 'error',
      snapshot: getProtectedWorkSnapshot(),
      error: `Failed to cancel pending window close: ${applicationError(reason).message}. Retry returning to the editor.`,
    };
  }
}

export async function resolveConfirmDiscardClose({
  challenge,
  protectedWorkRevision,
  syncCloseGuard,
  getProtectedWorkSnapshot,
}: {
  challenge: WindowCloseChallenge;
  protectedWorkRevision: number;
  syncCloseGuard: (ready: boolean) => Promise<{
    ack: Awaited<ReturnType<typeof windowCloseApi.setGuard>>;
    snapshot: ProtectedWorkSnapshot;
  }>;
  getProtectedWorkSnapshot: () => ProtectedWorkSnapshot;
}): Promise<CloseActionResult> {
  try {
    const { ack, snapshot: finalSnap } = await syncCloseGuard(true);
    if (ack.closeCommitted) {
      return {
        kind: 'committed',
        prompt: {
          challenge: null,
          snapshot: finalSnap,
          protectedWorkRevision: ack.protectedWorkRevision,
          phase: 'committed',
          error: null,
        },
      };
    }
    const currentRev = ack.protectedWorkRevision ?? protectedWorkRevision;
    const liveChallenge: WindowCloseChallenge | null =
      ack.activeRequestId !== null
        ? {
            requestId: ack.activeRequestId,
            rendererGeneration: ack.rendererGeneration,
            protectedWorkRevision: currentRev,
          }
        : challenge;
    const latestRequestId = ack.activeRequestId ?? undefined;
    if (finalSnap.unbypassableActiveCount > 0) {
      return {
        kind: 'prompt',
        latestRequestId,
        prompt: {
          challenge: liveChallenge,
          snapshot: finalSnap,
          protectedWorkRevision: currentRev,
          phase: 'confirm',
          error: null,
        },
      };
    }
    if (currentRev !== protectedWorkRevision) {
      return {
        kind: 'prompt',
        latestRequestId,
        prompt: {
          challenge: liveChallenge,
          snapshot: finalSnap,
          protectedWorkRevision: currentRev,
          phase: 'confirm',
          error:
            'Protected editor work changed while confirmation was open. Review the updated status and confirm again.',
        },
      };
    }
    const decision = finalSnap.hasAnyProtectedWork ? 'confirmedDiscard' : 'cleanAck';
    const result = await windowCloseApi.resolve(
      liveChallenge.requestId,
      liveChallenge.rendererGeneration,
      decision,
      currentRev,
    );
    if (result.status === 'approved' || result.closeCommitted) {
      return {
        kind: 'committed',
        prompt: {
          challenge: null,
          snapshot: getProtectedWorkSnapshot(),
          protectedWorkRevision: result.protectedWorkRevision,
          phase: 'committed',
          error: null,
        },
      };
    }
    const refreshedSnap = getProtectedWorkSnapshot();
    if (result.activeRequestId !== null) {
      const rotatedChallenge: WindowCloseChallenge = {
        requestId: result.activeRequestId,
        rendererGeneration: result.rendererGeneration,
        protectedWorkRevision: result.protectedWorkRevision,
      };
      return {
        kind: 'prompt',
        latestRequestId: result.activeRequestId,
        prompt: {
          challenge: rotatedChallenge,
          snapshot: refreshedSnap,
          protectedWorkRevision: result.protectedWorkRevision,
          phase: 'confirm',
          error:
            result.status === 'closeFailed'
              ? 'The native window close call failed. Retry closing or return to the editor.'
              : result.status === 'rejectedBlocked'
                ? 'A remote editor operation or cleanup is still active and blocked closing.'
                : result.status === 'rejectedStale'
                  ? 'Close challenge rotated; confirm again to close or return to the editor.'
                  : 'Protected editor state changed before closing; review the updated warning.',
        },
      };
    }
    if (result.status === 'rejectedStale') {
      return { kind: 'idle' };
    }
    return {
      kind: 'prompt',
      latestRequestId,
      prompt: {
        challenge: null,
        snapshot: refreshedSnap,
        protectedWorkRevision: result.protectedWorkRevision,
        phase: 'confirm',
        error:
          'The native window close state needs verification. Retry status check or return to the editor.',
      },
    };
  } catch (reason) {
    return {
      kind: 'error',
      snapshot: getProtectedWorkSnapshot(),
      error: `Failed to close UBGOps: ${applicationError(reason).message}`,
    };
  }
}
