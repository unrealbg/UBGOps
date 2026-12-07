import { Suspense, lazy, useMemo, useRef, useState } from 'react';
import { Button, Notice, Spinner } from '@ubgops/ui';
import {
  composeConflictResolution,
  type ConflictRegionChoice,
} from './conflictMerge';
import {
  createInitialDiffSnapshot,
  type DiffComputationSnapshot,
  type DiffLayoutMode,
} from './diffMetrics';
import type { MonacoDiffHandle } from './MonacoDiffSurface';
import {
  peekRegisteredModelGeneration,
  type ApplyConflictRecoveryInput,
  type ConflictRecoveryState,
  type ReadOnlyDocumentTab,
} from './ReadOnlyEditorRegistry';

const LazyMonacoDiffSurface = lazy(() => import('./MonacoDiffSurface'));

type InspectionPair = 'local-vs-remote' | 'base-vs-local' | 'base-vs-remote' | 'remote-vs-proposed';

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

const utf8ByteEncoder = new TextEncoder();

function utf8Bytes(text: string): number {
  return utf8ByteEncoder.encode(text).length;
}

function choiceLabel(choice: ConflictRegionChoice): string {
  switch (choice) {
    case 'unresolved':
      return 'Unresolved';
    case 'local':
      return 'Keep Local';
    case 'remote':
      return 'Keep Remote';
    case 'bothLocalFirst':
      return 'Keep Both (Local first)';
    case 'bothRemoteFirst':
      return 'Keep Both (Remote first)';
  }
}

export interface ConflictRecoveryViewProps {
  readonly tab: ReadOnlyDocumentTab;
  readonly recovery: ConflictRecoveryState;
  readonly hostConnected: boolean;
  readonly closeFrozen: boolean;
  readonly busy: boolean;
  readonly fontSize: number;
  readonly wordWrap: 'off' | 'on';
  readonly onApplyRecovery: (input: ApplyConflictRecoveryInput) => void;
  readonly onCancelRecovery: () => void;
  readonly onReacquireRemote: () => void;
}

