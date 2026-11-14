// Serving the built web app from the API server:
//  - security headers (CSP that still allows Razorpay Checkout, LiveKit and our image storage);
//  - hashed assets: immutable caching, brotli/gzip, and a real 404 for chunks from an older build
//    (never index.html, which would crash the lazy import in a tab opened before a deploy);
//  - the SPA shell, with per-page link-preview tags for /show/:id and /s/:id, because WhatsApp,
//    Telegram and Twitter crawlers don't run JavaScript.
import express, { type Express, type Request, type RequestHandler } from 'express';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { promisify } from 'node:util';
import { brotliCompress, constants as zlib, gzip } from 'node:zlib';
import { POLICIES_UPDATED_AT, type AppConfig } from './config.ts';
import type { Ctx } from './context.ts';
import type { Queryable } from './db/index.ts';
import { CATEGORIES, escapeHtml, isUuid } from './lib/util.ts';
import { TURNSTILE_ORIGIN } from './services/captcha.ts';
import type { Storage } from './services/storage.ts';

const HOST_RE = /^[a-z0-9.-]+(?::\d{1,5})?$|^\[[0-9a-f:.]+\](?::\d{1,5})?$/i;

/** Absolute origin of the site for this request (PUBLIC_URL wins; otherwise the request's own host). */
export function siteOrigin(config: AppConfig, req: Request): string | null {
  if (config.publicUrl) return config.publicUrl;
  const host = req.get('host');
  return host && HOST_RE.test(host) ? `${req.protocol}://${host}` : null;
}

function livekitSources(url?: string): string[] {
  if (!url) return [];
  try {
    const u = new URL(url);
    const secure = u.protocol === 'wss:' || u.protocol === 'https:';
    const out = [`${secure ? 'wss' : 'ws'}://${u.host}`, `${secure ? 'https' : 'http'}://${u.host}`];
    // LiveKit Cloud may hand the client a regional host on the same domain.
    if (u.hostname.endsWith('.livekit.cloud')) out.push('wss://*.livekit.cloud', 'https://*.livekit.cloud');
    return out;
  } catch {
    return [];
  }
}

/** Baseline headers for every response, plus a Content-Security-Policy for everything outside /api. */
export function securityHeaders(config: AppConfig, storage: Storage): RequestHandler {
  const images = ["'self'", 'data:', 'blob:', 'https://*.razorpay.com', storage.imageOrigin()].filter(Boolean).join(' ');
  const connect = ["'self'", 'https://api.razorpay.com', 'https://lumberjack.razorpay.com', ...livekitSources(config.livekit.url)].join(' ');
  // Round 6: the login challenge's script and frame, only when it is on.
  const challenge = config.captcha ? ` ${TURNSTILE_ORIGIN}` : '';
  return (req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
    res.setHeader('Permissions-Policy', 'camera=(self), microphone=(self), geolocation=(), payment=(self "https://api.razorpay.com")');
    if (config.isProd && req.secure) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    if (!req.path.startsWith('/api/')) {
      const host = req.get('host');
      // Older Safari doesn't let 'self' cover WebSockets, so name our own ws(s) origin explicitly.
      const ws = host && HOST_RE.test(host) ? ` ${req.secure ? 'wss' : 'ws'}://${host}` : '';
      res.setHeader(
        'Content-Security-Policy',
        [
          "default-src 'self'",
          `script-src 'self' https://checkout.razorpay.com${challenge}`,
          "style-src 'self' 'unsafe-inline'",
          `img-src ${images}`,
          "media-src 'self' blob:",
          "font-src 'self' data:",
          `connect-src ${connect}${ws}`,
          `frame-src https://api.razorpay.com https://checkout.razorpay.com${challenge}`,
          "worker-src 'self' blob:",
          "manifest-src 'self'",
          "object-src 'none'",
          "base-uri 'self'",
          "form-action 'self' https://api.razorpay.com",
          "frame-ancestors 'none'",
          ...(config.isProd && req.secure ? ['upgrade-insecure-requests'] : []),
        ].join('; '),
      );
    }
    next();
  };
}

// ---------------------------------------------------------------- hashed assets
const TYPES: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
};
const brotli = promisify(brotliCompress);
const gz = promisify(gzip);

