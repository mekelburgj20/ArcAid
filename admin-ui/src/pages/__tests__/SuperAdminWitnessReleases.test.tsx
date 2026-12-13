import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

const get = vi.fn();
const patch = vi.fn();
const put = vi.fn();
const del = vi.fn();
const uploadFn = vi.fn();
vi.mock('../../lib/api', () => ({
  api: { get: (...a: unknown[]) => get(...a), patch: (...a: unknown[]) => patch(...a), put: (...a: unknown[]) => put(...a), delete: (...a: unknown[]) => del(...a), upload: (...a: unknown[]) => uploadFn(...a) },
  ApiError: class extends Error { status = 0; body: unknown = {}; },
  getToken: () => 'admin-tok',
}));

import SuperAdminWitnessReleases from '../SuperAdminWitnessReleases';

const rel = (version: string, channel: string, build = 0) => ({
  version, build, channel, size: 1352864, sha256: 'abcdef0123456789ffff', notes: null, uploadedAt: '2026-11-13T00:00:00Z',
});

let sharedLogs: unknown[] = [];
let musicTracks: unknown[] = [];

beforeEach(() => {
  get.mockReset(); patch.mockReset(); put.mockReset(); del.mockReset(); uploadFn.mockReset();
  sharedLogs = [];
  musicTracks = [];
  get.mockImplementation((path: string) => path === '/admin/witness/music'
    ? Promise.resolve({ tracks: musicTracks, maxTracks: 8, maxBytes: 16777216 })
    : path === '/admin/witness/guide'
    ? Promise.resolve({ videoUrl: 'https://example.com/v' })
    : path === '/admin/witness/shared-logs'
    ? Promise.resolve({ logs: sharedLogs })
    : Promise.resolve({
      releases: [rel('1.1.0', 'draft'), rel('1.2.0', 'beta')],
      devicesByVersion: [{ version: '', count: 2 }, { version: '1.0.9', count: 3 }],
    }));
  patch.mockResolvedValue({});
});

