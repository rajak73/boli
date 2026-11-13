// Round 3 · W3a: legal pages, Contact, consent at sign-in, seller legal name + Seller Terms, the seller business
// block, the Home legal footer and legal names in admin. Mocked API first, then the real server in-process.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ComponentType } from 'react';
import { createMemoryRouter, Outlet, RouterProvider, type RouteObject } from 'react-router';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { BidReadySheet } from '../src/components/live/BidReadySheet';
import { ToastProvider } from '../src/components/toast';
import { AuthProvider } from '../src/lib/auth';
import {
  FALLBACK_PLATFORM,
  formatPolicyDate,
  LEGAL_LINKS,
  loadPlatform,
  parsePlatform,
  PLATFORM_TTL_MS,
  resetPlatformCache,
  TERMS_VERSION,
} from '../src/lib/platform';
import { ContactPage } from '../src/pages/Contact';
import { Home } from '../src/pages/Home';
import { Login } from '../src/pages/Login';
import { SellerProfile } from '../src/pages/SellerProfile';
import { Sellers } from '../src/pages/admin/Sellers';
import { PrivacyPage, ProhibitedItemsPage, RefundsPage, SellerTermsPage, ShippingPage, TermsPage } from '../src/pages/legal';
import { legalNameProblem, SellerApply } from '../src/pages/seller/Apply';
import { startStack, type Stack } from './stack';
import { Fail, FakeApi, installDeadSocket, meAs, renderAt, stubSession } from './w3-kit';

const PLATFORM = {
  companyLegalName: 'Boli Collectibles Private Limited',
  companyAddress: '4th Floor, 12 MG Road, Bengaluru, Karnataka 560001',
  cin: 'U74999KA2026PTC123456',
  gstin: '29ABCDE1234F1Z5',
  supportEmail: 'help@boli.in',
  supportPhone: '+91 80 4000 1234',
  grievanceOfficer: { name: 'Meera Rao', email: 'grievance@boli.in', phone: null },
  termsVersion: '2026-11-13',
  policiesUpdatedAt: '2026-11-13',
};