/** Serves compressible assets brotli/gzip-encoded; compression runs once per file, off the event loop. */
function compressedAssets(dir: string): RequestHandler {
  const files = new Map<string, string>();
  for (const f of existsSync(dir) ? readdirSync(dir) : []) {
    const full = join(dir, f);
    if (TYPES[extname(f)] && statSync(full).isFile() && statSync(full).size >= 1024) files.set(`/${f}`, full);
  }
  const cache = new Map<string, Promise<{ br: Buffer; gzip: Buffer; size: number }>>();
  const load = (path: string, full: string) => {
    let p = cache.get(path);
    if (!p) {
      p = readFile(full).then(async (raw) => ({
        br: await brotli(raw, { params: { [zlib.BROTLI_PARAM_QUALITY]: 11, [zlib.BROTLI_PARAM_SIZE_HINT]: raw.length } }),
        gzip: await gz(raw, { level: 9 }),
        size: raw.length,
      }));
      p.catch(() => cache.delete(path));
      cache.set(path, p);
    }
    return p;
  };
  return (req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    const full = files.get(req.path);
    if (!full) return next();
    const accept = String(req.headers['accept-encoding'] ?? '');
    const enc = /\bbr\b/.test(accept) ? 'br' : /\bgzip\b/.test(accept) ? 'gzip' : null;
    if (!enc) return next();
    load(req.path, full).then((c) => {
      const body = enc === 'br' ? c.br : c.gzip;
      if (body.length >= c.size) return next();
      res.setHeader('Content-Type', TYPES[extname(req.path)]);
      res.setHeader('Content-Encoding', enc);
      res.setHeader('Content-Length', String(body.length));
      res.setHeader('Vary', 'Accept-Encoding');
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      res.end(req.method === 'HEAD' ? undefined : body);
    }, next);
  };
}

// ---------------------------------------------------------------- link previews
export interface PageMeta {
  title: string;
  description: string;
  /** Absolute URLs. */
  image: string;
  url: string;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
const whenIst = (d: Date) =>
  new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }).format(d);

