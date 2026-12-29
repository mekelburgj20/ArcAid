import { describe, it, expect, vi, beforeEach, beforeAll } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { loadRealDialog } from '../../test/dialogTestUtils';
import IntegrityPanel, { type EvidenceRow } from '../IntegrityPanel';
import type { Tournament } from '../../lib/tournamentFormPayload';

/**
 * Integrity panel (v2.166.0, ADR 0027) — the runner names the required table
 * per game and reads the Castcade evidence trail.
 */

vi.mock('../../lib/api', () => ({
  api: {
    get: vi.fn(),
    patch: vi.fn(),
    post: vi.fn(),
  },
}));

import { api } from '../../lib/api';
const mockedGet = vi.mocked(api.get);
const mockedPatch = vi.mocked(api.patch);

const ROOM = 'room-1';
const TOURNAMENT: Tournament = {
  id: 't-1', name: 'Flippin Fear Fest', type: 'FFF', mode: 'pinball',
  cadence: '{"cron":"0 0 * * *"}', platform_rules: '{}', is_active: 1, display_order: 0,
  max_active_games: 1, cleanup_rule: '{}', winner_picks: 1, auto_pick: 1, eligibility_days: 120,
  winner_pick_window_min: 60, runnerup_pick_window_min: 30,
  integrity_mode: 'sanctioned', sanctioned_rules: null,
};

const INTEGRITY = {
  tournamentId: 't-1',
  mode: 'sanctioned',
  rules: {},
  games: [
    { gameId: 'g-mb', name: 'Monster Bash', status: 'ACTIVE', requiredVpsTableId: null, requiredRom: null, requiredFingerprint: null, globalGameId: 'gg-mb' },
    { gameId: 'g-x', name: 'Mystery Table', status: 'COMPLETED', requiredVpsTableId: null, requiredRom: null, requiredFingerprint: null, globalGameId: null },
  ],
  verdicts: {},
};

const TABLES = {
  gameId: 'gg-mb', vpsGameId: 'mb-vps',
  tables: [
    { vpsTableId: 'tbl-vr', name: 'Sixtoe, Flupper vVR 1.0 VR edition', authors: ['Sixtoe', 'Flupper'], version: 'VR 1.0', tableFormat: 'VPX', features: ['VR'], updatedAt: null },
    { vpsTableId: 'tbl-desk', name: 'JPSalas v2.1 desktop', authors: ['JPSalas'], version: '2.1', tableFormat: 'VPX', features: [], updatedAt: null },
  ],
};

const EVIDENCE: EvidenceRow[] = [
  {
    id: 7, deviceId: 'dev-1', canonicalUserId: '123456789012345678', playerLabel: 'Mox', outcome: 'not_sanctioned',
    gameId: 'g-mb', gameName: 'Monster Bash', scoreHistoryId: null, globalScoreId: 'gs-1', integrityMode: 'sanctioned',
    verdict: 'flagged', reasons: ['tilt sensitivity 200 is below the minimum 300'],
    // W72: a genuine signature over another game of the sitting - no badge, plain words.
    signatureOk: false, signedBy: 'lu-scoreserver', signatureReason: 'signed_record_other_game',
    checks: [
      { rule: 'evidence', status: 'pass', detail: 'evidence present' },
      { rule: 'named_table', status: 'skipped', detail: 'no required table set for this game' },
      { rule: 'tilt_sensitivity', status: 'fail', detail: 'tilt sensitivity 200 is below the minimum 300' },
    ],
    tableName: 'Monster Bash (Williams 1998)', rom: 'mb_10', score: 123456780, playedAt: '2026-10-20 18:00:00',
    evidence: {
      vpsGame: 'mb-vps', vpsTable: 'tbl-vr', tableSha256: 'c'.repeat(64),
      ini: { stock: true, accel: true, tilt_sens: 200, accel_gain_x: 150, accel_gain_y: 150, nudge_filter: false },
      adjustments: { total: 40, non_factory: [] },
      build: { vpx: { sha256: null, version: '10.8.0', known: 'vpx-10.8.0', family: 'official' }, vpinmame: { sha256: null, version: '3.6.0', known: null, family: 'nightly' }, cheat: false },
      engine: { start: { t: 0.5, difficulty: 0.2, slope_min: 6.5, slope_max: 6.5, physics_set: 0, nudge: { tilt: 200 } }, changes: [{ t: 300, difficulty: 0.8, slope_min: 6.5, slope_max: 6.5, physics_set: 0, nudge: { tilt: 200 } }] },
      // v2.170.0 (W41): a flagged plausibility — shown, never a gate.
      scorePlausibility: { samples: 212, gcd: 1, step: 10, off_step: 1, largest: { points: 9_000_001, t: 410.2, ball: 3 }, flag: '1 score change not a multiple of 10 (first +9,000,001); ROM scores move in steps of 10' },
    },
    createdAt: '2026-10-20 18:00:05',
  },
  {
    id: 6, deviceId: 'dev-1', canonicalUserId: '123456789012345678', outcome: 'ingested',
    gameId: 'g-mb', gameName: 'Monster Bash', scoreHistoryId: 55, globalScoreId: null, integrityMode: 'sanctioned',
    verdict: 'pass', reasons: [], checks: [{ rule: 'evidence', status: 'pass', detail: 'evidence present' }],
    // W49: quit on ball 2 - shown as text, never changes the verdict.
    quit: true, quitBall: 2,
    // W72: the launcher's signed record verified - shown beside the verdict, never instead of it.
    signatureOk: true, signedBy: 'lu-scoreserver', signatureReason: null,
    tableName: 'Monster Bash (Williams 1998)', rom: 'mb_10', score: 98765430, playedAt: '2026-10-19 18:00:00',
    evidence: {
      vpsGame: 'mb-vps', vpsTable: 'tbl-vr', tableSha256: null, ini: null, adjustments: null, build: null,
      // W40: a companion 0.2.12 row (engine difficulty 50 on the wire) as the server now returns it, ÷100 at parse.
      engine: { start: { t: 0.5, difficulty: 0.5, slope_min: 6, slope_max: 7, physics_set: 0, nudge: { tilt: 400 } }, changes: [] },
      scorePlausibility: { samples: 414, gcd: 10, step: 10, off_step: 0, largest: { points: 11_450_000, t: 812.4, ball: 2 }, flag: null },
    },
    createdAt: '2026-10-19 18:00:05',
  },
];

