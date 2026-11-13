#!/usr/bin/env node
// Post-deploy smoke test: checks a running Boli site over HTTP the way browsers and the app use it.
// Needs only Node 20+ (no packages, no secrets) and changes nothing on the site. Exit code 0 = all checks passed.
//
//   node scripts/smoke.mjs https://boli.in
//   node scripts/smoke.mjs https://boli.in --wait 180         retry while the site starts / the certificate is issued
//   node scripts/smoke.mjs http://localhost:8080 --allow-http  local or CI checks without HTTPS
//
// ✓ passed   ✗ failed (fix before launch)   ⚠ worth a look (doesn't fail the run)

const args = process.argv.slice(2);
const base = (args.find((a) => /^https?:\/\//.test(a)) ?? '').replace(/\/+$/, '');
const allowHttp = args.includes('--allow-http');
const waitSeconds = args.includes('--wait') ? Number(args[args.indexOf('--wait') + 1]) || 0 : 0;

if (!base) {
  console.error('Usage: node scripts/smoke.mjs https://yourdomain.in [--wait 180] [--allow-http]');
  process.exit(2);
}
const isHttps = base.startsWith('https://');
if (!isHttps && !allowHttp) {
  console.error('Give the https:// address of the site (or add --allow-http for a local or CI check).');
  process.exit(2);
}

const results = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function get(path, init = {}) {
  const res = await fetch(base + path, { redirect: 'manual', signal: AbortSignal.timeout(15_000), ...init });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { res, text, json, type: res.headers.get('content-type') ?? '' };
}

/** fn returns null/undefined (pass), a string (fail: the reason) or { warn: reason }. */
async function check(name, fn) {
  try {
    const out = await fn();
    if (out == null) results.push({ mark: '✓', name });
    else if (typeof out === 'string') results.push({ mark: '✗', name, why: out });
    else results.push({ mark: '⚠', name, why: out.warn });
  } catch (err) {
    const cause = err?.cause?.code ?? err?.cause?.message ?? err?.message ?? String(err);
    results.push({ mark: '✗', name, why: `request failed: ${cause}` });
  }
}

const describe = (r) => `HTTP ${r.res.status} ${r.type.split(';')[0]}`.trim();

// ---------------------------------------------------------------- wait for the site
if (waitSeconds > 0) {
  const deadline = Date.now() + waitSeconds * 1000;
  let last = '';
  for (;;) {
    try {
      const r = await get('/api/health');
      if (r.res.status === 200) break;
      last = describe(r);
    } catch (err) {
      last = err?.cause?.code ?? err?.message ?? String(err);
    }
    if (Date.now() > deadline) {
      console.error(`The site didn't answer at ${base}/api/health within ${waitSeconds} s (last: ${last}).`);
      console.error('Check DNS points at the server, ports 80/443 are open, and: docker compose -f deploy/docker-compose.yml logs');
      process.exit(1);
    }
    process.stdout.write('.');
    await sleep(3000);
  }
  process.stdout.write('\n');
}

console.log(`Boli smoke test: ${base}\n`);

// ---------------------------------------------------------------- API basics
let health;
await check('API is up (/api/health)', async () => {
  const r = await get('/api/health');
  health = r.json;
  if (r.res.status !== 200 || r.json?.ok !== true) return `expected 200 {ok:true}, got ${describe(r)}`;
});

await check('Database is reachable (/api/ready)', async () => {
  const r = await get('/api/ready');
  if (r.res.status !== 200 || r.json?.ok !== true) return `expected 200 {ok:true}, got ${describe(r)} ${r.text.slice(0, 120)}`;
});

await check('Company and grievance details are real (/api/platform)', async () => {
  const r = await get('/api/platform');
  if (r.res.status !== 200 || !r.json) return `expected 200 JSON, got ${describe(r)}`;
  const p = r.json;
  const placeholder = [];
  if (!p.companyLegalName || p.companyLegalName === 'Boli Marketplace') placeholder.push('COMPANY_LEGAL_NAME');
  if (!p.companyAddress || /not configured/i.test(p.companyAddress)) placeholder.push('COMPANY_ADDRESS');
  const exampleDomain = (e) => !e || /@(?:[\w-]+\.)*(?:example|test|invalid|localhost)(?:\.[a-z]+)?$/i.test(e);
  if (exampleDomain(p.supportEmail)) placeholder.push('SUPPORT_EMAIL');
  if (!p.grievanceOfficer?.name || /not configured/i.test(p.grievanceOfficer.name)) placeholder.push('GRIEVANCE_OFFICER_NAME');
  if (exampleDomain(p.grievanceOfficer?.email)) placeholder.push('GRIEVANCE_OFFICER_EMAIL');
  if (placeholder.length) return `still placeholders: ${placeholder.join(', ')}`;
  if (!p.termsVersion) return 'termsVersion missing';
  if (!p.supportPhone) return { warn: 'SUPPORT_PHONE is empty (the E-Commerce Rules expect a customer-care number)' };
});

await check('Unknown API routes answer JSON 404', async () => {
  const r = await get('/api/__smoke_missing_route');
  if (r.res.status !== 404 || !r.type.includes('json')) return `expected 404 JSON, got ${describe(r)}`;
});

await check('Private API needs a login (/api/me → 401)', async () => {
  const r = await get('/api/me');
  if (r.res.status !== 401) return `expected 401, got ${describe(r)}`;
});

await check('Login endpoint is alive (rejects a bad phone, sends no SMS)', async () => {
  const r = await get('/api/auth/otp/request', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ phone: '1' }),
  });
  if (r.res.status !== 400) return `expected 400 for an invalid phone, got ${describe(r)} ${r.text.slice(0, 120)}`;
});