describe('SuperAdminWitnessReleases', () => {
  it('lists newest first and labels never-reported cabinets', async () => {
    render(<SuperAdminWitnessReleases />);
    await screen.findByText('1.2.0');
    const versions = screen.getAllByRole('row').slice(1, 3).map(r => r.querySelector('td')!.textContent);
    expect(versions).toEqual(['1.2.0', '1.1.0']);
    expect(screen.getAllByText('abcdef012345')).toHaveLength(2);
    expect(screen.getByText('never reported')).toBeTruthy();
  });

  it('shows the empty state when no logs were sent', async () => {
    render(<SuperAdminWitnessReleases />);
    expect(await screen.findByText('No logs sent yet.')).toBeTruthy();
    expect(screen.getByText('Witness releases and logs')).toBeTruthy();
  });

  it('lists sent logs and downloads one through the admin token', async () => {
    sharedLogs = [{
      id: 'a'.repeat(32), playerName: 'Pinball Pat', deviceModelName: 'HA9920', appVersion: '1.1.0',
      deviceTail: 'AB12CD', sharedAt: '2026-11-14T12:00:00Z', readyAt: '2026-11-14T11:00:00Z',
      sizeBytes: 2048, note: 'Scores stopped syncing on Tuesday', expiresAt: '2026-12-14T12:00:00Z',
    }];
    const fetchFn = vi.fn(() => Promise.resolve({
      ok: true, blob: () => Promise.resolve(new Blob(['x'])),
      headers: { get: () => 'attachment; filename="arcaid-witness-logs-20261114-1100.tar.gz"' },
    }));
    vi.stubGlobal('fetch', fetchFn);
    URL.createObjectURL = vi.fn(() => 'blob:x');
    URL.revokeObjectURL = vi.fn();
    render(<SuperAdminWitnessReleases />);
    await screen.findByText('Pinball Pat');
    expect(screen.getByText(/HA9920/)).toBeTruthy();
    expect(screen.getByText('Scores stopped syncing on Tuesday')).toBeTruthy();
    expect(screen.queryByText('No logs sent yet.')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Download log from Pinball Pat' }));
    await waitFor(() => expect(fetchFn).toHaveBeenCalled());
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`/api/admin/witness/shared-logs/${'a'.repeat(32)}/download`);
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer admin-tok');
    vi.unstubAllGlobals();
  });

  it('prefills the install video link, saves a changed one and clears it', async () => {
    put.mockImplementation((_p: string, body: { videoUrl: string | null }) => Promise.resolve({ videoUrl: body.videoUrl }));
    render(<SuperAdminWitnessReleases />);
    const input = await screen.findByLabelText('Install video link') as HTMLInputElement;
    await waitFor(() => expect(input.value).toBe('https://example.com/v'));
    expect(screen.getByText('Shown on the install guide and beside the Get Arcaid Witness button. Leave empty to hide it.')).toBeTruthy();
    fireEvent.change(input, { target: { value: ' https://example.com/new ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(put).toHaveBeenCalledWith('/admin/witness/guide', { videoUrl: 'https://example.com/new' }));
    await waitFor(() => expect(input.value).toBe('https://example.com/new'));
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    await waitFor(() => expect(put).toHaveBeenLastCalledWith('/admin/witness/guide', { videoUrl: null }));
    await waitFor(() => expect(input.value).toBe(''));
  });

  it('a 400 on save shows the inline https error', async () => {
    const { ApiError } = await import('../../lib/api');
    const err = new ApiError('VIDEO_URL_INVALID', 400, { error: 'VIDEO_URL_INVALID' });
    (err as unknown as { status: number }).status = 400;
    (err as unknown as { body: unknown }).body = { error: 'VIDEO_URL_INVALID' };
    put.mockRejectedValue(err);
    render(<SuperAdminWitnessReleases />);
    const input = await screen.findByLabelText('Install video link');
    fireEvent.change(input, { target: { value: 'http://nope' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Enter a full https:// address.')).toBeTruthy();
  });

  it('moving to Everyone confirms, then PATCHes the channel', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    render(<SuperAdminWitnessReleases />);
    const sel = await screen.findByLabelText('Channel for 1.1.0');
    fireEvent.change(sel, { target: { value: 'stable' } });
    await waitFor(() => expect(patch).toHaveBeenCalledWith('/admin/witness/releases/1.1.0/0', { channel: 'stable' }));
    expect(confirm).toHaveBeenCalledWith('Offer 1.1.0 to every cabinet with automatic updates on?');
    confirm.mockRestore();
  });

  it('W134: builds of one version are separate rows, highest first, and each change names its build', async () => {
    const before = get.getMockImplementation()!;
    get.mockImplementation((path: string) => path === '/admin/witness/releases'
      ? Promise.resolve({
        releases: [rel('1.4.0', 'beta', 9), rel('1.4.0', 'beta', 10), rel('1.3.0', 'stable')],
        devicesByVersion: [{ version: '1.4.0', build: 9, count: 1 }, { version: '1.3.0', build: null, count: 4 }],
      })
      : before(path));
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    render(<SuperAdminWitnessReleases />);
    const sel = await screen.findByLabelText('Channel for 1.4.0 build 10');
    const versions = screen.getAllByRole('row').slice(1, 4).map(r => r.querySelector('td')!.textContent);
    expect(versions).toEqual(['1.4.0 build 10', '1.4.0 build 9', '1.3.0']);
    expect(screen.getAllByRole('listitem').map(li => li.textContent)).toEqual(expect.arrayContaining(['1.4.0 build 9: 1', '1.3.0: 4']));

    fireEvent.change(sel, { target: { value: 'stable' } });
    await waitFor(() => expect(patch).toHaveBeenCalledWith('/admin/witness/releases/1.4.0/10', { channel: 'stable' }));
    expect(confirm).toHaveBeenLastCalledWith(
      'Offer 1.4.0 build 10 to every cabinet with automatic updates on? No other build of 1.4.0 can be released after this.',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Delete 1.4.0 build 9' }));
    await waitFor(() => expect(del).toHaveBeenCalledWith('/admin/witness/releases/1.4.0/9'));
    confirm.mockRestore();
  });

  it('W134: a refused channel change says why', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    patch.mockRejectedValue(new Error('Build 2 of 1.4.0 has been on Test builds; only that build or a higher one can go to everyone'));
    render(<SuperAdminWitnessReleases />);
    fireEvent.change(await screen.findByLabelText('Channel for 1.1.0'), { target: { value: 'stable' } });
    expect(await screen.findByText(/only that build or a higher one can go to everyone/)).toBeTruthy();
    confirm.mockRestore();
  });

  it('W134: the upload sends the file and both signature lines, and asks for no version', async () => {
    uploadFn.mockResolvedValue({});
    render(<SuperAdminWitnessReleases />);
    await screen.findByText('1.2.0');
    expect(screen.queryByLabelText('Version')).toBeNull();
    const button = screen.getByRole('button', { name: 'Upload release' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Program file (ELF)'), { target: { files: [new File(['x'], 'arcaid-witness.elf')] } });
    fireEvent.change(screen.getByLabelText('Signatures (both lines: AW1 and AW2)'), { target: { value: 'AW1 one\nAW2 two\n' } });
    expect(button.disabled).toBe(false);
    fireEvent.click(button);
    await waitFor(() => expect(uploadFn).toHaveBeenCalled());
    const [path, fd] = uploadFn.mock.calls[0] as [string, FormData];
    expect(path).toBe('/admin/witness/releases');
    expect(fd.get('sig')).toBe('AW1 one\nAW2 two');
    expect(fd.get('version')).toBeNull();
    expect((fd.get('file') as File).name).toBe('arcaid-witness.elf');
  });

  describe('tile music', () => {
    const track = (id: string, name: string, size = 3 * 1024 * 1024 + 200000) => ({ id, name, size, sha256: 'f'.repeat(64), uploadedAt: '2026-12-13T00:00:00Z' });

    it('lists the tracks with the count, size in MB and a remove button', async () => {
      musicTracks = [track('a'.repeat(32), 'dusky-cruise.mp3'), track('b'.repeat(32), 'second.mp3', 1024 * 1024)];
      render(<SuperAdminWitnessReleases />);
      expect(await screen.findByText('dusky-cruise.mp3')).toBeTruthy();
      expect(screen.getByText('2 of 8 tracks')).toBeTruthy();
      expect(screen.getByText(/3\.2 MB/)).toBeTruthy();
      expect(screen.getByText(/1\.0 MB/)).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Remove second.mp3' })).toBeTruthy();
    });

    it('shows the empty state', async () => {
      render(<SuperAdminWitnessReleases />);
      expect(await screen.findByText('No tracks uploaded yet.')).toBeTruthy();
      expect(screen.getByText('0 of 8 tracks')).toBeTruthy();
    });

    it('uploads multipart with the file and the typed name, then reloads', async () => {
      uploadFn.mockImplementation(async () => { musicTracks = [track('c'.repeat(32), 'chosen.mp3')]; return { track: {} }; });
      const { container } = render(<SuperAdminWitnessReleases />);
      await screen.findByText('No tracks uploaded yet.');
      const input = container.querySelector('[data-testid="tile-music"] input[type="file"]') as HTMLInputElement;
      expect(input.getAttribute('accept')).toContain('.mp3');
      const file = new File(['ID3'], 'song.mp3', { type: 'audio/mpeg' });
      fireEvent.change(input, { target: { files: [file] } });
      fireEvent.change(screen.getByLabelText(/Name \(optional/), { target: { value: 'Chosen' } });
      fireEvent.click(screen.getByRole('button', { name: 'Upload track' }));
      await screen.findByText('chosen.mp3');
      expect(uploadFn).toHaveBeenCalledTimes(1);
      const [path, fd] = uploadFn.mock.calls[0] as [string, FormData];
      expect(path).toBe('/admin/witness/music');
      expect((fd.get('file') as File).name).toBe('song.mp3');
      expect(fd.get('name')).toBe('Chosen');
    });

    it('shows the server\'s text on a refusal', async () => {
      uploadFn.mockRejectedValue(new Error('This track is already uploaded'));
      const { container } = render(<SuperAdminWitnessReleases />);
      await screen.findByText('No tracks uploaded yet.');
      const input = container.querySelector('[data-testid="tile-music"] input[type="file"]') as HTMLInputElement;
      fireEvent.change(input, { target: { files: [new File(['ID3'], 'song.mp3')] } });
      fireEvent.click(screen.getByRole('button', { name: 'Upload track' }));
      expect(await screen.findByText('This track is already uploaded')).toBeTruthy();
    });

    it('removes a track after confirming', async () => {
      musicTracks = [track('a'.repeat(32), 'dusky-cruise.mp3')];
      del.mockImplementation(async () => { musicTracks = []; return { success: true }; });
      const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
      render(<SuperAdminWitnessReleases />);
      fireEvent.click(await screen.findByRole('button', { name: 'Remove dusky-cruise.mp3' }));
      await screen.findByText('No tracks uploaded yet.');
      expect(confirm).toHaveBeenCalled();
      expect(del).toHaveBeenCalledWith(`/admin/witness/music/${'a'.repeat(32)}`);
      confirm.mockRestore();
    });

    it('does not remove when the confirm is declined', async () => {
      musicTracks = [track('a'.repeat(32), 'dusky-cruise.mp3')];
      const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
      render(<SuperAdminWitnessReleases />);
      fireEvent.click(await screen.findByRole('button', { name: 'Remove dusky-cruise.mp3' }));
      expect(del).not.toHaveBeenCalled();
      confirm.mockRestore();
    });
  });
});
