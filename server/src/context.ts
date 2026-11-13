import type { AppConfig } from './config.ts';
import type { Db, Queryable } from './db/index.ts';
import type { AuctionEngine } from './services/auction.ts';
import type { Emitter } from './services/emitter.ts';
import type { PushService } from './services/push.ts';

/** Everything a route or socket handler needs. */
export interface Ctx {
  db: Db;
  config: AppConfig;
  emit: Emitter;
  engine: AuctionEngine;
  clock: () => number;
  viewerCount: (showId: string) => number;
  /**
   * Anyone is connected to the show's room, the host's Studio included (viewerCount leaves the host out). The stale
   * live-show job uses it to give a host talking to a quiet room the longer idle limit (firstlaunch-3). Optional: unit-test
   * contexts without a realtime layer leave it out, and then only viewers count.
   */
  roomOccupied?: (showId: string) => boolean;
  /**
   * Web push (optional: absent in unit-test contexts, disabled without VAPID keys). Use sendPush(ctx, ...)
   * from services/push.ts rather than calling it directly.
   */
  push?: PushService;
  /** Drops every open socket of this user (after a ban, unban or "log out everywhere"). */
  disconnectUser(userId: string): void;
  /**
   * Records an admin action in admin_actions.
   * Pass `q` to write inside the action's own transaction (atomic: an audit failure rolls the action back).
   * Without `q` the row is written separately; a failure is logged with full details and never thrown,
   * so a completed action is never reported to the admin as failed.
   */
  audit(
    actorId: string,
    action: string,
    targetType: string,
    targetId: string,
    details?: Record<string, unknown>,
    q?: Queryable,
  ): Promise<void>;
}