let api: FakeApi;
beforeEach(() => {
  resetPlatformCache();
  installDeadSocket();
  api = new FakeApi().install();
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

/** Mounts routes under the real Toast + Auth providers, logged out unless a token is given. */
function mount(routes: RouteObject[], path: string, token?: string) {
  if (token) localStorage.setItem('boli.token', token);
  const router = createMemoryRouter(
    [
      {
        element: (
          <ToastProvider>
            <AuthProvider>
              <Outlet />
            </AuthProvider>
          </ToastProvider>
        ),
        children: [...routes, { path: '*', element: <div>elsewhere</div> }],
      },
    ],
    { initialEntries: [path] },
  );
  render(<RouterProvider router={router} />);
  return router;
}

const text = () => document.body.textContent ?? '';

// ---------------------------------------------------------------- lib/platform
describe('platform details (lib/platform)', () => {
  it('reads the server answer defensively and falls back to neutral values', () => {
    expect(parsePlatform(PLATFORM)).toEqual(PLATFORM);
    expect(parsePlatform(null)).toEqual(FALLBACK_PLATFORM);
    const odd = parsePlatform({ companyLegalName: '   ', supportEmail: 42, grievanceOfficer: 'x', policiesUpdatedAt: 'yesterday', termsVersion: '' });
    expect(odd.companyLegalName).toBeNull();
    expect(odd.supportEmail).toBeNull();
    expect(odd.grievanceOfficer).toEqual({ name: null, email: null, phone: null });
    expect(odd.policiesUpdatedAt).toBe(TERMS_VERSION);
    expect(odd.termsVersion).toBe(TERMS_VERSION);
    // The fallback never invents contact details.
    expect(FALLBACK_PLATFORM.supportEmail).toBeNull();
    expect(FALLBACK_PLATFORM.companyLegalName).toBeNull();
  });

  it('formats the policy date without time-zone surprises', () => {
    expect(formatPolicyDate('2026-11-13')).toBe('13 November 2026');
    expect(formatPolicyDate('2027-01-05')).toBe('5 January 2027');
    expect(formatPolicyDate('not a date')).toBe('not a date');
    expect(formatPolicyDate('2026-13-01')).toBe('2026-13-01');
  });

  it('caches for five minutes and shares one request between callers', async () => {
    api.on('GET', '/platform', PLATFORM);
    const [a, b] = await Promise.all([loadPlatform(), loadPlatform()]);
    expect(a.companyLegalName).toBe(PLATFORM.companyLegalName);
    expect(b).toEqual(a);
    await loadPlatform();
    expect(api.sent('GET', '/platform')).toHaveLength(1);
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + PLATFORM_TTL_MS + 1);
    await loadPlatform();
    expect(api.sent('GET', '/platform')).toHaveLength(2);
  });

  it('does not cache a failure', async () => {
    api.on('GET', '/platform', new Fail(500, 'SERVER_ERROR', 'boom'));
    await expect(loadPlatform()).rejects.toBeTruthy();
    api.on('GET', '/platform', PLATFORM);
    expect((await loadPlatform()).supportEmail).toBe('help@boli.in');
    expect(api.sent('GET', '/platform')).toHaveLength(2);
  });

  it('lists every public legal route once', () => {
    expect(LEGAL_LINKS.map((l) => l.to)).toEqual([
      '/legal/terms',
      '/legal/privacy',
      '/legal/refunds',
      '/legal/shipping',
      '/legal/seller-terms',
      '/legal/prohibited-items',
      '/contact',
    ]);
  });
});

// ---------------------------------------------------------------- policy pages
const PAGES: [string, ComponentType, string, RegExp[]][] = [
  [
    '/legal/terms',
    TermsPage,
    'Terms of Use',
    [
      /intermediary/,
      /Information Technology Act, 2000/,
      /Consumer Protection \(E-Commerce\) Rules, 2020/,
      /18 or older/,
      /Every bid is a binding offer to buy/,
      /held in your wallet/,
      /₹25,000/,
      /₹1,00,000/,
      /Shill bid/,
      /Deal off Boli/,
      /suspend or close your account/,
      /governed by the laws of India/,
    ],
  ],
  [
    '/legal/privacy',
    PrivacyPage,
    'Privacy Policy',
    [
      /Digital Personal Data Protection Act, 2023/,
      /mobile number/,
      /Delivery address/,
      /Device ID/,
      /IP address/,
      /Chat:/,
      /The seller of your order/,
      /Razorpay/,
      /Courier/,
      /8 years/,
      /Download my data/,
      /Delete account/,
      /local storage/,
      /Push notifications/,
      /Data Protection Board of India/,
    ],
  ],
  [
    '/legal/refunds',
    RefundsPage,
    'Refund & Cancellation',
    [/no change-of-mind returns/, /48 hours of delivery/, /Not received/, /Not as described/, /Boli wallet/, /last 7 days/, /cancel the order/],
  ],
  [
    '/legal/shipping',
    ShippingPage,
    'Shipping & Delivery',
    [/once per seller per show/, /48 hours of the show ending/, /tracking number/, /10 days have passed since it shipped/, /India only/],
  ],
  [
    '/legal/seller-terms',
    SellerTermsPage,
    'Seller Terms',
    [/Commission/, /18% GST/, /section 194-O/, /0\.1%/, /escrow/, /5 strikes in 30 days/, /Zero tolerance for counterfeits/, /₹983\.52/],
  ],
  [
    '/legal/prohibited-items',
    ProhibitedItemsPage,
    'Prohibited Items',
    [/Counterfeit cards/, /sold as originals/, /Stolen goods/, /Firearms/, /Wild Life \(Protection\) Act, 1972/],
  ],
];

describe('policy pages', () => {
  it.each(PAGES)('%s has the policy, the operator details, "Last updated" and a working table of contents', async (path, Page, title, phrases) => {
    api.on('GET', '/platform', PLATFORM);
    mount([{ path, element: <Page /> }], path);
    expect(screen.getByRole('heading', { level: 1, name: title })).toBeTruthy();
    await waitFor(() => expect(api.sent('GET', '/platform')).toHaveLength(1));

    const time = document.querySelector('time')!;
    expect(time.getAttribute('dateTime')).toBe('2026-11-13');
    expect(time.closest('p')!.textContent).toBe('Last updated 13 November 2026');

    for (const re of phrases) expect(text()).toMatch(re);

    // Table of contents: one link per section, each pointing at a real anchor.
    const toc = screen.getByRole('navigation', { name: 'On this page' });
    const links = within(toc).getAllByRole('link');
    const sections = document.querySelectorAll('article section[id]');
    expect(links.length).toBe(sections.length);
    expect(links.length).toBeGreaterThanOrEqual(4);
    for (const a of links) {
      const id = a.getAttribute('href')!.replace(/^#/, '');
      expect(document.getElementById(id)?.tagName).toBe('SECTION');
    }
    // Links to the other policies, but not to itself.
    const more = screen.getByRole('navigation', { name: 'Policies' });
    expect(within(more).queryByRole('link', { name: title })).toBeNull();
    expect(within(more).getByRole('link', { name: 'Contact & Grievances' }).getAttribute('href')).toBe('/contact');
  });

  it('interpolates the operator, address, CIN and Grievance Officer from /api/platform', async () => {
    api.on('GET', '/platform', { ...PLATFORM, policiesUpdatedAt: '2026-12-01' });
    mount([{ path: '/legal/terms', element: <TermsPage /> }], '/legal/terms');
    expect((await screen.findAllByText('Boli Collectibles Private Limited')).length).toBeGreaterThan(0);
    expect(text()).toContain('registered office at 4th Floor, 12 MG Road, Bengaluru, Karnataka 560001');
    expect(text()).toContain('CIN U74999KA2026PTC123456');
    expect(text()).toContain('Grievance Officer, Meera Rao');
    expect(screen.getAllByRole('link', { name: 'grievance@boli.in' })[0].getAttribute('href')).toBe('mailto:grievance@boli.in');
    expect(screen.getAllByRole('link', { name: 'help@boli.in' })[0].getAttribute('href')).toBe('mailto:help@boli.in');
    expect(document.querySelector('time')!.textContent).toBe('1 December 2026');
  });

  it('a table-of-contents tap scrolls to the section and focuses its heading without adding a history entry', async () => {
    api.on('GET', '/platform', PLATFORM);
    mount([{ path: '/legal/terms', element: <TermsPage /> }], '/legal/terms');
    const scrolled = vi.spyOn(Element.prototype, 'scrollIntoView');
    const before = window.history.length;
    const state = window.history.state;
    const link = within(screen.getByRole('navigation', { name: 'On this page' })).getByRole('link', { name: 'Your Boli wallet and money holds' });
    expect(fireEvent.click(link)).toBe(false); // default prevented: no fragment navigation
    expect(scrolled).toHaveBeenCalled();
    expect(document.activeElement?.id).toBe('wallet-h');
    expect(window.location.hash).toBe('#wallet');
    expect(window.history.length).toBe(before);
    expect(window.history.state).toEqual(state);
  });

  it('seller terms quote the platform GSTIN on the platform-services invoice when there is one', async () => {
    api.on('GET', '/platform', PLATFORM);
    mount([{ path: '/legal/seller-terms', element: <SellerTermsPage /> }], '/legal/seller-terms');
    await waitFor(() => expect(text()).toContain('issued under our GSTIN 29ABCDE1234F1Z5'));
  });

  it('still renders, with neutral wording and a retry, when /api/platform fails', async () => {
    api.on('GET', '/platform', new Fail(500, 'SERVER_ERROR', 'boom'));
    mount([{ path: '/legal/privacy', element: <PrivacyPage /> }], '/legal/privacy');
    expect(await screen.findByText(/Couldn’t load our company details/)).toBeTruthy();
    expect(text()).toContain('the company that operates Boli');
    expect(text()).toContain('Download my data'); // the policy itself is all there
    expect(text()).not.toContain('null');
    expect(document.querySelector('time')!.textContent).toBe('13 November 2026');

    api.on('GET', '/platform', PLATFORM);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect((await screen.findAllByText('Boli Collectibles Private Limited')).length).toBeGreaterThan(0);
    expect(screen.queryByText(/Couldn’t load our company details/)).toBeNull();
  });

  it('survives no network at all', async () => {
    globalThis.fetch = (async () => {
      throw new TypeError('Failed to fetch');
    }) as typeof fetch;
    mount([{ path: '/legal/refunds', element: <RefundsPage /> }], '/legal/refunds');
    expect(await screen.findByText(/Couldn’t load our company details/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'our Contact page' }).getAttribute('href')).toBe('/contact');
  });

  it('keeps 360px screens free of sideways scrolling (no tables, no fixed widths, long words wrap)', () => {
    const dir = join(__dirname, '..', 'src', 'pages');
    const files = [...readdirSync(join(dir, 'legal')).map((f) => join(dir, 'legal', f)), join(dir, 'Contact.tsx')];
    for (const f of files) {
      const src = readFileSync(f, 'utf8');
      expect(src, f).not.toMatch(/<table|whitespace-nowrap|overflow-x-auto|min-w-\[|\bw-\[\d{3,}px\]/);
    }
    expect(readFileSync(join(dir, 'legal', 'LegalPage.tsx'), 'utf8')).toContain('[overflow-wrap:anywhere]');
  });
});

// ---------------------------------------------------------------- contact
describe('contact page', () => {
  it('shows support, the Grievance Officer with the 48-hour / one-month commitment, and the company details', async () => {
    api.on('GET', '/platform', PLATFORM);
    mount([{ path: '/contact', element: <ContactPage /> }], '/contact');
    expect(screen.getByRole('heading', { level: 1, name: 'Contact us' })).toBeTruthy();
    expect(await screen.findByText('Meera Rao')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'help@boli.in' }).getAttribute('href')).toBe('mailto:help@boli.in');
    expect(screen.getByRole('link', { name: '+91 80 4000 1234' }).getAttribute('href')).toBe('tel:+918040001234');
    expect(screen.getByRole('link', { name: 'grievance@boli.in' }).getAttribute('href')).toBe('mailto:grievance@boli.in');
    expect(text()).toContain('acknowledge every complaint within 48 hours');
    expect(text()).toContain('resolve it within one month');
    expect(screen.getByText('Boli Collectibles Private Limited')).toBeTruthy();
    expect(screen.getByText('4th Floor, 12 MG Road, Bengaluru, Karnataka 560001')).toBeTruthy();
    expect(screen.getByText('U74999KA2026PTC123456')).toBeTruthy();
    expect(screen.getByText('29ABCDE1234F1Z5')).toBeTruthy();
    expect(text()).toContain('National Consumer Helpline');
    // No phone row for an officer without a phone.
    const grievance = screen.getByRole('region', { name: 'Grievance Officer' });
    expect(within(grievance).queryByText('Phone')).toBeNull();
  });

  it('says plainly what is missing and recovers on retry when the details cannot load', async () => {
    api.on('GET', '/platform', new Fail(503, 'UNAVAILABLE', 'down'));
    mount([{ path: '/contact', element: <ContactPage /> }], '/contact');
    expect(await screen.findByText('Couldn’t load our contact details.')).toBeTruthy();
    expect(screen.getAllByText('Not available right now').length).toBeGreaterThanOrEqual(4);
    api.on('GET', '/platform', PLATFORM);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Meera Rao')).toBeTruthy();
    expect(screen.queryByText('Not available right now')).toBeNull();
  });
});