function stubApi() {
  mockedGet.mockImplementation((path: string) => {
    if (path.endsWith('/integrity')) return Promise.resolve(INTEGRITY);
    if (path.includes('/evidence')) return Promise.resolve({ evidence: EVIDENCE });
    if (path === '/global/games/gg-mb/tables') return Promise.resolve(TABLES);
    return Promise.reject(new Error(`unexpected GET ${path}`));
  });
  mockedPatch.mockImplementation((_path: string, body: unknown) => {
    const b = body as Record<string, string | null>;
    return Promise.resolve({
      success: true,
      game: {
        ...INTEGRITY.games[0],
        requiredVpsTableId: 'required_vps_table_id' in b ? b.required_vps_table_id : null,
        requiredRom: 'required_rom' in b ? b.required_rom : null,
      },
    });
  });
}

beforeAll(async () => { await loadRealDialog(); });
describe('IntegrityPanel', () => {
  const toast = vi.fn();
  beforeEach(() => {
    vi.clearAllMocks();
    stubApi();
  });

  it('shows the mode, one row per game with the catalogue tables, and the evidence', async () => {
    render(<IntegrityPanel roomId={ROOM} tournament={TOURNAMENT} onClose={() => {}} toast={toast} />);

    expect(await screen.findByTestId('integrity-mode')).toHaveTextContent('Sanctioned play');
    expect(mockedGet).toHaveBeenCalledWith(`/rooms/${ROOM}/tournaments/t-1/integrity`);
    expect(mockedGet).toHaveBeenCalledWith(`/rooms/${ROOM}/tournaments/t-1/evidence?limit=50`);

    const select = await screen.findByLabelText('Required table for Monster Bash') as HTMLSelectElement;
    await waitFor(() => expect(within(select).getAllByRole('option')).toHaveLength(3));
    expect(within(select).getAllByRole('option').map(o => o.textContent)).toEqual([
      'Any table of this game',
      'Sixtoe, Flupper vVR 1.0 VR edition',
      'JPSalas v2.1 desktop',
    ]);

    // A game with no catalogue link cannot name a table.
    const unlinked = screen.getByLabelText('Required table for Mystery Table') as HTMLSelectElement;
    expect(unlinked.disabled).toBe(true);
    expect(within(unlinked).getAllByRole('option').map(o => o.textContent)).toEqual(['Not linked to the catalogue']);

    // Evidence rows: newest first, verdict chips, reasons, outcome.
    const flagged = screen.getByTestId('evidence-row-7');
    expect(within(flagged).getByTestId('evidence-verdict-flagged')).toBeInTheDocument();
    expect(within(flagged).getByText('tilt sensitivity 200 is below the minimum 300')).toBeInTheDocument();
    expect(within(flagged).getByText('held out (Sanctioned)')).toBeInTheDocument();
    expect(within(flagged).getByText('123,456,780')).toBeInTheDocument();
    // The player is shown by NAME (resolved server-side), never the raw id.
    expect(within(flagged).getByText('Mox')).toBeInTheDocument();
    expect(within(flagged).queryByText('123456789012345678')).toBeNull();
    const passed = screen.getByTestId('evidence-row-6');
    expect(within(passed).getByTestId('evidence-verdict-pass')).toBeInTheDocument();
    expect(within(passed).getByText('on the board')).toBeInTheDocument();
  });

  it('choosing a table PATCHes the game requirements and toasts', async () => {
    render(<IntegrityPanel roomId={ROOM} tournament={TOURNAMENT} onClose={() => {}} toast={toast} />);
    const select = await screen.findByLabelText('Required table for Monster Bash') as HTMLSelectElement;
    await waitFor(() => expect(within(select).getAllByRole('option')).toHaveLength(3));

    fireEvent.change(select, { target: { value: 'tbl-vr' } });

    await waitFor(() => expect(mockedPatch).toHaveBeenCalledWith(
      `/rooms/${ROOM}/tournaments/t-1/games/g-mb/requirements`,
      { required_vps_table_id: 'tbl-vr' },
    ));
    await waitFor(() => expect(toast).toHaveBeenCalledWith('Required table saved', 'success'));
    expect(select.value).toBe('tbl-vr');

    // Back to "any table" clears it with null, never an empty string.
    fireEvent.change(select, { target: { value: '' } });
    await waitFor(() => expect(mockedPatch).toHaveBeenLastCalledWith(
      `/rooms/${ROOM}/tournaments/t-1/games/g-mb/requirements`,
      { required_vps_table_id: null },
    ));
  });

  it('the ROM field PATCHes on blur, empty clearing to null, unchanged not at all', async () => {
    render(<IntegrityPanel roomId={ROOM} tournament={TOURNAMENT} onClose={() => {}} toast={toast} />);
    const rom = await screen.findByLabelText('Required ROM for Monster Bash') as HTMLInputElement;

    fireEvent.blur(rom);
    expect(mockedPatch).not.toHaveBeenCalled();

    fireEvent.change(rom, { target: { value: ' mb_10 ' } });
    fireEvent.blur(rom);
    await waitFor(() => expect(mockedPatch).toHaveBeenCalledWith(
      `/rooms/${ROOM}/tournaments/t-1/games/g-mb/requirements`,
      { required_rom: 'mb_10' },
    ));
    await waitFor(() => expect(rom.value).toBe('mb_10'));

    fireEvent.change(rom, { target: { value: '' } });
    fireEvent.blur(rom);
    await waitFor(() => expect(mockedPatch).toHaveBeenLastCalledWith(
      `/rooms/${ROOM}/tournaments/t-1/games/g-mb/requirements`,
      { required_rom: null },
    ));
  });

  it('expanding an evidence row shows the rule checks and the measurements', async () => {
    render(<IntegrityPanel roomId={ROOM} tournament={TOURNAMENT} onClose={() => {}} toast={toast} />);
    const flagged = await screen.findByTestId('evidence-row-7');
    fireEvent.click(within(flagged).getByLabelText('Show details'));

    // Once as the rule check's name, once as the measurement's label.
    expect(screen.getAllByText('Tilt sensitivity')).toHaveLength(2);
    expect(screen.getByText('200')).toBeInTheDocument();
    expect(screen.getByText('150 / 150%')).toBeInTheDocument();
    expect(screen.getByText('10.8.0 (official)')).toBeInTheDocument();
    // W127: VPinMAME's `cheat` option is shown by what it does, never as "cheat".
    expect(screen.getByText('Startup test skipped').nextElementSibling).toHaveTextContent('no');
    expect(screen.queryByText(/cheat/i)).toBeNull();
    // v2.168.0: what was in force inside the table, and that it changed mid-game.
    expect(screen.getByText('difficulty 20% · slope 6.50° · physics set 0 · tilt 200')).toBeInTheDocument();
    expect(screen.getByText('1 change → difficulty 80% · slope 6.50° · physics set 0 · tilt 200')).toBeInTheDocument();
    expect(screen.getByText('3.6.0 (nightly)')).toBeInTheDocument();
    expect(screen.getByText('tbl-vr')).toBeInTheDocument();
    expect(screen.getByText('Named table')).toBeInTheDocument();
    expect(screen.getByText(/no required table set for this game/)).toBeInTheDocument();

    fireEvent.click(within(flagged).getByLabelText('Hide details'));
    expect(screen.queryByText('10.8.0 (official)')).toBeNull();
  });

  it('shows the score plausibility line, and the flag in the warning style only when set (W41)', async () => {
    render(<IntegrityPanel roomId={ROOM} tournament={TOURNAMENT} onClose={() => {}} toast={toast} />);
    const clean = await screen.findByTestId('evidence-row-6');
    fireEvent.click(within(clean).getByLabelText('Show details'));
    expect(screen.getByText('414 changes, largest jump +11,450,000 on ball 2, all in steps of 10')).toBeInTheDocument();
    expect(screen.queryByTestId('plausibility-flag')).toBeNull();
    // W40: a 0.2.12 engine row reads 50%, not 5000%, and the slope sits mid-range.
    expect(screen.getByText('difficulty 50% · slope 6.50° · physics set 0 · tilt 400')).toBeInTheDocument();
    fireEvent.click(within(clean).getByLabelText('Hide details'));

    const flagged = await screen.findByTestId('evidence-row-7');
    fireEvent.click(within(flagged).getByLabelText('Show details'));
    // Flagged: no "all in steps of 10", and the companion's sentence on its own warning line.
    expect(screen.getByText('212 changes, largest jump +9,000,001 on ball 3')).toBeInTheDocument();
    const flag = screen.getByTestId('plausibility-flag');
    expect(flag).toHaveTextContent('1 score change not a multiple of 10 (first +9,000,001); ROM scores move in steps of 10');
    expect(within(flag).getByText(/not a multiple of 10/)).toHaveClass('text-flagged/90');
    // The badge is unchanged by it: the row still carries its own verdict only.
    expect(within(flagged).getByTestId('evidence-verdict-flagged')).toBeInTheDocument();
  });

  describe('Midnight Madness (W123)', () => {
    const base = EVIDENCE[1]!;
    const row = (id: number, over: Partial<EvidenceRow>): EvidenceRow =>
      ({ ...base, id, quit: null, quitBall: null, signatureOk: null, signedBy: null, ...over });
    const renderRows = (rows: EvidenceRow[], integrity: Record<string, unknown> = {}) => {
      mockedGet.mockImplementation((path: string) => {
        if (path.endsWith('/integrity')) return Promise.resolve({ ...INTEGRITY, ...integrity });
        if (path.includes('/evidence')) return Promise.resolve({ evidence: rows });
        return Promise.resolve(TABLES);
      });
      render(<IntegrityPanel roomId={ROOM} tournament={TOURNAMENT} onClose={() => {}} toast={toast} />);
    };

    it('a counted game that passed every rule does not read as a plain pass, and its evidence is shown', async () => {
      renderRows([row(20, {
        tableName: 'Congo', rom: 'congo_21', score: 845607280, playedAt: '2026-12-01 08:04:48',
        midnightResult: 'counted', deviceStartedTs: Date.parse('2026-12-01T07:45:00Z') / 1000,
        evidence: { ...base.evidence!, utcOffset: -480, midnight: { setting: 'on', adjustment: 'A.2 14 Special Mode', ran: true }, midnightOnly: false },
      })]);
      const tr = await screen.findByTestId('evidence-row-20');
      expect(within(tr).queryByTestId('evidence-verdict-pass')).toBeNull();
      expect(within(tr).getByTestId('evidence-verdict-pass-midnight')).toHaveTextContent('Rules passed, but a midnight game');
      expect(within(tr).getByTestId('evidence-midnight-20')).toHaveTextContent('Midnight Madness');
      expect(within(tr).queryByText('Flagged')).toBeNull();

      fireEvent.click(within(tr).getByLabelText('Show details'));
      const details = screen.getByTestId('evidence-midnight-details-20');
      for (const text of [
        'A midnight game: the machine counted Midnight Madness in it.', 'went up during this game',
        'on (A.2 14 Special Mode)', 'UTC-08:00', '2026-11-30 23:45:00', '2026-12-01 00:04:48',
      ]) expect(within(details).getByText(text)).toBeInTheDocument();
      // The integrity evidence is still all there.
      expect(screen.getByText('mb-vps')).toBeInTheDocument();
    });

    it('a cabinet game caught by the clock keeps "not evaluated" and gets the chip; its details do not claim integrity evidence', async () => {
      renderRows([row(21, {
        verdict: null, checks: [], midnightResult: 'clock', deviceStartedTs: null,
        evidence: {
          vpsGame: null, vpsTable: null, tableSha256: null, ini: null, adjustments: null, build: null,
          utcOffset: 0, midnight: { ran_span: true }, midnightOnly: true,
        },
      })]);
      const tr = await screen.findByTestId('evidence-row-21');
      expect(within(tr).getByText('not evaluated')).toBeInTheDocument();
      expect(within(tr).getByTestId('evidence-midnight-21')).toHaveTextContent('In play at midnight');
      fireEvent.click(within(tr).getByLabelText('Show details'));
      expect(screen.getByText(/No evidence came with this score/)).toBeInTheDocument();
      const details = screen.getByTestId('evidence-midnight-details-21');
      expect(within(details).getByText('UTC+00:00')).toBeInTheDocument();
      expect(within(details).getByText(/maybe in another game of the sitting/)).toBeInTheDocument();
    });

    it('W123.2: says who held a score out, the box or Sanctioned play, and says when the box is on', async () => {
      const refused = { outcome: 'not_sanctioned', scoreHistoryId: null, midnightResult: 'clock' as const };
      renderRows([
        row(30, { ...refused, integrityMode: 'open', verdict: null }),
        // Open play refuses nothing on a verdict, so a flagged one is not why.
        row(31, { ...refused, integrityMode: 'open', verdict: 'flagged' }),
        row(32, { ...refused, integrityMode: 'sanctioned', verdict: 'pass' }),
        row(33, { ...refused, integrityMode: 'sanctioned', verdict: 'flagged' }),
        row(34, { ...refused, integrityMode: 'sanctioned', verdict: 'flagged', midnightResult: null }),
      ], { mode: 'open', refuseMidnight: true });
      for (const id of [30, 31, 32]) {
        expect(within(await screen.findByTestId(`evidence-row-${id}`)).getByText('held out (midnight)')).toBeInTheDocument();
      }
      for (const id of [33, 34]) {
        expect(within(screen.getByTestId(`evidence-row-${id}`)).getByText('held out (Sanctioned)')).toBeInTheDocument();
      }
      expect(screen.getByTestId('integrity-refuse-midnight')).toHaveTextContent('Midnight games are kept off this board');
      expect(screen.getByText(/every score except a midnight game lands on the board/)).toBeInTheDocument();
    });

    it('W123.2: with the box off (or an older server) Open play still says every score lands', async () => {
      renderRows([], { mode: 'open' });
      expect(await screen.findByText(/every score lands on the board/)).toBeInTheDocument();
      expect(screen.queryByTestId('integrity-refuse-midnight')).toBeNull();
    });

    it('"not checked" is said on its titles only; a cleared game stays a plain pass and says why in the details', async () => {
      renderRows([
        row(22, { verdict: null, midnightResult: 'not_checked', evidence: null }),
        row(23, { midnightResult: 'cleared' }),
        row(24, { midnightResult: null }),
      ]);
      const unchecked = await screen.findByTestId('evidence-row-22');
      expect(within(unchecked).getByTestId('evidence-midnight-unchecked-22')).toHaveTextContent('Midnight: not checked');
      expect(within(unchecked).queryByTestId('evidence-midnight-22')).toBeNull();

      const cleared = screen.getByTestId('evidence-row-23');
      expect(within(cleared).getByTestId('evidence-verdict-pass')).toBeInTheDocument();
      expect(within(cleared).queryByTestId('evidence-midnight-23')).toBeNull();
      fireEvent.click(within(cleared).getByLabelText('Show details'));
      expect(within(screen.getByTestId('evidence-midnight-details-23')).getByText(/counter did not go up/)).toBeInTheDocument();

      const other = screen.getByTestId('evidence-row-24');
      expect(within(other).queryByText(/Midnight/)).toBeNull();
      fireEvent.click(within(other).getByLabelText('Show details'));
      expect(screen.queryByTestId('evidence-midnight-details-24')).toBeNull();
    });
  });

  it('shows "Quit on ball N" on a row whose game was quit, and nothing on one that was not (W49)', async () => {
    render(<IntegrityPanel roomId={ROOM} tournament={TOURNAMENT} onClose={() => {}} toast={toast} />);
    const quit = await screen.findByTestId('evidence-row-6');
    expect(within(quit).getByTestId('evidence-quit-6')).toHaveTextContent('Quit on ball 2');
    // The verdict beside it is untouched.
    expect(within(quit).getByTestId('evidence-verdict-pass')).toBeInTheDocument();
    expect(screen.queryByTestId('evidence-quit-7')).toBeNull();
  });

  it('shows "Launcher-signed" beside the verdict on a row whose launcher record verified (W72)', async () => {
    render(<IntegrityPanel roomId={ROOM} tournament={TOURNAMENT} onClose={() => {}} toast={toast} />);
    const row = await screen.findByTestId('evidence-row-6');
    expect(within(row).getByTestId('evidence-signed-6')).toHaveTextContent('Launcher-signed');
    expect(within(row).getByTestId('evidence-verdict-pass')).toBeInTheDocument();
    expect(screen.queryByTestId('evidence-signed-7')).toBeNull();
    // B46: a press says what it means, for a screen with no hover.
    fireEvent.click(within(row).getByRole('button', { name: 'Launcher-signed' }));
    expect(await screen.findByTestId('chip-detail-text')).toHaveTextContent('Legends Unchained launcher signed');
    // Row 7's signature was genuine but for another game of the sitting: said in words, no badge.
    expect(screen.getByTestId('evidence-signature-failed-7')).toHaveTextContent('Signed record covers a different game of this sitting');
  });

  it('a failed evidence read still shows the required tables', async () => {
    mockedGet.mockImplementation((path: string) => {
      if (path.endsWith('/integrity')) return Promise.resolve(INTEGRITY);
      if (path.includes('/evidence')) return Promise.reject(new Error('Forbidden'));
      if (path === '/global/games/gg-mb/tables') return Promise.resolve(TABLES);
      return Promise.reject(new Error(`unexpected GET ${path}`));
    });
    render(<IntegrityPanel roomId={ROOM} tournament={TOURNAMENT} onClose={() => {}} toast={toast} />);
    expect(await screen.findByLabelText('Required table for Monster Bash')).toBeInTheDocument();
    // It says so; an unread list never reads as "none".
    expect(screen.getByRole('alert')).toHaveTextContent('The evidence could not be loaded');
    expect(screen.queryByText('No witness scores with evidence yet.')).toBeNull();
  });
});

