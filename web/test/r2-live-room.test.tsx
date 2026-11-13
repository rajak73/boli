// Review round 2 (web): live-room refusals the server words for developers, against a scripted socket.
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getSocket, setSocketFactory } from '../src/lib/socket';
import type { LotState } from '../src/lib/useLiveShow';
import { ShowPage } from '../src/pages/ShowPage';
import { fail, ok, scriptedFactory, type ScriptedSocket, type ServerHandler } from './fake-socket';
import { FakeApi, meAs, renderAt, stubSession } from './w3-kit';

const SHOW = '11111111-1111-4111-8111-111111111111';
const LOT = '22222222-2222-4222-8222-222222222222';

const lotState = (over: Partial<LotState> = {}): LotState => ({
  lotId: LOT,
  showId: SHOW,
  title: 'Camaro',
  imageUrl: null,
  condition: 'Mint',
  type: 'auction',
  startPrice: 100,
  price: 100,
  highBidder: null,
  bidCount: 0,
  minNextBid: 100,
  endsAt: Date.now() + 60_000,
  timerSeconds: 60,
  serverNow: Date.now(),
  ...over,
});

const showDetail = () => ({
  id: SHOW, title: 'Treasure Hunt Tuesday', category: 'diecast', thumbnailUrl: null, scheduledAt: new Date().toISOString(), status: 'live',
  startedAt: new Date().toISOString(), shippingFeePaise: 79_00, sellerId: 'seller-1', storeName: 'Diecast Dada', ratingSum: 0, ratingCount: 0,
  level: 'New', viewers: 3, description: null, pinnedMessage: null, endedAt: null, isFollowing: false, reminded: false, activeLot: null, myBundle: null,
  lots: [{ id: LOT, position: 1, title: 'Camaro', description: null, condition: 'Mint', imageUrl: null, type: 'auction', startPricePaise: 100,
    buyNowPricePaise: null, quantity: 1, quantitySold: 0, timerSeconds: 60, status: 'live', finalPricePaise: null, bidCount: 0, winnerHandle: null }],
});

let api: FakeApi;
let made: ScriptedSocket[];
let handlers: Record<string, ServerHandler>;

beforeEach(() => {
  made = [];
  handlers = {
    'show:join': (_p, ack) => ack(ok({ status: 'live', pinned: null, activeLot: lotState(), viewers: 3, serverNow: Date.now(), chat: [], myBundle: null })),
    'time:sync': (p, ack) => ack(ok({ serverNow: p.t0 })),
  };
  setSocketFactory(scriptedFactory(handlers, made));
  getSocket();
  api = new FakeApi().install();
  stubSession(api, meAs({ id: 'u-rohan', handle: 'rohan_hw', sellerStatus: null, storeName: null, address: { name: 'R', phone: '9000000002', line1: 'x', city: 'Pune', state: 'MH', pincode: '411001' } }));
  api.on('GET', '/wallet', { balance: 5_000_00, held: 0, available: 5_000_00 });
  api.on('GET', '/shows/:id', showDetail());
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  setSocketFactory(null);
});

async function tapBid() {
  renderAt([{ path: '/show/:id', element: <ShowPage /> }], `/show/${SHOW}`);
  const bid = await screen.findByRole('button', { name: /^Bid ₹1/ });
  await waitFor(() => expect(bid.hasAttribute('disabled')).toBe(false));
  await act(async () => new Promise((r) => setTimeout(r, 450))); // past the "price just changed" tap guard
  fireEvent.click(screen.getByRole('button', { name: /^Bid ₹1/ }));
}

describe('live room: refusals in plain words', () => {
  it('NOT_JOINED: no "Join the show first" (viewers never join by hand); it says the room is reconnecting', async () => {
    handlers['bid:place'] = (_p, ack) => ack(fail('NOT_JOINED', 'Join the show first'));
    await tapBid();
    expect(await screen.findByText('Reconnecting to the show… try again in a moment.')).toBeTruthy();
    expect(screen.queryByText('Join the show first')).toBeNull();
  });

  it('STATE_CHANGED: no "Refresh and try again"; the room re-fetches the show by itself', async () => {
    handlers['bid:place'] = (_p, ack) => ack(fail('STATE_CHANGED', 'This lot changed in the meantime. Refresh and try again.'));
    await tapBid();
    const fetches = api.sent('GET', `/shows/${SHOW}`).length;
    expect(await screen.findByText('This item just changed. Check it and try again.')).toBeTruthy();
    await waitFor(() => expect(api.sent('GET', `/shows/${SHOW}`).length).toBeGreaterThan(fetches));
  });
});
