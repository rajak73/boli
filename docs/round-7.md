# Round 7: Growth tab for the founder

Once shows start, the founder needs the weekly numbers that say whether Boli is growing. Getting them used to take SQL.
This round adds them to the admin console. Read-only: nothing here writes or moves money.

## Server

`GET /api/admin/growth?weeks=8` is for admins only. It takes 1 to 26 weeks (8 by default) and lives in
`services/growth.ts`.

**Weeks.** A week runs Monday 00:00 to Sunday 23:59 in IST (`istWeekStart`). Weeks come newest first, and the current
one is marked `partial`.

**Per week:**

| Number | How it's counted |
|---|---|
| Signups | Accounts created that week. |
| Buyers | People with an order that week. |
| First-time buyers | Buyers whose first order on Boli was that week. |
| Repeat buyers | Buyers who had ordered before that week. |
| Orders, GMV | GMV is order totals net of refunds. |
| Shows | Shows that went live that week and have ended. |
| Average peak viewers | Average of those shows' peak viewers (from round 6). |
| Sell-through | Lots offered and sold in those shows, with the same rules as each show's recap (`classifyLots`). |
| New sellers | Sellers approved that week. |

Refunded orders are left out everywhere.

**All time:** the repeat rate, which is buyers with two or more orders out of all buyers.

**Last 30 days:** the top 10 sellers by GMV, with their orders, ended shows and average peak viewers.

## Web

The admin console has a new **Growth** tab with:

- the last full week against the week before (GMV, orders, buyers, signups, with the change);
- a table, week by week, for 8, 12 or 26 weeks;
- the repeat rate;
- the top sellers.

The current week is labelled "so far" and is never used in the comparison.

The seller dashboard's past shows now show each ended show's peak viewers.

## Tests

- **Server:** `test/r7-server.test.ts` covers IST week edges, every weekly number against fixed data with refunds and
  repeat buyers, the 30-day window, and admin-only access with the weeks parameter.
- **Web:** `test/r7-web.test.tsx` covers the helpers, the tab (tiles, rows, repeat rate, top sellers, the weeks switch,
  day one, retry) and peak viewers on the seller dashboard.
