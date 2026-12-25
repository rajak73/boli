// Home: the row of shows from followed sellers, and one-tap reminders on show cards. Scripted fake API (w3-kit).
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Home } from '../src/pages/Home';
import { Fail, FakeApi, installDeadSocket, renderAt, stubSession } from './w3-kit';

let api: FakeApi;
beforeEach(() => {
  installDeadSocket();
  api = new FakeApi().install();
});
afterEach(() => {
  cleanup();
  localStorage.clear();
});

const inAnHour = new Date(Date.now() + 3_600_000).toISOString();
const card = (id: string, title: string, over: Record<string, unknown> = {}) => ({
  id, title, category: 'diecast', thumbnailUrl: null, scheduledAt: inAnHour, status: 'scheduled', storeName: 'Diecast Dada',
  sellerId: 'seller-2', ratingSum: 0, ratingCount: 0, lotCount: 3, minPricePaise: 100, viewers: 0, ...over,
});
const LIVE = card('show-live', 'Live Hot Wheels', { status: 'live', viewers: 12 });
const SOON = card('show-soon', 'RLC Sunday');
const OTHER = card('show-other', 'Pokémon Friday', { storeName: 'Card Wali', sellerId: 'seller-3' });
const MINE = card('show-mine', 'My own show', { sellerId: 'seller-1' });
const home = (over: Record<string, unknown> = {}) => ({ live: [LIVE], upcoming: [SOON, OTHER, MINE], following: [], startingAtOne: [], reminded: [], ...over });
const mountHome = () => renderAt([{ path: '/', element: <Home /> }], '/');
const section = async (heading: string) => (await screen.findByRole('heading', { name: heading })).closest('section')!;

describe('Home', () => {
  it('puts shows from followed sellers first, live ones included, with Remind me on the upcoming ones', async () => {
    stubSession(api);
    api.on('GET', '/home', home({ following: [LIVE, SOON] }));
    mountHome();
    const row = await section('⭐ From sellers you follow');
    expect(within(row).getByText('Live Hot Wheels')).toBeTruthy();
    expect(within(row).getAllByRole('button', { name: /^Remind me/ }).map((b) => b.getAttribute('aria-label'))).toEqual(['Remind me about RLC Sunday']);
    const upcoming = await section('📅 Upcoming shows');
    // Not on the seller's own show.
    expect(within(upcoming).queryByRole('button', { name: 'Remind me about My own show' })).toBeNull();
    expect(within(upcoming).getByRole('button', { name: 'Remind me about Pokémon Friday' })).toBeTruthy();
  });

  it('has no follow row when there is nothing to show (and none from an older server)', async () => {
    stubSession(api);
    api.on('GET', '/home', { live: [], upcoming: [SOON], startingAtOne: [] });
    mountHome();
    await section('📅 Upcoming shows');
    expect(screen.queryByRole('heading', { name: '⭐ From sellers you follow' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Remind me about RLC Sunday' }).getAttribute('aria-pressed')).toBe('false');
  });

  it('sets and clears a reminder in one tap', async () => {
    stubSession(api);
    api.on('GET', '/home', home({ reminded: ['show-other'] }));
    api.on('POST', '/shows/:id/remind', { reminded: true });
    api.on('DELETE', '/shows/:id/remind', { reminded: false });
    mountHome();
    const set = await screen.findByRole('button', { name: 'Reminder set for Pokémon Friday' });
    expect(set.getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(screen.getByRole('button', { name: 'Remind me about RLC Sunday' }));
    expect((await screen.findByRole('button', { name: 'Reminder set for RLC Sunday' })).getAttribute('aria-pressed')).toBe('true');
    expect(await screen.findByText('We’ll notify you when this show goes live')).toBeTruthy();
    expect(api.sent('POST', '/shows/show-soon/remind')).toHaveLength(1);

    fireEvent.click(set);
    await screen.findByRole('button', { name: 'Remind me about Pokémon Friday' });
    expect(api.sent('DELETE', '/shows/show-other/remind')).toHaveLength(1);
  });

  it('sends a guest to log in and back, without a request', async () => {
    api.on('GET', '/me', new Fail(401, 'UNAUTHENTICATED', 'Log in again'));
    api.on('GET', '/home', home());
    const router = mountHome();
    const remind = await screen.findByRole('button', { name: 'Remind me about RLC Sunday' });
    await waitFor(() => expect(screen.getByRole('link', { name: 'Log in' })).toBeTruthy());
    fireEvent.click(remind);
    await waitFor(() => expect(router.state.location.pathname).toBe('/login'));
    expect(router.state.location.search).toBe('?next=%2F');
    expect(api.sent('POST', /\/remind$/)).toHaveLength(0);
  });
});
