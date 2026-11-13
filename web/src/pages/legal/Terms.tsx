import { Link } from 'react-router';
import type { Platform } from '../../lib/platform';
import { GrievanceContact, LegalPage, operatorName, SupportContact, type LegalSection } from './LegalPage';
import { rulesOf } from './rules';

const summary = (p: Platform) => {
  const R = rulesOf(p);
  return (
  <>
    <p>
      Boli is a marketplace where independent sellers run live auctions of diecast models and trading cards. {operatorName(p)} runs the
      platform; the item is sold to you by the seller.
    </p>
    <p>
      A bid is a promise to buy. The money for your bids is held in your Boli wallet, and a seller is paid only after your order is delivered
      and the {R.disputeWindowHours}-hour issue window has passed. You must be 18 or older, and deals must stay on Boli.
    </p>
  </>
  );
};

const sections = (p: Platform): LegalSection[] => {
  const R = rulesOf(p);
  return [
  {
    id: 'about',
    title: 'About Boli and these terms',
    body: (
      <>
        <p>
          Boli (the website, the installable app and every related service) is operated by <strong>{operatorName(p)}</strong>
          {p.companyAddress ? <>, with its registered office at {p.companyAddress}</> : null}
          {p.cin ? <> (CIN {p.cin})</> : null} (“Boli”, “we”, “us”).
        </p>
        <p>
          These Terms of Use are a contract between you and us. They apply whenever you browse, sign in, bid, buy, chat or sell on Boli. The{' '}
          <Link to="/legal/privacy">Privacy Policy</Link>, <Link to="/legal/refunds">Refund &amp; Cancellation Policy</Link>,{' '}
          <Link to="/legal/shipping">Shipping &amp; Delivery Policy</Link> and <Link to="/legal/prohibited-items">Prohibited Items Policy</Link>{' '}
          form part of these terms. Sellers also accept the <Link to="/legal/seller-terms">Seller Terms</Link>.
        </p>
        <p>
          You accept these terms when you sign in with your mobile number. This is version <strong>{p.termsVersion}</strong>.
        </p>
      </>
    ),
  },
  {
    id: 'intermediary',
    title: 'Boli is a marketplace, not the seller',
    body: (
      <>
        <p>
          Boli is an <strong>intermediary</strong> under section 2(1)(w) of the Information Technology Act, 2000 and a{' '}
          <strong>marketplace e-commerce entity</strong> under the Consumer Protection (E-Commerce) Rules, 2020. Items on Boli are listed, described,
          priced and sold by independent sellers. When you win a lot or buy an item, the contract of sale is between you and that seller.
        </p>
        <p>
          We do not own, inspect or take possession of the items, and we do not set their prices. We do hold the payment until delivery and run the
          buyer protection described in the <Link to="/legal/refunds">Refund &amp; Cancellation Policy</Link>.
        </p>
        <p>
          Every seller’s profile shows their legal name, the city, state and PIN code they ship from, and their GSTIN where they have one, so you
          know whom you are buying from. We follow the due-diligence duties of the Information Technology (Intermediary Guidelines and Digital
          Media Ethics Code) Rules, 2021, including removing unlawful content when we are required to.
        </p>
      </>
    ),
  },
  {
    id: 'eligibility',
    title: 'Who can use Boli, and your account',
    body: (
      <>
        <ul>
          <li>
            You must be <strong>18 or older</strong> and able to enter into a binding contract under the Indian Contract Act, 1872. Bidding and
            buying are blocked until you confirm you are 18+.
          </li>
          <li>You sign in with an Indian mobile number verified by a one-time password (OTP). One person, one account.</li>
          <li>Keep your name and delivery address accurate. Sellers use the address on your order to ship to you.</li>
          <li>
            You are responsible for everything done through your account. Never share an OTP with anyone, including people who claim to be from
            Boli: we will never ask for it.
          </li>
          <li>We may ask you to verify your identity or details before you can bid, withdraw money or sell.</li>
        </ul>
      </>
    ),
  },
  {
    id: 'bidding',
    title: 'How bidding and buying work',
    body: (
      <>
        <ul>
          <li>
            In a live show the seller puts one lot up at a time with a countdown timer. <strong>Every bid is a binding offer to buy</strong> the lot
            at that price. Bids cannot be withdrawn.
          </li>
          <li>
            When the timer ends, the highest bid wins and a contract to buy is formed between the winner and the seller. A bid in the last{' '}
            {R.antiSnipeSeconds} seconds puts the timer back to {R.antiSnipeSeconds} seconds, so everyone gets a fair chance to respond.
          </li>
          <li>
            With an auto-bid you set your maximum and Boli bids for you, one step at a time, only as far as needed to keep you in the lead. You are
            bound by every bid placed for you up to that maximum.
          </li>
          <li>“Buy now” items are sold the moment you confirm the purchase.</li>
          <li>
            Prices are in Indian rupees and include GST where it applies. The show’s shipping charge is shown before you bid and is charged once
            per seller per show (see the <Link to="/legal/shipping">Shipping &amp; Delivery Policy</Link>).
          </li>
          <li>
            If a lot is stopped before it sells (for example after a technical fault, or because we suspect shill bidding), no sale is made
            and any money held for it is released.
          </li>
        </ul>
      </>
    ),
  },
  {
    id: 'wallet',
    title: 'Your Boli wallet and money holds',
    body: (
      <>
        <p>Bids and purchases are paid from your Boli wallet, so a winning bid is always paid for.</p>
        <ul>
          <li>
            You add money to the wallet by UPI, card or net banking through our payment gateway. Your card number and UPI PIN go only to the
            gateway; we never see them.
          </li>
          <li>
            When you bid, the bid amount (plus the show’s shipping charge if this would be your first item from that show) is <strong>held</strong>{' '}
            in your wallet. If someone outbids you, the hold is released at once.
          </li>
          <li>
            When you win or buy, the held money moves into <strong>escrow</strong> for that order. The seller is paid from escrow only after the order
            is delivered and the {R.disputeWindowHours}-hour issue window has passed without an open issue.
          </li>
          <li>
            You can withdraw your available balance to a UPI ID in your name (minimum {R.minWithdrawal}, maximum {R.maxWithdrawal} per
            request). Money you added in the last{' '}
            {R.coolingDays} days can be spent on Boli straight away but can be withdrawn only after those {R.coolingDays} days. This stops
            stolen cards and accounts being cashed out through Boli.
          </li>
          <li>
            The wallet holds money only for buying on Boli. It is not a bank account, it earns no interest and it cannot be transferred to another
            user. Your money is never forfeited: you can withdraw it as described above.
          </li>
        </ul>
      </>
    ),
  },
  {
    id: 'bid-limits',
    title: 'Bid limits',
    body: (
      <>
        <p>
          To protect sellers from unpaid wins and buyers from runaway spending in the excitement of a live show, every account has an{' '}
          <strong>exposure limit</strong>: the total of your active bid holds and your orders that have not been delivered yet.
        </p>
        <ul>
          <li>New accounts: {R.defaultBidLimit}.</li>
          <li>
            After {R.trustedAfterOrders} delivered orders of {R.trustedOrderMin} or more from at least two different sellers:{' '}
            {R.trustedBidLimit}.
          </li>
          <li>We may set a higher or lower limit for an account based on its history, and we may lower it while we look into suspected misuse.</li>
        </ul>
        <p>A bid that would take you over your limit is refused. Your remaining room is shown when you bid.</p>
      </>
    ),
  },
  {
    id: 'conduct',
    title: 'What is not allowed',
    body: (
      <>
        <p>You must not, and must not help anyone else to:</p>
        <ul>
          <li>
            <strong>Shill bid</strong>: bid on your own lots, bid for or with a seller to push the price up, or use a second account, a family
            member’s account or a shared device to do so. We use device and network signals to detect linked accounts.
          </li>
          <li>Collude with other bidders to keep prices down, or bid with no intention of paying.</li>
          <li>
            <strong>Deal off Boli</strong>: arrange to buy or sell outside Boli an item you found on Boli, or share phone numbers, UPI IDs, links or
            social handles in chat, titles or messages to move a sale elsewhere. Off-platform deals get no buyer protection, and we block contact
            details in public text for that reason.
          </li>
          <li>Harass, threaten or abuse anyone, or post hateful, sexual, misleading or unlawful content in chat or reviews.</li>
          <li>Impersonate a person, seller or Boli, or open more accounts to get around a limit, a block or a suspension.</li>
          <li>Use bots, scripts or scrapers, or interfere with or probe the security of the service.</li>
          <li>
            List, sell or buy anything on the <Link to="/legal/prohibited-items">Prohibited Items</Link> list.
          </li>
        </ul>
      </>
    ),
  },
  {
    id: 'content',
    title: 'Chat, reviews and other content',
    body: (
      <>
        <p>
          Shows are broadcast live. Chat messages are visible to everyone watching that show, together with your handle. Reviews you leave are
          shown on the seller’s profile.
        </p>
        <p>
          You keep ownership of what you post, and you allow us to display it on Boli and to keep it as long as we need it for moderation, disputes
          and legal compliance. We may remove any content that breaks these terms or the law. You can report a show from inside it, or write to us;
          reports are reviewed by our team.
        </p>
      </>
    ),
  },
  {
    id: 'suspension',
    title: 'Limits, suspension and closing your account',
    body: (
      <>
        <p>
          If you break these terms, if we suspect fraud, or if the law requires it, we may warn you, remove content, cancel bids or orders, lower
          your bid limit, or suspend or close your account. Where we can, we tell you why and how to appeal through our{' '}
          <Link to="/contact">grievance process</Link>.
        </p>
        <p>
          A suspended buyer can still see their orders, confirm deliveries, cancel late orders and raise issues, so money already paid stays
          protected. Open orders are completed or refunded under the <Link to="/legal/refunds">Refund &amp; Cancellation Policy</Link>.
        </p>
        <p>
          You can close your account at any time from <strong>Me → Delete account</strong>, once you have no open orders, open disputes, active
          bids, wallet balance or pending withdrawals (and, if you sell, no unshipped orders, unpaid earnings or live show). A suspended account
          can’t be deleted from the app; write to our <Link to="/contact">Grievance Officer</Link> instead. Records that the law requires us to
          keep are retained as described in the <Link to="/legal/privacy">Privacy Policy</Link>.
        </p>
      </>
    ),
  },
  {
    id: 'liability',
    title: 'Our responsibility to you',
    body: (
      <>
        <p>
          We work hard to keep Boli running, but live video and auctions depend on networks and devices outside our control. We do not promise that
          the service will always be available or free of errors, and a lot may be stopped if a stream or connection fails.
        </p>
        <p>
          Sellers are responsible for their items, descriptions and shipping. To the extent the law allows, we are not liable for indirect or
          consequential losses, and our total liability for any claim about an order is limited to the amount you paid for that order. Nothing in
          these terms limits rights you have under the Consumer Protection Act, 2019 that cannot be limited by contract.
        </p>
      </>
    ),
  },
  {
    id: 'changes',
    title: 'Changes to these terms',
    body: (
      <p>
        We may update these terms when our service or the law changes. The date at the top of this page shows the latest version. We will tell you
        in the app before a material change takes effect, and where the law requires it we will ask you to accept the new version. If you keep using
        Boli after a change takes effect, the new terms apply.
      </p>
    ),
  },
  {
    id: 'law',
    title: 'Governing law and disputes',
    body: (
      <>
        <p>
          These terms are governed by the laws of India. Please raise any complaint with <GrievanceContact p={p} /> first; we acknowledge complaints
          within 48 hours and aim to resolve them within one month.
        </p>
        <p>
          Subject to that, the courts at the place of our registered office have exclusive jurisdiction. This does not affect your right to approach
          a Consumer Disputes Redressal Commission or the National Consumer Helpline (dial 1915 or visit consumerhelpline.gov.in).
        </p>
      </>
    ),
  },
  {
    id: 'contact',
    title: 'Contact',
    body: (
      <p>
        Questions about these terms: <SupportContact p={p} />. Full contact and grievance details are on our <Link to="/contact">Contact page</Link>.
      </p>
    ),
  },
  ];
};

export function TermsPage() {
  return <LegalPage title="Terms of Use" summary={summary} sections={sections} />;
}
