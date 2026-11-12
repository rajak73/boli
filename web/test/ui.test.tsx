// Shared web primitives (spec 1.10) and buyer components, rendered without a backend.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useEffect, useState, type ReactNode } from 'react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppError, isChunkLoadError } from '../src/components/AppError';
import { AddressForm } from '../src/components/AddressForm';
import { ShowCard, type ShowCardData } from '../src/components/ShowCard';
import { ToastProvider, useToast } from '../src/components/toast';
import { ConfirmSheet, ErrorState, OfflineBanner, ShareButton, Sheet } from '../src/components/ui';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  document.body.style.overflow = '';
});

/** Renders inside a memory router (Link/useNavigate need one). */
function renderInRouter(ui: ReactNode, path = '/') {
  const router = createMemoryRouter(
    [
      { path: '/', element: ui },
      { path: '/show/:id', element: <div>show page</div> },
      { path: '/elsewhere', element: <div>elsewhere</div> },
    ],
    { initialEntries: [path] },
  );
  render(<RouterProvider router={router} />);
  return router;
}

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
};

describe('Sheet / ConfirmSheet', () => {
  it('is an accessible modal dialog named by its title', () => {
    render(
      <Sheet open onClose={() => undefined} title="Report a problem">
        <button>inside</button>
      </Sheet>,
    );
    const dialog = screen.getByRole('dialog', { name: 'Report a problem' });
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(document.activeElement).toBe(dialog); // focus moves into the dialog (not an input: no keyboard pop-up)
    expect(document.body.style.overflow).toBe('hidden');
  });

  it('Escape closes only the top sheet, and focus returns to the opener', () => {
    function Harness() {
      const [outer, setOuter] = useState(false);
      const [inner, setInner] = useState(false);
      return (
        <>
          <button onClick={() => setOuter(true)}>open outer</button>
          <Sheet open={outer} onClose={() => setOuter(false)} title="Outer">
            <button onClick={() => setInner(true)}>open inner</button>
          </Sheet>
          <ConfirmSheet open={inner} title="Inner" confirmLabel="OK" onConfirm={() => undefined} onClose={() => setInner(false)} />
        </>
      );
    }
    render(<Harness />);
    const opener = screen.getByText('open outer');
    opener.focus();
    fireEvent.click(opener);
    fireEvent.click(screen.getByText('open inner'));
    expect(screen.getByRole('dialog', { name: 'Inner' })).toBeTruthy();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'Inner' })).toBeNull();
    expect(screen.getByRole('dialog', { name: 'Outer' })).toBeTruthy();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(opener);
    expect(document.body.style.overflow).toBe('');
  });

  it('confirm runs once per tap burst and blocks closing while the action runs', async () => {
    const d = deferred();
    const onConfirm = vi.fn(() => d.promise);
    const onClose = vi.fn();
    render(<ConfirmSheet open title="Pay ₹428?" body="From your wallet" confirmLabel="Pay ₹428" tone="primary" onConfirm={onConfirm} onClose={onClose} />);
    const pay = screen.getByRole('button', { name: 'Pay ₹428' });
    fireEvent.click(pay);
    fireEvent.click(pay);
    fireEvent.click(pay);
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('dialog').querySelector('[aria-busy="true"]')).toBeTruthy();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => d.resolve());
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('ErrorState and OfflineBanner', () => {
  it('ErrorState shows the error and retries', async () => {
    const d = deferred();
    const onRetry = vi.fn(() => d.promise);
    render(<ErrorState title="Couldn’t load your orders" error={Object.assign(new Error('x'), {})} onRetry={onRetry} />);
    expect(screen.getByRole('alert').textContent).toContain('Couldn’t load your orders');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    fireEvent.click(screen.getByRole('alert').querySelector('button')!);
    expect(onRetry).toHaveBeenCalledTimes(1);
    await act(async () => d.resolve());
  });

  it('OfflineBanner follows the online/offline events', () => {
    const onLine = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
    render(<OfflineBanner />);
    expect(screen.queryByText(/You’re offline/)).toBeNull();
    onLine.mockReturnValue(false);
    act(() => void window.dispatchEvent(new Event('offline')));
    expect(screen.getByText(/You’re offline/)).toBeTruthy();
    onLine.mockReturnValue(true);
    act(() => void window.dispatchEvent(new Event('online')));
    expect(screen.queryByText(/You’re offline/)).toBeNull();
  });
});

