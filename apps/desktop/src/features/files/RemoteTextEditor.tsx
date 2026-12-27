import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { FileOperationPlan, Host, RemoteTextDocument, SftpSessionInfo, TransferJob } from '@ubgops/protocol';
import { Button, Modal, Notice } from '@ubgops/ui';
import { applicationError, filesApi } from '../../api/client';
import { useOptionalReadOnlyEditor } from '../editor/ReadOnlyEditorRegistry';
import { canonicalDisplayPath, isExactTransferJobMatch } from '../editor/editorLifecycle';

function owns(session: SftpSessionInfo | null, document: RemoteTextDocument) {
  return !!session && session.hostId === document.hostId &&
    session.hostSessionId === document.hostSessionId && session.id === document.sftpSessionId;
}
function documentOwner(document: RemoteTextDocument) {
  return { hostId: document.hostId, hostSessionId: document.hostSessionId, id: document.sftpSessionId };
}

export function RemoteTextEditor({ initial, host, session, connected, visible, transfers, onClose, onDirtyChange, onDocumentChange, onModalGuardChange, onTransferActiveChange }:
  {
    initial: RemoteTextDocument;
    host: Host;
    session: SftpSessionInfo | null;
    connected: boolean;
    visible: boolean;
    transfers: TransferJob[];
    onClose: () => void;
    onDirtyChange?: (dirty: boolean) => void;
    onDocumentChange?: (document: RemoteTextDocument) => void;
    onModalGuardChange?: (active: boolean) => void;
    onTransferActiveChange?: (active: boolean) => void;
  }) {
  const editorRegistry = useOptionalReadOnlyEditor();
  const closeFrozen = editorRegistry?.closeAdmissionFrozen ?? false;
  const closeFrozenRef = useRef(closeFrozen);
  useLayoutEffect(() => { closeFrozenRef.current = closeFrozen; }, [closeFrozen]);
  function isFrozenNow() {
    return closeFrozenRef.current || Boolean(editorRegistry?.isCloseAdmissionFrozen());
  }
  const [document, setDocument] = useState(initial);
  const [text, setText] = useState(initial.text);
  const [baseline, setBaseline] = useState(initial.text);
  const [revisionStale, setRevisionStale] = useState(false);
  const [approval, setApproval] = useState<{ session: SftpSessionInfo; plan: FileOperationPlan; text: string; bufferGeneration: number } | null>(null);
  const [jobId, setJobId] = useState<string | null>(null);
  const [executing, setExecuting] = useState(false);
  const [planning, setPlanning] = useState(false);
  const [canceling, setCanceling] = useState(false);
  const [cancelNotice, setCancelNotice] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [auditWarning, setAuditWarning] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<'close' | 'reload' | null>(null);
  const planningGuard = useRef(false);
  const submittedText = useRef<string | null>(null);
  const activeSaveOpIdRef = useRef<number | null>(null);
  const expectedJobMetaRef = useRef<{
    jobId: string;
    destinationDisplay: string;
    path: string;
    owner: { hostId: string; hostSessionId: string; id: string };
    saveOpId: number;
  } | null>(null);
  const approvalRef = useRef<typeof approval>(null);
  const generation = useRef(0);
  const bufferGeneration = useRef(0);
  const textRef = useRef(initial.text);
  const documentRef = useRef(initial);
  const retired = useRef(false);
  const mounted = useRef(true);
  const discardedPlans = useRef(new Set<string>());
  const discardedDocuments = useRef(new Set<string>());
  const confirmationRef = useRef<'close' | 'reload' | null>(null);
  const textAreaRef = useRef<HTMLTextAreaElement>(null);
  const scopeRef = useRef({ session, connected, visible });
  useLayoutEffect(() => { scopeRef.current = { session, connected, visible }; }, [session, connected, visible]);
  useEffect(() => {
    if (visible && !confirmationRef.current && !approvalRef.current && !closeFrozen) textAreaRef.current?.focus();
  }, [visible, closeFrozen]);
  useEffect(() => {
    if (!editorRegistry) return;
    const doc = documentRef.current;
    editorRegistry.registerExternalEdit(documentOwner(doc), doc.path, doc.id);
  }, [editorRegistry]);
  const dirty = text !== baseline;
  useEffect(() => {
    onDirtyChange?.(dirty);
    if (editorRegistry) {
      editorRegistry.setExternalEditDirty(document.id, dirty);
    }
  }, [dirty, document.id, editorRegistry, onDirtyChange]);
  const modalGuardActive = Boolean(
    approval || confirm || executing || planning || canceling || reloading,
  );
  useLayoutEffect(() => {
    onModalGuardChange?.(modalGuardActive);
  }, [modalGuardActive, onModalGuardChange]);
  useEffect(
    () => () => {
      onModalGuardChange?.(false);
    },
    [onModalGuardChange],
  );
  const transferActive = Boolean(jobId || executing);
  useLayoutEffect(() => {
    onTransferActiveChange?.(transferActive);
  }, [onTransferActiveChange, transferActive]);
  useEffect(
    () => () => {
      onTransferActiveChange?.(false);
    },
    [onTransferActiveChange],
  );
  const authorityLive = connected && owns(session, document);
  const destinationFenced = Boolean(
    editorRegistry && session && owns(session, document) && editorRegistry.hasUnresolvedMutationFence(documentOwner(document), document.path),
  );
  const stale = !authorityLive || revisionStale || destinationFenced;
  const canPlan = visible && !closeFrozen && authorityLive && !revisionStale && !destinationFenced && dirty && !planning && !canceling && !approval && !jobId && !executing && !reloading && !confirm;

  function discardPlanOnce(owner: SftpSessionInfo, planId: string) {
    if (discardedPlans.current.has(planId)) return;
    discardedPlans.current.add(planId);
    void filesApi.discardPlan(owner, planId).catch(() => undefined);
  }
  function discardDocumentOnce(value: RemoteTextDocument) {
    const alreadyDiscarded = discardedDocuments.current.has(value.id);
    if (!alreadyDiscarded) {
      discardedDocuments.current.add(value.id);
    }
    if (editorRegistry) {
      editorRegistry.retireExternalEdit(value, { alreadyDiscarded });
      return;
    }
    if (!alreadyDiscarded) {
      void filesApi.discardTextDocument(documentOwner(value), value.id).catch(() => undefined);
    }
  }

  function forgetApproval(updateState = true) {
    const pending = approvalRef.current;
    approvalRef.current = null;
    if (updateState && mounted.current) setApproval(null);
    if (pending) {
      editorRegistry?.setExternalApprovalPending(documentRef.current.id, null);
      if (updateState && mounted.current) setRevisionStale(true);
      discardPlanOnce(pending.session, pending.plan.id);
    }
  }

  async function cancelApproval() {
    const pending = approvalRef.current;
    if (!pending || canceling) return;
    approvalRef.current = null;
    setApproval(null);
    setCanceling(true);
    setCancelNotice(false);
    setError(null);
    const requestGeneration = generation.current;
    const requestDocumentId = documentRef.current.id;
    editorRegistry?.beginExternalOperation(requestDocumentId, 'cancellingPlan', { planId: pending.plan.id });
    try {
      const released = await filesApi.discardEditorPlan(pending.session, pending.plan.id);
      if (!released) {
        if (mounted.current && !retired.current && documentRef.current.id === requestDocumentId) {
          setRevisionStale(true);
          setError('The save plan was not confirmed cancelled. Reload the remote file before saving again.');
        }
        return;
      }
      const current = scopeRef.current;
      if (!mounted.current || retired.current) return;
      if (documentRef.current.id !== requestDocumentId) return;
      if (generation.current !== requestGeneration || !current.connected || !current.visible ||
          !owns(current.session, documentRef.current) ||
          new Date(pending.plan.expiresAt).getTime() <= Date.now()) {
        setRevisionStale(true);
        return;
      }
      setCancelNotice(true);
    } catch (reason) {
      if (mounted.current && !retired.current && documentRef.current.id === requestDocumentId) {
        setRevisionStale(true);
        setError(`Save cancellation could not be confirmed: ${applicationError(reason).message} Reload the remote file before saving again.`);
      }
    } finally {
      editorRegistry?.endExternalOperation(requestDocumentId, 'cancellingPlan');
      if (mounted.current && !retired.current) setCanceling(false);
    }
  }

  function retire() {
    if (retired.current) return;
    retired.current = true;
    generation.current += 1;
    planningGuard.current = false;
    forgetApproval(false);
    discardDocumentOnce(documentRef.current);
  }

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      generation.current += 1;
      // React development StrictMode may replay effects without unmounting.
      void Promise.resolve().then(() => { if (!mounted.current) retire(); });
    };
    // Retirement uses the latest document/approval refs; the lifetime effect must not restart.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (authorityLive && visible) return;
    generation.current += 1;
    planningGuard.current = false;
    let active = true;
    void Promise.resolve().then(() => {
      if (!active) return;
      setPlanning(false);
      setReloading(false);
      setCancelNotice(false);
      forgetApproval();
    });
    return () => { active = false; };
    // The approval ref is intentionally read at the session transition, not captured on render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authorityLive, document.id, visible]);

  useEffect(() => {
    if (!jobId) return;
    const expectedMeta = expectedJobMetaRef.current;
    const job = expectedMeta && expectedMeta.jobId === jobId
      ? transfers.find((value) =>
          isExactTransferJobMatch(value, {
            hostId: expectedMeta.owner.hostId,
            hostSessionId: expectedMeta.owner.hostSessionId,
            sftpSessionId: expectedMeta.owner.id,
            path: expectedMeta.path,
            jobId,
            expectedDestinationDisplay: expectedMeta.destinationDisplay,
          }),
        )
      : editorRegistry
        ? undefined
        : transfers.find((value) => value.id === jobId);
    if (!job) return;
    const saveOpId = activeSaveOpIdRef.current ?? expectedMeta?.saveOpId ?? 0;
    if (job.state === 'completed') {
      if (submittedText.current !== null) setBaseline(submittedText.current);
      submittedText.current = null;
      activeSaveOpIdRef.current = null;
      expectedJobMetaRef.current = null;
      editorRegistry?.settleExternalSave(documentRef.current.id, saveOpId, 'confirmed', {
        jobId: job.id,
        expectedDestinationDisplay: job.destinationDisplay,
      });
      setRevisionStale(true); // A new open is required before another save.
      setJobId(null);
    } else if (
      job.state === 'failed' ||
      job.state === 'cancelled' ||
      job.state === 'outcomeUnknown'
    ) {
      const isUnknownOutcome =
        job.state === 'outcomeUnknown' || job.error?.code === 'outcomeUnknown';
      const outcome = isUnknownOutcome
        ? 'outcomeUnknown'
        : job.state === 'cancelled'
          ? 'cancelled'
          : 'failed';
      const msg = job.error?.message ?? `Editor save ended as ${job.state}. Reload before another save.`;
      activeSaveOpIdRef.current = null;
      expectedJobMetaRef.current = null;
      editorRegistry?.settleExternalSave(documentRef.current.id, saveOpId, outcome, {
        jobId: job.id,
        expectedDestinationDisplay: job.destinationDisplay,
        terminalOutcomeUnknown: isUnknownOutcome,
        reason: msg,
      });
      setRevisionStale(true);
      setError(msg);
      setJobId(null);
    }
  }, [transfers, jobId, editorRegistry]);

  async function reviewSave() {
    if (isFrozenNow() || planningGuard.current || !canPlan || !session || !mounted.current || retired.current) return;
    const requestDocument = document;
    const opStart = editorRegistry?.beginExternalOperation(requestDocument.id, 'planning');
    if (opStart && !opStart.ok) {
      setError(opStart.reason);
      return;
    }
    planningGuard.current = true;
    onModalGuardChange?.(true);
    setPlanning(true);
    const requestGeneration = ++generation.current;
    const requestText = textRef.current;
    const requestBufferGeneration = bufferGeneration.current;
    const owner = session;
    setError(null);
    setCancelNotice(false);
    try {
      const plan = await filesApi.planTextSave(owner, requestDocument.id, requestText);
      const current = scopeRef.current;
      if (!mounted.current || retired.current || generation.current !== requestGeneration ||
          !current.connected || !current.visible || !owns(current.session, requestDocument) ||
          requestDocument.id !== documentRef.current.id || confirmationRef.current ||
          textRef.current !== requestText || bufferGeneration.current !== requestBufferGeneration ||
          isFrozenNow()) {
        editorRegistry?.endExternalOperation(requestDocument.id, 'planning');
        discardPlanOnce(owner, plan.id);
        if (mounted.current && !retired.current && generation.current === requestGeneration) {
          setRevisionStale(true);
          setError('The text changed while save review was prepared. Reload the remote file before saving.');
        }
        return;
      }
      const next = { session: owner, plan, text: requestText, bufferGeneration: requestBufferGeneration };
      approvalRef.current = next;
      editorRegistry?.setExternalApprovalPending(requestDocument.id, plan.id);
      setApproval(next);
    } catch (reason) {
      editorRegistry?.endExternalOperation(requestDocument.id, 'planning');
      if (mounted.current && !retired.current && generation.current === requestGeneration) {
        const failure = applicationError(reason);
        setError(failure.message);
        setRevisionStale(true); // Planning consumes the document token even when it fails.
      }
    } finally {
      if (mounted.current && !retired.current && generation.current === requestGeneration) {
        planningGuard.current = false;
        setPlanning(false);
      }
    }
  }

  async function approve() {
    if (isFrozenNow()) return;
    const pending = approvalRef.current;
    if (!pending) return;
    const current = scopeRef.current;
    const activeDoc = documentRef.current;
    if (!mounted.current || retired.current || !current.connected || !current.visible ||
        !owns(current.session, activeDoc) || current.session?.id !== pending.session.id ||
        pending.text !== textRef.current || pending.bufferGeneration !== bufferGeneration.current) {
      forgetApproval(true);
      return;
    }
    const opStart = editorRegistry?.beginExternalOperation(activeDoc.id, 'executing', { planId: pending.plan.id });
    if (opStart && !opStart.ok) {
      forgetApproval(false);
      if (mounted.current) {
        setApproval(null);
        setRevisionStale(true);
        setError(opStart.reason);
      }
      discardPlanOnce(pending.session, pending.plan.id);
      return;
    }
    approvalRef.current = null;
    if (mounted.current) setApproval(null);
    setCancelNotice(false);
    const saveOpId = opStart ? opStart.saveOpId : 0;
    activeSaveOpIdRef.current = saveOpId;
    try {
      submittedText.current = pending.text;
      setAuditWarning(null);
      setExecuting(true);
      const execution = await filesApi.execute(pending.session, pending.plan.id);
      const jobs = Array.isArray(execution?.jobs) ? execution.jobs : [];
      const auditFailed = execution?.auditStatus === 'failed';
      if (!mounted.current || retired.current) {
        if (jobs.length === 1 && jobs[0]) {
          editorRegistry?.bindExternalTransferJob(activeDoc.id, saveOpId, jobs[0]);
        } else {
          editorRegistry?.settleExternalSave(activeDoc.id, saveOpId, 'outcomeUnknown', {
            jobId: null,
            expectedDestinationDisplay: null,
            terminalOutcomeUnknown: false,
            reason: 'The editor unmounted before save execution status could be read.',
          });
        }
        return;
      }
      const job = jobs[0];
      if (jobs.length !== 1 || !job) {
        const reason = 'The editor save did not return one transfer job.';
        activeSaveOpIdRef.current = null;
        editorRegistry?.settleExternalSave(activeDoc.id, saveOpId, 'outcomeUnknown', {
          jobId: null,
          expectedDestinationDisplay: null,
          terminalOutcomeUnknown: false,
          reason,
        });
        setRevisionStale(true);
        setError(reason);
        return;
      }
      expectedJobMetaRef.current = {
        jobId: job.id,
        destinationDisplay: job.destinationDisplay,
        path: activeDoc.path,
        owner: documentOwner(activeDoc),
        saveOpId,
      };
      editorRegistry?.bindExternalTransferJob(activeDoc.id, saveOpId, job);
      if (auditFailed) {
        setAuditWarning(
          'The save was accepted, but the local audit record could not be persisted.',
        );
      }
      if (job.state === 'completed') {
        submittedText.current = null;
        activeSaveOpIdRef.current = null;
        expectedJobMetaRef.current = null;
        setBaseline(pending.text);
        setRevisionStale(true);
        return;
      }
      if (job.state === 'failed' || job.state === 'cancelled' || job.state === 'outcomeUnknown') {
        activeSaveOpIdRef.current = null;
        expectedJobMetaRef.current = null;
        setRevisionStale(true);
        setError(job.error?.message ?? `Editor save ended as ${job.state}. Reload before another save.`);
        return;
      }
      setJobId(job.id);
    } catch (reason) {
      const msg = applicationError(reason).message;
      activeSaveOpIdRef.current = null;
      expectedJobMetaRef.current = null;
      editorRegistry?.settleExternalSave(activeDoc.id, saveOpId, 'outcomeUnknown', {
        jobId: null,
        expectedDestinationDisplay: null,
        terminalOutcomeUnknown: true,
        reason: msg,
      });
      if (mounted.current && !retired.current) {
        setRevisionStale(true);
        setError(msg);
      }
    } finally { if (mounted.current && !retired.current) setExecuting(false); }
  }

  async function reload() {
    if (isFrozenNow()) return;
    const current = scopeRef.current;
    if (!current.connected || !current.session || !visible || retired.current || !mounted.current) return;
    const oldDocument = documentRef.current;
    if (editorRegistry?.hasUnresolvedMutationFence(current.session, oldDocument.path)) {
      setRevisionStale(true);
      setError('Cannot reopen writable authority while a prior mutation outcome is unresolved on this path.');
      return;
    }
    const opStart = editorRegistry?.beginExternalOperation(oldDocument.id, 'reloading');
    if (opStart && !opStart.ok) {
      setError(opStart.reason);
      return;
    }
    const requestGeneration = ++generation.current;
    const pending = approvalRef.current;
    approvalRef.current = null;
    setApproval(null);
    setRevisionStale(true);
    setError(null);
    setCancelNotice(false);
    onModalGuardChange?.(true);
    setReloading(true);
    try {
      if (pending && !discardedPlans.current.has(pending.plan.id)) {
        discardedPlans.current.add(pending.plan.id);
        await filesApi.discardPlan(pending.session, pending.plan.id).catch(() => undefined);
      }
      let oldAlreadyDiscarded = discardedDocuments.current.has(oldDocument.id);
      if (!oldAlreadyDiscarded) {
        discardedDocuments.current.add(oldDocument.id);
        try {
          await filesApi.discardTextDocument(documentOwner(oldDocument), oldDocument.id);
          oldAlreadyDiscarded = true;
        } catch (discardReason) {
          editorRegistry?.abandonExternalAuthority(oldDocument);
          if (mounted.current && !retired.current && generation.current === requestGeneration) {
            setError(`Could not release previous editor authority: ${applicationError(discardReason).message}`);
          }
          return;
        }
      }
      const afterDiscard = scopeRef.current;
      if (!mounted.current || retired.current || generation.current !== requestGeneration ||
          !afterDiscard.connected || !afterDiscard.session || !afterDiscard.visible) {
        return;
      }
      const next = await filesApi.openText(afterDiscard.session, oldDocument.path);
      const latest = scopeRef.current;
      if (!mounted.current || retired.current || generation.current !== requestGeneration ||
          !latest.connected || !latest.visible || !owns(latest.session, next) || isFrozenNow()) {
        discardDocumentOnce(next);
        return;
      }
      if (editorRegistry && !editorRegistry.replaceExternalAuthority(oldDocument, next, { oldAlreadyDiscarded })) {
        setRevisionStale(true);
        setError('Could not bind refreshed editor authority in coordinator.');
        return;
      }
      documentRef.current = next;
      textRef.current = next.text;
      bufferGeneration.current += 1;
      setDocument(next);
      setText(next.text);
      setBaseline(next.text);
      setRevisionStale(false);
      setJobId(null);
      onDocumentChange?.(next);
    } catch (reason) {
      if (mounted.current && !retired.current && generation.current === requestGeneration) setError(applicationError(reason).message);
    } finally {
      editorRegistry?.endExternalOperation(documentRef.current.id, 'reloading');
      if (mounted.current && !retired.current && generation.current === requestGeneration) setReloading(false);
    }
  }

  function close() {
    if (isFrozenNow()) return;
    if (dirty) {
      confirmationRef.current = 'close';
      onModalGuardChange?.(true);
      setConfirm('close');
      return;
    }
    retire();
    onClose();
  }

  if (!visible) return null;
  return <section className="remote-text-editor" aria-label="Remote text editor"
    onKeyDown={(event) => {
      if (event.code === 'KeyS' && event.ctrlKey && !event.altKey && !event.metaKey &&
          !event.getModifierState('AltGraph') && !event.repeat && canPlan &&
          !isFrozenNow() && !planningGuard.current && !confirmationRef.current) {
        event.preventDefault(); void reviewSave();
      }
    }}>
    <header><h2>{canonicalDisplayPath(document.path.split('/').at(-1) ?? document.path)}</h2><span>{dirty ? 'Unsaved changes' : 'No unsaved changes'}</span></header>
    <p>Host: {host.displayName} · Path: <code>{canonicalDisplayPath(document.path)}</code></p>
    <p>UTF-8 · {document.newline === 'crLf' ? 'CRLF' : 'LF'} · {document.bom ? 'BOM' : 'No BOM'} · 1 MiB maximum</p>
    {stale && <Notice>Remote authority is stale or disconnected. Local text is retained; reload the remote file before saving.</Notice>}
    {jobId && <Notice>Saving staged text; wait for the transfer result.</Notice>}
    {error && <Notice>{error}</Notice>}
    {auditWarning && (
      <Notice tone="warning" data-testid="remote-editor-audit-warning">
        {auditWarning}
      </Notice>
    )}
    {canceling && <Notice tone="neutral">Cancelling save review…</Notice>}
    {cancelNotice && <Notice tone="neutral">Save cancelled. Your unsaved changes are retained.</Notice>}
    <label className="field"><span>Remote text</span><textarea ref={textAreaRef} aria-label="Remote text" spellCheck={false} value={text} disabled={closeFrozen || !!jobId || !!approval || executing || reloading}
      onChange={(event) => {
        if (isFrozenNow()) return;
        const nextValue = event.target.value;
        textRef.current = nextValue;
        bufferGeneration.current += 1;
        onDirtyChange?.(nextValue !== baseline);
        editorRegistry?.setExternalEditDirty(documentRef.current.id, nextValue !== baseline);
        setText(nextValue);
      }} /></label>
    <div className="modal-actions">
      <Button disabled={!canPlan} onClick={() => void reviewSave()}>Save / review</Button>
      <Button disabled={closeFrozen || !connected || !session || !!jobId || executing || canceling || reloading} onClick={() => { if (dirty) { confirmationRef.current = 'reload'; onModalGuardChange?.(true); setConfirm('reload'); } else void reload(); }}>Reload remote</Button>
      <Button disabled={closeFrozen || !!jobId || executing || reloading} onClick={close}>Close</Button>
    </div>
    {approval && authorityLive && <Modal title="Approve remote text save" onClose={() => { void cancelApproval(); }}>
      <p>Host: {host.displayName}. Edit / replace content at <code>{canonicalDisplayPath(document.path)}</code>.</p>
      <p>Risk: {approval.plan.risk}. Original: {document.originalBytes} bytes. New: {approval.plan.items[0]?.sizeBytes} bytes.</p>
      <p>The one-time plan expires at {new Date(approval.plan.expiresAt).toLocaleTimeString()}.</p>
      <div className="modal-actions"><Button disabled={closeFrozen || executing || canceling} onClick={() => void cancelApproval()}>Cancel</Button><Button disabled={closeFrozen || executing || canceling || !authorityLive} onClick={() => void approve()}>Approve and save</Button></div>
    </Modal>}
    {confirm && <Modal title={confirm === 'close' ? 'Discard unsaved changes?' : 'Reload remote text?'} onClose={() => { confirmationRef.current = null; setConfirm(null); }}>
      <p>Unsaved local text will be lost.</p>
      {confirm === 'reload' && !authorityLive && (
        <Notice tone="warning">Host disconnected or SFTP authority expired. Reconnect before reloading from remote; your local text is preserved.</Notice>
      )}
      <div className="modal-actions"><Button onClick={() => { confirmationRef.current = null; setConfirm(null); }}>Keep editing</Button>
        <Button variant="danger" disabled={confirm === 'reload' && !authorityLive} onClick={() => { const action = confirm; confirmationRef.current = null; setConfirm(null); if (action === 'close') { retire(); onClose(); } else void reload(); }}>Discard changes</Button></div>
    </Modal>}
  </section>;
}
