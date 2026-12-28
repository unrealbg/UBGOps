import { useState } from 'react';
import type { QueryClient } from '@tanstack/react-query';
import type { CredentialInput, Host, HostInput } from '@ubgops/protocol';
import { applicationError, hostApi } from '../api/client';
import { hostKeys } from '../api/queries';
import { useSelection } from '../state/selection';
import type { WorkspaceSection } from '../components/HostSidebar';
import {
  admitHostSwitchTransition,
  type HostTransitionGuardEvaluation,
} from '../features/workspace/workspaceTransitionAdmission';
import type { DialogState } from './appWorkspaceTypes';

export function useHostCrudActions({
  hostId,
  section,
  queryClient,
  select,
  registerHost,
  canPurgeHost,
  purgeHost,
  closeIfBoundToDeletedHost,
  getLiveHostGuard,
  setNavigationBlockedNotice,
  applySectionPreset,
  setChromeFocus,
  cleanupDeletedHostState,
}: {
  hostId: string | null;
  section: WorkspaceSection;
  queryClient: QueryClient;
  select: (id: string | null) => void;
  registerHost: (hostId: string) => void;
  canPurgeHost: (hostId: string) => { allowed: boolean; reason?: string | null };
  purgeHost: (hostId: string) => void;
  closeIfBoundToDeletedHost: (hostId: string) => Promise<unknown>;
  getLiveHostGuard: (targetHostId: string | null | undefined) => HostTransitionGuardEvaluation;
  setNavigationBlockedNotice: (notice: string | null) => void;
  applySectionPreset: (targetHostId: string, nextSection: WorkspaceSection) => void;
  setChromeFocus: (focused: boolean) => void;
  cleanupDeletedHostState: (deletedHostId: string) => void;
}) {
  const [dialog, setDialog] = useState<DialogState>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [auditWarningNotice, setAuditWarningNotice] = useState<string | null>(null);

  // Do not move this into useMutation: its cache retains mutation variables, including secrets.
  async function saveHost(
    input: HostInput,
    credential: CredentialInput | null,
    keyImportGrantId?: string | null,
  ) {
    const { host: saved, auditStatus, cleanupWarning } = keyImportGrantId
      ? await hostApi.save(input, credential, keyImportGrantId)
      : await hostApi.save(input, credential);
    const saveWarnings: string[] = [];
    if (auditStatus === 'failed') {
      saveWarnings.push(
        `Saved host "${saved.displayName}", but the local audit record could not be persisted.`,
      );
    }
    if (cleanupWarning) {
      saveWarnings.push(cleanupWarning);
    }
    setAuditWarningNotice(saveWarnings.length > 0 ? saveWarnings.join(' ') : null);
    registerHost(saved.id);
    await queryClient.invalidateQueries({ queryKey: hostKeys.all });
    await queryClient.invalidateQueries({ queryKey: hostKeys.session(saved.id) });
    const currentHostId = useSelection.getState().hostId;
    if (currentHostId && currentHostId !== saved.id) {
      const admission = admitHostSwitchTransition(
        getLiveHostGuard(currentHostId),
        currentHostId,
        saved.id,
      );
      if (!admission.allowed) {
        setNavigationBlockedNotice(
          `Saved host "${saved.displayName}". Stayed on current host: ${admission.reason}`,
        );
        return;
      }
    }
    setNavigationBlockedNotice(null);
    select(saved.id);
    if (section === 'terminal' || section === 'files') {
      applySectionPreset(saved.id, section);
    }
  }

  async function deleteHost(host: Host) {
    const purgeCheck = canPurgeHost(host.id);
    if (!purgeCheck.allowed) {
      setDeleteError(
        purgeCheck.reason ??
          'Resolve or save unsaved editor work on this host before deleting it.',
      );
      return;
    }
    setDeleting(true);
    setDeleteError(null);
    try {
      const { auditStatus, cleanupWarning } = await hostApi.delete(host.id);
      const deleteWarnings: string[] = [];
      if (auditStatus === 'failed') {
        deleteWarnings.push(
          `Deleted host "${host.displayName}", but the local audit record could not be persisted.`,
        );
      }
      if (cleanupWarning) {
        deleteWarnings.push(cleanupWarning);
      }
      setAuditWarningNotice(deleteWarnings.length > 0 ? deleteWarnings.join(' ') : null);
      await closeIfBoundToDeletedHost(host.id);
      purgeHost(host.id);
      if (hostId === host.id) {
        setChromeFocus(false);
      }
      cleanupDeletedHostState(host.id);
      queryClient.removeQueries({ queryKey: hostKeys.session(host.id) });
      await queryClient.invalidateQueries({ queryKey: hostKeys.all });
      if (hostId === host.id) select(null);
      setDialog(null);
    } catch (error) {
      setDeleteError(applicationError(error).message);
    } finally {
      setDeleting(false);
    }
  }

  return {
    dialog,
    setDialog,
    deleteError,
    setDeleteError,
    deleting,
    auditWarningNotice,
    setAuditWarningNotice,
    saveHost,
    deleteHost,
  };
}
