import { Link } from 'react-router';
import type { Platform } from '../../lib/platform';
import { LegalPage, SupportContact, type LegalSection } from './LegalPage';
import { rulesOf } from './rules';

const summary = (p: Platform) => {
  const R = rulesOf(p);
  return (
  <>
    <p>
      Each seller ships your items themselves, within {R.shipWithinHours} hours of the show ending, in one parcel per show. You pay the show’s
      shipping charge once per seller per show, however many lots you win.
    </p>
    <p>You get a tracking number when it ships. Boli delivers within India only, and all orders are prepaid from your wallet.</p>
  </>
  );
};

const sections = (p: Platform): LegalSection[] => {
  const R = rulesOf(p);
  return [
  {
    id: 'who',
    title: 'Who ships your order',
    body: (
      <p>
        Items are shipped by the seller you bought from, from the pickup address they registered with us. The city, state and PIN code they ship
        from are shown on their profile. Boli does not store or handle the items.
      </p>
    ),
  },
  {
    id: 'charges',
    title: 'Shipping charges',
    body: (
      <>
        <ul>
          <li>
            Each show has one flat shipping charge set by the seller (at most {R.maxShippingFee}). It is shown in the show before you bid and on
            your order.
          </li>
          <li>
            <strong>You pay it once per seller per show.</strong> Everything you win or buy in the same show is packed together and shipped in one
            parcel, whether it is one lot or twenty.
          </li>
          <li>The charge is part of your order total and is included in the money held for your first bid in a show.</li>
          <li>Cash on delivery is not available: every order is prepaid from your Boli wallet.</li>
        </ul>
      </>
    ),
  },
  {
    id: 'dispatch',
    title: 'When your order ships',
    body: (
      <>
        <p>
          Sellers must hand your parcel to a courier within <strong>{R.shipWithinHours} hours of the show ending</strong>. The exact ship-by
          date and time are shown on your order.
        </p>
        <p>
          If the seller misses it, you can cancel the order for a full refund, and an order still unshipped {R.autoRefundAfterHours} hours after
          the deadline is refunded automatically. See the <Link to="/legal/refunds">Refund &amp; Cancellation Policy</Link>.
        </p>
      </>
    ),
  },
  {
    id: 'address',
    title: 'Where we deliver',
    body: (
      <ul>
        <li>We deliver to addresses in India only, at PIN codes our courier partners serve.</li>
        <li>
          Your order is shipped to the delivery address on your account at the moment the order is created. Keep it up to date in{' '}
          <Link to="/me/address">Me → Delivery address</Link> before you bid.
        </li>
        <li>
          Need to correct the address after winning? Contact us before the order ships; once it has shipped we cannot redirect it.
        </li>
      </ul>
    ),
  },
  {
    id: 'tracking',
    title: 'Tracking',
    body: (
      <p>
        When the seller ships, they add the courier name and tracking number to your order. We notify you, and you can follow the parcel from the
        order page in <Link to="/orders">Orders</Link>. Most parcels arrive 2–7 working days after dispatch; remote areas can take longer.
      </p>
    ),
  },
  {
    id: 'delivery',
    title: 'Delivery and confirmation',
    body: (
      <>
        <p>An order is marked delivered when any of these happens first:</p>
        <ul>
          <li>the courier confirms delivery;</li>
          <li>you tap “I received my order” on the order; or</li>
          <li>{R.autoDeliverDays} days have passed since it shipped with no delivery confirmation.</li>
        </ul>
        <p>
          From delivery you have <strong>{R.disputeWindowHours} hours</strong> to report a damaged, wrong or counterfeit item. After that the
          seller is paid. If your parcel hasn’t arrived, report it as not received from the order page, which you can do any time after it ships.
        </p>
      </>
    ),
  },
  {
    id: 'packing',
    title: 'Packing standards for sellers',
    body: (
      <>
        <p>Collectibles are fragile and condition is value, so sellers must pack every parcel to this standard:</p>
        <ul>
          <li>
            <strong>Trading cards:</strong> each card in a penny sleeve and a top loader or semi-rigid holder, graded slabs in bubble wrap, all in a
            rigid mailer or box. Never loose in an envelope.
          </li>
          <li>
            <strong>Diecast models:</strong> in their original box or blister where there is one, wrapped in bubble wrap, inside a corrugated outer
            box with padding so nothing moves.
          </li>
          <li>Sealed products stay sealed. Multiple items are packed so they cannot rub against each other.</li>
          <li>The packing slip from Boli goes in the parcel. For valuable items we recommend a packing video.</li>
        </ul>
        <p>The seller is responsible for the item until it is delivered, including loss or damage in transit.</p>
      </>
    ),
  },
  {
    id: 'help',
    title: 'Questions',
    body: (
      <p>
        For anything about a delivery, write to <SupportContact p={p} /> with your order number.
      </p>
    ),
  },
  ];
};

export function ShippingPage() {
  return <LegalPage title="Shipping & Delivery" summary={summary} sections={sections} />;
}