describe('ShareButton', () => {
  it('uses the native share sheet with an absolute link', async () => {
    const share = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'share', { value: share, configurable: true });
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    try {
      render(<ShareButton title="Treasure Hunt Tuesday" text="Join the show" url="/show/abc" label="Share show" />);
      fireEvent.click(screen.getByRole('button', { name: 'Share show' }));
      await waitFor(() => expect(share).toHaveBeenCalledTimes(1));
      expect(share.mock.calls[0][0]).toEqual({ title: 'Treasure Hunt Tuesday', text: 'Join the show', url: `${window.location.origin}/show/abc` });
      expect(open).not.toHaveBeenCalled();
    } finally {
      delete (navigator as any).share;
    }
  });

  it('does nothing more when the person closes the share sheet', async () => {
    const share = vi.fn().mockRejectedValue(Object.assign(new Error('cancel'), { name: 'AbortError' }));
    Object.defineProperty(navigator, 'share', { value: share, configurable: true });
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    try {
      render(<ShareButton title="T" url="/s/1" label="Share store" />);
      fireEvent.click(screen.getByRole('button', { name: 'Share store' }));
      await waitFor(() => expect(share).toHaveBeenCalled());
      await new Promise((r) => setTimeout(r, 0));
      expect(open).not.toHaveBeenCalled();
    } finally {
      delete (navigator as any).share;
    }
  });

  it('falls back to a WhatsApp link with the text and URL', async () => {
    expect((navigator as any).share).toBeUndefined();
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    render(<ShareButton title="Card Wali" text="Follow Card Wali on Boli" url="/s/xyz" label="Share store" />);
    fireEvent.click(screen.getByRole('button', { name: 'Share store' }));
    await waitFor(() => expect(open).toHaveBeenCalledTimes(1));
    const [href, target] = open.mock.calls[0] as [string, string];
    expect(href.startsWith('https://wa.me/?text=')).toBe(true);
    expect(decodeURIComponent(href.split('text=')[1])).toBe(`Follow Card Wali on Boli\n${window.location.origin}/s/xyz`);
    expect(target).toBe('_blank');
  });
});

