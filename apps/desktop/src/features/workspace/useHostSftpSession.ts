import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { HostSession, SftpSessionInfo } from '@ubgops/protocol';
import { applicationError, filesApi } from '../../api/client';
import { isValidObservationRevision } from '../editor/editorLifecycle';
import { useOptionalReadOnlyEditor } from '../editor/ReadOnlyEditorRegistry';

export function sameSftpSession(left: SftpSessionInfo, right: SftpSessionInfo): boolean {
  return (
    left.hostId === right.hostId &&
    left.hostSessionId === right.hostSessionId &&
    left.id === right.id
  );
}

export interface UseHostSftpSessionOptions {
  readonly hostId: string;
  readonly connection: HostSession | undefined;
  readonly connectionIsError: boolean;
  readonly shouldEnsureOpen: boolean;
  readonly enabled?: boolean;
  readonly syncRegistry?: boolean;
}

export interface HostSftpCoordinatorState {
  readonly sftp: SftpSessionInfo | null;
  readonly sftpStale: boolean;
  readonly sftpError: string | null;
  readonly opening: boolean;
  readonly connected: boolean;
  readonly hostSessionId: string | null;
  readonly ownsConnection: boolean;
  readonly retryOpen: () => void;
  readonly clearError: () => void;
}

function isChannelRetiredByBackend(
  session: SftpSessionInfo,
  backendData: HostSession | undefined,
  connected: boolean,
  hostSessionId: string | null,
): boolean {
  if (!backendData || backendData.hostId !== session.hostId) return false;
  if (!isValidObservationRevision(backendData.observationRevision)) return false;
  if (backendData.observationRevision <= session.observationRevision) return false;
  return (
    !connected ||
    hostSessionId !== session.hostSessionId ||
    backendData.sftpChannel?.state === 'absent' ||
    backendData.sftpChannel?.state === 'retired' ||
    (backendData.sftpChannel?.state === 'active' &&
      backendData.sftpChannel.sftpSessionId !== session.id)
  );
}

/**
 * Single host-scoped SFTP coordinator.
 *
 * Ensures at most one active/in-flight SFTP open per `(hostId, hostSessionId)`
 * regardless of panel visibility (`Files` vs `Editor`), deduplicates StrictMode
 * or visibility flips, rejects stale async completions across host/session
 * generations, and retires cleanly on disconnect or backend channel retirement.
 */
