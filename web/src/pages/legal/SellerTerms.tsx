import { Link } from 'react-router';
import type { Platform } from '../../lib/platform';
import { GrievanceContact, LegalPage, operatorName, SupportContact, type LegalSection } from './LegalPage';
import { rupees } from '../../lib/format';
import { feeExample, rulesOf } from './rules';

const summary = (p: Platform) => {
  const R = rulesOf(p);
  return (
  <>
    <p>
      You sell in your own name; Boli runs the marketplace, takes payment from the buyer up front and holds it until delivery. After the{' '}
      {R.disputeWindowHours}-hour issue window we release your money minus our commission, {R.gstOnCommission} GST on that commission, and{' '}
      {R.tds} TDS.
    </p>
    <p>
      Ship within {R.shipWithinHours} hours, describe items honestly, and never sell fakes or bid on your own lots. Late shipping and upheld
      complaints earn strikes; {R.strikesToSuspend} strikes in {R.strikeWindowDays} days suspend your store automatically.
    </p>
  </>
  );
};

const sections = (p: Platform): LegalSection[] => {
  const R = rulesOf(p);
  // Worked out with the server's own rounding, so the example always matches a real statement.
  const ex = feeExample(R.raw);
  return [
  {
    id: 'agreement',
    title: 'This agreement',
    body: (
      <>
        <p>
          These Seller Terms are an agreement between you and <strong>{operatorName(p)}</strong> (“Boli”, “we”). They apply in addition to the{' '}
          <Link to="/legal/terms">Terms of Use</Link>, the <Link to="/legal/prohibited-items">Prohibited Items Policy</Link> and our other
          policies. You accept them when you apply to sell, and this version is <strong>{p.termsVersion}</strong>.
        </p>
        <p>
          You are an independent seller. You sell your items to buyers in your own name; Boli is the marketplace that connects you, collects the
          payment and holds it in escrow. Nothing in these terms makes you our employee, agent or partner.
        </p>
      </>
    ),
  },
  {
    id: 'eligibility',
    title: 'Who can sell, and the details buyers see',
    body: (
      <>
        <ul>
          <li>You must be 18 or older, with a valid PAN and a bank account in your own or your business’s name.</li>
          <li>
            Give your <strong>legal name</strong> exactly as on your PAN (or your business’s registered name), and register under GST where the law
            requires it. You are responsible for knowing whether it does; ask your CA if unsure.
          </li>
          <li>
            The Consumer Protection (E-Commerce) Rules, 2020 require us to show buyers who is selling. Your store profile shows your legal name, your
            GSTIN if you have one, and the city, state and PIN code of your pickup address. Your full pickup address appears only on the receipt for
            an order from you. Your phone number is never shown.
          </li>
          <li>We review every application and may ask for more documents. We may refuse or cancel an application without giving reasons.</li>
        </ul>
      </>
    ),
  },
  {
    id: 'listing',
    title: 'Listing and running shows',
    body: (
      <ul>
        <li>
          Sell only items you own and have in hand. Describe each lot honestly: the exact model, card, set, edition or variant, its condition and
          any flaw, and show it clearly on camera.
        </li>
        <li>
          Reproductions, reprints, customs and proxies may be listed only if the title says so plainly. Selling one as an original is counterfeiting.
        </li>
        <li>The starting price you set is binding, and <strong>you must honour every winning bid and every “Buy now” sale</strong>.</li>
        <li>
          Never bid on your own lots, ask anyone else to, or use another account or device to do so (shill bidding). We monitor device and network
          signals for this.
        </li>
        <li>
          Keep every sale on Boli. Do not share phone numbers, UPI IDs, links or social handles in titles, descriptions or chat, and do not invite
          buyers to deal outside Boli.
        </li>
        <li>Be respectful on stream and in chat. You are responsible for what appears in your show.</li>
      </ul>
    ),
  },
  {
    id: 'fees',
    title: 'Fees, GST and TDS',
    body: (
      <>
        <ul>
          <li>
            <strong>Commission</strong> is a percentage of the item price (the winning bid or “Buy now” price). It is not charged on shipping. Your
            rate is shown on your seller dashboard; the standard rate is {R.standardCommission}, and founding sellers may get a lower rate for a
            launch period. A rate change applies only to lots started after the change; existing orders keep the rate they were sold at.
          </li>
          <li>
            <strong>GST on commission:</strong> {R.gstOnCommission} GST is added to our commission. Your monthly statement includes a tax invoice
            for our platform services{p.gstin ? <>, issued under our GSTIN {p.gstin}</> : null}.
          </li>
          <li>
            <strong>TDS:</strong> as an e-commerce operator we deduct {R.tds} of the gross amount of each sale (items plus shipping, less refunds)
            under section 194-O of the Income-tax Act, 1961 (section 393 of the Income-tax Act, 2025 from 1 April 2026), deposit it with the
            government against your PAN, and it appears in your Form 26AS / annual information statement.
          </li>
        </ul>
        <p>
          <strong>Example</strong> at {R.standardCommission}: a {rupees(ex.items)} lot with {rupees(ex.shipping)} shipping. Commission{' '}
          {rupees(ex.commission)}, GST on it {rupees(ex.gst)}, TDS {rupees(ex.tds)} ({R.tds} of {rupees(ex.total)}). You receive {rupees(ex.net)}.
        </p>
      </>
    ),
  },
  {
    id: 'payouts',
    title: 'Getting paid',
    body: (
      <ul>
        <li>Buyers pay before you ship: the money for every order is already in escrow when the order appears in your dashboard.</li>
        <li>
          We release an order’s money to your Boli seller balance when it has been delivered and {R.disputeWindowHours} hours have passed
          without an open issue. An issue keeps the money in escrow until it is decided.
        </li>
        <li>
          We pay your balance to your registered bank account. Payouts pause for {R.bankChangeHoldHours} hours after you change bank details,
          and while your store is suspended.
        </li>
        <li>
          <strong>Monthly statements</strong> under Seller → Statements list every order released in the month with its commission, GST, TDS and
          your net amount, for your books and your CA.
        </li>
        <li>
          You are responsible for the GST on your own sales. Prices to buyers are GST-inclusive, and if you are GST-registered you must put your own
          tax invoice in the parcel.
        </li>
      </ul>
    ),
  },
  {
    id: 'shipping',
    title: 'Shipping duties',
    body: (
      <ul>
        <li>
          Ship every order within <strong>{R.shipWithinHours} hours of the show ending</strong>, to the address on the order only, and add the
          courier and tracking number in the app.
        </li>
        <li>Pack one parcel per buyer per show, to the standards in the <Link to="/legal/shipping">Shipping &amp; Delivery Policy</Link>.</li>
        <li>
          If you miss the deadline the buyer may cancel for a full refund, and orders still unshipped {R.autoRefundAfterHours} hours after it
          are refunded automatically.
        </li>
        <li>You are responsible for the parcel until it is delivered.</li>
      </ul>
    ),
  },
  {
    id: 'disputes',
    title: 'Issues, refunds and chargebacks',
    body: (
      <p>
        When a buyer raises an issue you are notified and can respond with your evidence (packing photos and videos help). Our decision under the{' '}
        <Link to="/legal/refunds">Refund &amp; Cancellation Policy</Link> is applied to the money in escrow. If a refund is due after your money was
        released, for example after a chargeback or a counterfeit found later, we may recover it from your future payouts. When an item is not as
        described, damaged or counterfeit, you pay for its return.
      </p>
    ),
  },
  {
    id: 'strikes',
    title: 'Strikes and suspension',
    body: (
      <>
        <ul>
          <li>
            You get a <strong>strike</strong> for shipping late (at most one a day), for upheld complaints such as not-as-described or counterfeit
            items, and for breaking these terms.
          </li>
          <li>
            <strong>{R.strikesToSuspend} strikes in {R.strikeWindowDays} days suspend your store automatically.</strong>
          </li>
          <li>
            We may suspend a store immediately for counterfeits, fraud, shill bidding, off-platform dealing, abuse, or when the law requires it.
          </li>
          <li>
            While suspended you cannot go live or schedule shows, and scheduled shows are cancelled. You keep access to your orders and must still
            ship the ones already paid, unless we refund those buyers. Payouts are held while suspended, and may be held longer to cover refunds and
            chargebacks.
          </li>
          <li>
            To appeal, write to <GrievanceContact p={p} />. Reinstatement is at our discretion.
          </li>
        </ul>
      </>
    ),
  },
  {
    id: 'counterfeits',
    title: 'Zero tolerance for counterfeits',
    body: (
      <p>
        Selling counterfeit or reproduction items as genuine, fake grading slabs, re-sealed or tampered sealed products, or items that infringe a
        trademark or copyright leads to immediate suspension, refunds to the buyers at your cost, withheld payouts and, where appropriate, a report
        to the authorities and the rights owner. When in doubt, don’t list it.
      </p>
    ),
  },
  {
    id: 'data',
    title: 'Buyer data',
    body: (
      <p>
        You receive a buyer’s name, address and phone number only to ship their order. Use them for nothing else: no marketing, no contact outside
        Boli, no sharing. Keep them secure and dispose of printed slips safely. You must handle this data as the Digital Personal Data Protection Act,
        2023 requires.
      </p>
    ),
  },
  {
    id: 'closing',
    title: 'Closing your store',
    body: (
      <p>
        You can stop selling at any time. Deleting your account closes your store; it is possible once you have no open orders, unsettled sales or
        live show. We may end this agreement under the suspension rules above. Duties about orders already sold, refunds and taxes continue after
        your store closes.
      </p>
    ),
  },
  {
    id: 'contact',
    title: 'Contact',
    body: (
      <p>
        Seller support: <SupportContact p={p} />.
      </p>
    ),
  },
  ];
};

export function SellerTermsPage() {
  return <LegalPage title="Seller Terms" summary={summary} sections={sections} />;
}