/**
 * W68 — the Attempts section: Void now takes a SCORED row (asking first, with
 * "Also delete its score"), and an over-the-limit row has Reinstate, disabled
 * with the server's reason when there is no room.
 */
describe('IntegrityPanel — attempts (W68)', () => {
  const toast = vi.fn();
  const BASE = `/rooms/${ROOM}/admin/tournaments/t-1`;
  const row = (over: Record<string, unknown>) => ({
    gameId: 'g-mb', gameName: 'Monster Bash', userId: '123456789012345678', playerLabel: 'ChalataLove',
    late: false, startedTs: 1_761_800_000, receivedAt: '2026-10-29 20:00:00', endedTs: 1_761_800_300,
    tableName: 'Monster Bash', voidedAt: null, reinstatable: false, reinstateBlockedReason: null, used: 3,
    ...over,
  });
  const ATTEMPTS = [
    row({ id: 31, attemptNo: 2, status: 'scored', score: 4_644_100, scoreHistoryId: 901, voidable: true }),
    row({ id: 32, attemptNo: 6, status: 'over_limit', score: 167_719_210, scoreHistoryId: null, voidable: true, reinstatable: true }),
    row({ id: 33, attemptNo: 7, status: 'over_limit', score: null, endedTs: null, scoreHistoryId: null, voidable: true,
      reinstateBlockedReason: 'No score was recorded with this attempt, so there is no play to put on the board.' }),
  ];
  const mockedPost = vi.mocked(api.post);

  beforeEach(() => {
    vi.clearAllMocks();
    mockedGet.mockImplementation((path: string) => {
      if (path.endsWith('/integrity')) return Promise.resolve({ ...INTEGRITY, maxAttempts: 5 });
      if (path.includes('/evidence')) return Promise.resolve({ evidence: [] });
      if (path === `${BASE}/attempts`) return Promise.resolve({ maxAttempts: 5, attempts: ATTEMPTS });
      if (path === '/global/games/gg-mb/tables') return Promise.resolve(TABLES);
      return Promise.reject(new Error(`unexpected GET ${path}`));
    });
  });

  it('a scored row voids only after the confirm, and the checkbox sends deleteScore', async () => {
    mockedPost.mockResolvedValue({ success: true, scoreDeleted: true });
    render(<IntegrityPanel roomId={ROOM} tournament={TOURNAMENT} onClose={() => {}} toast={toast} />);
    const scored = await screen.findByTestId('attempt-row-31');
    fireEvent.click(within(scored).getByLabelText('Void attempt 2 for ChalataLove'));
    expect(mockedPost).not.toHaveBeenCalled();

    const confirm = within(scored).getByTestId('attempt-void-confirm-31');
    fireEvent.click(within(confirm).getByLabelText('Also delete its score'));
    fireEvent.click(within(confirm).getByLabelText('Confirm void of attempt 2 for ChalataLove'));

    await waitFor(() => expect(mockedPost).toHaveBeenCalledWith(`${BASE}/attempts/31/void`, { deleteScore: true }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith('Attempt 2 given back to ChalataLove and its score deleted', 'success'));
  });

  it('cancelling the confirm voids nothing; voiding without the box sends no deleteScore', async () => {
    mockedPost.mockResolvedValue({ success: true });
    render(<IntegrityPanel roomId={ROOM} tournament={TOURNAMENT} onClose={() => {}} toast={toast} />);
    const scored = await screen.findByTestId('attempt-row-31');
    fireEvent.click(within(scored).getByLabelText('Void attempt 2 for ChalataLove'));
    fireEvent.click(within(scored).getByText('Cancel'));
    expect(screen.queryByTestId('attempt-void-confirm-31')).toBeNull();
    expect(mockedPost).not.toHaveBeenCalled();

    fireEvent.click(within(scored).getByLabelText('Void attempt 2 for ChalataLove'));
    fireEvent.click(within(scored).getByLabelText('Confirm void of attempt 2 for ChalataLove'));
    await waitFor(() => expect(mockedPost).toHaveBeenCalledWith(`${BASE}/attempts/31/void`, {}));
  });

  it('a delete that failed after the void is reported as an error', async () => {
    mockedPost.mockResolvedValue({ success: true, scoreDeleted: false, scoreDeleteError: 'The score was not found (already deleted?)' });
    render(<IntegrityPanel roomId={ROOM} tournament={TOURNAMENT} onClose={() => {}} toast={toast} />);
    const scored = await screen.findByTestId('attempt-row-31');
    fireEvent.click(within(scored).getByLabelText('Void attempt 2 for ChalataLove'));
    fireEvent.click(within(scored).getByLabelText('Also delete its score'));
    fireEvent.click(within(scored).getByLabelText('Confirm void of attempt 2 for ChalataLove'));
    await waitFor(() => expect(toast).toHaveBeenCalledWith(
      'Attempt 2 given back to ChalataLove, but its score was not deleted: The score was not found (already deleted?)', 'error',
    ));
  });

  it('Reinstate is enabled on an over-the-limit row with room and posts to /reinstate', async () => {
    mockedPost.mockResolvedValue({ success: true, attemptNo: 3, of: 5, scoreHistoryId: 950 });
    render(<IntegrityPanel roomId={ROOM} tournament={TOURNAMENT} onClose={() => {}} toast={toast} />);
    const over = await screen.findByTestId('attempt-row-32');
    const button = within(over).getByLabelText('Reinstate attempt 6 for ChalataLove') as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    fireEvent.click(button);
    await waitFor(() => expect(mockedPost).toHaveBeenCalledWith(`${BASE}/attempts/32/reinstate`, {}));
    await waitFor(() => expect(toast).toHaveBeenCalledWith("ChalataLove's 167,719,210 now counts as attempt 3 of 5", 'success'));
    // The list is re-read: the reinstate changed who has room.
    await waitFor(() => expect(mockedGet.mock.calls.filter(c => c[0] === `${BASE}/attempts`).length).toBeGreaterThanOrEqual(2));
  });

  it('Reinstate is disabled with the reason when the row cannot be counted; a scored row has none', async () => {
    render(<IntegrityPanel roomId={ROOM} tournament={TOURNAMENT} onClose={() => {}} toast={toast} />);
    const blocked = await screen.findByTestId('attempt-row-33');
    const button = within(blocked).getByLabelText('Reinstate attempt 7 for ChalataLove') as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.title).toBe('No score was recorded with this attempt, so there is no play to put on the board.');
    expect(within(screen.getByTestId('attempt-row-31')).queryByText('Reinstate')).toBeNull();
    // The copy no longer tells the host to delete the score instead.
    expect(screen.getByTestId('attempts-section')).toHaveTextContent('A scored attempt can be voided too, and its score deleted if you tick that.');
    expect(screen.getByTestId('attempts-section')).not.toHaveTextContent('delete the score instead');
  });
});

