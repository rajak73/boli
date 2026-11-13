# Review round 2: web (W)

Owner: web/** only. Each fix has a regression test; new tests are in `web/test/r2-*.test.ts(x)`.
Baseline before this round: web 335/335 tests, typecheck clean, `npx vite build` OK (HEAD 2e1b1c6).

## Fixed

1. **A second issue could never be raised after a rejected or resolved one** (buyer journey dead end).
   `web/src/pages/OrderDetail.tsx` (actions block): the button was hidden whenever `o.disputeId` was set, but the
   buyer API always returns the *latest* dispute, and the server (MONEY-10) only blocks while an issue is OPEN.
   Now it is hidden only while `disputeStatus === 'open'`, and reads "Report another problem" after a closed one.
   Test: `web/test/r2-pages.test.tsx` › "order detail: disputes (MONEY-10)".
2. **Links taken from query params and server data could leave the site or crash navigation** (client security).
   Each page had its own `startsWith('/') && !startsWith('//')` check, which lets `/\evil.com` through (browsers
   read `\` as `/`): a crafted `/login?next=/\evil.com` made `navigate()` throw a pushState SecurityError (raw
   error toast, or the error screen through `<Navigate>`), and the same link in an `<a href>` opens another
   site. The live `notify` toasts used `n.link` with no check at all.
   New `web/src/lib/links.ts` (`safeInternalPath`: same-origin paths only, rejects `//`, backslashes, control
   characters, parses with `URL`; `safeHref`: also https URLs, never `javascript:`/`data:`/`http:`), used in
   `pages/Login.tsx` (next), `pages/Onboarding.tsx`, `pages/AddressPage.tsx`, `pages/Wallet.tsx` (back),
   `pages/Notifications.tsx`, `lib/auth.tsx` (notify toast actions), and for dispute evidence photo links in
   `pages/OrderDetail.tsx` (`evidenceOf`), `pages/seller/Fulfilment.tsx` and `pages/admin/Disputes.tsx`.
   Tests: `web/test/r2-units.test.ts` › "safe links from untrusted input"; `web/test/r2-pages.test.tsx` ›
   "links from outside the code stay on Boli" (login redirect, notify toast).
3. **No 404 page: unknown URLs silently jumped to Home** (polish). `web/src/App.tsx`: the catch-all
   `<Navigate to="/">` is replaced by `web/src/pages/NotFound.tsx` ("This page doesn’t exist" with a "Go to
   live shows" button), inside the tab layout so the bottom navigation stays.
   Test: `web/test/r2-pages.test.tsx` › "404 page and page titles" › unknown URL.
4. **Every screen had the same browser-tab / app-switcher title** (polish). New `web/src/lib/title.ts`
   (`usePageTitle`, "My orders · Boli", default restored on unmount). `TopBar` (`components/ui.tsx`) sets it from
   its text title (new optional `pageTitle` override), and pages without a TopBar set their own: Home (default),
   Search, Me, Login, Onboarding, the live room ("🔴 Live: <show>"), Studio ("Studio: <show>"), Packing slips;
   the show preview uses the show title, the seller dashboard "Seller dashboard", the admin console "Admin".
   Test: `web/test/r2-pages.test.tsx` › "each page names the browser tab".
5. **Show times followed the phone's time zone, not IST** (polish/correctness). `web/src/lib/format.ts` `when()`
   formatted with the device zone and computed Today/Tomorrow from the device's calendar, so a seller or NRI
   buyer on a non-IST phone saw a 9 pm IST show as "Tomorrow 10:30 am". It now always formats in
   `Asia/Kolkata` and compares IST calendar days, adds an "IST" label only when the phone isn't on +5:30, and
   returns "" instead of "Invalid Date" for a missing date. New `dateTimeIst()` is used for the packing-slip
   "printed at" stamp (`pages/seller/PackingSlips.tsx`).
   Test: `web/test/r2-units.test.ts` › "dates are India time on every phone".
6. **Every reactions batch re-rendered the whole live room** (performance). `web/src/lib/useLiveShow.ts` kept
   the latest batch in React state, so in a busy show the room (lot card, chat, bid bar, every sheet) re-rendered
   every 500 ms just to float emoji. Batches now go to listeners (`live.onReactions(fn)`, stable), and
   `web/src/components/live/Reactions.tsx` `LiveReactions` is `memo`ised and subscribes itself; only the float
   layer renders. `LiveRoom.tsx` passes `subscribe={live.onReactions}`.
   Test: `web/test/x3-use-live-show.test.tsx` › "reactions: batches…" now asserts the hook's host does not
   re-render on a batch (intentional API change from `live.reactions`); the full-stack float test in
   `x3-live-room.test.tsx` still passes unchanged.
7. **The Me push toggle went stale, and the iPhone tip showed on every browser** (PWA + push).
   `web/src/components/PushPrompt.tsx` `PushToggle` read the permission once on mount: someone who unblocked
   notifications in site settings and came back still saw "Blocked" until a reload. It now re-reads the state on
   `visibilitychange`/`focus` (ignored while a toggle is in flight). The "unsupported" hint is now specific
   (`unsupportedHint`, with `isIos()`/`isStandalone()` in `lib/push.ts`): iOS Safari → "Share › Add to Home Screen,
   then open Boli from there"; an installed app on old iOS → "Update to iOS 16.4"; other browsers → "open in
   Chrome, Edge or Firefox" (previously everyone got the iPhone advice).
   Tests: `web/test/r2-pages.test.tsx` › "Me push toggle follows the real permission (G)".
8. **Installed iPhone app: headers sat under the status bar/notch; many icon buttons were 24–40 px** (mobile + a11y).
   `index.html` uses `viewport-fit=cover` with a translucent status bar, so in the Home Screen app (the only place
   iOS allows push) the sticky `TopBar` (back button), the Home header, the Search/Me/Onboarding tops and the
   Studio top bar were drawn under the clock/notch. Fixed with safe-area padding: `components/ui.tsx` TopBar
   (`safe-top` + inner 56 px row), `pages/Home.tsx`, `pages/Search.tsx`, `pages/Me.tsx`, `pages/Onboarding.tsx`,
   `pages/seller/Studio.tsx` (top bar, and the stats/reconnect rows below it); the tab layout's bottom padding
   (`App.tsx`) now includes the home-indicator inset so the last row isn't hidden behind the tab bar.
   Touch targets: new `.tap-44` utility (`index.css`, a centred 44×44 hit area that keeps the visual size) on the
   live-room Back / Follow / ⋯ / Share buttons and the "+ Max bid" chip (`components/live/LiveRoom.tsx`,
   `ShareButton`), the TopBar back button, Save (bookmark) buttons, the Up next save, toast action buttons, the
   push switch, Me's unsave button and the dispute photo remove button (24 → 28 px + hit area); the reaction tray
   and Studio "edit" buttons are now 44 px.
   `ShareButton` adds `relative` only when the caller hasn't positioned it (show cards place it `absolute`).
   Test: `web/test/r2-pages.test.tsx` › "mobile chrome: safe areas and touch targets" (classes + the CSS rule;
   jsdom can't measure layout; plus the absolutely placed ShareButton keeps no competing `relative`).
9. **Withdrawal refused for cooling top-ups left the buyer guessing the amount** (server error the UI ignored).
   `web/src/pages/Wallet.tsx` `WithdrawSheet`: the sheet offered the whole available balance and "Max" filled it,
   but top-ups from the last 7 days can't be withdrawn yet. The server's TOPUP_COOLING / INSUFFICIENT_FUNDS
   refusal carries `withdrawable`; the sheet now keeps it, pre-fills that amount, caps "Max" and the validation
   message ("You can withdraw up to ₹1,500 right now"), and the intro line, so the second try goes through.
   (`web/test/w3-kit.tsx` `Fail` gained optional extra fields, like the server's HttpError extras.)
   Test: `web/test/r2-pages.test.tsx` › "withdrawals: cooling top-ups (TOPUP_COOLING)".
10. **Server validation errors reached people as developer text** ("address.pincode: Pincode must be 6 digits",
    "startPricePaise: Required"). `web/src/lib/api.ts`: new `validationMessage()` is applied to every `VALIDATION`
    response when the `ApiError` is built, so every toast and inline error (including the many seller/admin
    screens that show `e.message`) gets plain words: the sentence alone when the server wrote one, otherwise a
    readable field name ("Start price is required", "Please check the UPI ID").
    Test: `web/test/r2-units.test.ts` › "server validation errors in plain words".
11. **A crash in any one screen took down the whole app, with only a full reload as the way out** (polish).
    `web/src/App.tsx`: every page now sits under a pathless route with `errorElement: <AppError page />`, inside
    the providers, so the session, toasts, push prompt and live socket survive. `web/src/components/AppError.tsx`
    gained the `page` mode with a "Try again" that re-navigates to the same URL (clears the router error and
    re-mounts the screen, query and state kept), plus Reload and Go home; a stale-chunk error still asks for a
    reload. The root boundary stays as the last resort for provider failures.
    Tests: `web/test/r2-pages.test.tsx` › "page error boundary"; the existing root-screen tests in
    `web/test/ui.test.tsx` still pass.
12. **Every bid tick re-rendered the LiveKit video player and the chat list** (performance). The live room
    re-renders on each `lot:bid`, chat line and viewer count; `LazyVideoStage` (wrapping the 400-line LiveKit
    `VideoStage`) and `ChatFeed` (up to 40 rows) re-rendered with it although their props hadn't changed. Both are
    now `memo`ised: `web/src/components/LazyVideoStage.tsx`, `web/src/components/live/ChatFeed.tsx`.
    Test: `web/test/r2-live-perf.test.tsx` (VideoStage mocked with a render counter: two parent re-renders with
    the same props → 0 extra player renders).
13. **Double alerts while using the app** (push polish). A buyer watching the live room who won an item got the
    "You won!" overlay *and* an OS notification; "shipped" and "live now" likewise doubled the in-app toast.
    `web/public/sw.js`: for push kinds the app announces itself (`won`, `shipped`, `show_live`, from the server's
    `kind` field) the worker skips `showNotification` when a Boli window is focused and visible (allowed by
    Chrome's userVisibleOnly rule). Outbid (sent only when the socket is down) and the 15-minute
    `show_starting` reminder (no in-app twin) always show.
    Test: `web/test/r2-units.test.ts` › "service worker: no double alert while Boli is on screen"; the existing
    sw tests in `wave2-x4-units.test.ts` still pass.
14. **Pre-show max bid: NO_ADDRESS / NOT_ADULT were dead ends** (buyer journey, error codes shown raw).
    `web/src/components/live/ShowPreview.tsx` `autoBidError`: on a scheduled show, a buyer without a delivery
    address or 18+ confirmation who set a max bid only got the server's sentence in a red toast, with no way to fix
    it from there. Now the sheet closes and the toast offers "Add address" (`/me/address?next=/show/<id>`) or
    "Confirm 18+" (`/onboarding?next=/show/<id>`), both of which return to the show. (The live room already
    handles these in BidReadySheet.) The preview's Follow button also got the 44 px touch area.
    Tests: `web/test/r2-pages.test.tsx` › "show preview: a max bid that needs a profile step leads to it".
15. **iPhone Safari users were never told how to get show alerts** (PWA + push, the iOS case). iOS only allows
    web push for an app added to the Home Screen; in Safari `pushOffer()` returned null, so after "Remind me" or
    "Follow" nothing happened and the feature was invisible. New `iosInstallOffer()` in `web/src/lib/push.ts`
    (iOS, not standalone, no Push API, server has push, not opted out or snoozed), and the pre-permission sheet in
    `web/src/components/PushPrompt.tsx` has an `ios` mode: the same headline, then "Share › Add to Home Screen ›
    open Boli from there and turn on notifications in Me", with "Got it" (snoozes like "Not now", so it isn't
    repeated on every reminder). Still never on first load; desktop browsers without push still get nothing.
    Tests: `web/test/r2-pages.test.tsx` › "iPhone Safari: \"Add to Home Screen first\" (G)".
16. **One long chat "word" broke the chat box** (mobile, 360 px). Chat rows had no overflow-wrap, so a 200-character
    message with no spaces (spam, a long link) scrolled the chat sideways over the video and was cut off.
    `web/src/components/live/ChatFeed.tsx` (rows `[overflow-wrap:anywhere]`, box `overflow-x-hidden`), the pinned
    message in `components/live/LiveRoom.tsx`, and the Studio overlay/panel in `components/seller/StudioChat.tsx`.
    Test: `web/test/r2-pages.test.tsx` › "chat: a 200-character word wraps…".
17. **The Notifications page went stale while open** (stale state from live events). A notification arriving while
    the page was on screen bumped the unread badge and showed a toast, but never appeared in the list, and the
    badge kept counting while the person was looking at it. `web/src/pages/Notifications.tsx` now listens for the
    live `notify` event and re-fetches (one re-fetch per burst, 300 ms), which also marks the new one read.
    Test: `web/test/r2-pages.test.tsx` › "notifications page stays current".
18. **Two live-room refusals reached buyers in developer wording** (error codes the UI ignored).
    `web/src/components/live/LiveRoom.tsx` `handleError` fell through to the server text for `STATE_CHANGED`
    ("…Refresh and try again", though nothing on screen refreshes) and `NOT_JOINED`/`LEFT` ("Join the show first",
    which a viewer never does by hand). STATE_CHANGED now says "This item just changed. Check it and try again." and
    re-fetches the show itself; NOT_JOINED/LEFT say "Reconnecting to the show… try again in a moment." (the room
    re-joins on reconnect).
    Tests: `web/test/r2-live-room.test.tsx` (real ShowPage + LiveRoom against a scripted socket).

## Found but not fixed

- **Toast announcements can double up in some screen readers.** The toast stack is an `aria-live="polite"` region
  and error toasts are also `role="alert"`, so NVDA/JAWS may read an error twice. The robust fix (a persistent
  sr-only polite + assertive pair) adds an always-present `role="alert"` to every screen and would change
  `getByRole('alert')` across the app and its tests; left for a dedicated a11y pass.
- **Action toasts auto-dismiss after 5 s even while focused** (WCAG 2.2.1). A small follow-up: pause the timer on
  focus/hover of the toast.
- **"Contact support@boli"** on the suspended-seller card (`pages/seller/Dashboard.tsx`) is not a real address.
  It needs a product decision on the support channel; I didn't invent one (see cross-owner request 4).
- **Scheduling inputs use the phone's time zone.** The seller "Start time" `datetime-local` fields take local time,
  while every displayed time is now IST (labelled "IST" when the phone isn't on +5:30). Fine for launch; an
  IST-explicit picker would remove the mismatch for sellers abroad.
- **Bundle size.** The main chunk is 443 kB (134 kB gzip): all buyer pages plus the live room. Seller/admin screens
  and the LiveKit `VideoStage` (541 kB, the only size warning) are already lazy. Splitting Wallet/OrderDetail etc.
  is possible but buys little, because buyers need the live room fast anyway.
- **Reduced motion hides reactions entirely.** The global `prefers-reduced-motion` rule collapses the float
  animation, so those viewers get no reaction feedback; a static counter would be a nicer alternative.
- **Field errors live inside `<label>`** (`components/ui.tsx` `Field`), so they are read as part of the field name
  rather than via `aria-describedby`. It works, but it's verbose.
- **Full-suite timing sensitivity.** While the server owner runs its own suite in parallel, two full-stack tests
  (`live-room.test.tsx` Buy Now / outbid, `wave2-x4-studio.test.tsx` auto-advance) once timed out on 1 s `findBy`
  waits; both pass in isolation and in the final run below. Not caused by this round's changes.

## CROSS-OWNER REQUESTS (server)

1. **Keep `kind` in push payloads** (`server/src/services/push.ts` `buildPayload`): `web/public/sw.js` now uses it to
   skip duplicate OS alerts for `won` / `shipped` / `show_live` while a Boli tab is focused. New push kinds that the
   app also shows in-app should be added to `IN_APP_KINDS` in sw.js.
2. **Validation messages as sentences.** The web now strips zod paths and names fields ("Start price is required"),
   but zod's default messages ("String must contain at least 3 character(s)") still read as jargon. Please give the
   remaining `.min()/.max()/.regex()` rules custom messages.
3. **`/api/wallet` could return `withdrawablePaise` (+ `coolingPaise`, `nextReleaseAt`)**, so the Withdraw sheet can
   show the right maximum before the first refusal. The web already uses these fields from a TOPUP_COOLING refusal.
4. **A support contact** (e.g. `SUPPORT_EMAIL` / WhatsApp number in config, exposed in `/api/seller/me` or a public
   config endpoint) so the suspended-seller card and dispute screens can link to a real channel.
5. **Wording of `STATE_CHANGED` and `NOT_JOINED`**: the live room now maps both to buyer copy. If the server changes
   their text, use "This item just changed. Check it and try again." and avoid "Join the show first".
6. **The 15-minute "show starting" reminder is push-only.** People who use the app without push never see it;
   consider also writing an in-app notification row (sw.js always shows this push, since it has no in-app twin).

## Final results (web/, 2026-11-13)

- `npx vitest run`: **24 files, 369/369 tests pass** (baseline 335; +34 new: `r2-pages.test.tsx` 19,
  `r2-units.test.ts` 11 incl. sw.js and IST, `r2-live-room.test.tsx` 2, `r2-live-perf.test.tsx` 2, and the
  reactions test in `x3-use-live-show.test.tsx` updated for the subscription API).
- `npx tsc --noEmit -p .`: clean.
- `npx vite build`: OK. Only warning, unchanged from before: the lazy LiveKit `VideoStage` chunk (541 kB).
- Files touched: web/** only (37 modified, plus new `src/lib/links.ts`, `src/lib/title.ts`, `src/pages/NotFound.tsx`
  and the four `test/r2-*` files). No git commit/push/stash.
