# Round 6: show recap and the login security check

Two items left open by the pre-launch work, both needed before the first show.

## 1. Show recap for sellers

The pre-launch audit noted that viewer counts lived only in memory, so audience history is lost unless capture starts
before the first show. This round records it and adds a recap to every ended show.

**What is recorded** (migration `009_round_6.sql`). These are per-show totals only. Nobody's viewing history is stored,
so the privacy policy, the data export and account deletion need no change.

| Column | Meaning |
|---|---|
| `shows.peak_viewers`, `shows.peak_viewers_at` | Most people watching at once while the show was scheduled (its waiting room) or live, as the live counter counts them: one per signed-in person, one per guest connection, never the host. |
| `shows.unique_viewers` | Different people who joined while it was scheduled or live. A guest who reconnects counts again. |
| `lots.viewers_at_close` | People watching when the lot sold or passed. |

How it is recorded (`services/audience.ts`, wired in `realtime/socket.ts` and `app.ts`):

- The socket layer reports each join of a scheduled or live show. Joins of an ended show don't count.
- Numbers are written at most every 3 s per show, with `GREATEST`, so they only rise. A server restart mid-show can
  make them lower than the truth, never higher.
- A show's set of people is kept from its first join (the waiting room) until it ends or is cancelled: every
  `show:status` ended or cancelled event calls `showClosed`, which writes the numbers and forgets who joined. A room
  that stays empty for 48 hours is forgotten anyway, as a safety net. Memory is bounded: at most 50,000 people per show
  and 2,000 shows (the show joined least recently goes first).
- The engine has a new `onEnded` hook, called after every `lot:ended` broadcast. `app.ts` uses it to record
  `viewers_at_close` for sold and passed lots. It runs outside the settlement transaction, so the money path is
  unchanged.
- Graceful shutdown writes the pending numbers before the database closes.

**The recap** (`services/recap.ts`) comes with `GET /api/seller/shows/:id` once the show has ended, as `recap`:

- duration;
- audience: peak with its time, unique viewers, reminders set, new followers during the show;
- lots: listed, offered, sold, not run, items sold, sell-through;
- activity: bids, bidders, chat messages;
- buyers: total, first order on Boli, returning to this store;
- sales: average item price, top item with its bids and viewers at close.

Rules for counting lots:

- Offered means an auction that opened, or a Buy Now listing once the show went live.
- A lot that ran and was cancelled afterwards (an admin stop, or removed after passing) still counts as offered.
- A lot that passed without a sale and was relisted in the same show counts once, through its copy, if the copy ran.
  An original that did sell stays.
- Sold means at least one item in an order that wasn't refunded. Refunded orders are left out everywhere.

**Web:**

- `ShowRecap` appears on the ended show's page, above the money summary, and in the Studio's "Show ended" panel. If
  the Studio's data has no recap yet, it links to the show page instead.
- The run sheet adds "· N watching" to sold and passed lots.

## 2. Login security check (Cloudflare Turnstile)

Closes the last known login gap (pre-launch audit login-2). Someone on many networks could use up a phone's 15 codes
an hour (`OTP_REQUESTS_PER_PHONE_HOUR`) and lock its owner out.

- **Optional.** It is off unless `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY` are both set (`services/captcha.ts`).
  Setting only one is a configuration error.
- **When it's asked for.** A code request needs the check once two other networks asked for a code for the same phone
  in the last hour (`CHALLENGE_AFTER_NETWORKS`). Home Wi-Fi plus mobile data is two networks, so people on their own
  phone normally never see it.
- **Before any quota.** It runs before any limit is recorded, so requests without a valid answer never use up the
  phone's codes and never reach the SMS provider:
  - with no answer: `403 CAPTCHA_REQUIRED` with `siteKey`;
  - with a wrong or used answer: `403 CAPTCHA_FAILED`.
- **Trusted networks.** A network where the phone logged in (a correct code) skips the check for 30 days, so an
  owner whose browser can't run the widget still has a way in from home.
- **Calls to Cloudflare are limited** to 10 checked answers per phone and network, and 300 per network, every 10 minutes.
- **If Cloudflare doesn't answer** (a timeout, a network error, a 5xx, or our own secret refused), the code still goes
  out, but at most 3 times per phone an hour; after that the request gets a 429. Any 4xx answer counts as a failed
  check, since a caller might be able to provoke one. The outage is logged at most every 10 minutes.
- **Cloudflare's test keys** (`1x00…`, `2x00…`, `3x00…`) are a configuration error outside development, and the
  preflight fails a secret that accepts a made-up answer.
- **Page security headers.** The page's CSP allows `https://challenges.cloudflare.com` (script and frame) only while
  the check is on.
- **Web.** The login page shows the widget when the server asks for it, then retries with the token on its own (code
  request or resend). "Get OTP" and "Resend OTP" wait while it shows. A failed answer gets a fresh widget, and a widget
  that can't load offers "Try again".
- **Preflight.** It sends Cloudflare a dummy answer to check the secret: a refused secret is ✗, no answer is ⚠, and
  unset is ⚠ ("No login challenge…").

## Fix review

An independent review of this round found these, all fixed and tested:

- **Unique viewers undercounted.** A show was forgotten 15 minutes after its room emptied, so the recap counted only
  the largest visit, not the waiting room plus the live show. A show is now kept until it ends.
- **Lot counts.**
  - A Buy Now listing withdrawn after some sales and relisted for the rest lost its sales.
  - Refunded sales still counted as sold lots.
  - Lots cancelled after running dropped out of "offered".
- **Fail-open could be provoked.** Any non-2xx answer from Cloudflare let the request through. Now only real outages
  do, and only 3 times per phone an hour.
- **Smaller fixes.**
  - Cloudflare's test keys are refused outside development.
  - The challenge's call limit is per phone and network, so someone on the owner's shared carrier IP can't use it up.
  - Networks where the phone logged in are trusted.
  - The login buttons wait while the check shows.

## Tests

- **Server:** `test/r6-server.test.ts` (17 tests: the migration, the recorder, lot counting, the recap endpoint, audience
  recording in the running app, and the check's configuration, verifier, network tracking, route and CSP).
  `test/golive.test.ts` adds the preflight cases.
- **Web:** `test/r6-web.test.tsx` (10 tests: reading the recap, the recap card, the ended show page, the login check flow
  and the script loader).