/**
 * W81 — above each table's rows, one line per player: how many of the limit
 * they have used and how many are LEFT. A void gives one back; an
 * over-the-limit player has none left; fewest left first, then by name.
 */
describe('IntegrityPanel — attempts left per player (W81)', () => {
  const BASE = `/rooms/${ROOM}/admin/tournaments/t-1`;
  let nextId = 100;
  const row = (userId: string, playerLabel: string, status: string, over: Record<string, unknown> = {}) => ({
    id: nextId++, gameId: 'g-mb', gameName: 'Monster Bash', userId, playerLabel, attemptNo: 1, status,
    late: false, startedTs: 1_761_800_000, receivedAt: '2026-10-29 20:00:00', endedTs: null,
    score: null, scoreHistoryId: null, tableName: 'Monster Bash', voidedAt: null, voidable: status !== 'void',
    reinstatable: false, reinstateBlockedReason: null,
    ...over,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    nextId = 100;
    const attempts = [
      // Mox: three non-void + one void → 3 used, 2 left (the void gave one back).
      row('111111111111111111', 'Mox', 'scored', { score: 1_000 }),
      row('111111111111111111', 'Mox', 'scored', { score: 2_000 }),
      row('111111111111111111', 'Mox', 'counted'),
      row('111111111111111111', 'Mox', 'void'),
      // ChalataLove: five scored + one over the limit → 5 used (the over-limit row used nothing, W85), 0 left.
      ...[1, 2, 3, 4, 5].map(n => row('222222222222222222', 'ChalataLove', 'scored', { score: n })),
      row('222222222222222222', 'ChalataLove', 'over_limit'),
      // Bob: only a void → all five left.
      row('333333333333333333', 'Bob', 'void'),
      // Abe: one used, so 4 left — sorts ahead of Bob (5 left), behind Mox (2 left).
      row('444444444444444444', 'Abe', 'counted'),
      // A score with no start on record used nothing (W135.2).
      row('444444444444444444', 'Abe', 'unreported', { late: true, score: 9 }),
    ];
    mockedGet.mockImplementation((path: string) => {
      if (path.endsWith('/integrity')) return Promise.resolve({ ...INTEGRITY, maxAttempts: 5 });
      if (path.includes('/evidence')) return Promise.resolve({ evidence: [] });
      if (path === `${BASE}/attempts`) return Promise.resolve({ maxAttempts: 5, attempts });
      if (path === '/global/games/gg-mb/tables') return Promise.resolve(TABLES);
      return Promise.reject(new Error(`unexpected GET ${path}`));
    });
  });

  it('lists each player with used and left, fewest left first, and never a raw id', async () => {
    render(<IntegrityPanel roomId={ROOM} tournament={TOURNAMENT} onClose={() => {}} toast={vi.fn()} />);
    const summary = await screen.findByTestId('attempts-summary-g-mb');
    const players = within(summary).getAllByTestId('attempts-summary-player').map(el => el.textContent);
    expect(players).toEqual([
      'ChalataLove 5 of 5 used · 0 left',
      'Mox 3 of 5 used · 2 left',
      'Abe 1 of 5 used · 4 left',
      'Bob 0 of 5 used · 5 left',
    ]);
    expect(summary.textContent).not.toMatch(/\d{17,}/);
  });

  it('a score with no reported start is listed as not counted, never as an attempt number', async () => {
    render(<IntegrityPanel roomId={ROOM} tournament={TOURNAMENT} onClose={() => {}} toast={vi.fn()} />);
    const line = (await screen.findByText('start not reported, used no attempt')).closest('[data-testid^="attempt-row-"]')!;
    expect(line).toHaveTextContent('not counted');
    expect(line).not.toHaveTextContent('1 of 5');
    expect(line).not.toHaveTextContent('late');
  });
});

