import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { HostForm } from './HostForm';
import { hostApi } from '../../api/client';
import { host } from '../../test/fixtures';

vi.mock('../../api/client', async (original) => ({
  ...(await original<typeof import('../../api/client')>()),
  hostApi: {
    choosePrivateKeyFile: vi.fn(),
    discardPrivateKeyImport: vi.fn().mockResolvedValue(undefined),
  },
}));

describe('host credentials', () => {
  it('retains the existing credential on a metadata-only edit', async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    render(<HostForm host={host} onSave={save} onClose={vi.fn()} />);
    expect(screen.queryByLabelText('Password')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() =>
      expect(save).toHaveBeenCalledWith(
        { id: host.id, displayName: host.displayName, connection: host.connection },
        null,
      ),
    );
  });
  it('clears submitted secret fields immediately, including on secure-store failure', async () => {
    let rejectSave: (reason: unknown) => void = () => undefined;
    const save = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectSave = reject;
        }),
    );
    render(<HostForm host={host} onSave={save} onClose={vi.fn()} />);
    await userEvent.click(screen.getByRole('checkbox', { name: 'Replace saved credentials' }));
    const password = screen.getByLabelText('Password');
    await userEvent.type(password, 'transient-test-secret');
    await userEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(password).toHaveValue('');
    expect(save).toHaveBeenCalledWith(expect.anything(), {
      password: 'transient-test-secret',
      privateKey: null,
      passphrase: null,
    });
    rejectSave({
      code: 'secureStorage',
      message: 'The OS secure store is unavailable.',
      hostKey: null,
    });
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The OS secure store is unavailable.',
    );
    expect(password).toHaveValue('');
  });
  it('requires a replacement when changing the authentication method', async () => {
    const save = vi.fn();
    const { container } = render(<HostForm host={host} onSave={save} onClose={vi.fn()} />);
    await userEvent.selectOptions(screen.getByLabelText('Method'), 'privateKey');
    fireEvent.submit(container.querySelector('form')!);
    expect(await screen.findByRole('alert')).toHaveTextContent('Paste the SSH private key.');
    expect(save).not.toHaveBeenCalled();
  });
  it('clears credentials before dismissal', async () => {
    const close = vi.fn();
    render(<HostForm host={host} onSave={vi.fn()} onClose={close} />);
    await userEvent.click(screen.getByRole('checkbox', { name: 'Replace saved credentials' }));
    const password = screen.getByLabelText('Password');
    await userEvent.type(password, 'discarded-secret');
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(password).toHaveValue('');
    expect(close).toHaveBeenCalledOnce();
  });
  it('imports an encrypted private key via native grant, submits grantId without key bytes, and discards on cancel', async () => {
    vi.mocked(hostApi.choosePrivateKeyFile).mockResolvedValueOnce({
      id: 'key-grant-1',
      displayName: 'id_ed25519',
      keyFormat: 'openssh',
      encrypted: true,
      expiresAt: new Date(Date.now() + 300_000).toISOString(),
    });
    const save = vi.fn().mockResolvedValue(undefined);
    const close = vi.fn();
    render(<HostForm host={null} onSave={save} onClose={close} />);

    await userEvent.type(screen.getByLabelText('Display name'), 'Edge');
    await userEvent.type(screen.getByLabelText('Hostname or IP'), 'edge.example.test');
    await userEvent.type(screen.getByLabelText('Username'), 'deploy');
    await userEvent.click(screen.getByRole('button', { name: 'Import key file…' }));

    const chip = await screen.findByTestId('imported-key-chip');
    expect(chip).toHaveTextContent('id_ed25519 · OpenSSH key (encrypted)');
    expect(screen.queryByLabelText('Private key')).not.toBeInTheDocument();
    await userEvent.type(screen.getByLabelText(/Passphrase/), 'my-pass');
    await userEvent.click(screen.getByRole('button', { name: 'Add host' }));

    await waitFor(() =>
      expect(save).toHaveBeenCalledWith(
        expect.objectContaining({ displayName: 'Edge' }),
        { password: null, privateKey: null, passphrase: 'my-pass' },
        'key-grant-1',
      ),
    );
    expect(hostApi.discardPrivateKeyImport).not.toHaveBeenCalled();

    // Cancel discards unused grant.
    vi.mocked(hostApi.choosePrivateKeyFile).mockResolvedValueOnce({
      id: 'key-grant-2',
      displayName: 'backup_key',
      keyFormat: 'pem',
      encrypted: false,
      expiresAt: new Date(Date.now() + 300_000).toISOString(),
    });
    render(<HostForm host={null} onSave={vi.fn()} onClose={vi.fn()} />);
    const importButtons = screen.getAllByRole('button', { name: 'Import key file…' });
    await userEvent.click(importButtons[importButtons.length - 1]!);
    await screen.findByText(/backup_key/);
    const clearBtn = screen.getAllByRole('button', { name: 'Clear' });
    await userEvent.click(clearBtn[clearBtn.length - 1]!);
    expect(hostApi.discardPrivateKeyImport).toHaveBeenCalledWith('key-grant-2');
  });
});