// ---------------------------------------------------------------- routes
describe('public legal routes (App.tsx)', () => {
  const H1: Record<string, string> = {
    '/legal/terms': 'Terms of Use',
    '/legal/privacy': 'Privacy Policy',
    '/legal/refunds': 'Refund & Cancellation',
    '/legal/shipping': 'Shipping & Delivery',
    '/legal/seller-terms': 'Seller Terms',
    '/legal/prohibited-items': 'Prohibited Items',
    '/contact': 'Contact us',
  };
  it.each(Object.entries(H1))('%s opens without logging in', async (path, h1) => {
    api.on('GET', '/platform', PLATFORM);
    const { routes } = await import('../src/App');
    const router = createMemoryRouter(routes, { initialEntries: [path] });
    render(<RouterProvider router={router} />);
    // The policies load on demand: allow for a busy test machine.
    expect(await screen.findByRole('heading', { level: 1, name: h1 }, { timeout: 15_000 })).toBeTruthy();
    expect(screen.queryByText('This page doesn’t exist')).toBeNull();
    expect(router.state.location.pathname).toBe(path);
    // The tab bar stays, so there is a way on.
    expect(screen.getByRole('navigation', { name: 'Main' })).toBeTruthy();
  });
});

// ---------------------------------------------------------------- consent at sign-in
async function otpFlow(scope: HTMLElement | typeof screen = screen) {
  const q = scope === screen ? screen : within(scope as HTMLElement);
  fireEvent.change(q.getByLabelText('Mobile number'), { target: { value: '9000000002' } });
  fireEvent.click(q.getByRole('button', { name: 'Get OTP' }));
  fireEvent.change(await q.findByLabelText('6-digit OTP'), { target: { value: '123456' } });
  fireEvent.click(q.getByRole('button', { name: 'Verify & continue' }));
}

