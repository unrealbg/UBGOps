import { fireEvent, render, screen, within } from '@testing-library/react';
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

  it.each(['transferring', 'queued'] as const)(
    'independent 0.2.2: distinguish a %s sibling from other jobs in the queue count',
    (siblingState) => {
      const primary = makeJob({
        id: 'job-primary',
        sourceDisplay: '/tmp/primary.bin',
        destinationDisplay: '/home/test/primary.bin',
        state: 'transferring',
        error: null,
      });
      const sibling = makeJob({
        id: 'job-sibling',
        sourceDisplay: '/tmp/sibling.bin',
        destinationDisplay: '/home/test/sibling.bin',
        state: siblingState,
        confirmedBytes: siblingState === 'queued' ? '0' : '64',
        error: null,
      });
      render(
        <FilesTransferStrip
          transfers={[primary, sibling]}
          recentTerminalStrip={null}
          transferSpeeds={{}}
          sftp={null}
          onDismissRecentTerminal={vi.fn()}
        />,
      );

      const strip = screen.getByTestId('files-transfer-strip');
      if (siblingState === 'queued') {
        expect(strip).toHaveTextContent(/1 queued/i);
        expect(strip).not.toHaveTextContent(/\+1 active/i);
      } else {
        expect(strip).not.toHaveTextContent(/1 queued/i);
        expect(strip).toHaveTextContent(/\+1 active/i);
      }
    },
  );

  it('shows separate active and queued sibling counts when both are present', () => {
    const primary = makeJob({
      id: 'job-p',
      sourceDisplay: '/tmp/p.bin',
      destinationDisplay: '/home/test/p.bin',
      state: 'transferring',
      error: null,
    });
    const activeSibling = makeJob({
      id: 'job-a',
      sourceDisplay: '/tmp/a.bin',
      destinationDisplay: '/home/test/a.bin',
      state: 'transferring',
      error: null,
    });
    const queuedOne = makeJob({
      id: 'job-q1',
      sourceDisplay: '/tmp/q1.bin',
      destinationDisplay: '/home/test/q1.bin',
      state: 'queued',
      confirmedBytes: '0',
      error: null,
    });
    const queuedTwo = makeJob({
      id: 'job-q2',
      sourceDisplay: '/tmp/q2.bin',
      destinationDisplay: '/home/test/q2.bin',
      state: 'queued',
      confirmedBytes: '0',
      error: null,
    });
    render(
      <FilesTransferStrip
        transfers={[primary, activeSibling, queuedOne, queuedTwo]}
        recentTerminalStrip={null}
        transferSpeeds={{}}
        sftp={null}
        onDismissRecentTerminal={vi.fn()}
      />,
    );

    const strip = screen.getByTestId('files-transfer-strip');
    expect(strip).toHaveTextContent('+1 active');
    expect(strip).toHaveTextContent('+2 queued');
  });

  it('keeps multiple unknown outcome warnings visible alongside active progress and Cancel', () => {
    const unknownOne = makeJob({
      id: 'u1',
      sourceDisplay: '/tmp/first.txt',
      destinationDisplay: '/home/test/first.txt',
      state: 'outcomeUnknown',
    });
    const unknownTwo = makeJob({
      id: 'u2',
      sourceDisplay: '/tmp/second.log',
      destinationDisplay: '/home/test/second.log',
      state: 'outcomeUnknown',
    });
    const activeJob = makeJob({
      id: 'a1',
      sourceDisplay: '/tmp/active.bin',
      destinationDisplay: '/home/test/active.bin',
      state: 'transferring',
      error: null,
    });
    const onDismissUnknownOutcomes = vi.fn();
    render(
      <FilesTransferStrip
        transfers={[activeJob, unknownOne, unknownTwo]}
        recentTerminalStrip={null}
        unknownOutcomeJobs={[unknownOne, unknownTwo]}
        transferSpeeds={{}}
        sftp={{
          id: 'sftp-1',
          hostId: 'host-1',
          hostSessionId: 'hs-1',
          protocolVersion: 3,
          extensions: [],
          limits: {
            maxPacketBytes: '262144',
            maxReadBytes: '65536',
            maxWriteBytes: '65536',
            maxOpenHandles: '64',
            clientChunkBytes: '65536',
            listingEntryCap: 5000,
          },
          rootPath: '/home/test',
          observationRevision: 1,
        }}
        onDismissRecentTerminal={vi.fn()}
        onDismissUnknownOutcomes={onDismissUnknownOutcomes}
      />,
    );

    const banner = screen.getByTestId('files-transfer-unknown-banner');
    expect(banner).toHaveTextContent(/outcome unknown/i);
    expect(banner).toHaveTextContent('first.txt');
    expect(banner).toHaveTextContent('second.log');
    expect(banner).toHaveTextContent(/verify the remote server state/i);

    const strip = screen.getByTestId('files-transfer-strip');
    expect(within(strip).getByRole('progressbar', { name: 'Transfer progress' })).toBeVisible();
    expect(within(strip).getByRole('button', { name: 'Cancel active.bin' })).toBeVisible();

    fireEvent.click(within(banner).getByRole('button', { name: /dismiss/i }));
    expect(onDismissUnknownOutcomes).toHaveBeenCalledExactlyOnceWith(['u1', 'u2']);
  });
});
