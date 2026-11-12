// Image storage. Uploaded files are always addressed as /uploads/<uuid>.<ext> (that is what the DB
// stores and what isUploadUrl() accepts); the driver decides where the bytes live:
//  - disk (default): UPLOADS_DIR, served by express.static. Use a persistent volume in production.
//  - s3: any S3-compatible bucket (AWS S3, Cloudflare R2, MinIO). /uploads/<name> redirects to the
//    bucket's public/CDN URL (S3_PUBLIC_URL) or, for a private bucket, is streamed through the server.
import express, { type RequestHandler } from 'express';
import { createHash, createHmac } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import type { AppConfig, S3Config } from '../config.ts';

export const UPLOAD_NAME_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:jpg|png|webp)$/;
const CONTENT_TYPES: Record<string, string> = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };
const IMMUTABLE = 'public, max-age=31536000, immutable';

export interface Storage {
  kind: 'disk' | 's3';
  /** Stores a new file. `name` is <uuid>.<ext>; files are never overwritten. */
  put(name: string, body: Buffer, contentType: string): Promise<void>;
  /** Serves GET /uploads/:name. */
  handler(): RequestHandler;
  /** Direct public URL of a file when it is served from elsewhere (CDN), for link previews. */
  publicUrl(name: string): string | null;
  /** Extra origin images are loaded from (for the Content-Security-Policy), if any. */
  imageOrigin(): string | null;
}

export function createStorage(config: AppConfig): Storage {
  return config.s3 ? s3Storage(config.s3) : diskStorage(config.uploadsDir);
}

function diskStorage(dir: string): Storage {
  mkdirSync(dir, { recursive: true });
  return {
    kind: 'disk',
    async put(name, body) {
      if (!UPLOAD_NAME_RE.test(name)) throw new Error(`Bad upload name ${name}`);
      // Async so a 6 MB write never blocks auction timers; 'wx' refuses to overwrite.
      await writeFile(join(dir, name), body, { flag: 'wx' });
    },
    handler: () =>
      express.static(dir, { index: false, dotfiles: 'deny', immutable: true, maxAge: '365d', fallthrough: false }),
    publicUrl: () => null,
    imageOrigin: () => null,
  };
}

// ---------------------------------------------------------------- S3 (Signature Version 4)
const sha256hex = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const hmac = (key: string | Buffer, data: string) => createHmac('sha256', key).update(data).digest();
/** RFC 3986 encoding as SigV4 requires (encodeURIComponent leaves !'()* alone). */
const rfc3986 = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

export interface SignInput {
  method: string;
  url: URL;
  /** Headers to sign (host and x-amz-date must be among them). */
  headers: Record<string, string>;
  payloadHash: string;
  region: string;
  service: string;
  accessKeyId: string;
  secretAccessKey: string;
}

/** AWS Signature Version 4: returns the Authorization header value. */
export function signV4(i: SignInput): string {
  const amzDate = i.headers['x-amz-date'];
  if (!/^\d{8}T\d{6}Z$/.test(amzDate ?? '')) throw new Error('x-amz-date header required (YYYYMMDDTHHMMSSZ)');
  const date = amzDate.slice(0, 8);
  const names = Object.keys(i.headers).map((h) => h.toLowerCase()).sort();
  const lower = Object.fromEntries(Object.entries(i.headers).map(([k, v]) => [k.toLowerCase(), v]));
  const canonicalHeaders = names.map((n) => `${n}:${String(lower[n]).trim().replace(/\s+/g, ' ')}\n`).join('');
  const signedHeaders = names.join(';');
  const path = i.url.pathname.split('/').map((seg) => rfc3986(decodeURIComponent(seg))).join('/') || '/';
  const query = [...i.url.searchParams.entries()]
    .map(([k, v]) => [rfc3986(k), rfc3986(v)])
    .sort(([a, x], [b, y]) => (a === b ? (x < y ? -1 : 1) : a < b ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
  const canonicalRequest = [i.method.toUpperCase(), path, query, canonicalHeaders, signedHeaders, i.payloadHash].join('\n');
  const scope = `${date}/${i.region}/${i.service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256hex(canonicalRequest)].join('\n');
  const key = hmac(hmac(hmac(hmac(`AWS4${i.secretAccessKey}`, date), i.region), i.service), 'aws4_request');
  const signature = createHmac('sha256', key).update(stringToSign).digest('hex');
  return `AWS4-HMAC-SHA256 Credential=${i.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
}

function s3Storage(s3: S3Config): Storage {
  // AWS: virtual-hosted style. Custom endpoints (R2, MinIO): path style.
  const aws = /\.amazonaws\.com$/.test(new URL(s3.endpoint).host);
  const objectUrl = (key: string) =>
    aws ? new URL(`https://${s3.bucket}.${new URL(s3.endpoint).host}/${key}`) : new URL(`${s3.endpoint}/${s3.bucket}/${key}`);

  const request = async (method: 'PUT' | 'GET', key: string, body?: Buffer, contentType?: string) => {
    const url = objectUrl(key);
    const amzDate = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
    const payloadHash = body ? sha256hex(body) : sha256hex('');
    const headers: Record<string, string> = { host: url.host, 'x-amz-date': amzDate, 'x-amz-content-sha256': payloadHash };
    if (contentType) headers['content-type'] = contentType;
    if (method === 'PUT') headers['cache-control'] = IMMUTABLE;
    const authorization = signV4({ method, url, headers, payloadHash, region: s3.region, service: 's3', accessKeyId: s3.accessKeyId, secretAccessKey: s3.secretAccessKey });
    const { host: _host, ...sendHeaders } = headers; // fetch sets Host itself
    return fetch(url, {
      method,
      headers: { ...sendHeaders, authorization },
      body: body ? new Uint8Array(body) : undefined,
      signal: AbortSignal.timeout(20_000),
    });
  };

  return {
    kind: 's3',
    async put(name, body, contentType) {
      if (!UPLOAD_NAME_RE.test(name)) throw new Error(`Bad upload name ${name}`);
      const res = await request('PUT', s3.prefix + name, body, contentType);
      if (!res.ok) throw new Error(`S3 upload failed: ${res.status} ${(await res.text().catch(() => '')).slice(0, 300)}`);
    },
    handler() {
      return async (req, res, next) => {
        const name = req.path.replace(/^\/+/, '');
        if (!UPLOAD_NAME_RE.test(name)) return res.status(404).end();
        if (s3.publicUrl) {
          res.set('Cache-Control', 'public, max-age=86400');
          return res.redirect(302, `${s3.publicUrl}/${s3.prefix}${name}`);
        }
        try {
          const upstream = await request('GET', s3.prefix + name);
          if (upstream.status === 404 || upstream.status === 403) return res.status(404).end();
          if (!upstream.ok || !upstream.body) throw new Error(`S3 GET ${upstream.status}`);
          res.set('Content-Type', CONTENT_TYPES[name.split('.').pop()!] ?? 'application/octet-stream');
          res.set('Cache-Control', IMMUTABLE);
          const len = upstream.headers.get('content-length');
          if (len) res.set('Content-Length', len);
          Readable.fromWeb(upstream.body as any).on('error', next).pipe(res);
        } catch (err) {
          next(err);
        }
      };
    },
    publicUrl: (name) => (s3.publicUrl ? `${s3.publicUrl}/${s3.prefix}${name}` : null),
    imageOrigin: () => (s3.publicUrl ? new URL(s3.publicUrl).origin : null),
  };
}