/** W69 — Restore takes a void back; the server says what the row is again. */
describe('IntegrityPanel — restore a void (W69)', () => {
  const BASE = `/rooms/${ROOM}/admin/tournaments/t-1`;
  const mockedPost = vi.mocked(api.post);
  const toast = vi.fn();
  const attempt = {
    id: 51, gameId: 'g-mb', gameName: 'Monster Bash', userId: '111111111111111111', playerLabel: 'Mox', attemptNo: 2,
    status: 'void', late: false, startedTs: 1_761_800_000, receivedAt: '2026-10-29 20:00:00', endedTs: null,
    score: 500, scoreHistoryId: 9, tableName: 'Monster Bash', voidedAt: '2026-10-30 10:00:00', voidable: false,
    reinstatable: false, reinstateBlockedReason: null, restorable: true,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockedGet.mockImplementation((path: string) => {
      if (path.endsWith('/integrity')) return Promise.resolve({ ...INTEGRITY, maxAttempts: 5 });
      if (path.includes('/evidence')) return Promise.resolve({ evidence: [] });
      if (path === `${BASE}/attempts`) return Promise.resolve({ maxAttempts: 5, attempts: [attempt, { ...attempt, id: 52, status: 'scored', voidedAt: null, voidable: true, restorable: false }] });
      if (path === '/global/games/gg-mb/tables') return Promise.resolve(TABLES);
      return Promise.reject(new Error(`unexpected GET ${path}`));
    });
  });

  const restore = async () => {
    render(<IntegrityPanel roomId={ROOM} tournament={TOURNAMENT} onClose={() => {}} toast={toast} />);
    const voided = await screen.findByTestId('attempt-row-51');
    expect(within(screen.getByTestId('attempt-row-52')).queryByText('Restore')).toBeNull();
    fireEvent.click(within(voided).getByLabelText('Restore voided attempt 2 for Mox'));
    await waitFor(() => expect(mockedPost).toHaveBeenCalledWith(`${BASE}/attempts/51/restore`, {}));
  };

  it('posts to /restore, says so and re-reads the list', async () => {
    mockedPost.mockResolvedValue({ success: true, status: 'scored', attemptNo: 2, of: 5, scoreMissing: false });
    await restore();
    await waitFor(() => expect(toast).toHaveBeenCalledWith('Attempt 2 restored for Mox', 'success'));
    await waitFor(() => expect(mockedGet.mock.calls.filter(c => c[0] === `${BASE}/attempts`).length).toBeGreaterThanOrEqual(2));
  });

  it('says when its score was deleted and is not back', async () => {
    mockedPost.mockResolvedValue({ success: true, status: 'scored', attemptNo: 2, of: 5, scoreMissing: true });
    await restore();
    await waitFor(() => expect(toast).toHaveBeenCalledWith(
      'Attempt 2 restored for Mox. Its score was deleted, so it is not back on the board', 'success'));
  });

  it('shows the server\'s reason when there is no room', async () => {
    mockedPost.mockRejectedValue(new Error('No room: 5 of 5 attempts are already used on this table by this player. Void one first.'));
    await restore();
    await waitFor(() => expect(toast).toHaveBeenCalledWith(
      'No room: 5 of 5 attempts are already used on this table by this player. Void one first.', 'error'));
  });
});