describe('consent at sign-in', () => {
  it('Login shows the consent line with links and records the accepted terms version', async () => {
    api.on('POST', '/auth/otp/request', { resendAfterSeconds: 30 });
    api.on('POST', '/auth/otp/verify', { token: 'fresh-token' });
    stubSession(api, meAs({ sellerStatus: null }));
    const router = mount([{ path: '/login', element: <Login /> }, { path: '/', element: <div>home page</div> }], '/login');

    const terms = screen.getByRole('link', { name: 'Terms of Use, opens in a new tab' });
    expect(terms.getAttribute('href')).toBe('/legal/terms');
    expect(terms.getAttribute('target')).toBe('_blank'); // a half-done OTP sign-in survives reading it
    expect(screen.getByRole('link', { name: 'Privacy Policy, opens in a new tab' }).getAttribute('href')).toBe('/legal/privacy');
    // Round 5: each link also says (to screen readers only) that it opens in a new tab.
    expect(text()).toContain('By continuing you confirm you are 18+ and agree to Boli’s Terms of Use, opens in a new tab and Privacy Policy, opens in a new tab.');

    await otpFlow();
    await waitFor(() => expect(api.sent('POST', '/auth/otp/verify')).toHaveLength(1));
    expect(api.sent('POST', '/auth/otp/verify')[0].body).toEqual({ phone: '9000000002', code: '123456', acceptedTermsVersion: '2026-11-13' });
    await waitFor(() => expect(router.state.location.pathname).toBe('/'));
  });

  it('a stale app (terms updated on the server) is told to reload instead of signing in', async () => {
    api.on('POST', '/auth/otp/request', { resendAfterSeconds: 30 });
    api.on(
      'POST',
      '/auth/otp/verify',
      new Fail(400, 'VALIDATION', 'acceptedTermsVersion: The Terms and Privacy Policy were updated: reload the page and accept the current version'),
    );
    const router = mount([{ path: '/login', element: <Login /> }, { path: '/', element: <div>home page</div> }], '/login');
    await otpFlow();
    expect(await screen.findByText('The Terms and Privacy Policy were updated: reload the page and accept the current version')).toBeTruthy();
    expect(router.state.location.pathname).toBe('/login');
    expect(localStorage.getItem('boli.token')).toBeNull();
  });

  it('the consent line is visible on the OTP step of Login', async () => {
    api.on('POST', '/auth/otp/request', { resendAfterSeconds: 30 });
    mount([{ path: '/login', element: <Login /> }], '/login');
    fireEvent.change(screen.getByLabelText('Mobile number'), { target: { value: '9000000002' } });
    fireEvent.click(screen.getByRole('button', { name: 'Get OTP' }));
    await screen.findByLabelText('6-digit OTP');
    expect(screen.getByRole('link', { name: 'Terms of Use, opens in a new tab' })).toBeTruthy();
  });

  it('the in-room login sheet records consent the same way', async () => {
    api.on('POST', '/auth/otp/request', { resendAfterSeconds: 30 });
    api.on('POST', '/auth/otp/verify', { token: 'room-token' });
    stubSession(api, meAs({ sellerStatus: null }));
    mount(
      [
        {
          path: '/show/:id',
          element: (
            <BidReadySheet
              open
              intent={{ kind: 'action', label: 'Follow', needs: 'login' }}
              initial={{ funds: null, forced: [] }}
              lot={null}
              connected={false}
              isHost={false}
              onBid={async () => 'ok'}
              onClose={() => undefined}
            />
          ),
        },
      ],
      '/show/s-1',
    );
    const sheet = await screen.findByRole('dialog');
    expect(within(sheet).getByRole('link', { name: 'Terms of Use, opens in a new tab' }).getAttribute('href')).toBe('/legal/terms');
    await otpFlow(sheet);
    await waitFor(() => expect(api.sent('POST', '/auth/otp/verify')).toHaveLength(1));
    expect(api.sent('POST', '/auth/otp/verify')[0].body).toEqual({ phone: '9000000002', code: '123456', acceptedTermsVersion: '2026-11-13' });
  });
});