await check('Live connection handshake (Socket.IO)', async () => {
  const r = await get('/socket.io/?EIO=4&transport=polling');
  if (r.res.status !== 200 || !r.text.startsWith('0{') || !r.text.includes('"sid"')) {
    return `expected an Engine.IO open packet, got ${describe(r)} ${r.text.slice(0, 80)}`;
  }
});

// ---------------------------------------------------------------- web app
let homeHtml = '';
await check('Home page (/)', async () => {
  const r = await get('/');
  homeHtml = r.text;
  if (r.res.status !== 200 || !r.type.includes('text/html')) return `expected 200 HTML, got ${describe(r)}`;
  if (!r.text.includes('id="root"')) return 'the HTML has no #root element (is the web build being served?)';
  if (!/property="og:title"/.test(r.text)) return { warn: 'no og:title tag (WhatsApp link previews)' };
});

await check('Security headers', async () => {
  const r = await get('/');
  const h = (k) => r.res.headers.get(k) ?? '';
  const missing = [];
  if (!h('content-security-policy').includes("default-src 'self'")) missing.push('Content-Security-Policy');
  if (h('x-content-type-options') !== 'nosniff') missing.push('X-Content-Type-Options');
  if (h('x-frame-options') !== 'DENY') missing.push('X-Frame-Options');
  if (!h('referrer-policy')) missing.push('Referrer-Policy');
  if (isHttps && !h('strict-transport-security')) missing.push('Strict-Transport-Security (is TRUST_PROXY right for your proxy?)');
  if (missing.length) return `missing: ${missing.join(', ')}`;
});

const pages = ['/search', '/login', '/contact', '/legal/terms', '/legal/privacy', '/legal/refunds', '/legal/shipping', '/legal/seller-terms', '/legal/prohibited-items'];
await check(`App and legal pages load (${pages.length} routes)`, async () => {
  const bad = [];
  for (const path of pages) {
    const r = await get(path);
    if (r.res.status !== 200 || !r.text.includes('id="root"')) bad.push(`${path} (${describe(r)})`);
  }
  if (bad.length) return `not served: ${bad.join(', ')}`;
});

await check('Built assets are served with long-term caching', async () => {
  const asset = homeHtml.match(/\/assets\/[\w.-]+\.js/)?.[0];
  if (!asset) return 'no /assets/*.js script found in the home page';
  const r = await get(asset);
  if (r.res.status !== 200) return `${asset}: ${describe(r)}`;
  const cc = r.res.headers.get('cache-control') ?? '';
  if (!/immutable|max-age=(\d{6,})/.test(cc)) return { warn: `${asset} Cache-Control is "${cc}"` };
});

await check('Service worker (/sw.js) is served fresh', async () => {
  const r = await get('/sw.js');
  if (r.res.status !== 200 || !/javascript/.test(r.type)) return `expected 200 JavaScript, got ${describe(r)}`;
  if (/immutable/.test(r.res.headers.get('cache-control') ?? '')) return { warn: 'sw.js is cached as immutable: app updates may not reach users' };
});

await check('App manifest (/manifest.webmanifest)', async () => {
  const r = await get('/manifest.webmanifest');
  if (r.res.status !== 200) return `expected 200, got ${describe(r)}`;
});

await check('robots.txt', async () => {
  const r = await get('/robots.txt');
  if (r.res.status !== 200 || !/user-agent/i.test(r.text)) return `expected 200 with User-agent rules, got ${describe(r)}`;
  if (!/sitemap:/i.test(r.text)) return { warn: 'robots.txt has no Sitemap: line' };
});

await check('sitemap.xml', async () => {
  const r = await get('/sitemap.xml');
  if (r.res.status !== 200 || !r.text.includes('<urlset')) return { warn: `expected an XML sitemap, got ${describe(r)}` };
  if (isHttps && !r.text.includes(`<loc>${base}`)) return { warn: `sitemap URLs don't start with ${base} (check PUBLIC_URL)` };
});

// ---------------------------------------------------------------- integrations (warnings)
await check('Live video (LiveKit) configured', async () => {
  if (health?.video !== true) return { warn: 'LiveKit is not configured: shows run with bidding and chat but no video' };
});

if (isHttps) {
  await check('DNS: A record only (no IPv6 AAAA record)', async () => {
    const host = new URL(base).hostname;
    const { resolve6 } = await import('node:dns/promises');
    const aaaa = await resolve6(host).catch(() => []);
    if (aaaa.length) {
      return {
        warn:
          `${host} has an AAAA (IPv6) record (${aaaa[0]}): delete it at your registrar. Docker forwards IPv6 visitors from one ` +
          'internal address, so they would share login limits and look like one person to the shill checks',
      };
    }
  });

  await check('http:// redirects to https://', async () => {
    const res = await fetch(base.replace(/^https:/, 'http:') + '/', { redirect: 'manual', signal: AbortSignal.timeout(15_000) });
    const to = res.headers.get('location') ?? '';
    if (![301, 302, 307, 308].includes(res.status) || !to.startsWith('https://')) {
      return { warn: `expected a redirect to https, got HTTP ${res.status} ${to}` };
    }
  });
}

// ---------------------------------------------------------------- report
for (const r of results) console.log(`  ${r.mark} ${r.name}${r.why ? ` — ${r.why}` : ''}`);
const failed = results.filter((r) => r.mark === '✗').length;
const warned = results.filter((r) => r.mark === '⚠').length;
console.log(`\n${results.length - failed - warned} passed, ${failed} failed, ${warned} to look at`);
process.exit(failed ? 1 : 0);
