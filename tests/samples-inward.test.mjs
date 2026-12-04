// Owner requests 2026-12-04: "Inwarding complete" on a supplier bill, and 25 g sample packs.
//   npm run test:samples
import assert from 'node:assert/strict';
import { bootDb, rpc } from './harness.mjs';

const results = [];
async function test(name, fn) {
  try { await fn(); results.push(true); console.log(`  ✓ ${name}`); }
  catch (e) { results.push(false); console.log(`  ✗ ${name}\n      ${e.message.split('\n').join('\n      ')}`); }
}
async function rejects(promise, pattern) {
  try { await promise; } catch (e) {
    if (pattern && !pattern.test(e.message)) throw new Error(`Expected ${pattern}, got: ${e.message}`);
    return;
  }
  throw new Error(`Expected an error matching ${pattern}`);
}
const n2 = (v) => Math.round(Number(v) * 100) / 100;

const db = await bootDb();
await db.exec(`update legal_entities set gstin = '36AAMCT6790R1Z4', state_code = '36' where gstin is null;`);
const balanced = async () => {
  const tb = await rpc(db, 'admin', 'trial_balance');
  assert.equal(n2(tb.total_debit), n2(tb.total_credit), 'trial balance');
};

console.log('\nInwarding complete and sample packs\n');

await test('Inwarding complete closes whatever did not come as short and finishes the bill', async () => {
  const sup = await rpc(db, 'admin', 'create_partner', { p: { legal_name: 'Grain Co', roles: ['supplier'], state: 'Telangana' } });
  const a = await rpc(db, 'admin', 'create_material', { p: { name: 'Ragi (bulk)', item_type: 'raw_material', unit: 'kg' } });
  const b = await rpc(db, 'admin', 'create_material', { p: { name: 'Jute bag', item_type: 'packaging', unit: 'pcs' } });
  const bill = await rpc(db, 'admin', 'record_purchase_bill', { p: { supplier_id: sup.partner_id, supplier_invoice_no: 'GC/1',
    lines: [{ sku_id: a.sku_id, qty: 40, unit_price: 50, gst_rate: 5 }, { sku_id: b.sku_id, qty: 10, unit_price: 20, gst_rate: 12 }] } });
  const g = await rpc(db, 'warehouse', 'get_bill', { p_bill_id: bill.bill_id });
  const ragi = g.lines.find((l) => l.sku_id === a.sku_id);
  await rpc(db, 'warehouse', 'inward_bill_line', { p_bill_line_id: ragi.id, p_qty: 30 });
  await rejects(rpc(db, 'packer', 'complete_bill_inwarding', { p_bill_id: bill.bill_id }), /not allowed/);
  const r = await rpc(db, 'warehouse', 'complete_bill_inwarding', { p_bill_id: bill.bill_id });
  assert.equal(r.closed_short.length, 2);
  const after = await rpc(db, 'admin', 'get_bill', { p_bill_id: bill.bill_id });
  assert.ok(after.lines.every((l) => Number(l.remaining) === 0));
  assert.equal(n2(after.money.short), n2(10 * 50 * 1.05 + 10 * 20 * 1.12));
  assert.ok(!(await rpc(db, 'warehouse', 'list_bills_to_inward', {})).some((x) => x.id === bill.bill_id));
  const again = await rpc(db, 'warehouse', 'complete_bill_inwarding', { p_bill_id: bill.bill_id });
  assert.equal(again.closed_short.length, 0, 'nothing left to close');
  await balanced();
});

let SAMPLE;
await test('A manager adds a 25 g sample pack; it can never be priced, so the shop never shows it', async () => {
  const prod = await rpc(db, 'admin', 'create_product_sku', { p: { brand_code: 'MT', name: 'Test Shortbread', pack_size: 60, pack_unit: 'g', mrp: 160 } })
    .catch(() => null);
  const pid = prod?.product_id ?? (await db.query(`select p.id from products p where p.item_type = 'finished' limit 1`)).rows[0].id;
  await rejects(rpc(db, 'warehouse', 'add_sample_pack', { p_product_id: pid }), /not allowed/);
  SAMPLE = await rpc(db, 'admin', 'add_sample_pack', { p_product_id: pid });
  assert.match(SAMPLE.name, /25 g Sample$/);
  const again = await rpc(db, 'admin', 'add_sample_pack', { p_product_id: pid });
  assert.equal(again.existing, true);
  await rejects(db.exec(`insert into price_list_items (price_list_id, sku_id, price) select id, '${SAMPLE.sku_id}', 10 from price_lists where code = 'WEB'`), /not for sale/);
  const cat = await rpc(db, 'anon', 'storefront_catalogue');
  const rows = Array.isArray(cat) ? cat : cat.products ?? cat.items ?? [];
  assert.ok(!JSON.stringify(rows).includes(SAMPLE.code), 'sample not in the shop catalogue');
  const item = await rpc(db, 'warehouse', 'inv_item', { p_sku_id: SAMPLE.sku_id });
  assert.equal((item.item ?? item).is_sample, true);
});

await test('Samples are stocked like any pack and handing them out is a marketing cost', async () => {
  await rpc(db, 'warehouse', 'inv_stock_in', { p: { sku_id: SAMPLE.sku_id, qty: 40, source: 'kitchen', idempotency_key: 's-in' } });
  await db.exec(`update batches set unit_cost = 8 where sku_id = '${SAMPLE.sku_id}'`);
  const before = await rpc(db, 'admin', 'trial_balance');
  const out = await rpc(db, 'warehouse', 'inv_stock_out', { p: { sku_id: SAMPLE.sku_id, qty: 10, reason: 'sample', note: 'Café tasting', idempotency_key: 's-out' } });
  assert.equal(out.ok, true);
  const tb = await rpc(db, 'admin', 'trial_balance');
  const acc = (await rpc(db, 'admin', 'list_accounts')).find((x) => x.system_key === 'marketing');
  const row = (t) => t.rows.find((x) => x.code === acc.code);
  const mk = (t) => (row(t) ? n2(Number(row(t).debit) - Number(row(t).credit)) : 0);
  assert.equal(mk(tb) - mk(before), 80, '10 samples × ₹8 to Marketing');
  await balanced();
});

const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed} passed, ${failed} failed\n`);
process.exit(failed ? 1 : 0);
