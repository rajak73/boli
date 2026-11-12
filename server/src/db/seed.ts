// Demo data so the app is usable on first run. Only runs when the users table is empty.
import { uid } from '../lib/util.ts';
import { creditTopup } from '../services/wallet.ts';
import type { Db } from './index.ts';

const address = (name: string, phone: string, city: string, state: string, pincode: string) => ({
  name, phone, line1: '12, 4th Cross, 2nd Main', line2: '', city, state, pincode,
});

export async function seedDemo(db: Db) {
  const { rows } = await db.query<{ n: number }>('SELECT COUNT(*)::int AS n FROM users');
  if (rows[0].n > 0) return false;

  const user = async (phone: string, handle: string, name: string, extra: { admin?: boolean; address?: object } = {}) => {
    const id = uid();
    await db.query(
      `INSERT INTO users (id, phone, handle, name, is_adult, onboarded, is_admin, address, interests)
       VALUES ($1,$2,$3,$4,TRUE,TRUE,$5,$6::jsonb,'["diecast","trading_cards"]'::jsonb)`,
      [id, phone, handle, name, extra.admin ?? false, extra.address ? JSON.stringify(extra.address) : null],
    );
    return id;
  };
  const seller = async (userId: string, storeName: string, category: string, founding: boolean, bio: string) => {
    await db.query(
      `INSERT INTO sellers (user_id, store_name, bio, instagram, category, pan, bank_account_last4, bank_ifsc, pickup_address,
                            status, level, founding, commission_bps, approved_at)
       VALUES ($1,$2,$3,$4,$5,'ABCDE1234F','4321','HDFC0001234',$6::jsonb,'approved','verified',$7,$8,now())`,
      [userId, storeName, bio, '@' + storeName.toLowerCase().replace(/\s+/g, ''), category,
        JSON.stringify(address(storeName, '9000000001', 'Bengaluru', 'Karnataka', '560102')), founding, founding ? 0 : 800],
    );
  };
  const topup = async (userId: string, amountPaise: number) => {
    const id = uid();
    await db.query(`INSERT INTO topups (id, user_id, amount_paise, provider) VALUES ($1,$2,$3,'dev')`, [id, userId, amountPaise]);
    await db.tx((q) => creditTopup(q, id, 'seed'));
  };

  await user('9999999999', 'boli_admin', 'Boli Admin', { admin: true });
  const dada = await user('9000000001', 'diecast_dada', 'Arjun Mehta', {
    address: address('Arjun Mehta', '9000000001', 'Bengaluru', 'Karnataka', '560102'),
  });
  const cardWali = await user('9000000004', 'card_wali', 'Sana Shaikh', {
    address: address('Sana Shaikh', '9000000004', 'Mumbai', 'Maharashtra', '400050'),
  });
  const rohan = await user('9000000002', 'rohan_hw', 'Rohan Iyer', {
    address: address('Rohan Iyer', '9000000002', 'Pune', 'Maharashtra', '411001'),
  });
  const priya = await user('9000000003', 'priya_cards', 'Priya Nair', {
    address: address('Priya Nair', '9000000003', 'Kochi', 'Kerala', '682016'),
  });

  await seller(dada, 'Diecast Dada', 'diecast', true, 'Rare Hot Wheels, RLC and Treasure Hunts. Shipping in hard cases, pan-India.');
  await seller(cardWali, 'Card Wali', 'trading_cards', false, 'Graded Pokémon and cricket cards. Every card checked before it ships.');
  await topup(rohan, 10_000_00);
  await topup(priya, 5_000_00);
  await db.query('INSERT INTO follows (follower_id, seller_id) VALUES ($1,$2),($3,$2),($3,$4)', [rohan, dada, priya, cardWali]);

  const show = async (sellerId: string, title: string, category: string, minutesFromNow: number, description: string) => {
    const id = uid();
    await db.query(
      `INSERT INTO shows (id, seller_id, title, description, category, scheduled_at, shipping_fee_paise)
       VALUES ($1,$2,$3,$4,$5, now() + ($6::int * interval '1 minute'), 7900)`,
      [id, sellerId, title, description, category, minutesFromNow],
    );
    return id;
  };
  let pos = 0;
  const lot = async (showId: string, l: { title: string; condition: string; type: string; start?: number; buyNow?: number; qty?: number; timer?: number; description?: string }) => {
    pos += 1;
    await db.query(
      `INSERT INTO lots (id, show_id, position, title, description, condition, type, start_price_paise, buy_now_price_paise, quantity, timer_seconds)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [uid(), showId, pos, l.title, l.description ?? '', l.condition, l.type, l.start ?? 0, l.buyNow ?? null, l.qty ?? 1, l.timer ?? 20],
    );
  };

  const hw = await show(dada, 'Treasure Hunt Tuesday: Rare Hot Wheels', 'diecast', 10,
    'Super Treasure Hunts, RLC exclusives and Car Culture. ₹1 starts all night!');
  await lot(hw, { title: "'67 Camaro Super Treasure Hunt", condition: 'Mint, carded', type: 'auction', start: 100, timer: 20 });
  await lot(hw, { title: 'Nissan Skyline GT-R R34 (RLC)', condition: 'Sealed box', type: 'auction', start: 500_00, timer: 30 });
  await lot(hw, { title: 'Porsche 911 GT3 Car Culture', condition: 'Mint, carded', type: 'sudden_death', start: 100, timer: 15 });
  await lot(hw, { title: 'Datsun 510 Wagon (Japan card)', condition: 'Near mint', type: 'auction', start: 100, timer: 20 });
  await lot(hw, { title: 'Hot Wheels Mainline 5-pack', condition: 'New', type: 'buy_now', buyNow: 349_00, qty: 10 });
  await lot(hw, { title: 'Protector case (pack of 10)', condition: 'New', type: 'buy_now', buyNow: 199_00, qty: 20 });

  pos = 0;
  const pk = await show(cardWali, 'Pokémon Friday: Vintage & Graded', 'trading_cards', 60 * 26,
    'Graded slabs (PSA/CGC) and vintage holos. All cards authenticity-checked.');
  await lot(pk, { title: 'Charizard EX (PSA 9)', condition: 'Graded PSA 9', type: 'auction', start: 1_000_00, timer: 30 });
  await lot(pk, { title: 'Pikachu Illustrator-style promo (NM)', condition: 'Near mint', type: 'auction', start: 100, timer: 20 });
  await lot(pk, { title: 'Gengar holo, Japanese (NM)', condition: 'Near mint', type: 'sudden_death', start: 100, timer: 15 });
  await lot(pk, { title: 'Top-loaders + sleeves kit', condition: 'New', type: 'buy_now', buyNow: 249_00, qty: 30 });

  console.log('[seed] demo data created');
  return true;
}