/**
 * W126 (ADR 0043) — Practice mode in the runner's Attempts section: a practice
 * game is listed as one (numbered in its own sequence, never "of the limit"),
 * it does not count as a used attempt, voiding it gives the practice game
 * back, and the players in practice mode right now are named above the tables.
 */
describe('IntegrityPanel — practice mode (W126)', () => {
  const BASE = `/rooms/${ROOM}/admin/tournaments/t-1`;
  const mockedPost = vi.mocked(api.post);
  const row = (id: number, status: string, attemptNo: number, over: Record<string, unknown> = {}) => ({
    id, gameId: 'g-mb', gameName: 'Monster Bash', userId: '111111111111111111', playerLabel: 'Mox', attemptNo, status,
    late: false, startedTs: 1_761_800_000, receivedAt: '2026-10-29 20:00:00', endedTs: null,
    score: null, scoreHistoryId: null, tableName: 'Monster Bash', voidedAt: null, voidable: true,
    reinstatable: false, reinstateBlockedReason: null,
    ...over,
  });
  const stub = (body: Record<string, unknown>) => {
    mockedGet.mockImplementation((path: string) => {
      if (path.endsWith('/integrity')) return Promise.resolve({ ...INTEGRITY, maxAttempts: 5 });
      if (path.includes('/evidence')) return Promise.resolve({ evidence: [] });
      if (path === `${BASE}/attempts`) return Promise.resolve({ maxAttempts: 5, ...body });
      if (path === '/global/games/gg-mb/tables') return Promise.resolve(TABLES);
      return Promise.reject(new Error(`unexpected GET ${path}`));
    });
  };

  beforeEach(() => { vi.clearAllMocks(); });

  it('lists a practice game as practice, outside the used count, and names who is paused now', async () => {
    stub({
      practiceGames: 3,
      attempts: [row(41, 'scored', 1, { score: 1_000 }), row(42, 'practice', 2, { score: 2_000 })],
      paused: [{ gameId: 'g-mb', gameName: 'Monster Bash', userId: '111111111111111111', playerLabel: 'Mox', pausedTs: 1_761_800_000, practiceUsed: 2, practiceLeft: 1 }],
    });
    render(<IntegrityPanel roomId={ROOM} tournament={TOURNAMENT} onClose={() => {}} toast={vi.fn()} />);
    const practice = await screen.findByTestId('attempt-row-42');
    expect(practice).toHaveTextContent('practice 2 of 3');
    expect(practice).toHaveTextContent('practice game, used no attempt');
    expect(practice).not.toHaveTextContent('2 of 5');
    expect(within(screen.getByTestId('attempts-summary-g-mb')).getByTestId('attempts-summary-player'))
      .toHaveTextContent('Mox 1 of 5 used · 4 left');

    const now = screen.getByTestId('attempts-paused-now');
    expect(within(now).getByTestId('attempts-paused-player')).toHaveTextContent(/^Mox on Monster Bash since .+ · 1 practice game left$/);
    expect(now.textContent).not.toMatch(/\d{17,}/);
    expect(screen.getByTestId('attempts-section')).toHaveTextContent('for up to 3 practice games');
  });

  it('unlimited practice numbers the game without a limit; voiding it gives the practice game back', async () => {
    const toast = vi.fn();
    stub({ practiceGames: 0, attempts: [row(42, 'practice', 4)], paused: [] });
    mockedPost.mockResolvedValue({ success: true });
    render(<IntegrityPanel roomId={ROOM} tournament={TOURNAMENT} onClose={() => {}} toast={toast} />);
    const practice = await screen.findByTestId('attempt-row-42');
    expect(practice).toHaveTextContent('practice 4');
    expect(practice).not.toHaveTextContent('practice 4 of');
    expect(screen.getByTestId('attempts-section')).toHaveTextContent('for as many practice games as they like');
    expect(screen.queryByTestId('attempts-paused-now')).toBeNull();

    fireEvent.click(within(practice).getByLabelText('Void practice game 4 for Mox'));
    await waitFor(() => expect(mockedPost).toHaveBeenCalledWith(`${BASE}/attempts/42/void`, {}));
    await waitFor(() => expect(toast).toHaveBeenCalledWith('Practice game 4 given back to Mox', 'success'));
  });

  it('an older server (no practice fields) shows the section as before', async () => {
    stub({ attempts: [row(41, 'scored', 1, { score: 1_000 })] });
    render(<IntegrityPanel roomId={ROOM} tournament={TOURNAMENT} onClose={() => {}} toast={vi.fn()} />);
    await screen.findByTestId('attempt-row-41');
    expect(screen.getByTestId('attempts-section')).not.toHaveTextContent('Practice mode');
    expect(screen.queryByTestId('attempts-paused-now')).toBeNull();
  });
});
