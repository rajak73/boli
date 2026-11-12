// Image uploads (item photos, show covers, dispute evidence). Bytes go to the storage driver
// (local disk or S3-compatible, see services/storage.ts); the returned URL is always /uploads/<uuid>.<ext>.
import express, { Router } from 'express';
import type { Ctx } from '../context.ts';
import { authMiddleware } from '../lib/auth.ts';
import { tooMany, type RateLimiter } from '../lib/ratelimit.ts';
import { badRequest, uid } from '../lib/util.ts';
import type { Storage } from '../services/storage.ts';

const EXT: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
const MB = 1024 * 1024;
/** Sellers list many items; buyers only need a few photos for a dispute. */
const QUOTA = {
  seller: { count: { name: 'upload-seller', max: 120, windowMs: 3_600_000 }, bytes: { name: 'upload-bytes-seller', max: 400 * MB, windowMs: 86_400_000 } },
  buyer: { count: { name: 'upload-buyer', max: 15, windowMs: 3_600_000 }, bytes: { name: 'upload-bytes-buyer', max: 60 * MB, windowMs: 86_400_000 } },
};

/** Checks magic bytes so a renamed non-image can't be stored. */
function looksLikeImage(buf: Buffer, type: string) {
  if (type === 'image/jpeg') return buf[0] === 0xff && buf[1] === 0xd8;
  if (type === 'image/png') return buf.subarray(0, 8).toString('hex') === '89504e470d0a1a0a';
  if (type === 'image/webp') return buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP';
  return false;
}

/** Reads the EXIF orientation (1-8) from an APP1 segment body, if present. */
function exifOrientation(app1: Buffer): number | null {
  // "Exif\0\0" + TIFF header
  if (app1.length < 14 || app1.subarray(0, 6).toString('latin1') !== 'Exif\0\0') return null;
  const tiff = app1.subarray(6);
  const le = tiff.subarray(0, 2).toString('latin1') === 'II';
  const u16 = (o: number) => (le ? tiff.readUInt16LE(o) : tiff.readUInt16BE(o));
  const u32 = (o: number) => (le ? tiff.readUInt32LE(o) : tiff.readUInt32BE(o));
  try {
    const ifd = u32(4);
    const n = u16(ifd);
    for (let i = 0; i < n; i++) {
      const e = ifd + 2 + i * 12;
      if (u16(e) === 0x0112) {
        const v = u16(e + 8);
        return v >= 1 && v <= 8 ? v : null;
      }
    }
  } catch {
    return null;
  }
  return null;
}

/** A minimal APP1 EXIF segment holding only the orientation tag. */
function orientationSegment(orientation: number): Buffer {
  const tiff = Buffer.from([
    0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08, // big-endian TIFF header, IFD0 at offset 8
    0x00, 0x01, // one entry
    0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, orientation, 0x00, 0x00, // Orientation SHORT
    0x00, 0x00, 0x00, 0x00, // no next IFD
  ]);
  const body = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]);
  const head = Buffer.alloc(4);
  head.writeUInt16BE(0xffe1, 0);
  head.writeUInt16BE(body.length + 2, 2);
  return Buffer.concat([head, body]);
}

/**
 * Drops EXIF/XMP (APP1), Photoshop/IPTC (APP13) and comment segments from a JPEG, which is where
 * phones put GPS coordinates, keeping only the orientation so the photo still displays upright.
 * Returns the input unchanged if it can't be parsed.
 */
export function stripJpegMetadata(buf: Buffer): Buffer {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return buf;
  const kept: Buffer[] = [];
  let orientation: number | null = null;
  let i = 2;
  while (i + 4 <= buf.length) {
    if (buf[i] !== 0xff) return buf;
    const marker = buf[i + 1];
    if (marker === 0xff) {
      i += 1; // fill byte
      continue;
    }
    if (marker === 0xda || marker === 0xd9) {
      // Start of scan / end of image: the rest is image data.
      const head = orientation && orientation !== 1 ? [orientationSegment(orientation)] : [];
      return Buffer.concat([buf.subarray(0, 2), ...head, ...kept, buf.subarray(i)]);
    }
    if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      kept.push(buf.subarray(i, i + 2));
      i += 2;
      continue;
    }
    const len = buf.readUInt16BE(i + 2);
    if (len < 2 || i + 2 + len > buf.length) return buf;
    const segment = buf.subarray(i, i + 2 + len);
    if (marker === 0xe1) orientation ??= exifOrientation(segment.subarray(4));
    else if (marker !== 0xed && marker !== 0xfe) kept.push(segment);
    i += 2 + len;
  }
  return buf;
}

export function uploadRoutes(ctx: Ctx, deps: { storage: Storage; limiter: RateLimiter }) {
  const r = Router();
  r.post(
    '/',
    authMiddleware(ctx).required,
    (req, _res, next) => {
      // Count the request before reading a 6 MB body.
      if (!ctx.config.rateLimit) return next();
      const tier = req.user!.sellerStatus === 'approved' ? QUOTA.seller : QUOTA.buyer;
      const wait = deps.limiter.check(tier.count, req.user!.id) || deps.limiter.check(tier.bytes, req.user!.id, 1);
      if (wait) return next(tooMany(wait, 'Upload limit reached. Try again later.'));
      next();
    },
    express.raw({ type: Object.keys(EXT), limit: '6mb' }),
    async (req, res) => {
      const type = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
      const ext = EXT[type];
      const raw = req.body as Buffer;
      if (!ext || !Buffer.isBuffer(raw) || raw.length === 0) throw badRequest('BAD_FILE', 'Upload a JPG, PNG or WebP image');
      if (!looksLikeImage(raw, type)) throw badRequest('BAD_FILE', 'File is not a valid image');
      const body = type === 'image/jpeg' ? stripJpegMetadata(raw) : raw;
      if (ctx.config.rateLimit) {
        const tier = req.user!.sellerStatus === 'approved' ? QUOTA.seller : QUOTA.buyer;
        const wait = deps.limiter.check(tier.bytes, req.user!.id, body.length);
        if (wait) throw tooMany(wait, 'Daily upload limit reached. Try again tomorrow.');
        deps.limiter.record(tier.count, req.user!.id);
        deps.limiter.record(tier.bytes, req.user!.id, body.length);
      }
      const name = `${uid()}.${ext}`;
      await deps.storage.put(name, body, type);
      res.json({ url: `/uploads/${name}` });
    },
  );
  return r;
}
