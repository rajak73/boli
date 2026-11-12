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
