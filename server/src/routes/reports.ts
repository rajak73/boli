// "Report this show" from the live room (wave 2 F). Admins review reports in the admin Reports tab
// (routes/admin.ts lists them and marks them reviewed, audited).
import { Router } from 'express';
import { z } from 'zod';
import type { Ctx } from '../context.ts';
import { authMiddleware } from '../lib/auth.ts';
import { tooMany } from '../lib/ratelimit.ts';
import { badRequest, isUuid, notFound, uid } from '../lib/util.ts';
import { createAdminAlert, pushNotifications } from '../services/notifications.ts';

export const REPORT_REASONS = ['fake_bidding', 'counterfeit', 'abuse', 'misleading', 'other'] as const;
export type ReportReason = (typeof REPORT_REASONS)[number];

/** Reports one account may file per rolling hour. */
export const REPORTS_PER_HOUR = 5;
/** Distinct viewers reporting the same show before every admin gets an ops alert (once per show). */
export const REPORT_ALERT_THRESHOLD = 3;

const REASON_LABELS: Record<ReportReason, string> = {
  fake_bidding: 'fake bidding',
  counterfeit: 'counterfeit items',
  abuse: 'abuse',
  misleading: 'misleading listings',
  other: 'something else',
};

export const reportSchema = z
  .object({
    reason: z.enum(REPORT_REASONS, { message: 'Pick a reason' }),
    details: z.string().trim().max(1000, 'Keep it under 1,000 characters').optional().default(''),
  })
  .refine((r) => r.reason !== 'other' || r.details.length >= 5, {
    message: 'Tell us a little about what’s wrong',
    path: ['details'],
  });

export function reportRoutes(ctx: Ctx) {
  const r = Router();
  const auth = authMiddleware(ctx);

  r.post('/shows/:id/report', auth.required, async (req, res) => {
    const showId = String(req.params.id);
    if (!isUuid(showId)) throw notFound('Show');
    const body = reportSchema.parse(req.body ?? {});
    const userId = req.user!.id;

    const out = await ctx.db.tx(async (q) => {
      // Serialise one user's reports (the hourly limit can't be raced past with parallel requests).
      await q.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [userId]);
      const { rows: shows } = await q.query<{ seller_id: string; title: string }>('SELECT seller_id, title FROM shows WHERE id = $1', [showId]);
      const show = shows[0];
      if (!show) throw notFound('Show');
      if (show.seller_id === userId) throw badRequest('OWN_SHOW', 'You can’t report your own show');

      // The same open report again (a double tap, or a second try after a lost answer): answer with it.
      const { rows: dup } = await q.query<{ id: string }>(
        `SELECT id FROM reports WHERE show_id = $1 AND reporter_id = $2 AND reason = $3 AND status = 'open' LIMIT 1`,
        [showId, userId, body.reason],
      );
      if (dup[0]) {
        if (body.details) {
          await q.query(`UPDATE reports SET details = $2 WHERE id = $1 AND details = ''`, [dup[0].id, body.details]);
        }
        return { id: dup[0].id, duplicate: true, alerts: [] };
      }

      const { rows: recent } = await q.query<{ n: number; oldest: Date | string | null }>(
        `SELECT COUNT(*)::int AS n, MIN(created_at) AS oldest FROM reports
         WHERE reporter_id = $1 AND created_at > now() - interval '1 hour'`,
        [userId],
      );
      if (recent[0].n >= REPORTS_PER_HOUR) {
        const oldest = recent[0].oldest ? new Date(recent[0].oldest).getTime() : Date.now();
        throw tooMany(Math.max(1_000, oldest + 3_600_000 - Date.now()), 'You’ve sent a lot of reports. Please try again in a while.');
      }

      const id = uid();
      await q.query('INSERT INTO reports (id, show_id, reporter_id, reason, details) VALUES ($1,$2,$3,$4,$5)', [
        id, showId, userId, body.reason, body.details,
      ]);
      // Several different viewers reporting one show is worth an admin's attention right away (once per show).
      const { rows: distinct } = await q.query<{ n: number }>(
        `SELECT COUNT(DISTINCT reporter_id)::int AS n FROM reports WHERE show_id = $1 AND status = 'open'`,
        [showId],
      );
      const alerts =
        distinct[0].n === REPORT_ALERT_THRESHOLD
          ? await createAdminAlert(q, {
              title: `Show reported by ${REPORT_ALERT_THRESHOLD} viewers`,
              body: `"${show.title}": latest report for ${REASON_LABELS[body.reason]}. Review it in Admin › Reports.`,
              link: '/admin',
            })
          : [];
      return { id, duplicate: false, alerts };
    });
    // After COMMIT: nobody hears about a report that rolled back.
    pushNotifications(ctx.emit, out.alerts);
    res.status(out.duplicate ? 200 : 201).json({ ok: true, id: out.id, duplicate: out.duplicate });
  });

  return r;
}
