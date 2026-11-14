// Audience numbers of a show (round 6, docs/round-6.md): the most people watching at once, how many different
// people joined, and how many were watching when each lot closed. Totals only: no viewing history about any
// person is kept in the database, and the in-memory set of who joined is dropped when the show ends.
//
// The realtime layer reports joins; numbers are written at most every AUDIENCE_FLUSH_MS per show, and only
// ever raised (GREATEST), so a write that arrives late or twice can't lower them. A show's set of people is kept
// from its first join (the waiting room) until it ends or is cancelled (showClosed), so people who came at
// different times all count (fix review: forgetting it when the room emptied counted only the largest session).
import type { Queryable } from '../db/index.ts';
import { logError } from '../lib/observability.ts';

/** Least time between two writes of one show's numbers. */
export const AUDIENCE_FLUSH_MS = 3_000;
/**
 * Safety net only: a show whose room has been empty this long is written and forgotten even if no end was heard
 * (normally showClosed drops it). Long enough to span a waiting room opened the day before.
 */
export const AUDIENCE_FORGET_MS = 48 * 3_600_000;
/** Different people remembered per show: far above any real audience; past it, joins still raise the peak. */
export const MAX_PEOPLE_PER_SHOW = 50_000;
/** Shows remembered at once; past it, the show joined least recently is written and dropped. */
export const MAX_SHOWS = 2_000;

interface ShowAudience {
  peak: number;
  peakAt: number;
  /** "u:<user id>" for a signed-in person, "s:<socket id>" for a guest connection. */
  people: Set<string>;
  /** What this process last wrote; nothing is written while the numbers match. */
  savedPeak: number;
  savedUnique: number;
  /** Counts joins, so a show isn't forgotten when someone joined during its final write. */
  joins: number;
  flushTimer?: ReturnType<typeof setTimeout>;
  forgetTimer?: ReturnType<typeof setTimeout>;
  /** The write in progress, so two writes of one show never overlap. */
  writing?: Promise<void>;
}

export class AudienceRecorder {
  private shows = new Map<string, ShowAudience>();
  private pending = new Set<Promise<unknown>>();
  private stopped = false;

  constructor(
    private db: Queryable,
    private clock: () => number = Date.now,
    private flushMs = AUDIENCE_FLUSH_MS,
    private forgetMs = AUDIENCE_FORGET_MS,
  ) {}

  /**
   * Someone joined the room of a scheduled or live show. `count` is the people watching now, them included,
   * as the live counter shows it (the host never counts and is never reported here).
   */
  joined(showId: string, personKey: string, count: number) {
    if (this.stopped) return;
    let a = this.shows.get(showId);
    if (!a) {
      this.evictIfFull();
      a = { peak: 0, peakAt: 0, people: new Set(), savedPeak: 0, savedUnique: 0, joins: 0 };
      this.shows.set(showId, a);
    }
    if (a.forgetTimer) {
      clearTimeout(a.forgetTimer);
      a.forgetTimer = undefined;
    }
    // Most recently joined last, so eviction (evictIfFull) drops the show nobody has joined for longest.
    this.shows.delete(showId);
    this.shows.set(showId, a);
    a.joins += 1;
    let changed = false;
    if (count > a.peak) {
      a.peak = count;
      a.peakAt = this.clock();
      changed = true;
    }
    if (!a.people.has(personKey) && a.people.size < MAX_PEOPLE_PER_SHOW) {
      a.people.add(personKey);
      changed = true;
    }
    if (changed) this.scheduleFlush(showId, a);
  }

  /** The show's room is empty: forget its numbers after AUDIENCE_FORGET_MS unless someone joins again (safety net). */
  emptied(showId: string) {
    const a = this.shows.get(showId);
    if (!a || a.forgetTimer || this.stopped) return;
    a.forgetTimer = setTimeout(() => {
      a.forgetTimer = undefined;
      this.drop(showId, a);
    }, this.forgetMs);
    a.forgetTimer.unref?.();
  }

  /** The show ended or was cancelled: write its numbers now, then forget who joined. */
  showClosed(showId: string) {
    const a = this.shows.get(showId);
    if (!a) return;
    if (a.forgetTimer) clearTimeout(a.forgetTimer);
    if (a.flushTimer) clearTimeout(a.flushTimer);
    a.forgetTimer = a.flushTimer = undefined;
    this.shows.delete(showId);
    this.track(this.flush(showId, a));
  }

