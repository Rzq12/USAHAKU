import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, stopApi, newBusiness } from './support.js';

/*
 * Equipment that breaks or is sold before its useful life ends, and rent renewed for another
 * year. Depreciation stops on disposal, the book value left is a loss of that month (less a
 * sale price), and the balance sheet stays closed throughout.
 */

before(startApi);
after(stopApi);

const rowsOf = (table) => table.rows ?? table.sections.flatMap((section) => section.rows);
const amountOf = (table, label) => rowsOf(table).find((row) => row.label === label)?.amount;

async function openedBusiness(cash = 5_000_000) {
  const business = await newBusiness();
  const { owner } = business;
  let response = await owner.put(`/accounts/${business.kas.id}`, {
    name: 'Kas',
    type: 'cash',
    opening_balance: cash,
  });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  response = await owner.put('/business/opening', {
    opening_date: '2026-10-01',
    opening_capital: cash,
  });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return business;
}

const get = async (business, path) => {
  const response = await business.owner.get(path);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body;
};
const month = (business, report, from, to) =>
  get(business, `/reports/${report}?from=${from}&to=${to}`);

/** 1.200.000 over 12 months, bought 10 November 2026: 100.000 a month from November. */
async function boughtClipper(business) {
  const created = await business.owner.post('/assets', {
    kind: 'fixed',
    group_name: 'Peralatan',
    name: 'Mesin Cukur',
    acquired_on: '2026-11-10',
    cost: 1_200_000,
    useful_life_months: 12,
    expense_category_id: business.category('Lainnya').id,
    paid_from_account_id: business.kas.id,
    purchase_category_id: business.category('Pembelian Peralatan').id,
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  return created.body;
}

test('broken equipment stops depreciating and its book value is a loss that month', async () => {
  const business = await openedBusiness();
  const clipper = await boughtClipper(business);
  const response = await business.owner.put(`/assets/${clipper.id}/disposal`, {
    disposed_on: '2027-01-15',
  });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.equal(response.body.disposed_on, '2027-01-15');
  assert.deepEqual(response.body.disposal, { book_value: 1_000_000, proceeds: 0, loss: 1_000_000 });
  const listed = await get(business, '/assets?as_of=2027-01-31');
  assert.equal(listed.items[0].book_value, 0, 'nothing left after the disposal');
  assert.equal(listed.items[0].accumulated, 200_000, 'November and December only');

  const december = await month(business, 'balance-sheet', '2026-12-01', '2026-12-31');
  assert.equal(december.totals.fixed_assets, 1_000_000, 'still owned in December');

  const january = await month(business, 'profit-loss', '2027-01-01', '2027-01-31');
  assert.equal(january.totals.operating_expenses, 0, 'no depreciation in the disposal month');
  assert.equal(amountOf(january, 'Kerugian Pelepasan Harta'), 1_000_000);
  assert.equal(january.totals.net_profit, -1_000_000);

  const after = await month(business, 'balance-sheet', '2027-01-01', '2027-01-31');
  assert.equal(after.totals.fixed_assets_cost, 0);
  assert.equal(after.totals.accumulated_depreciation, 0);
  assert.equal(after.totals.cash, 3_800_000);
  assert.equal(after.totals.adjustment, 0);
  assert.equal(after.totals.total_equity, 3_800_000);

  const february = await month(business, 'profit-loss', '2027-02-01', '2027-02-28');
  assert.equal(february.totals.net_profit, 0, 'nothing after the disposal month');
});

test('a sold asset brings cash in, and the sale follows the disposal', async () => {
  const business = await openedBusiness();
  const { owner } = business;
  const clipper = await boughtClipper(business);
  const disposal = {
    disposed_on: '2027-01-15',
    sale_amount: 1_300_000,
    sale_account_id: business.kas.id,
    sale_category_id: business.category('Penjualan Aset').id,
  };
  let response = await owner.put(`/assets/${clipper.id}/disposal`, disposal);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.equal(response.body.disposal.loss, -300_000, 'sold above book value');
  const saleId = response.body.sale_transaction_id;

  const january = await month(business, 'profit-loss', '2027-01-01', '2027-01-31');
  assert.equal(january.totals.other_income, 300_000);
  assert.equal(january.totals.other_expenses, 0);
  const flow = await month(business, 'cash-flow', '2027-01-01', '2027-01-31');
  assert.equal(amountOf(flow, 'Penjualan Aset'), 1_300_000);
  const balance = await month(business, 'balance-sheet', '2027-01-01', '2027-01-31');
  assert.equal(balance.totals.cash, 5_100_000);
  assert.equal(balance.totals.fixed_assets, 0);
  assert.equal(balance.totals.adjustment, 0);

  // The Transaksi page may change the note, not the money: the asset page owns the sale.
  const sale = (await owner.get(`/transactions/${saleId}`)).body;
  assert.equal(sale.source_type, 'asset_sale');
  const body = {
    amount: sale.amount,
    account_id: sale.account_id,
    category_id: sale.category_id,
    occurred_on: sale.occurred_on,
    note: 'Dijual ke tetangga',
    tags: [],
  };
  response = await owner.put(`/transactions/${saleId}`, body);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  response = await owner.put(`/transactions/${saleId}`, { ...body, amount: 1 });
  assert.equal(response.status, 422);

  // Moving the disposal moves the sale; a price of zero removes it.
  response = await owner.put(`/assets/${clipper.id}/disposal`, {
    ...disposal,
    disposed_on: '2027-02-01',
  });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.equal((await owner.get(`/transactions/${saleId}`)).body.occurred_on, '2027-02-01');
  response = await owner.put(`/assets/${clipper.id}/disposal`, {
    disposed_on: '2027-02-01',
    sale_amount: 0,
  });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.equal((await owner.get(`/transactions/${saleId}`)).status, 404);
  assert.equal(response.body.disposal.loss, 900_000, 'three months depreciated, then broken');

  // Back in use: off the disposal, back on the balance sheet, depreciating again.
  response = await owner.del(`/assets/${clipper.id}/disposal`);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.equal(response.body.disposed_on, null);
  const restored = await month(business, 'balance-sheet', '2027-02-01', '2027-02-28');
  assert.equal(restored.totals.fixed_assets, 800_000);
  assert.equal(restored.totals.adjustment, 0);
});

test('disposal rules: equipment only, after acquisition and the opening date, a sale needs its account', async () => {
  const business = await openedBusiness();
  const { owner } = business;
  const clipper = await boughtClipper(business);
  let response = await owner.put(`/assets/${clipper.id}/disposal`, { disposed_on: '2026-11-01' });
  assert.equal(response.status, 400);
  assert.ok(response.body.error.fields.disposed_on);

  response = await owner.put(`/assets/${clipper.id}/disposal`, {
    disposed_on: '2027-01-15',
    sale_amount: 500_000,
  });
  assert.equal(response.status, 400);
  assert.ok(response.body.error.fields.sale_account_id);

  response = await owner.put(`/assets/${clipper.id}/disposal`, {
    disposed_on: '2027-01-15',
    sale_amount: 500_000,
    sale_account_id: business.kas.id,
    sale_category_id: business.category('Pembelian Peralatan').id,
  });
  assert.equal(response.status, 400);
  assert.ok(response.body.error.fields.sale_category_id, 'an expense category is refused');

  const rent = await owner.post('/assets', {
    kind: 'prepaid',
    group_name: 'Sewa Dibayar di Muka',
    name: 'Sewa tempat',
    acquired_on: '2026-07-01',
    cost: 18_000_000,
    useful_life_months: 12,
    expense_category_id: business.category('Sewa').id,
  });
  assert.equal(rent.status, 201, JSON.stringify(rent.body));
  response = await owner.put(`/assets/${rent.body.id}/disposal`, { disposed_on: '2027-01-15' });
  assert.equal(response.status, 400, 'rent is not disposed of');

  const old = await owner.post('/assets', {
    kind: 'fixed',
    group_name: 'Peralatan',
    name: 'Kursi lama',
    acquired_on: '2026-07-01',
    cost: 600_000,
    useful_life_months: 12,
    expense_category_id: business.category('Lainnya').id,
  });
  response = await owner.put(`/assets/${old.body.id}/disposal`, { disposed_on: '2026-09-15' });
  assert.equal(response.status, 400, 'the opening position is not disposed of before it');
});

test('renewed rent fills Sewa Dibayar di Muka again, and the monthly rent follows the new price', async () => {
  const business = await openedBusiness(30_000_000);
  const { owner } = business;
  const rentAsset = (changes) => ({
    kind: 'prepaid',
    group_name: 'Sewa Dibayar di Muka',
    name: 'Sewa tempat',
    acquired_on: '2026-07-01',
    cost: 18_000_000,
    useful_life_months: 12,
    expense_category_id: business.category('Sewa').id,
    ...changes,
  });
  let response = await owner.post('/assets', rentAsset());
  assert.equal(response.status, 201, JSON.stringify(response.body));
  response = await owner.post(
    '/assets',
    rentAsset({
      name: 'Sewa tempat (perpanjangan)',
      acquired_on: '2027-07-01',
      cost: 21_600_000,
      paid_from_account_id: business.kas.id,
      purchase_category_id: business.category('Sewa').id,
    }),
  );
  assert.equal(response.status, 201, JSON.stringify(response.body));
  assert.equal(response.body.monthly_share, 1_800_000);

  const june = await month(business, 'balance-sheet', '2027-06-01', '2027-06-30');
  assert.equal(june.totals.prepaid_expenses, 0, 'the first year is used up');
  const junePl = await month(business, 'profit-loss', '2027-06-01', '2027-06-30');
  assert.equal(amountOf(junePl, 'Sewa'), 1_500_000);

  const july = await month(business, 'balance-sheet', '2027-07-01', '2027-07-31');
  assert.equal(july.totals.prepaid_expenses, 19_800_000, '21.600.000 less one month');
  assert.equal(july.totals.cash, 30_000_000 - 21_600_000);
  assert.equal(july.totals.adjustment, 0);
  const julyPl = await month(business, 'profit-loss', '2027-07-01', '2027-07-31');
  assert.equal(amountOf(julyPl, 'Sewa'), 1_800_000, 'the new price, not the payment');
});
