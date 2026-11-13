// Contact us + Grievance Officer: the details the Consumer Protection (E-Commerce) Rules, 2020, the IT Rules,
// 2021 and the DPDP Act, 2023 require a marketplace to publish. Everything comes from GET /api/platform.
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { Card, ErrorState, TopBar } from '../components/ui';
import { usePlatform } from '../lib/platform';
import { LegalLinksBlock, MailLink, PhoneLink, PROSE } from './legal/LegalPage';

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="py-2.5 first:pt-0 last:pb-0">
      <dt className="text-xs font-semibold uppercase tracking-wide text-muted">{label}</dt>
      <dd className="mt-0.5 text-[15px] [overflow-wrap:anywhere] [&_a]:font-semibold [&_a]:text-brand [&_a]:underline [&_a]:underline-offset-2">
        {children}
      </dd>
    </div>
  );
}

export function ContactPage() {
  const { platform: p, ready, failed, retry } = usePlatform();
  const g = p.grievanceOfficer;
  // While loading: an ellipsis. Once loaded (or failed): say plainly that it isn't available.
  const missing = ready || failed ? <span className="text-muted">Not available right now</span> : <span className="text-muted">…</span>;

  return (
    <div>
      <TopBar title="Contact us" back />
      <div className="space-y-5 px-4 pb-10 pt-5">
        {failed && <ErrorState compact title="Couldn’t load our contact details." onRetry={retry} />}

        <section aria-labelledby="support-h">
          <h2 id="support-h" className="mb-2 text-lg font-bold">Help with an order or your account</h2>
          <Card className="p-4">
            <dl className="divide-y divide-line">
              <Row label="Email">{p.supportEmail ? <MailLink email={p.supportEmail} /> : missing}</Row>
              {p.supportPhone && (
                <Row label="Phone">
                  <PhoneLink phone={p.supportPhone} />
                </Row>
              )}
            </dl>
          </Card>
          <p className="mt-2 text-sm text-muted">
            We usually reply within one working day. For an order, include the order number from the order page so we can find it quickly.
          </p>
        </section>

        <section aria-labelledby="grievance-h">
          <h2 id="grievance-h" className="mb-2 text-lg font-bold">Grievance Officer</h2>
          <Card className="p-4">
            <dl className="divide-y divide-line">
              <Row label="Name">{g.name ?? missing}</Row>
              <Row label="Email">{g.email ? <MailLink email={g.email} /> : missing}</Row>
              {g.phone && (
                <Row label="Phone">
                  <PhoneLink phone={g.phone} />
                </Row>
              )}
            </dl>
          </Card>
          <div className={`mt-3 ${PROSE}`}>
            <p>
              If something went wrong and support hasn’t fixed it, or you have a complaint about a seller, a listing, a decision we made or how we
              handle your personal data, write to the Grievance Officer. We <strong>acknowledge every complaint within 48 hours</strong> and{' '}
              <strong>resolve it within one month</strong> of receiving it, as the Consumer Protection (E-Commerce) Rules, 2020 and the Information
              Technology (Intermediary Guidelines and Digital Media Ethics Code) Rules, 2021 require.
            </p>
            <p>Please include:</p>
            <ul>
              <li>the mobile number your Boli account uses;</li>
              <li>the order number, show or seller concerned, if any;</li>
              <li>what happened, with any screenshots or photos; and</li>
              <li>what you would like us to do.</li>
            </ul>
            <p>
              If you are not satisfied with our response, you can contact the National Consumer Helpline (dial 1915 or visit consumerhelpline.gov.in)
              or a Consumer Disputes Redressal Commission. Complaints about personal data can be taken to the Data Protection Board of India.
            </p>
          </div>
        </section>

        <section aria-labelledby="company-h">
          <h2 id="company-h" className="mb-2 text-lg font-bold">Company details</h2>
          <Card className="p-4">
            <dl className="divide-y divide-line">
              <Row label="Operated by">{p.companyLegalName ?? missing}</Row>
              <Row label="Registered address">{p.companyAddress ? <span className="whitespace-pre-line">{p.companyAddress}</span> : missing}</Row>
              {p.cin && <Row label="CIN">{p.cin}</Row>}
              {p.gstin && <Row label="GSTIN">{p.gstin}</Row>}
            </dl>
          </Card>
          <p className="mt-2 text-sm text-muted">
            Boli is a marketplace: items are sold by independent sellers, whose legal name, location and GSTIN are on their store page. See the{' '}
            <Link to="/legal/terms" className="font-semibold text-brand underline underline-offset-2">
              Terms of Use
            </Link>
            .
          </p>
        </section>

        <LegalLinksBlock current="/contact" />
      </div>
    </div>
  );
}