export function useHostSftpSession({
  hostId,
  connection,
  connectionIsError,
  shouldEnsureOpen,
  enabled = true,
  syncRegistry = true,
}: UseHostSftpSessionOptions): HostSftpCoordinatorState {
  const registry = useOptionalReadOnlyEditor();
  const [sftp, setSftp] = useState<SftpSessionInfo | null>(null);
  const [sftpStale, setSftpStale] = useState(false);
  const [hadSession, setHadSession] = useState(false);
  const [sftpError, setSftpError] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);

  const hostSessionId = connection?.hostSessionId ?? null;
  const connected = connection?.state === 'connected' && hostSessionId !== null;
  const ownerKey = `${hostId}:${connected ? hostSessionId : ''}`;

  const mountedRef = useRef(true);
  const ownerKeyRef = useRef(ownerKey);
  const generationRef = useRef(0);
  const activeSessionRef = useRef<SftpSessionInfo | null>(null);
  const openingRef = useRef<{
    ownerKey: string;
    generation: number;
    promise: Promise<SftpSessionInfo>;
  } | null>(null);
  const hadSessionRef = useRef(false);
  const shouldEnsureOpenRef = useRef(shouldEnsureOpen);
  const registryRef = useRef(registry);
  const syncRegistryRef = useRef(syncRegistry);
  const prevEffectOwnerKeyRef = useRef<string | null>(null);
  const backendRef = useRef({
    data: connection,
    isError: connectionIsError,
    connected,
    hostSessionId,
  });

  useLayoutEffect(() => {
    shouldEnsureOpenRef.current = shouldEnsureOpen;
    registryRef.current = registry;
    syncRegistryRef.current = syncRegistry;
    backendRef.current = {
      data: connection,
      isError: connectionIsError,
      connected,
      hostSessionId,
    };
  }, [connection, connectionIsError, connected, hostSessionId, registry, shouldEnsureOpen, syncRegistry]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useLayoutEffect(() => {
    if (ownerKeyRef.current === ownerKey) return;
    ownerKeyRef.current = ownerKey;
    generationRef.current += 1;
    activeSessionRef.current = null;
    openingRef.current = null;
  }, [ownerKey]);

  // Open / reuse SFTP on explicit demand without leaking across generations or closing on hide.
  useEffect(() => {
    if (!enabled) return;

    const ownerKeyChanged = prevEffectOwnerKeyRef.current !== ownerKey;
    prevEffectOwnerKeyRef.current = ownerKey;

    if (!connected) {
      generationRef.current += 1;
      activeSessionRef.current = null;
      openingRef.current = null;
      let active = true;
      void Promise.resolve().then(() => {
        if (!active || !mountedRef.current) return;
        setSftp(null);
        setOpening(false);
        setSftpError(null);
        if (hadSessionRef.current) {
          setSftpStale(true);
        }
      });
      return () => {
        active = false;
      };
    }

    if (!shouldEnsureOpen) {
      // Hiding Files while Editor has no open demand must NOT close an active SFTP session
      // or cancel an already-dispatched same-generation open. Clear stale error on ownerKey change.
      let active = true;
      void Promise.resolve().then(() => {
        if (!active || !mountedRef.current) return;
        setOpening(false);
        if (ownerKeyChanged) {
          setSftp(null);
          setSftpError(null);
          if (hadSessionRef.current) {
            setSftpStale(true);
          }
        }
      });
      return () => {
        active = false;
      };
    }

    const existing = activeSessionRef.current;
    if (existing && existing.hostId === hostId && existing.hostSessionId === hostSessionId) {
      let active = true;
      void Promise.resolve().then(() => {
        if (!active || !mountedRef.current) return;
        setOpening(false);
        setSftpError(null);
      });
      return () => {
        active = false;
      };
    }

    const requestGeneration = generationRef.current;
    const requestOwnerKey = ownerKey;
    const requestHostId = hostId;
    const requestHostSessionId = hostSessionId;

    let pendingOpen = openingRef.current;
    if (
      !pendingOpen ||
      pendingOpen.ownerKey !== requestOwnerKey ||
      pendingOpen.generation !== requestGeneration
    ) {
      const createdOpen = {
        ownerKey: requestOwnerKey,
        generation: requestGeneration,
        promise: Promise.resolve().then(() => filesApi.open(requestHostId)),
      };
      openingRef.current = createdOpen;
      pendingOpen = createdOpen;

      void createdOpen.promise
        .then((session) => {
          const latest = backendRef.current;
          if (
            !mountedRef.current ||
            ownerKeyRef.current !== requestOwnerKey ||
            generationRef.current !== requestGeneration
          ) {
            return;
          }
          if (
            session.hostId !== requestHostId ||
            session.hostSessionId !== requestHostSessionId
          ) {
            throw new Error('The SFTP session does not match the current connection.');
          }
          if (
            !latest.isError &&
            isChannelRetiredByBackend(session, latest.data, latest.connected, latest.hostSessionId)
          ) {
            if (
              openingRef.current?.ownerKey === requestOwnerKey &&
              openingRef.current.promise === createdOpen.promise
            ) {
              openingRef.current = null;
            }
            setOpening(false);
            setSftp(null);
            if (hadSessionRef.current) {
              setSftpStale(true);
            }
            return;
          }

          if (
            openingRef.current?.ownerKey === requestOwnerKey &&
            openingRef.current.promise === createdOpen.promise
          ) {
            openingRef.current = null;
          }
          activeSessionRef.current = session;
          hadSessionRef.current = true;
          setHadSession(true);
          setSftp(session);
          setSftpStale(false);
          setSftpError(null);
          setOpening(false);
          if (syncRegistryRef.current && registryRef.current) {
            registryRef.current.syncHostConnection({
              hostId: session.hostId,
              connected: true,
              hostSessionId: session.hostSessionId,
              sftpSessionId: session.id,
              sftpChannelState: 'active',
              observationRevision: session.observationRevision,
              authoritative: true,
            });
          }
        })
        .catch((reason) => {
          // Retire this failed attempt even after hide, without evicting a newer owner or Promise.
          if (
            openingRef.current?.ownerKey === requestOwnerKey &&
            openingRef.current.promise === createdOpen.promise
          ) {
            openingRef.current = null;
          }
          if (
            !mountedRef.current ||
            ownerKeyRef.current !== requestOwnerKey ||
            generationRef.current !== requestGeneration
          ) {
            return;
          }
          setOpening(false);
          if (shouldEnsureOpenRef.current) {
            setSftpError(applicationError(reason).message);
          }
        });
    }

    let active = true;

    void Promise.resolve().then(() => {
      if (!active || !mountedRef.current) return;
      if (openingRef.current?.promise !== pendingOpen.promise) return;
      setOpening(true);
      setSftpError(null);
      if (hadSessionRef.current) {
        setSftpStale(true);
      }
    });

    return () => {
      active = false;
    };
  }, [
    connected,
    enabled,
    hostId,
    hostSessionId,
    ownerKey,
    retryNonce,
    shouldEnsureOpen,
  ]);

  // Synchronize backend observation revisions & retire stale handles cleanly.
  useEffect(() => {
    if (!enabled) return;
    if (
      !connection ||
      connectionIsError ||
      connection.hostId !== hostId ||
      !isValidObservationRevision(connection.observationRevision)
    ) {
      return;
    }

    const ownsCurrent =
      sftp !== null && sftp.hostId === hostId && sftp.hostSessionId === hostSessionId;
    const retiredByBackend =
      sftp !== null && isChannelRetiredByBackend(sftp, connection, connected, hostSessionId);

    if (retiredByBackend) {
      if (ownsCurrent) {
        generationRef.current += 1;
        activeSessionRef.current = null;
        openingRef.current = null;
      }
      if (syncRegistry && registry) {
        registry.syncHostConnection({
          hostId,
          connected,
          hostSessionId,
          sftpSessionId: connection.sftpChannel?.sftpSessionId ?? null,
          sftpChannelState: connection.sftpChannel?.state ?? 'absent',
          observationRevision: connection.observationRevision,
          authoritative: true,
        });
      }
      let active = true;
      void Promise.resolve().then(() => {
        if (!active || !mountedRef.current) return;
        setSftp(null);
        if (ownsCurrent) {
          setOpening(false);
        }
        if (hadSessionRef.current) {
          setSftpStale(true);
        }
      });
      return () => {
        active = false;
      };
    }

    if (syncRegistry && registry) {
      const sessionActiveNewer =
        ownsCurrent &&
        sftp !== null &&
        sftp.observationRevision >= connection.observationRevision;
      registry.syncHostConnection({
        hostId,
        connected: sessionActiveNewer ? true : connected,
        hostSessionId: sessionActiveNewer ? sftp.hostSessionId : hostSessionId,
        sftpSessionId: sessionActiveNewer
          ? sftp.id
          : (connection.sftpChannel?.sftpSessionId ?? null),
        sftpChannelState: sessionActiveNewer
          ? 'active'
          : (connection.sftpChannel?.state ?? 'absent'),
        observationRevision: sessionActiveNewer
          ? sftp.observationRevision
          : connection.observationRevision,
        authoritative: true,
      });
    }
  }, [
    connected,
    connection,
    connectionIsError,
    enabled,
    hostId,
    hostSessionId,
    registry,
    sftp,
    syncRegistry,
  ]);

  const liveSftp =
    connected && sftp && sftp.hostId === hostId && sftp.hostSessionId === hostSessionId
      ? sftp
      : null;

  const retryOpen = useCallback(() => {
    if (!connected) return;
    generationRef.current += 1;
    activeSessionRef.current = null;
    openingRef.current = null;
    setSftpError(null);
    setRetryNonce((value) => value + 1);
  }, [connected]);

  const clearError = useCallback(() => {
    setSftpError(null);
  }, []);

  return {
    sftp: liveSftp,
    sftpStale: liveSftp === null && (sftpStale || (!connected && hadSession)),
    sftpError,
    opening,
    connected,
    hostSessionId,
    ownsConnection: liveSftp !== null,
    retryOpen,
    clearError,
  };
}