export function ConflictRecoveryView({
  tab,
  recovery,
  hostConnected,
  closeFrozen,
  busy,
  fontSize,
  wordWrap,
  onApplyRecovery,
  onCancelRecovery,
  onReacquireRemote,
}: ConflictRecoveryViewProps) {
  const [choiceState, setChoiceState] = useState<{
    recoveryId: string;
    choices: Record<string, ConflictRegionChoice>;
    selectedIndex: number;
    manualMode: boolean;
    manualText: string | null;
  }>(() => ({
    recoveryId: recovery.recoveryId,
    choices: {},
    selectedIndex: 0,
    manualMode: Boolean(recovery.mergeResult?.fallbackToManual),
    manualText: null,
  }));

  const activeChoices = useMemo(
    () => (choiceState.recoveryId === recovery.recoveryId ? choiceState.choices : {}),
    [choiceState.choices, choiceState.recoveryId, recovery.recoveryId],
  );
  const selectedConflictIndex =
    choiceState.recoveryId === recovery.recoveryId ? choiceState.selectedIndex : 0;
  const manualMode =
    choiceState.recoveryId === recovery.recoveryId
      ? choiceState.manualMode
      : Boolean(recovery.mergeResult?.fallbackToManual);
  const manualDraftText =
    choiceState.recoveryId === recovery.recoveryId ? choiceState.manualText : null;

  const conflicts = recovery.mergeResult?.conflicts ?? [];
  const [inspectionPairState, setInspectionPairState] = useState<{
    recoveryId: string;
    pair: InspectionPair;
  } | null>(null);
  const defaultPair: InspectionPair =
    conflicts.length === 0 ? 'remote-vs-proposed' : 'local-vs-remote';
  const inspectionPair: InspectionPair =
    inspectionPairState && inspectionPairState.recoveryId === recovery.recoveryId
      ? inspectionPairState.pair
      : defaultPair;
  const setInspectionPair = (pair: InspectionPair) =>
    setInspectionPairState({ recoveryId: recovery.recoveryId, pair });
  const [layoutMode, setLayoutMode] = useState<DiffLayoutMode>('side-by-side');
  const [effectiveLayout, setEffectiveLayout] = useState<DiffLayoutMode>('side-by-side');
  const [diffSnapshotState, setDiffSnapshotState] = useState<{
    key: string;
    snapshot: DiffComputationSnapshot;
  }>({
    key: '',
    snapshot: createInitialDiffSnapshot('idle', false),
  });
  const inspectDiffRef = useRef<MonacoDiffHandle | null>(null);

  const composed = useMemo(() => {
    if (!recovery.mergeResult || !recovery.remoteRevision) {
      return null;
    }
    return composeConflictResolution(
      recovery.mergeResult,
      activeChoices,
      recovery.remoteRevision.text,
      manualMode ? manualDraftText : null,
    );
  }, [recovery.mergeResult, recovery.remoteRevision, activeChoices, manualMode, manualDraftText]);

  const liveModelGen = peekRegisteredModelGeneration(tab.id);
  const isBufferStale = tab.bufferGeneration !== recovery.localBufferGeneration;
  const isModelStale =
    recovery.modelGeneration !== null &&
    liveModelGen !== null &&
    liveModelGen !== recovery.modelGeneration;
  const isStale = isBufferStale || isModelStale;

  const unresolvedCount = composed?.unresolvedCount ?? conflicts.length;
  const exceedingRemoteSaveCap = Boolean(
    composed?.validation &&
      composed.validation.canHoldLocally &&
      !composed.validation.canSave,
  );
  const exceedingLocalBufferCap = Boolean(
    composed?.validation && !composed.validation.canHoldLocally,
  );

  const canApplyNow = Boolean(
    recovery.phase === 'resolving' &&
      recovery.remoteRevision &&
      recovery.remoteRevision.authority.usable &&
      !isStale &&
      hostConnected &&
      !tab.disconnected &&
      !closeFrozen &&
      !busy &&
      tab.editState !== 'outcomeUnknown' &&
      tab.lastSaveOutcome !== 'outcomeUnknown' &&
      composed &&
      composed.unresolvedCount === 0 &&
      composed.resolvedText !== null &&
      composed.canApply,
  );

  const updateChoice = (regionId: string, nextChoice: ConflictRegionChoice) => {
    setChoiceState((prev) => {
      const base =
        prev.recoveryId === recovery.recoveryId
          ? prev
          : {
              recoveryId: recovery.recoveryId,
              choices: {},
              selectedIndex: 0,
              manualMode: false,
              manualText: null,
            };
      return {
        ...base,
        manualMode: false,
        manualText: null,
        choices: {
          ...base.choices,
          [regionId]: nextChoice,
        },
      };
    });
  };

  const chooseAll = (choice: 'local' | 'remote') => {
    const nextMap: Record<string, ConflictRegionChoice> = {};
    for (const region of conflicts) {
      nextMap[region.id] = choice;
    }
    setChoiceState({
      recoveryId: recovery.recoveryId,
      choices: nextMap,
      selectedIndex: selectedConflictIndex,
      manualMode: false,
      manualText: null,
    });
  };

  const enterManualMode = (seedText?: string) => {
    const initial =
      seedText ??
      composed?.resolvedText ??
      recovery.remoteRevision?.text ??
      recovery.localDraftText;
    setChoiceState((prev) => ({
      recoveryId: recovery.recoveryId,
      choices: prev.recoveryId === recovery.recoveryId ? prev.choices : {},
      selectedIndex: prev.recoveryId === recovery.recoveryId ? prev.selectedIndex : 0,
      manualMode: true,
      manualText: initial,
    }));
  };

  const inspectionTexts = useMemo(() => {
    const baseText = recovery.originalBaselineText;
    const localText = recovery.localDraftText;
    const remoteText = recovery.remoteRevision?.text ?? '';
    const proposedText = composed?.resolvedText ?? remoteText;

    switch (inspectionPair) {
      case 'base-vs-local':
        return {
          title: 'Original Base (Read-only) ↔ Local Draft at Conflict (Read-only)',
          original: baseText,
          modified: localText,
        };
      case 'base-vs-remote':
        return {
          title: 'Original Base (Read-only) ↔ Fresh Remote Revision (Read-only)',
          original: baseText,
          modified: remoteText,
        };
      case 'remote-vs-proposed':
        return {
          title: 'Fresh Remote Revision (Read-only) ↔ Proposed Local Result (Read-only preview)',
          original: remoteText,
          modified: proposedText,
        };
      case 'local-vs-remote':
      default:
        return {
          title: 'Local Draft at Conflict (Read-only) ↔ Fresh Remote Revision (Read-only)',
          original: localText,
          modified: remoteText,
        };
    }
  }, [
    recovery.originalBaselineText,
    recovery.localDraftText,
    recovery.remoteRevision,
    composed?.resolvedText,
    inspectionPair,
  ]);

  const inspectKey = `${recovery.recoveryId}:${inspectionPair}:${composed?.resolvedText?.length ?? -1}`;
  const activeDiffSnap =
    diffSnapshotState.key === inspectKey
      ? diffSnapshotState.snapshot
      : createInitialDiffSnapshot('idle', false);

  return (
    <div
      className="conflict-recovery-shell"
      data-testid="conflict-recovery-shell"
      data-recovery-phase={recovery.phase}
      data-recovery-id={recovery.recoveryId}
    >
      <div className="conflict-recovery-header">
        <div className="conflict-recovery-status-row">
          <strong className="conflict-recovery-title">Three-Way Conflict Recovery</strong>
          <span
            className={`conflict-count-pill ${unresolvedCount > 0 ? 'has-unresolved' : 'is-resolved'}`}
            data-testid="conflict-unresolved-count"
          >
            {recovery.phase === 'acquiringRemote'
              ? 'Acquiring fresh remote revision…'
              : recovery.phase === 'acquisitionFailed'
                ? 'Remote acquisition blocked/failed'
                : unresolvedCount > 0
                  ? `${unresolvedCount} unresolved ${unresolvedCount === 1 ? 'conflict' : 'conflicts'}`
                  : 'All conflicts resolved — ready for local apply'}
          </span>
          {recovery.mergeResult && (
            <span className="diff-flag-pill" data-testid="conflict-automerge-stats">
              Auto-composed: {recovery.mergeResult.autoResolvedCount}
              {recovery.mergeResult.identicalConcurrentCount > 0
                ? ` (${recovery.mergeResult.identicalConcurrentCount} identical)`
                : ''}
            </span>
          )}
          {recovery.mergeResult?.fallbackToManual && (
            <span
              className="diff-stat-pill diff-stat-pill--warning"
              data-testid="conflict-fallback-badge"
            >
              Bounded fallback ({recovery.mergeResult.fallbackReason})
            </span>
          )}
        </div>

        <div className="conflict-recovery-role-strip" data-testid="conflict-role-distinction">
          <span>
            <strong>Base:</strong> Original baseline ({formatBytes(utf8Bytes(recovery.originalBaselineText))} LF)
          </span>
          <span>·</span>
          <span>
            <strong>Local Draft:</strong> Protected at conflict ({formatBytes(utf8Bytes(recovery.localDraftText))} LF)
          </span>
          <span>·</span>
          <span>
            <strong>Fresh Remote:</strong>{' '}
            {recovery.remoteRevision
              ? `Acquired ${recovery.remoteRevision.authority.documentId} (${recovery.remoteRevision.originalBytes} B)`
              : 'Not acquired'}
          </span>
          <span>·</span>
          <span>
            <strong>Proposed Result:</strong> Local recovery proposal only — remote unchanged until Save &amp; Approve
            {tab.lastSavedAt ? ` (last confirmed save: ${new Date(tab.lastSavedAt).toLocaleTimeString()})` : ''}
          </span>
        </div>

        <div className="conflict-recovery-actions">
          {recovery.phase === 'resolving' && conflicts.length > 0 && (
            <>
              <Button
                disabled={conflicts.length === 0 || selectedConflictIndex <= 0}
                data-testid="conflict-prev-button"
                onClick={() =>
                  setChoiceState((prev) => ({
                    ...prev,
                    recoveryId: recovery.recoveryId,
                    choices: prev.recoveryId === recovery.recoveryId ? prev.choices : {},
                    manualMode: prev.recoveryId === recovery.recoveryId ? prev.manualMode : false,
                    manualText: prev.recoveryId === recovery.recoveryId ? prev.manualText : null,
                    selectedIndex: Math.max(0, selectedConflictIndex - 1),
                  }))
                }
              >
                Prev conflict
              </Button>
              <Button
                disabled={conflicts.length === 0 || selectedConflictIndex >= conflicts.length - 1}
                data-testid="conflict-next-button"
                onClick={() =>
                  setChoiceState((prev) => ({
                    ...prev,
                    recoveryId: recovery.recoveryId,
                    choices: prev.recoveryId === recovery.recoveryId ? prev.choices : {},
                    manualMode: prev.recoveryId === recovery.recoveryId ? prev.manualMode : false,
                    manualText: prev.recoveryId === recovery.recoveryId ? prev.manualText : null,
                    selectedIndex: Math.min(conflicts.length - 1, selectedConflictIndex + 1),
                  }))
                }
              >
                Next conflict
              </Button>
              <Button
                data-testid="conflict-keep-all-local"
                onClick={() => chooseAll('local')}
              >
                Keep all Local
              </Button>
              <Button
                data-testid="conflict-keep-all-remote"
                onClick={() => chooseAll('remote')}
              >
                Keep all Remote
              </Button>
            </>
          )}
          {recovery.phase === 'resolving' && (
            <Button
              aria-pressed={manualMode}
              data-testid="conflict-manual-edit-button"
              onClick={() => {
                if (manualMode) {
                  setChoiceState((prev) => ({
                    ...prev,
                    recoveryId: recovery.recoveryId,
                    manualMode: false,
                    manualText: null,
                  }));
                } else {
                  enterManualMode();
                }
              }}
            >
              {manualMode ? 'Use region choices' : 'Edit proposal manually'}
            </Button>
          )}
          {(recovery.phase === 'acquisitionFailed' || isStale) && (
            <Button
              disabled={busy || !hostConnected || tab.disconnected}
              data-testid="conflict-reacquire-button"
              onClick={onReacquireRemote}
            >
              Re-acquire remote
            </Button>
          )}
          <Button
            variant="ghost"
            disabled={busy}
            data-testid="conflict-cancel-button"
            onClick={onCancelRecovery}
          >
            Cancel recovery (Keep local draft)
          </Button>
          <Button
            variant="primary"
            disabled={!canApplyNow}
            data-testid="conflict-apply-button"
            title="Apply recovered content into the local editor buffer without saving remotely"
            onClick={() => {
              if (composed?.resolvedText == null || !recovery.remoteRevision) return;
              onApplyRecovery({
                recoveryId: recovery.recoveryId,
                resolvedText: composed.resolvedText,
                unresolvedCount: composed.unresolvedCount,
                expectedBufferGeneration: recovery.localBufferGeneration,
                expectedModelGeneration: recovery.modelGeneration,
                expectedHostSessionId: recovery.hostSessionId,
                expectedSftpSessionId: recovery.sftpSessionId,
                expectedRemoteDocumentId: recovery.remoteRevision.authority.documentId,
              });
            }}
          >
            Apply recovery locally
          </Button>
        </div>
      </div>

      {recovery.phase === 'acquiringRemote' && (
        <div className="conflict-recovery-banner">
          <Spinner label="Retiring stale authority and acquiring fresh authoritative remote revision…" />
        </div>
      )}

      {recovery.phase === 'acquisitionFailed' && recovery.failureMessage && (
        <div className="conflict-recovery-banner" data-testid="conflict-acquisition-error">
          <Notice tone="danger">
            <strong>Remote acquisition failed ({recovery.failureKind}):</strong>{' '}
            {recovery.failureMessage} Your local draft remains protected and unchanged.
          </Notice>
        </div>
      )}

      {isStale && recovery.phase === 'resolving' && (
        <div className="conflict-recovery-banner" data-testid="conflict-stale-banner">
          <Notice>
            The local editor buffer or model changed after this conflict recovery snapshot was prepared. Newer local edits will not be overwritten; re-acquire or cancel recovery.
          </Notice>
        </div>
      )}

      {recovery.mergeResult?.encodingDiff.differs && (
        <div className="conflict-recovery-banner" data-testid="conflict-encoding-diff">
          <Notice tone="neutral">{recovery.mergeResult.encodingDiff.summary}</Notice>
        </div>
      )}

      {exceedingRemoteSaveCap && composed?.validation && (
        <div className="conflict-recovery-banner" data-testid="conflict-payload-warning">
          <Notice>
            {composed.validation.reason} Applying locally is allowed within the 1.5 MiB local ceiling, but remote Save will remain blocked until content fits within 1 MiB.
          </Notice>
        </div>
      )}

      {exceedingLocalBufferCap && composed?.validation && (
        <div className="conflict-recovery-banner" data-testid="conflict-local-cap-error">
          <Notice tone="danger">{composed.validation.reason}</Notice>
        </div>
      )}

      {recovery.phase === 'resolving' && (
        <div className="conflict-recovery-workspace">
          <aside className="conflict-recovery-sidebar" aria-label="Conflict resolution regions">
            {conflicts.length === 0 ? (
              <div className="conflict-region-clean" data-testid="conflict-zero-regions">
                All local and remote edits composed cleanly without overlapping conflicts. Inspect the proposed result and click <strong>Apply recovery locally</strong>.
              </div>
            ) : (
              <div className="conflict-region-list" data-testid="conflict-region-list">
                {conflicts.map((region, idx) => {
                  const chosen = activeChoices[region.id] ?? 'unresolved';
                  const selected = idx === selectedConflictIndex;
                  return (
                    <div
                      key={region.id}
                      className={`conflict-region-card ${selected ? 'is-selected' : ''} ${chosen === 'unresolved' ? 'is-unresolved' : 'is-resolved'}`}
                      data-testid={`conflict-region-${region.id}`}
                    >
                      <button
                        type="button"
                        className="conflict-region-select"
                        onClick={() =>
                          setChoiceState((prev) => ({
                            ...prev,
                            recoveryId: recovery.recoveryId,
                            choices: prev.recoveryId === recovery.recoveryId ? prev.choices : {},
                            manualMode:
                              prev.recoveryId === recovery.recoveryId ? prev.manualMode : false,
                            manualText:
                              prev.recoveryId === recovery.recoveryId ? prev.manualText : null,
                            selectedIndex: idx,
                          }))
                        }
                      >
                        <span>
                          Conflict #{idx + 1} (Base L{region.baseStartLine}–{region.baseEndLine})
                        </span>
                        <span data-testid={`conflict-choice-status-${region.id}`}>
                          {choiceLabel(chosen)}
                        </span>
                      </button>

                      <div className="conflict-region-snippets">
                        <div>
                          <span className="conflict-snippet-label">Base:</span>
                          <pre className="conflict-snippet-pre">{region.baseText || '(empty)'}</pre>
                        </div>
                        <div>
                          <span className="conflict-snippet-label">Local:</span>
                          <pre className="conflict-snippet-pre">{region.localText || '(deleted)'}</pre>
                        </div>
                        <div>
                          <span className="conflict-snippet-label">Remote:</span>
                          <pre className="conflict-snippet-pre">{region.remoteText || '(deleted)'}</pre>
                        </div>
                      </div>

                      <div className="conflict-region-buttons">
                        <Button
                          variant={chosen === 'local' && !manualMode ? 'primary' : 'secondary'}
                          data-testid={`conflict-choose-local-${region.id}`}
                          onClick={() => updateChoice(region.id, 'local')}
                        >
                          Keep Local
                        </Button>
                        <Button
                          variant={chosen === 'remote' && !manualMode ? 'primary' : 'secondary'}
                          data-testid={`conflict-choose-remote-${region.id}`}
                          onClick={() => updateChoice(region.id, 'remote')}
                        >
                          Keep Remote
                        </Button>
                        <Button
                          variant={chosen === 'bothLocalFirst' && !manualMode ? 'primary' : 'secondary'}
                          data-testid={`conflict-choose-both-local-${region.id}`}
                          onClick={() => updateChoice(region.id, 'bothLocalFirst')}
                        >
                          Both (Local first)
                        </Button>
                        <Button
                          variant={chosen === 'bothRemoteFirst' && !manualMode ? 'primary' : 'secondary'}
                          data-testid={`conflict-choose-both-remote-${region.id}`}
                          onClick={() => updateChoice(region.id, 'bothRemoteFirst')}
                        >
                          Both (Remote first)
                        </Button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {manualMode && (
              <div className="conflict-manual-box" data-testid="conflict-manual-box">
                <div className="conflict-manual-header">
                  <strong>Manual local recovery proposal (read-only remote unchanged)</strong>
                  <div className="conflict-manual-seeds">
                    <Button
                      onClick={() => enterManualMode(recovery.localDraftText)}
                    >
                      Seed Local
                    </Button>
                    <Button
                      onClick={() => enterManualMode(recovery.remoteRevision?.text ?? '')}
                    >
                      Seed Remote
                    </Button>
                  </div>
                </div>
                <textarea
                  className="conflict-manual-textarea"
                  aria-label="Manual local recovery proposal"
                  data-testid="conflict-manual-textarea"
                  value={manualDraftText ?? ''}
                  onChange={(event) => {
                    const nextVal = event.target.value;
                    setChoiceState((prev) => ({
                      recoveryId: recovery.recoveryId,
                      choices: prev.recoveryId === recovery.recoveryId ? prev.choices : {},
                      selectedIndex:
                        prev.recoveryId === recovery.recoveryId ? prev.selectedIndex : 0,
                      manualMode: true,
                      manualText: nextVal,
                    }));
                  }}
                />
              </div>
            )}
            {composed?.resolvedText != null && !manualMode && (
              <div className="conflict-proposed-summary" data-testid="conflict-proposed-summary">
                <span className="conflict-snippet-label">
                  Proposed local result ({formatBytes(utf8Bytes(composed.resolvedText))} LF):
                </span>
                <pre className="conflict-snippet-pre" data-testid="conflict-proposed-text">
                  {composed.resolvedText || '(empty file)'}
                </pre>
              </div>
            )}
          </aside>

          <div className="conflict-recovery-inspector">
            <div className="conflict-inspector-toolbar" role="toolbar" aria-label="Conflict inspection views">
              <div className="view-mode-switch" role="group" aria-label="Compare surfaces">
                <Button
                  aria-pressed={inspectionPair === 'local-vs-remote'}
                  data-testid="conflict-inspect-local-remote"
                  onClick={() => setInspectionPair('local-vs-remote')}
                >
                  Local ↔ Remote
                </Button>
                <Button
                  aria-pressed={inspectionPair === 'base-vs-local'}
                  data-testid="conflict-inspect-base-local"
                  onClick={() => setInspectionPair('base-vs-local')}
                >
                  Base ↔ Local
                </Button>
                <Button
                  aria-pressed={inspectionPair === 'base-vs-remote'}
                  data-testid="conflict-inspect-base-remote"
                  onClick={() => setInspectionPair('base-vs-remote')}
                >
                  Base ↔ Remote
                </Button>
                <Button
                  aria-pressed={inspectionPair === 'remote-vs-proposed'}
                  disabled={!composed?.resolvedText && composed?.resolvedText !== ''}
                  data-testid="conflict-inspect-remote-proposed"
                  onClick={() => setInspectionPair('remote-vs-proposed')}
                >
                  Remote ↔ Proposed
                </Button>
              </div>
              <div className="conflict-inspector-meta">
                <span className="diff-pane-roles" data-testid="conflict-inspect-roles">
                  {inspectionTexts.title}
                </span>
                <span className="diff-stat-pill diff-stat-pill--clean">
                  {effectiveLayout === 'inline' ? 'Inline' : 'Side-by-side'} · {activeDiffSnap.stats.hunks} hunks
                </span>
                <Button
                  onClick={() =>
                    setLayoutMode((m) => (m === 'side-by-side' ? 'inline' : 'side-by-side'))
                  }
                >
                  Toggle layout
                </Button>
              </div>
            </div>

            <div className="conflict-inspector-diff-frame">
              <Suspense fallback={<Spinner label="Loading read-only conflict comparison…" />}>
                <LazyMonacoDiffSurface
                  mode="history-compare"
                  documentId={`conflict-inspect-${recovery.recoveryId}-${inspectionPair}`}
                  originalText={inspectionTexts.original}
                  modifiedText={inspectionTexts.modified}
                  languageId={tab.languageId}
                  fontSize={fontSize}
                  wordWrap={wordWrap}
                  ariaLabel={inspectionTexts.title}
                  diffRef={inspectDiffRef}
                  editable={false}
                  newline={recovery.remoteRevision?.newline ?? tab.newline}
                  bom={recovery.remoteRevision?.bom ?? tab.bom}
                  layoutMode={layoutMode}
                  onEffectiveLayoutChange={setEffectiveLayout}
                  onDiffStateChange={(snapshot) =>
                    setDiffSnapshotState({ key: inspectKey, snapshot })
                  }
                />
              </Suspense>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
