import { Link } from 'react-router';
import type { Platform } from '../../lib/platform';
import { LegalPage, SupportContact, type LegalSection } from './LegalPage';
import { rulesOf } from './rules';

const summary = (p: Platform) => {
  const R = rulesOf(p);
  return (
  <>
    <p>
      Auction wins and purchases are final: there are no change-of-mind returns. You are protected if your order never arrives or is not as
      described, and your money stays in escrow until you have had {R.disputeWindowHours} hours after delivery to check it.
    </p>
    <p>
      Refunds go to your Boli wallet straight away, and you can withdraw that money to your UPI ID. If a seller misses the shipping deadline you
      can cancel for a full refund.
    </p>
  </>
  );
};

const sections = (p: Platform): LegalSection[] => {
  const R = rulesOf(p);
  return [
  {
    id: 'final',
    title: 'Wins and purchases are final',
    body: (
      <>
        <p>
          A winning bid or a “Buy now” purchase is a binding contract with the seller. Because items sell live, in seconds, to the highest bidder, you
          cannot cancel or return an item because you changed your mind, found it cheaper elsewhere or bid by mistake. Please check the lot, its
          condition and the shipping charge before you bid.
        </p>
        <p>The exceptions are the situations below, where you are entitled to a refund.</p>
      </>
    ),
  },
  {
    id: 'covered',
    title: 'What buyer protection covers',
    body: (
      <ul>
        <li>
          <strong>Not received:</strong> the parcel never arrived.
        </li>
        <li>
          <strong>Not as described:</strong> a different item, a different variant or edition, a wrong quantity, or condition clearly worse than
          described or shown on the stream.
        </li>
        <li>
          <strong>Damaged:</strong> the item arrived broken or damaged in transit.
        </li>
        <li>
          <strong>Counterfeit:</strong> the item is a fake, a reproduction or a re-sealed product sold as genuine.
        </li>
      </ul>
    ),
  },
  {
    id: 'late',
    title: 'If the seller doesn’t ship',
    body: (
      <ul>
        <li>Sellers must ship within {R.shipWithinHours} hours of the show ending. The ship-by date is shown on your order.</li>
        <li>
          If the seller misses that deadline, you can <strong>cancel the order</strong> from the order page and get a full refund, including
          shipping.
        </li>
        <li>
          If the order still hasn’t shipped {R.autoRefundAfterHours} hours after the deadline, we cancel it and refund you automatically.
        </li>
      </ul>
    ),
  },
  {
    id: 'report',
    title: 'How to report a problem',
    body: (
      <>
        <ol>
          <li>
            Open the order in <Link to="/orders">Orders</Link> and tap <strong>Report a problem</strong>. You can do this as soon as the order has
            shipped.
          </li>
          <li>
            For damaged, not-as-described and counterfeit items, report within <strong>{R.disputeWindowHours} hours of delivery</strong>. An
            order counts as delivered when the courier confirms it, when you tap “I received my order”, or automatically {R.autoDeliverDays} days after it
            shipped. If your parcel hasn’t arrived, report it as not received before then.
          </li>
          <li>
            Describe what is wrong and attach up to {R.evidencePhotos} clear photos: the item, the defect, the parcel and the shipping label. For
            valuable items we strongly recommend recording an unboxing video before opening the parcel.
          </li>
        </ol>
        <p>
          While an issue is open, the seller is not paid: the money stays in escrow. Keep the item and all packaging until the issue is closed.
        </p>
      </>
    ),
  },
  {
    id: 'decision',
    title: 'How we decide',
    body: (
      <>
        <p>
          The seller is told about your issue and can respond. Our team reviews the listing, the stream where we can, your evidence and the
          seller’s, and decides fairly on the facts. We aim to decide within 7 days. The outcome can be:
        </p>
        <ul>
          <li>a full refund of the order, including shipping;</li>
          <li>a partial refund (for example for one item of several, or a minor defect you agree to keep the item with); or</li>
          <li>no refund, when the evidence shows the item was as described. You can still raise a different issue within the window.</li>
        </ul>
        <p>
          We may ask you to send the item back before refunding. When the item was not as described, damaged or counterfeit, the seller pays for
          the return. Counterfeit items may be kept as evidence and reported. If you disagree with a decision, you can use the grievance process on
          our <Link to="/contact">Contact page</Link>.
        </p>
      </>
    ),
  },
  {
    id: 'wallet',
    title: 'Where refunds go',
    body: (
      <>
        <p>
          Every refund is credited to your <strong>Boli wallet</strong> as soon as it is approved, and you get a notification. You can use it to bid
          straight away, or withdraw it to a UPI ID in your name from the <Link to="/wallet">Wallet</Link>.
        </p>
        <p>
          A full refund includes the shipping charge. A partial refund covers the items concerned; the shipping charge is refunded when the whole
          order is.
        </p>
      </>
    ),
  },
  {
    id: 'topups',
    title: 'Wallet top-ups and withdrawals',
    body: (
      <ul>
        <li>Money in your wallet is yours. It never expires and is never forfeited.</li>
        <li>
          You can withdraw your available balance at any time (minimum {R.minWithdrawal}, maximum {R.maxWithdrawal} per request). Money
          held for active bids is available again once you are outbid or the lot ends.
        </li>
        <li>
          Money you <strong>added</strong> in the last {R.coolingDays} days can be used on Boli immediately, but can be withdrawn only after{' '}
          {R.coolingDays} days. This cooling period stops stolen cards and hijacked accounts from being cashed out. Refunds and sale proceeds
          are not subject to it.
        </li>
        <li>
          Our team sends withdrawals by UPI, usually within two working days. You can cancel a withdrawal until it has been sent, and the money
          returns to your wallet.
        </li>
        <li>
          If your bank was charged but the top-up did not reach your wallet, it is credited once the payment gateway confirms the payment, or your
          bank reverses the charge, usually within 5–7 working days. Contact us with the payment reference if it doesn’t.
        </li>
      </ul>
    ),
  },
  {
    id: 'cancel',
    title: 'Cancellations by a seller or by Boli',
    body: (
      <p>
        If a seller cancels your order, is suspended before shipping it, or we cancel an order because a listing broke our rules, you get a full
        refund to your wallet, including shipping.
      </p>
    ),
  },
  {
    id: 'help',
    title: 'Need help?',
    body: (
      <p>
        Write to <SupportContact p={p} /> with your order number. You can find it on the order page and on your order receipt.
      </p>
    ),
  },
  ];
};

export function RefundsPage() {
  return <LegalPage title="Refund & Cancellation" summary={summary} sections={sections} />;
}
