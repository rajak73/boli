import { Link } from 'react-router';
import type { Platform } from '../../lib/platform';
import { LegalPage, SupportContact, type LegalSection } from './LegalPage';

const summary = () => (
  <>
    <p>
      Boli is for genuine diecast models, trading cards and related collectibles. Fakes sold as originals, stolen goods, weapons and anything illegal
      to sell in India are banned.
    </p>
    <p>Listing a prohibited item gets it removed, the sale refunded and the seller struck or suspended.</p>
  </>
);

const sections = (p: Platform): LegalSection[] => [
  {
    id: 'allowed',
    title: 'What you can sell',
    body: (
      <ul>
        <li>Diecast and scale models: cars, bikes, trucks and aircraft, loose or boxed, including limited and chase editions.</li>
        <li>Trading cards: sports, Pokémon and other TCGs, singles, graded slabs, sealed boxes, packs and complete sets.</li>
        <li>Related collectibles and accessories: display cases, sleeves, binders, storage, and genuine memorabilia linked to these hobbies.</li>
      </ul>
    ),
  },
  {
    id: 'fakes',
    title: 'Counterfeits and reproductions',
    body: (
      <>
        <ul>
          <li>Counterfeit cards, models or packaging, and anything that copies a brand to pass as the original.</li>
          <li>Reproductions, reprints, proxies, “customs” and repaints sold as originals or without saying so plainly in the title.</li>
          <li>Fake or altered grading slabs and labels, and cards that have been trimmed, recoloured or otherwise altered without disclosure.</li>
          <li>Re-sealed, weighed, searched or tampered sealed products sold as factory sealed.</li>
        </ul>
        <p>A clearly labelled custom or reprint may be listed, but never as an original.</p>
      </>
    ),
  },
  {
    id: 'illegal',
    title: 'Stolen and illegal goods',
    body: (
      <ul>
        <li>Stolen goods, or items the seller has no right to sell.</li>
        <li>
          Wildlife products protected under the Wild Life (Protection) Act, 1972, such as ivory, shell, bone or horn, including collectibles made from
          them.
        </li>
        <li>Antiquities more than 100 years old, which may not be traded without registration under the Antiquities and Art Treasures Act, 1972.</li>
        <li>Currency, coins and stamps that are counterfeit, or any item whose sale or export is restricted by law.</li>
      </ul>
    ),
  },
  {
    id: 'dangerous',
    title: 'Weapons and dangerous items',
    body: (
      <ul>
        <li>Firearms, ammunition, replicas that can be mistaken for real weapons, knives sold as weapons, explosives and fireworks.</li>
        <li>Drugs, alcohol, tobacco and vapes, medicines and anything containing them.</li>
        <li>Hazardous materials, and loose lithium batteries outside the device they belong to.</li>
      </ul>
    ),
  },
  {
    id: 'offensive',
    title: 'Offensive and adult content',
    body: (
      <ul>
        <li>Sexually explicit material, and anything that sexualises minors.</li>
        <li>Items that promote hatred or violence against people for their religion, caste, race, gender or other identity.</li>
        <li>Personal data, accounts, game codes of uncertain origin, and digital items that are not physical collectibles.</li>
      </ul>
    ),
  },
  {
    id: 'practices',
    title: 'Banned practices',
    body: (
      <ul>
        <li>Lotteries and gambling-style sales: mystery bundles whose contents the seller controls or misrepresents, raffles and paid draws.</li>
        <li>Pre-orders of items the seller doesn’t have in hand.</li>
        <li>Listings that exist to send buyers off Boli, or that contain phone numbers, UPI IDs or links.</li>
      </ul>
    ),
  },
  {
    id: 'enforcement',
    title: 'What happens if a prohibited item is listed',
    body: (
      <p>
        We remove the listing or stop the lot, refund any buyer in full at the seller’s cost, and add a strike or suspend the store under the{' '}
        <Link to="/legal/seller-terms">Seller Terms</Link>. Serious cases, such as counterfeits, stolen goods or weapons, lead to permanent removal and
        may be reported to the police or the rights owner.
      </p>
    ),
  },
  {
    id: 'report',
    title: 'Report a listing',
    body: (
      <p>
        Spotted something that shouldn’t be on Boli? Use the report option inside the show, or write to{' '}
        <SupportContact p={p} />. Reports are confidential.
      </p>
    ),
  },
];

export function ProhibitedItemsPage() {
  return <LegalPage title="Prohibited Items" summary={summary} sections={sections} />;
}
