import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Link, MemoryRouter } from 'react-router-dom';
import { ToastProvider } from '../../components/ToastProvider';
import { answerConfirm } from '../../test/dialogTestUtils';
import GlobalSettings from '../GlobalSettings';

/** G22: Global Settings in groups. What it saves must not depend on how it is drawn. */

vi.mock('../../lib/api', async importOriginal => ({
  ...(await importOriginal<typeof import('../../lib/api')>()),
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn(), download: vi.fn() },
}));

vi.mock('../../components/themeContext', async importOriginal => ({
  ...(await importOriginal<typeof import('../../components/themeContext')>()),
  useTheme: () => ({ personalTheme: null, setPersonalTheme: vi.fn(), personalFloor: null, setPersonalFloor: vi.fn() }),
}));

import { api } from '../../lib/api';

const STORED: Record<string, string> = {
  DISCORD_CLIENT_ID: '1234',
  DISCORD_CLIENT_SECRET: 'mask:DISCORD_CLIENT_SECRET',
  JWT_SECRET: 'made-up-value',
  GLOBAL_PAGE_THEME: 'dark',
  SOMETHING_ELSE: 'x',
};

function show(stored = STORED) {
  vi.mocked(api.get).mockImplementation(((path: string) => Promise.resolve(
    path === '/admin/settings' ? stored
      : path === '/admin/super-admins' ? [{ discord_user_id: '100000000000000001', username: 'PinballWiz' }]
        : path === '/admin/signing-keys' ? { keys: [] }
          : { entries: [], counts: { total: 0, enabled: 0, disabled: 0, responses: 0, actions: 0, byCategory: {} } },
  )) as typeof api.get);
  render(
    <MemoryRouter initialEntries={['/admin/settings']}>
      <ToastProvider><Link to="/admin/backups">Backups</Link><GlobalSettings /></ToastProvider>
    </MemoryRouter>,
  );
  return screen.findByRole('heading', { name: 'Access' });
}

const save = () => screen.getByRole('button', { name: 'Save All Changes' });

describe('GlobalSettings', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    vi.mocked(api.post).mockResolvedValue({});
    vi.mocked(api.delete).mockResolvedValue({});
  });

  it('gives every group a jump button', async () => {
    await show();
    const jump = within(screen.getByRole('navigation', { name: 'Sections' }));
    for (const name of ['Access', 'Messages', 'Scores', 'Catalogue', 'Server', 'My look']) {
      expect(jump.getByRole('button', { name })).toBeInTheDocument();
      expect(screen.getByRole('heading', { level: 2, name })).toBeInTheDocument();
    }
  });

  it('saves its own keys only, leaving unset ones out and a stored secret masked', async () => {
    await show();
    expect(save()).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Discord client ID'), { target: { value: '5678' } });
    expect(screen.getByText('1 unsaved change')).toBeInTheDocument();
    fireEvent.click(save());
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/admin/settings', {
      DISCORD_CLIENT_ID: '5678',
      DISCORD_CLIENT_SECRET: 'mask:DISCORD_CLIENT_SECRET',
      JWT_SECRET: 'made-up-value',
    }));
    await waitFor(() => expect(save()).toBeDisabled());
  });

  it('never shows a stored secret, replaces it with what is typed, and removes it on Remove', async () => {
    await show();
    const secret = screen.getByLabelText('Discord client secret');
    expect(secret).toHaveValue('');
    expect(secret).toHaveAttribute('type', 'password');
    fireEvent.change(secret, { target: { value: 'typed' } });
    expect(secret).toHaveValue('typed');
    fireEvent.change(secret, { target: { value: '' } });
    fireEvent.click(save());
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/admin/settings', expect.objectContaining({ DISCORD_CLIENT_SECRET: '' })));
  });

  it('shows an unset switch the way the server reads it, and saves true or false', async () => {
    await show();
    expect(screen.getByRole('switch', { name: 'Use the iScored API' })).toBeChecked();
    expect(screen.getByRole('switch', { name: 'Link previews' })).toBeChecked();
    expect(screen.getByRole('switch', { name: 'Operator alerts' })).not.toBeChecked();
    expect(screen.getByRole('switch', { name: 'Big-moment DMs on by default' })).not.toBeChecked();
    fireEvent.click(screen.getByRole('switch', { name: 'Use the iScored API' }));
    fireEvent.click(screen.getByRole('switch', { name: 'Operator alerts' }));
    fireEvent.click(save());
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/admin/settings', expect.objectContaining({
      ISCORED_API_ENABLED: 'false', OPS_ALERT_ENABLED: 'true',
    })));
  });

  it('shows the unused OPDB key only while one is stored', async () => {
    await show();
    expect(screen.queryByLabelText('OPDB API key')).not.toBeInTheDocument();
  });

  it('offers a stored OPDB key for removal', async () => {
    await show({ ...STORED, OPDB_API_KEY: 'mask:OPDB_API_KEY' });
    expect(screen.getByLabelText('OPDB API key')).toBeInTheDocument();
  });

  it('asks before removing a super admin', async () => {
    await show();
    fireEvent.click(screen.getByRole('button', { name: 'Remove PinballWiz' }));
    expect(api.delete).not.toHaveBeenCalled();
    await answerConfirm('Remove this super admin?', 'Remove');
    await waitFor(() => expect(api.delete).toHaveBeenCalledWith('/admin/super-admins/100000000000000001'));
  });

  it('asks before leaving with unsaved changes', async () => {
    await show();
    fireEvent.change(screen.getByLabelText('Port'), { target: { value: '3002' } });
    fireEvent.click(screen.getByRole('link', { name: 'Backups' }));
    await answerConfirm('Leave this page without saving?', 'Cancel');
    expect(screen.getByLabelText('Port')).toHaveValue(3002);
  });
});
