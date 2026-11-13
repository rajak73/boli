import type { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import type { Ctx } from '../context.ts';
import { forbidden, HttpError } from './util.ts';

export interface AuthUser {
  id: string;
  phone: string;
  handle: string;
  name: string;
  isAdmin: boolean;
  banned: boolean;
  sellerStatus: string | null;
  tokenVersion: number;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: AuthUser;
    }
  }
}

const TOKEN_TTL = '30d';

/** `tokenVersion` (users.token_version) lets a ban or "log out everywhere" revoke every older token. */
export function signToken(secret: string, userId: string, tokenVersion = 0) {
  return jwt.sign({ sub: userId, tv: tokenVersion }, secret, { expiresIn: TOKEN_TTL, algorithm: 'HS256' });
}

export interface TokenClaims {
  userId: string;
  tokenVersion: number;
}

export function verifyToken(secret: string, token: string): TokenClaims | null {
  try {
    const p = jwt.verify(token, secret, { algorithms: ['HS256'] }) as jwt.JwtPayload;
    if (typeof p.sub !== 'string' || !p.sub) return null;
    const tv = p.tv ?? 0; // tokens issued before versioning count as version 0
    if (!Number.isSafeInteger(tv) || tv < 0) return null;
    return { userId: p.sub, tokenVersion: tv };
  } catch {
    return null;
  }
}

/**
 * Loads the user behind a token. Returns null when the user doesn't exist, deleted their account (round 3:
 * DELETE /api/me also bumps token_version, this is the second lock) or, if `tokenVersion` is given, when the
 * token has been revoked (its version is older than users.token_version). Null means 401 on HTTP and a guest
 * connection on the socket.
 */
export async function loadAuthUser(ctx: Ctx, userId: string, tokenVersion?: number): Promise<AuthUser | null> {
  const { rows } = await ctx.db.query(
    `SELECT u.id, u.phone, u.handle, u.name, u.is_admin, u.banned, u.token_version, s.status AS seller_status
     FROM users u LEFT JOIN sellers s ON s.user_id = u.id WHERE u.id = $1 AND u.deleted_at IS NULL`,
    [userId],
  );
  const r = rows[0];
  if (!r) return null;
  if (tokenVersion !== undefined && tokenVersion !== r.token_version) return null;
  return {
    id: r.id,
    phone: r.phone,
    handle: r.handle,
    name: r.name,
    isAdmin: r.is_admin,
    banned: r.banned,
    sellerStatus: r.seller_status,
    tokenVersion: r.token_version,
  };
}

function bearer(req: Request) {
  const h = req.headers.authorization;
  return h?.startsWith('Bearer ') ? h.slice(7).trim() : null;
}

const AUTHENTICATED = Symbol('boli.authenticated');
type MaybeAuthed = Request & { [AUTHENTICATED]?: true };

export function authMiddleware(ctx: Ctx) {
  /** Resolves req.user once per request (several guards may run on the same request). */
  const authenticate = async (req: MaybeAuthed) => {
    if (req[AUTHENTICATED]) return;
    const token = bearer(req);
    const claims = token ? verifyToken(ctx.config.jwtSecret, token) : null;
    req.user = claims ? ((await loadAuthUser(ctx, claims.userId, claims.tokenVersion)) ?? undefined) : undefined;
    req[AUTHENTICATED] = true;
  };
  const signedIn = (req: Request): AuthUser => {
    if (!req.user) throw new HttpError(401, 'UNAUTHENTICATED', 'Please log in');
    return req.user;
  };
  const activeUser = (req: Request): AuthUser => {
    const user = signedIn(req);
    if (user.banned) throw new HttpError(403, 'BANNED', 'Your account is suspended');
    return user;
  };

  /** Attaches req.user when a valid token is present (banned users included, so routes can refuse them). */
  const optional = async (req: Request, _res: Response, next: NextFunction) => {
    await authenticate(req);
    next();
  };
  const required = async (req: Request, _res: Response, next: NextFunction) => {
    await authenticate(req);
    activeUser(req);
    next();
  };
  /**
   * Signed in, banned users included (MONEY-11). A ban must not trap a user's money and goods, so a banned
   * user keeps a restricted session for exactly this allow-list: their profile and notifications (read),
   * GET /wallet, withdrawals, their orders (read, confirm delivery, dispute, cancel-late) and logout-all.
   * Never use it on a route that bids, buys, sells, chats, uploads or publishes anything.
   */
  const requiredAllowBanned = async (req: Request, _res: Response, next: NextFunction) => {
    await authenticate(req);
    signedIn(req);
    next();
  };
  /** Approved sellers: shows, lots, going live. */
  const seller = async (req: Request, _res: Response, next: NextFunction) => {
    await authenticate(req);
    if (activeUser(req).sellerStatus !== 'approved') throw forbidden('Approved sellers only');
    next();
  };
  /** Approved or suspended sellers: a suspension still lets them pack, ship and cancel paid orders. */
  const sellerFulfilment = async (req: Request, _res: Response, next: NextFunction) => {
    await authenticate(req);
    const status = activeUser(req).sellerStatus;
    if (status !== 'approved' && status !== 'suspended') throw forbidden('Sellers only');
    next();
  };
  const admin = async (req: Request, _res: Response, next: NextFunction) => {
    await authenticate(req);
    if (!activeUser(req).isAdmin) throw forbidden('Admins only');
    next();
  };
  return { optional, required, requiredAllowBanned, seller, sellerFulfilment, admin };
}
