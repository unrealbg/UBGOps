import { render, screen } from '@testing-library/react';
import type { TransferJob } from '@ubgops/protocol';
import { describe, expect, it, vi } from 'vitest';
import { FilesTransferStrip } from './FilesTransferStrip';

function makeJob(overrides: Partial<TransferJob> = {}): TransferJob {
  return {
    id: 'job-1',
    hostId: 'host-1',
    hostSessionId: 'hs-1',
    sftpSessionId: 'sftp-1',
    direction: 'upload',
    sourceDisplay: 'local.txt',
    destinationDisplay: '/tmp/remote.txt',
    state: 'outcomeUnknown',
    confirmedBytes: '128',
    totalBytes: '256',
    error: {
      code: 'outcomeUnknown',
      message: 'Remote commit reply was lost.',
      hostKey: null,
    },
    retryable: false,
    ...overrides,
  };
}

describe('FilesTransferStrip', () => {
  it('renders Outcome unknown distinctly from Failed and recommends verifying remote state', () => {
    const job = makeJob({ state: 'outcomeUnknown' });
    render(
      <FilesTransferStrip
        transfers={[job]}
        recentTerminalStrip={{ job, expiresAt: Date.now() + 8_000 }}
        transferSpeeds={{}}
        sftp={null}
        onDismissRecentTerminal={vi.fn()}
      />,
    );

    const strip = screen.getByTestId('files-transfer-strip');
    expect(strip).toHaveClass('files-transfer-strip--unknown');
    expect(strip).not.toHaveClass('files-transfer-strip--error');
    expect(strip).toHaveTextContent('Outcome unknown');
    expect(strip).not.toHaveTextContent(/\bFailed\b/);
    expect(strip).toHaveTextContent(/Verify the remote server state/i);
  });

  it('keeps Failed status and error styling for confirmed failed jobs', () => {
    const job = makeJob({
      state: 'failed',
      error: {
        code: 'sftpDenied',
        message: 'Permission denied.',
        hostKey: null,
      },
    });
    render(
      <FilesTransferStrip
        transfers={[job]}
        recentTerminalStrip={{ job, expiresAt: Date.now() + 8_000 }}
        transferSpeeds={{}}
        sftp={null}
        onDismissRecentTerminal={vi.fn()}
      />,
    );

    const strip = screen.getByTestId('files-transfer-strip');
    expect(strip).toHaveClass('files-transfer-strip--error');
    expect(strip).not.toHaveClass('files-transfer-strip--unknown');
    expect(strip).toHaveTextContent('Failed');
    expect(strip).toHaveTextContent('Permission denied.');
  });
});
