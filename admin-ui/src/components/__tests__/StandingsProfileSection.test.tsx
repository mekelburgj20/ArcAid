import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

vi.mock('../../contexts/ViewerAuthContext', () => ({ useViewerAuth: () => ({ playerToken: 'tok' }) }));

import StandingsProfileSection from '../StandingsProfileSection';
import { loadRealDialog } from '../../test/dialogTestUtils';

/** B32.5 - the Standings profile: what it sends, what it holds back, and what it never sends. */

const EMPTY = {
  country: null, state: null, birth_decade: null, show_country: false, show_state: false, show_decade: false,
  country_change_at: null, state_change_at: null, decade_change_at: null, boards: [] as string[],
};
const LATER = '2027-01-12T12:00:00.000Z';
const SET = {
  ...EMPTY, country: 'US', state: 'US-AL', birth_decade: 1970, show_country: true,
  country_change_at: LATER, state_change_at: LATER, decade_change_at: LATER, boards: ['country-US', 'state-US-AL', 'born-1970'],
};

let profile: object;
let reply: { status: number; body: object };
let sent: object[];
/** Every URL, body and header that left the page. */
let wire: string;

beforeAll(async () => { await loadRealDialog(); });
beforeEach(() => {
  profile = EMPTY; reply = { status: 200, body: SET }; sent = []; wire = '';
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    wire += JSON.stringify([url, init]);
    const answer = init?.method === 'PATCH' ? reply : { status: 200, body: profile };
    if (init?.method === 'PATCH') sent.push(JSON.parse(init.body as string));
    return { ok: answer.status < 400, status: answer.status, headers: new Headers(), json: async () => answer.body, text: async () => JSON.stringify(answer.body) };
  }));
});
afterEach(() => { vi.unstubAllGlobals(); });

const open = async () => {
  render(<MemoryRouter><StandingsProfileSection /></MemoryRouter>);
  await screen.findByLabelText(/Country/);
};
const choose = (label: RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

describe('StandingsProfileSection', () => {
  it('starts empty: no state list, nothing to save, every switch off and waiting for a value', async () => {
    await open();
    expect(screen.queryByLabelText(/State, province/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    for (const id of ['show_country', 'show_state', 'show_decade']) {
      expect(screen.getByTestId(id)).not.toBeChecked();
      expect(screen.getByTestId(id)).toBeDisabled();
    }
  });

  it('offers states only for a country that has a list, and drops them with the country', async () => {
    await open();
    choose(/Country/, 'US');
    choose(/State, province/, 'US-AL');
    choose(/Country/, 'NO');
    expect(screen.queryByLabelText(/State, province/)).toBeNull();
    press('Save');
    await waitFor(() => expect(sent).toEqual([{ country: 'NO' }]));
  });

  it('turns a typed year into a decade here and sends only the decade', async () => {
    await open();
    expect(screen.getByText('This page turns it into a decade. The year itself is not sent or stored.')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/type the year/), { target: { value: '1974' } });
    expect(screen.getByLabelText(/Birth decade/)).toHaveValue('1970');
    expect(screen.getByText('That is the 1970s. Only the decade is sent; the year is not sent or stored.')).toBeInTheDocument();
    press('Save');
    await waitFor(() => expect(sent).toEqual([{ birth_decade: 1970 }]));
    expect(await screen.findByText('Saved.')).toBeInTheDocument();
    expect(wire).not.toContain('1974');
    expect(JSON.stringify({ ...localStorage, ...sessionStorage })).not.toContain('1974');
  });

  it('takes no year that nobody was born in', async () => {
    await open();
    fireEvent.change(screen.getByLabelText(/type the year/), { target: { value: '1074' } });
    expect(screen.getByText('Check the year.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  });

  it('locks what cannot change yet and says until when, but never the switches or the clear', async () => {
    profile = SET;
    await open();
    expect(screen.getByLabelText(/Country/)).toBeDisabled();
    expect(screen.getByLabelText(/State, province/)).toBeDisabled();
    expect(screen.getByLabelText(/Birth decade/)).toBeDisabled();
    expect(screen.queryByLabelText(/type the year/)).toBeNull();
    expect(screen.getAllByText(/You can change this from .*2027/)).toHaveLength(3);
    for (const id of ['show_country', 'show_state', 'show_decade']) expect(screen.getByTestId(id)).toBeEnabled();

    press('Clear birth decade');
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent(/You can set it again from .*2027/);
    reply.body = { ...SET, birth_decade: null, boards: ['country-US', 'state-US-AL'] };
    fireEvent.click(within(dialog).getByRole('button', { name: 'Clear' }));
    await waitFor(() => expect(sent).toEqual([{ birth_decade: null }]));
  });

  it('sends one switch at a time and puts it back when the save fails', async () => {
    profile = SET;
    await open();
    reply = { status: 500, body: { error: 'Could not save that.' } };
    fireEvent.click(screen.getByTestId('show_country'));
    await waitFor(() => expect(sent).toEqual([{ show_country: false }]));
    expect(await screen.findByText('Could not save that.')).toBeInTheDocument();
    expect(screen.getByTestId('show_country')).toBeChecked();

    reply = { status: 200, body: { ...SET, show_country: false } };
    fireEvent.click(screen.getByTestId('show_country'));
    expect(await screen.findByText('You are off this board now: United States.')).toBeInTheDocument();
    expect(screen.getByTestId('show_country')).not.toBeChecked();
  });

  it('says when, if the server says it is too soon', async () => {
    await open();
    reply = { status: 409, body: { error: 'Your country can change once every 30 days.', code: 'CHANGE_TOO_SOON', change_at: LATER } };
    choose(/Country/, 'CA');
    press('Save');
    expect(await screen.findByText(/once every 30 days\. You can change it from .*2027/)).toBeInTheDocument();
  });

  it('shows no form while the profile has not been read', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 503, headers: new Headers(), json: async () => ({}) })));
    render(<MemoryRouter><StandingsProfileSection /></MemoryRouter>);
    expect(await screen.findByText("Couldn't load your Standings profile")).toBeInTheDocument();
    expect(screen.queryByLabelText(/Country/)).toBeNull();
  });
});
