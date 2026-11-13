# Round 5: review of round-4 code + last leftovers

Baseline: HEAD cb3fccc (round 4). Server 297 tests (2 Postgres-only skips), web 497, typecheck and build green.
Background: `docs/round-4.md` and `docs/round-4-{server,web}.md` (incl. "found, not fixed" and CROSS-OWNER lists).
This round is deliberately small. If the review finds nothing real, say so plainly; don't invent work.

## Part A: fresh-eyes review of round-4 code (`git diff 5728795 cb3fccc -- <your side>`)
Read it as a hostile tester and fix real bugs, each with a failing test first.
- **Server:** `services/policy.ts`, `services/risk.ts`, migration 006, the socket re-validation
  (`realtime/socket.ts`), address masking, the 404 changes, `PATCH /api/seller/me` legalName, the export lock.
- **Web:** `components/seller/LegalName.tsx`, the rules plumbing (`lib/platform.ts`, `pages/legal/rules.ts`), the
  socket-401 handling (`lib/useLiveShow.ts`, `lib/socket.ts`, `lib/auth.tsx`), the suspended-account sheet, receipt
  links, masked-address rendering, the lazy routes (no flash of the wrong screen, chunk-load failure handled).

## Part B: leftovers (shared contract)
1. **Unique document numbers.** Receipt numbers (first 8 hex characters of the order id) and statement numbers
   (first 6 of the seller id) can collide. Migration `007_round_5.sql` adds:
   - `orders.receipt_no BIGINT UNIQUE`, filled from a sequence at order creation and backfilled for existing
     orders in `created_at, id` order;
   - `sellers.seller_no BIGINT UNIQUE`, the same, backfilled in `created_at, user_id` order.

   The new formats:
   - `receiptNumber` = `"BOLI-R-" + receipt_no zero-padded to 6 digits` (more digits once past 999999);
   - `statementNumber` = `"BOLI-S-<YYYYMM>-" + seller_no zero-padded to 5`.

   Same JSON keys, so the web change is display-only. It must work on PGlite and Postgres 16.
2. **Legal names in Indian scripts.** The legal-name pattern accepts ZWJ/ZWNJ (U+200D, U+200C), which Indian
   keyboards insert. This applies to the server's apply and PATCH, and is mirrored in the web's client-side check.
3. **Admin deleted marker.** The admin users and sellers lists return `deletedAt` (ISO or null). The web uses it
   instead of sniffing the `deleted:` phone, keeping the sniff only as a fallback.
4. **More limits in `platform.rules`.** Add `exportsPerDay` and `addressPhoneChangesPerDay` (integers, from the
   constants the code enforces). The Privacy Policy reads them, falling back to 3 and 5.
5. **Socket rate-limit penalty.** After the MAX_RATE_STRIKES disconnect, the server refuses that user's or IP's
   reconnects for the penalty period with a clear `RATE_LIMITED` connect error. The web shows "Too many
   requests. Reconnecting in N s" and waits that long instead of its 5 s retry.
6. **Seller apply vs account deletion.** Seller apply takes the user row lock, so a deletion racing an
   application can't leave a pending seller row for a deleted user.
7. **Web polish (from R4w's nits):**
   - links that open a new tab announce it ("opens in a new tab", visually hidden);
   - the Delete-account sheet resets its state when reopened;
   - toasts removed while paused clean up their timers.

## Ground rules
As in rounds 3–4:
- Own your side; items 1–5 are the contract.
- A failing test first for every fix.
- No ctx.db inside a db.tx callback; notifications after COMMIT; integer paise; SQL for PGlite and Postgres 16.
- No git commit/push/stash/checkout.
- Append each finished item to `docs/round-5-<owner>.md` as you go (sessions restart and usage limits hit
  without warning).
- Final message = the report: done, found and fixed in review, skipped (why), tests and results, CROSS-OWNER
  REQUESTS.
