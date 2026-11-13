// Shared layout of the policy pages: "Last updated", a short summary, a table of contents, numbered sections
// and links to the other policies. The text itself lives in one file per policy and is built from the
// platform details (company name, address, contacts) so nothing about the operator is hard-coded.
import { useEffect, type MouseEvent, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router';
import { ErrorState, TopBar } from '../../components/ui';
import { formatPolicyDate, LEGAL_LINKS, usePlatform, type Platform } from '../../lib/platform';

export interface LegalSection {
  /** Anchor id (stable: other pages and support replies link to it). */
  id: string;
  title: string;
  body: ReactNode;
}

/** Typography for policy text: readable size and line height, lists, links, and long emails that wrap at 360px. */
export const PROSE =
  'space-y-3 text-[15px] leading-7 text-white/80 [overflow-wrap:anywhere] ' +
  '[&_a]:font-semibold [&_a]:text-brand [&_a]:underline [&_a]:underline-offset-2 ' +
  '[&_strong]:font-semibold [&_strong]:text-white ' +
  '[&_ul]:list-disc [&_ul]:space-y-1.5 [&_ul]:pl-5 [&_ol]:list-decimal [&_ol]:space-y-1.5 [&_ol]:pl-5 ' +
  '[&_h3]:pt-2 [&_h3]:text-base [&_h3]:font-semibold [&_h3]:text-white';

/** Sections from which a table of contents is worth showing. */
const TOC_FROM = 4;

/** "the company that operates Boli" until the legal name is known. */
export const operatorName = (p: Platform) => p.companyLegalName ?? 'the company that operates Boli';

export function MailLink({ email, fallback = 'our support team' }: { email: string | null; fallback?: string }) {
  return email ? <a href={`mailto:${email}`}>{email}</a> : <>{fallback}</>;
}

export function PhoneLink({ phone }: { phone: string | null }) {
  if (!phone) return null;
  return <a href={`tel:${phone.replace(/[^\d+]/g, '')}`}>{phone}</a>;
}

/** How to reach support in one phrase: "support@… or +91 …", or the Contact page while details are missing. */
export function SupportContact({ p }: { p: Platform }) {
  if (!p.supportEmail) return <Link to="/contact">our Contact page</Link>;
  return (
    <>
      <MailLink email={p.supportEmail} />
      {p.supportPhone ? (
        <>
          {' '}or <PhoneLink phone={p.supportPhone} />
        </>
      ) : null}
    </>
  );
}

/** "Name (email)" of the Grievance Officer, or a pointer to the Contact page. */
export function GrievanceContact({ p }: { p: Platform }) {
  const g = p.grievanceOfficer;
  if (!g.name && !g.email) return <Link to="/contact">the Grievance Officer named on our Contact page</Link>;
  return (
    <>
      our Grievance Officer{g.name ? <>, {g.name}</> : null}
      {g.email ? (
        <>
          {' '}(<MailLink email={g.email} />)
        </>
      ) : null}
    </>
  );
}

export function LegalPage({
  title,
  summary,
  sections,
}: {
  title: string;
  /** "In short": two or three plain sentences above the full text. */
  summary: (p: Platform) => ReactNode;
  sections: (p: Platform) => LegalSection[];
}) {
  const { platform: p, failed, retry } = usePlatform();
  const list = sections(p);
  const { hash, pathname } = useLocation();

  // A link to /legal/terms#wallet: this page loads on demand, so the browser's own jump to the anchor
  // happened before the section existed. Scroll once it's rendered.
  // A mangled fragment (a link cut short mid-escape, e.g. "#%E0%A4") must not crash the page: decodeURIComponent
  // throws on it, so such a fragment is simply ignored.
  useEffect(() => {
    let id = '';
    try {
      id = decodeURIComponent(hash.replace(/^#/, ''));
    } catch {
      return;
    }
    if (id) document.getElementById(id)?.scrollIntoView();
  }, [hash]);

  // A table-of-contents tap: scroll there and move focus to the heading, and put the anchor in the address bar
  // with replaceState, so the router's history entry (and with it the Back button) stays as it was.
  const jump = (e: MouseEvent<HTMLAnchorElement>, id: string) => {
    const target = document.getElementById(id);
    if (!target) return;
    e.preventDefault();
    const reduce = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    target.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' });
    document.getElementById(`${id}-h`)?.focus({ preventScroll: true });
    try {
      window.history.replaceState(window.history.state, '', `#${id}`);
    } catch {
      /* sandboxed frame */
    }
  };

  return (
    <div>
      <TopBar title={title} back />
      <article className="px-4 pb-10 pt-5">
        <p className="text-sm text-muted">
          Last updated <time dateTime={p.policiesUpdatedAt}>{formatPolicyDate(p.policiesUpdatedAt)}</time>
        </p>
        {failed && (
          <div className="mt-3">
            <ErrorState compact title="Couldn’t load our company details. Contact details may be missing below." onRetry={retry} />
          </div>
        )}
        <div className="mt-4 rounded-2xl border border-line bg-panel p-4">
          <h2 className="text-xs font-bold uppercase tracking-wide text-muted">In short</h2>
          <div className={`mt-2 ${PROSE}`}>{summary(p)}</div>
        </div>

        {list.length >= TOC_FROM && (
          <nav aria-label="On this page" className="mt-5 rounded-2xl border border-line p-4">
            <h2 className="text-xs font-bold uppercase tracking-wide text-muted">On this page</h2>
            <ol className="mt-2 space-y-1 text-[15px]">
              {list.map((s, i) => (
                <li key={s.id} className="flex gap-2">
                  <span className="w-6 shrink-0 text-right tabular-nums text-muted">{i + 1}.</span>
                  <a href={`#${s.id}`} onClick={(e) => jump(e, s.id)} className="min-w-0 py-0.5 text-white/90 underline-offset-2 hover:text-brand hover:underline">
                    {s.title}
                  </a>
                </li>
              ))}
            </ol>
          </nav>
        )}

        <div className="mt-6 space-y-8">
          {list.map((s, i) => (
            <section key={s.id} id={s.id} aria-labelledby={`${s.id}-h`} className="scroll-mt-20">
              <h2 id={`${s.id}-h`} tabIndex={-1} className="mb-2 text-lg font-bold leading-snug text-white outline-none">
                <span className="text-muted">{i + 1}.</span> {s.title}
              </h2>
              <div className={PROSE}>{s.body}</div>
            </section>
          ))}
        </div>

        <LegalLinksBlock current={pathname} />
      </article>
    </div>
  );
}

/** "More policies" list at the end of every legal page and the Contact page. */
export function LegalLinksBlock({ current }: { current?: string }) {
  return (
    <nav aria-label="Policies" className="mt-10 border-t border-line pt-5">
      <h2 className="text-xs font-bold uppercase tracking-wide text-muted">More from Boli</h2>
      <ul className="mt-2 grid grid-cols-1 gap-x-4 sm:grid-cols-2">
        {LEGAL_LINKS.filter((l) => l.to !== current).map((l) => (
          <li key={l.to}>
            <Link to={l.to} className="block py-2 text-[15px] font-semibold text-white/90 hover:text-brand">
              {l.label}
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}