describe('toast actions', () => {
  it('can run a callback instead of navigating, and dismisses itself', () => {
    const onClick = vi.fn();
    function Pusher() {
      const toast = useToast();
      useEffect(() => toast({ text: 'Not enough money', tone: 'bad', action: { label: 'Add money', onClick } }), [toast]);
      return null;
    }
    const router = renderInRouter(
      <ToastProvider>
        <Pusher />
      </ToastProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Add money' }));
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(router.state.location.pathname).toBe('/');
    expect(screen.queryByText('Not enough money')).toBeNull();
  });
});

const card = (over: Partial<ShowCardData> = {}): ShowCardData => ({
  id: 'show-1',
  title: 'Treasure Hunt Tuesday',
  category: 'diecast',
  thumbnailUrl: null,
  scheduledAt: new Date(Date.now() + 3_600_000 * 30).toISOString(),
  status: 'scheduled',
  storeName: 'Diecast Dada',
  sellerId: 'seller-1',
  ratingSum: 9,
  ratingCount: 2,
  lotCount: 6,
  minPricePaise: 100,
  viewers: 0,
  ...over,
});

describe('ShowCard', () => {
  it('never says "From ₹0" and pluralises items', () => {
    renderInRouter(<ShowCard s={card({ minPricePaise: 0 })} wide />);
    expect(screen.queryByText(/From ₹0/)).toBeNull();
    expect(screen.getByText('6 items')).toBeTruthy();
    cleanup();
    renderInRouter(<ShowCard s={card({ minPricePaise: 100, lotCount: 1 })} />);
    expect(screen.getByText('From ₹1 · 1 item')).toBeTruthy();
    cleanup();
    renderInRouter(<ShowCard s={card({ lotCount: 0, minPricePaise: null })} />);
    expect(screen.queryByText(/item/)).toBeNull();
  });

  it('is portrait on small phones and has a share button outside the link', () => {
    vi.spyOn(window, 'open').mockReturnValue(null);
    const router = renderInRouter(<ShowCard s={card({ status: 'live', viewers: 12 })} wide />);
    const link = screen.getByRole('link');
    expect(link.querySelector('.aspect-\\[4\\/5\\]')).toBeTruthy();
    const share = screen.getByRole('button', { name: 'Share Treasure Hunt Tuesday' });
    expect(share.closest('a')).toBeNull();
    fireEvent.click(share);
    expect(router.state.location.pathname).toBe('/');
    expect(screen.getByText('👁 12')).toBeTruthy();
  });

  it('says "Starting soon" once the scheduled time has passed', () => {
    renderInRouter(<ShowCard s={card({ scheduledAt: new Date(Date.now() - 600_000).toISOString() })} />);
    expect(screen.getByText('Starting soon')).toBeTruthy();
  });
});

describe('AddressForm', () => {
  it('explains what is wrong instead of silently disabling Save', () => {
    const onSubmit = vi.fn();
    render(<AddressForm onSubmit={onSubmit} />);
    fireEvent.change(screen.getByLabelText('Pincode'), { target: { value: '41100' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save address' }));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByText('Enter a 6-digit pincode')).toBeTruthy();
    expect(screen.getByText('Enter the receiver’s full name')).toBeTruthy();
    expect(screen.getByText('Please fix the highlighted fields.')).toBeTruthy();
  });

  it('normalises a pasted +91 number and submits trimmed values', () => {
    const onSubmit = vi.fn();
    render(<AddressForm onSubmit={onSubmit} initial={{ name: 'Rohan', phone: '', line1: '', line2: '', city: '', state: 'MH', pincode: '' }} />);
    fireEvent.change(screen.getByLabelText('Full name'), { target: { value: '  Rohan Iyer ' } });
    fireEvent.change(screen.getByLabelText('Phone'), { target: { value: '+91 98765 43210' } });
    expect((screen.getByLabelText('Phone') as HTMLInputElement).value).toBe('9876543210');
    fireEvent.change(screen.getByLabelText('House / flat, street'), { target: { value: '12, 4th Cross' } });
    fireEvent.change(screen.getByLabelText('City'), { target: { value: 'Pune' } });
    fireEvent.change(screen.getByLabelText('Pincode'), { target: { value: '411 001' } });
    // An old saved value outside the list stays selected.
    expect((screen.getByLabelText('State') as HTMLSelectElement).value).toBe('MH');
    fireEvent.click(screen.getByRole('button', { name: 'Save address' }));
    expect(onSubmit).toHaveBeenCalledWith({ name: 'Rohan Iyer', phone: '9876543210', line1: '12, 4th Cross', line2: '', city: 'Pune', state: 'MH', pincode: '411001' });
  });
});

describe('root error screen', () => {
  function Boom({ error }: { error: Error }): never {
    throw error;
  }
  const renderError = (error: Error) => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const router = createMemoryRouter([{ path: '/', element: <Boom error={error} />, errorElement: <AppError /> }]);
    render(<RouterProvider router={router} />);
  };

  it('offers a reload when a lazy chunk from an old build is gone', () => {
    const e = new TypeError('Failed to fetch dynamically imported module: https://boli.in/assets/Studio-abc123.js');
    expect(isChunkLoadError(e)).toBe(true);
    renderError(e);
    expect(screen.getByText('A new version of Boli is available')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Tap to reload' })).toBeTruthy();
  });

  it('shows a friendly message for other crashes', () => {
    expect(isChunkLoadError(new Error('x is undefined'))).toBe(false);
    renderError(new Error('x is undefined'));
    expect(screen.getByText('Something went wrong')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Reload' })).toBeTruthy();
  });
});