/** Replaces the template's title/description/OG/Twitter tags with page-specific ones (all values escaped). */
export function injectMeta(template: string, m: PageMeta): string {
  const e = escapeHtml;
  const tags = [
    `<title>${e(m.title)}</title>`,
    `<meta name="description" content="${e(m.description)}" />`,
    `<link rel="canonical" href="${e(m.url)}" />`,
    '<meta property="og:site_name" content="Boli" />',
    '<meta property="og:type" content="website" />',
    `<meta property="og:title" content="${e(m.title)}" />`,
    `<meta property="og:description" content="${e(m.description)}" />`,
    `<meta property="og:url" content="${e(m.url)}" />`,
    `<meta property="og:image" content="${e(m.image)}" />`,
    `<meta property="og:image:alt" content="${e(m.title)}" />`,
    '<meta name="twitter:card" content="summary_large_image" />',
    `<meta name="twitter:title" content="${e(m.title)}" />`,
    `<meta name="twitter:description" content="${e(m.description)}" />`,
    `<meta name="twitter:image" content="${e(m.image)}" />`,
  ].join('\n    ');
  const stripped = template
    .replace(/<title>[\s\S]*?<\/title>\s*/i, '')
    .replace(/<meta\b(?=[^>]*\b(?:property|name)\s*=\s*["'](?:og:[^"']*|twitter:[^"']*|description)["'])[^>]*>\s*/gi, '')
    .replace(/<link\b(?=[^>]*\brel\s*=\s*["']canonical["'])[^>]*>\s*/gi, '');
  // A replacer function, not a replacement string: seller text such as "Cars $` sale" must stay literal
  // ($`, $&, $' and $1 are special in String.prototype.replace replacement strings).
  return stripped.replace(/<\/head>/i, () => `  ${tags}\n  </head>`);
}

// ---------------------------------------------------------------- robots.txt and sitemap.xml (go-live kit G1)
/** What crawlers stay out of: the API and every signed-in, seller-tools and admin page. Show and seller pages are public. */
export const ROBOTS_DISALLOW = ['/api/', '/admin', '/seller/', '/seller', '/wallet', '/orders', '/me', '/notifications', '/onboarding', '/login'];
/** The public pages that are always in the sitemap (the legal pages are linked from every footer). */
export const SITEMAP_PAGES = [
  '/',
  '/search',
  '/legal/terms',
  '/legal/privacy',
  '/legal/refunds',
  '/legal/shipping',
  '/legal/seller-terms',
  '/legal/prohibited-items',
  '/contact',
];
export const SITEMAP_MAX_SHOWS = 1000;
export const SITEMAP_MAX_SELLERS = 1000;
export const SITEMAP_CACHE_MS = 10 * 60_000;

export function robotsTxt(origin: string | null): string {
  return [
    '# Show and seller pages are public and shareable; account, seller-tools and admin pages are not.',
    'User-agent: *',
    'Allow: /',
    ...ROBOTS_DISALLOW.map((p) => `Disallow: ${p}`),
    ...(origin ? ['', `Sitemap: ${origin}/sitemap.xml`] : []),
    '',
  ].join('\n');
}

export interface SitemapData {
  shows: { id: string; lastmod: Date }[];
  sellers: { id: string; lastmod: Date }[];
}

/**
 * What the sitemap lists besides the fixed pages: scheduled and live shows (the visibility rules of routes/public.ts:
 * an approved, unbanned seller, a scheduled show not more than 2 hours past its start) and approved seller profiles.
 */
export async function loadSitemapData(db: Queryable): Promise<SitemapData> {
  const { rows: shows } = await db.query<{ id: string; lastmod: Date }>(
    `SELECT sh.id, GREATEST(sh.created_at, sh.started_at) AS lastmod
     FROM shows sh JOIN sellers s ON s.user_id = sh.seller_id JOIN users su ON su.id = s.user_id
     WHERE sh.status IN ('live', 'scheduled') AND (sh.status = 'live' OR sh.scheduled_at > now() - interval '2 hours')
       AND s.status = 'approved' AND NOT su.banned
     ORDER BY (sh.status = 'live') DESC, sh.scheduled_at, sh.id LIMIT ${SITEMAP_MAX_SHOWS}`,
  );
  // A profile changes when the seller is approved or reinstated, and lists their upcoming shows.
  const { rows: sellers } = await db.query<{ id: string; lastmod: Date }>(
    `SELECT s.user_id AS id,
            GREATEST(s.created_at, s.approved_at, s.reinstated_at, (SELECT MAX(sh.created_at) FROM shows sh WHERE sh.seller_id = s.user_id)) AS lastmod
     FROM sellers s JOIN users u ON u.id = s.user_id
     WHERE s.status = 'approved' AND NOT u.banned AND u.deleted_at IS NULL
     ORDER BY lastmod DESC, s.user_id LIMIT ${SITEMAP_MAX_SELLERS}`,
  );
  return { shows, sellers };
}

/** The sitemap XML for `origin`: the fixed public pages, then the shows and sellers, each with lastmod. */
export function renderSitemap({ shows, sellers }: SitemapData, origin: string): string {
  const w3c = (d: Date) => new Date(d).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const dated = [...shows, ...sellers].map((r) => new Date(r.lastmod).getTime()).filter(Number.isFinite);
  const activity = dated.length ? w3c(new Date(Math.max(...dated))) : POLICIES_UPDATED_AT;
  const entry = (path: string, lastmod: string) => `  <url><loc>${escapeHtml(`${origin}${path}`)}</loc><lastmod>${lastmod}</lastmod></url>`;
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...SITEMAP_PAGES.map((p) => entry(p, p === '/' || p === '/search' ? activity : POLICIES_UPDATED_AT)),
    ...shows.map((s) => entry(`/show/${s.id}`, w3c(s.lastmod))),
    ...sellers.map((s) => entry(`/s/${s.id}`, w3c(s.lastmod))),
    '</urlset>',
    '',
  ].join('\n');
}

/** GET /robots.txt and GET /sitemap.xml, with absolute URLs from PUBLIC_URL (else the request's host). */
function seoRoutes(app: Express, ctx: Ctx) {
  app.get('/robots.txt', (req, res) => {
    res.set({ 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=3600' }).send(robotsTxt(siteOrigin(ctx.config, req)));
  });
  // The database is read at most once per 10 minutes (concurrent crawlers share one read), whatever the Host header
  // says: only the rendering depends on the origin.
  let cached: { at: number; data: Promise<SitemapData> } | null = null;
  app.get('/sitemap.xml', async (req, res) => {
    const origin = siteOrigin(ctx.config, req);
    if (!origin) return res.status(404).set('Content-Type', 'text/plain; charset=utf-8').send('Not found');
    const now = ctx.clock();
    if (!cached || now - cached.at >= SITEMAP_CACHE_MS) {
      const fresh = { at: now, data: loadSitemapData(ctx.db) };
      fresh.data.catch(() => {
        if (cached === fresh) cached = null;
      });
      cached = fresh;
    }
    const xml = renderSitemap(await cached.data, origin);
    res.set({ 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': `public, max-age=${SITEMAP_CACHE_MS / 1000}` }).send(xml);
  });
}

export function serveWebApp(app: Express, ctx: Ctx, storage: Storage, dist: string) {
  const indexFile = join(dist, 'index.html');
  if (!existsSync(indexFile)) throw new Error(`${indexFile} is missing: build the web app (npm run build)`);
  const template = readFileSync(indexFile, 'utf8');

  // Generated, so ahead of the static files (web/public/robots.txt is only a fallback for a static host).
  seoRoutes(app, ctx);

  // Hashed, content-addressed files: cache forever; a missing chunk is a 404, never the SPA shell.
  app.use(
    '/assets',
    compressedAssets(join(dist, 'assets')),
    express.static(join(dist, 'assets'), { index: false, immutable: true, maxAge: '365d', fallthrough: false }),
  );
  app.use(express.static(dist, { index: false, maxAge: '1h' }));

  const absolute = (origin: string, url: string | null | undefined) => {
    if (!url) return `${origin}/og-default.png`;
    if (url.startsWith('/uploads/')) return storage.publicUrl(url.slice('/uploads/'.length)) ?? `${origin}${url}`;
    if (url.startsWith('/')) return `${origin}${url}`;
    return /^https:\/\//.test(url) ? url : `${origin}/og-default.png`;
  };

  const showMeta = async (showId: string, origin: string): Promise<PageMeta | null> => {
    const { rows } = await ctx.db.query(
      `SELECT sh.title, sh.description, sh.status, sh.scheduled_at, sh.thumbnail_url, s.store_name,
              (SELECT l.image_url FROM lots l WHERE l.show_id = sh.id AND l.image_url IS NOT NULL
                 AND l.status NOT IN ('cancelled','withdrawn') ORDER BY l.position LIMIT 1) AS lot_image
       FROM shows sh JOIN sellers s ON s.user_id = sh.seller_id WHERE sh.id = $1`,
      [showId],
    );
    const r = rows[0];
    if (!r) return null;
    const desc = clip(String(r.description ?? '').replace(/\s+/g, ' ').trim(), 160);
    const title =
      r.status === 'live' ? `🔴 LIVE: ${r.title} · ${r.store_name}` : r.status === 'scheduled' ? `${r.title} · ${r.store_name}` : `${r.title} · ${r.store_name} (ended)`;
    const lead =
      r.status === 'live'
        ? `${r.store_name} is live on Boli right now. Bid in seconds, pay safely, one parcel per show.`
        : r.status === 'scheduled'
          ? `Live on Boli ${whenIst(new Date(r.scheduled_at))}. Tap to get a reminder.`
          : `This show has ended. Follow ${r.store_name} on Boli for the next one.`;
    return {
      title: clip(title, 90),
      description: clip(desc ? `${lead} ${desc}` : lead, 200),
      image: absolute(origin, r.thumbnail_url ?? r.lot_image),
      url: `${origin}/show/${showId}`,
    };
  };

  const sellerMeta = async (sellerId: string, origin: string): Promise<PageMeta | null> => {
    const { rows } = await ctx.db.query(
      `SELECT s.store_name, s.bio, s.category,
              (SELECT sh.thumbnail_url FROM shows sh WHERE sh.seller_id = s.user_id AND sh.thumbnail_url IS NOT NULL
                 ORDER BY (sh.status = 'live') DESC, sh.scheduled_at DESC LIMIT 1) AS cover
       FROM sellers s JOIN users u ON u.id = s.user_id
       WHERE s.user_id = $1 AND s.status = 'approved' AND NOT u.banned`,
      [sellerId],
    );
    const r = rows[0];
    if (!r) return null;
    const category = CATEGORIES.find((c) => c.id === r.category)?.label ?? 'collectibles';
    const bio = String(r.bio ?? '').replace(/\s+/g, ' ').trim();
    return {
      title: clip(`${r.store_name} on Boli`, 90),
      description: clip(bio || `Live auctions of ${category}. Follow to get notified when they go live.`, 200),
      image: absolute(origin, r.cover),
      url: `${origin}/s/${sellerId}`,
    };
  };

  // Rendered pages are cached briefly: a shared link in a busy group gets crawled many times at once.
  const cache = new Map<string, { at: number; html: string; status: number }>();
  const render = async (req: Request): Promise<{ html: string; status: number }> => {
    const show = /^\/show\/([^/]+)\/?$/.exec(req.path);
    const seller = /^\/s\/([^/]+)\/?$/.exec(req.path);
    if (!show && !seller) return { html: template, status: 200 };
    const origin = siteOrigin(ctx.config, req);
    const pageId = (show ?? seller)![1];
    if (!origin) return { html: template, status: 200 };
    if (!isUuid(pageId)) return { html: template, status: 404 };
    const key = `${origin}${req.path}`;
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < 60_000) return hit;
    let out: { html: string; status: number };
    try {
      const meta = show ? await showMeta(pageId, origin) : await sellerMeta(pageId, origin);
      out = meta ? { html: injectMeta(template, meta), status: 200 } : { html: template, status: 404 };
    } catch (err) {
      console.error('[web] link preview lookup failed', err);
      return { html: template, status: 200 };
    }
    if (cache.size > 1000) cache.clear();
    cache.set(key, { at: Date.now(), ...out });
    return out;
  };

  app.use(async (req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    if (/^\/(?:api|socket\.io|uploads|assets)(?:\/|$)/.test(req.path)) return next();
    // A path with an extension is a file request: a 404, not the HTML shell.
    if (extname(req.path) || !req.accepts('html')) return next();
    const { html, status } = await render(req);
    res.status(status).set({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' }).send(html);
  });
}
