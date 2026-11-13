import { Link } from 'react-router';
import type { Platform } from '../../lib/platform';
import { GrievanceContact, LegalPage, operatorName, SupportContact, type LegalSection } from './LegalPage';
import { rulesOf } from './rules';

/** 3 -> "3 times a day", 1 -> "once a day". */
const timesADay = (n: number) => (n === 1 ? 'once a day' : `${n} times a day`);

const summary = () => (
  <>
    <p>
      We collect what we need to run live auctions safely: your mobile number, your delivery address, what you bid on and buy, your chat messages,
      and technical signals such as a device ID and IP address that help us stop fraud.
    </p>
    <p>
      The seller of your order sees your delivery details so they can ship to you. We never sell your data. You can download your data or delete
      your account from the <strong>Me</strong> tab at any time.
    </p>
  </>
);

const sections = (p: Platform): LegalSection[] => {
  // The limits the server enforces (GET /api/platform rules, round 5), else the bundled 3 and 5.
  const R = rulesOf(p);
  return [
  {
    id: 'who',
    title: 'Who we are',
    body: (
      <>
        <p>
          Boli is operated by <strong>{operatorName(p)}</strong>
          {p.companyAddress ? <>, {p.companyAddress}</> : null}. For the personal data described here we are the{' '}
          <strong>data fiduciary</strong> under the Digital Personal Data Protection Act, 2023 (“DPDP Act”).
        </p>
        <p>
          This notice explains what personal data we process, why, who we share it with, how long we keep it and how you can exercise your rights.
          It also meets our duties under the Information Technology Act, 2000 and the rules made under it.
        </p>
      </>
    ),
  },
  {
    id: 'collect',
    title: 'What we collect',
    body: (
      <>
        <h3>You give us</h3>
        <ul>
          <li>
            <strong>Account:</strong> your mobile number (verified by OTP), name, Boli handle, the categories you collect, and your confirmation
            that you are 18 or older.
          </li>
          <li>
            <strong>Delivery address:</strong> the name, phone number, address, city, state and PIN code you enter for shipping.
          </li>
          <li>
            <strong>What you do on Boli:</strong> bids and auto-bids, purchases and orders, saved lots, sellers you follow, reviews, reports you
            file, issues you raise and the photos you attach to them.
          </li>
          <li>
            <strong>Chat:</strong> messages and reactions you send in live shows.
          </li>
          <li>
            <strong>Wallet and payouts:</strong> top-ups, holds, refunds and withdrawals, the payment reference our gateway returns, and the UPI ID
            you withdraw to.
          </li>
          <li>
            <strong>Sellers also give us:</strong> legal name, PAN, GSTIN (if any), bank account details (the account number is stored encrypted),
            pickup address and pickup contact number.
          </li>
        </ul>
        <h3>Collected automatically</h3>
        <ul>
          <li>
            <strong>Device ID:</strong> a random identifier your browser stores for Boli. It is not a fingerprint and says nothing about you; it lets
            us notice, for example, a bidder using the seller’s own phone.
          </li>
          <li>
            <strong>Network and log data:</strong> IP address, browser and operating system, and the time of sign-ins, bids and other actions.
          </li>
          <li>
            <strong>Push subscription:</strong> if you turn on notifications, the delivery address your browser’s push service gives us.
          </li>
        </ul>
        <p>
          We do not receive your card number, CVV, net-banking password or UPI PIN: those go only to the payment gateway. We do not collect your
          contacts, photos library, precise location or microphone. Sellers’ cameras and microphones are used only while they broadcast a show.
        </p>
      </>
    ),
  },
  {
    id: 'purposes',
    title: 'Why we use it',
    body: (
      <>
        <ul>
          <li>To create your account, sign you in by OTP and keep your account secure.</li>
          <li>To run shows and auctions: show bids live, decide winners, apply bid limits and hold money for bids.</li>
          <li>To take payments, move money into escrow, pay sellers, process refunds and withdrawals.</li>
          <li>To get your order to you: the seller and the courier need your delivery details.</li>
          <li>To run buyer protection: review issues, disputes and the evidence attached to them.</li>
          <li>
            To prevent fraud and abuse: detect shill bidding and linked accounts, filter contact details out of public text, moderate chat and act on
            reports.
          </li>
          <li>To tell you what matters: outbid alerts, wins, order updates and reminders for shows you follow (in the app and, if you allow, by push).</li>
          <li>
            To meet legal duties: tax records (GST and income-tax, including TDS for sellers), seller verification, and lawful requests from
            authorities.
          </li>
          <li>To fix problems and improve Boli, using aggregated or de-identified data where we can.</li>
        </ul>
        <p>
          We process your data on the basis of the consent you give when you sign in, and for the legitimate uses the DPDP Act allows, such as
          meeting a legal obligation. We do not use your data for third-party advertising.
        </p>
      </>
    ),
  },
  {
    id: 'sharing',
    title: 'Who we share it with',
    body: (
      <>
        <ul>
          <li>
            <strong>The seller of your order</strong> gets the name, address and phone number on your delivery address, only to pack and ship that
            order. Sellers must not use it for anything else.
          </li>
          <li>
            <strong>Other users</strong> see your handle, your chat messages in a show and your reviews. They never see your phone number or
            address.
          </li>
          <li>
            <strong>Payment gateway</strong> (Razorpay) to process top-ups and send payouts and withdrawals.
          </li>
          <li>
            <strong>Courier and logistics partners</strong> receive the delivery details printed on the shipping label.
          </li>
          <li>
            <strong>Service providers</strong> who host and run Boli for us under contract: cloud hosting and storage, live-video streaming, SMS for
            OTPs, push notification services run by browser makers, and error monitoring. They may use the data only to provide their service to
            us.
          </li>
          <li>
            <strong>Authorities</strong>, when the law requires it: for example tax authorities, or police and courts with a valid legal order.
          </li>
        </ul>
        <p>
          <strong>We do not sell your personal data.</strong> Buyers see a seller’s legal name, GSTIN and city, state and PIN code because the
          Consumer Protection (E-Commerce) Rules, 2020 require it; a seller’s full pickup address appears only on the receipt for an order from
          them, and phone numbers never appear.
        </p>
      </>
    ),
  },
  {
    id: 'retention',
    title: 'How long we keep it',
    body: (
      <>
        <ul>
          <li>
            <strong>Your account</strong> is kept while you use Boli.
          </li>
          <li>
            <strong>When you delete your account</strong>, your name, handle and phone number are replaced (your handle becomes “deleted_…” and
            your name “Deleted user”), your saved address is removed, and your sessions, devices, push subscriptions, follows, saved items, max
            bids, show reminders and in-app notifications are deleted. Your phone number is freed, so you can sign up again later as a new
            account.
          </li>
          <li>
            <strong>Orders, receipts, wallet and payout records</strong> are kept for 8 years after deletion, because GST and income-tax law
            require us to keep accounts and records for that long. The delivery name and address on each order stay on that order’s record and
            receipt, but they are no longer linked to an account. A seller’s legal name, PAN, GSTIN and pickup address stay on their sales records
            and statements for the same reason.
          </li>
          <li>
            <strong>Chat messages, reviews and bid records</strong> (including the IP address and device ID recorded with each bid) stay, because
            other people’s auctions, orders and our fraud and dispute checks depend on them. After deletion they are no longer linked to your name
            or phone number: they show as “Deleted user”.
          </li>
          <li>
            <strong>Security and access logs</strong> are kept for 180 days, as the CERT-In directions under the IT Act require.
          </li>
          <li>
            <strong>Reports and dispute evidence</strong> are kept as long as needed for moderation, disputes and legal claims.
          </li>
        </ul>
      </>
    ),
  },
  {
    id: 'rights',
    title: 'Your rights',
    body: (
      <>
        <p>Under the DPDP Act you have these rights, and this is how to use them on Boli:</p>
        <ul>
          <li>
            <strong>Access:</strong> <strong>Me → Download my data</strong> gives you a file with your profile, address, orders, bids, wallet
            history, recent notifications, reports, follows and push subscriptions. You can download it up to {timesADay(R.exportsPerDay)}.
          </li>
          <li>
            <strong>Correction:</strong> edit your name and delivery address any time in <Link to="/me">Me</Link>. The phone number on your
            delivery address can be changed up to {timesADay(R.addressPhoneChangesPerDay)} (it isn’t verified, so changes are limited to stop misuse).
          </li>
          <li>
            <strong>Erasure:</strong> <strong>Me → Delete account</strong> anonymises your account. It is available once you have no open orders,
            open disputes, active bids, wallet balance or pending withdrawals, and, if you sell, no unshipped orders, unpaid earnings or live show
            (so nobody loses money or a parcel). Records the law requires us to keep are retained as described above. A suspended account can’t be
            deleted from the app: to ask for erasure, write to <GrievanceContact p={p} />.
          </li>
          <li>
            <strong>Withdraw consent:</strong> delete your account, or turn off push notifications at any time. Withdrawing consent does not affect
            what was done before.
          </li>
          <li>
            <strong>Nominate</strong> someone to exercise these rights if you die or become incapacitated: write to the Grievance Officer.
          </li>
          <li>
            <strong>Grievances:</strong> contact <GrievanceContact p={p} />. If you are not satisfied with our answer, you may complain to the Data
            Protection Board of India.
          </li>
        </ul>
      </>
    ),
  },
  {
    id: 'storage',
    title: 'Cookies and storage on your device',
    body: (
      <>
        <p>Boli does not use advertising or third-party tracking cookies. The app stores a few items in your browser’s local storage:</p>
        <ul>
          <li>your sign-in token, so you stay logged in;</li>
          <li>the random device ID described above;</li>
          <li>small preferences, such as whether you dismissed the notification prompt;</li>
          <li>an offline copy of the app itself (the service worker cache), so it opens quickly on a slow connection.</li>
        </ul>
        <p>Clearing this site’s data in your browser removes all of these and signs you out.</p>
      </>
    ),
  },
  {
    id: 'push',
    title: 'Push notifications',
    body: (
      <p>
        We send push notifications only if you allow them in your browser, for things like a followed seller going live, a show starting soon,
        being outbid and order updates. They never contain payment details. You can turn them off at any time in your browser or phone settings; we
        then delete the subscription when your browser tells us it is gone, and also when you delete your account.
      </p>
    ),
  },
  {
    id: 'security',
    title: 'How we protect your data',
    body: (
      <p>
        All traffic to Boli is encrypted (HTTPS). Bank account numbers are encrypted at rest, OTPs are rate-limited, and only staff who need it can
        see personal data, with admin actions recorded in an audit log. No system is perfectly secure; if we learn of a personal data breach that
        affects you, we will inform you and the Data Protection Board as the law requires. To report a security problem, write to{' '}
        <SupportContact p={p} />.
      </p>
    ),
  },
  {
    id: 'children',
    title: 'Children',
    body: (
      <p>
        Boli is only for people aged 18 and over. We do not knowingly process children’s personal data. If we learn that an account belongs to
        someone under 18, we close it.
      </p>
    ),
  },
  {
    id: 'changes',
    title: 'Changes to this policy',
    body: (
      <p>
        We will update this policy when our practices or the law change, and show the new date at the top. If a change affects how we use data you
        have already given us, we will tell you in the app and ask for your consent again where required.
      </p>
    ),
  },
  ];
};

export function PrivacyPage() {
  return <LegalPage title="Privacy Policy" summary={summary} sections={sections} />;
}