  /** A lot closed (sold or passed) with `count` people watching. */
  lotClosed(lotId: string, count: number) {
    if (this.stopped) return;
    this.track(
      this.db
        .query('UPDATE lots SET viewers_at_close = $2 WHERE id = $1', [lotId, count])
        .catch((err) => logError('audience', err, { during: 'lot close', lotId })),
    );
  }

  /** Writes everything pending now and waits for it; recording goes on. */
  async flushNow(): Promise<void> {
    const writes: Promise<void>[] = [];
    for (const [showId, a] of this.shows) {
      if (a.flushTimer) clearTimeout(a.flushTimer);
      a.flushTimer = undefined;
      writes.push(this.flush(showId, a));
    }
    await Promise.all(writes);
    await Promise.all([...this.pending]);
  }

  /** Stops recording, then writes everything pending (graceful shutdown). */
  async close(): Promise<void> {
    this.stopped = true;
    for (const a of this.shows.values()) {
      if (a.forgetTimer) clearTimeout(a.forgetTimer);
      a.forgetTimer = undefined;
    }
    await this.flushNow();
    this.shows.clear();
  }

  /** Stops timers without writing (tests, and the realtime layer's stop()). */
  stop() {
    this.stopped = true;
    for (const a of this.shows.values()) {
      if (a.flushTimer) clearTimeout(a.flushTimer);
      if (a.forgetTimer) clearTimeout(a.forgetTimer);
    }
    this.shows.clear();
  }

  /** For tests: the numbers held in memory for a show. */
  peek(showId: string): { peak: number; unique: number } | null {
    const a = this.shows.get(showId);
    return a ? { peak: a.peak, unique: a.people.size } : null;
  }

  private scheduleFlush(showId: string, a: ShowAudience) {
    if (a.flushTimer || this.stopped) return;
    a.flushTimer = setTimeout(() => {
      a.flushTimer = undefined;
      this.track(this.flush(showId, a));
    }, this.flushMs);
    a.flushTimer.unref?.();
  }

  private async flush(showId: string, a: ShowAudience): Promise<void> {
    while (a.writing) await a.writing;
    const peak = a.peak;
    const unique = a.people.size;
    if (peak <= a.savedPeak && unique <= a.savedUnique) return;
    const peakAt = new Date(a.peakAt || this.clock()).toISOString();
    a.writing = this.db
      .query(
        // Every SET expression sees the row as it was, so peak_viewers_at compares against the old peak.
        `UPDATE shows SET peak_viewers_at = CASE WHEN $2::int > peak_viewers THEN $3::timestamptz ELSE peak_viewers_at END,
                          peak_viewers = GREATEST(peak_viewers, $2::int),
                          unique_viewers = GREATEST(unique_viewers, $4::int)
         WHERE id = $1`,
        [showId, peak, peakAt, unique],
      )
      .then(() => {
        a.savedPeak = Math.max(a.savedPeak, peak);
        a.savedUnique = Math.max(a.savedUnique, unique);
      })
      .catch((err) => logError('audience', err, { during: 'flush', showId }))
      .finally(() => {
        a.writing = undefined;
      });
    await a.writing;
  }

  /** Writes what's pending, then forgets the show (unless someone joined meanwhile). */
  private drop(showId: string, a: ShowAudience) {
    if (a.flushTimer) {
      clearTimeout(a.flushTimer);
      a.flushTimer = undefined;
    }
    const joins = a.joins;
    this.track(
      this.flush(showId, a).then(() => {
        if (this.shows.get(showId) !== a || a.joins !== joins || a.forgetTimer || a.flushTimer) return;
        if (a.people.size <= a.savedUnique && a.peak <= a.savedPeak) {
          // Still empty and fully written: nothing is lost by forgetting it.
          this.shows.delete(showId);
        } else {
          this.emptied(showId); // the write failed: keep the numbers and try again later
        }
      }),
    );
  }

  private evictIfFull() {
    if (this.shows.size < MAX_SHOWS) return;
    // The map is in join order (joined() re-inserts), so the first entry is the show joined least recently.
    const victim = this.shows.entries().next().value as [string, ShowAudience] | undefined;
    if (!victim) return;
    const [showId, a] = victim;
    if (a.forgetTimer) clearTimeout(a.forgetTimer);
    if (a.flushTimer) clearTimeout(a.flushTimer);
    a.forgetTimer = a.flushTimer = undefined;
    this.shows.delete(showId);
    this.track(this.flush(showId, a));
  }

  private track(p: Promise<unknown>) {
    this.pending.add(p);
    void p.finally(() => this.pending.delete(p));
  }
}