// ---------------------------------------------------------------- seller application
const fill = (label: RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

function fillApplication(over: { legalName?: string } = {}) {
  fill(/^Store name/, 'Diecast Dada');
  if (over.legalName !== undefined) fill(/^Legal name/, over.legalName);
  fill(/^PAN/, 'ABCDE1234F');
  fill(/^Account holder name/, 'Arjun Mehta');
  fill(/^Bank account no\./, '123456789012');
  fill(/^Re-enter account no\./, '123456789012');
  fill(/^IFSC/, 'HDFC0001234');
  fill(/^Contact name/, 'Arjun Mehta');
  fill(/^Phone/, '9000000001');
  fill(/^Address/, '12 MG Road');
  fill(/^City/, 'Bengaluru');
  fill(/^State/, 'Karnataka');
  fill(/^Pincode/, '560102');
}

describe('seller application: legal name and Seller Terms', () => {
  it('checks the legal name like the server does', () => {
    expect(legalNameProblem('')).toBe('Enter your legal name (as on PAN or GST registration)');
    expect(legalNameProblem('  A  ')).toBe('Enter your legal name (as on PAN or GST registration)');
    expect(legalNameProblem('x'.repeat(121))).toBe('At most 120 characters');
    expect(legalNameProblem('Arjun <b>Mehta</b>')).toMatch(/Letters, digits, spaces/);
    expect(legalNameProblem('Arjun @ 9000000001')).toMatch(/Letters, digits, spaces/);
    expect(legalNameProblem('Shaikh & Sons (India) Pvt. Ltd.')).toBeNull();
    expect(legalNameProblem('S/o R. D’Souza-Iyer')).toMatch(/Letters/); // curly apostrophe is not in the server's set
    expect(legalNameProblem("R. D'Souza-Iyer")).toBeNull();
    expect(legalNameProblem('अर्जुन मेहता')).toBeNull();
  });

  it('needs a legal name and the Seller Terms box, then sends both', async () => {
    stubSession(api, meAs({ sellerStatus: null, storeName: undefined }));
    api.on('POST', '/seller/apply', { ok: true });
    const router = renderAt([{ path: '/seller/apply', element: <SellerApply /> }, { path: '/seller', element: <div>seller home</div> }], '/seller/apply');
    await screen.findByRole('heading', { name: 'Sell on Boli' });

    const terms = screen.getByRole('link', { name: 'Seller Terms, opens in a new tab' });
    expect(terms.getAttribute('href')).toBe('/legal/seller-terms');
    expect(terms.getAttribute('target')).toBe('_blank');
    expect(screen.getByRole('link', { name: 'Prohibited Items Policy, opens in a new tab' }).getAttribute('href')).toBe('/legal/prohibited-items');

    fillApplication();
    fireEvent.click(screen.getByRole('button', { name: 'Submit application' }));
    expect(await screen.findByText('Enter your legal name (as on PAN or GST registration)')).toBeTruthy();
    expect(screen.getByText('Accept the Seller Terms to apply')).toBeTruthy();
    const box = screen.getByRole('checkbox', { name: /agree to the Seller Terms/ });
    expect(box.getAttribute('aria-invalid')).toBe('true');
    expect(box.getAttribute('aria-describedby')).toBe('seller-terms-error');
    expect(api.sent('POST', '/seller/apply')).toHaveLength(0);

    // Legal name fixed, box still unticked: still nothing sent.
    fill(/^Legal name/, '  Arjun   Kumar  Mehta ');
    fireEvent.click(screen.getByRole('button', { name: 'Submit application' }));
    await act(async () => new Promise((r) => setTimeout(r, 10)));
    expect(api.sent('POST', '/seller/apply')).toHaveLength(0);
    expect(screen.queryByText('Enter your legal name (as on PAN or GST registration)')).toBeNull();

    fireEvent.click(box);
    expect(document.getElementById('seller-terms-error')).toBeNull(); // the inline alert goes (a toast may linger)
    expect(box.getAttribute('aria-invalid')).toBe('false');
    fireEvent.click(screen.getByRole('button', { name: 'Submit application' }));
    await waitFor(() => expect(api.sent('POST', '/seller/apply')).toHaveLength(1));
    const body = api.sent('POST', '/seller/apply')[0].body;
    expect(body.legalName).toBe('Arjun Kumar Mehta');
    expect(body.acceptedSellerTermsVersion).toBe('2026-11-13');
    expect(body.storeName).toBe('Diecast Dada');
    await waitFor(() => expect(router.state.location.pathname).toBe('/seller'));
  });

  it('shows the server’s message when it refuses (e.g. terms updated meanwhile)', async () => {
    stubSession(api, meAs({ sellerStatus: null }));
    api.on('POST', '/seller/apply', new Fail(400, 'VALIDATION', 'acceptedSellerTermsVersion: The Seller Terms were updated: reload the page and accept the current version'));
    renderAt([{ path: '/seller/apply', element: <SellerApply /> }], '/seller/apply');
    await screen.findByRole('heading', { name: 'Sell on Boli' });
    fillApplication({ legalName: 'Arjun Mehta' });
    fireEvent.click(screen.getByRole('checkbox', { name: /agree to the Seller Terms/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Submit application' }));
    expect(await screen.findByText('The Seller Terms were updated: reload the page and accept the current version')).toBeTruthy();
  });
});

// ---------------------------------------------------------------- seller profile
const sellerFx = (over: Record<string, unknown> = {}) => ({
  id: 'sel-1',
  storeName: 'Card Wali',
  category: 'trading_cards',
  level: 'verified',
  founding: false,
  ratingSum: 9,
  ratingCount: 2,
  followers: 10,
  itemsSold: 40,
  bio: 'Graded cards',
  shows: [],
  reviews: [],
  isFollowing: false,
  ...over,
});

describe('seller profile: business details', () => {
  it('shows legal name, GSTIN and where the seller ships from, never a phone or street', async () => {
    api.on('GET', '/sellers/:id', sellerFx({ business: { legalName: 'Card Wali Traders LLP', gstin: '27ABCDE1234F1Z5', city: 'Pune', state: 'Maharashtra', pincode: '411001' } }));
    mount([{ path: '/s/:id', element: <SellerProfile /> }], '/s/sel-1');
    const block = await screen.findByRole('region', { name: 'Seller details' });
    expect(within(block).getByText('Card Wali Traders LLP')).toBeTruthy();
    expect(within(block).getByText('27ABCDE1234F1Z5')).toBeTruthy();
    expect(within(block).getByText('Pune, Maharashtra 411001')).toBeTruthy();
    expect(within(block).getByRole('link', { name: 'buyer protection' }).getAttribute('href')).toBe('/legal/refunds');
    expect(within(block).getByRole('link', { name: 'grievance contacts' }).getAttribute('href')).toBe('/contact');
    expect(block.textContent).not.toMatch(/\d{10}/);
  });

  it('says "Not provided" without a GSTIN', async () => {
    api.on('GET', '/sellers/:id', sellerFx({ business: { legalName: 'Sana Shaikh', gstin: null, city: 'Mumbai', state: 'Maharashtra', pincode: '400001' } }));
    mount([{ path: '/s/:id', element: <SellerProfile /> }], '/s/sel-1');
    const block = await screen.findByRole('region', { name: 'Seller details' });
    expect(within(block).getByText('Not provided')).toBeTruthy();
  });

  it('hides the block when an older server sends no business details', async () => {
    api.on('GET', '/sellers/:id', sellerFx());
    mount([{ path: '/s/:id', element: <SellerProfile /> }], '/s/sel-1');
    expect(await screen.findByText('Reviews')).toBeTruthy();
    expect(screen.queryByText('Seller details')).toBeNull();
  });
});

// ---------------------------------------------------------------- home footer
describe('home legal footer', () => {
  it('links every policy and the Contact page', async () => {
    api.on('GET', '/home', { live: [], upcoming: [], startingAtOne: [] });
    mount([{ path: '/', element: <Home /> }], '/');
    const nav = await screen.findByRole('navigation', { name: 'Legal' });
    expect(within(nav).getAllByRole('link').map((a) => a.getAttribute('href'))).toEqual(LEGAL_LINKS.map((l) => l.to));
    expect(within(nav).getByRole('link', { name: 'Refund & Cancellation' })).toBeTruthy();
    await screen.findByText('Nothing scheduled yet');
    expect(api.sent('GET', '/platform')).toHaveLength(0); // the footer costs no extra request
  });

  it('is there even when the feed fails to load', async () => {
    api.on('GET', '/home', new Fail(500, 'SERVER_ERROR', 'boom'));
    mount([{ path: '/', element: <Home /> }], '/');
    expect(await screen.findByText('Couldn’t load shows')).toBeTruthy();
    expect(screen.getByRole('navigation', { name: 'Legal' })).toBeTruthy();
  });
});

// ---------------------------------------------------------------- admin
const adminSeller = (over: Record<string, unknown> = {}) => ({
  userId: 'sel-1',
  storeName: 'Card Wali',
  legalName: 'Sana Shaikh Traders',
  sellerTermsVersion: '2026-11-13',
  sellerTermsAcceptedAt: '2026-11-13T06:30:00.000Z',
  handle: 'card_wali',
  phone: '9000000004',
  category: 'trading_cards',
  pan: 'ABCDE1234F',
  gstin: null,
  bankAccountLast4: '4321',
  bankIfsc: 'HDFC0001234',
  bankAccountName: 'Sana Shaikh',
  pickupAddress: { city: 'Mumbai', state: 'Maharashtra', pincode: '400001' },
  status: 'pending',
  level: 'new',
  founding: false,
  commissionBps: 800,
  strikes: 0,
  createdAt: '2026-11-13T06:30:00.000Z',
  ...over,
});

describe('admin sellers: legal name', () => {
  it('shows the legal name on the card and the accepted Seller Terms in the detail', async () => {
    stubSession(api, meAs({ isAdmin: true }));
    api.on('GET', '/admin/sellers', (req) =>
      req.query.get('status') === 'pending' ? [adminSeller(), adminSeller({ userId: 'sel-2', storeName: 'Old Store', handle: 'old', legalName: null, sellerTermsVersion: null, sellerTermsAcceptedAt: null })] : [],
    );
    api.on('GET', '/admin/audit', []);
    renderAt([{ path: '/admin', element: <Sellers /> }], '/admin');
    expect(await screen.findByText('Legal name: Sana Shaikh Traders')).toBeTruthy();
    expect(screen.getByText('not given')).toBeTruthy();

    fireEvent.click(screen.getAllByRole('button', { name: 'Review application' })[0]);
    const sheet = await screen.findByRole('dialog');
    expect(within(sheet).getByText('Sana Shaikh Traders')).toBeTruthy();
    expect(within(sheet).getByText(/^Seller Terms v2026-11-13 accepted 13 Nov 2026/)).toBeTruthy();
  });

  it('explains a legacy seller without a legal name', async () => {
    stubSession(api, meAs({ isAdmin: true }));
    api.on('GET', '/admin/sellers', (req) => (req.query.get('status') === 'pending' ? [adminSeller({ legalName: null, sellerTermsAcceptedAt: null, sellerTermsVersion: null })] : []));
    api.on('GET', '/admin/audit', []);
    renderAt([{ path: '/admin', element: <Sellers /> }], '/admin');
    fireEvent.click(await screen.findByRole('button', { name: 'Review application' }));
    const sheet = await screen.findByRole('dialog');
    expect(within(sheet).getByText(/buyers see the store name/)).toBeTruthy();
    expect(within(sheet).getByText('Seller Terms not accepted yet')).toBeTruthy();
  });
});

// ---------------------------------------------------------------- real server
describe('against the real server (in-process)', () => {
  let stack: Stack;
  let stackFetch: typeof fetch;
  beforeAll(async () => {
    stack = await startStack();
    stackFetch = globalThis.fetch;
  });
  afterAll(async () => {
    await stack?.close();
  });
  beforeEach(() => {
    globalThis.fetch = stackFetch; // the file-level beforeEach installed the fake API
  });

  it('Contact shows what GET /api/platform serves (dev defaults here)', async () => {
    mount([{ path: '/contact', element: <ContactPage /> }], '/contact');
    expect(await screen.findByText('Boli Marketplace')).toBeTruthy();
    expect(screen.getByText('Registered address not configured')).toBeTruthy();
    expect(screen.getByText('Grievance Officer (not configured)')).toBeTruthy();
    const mails = screen.getAllByRole('link', { name: 'support@boli.example' });
    expect(mails.length).toBe(2); // support, and the officer (defaults to the support address)
    expect(mails[0].getAttribute('href')).toBe('mailto:support@boli.example');
  });

  it('the policy pages show the server’s "Last updated" and operator', async () => {
    mount([{ path: '/legal/terms', element: <TermsPage /> }], '/legal/terms');
    expect((await screen.findAllByText('Boli Marketplace')).length).toBeGreaterThan(0);
    expect(document.querySelector('time')!.textContent).toBe('13 November 2026');
    expect(text()).toContain('version 2026-11-13');
  });

  it('signing in on the Login page records terms_accepted_at and terms_version', async () => {
    const phone = '9000000077';
    const router = mount(
      [{ path: '/login', element: <Login /> }, { path: '/onboarding', element: <div>onboarding</div> }, { path: '/', element: <div>home</div> }],
      '/login',
    );
    fireEvent.change(screen.getByLabelText('Mobile number'), { target: { value: phone } });
    fireEvent.click(screen.getByRole('button', { name: 'Get OTP' }));
    fireEvent.change(await screen.findByLabelText('6-digit OTP'), { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Verify & continue' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/onboarding'));
    const { rows } = await stack.built.ctx.db.query('SELECT terms_version, terms_accepted_at FROM users WHERE phone = $1', [phone]);
    expect(rows[0].terms_version).toBe('2026-11-13');
    expect(rows[0].terms_accepted_at).toBeTruthy();
  });

  it('a seller application stores the legal name and the Seller Terms version', async () => {
    const router = mount(
      [{ path: '/seller/apply', element: <SellerApply /> }, { path: '/seller', element: <div>seller home</div> }],
      '/seller/apply',
      await stack.tokenFor('priya_cards'),
    );
    await screen.findByRole('heading', { name: 'Sell on Boli' });
    fillApplication({ legalName: ' Priya   Nair ' });
    fill(/^Store name/, 'Priya Pulls');
    fireEvent.click(screen.getByRole('checkbox', { name: /agree to the Seller Terms/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Submit application' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/seller'), { timeout: 5000 });
    const id = await stack.userId('priya_cards');
    const { rows } = await stack.built.ctx.db.query('SELECT legal_name, seller_terms_version, status FROM sellers WHERE user_id = $1', [id]);
    expect(rows[0]).toMatchObject({ legal_name: 'Priya Nair', seller_terms_version: '2026-11-13', status: 'pending' });
  });

  it('the server’s refusal of a legal name the app let through is shown, and nothing is stored', async () => {
    mount([{ path: '/seller/apply', element: <SellerApply /> }, { path: '/seller', element: <div>seller home</div> }], '/seller/apply', await stack.tokenFor('rohan_hw'));
    await screen.findByRole('heading', { name: 'Sell on Boli' });
    fillApplication({ legalName: 'Rohan 9876543210' }); // letters, digits and spaces: fine locally, but a phone number
    fireEvent.click(screen.getByRole('checkbox', { name: /agree to the Seller Terms/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Submit application' }));
    expect(await screen.findByText(/Remove phone numbers, UPI IDs, links and app names from the legal name/, undefined, { timeout: 5000 })).toBeTruthy();
    const id = await stack.userId('rohan_hw');
    const { rows } = await stack.built.ctx.db.query('SELECT 1 FROM sellers WHERE user_id = $1', [id]);
    expect(rows).toHaveLength(0);
  });

  it('admin: sellers from before round 3 have no legal name and say so', async () => {
    mount([{ path: '/admin', element: <Sellers /> }], '/admin', await stack.tokenFor('boli_admin'));
    fireEvent.click(await screen.findByRole('button', { name: 'Approved' }));
    expect(await screen.findByText('Diecast Dada', { exact: false }, { timeout: 5000 })).toBeTruthy();
    expect(screen.getAllByText('not given').length).toBeGreaterThanOrEqual(2);
    fireEvent.click(screen.getAllByRole('button', { name: 'Manage seller' })[0]);
    const sheet = await screen.findByRole('dialog');
    expect(within(sheet).getByText(/buyers see the store name/)).toBeTruthy();
    expect(within(sheet).getByText('Seller Terms not accepted yet')).toBeTruthy();
  });

  it('a seller profile shows the business block from GET /api/sellers/:id (legacy seller: store name as legal name)', async () => {
    const id = await stack.userId('diecast_dada');
    mount([{ path: '/s/:id', element: <SellerProfile /> }], `/s/${id}`);
    const block = await screen.findByRole('region', { name: 'Seller details' });
    expect(within(block).getByText('Diecast Dada')).toBeTruthy();
    expect(within(block).getByText('Bengaluru, Karnataka 560102')).toBeTruthy();
    expect(within(block).getByText('Not provided')).toBeTruthy();
    expect(text()).not.toContain('9000000001');
  });
});
