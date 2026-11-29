// Stock in from the supplier's invoice (owner, 2026-11-29): bills before receipt,
// bills without a purchase order, counting a bill line in, and admin-only payments.
//   npm run test:billin
import assert from 'node:assert/strict';
import { bootDb, rpc, USERS } from './harness.mjs';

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
USERS.accountant = '00000000-0000-4000-a000-000000000004';
await db.exec(`insert into auth.users (id, email) values ('${USERS.accountant}', 'acc@demo.local');
  insert into staff_profiles (user_id, full_name, role) values ('${USERS.accountant}', 'Asha (accountant)', 'accountant');
  update legal_entities set gstin = '36AAMCT6790R1Z4', state_code = '36' where gstin is null;`);
const accountBal = async (key) => {
  const tb = await rpc(db, 'admin', 'trial_balance');
  const a = (await rpc(db, 'admin', 'list_accounts')).find((x) => x.system_key === key);
  const r = tb.rows.find((x) => x.code === a.code);
  return r ? n2(Number(r.debit) - Number(r.credit)) : 0;
};
const assertBooksBalance = async () => {
  const tb = await rpc(db, 'admin', 'trial_balance');
  assert.equal(n2(tb.total_debit), n2(tb.total_credit), 'trial balance');
  const iv = await rpc(db, 'admin', 'inventory_valuation');
  for (const r of iv.by_type) assert.equal(n2(r.difference), 0, `inventory ${r.account}: stock vs ledger`);
};

console.log('\nStock in from the supplier invoice\n');

let SUP, JOWAR, POUCH, BILL;
await test('Setup: a supplier and two materials', async () => {
  SUP = await rpc(db, 'admin', 'create_partner', { p: { legal_name: 'Hyderabad Grains', roles: ['supplier'], state: 'Telangana' } });
  JOWAR = await rpc(db, 'admin', 'create_material', { p: { name: 'Jowar (bulk)', item_type: 'raw_material', unit: 'kg', shelf_life_days: 180 } });
  POUCH = await rpc(db, 'admin', 'create_material', { p: { name: 'Kraft pouch 1 kg', item_type: 'packaging', unit: 'pcs' } });
});

await test('A supplier invoice with no purchase order is recorded straight from its items', async () => {
  BILL = await rpc(db, 'admin', 'record_purchase_bill', { p: { supplier_id: SUP.partner_id, supplier_invoice_no: 'HG/221',
    lines: [{ sku_id: JOWAR.sku_id, qty: 100, unit_price: 30, gst_rate: 5 }, { sku_id: POUCH.sku_id, qty: 500, unit_price: 4, gst_rate: 18 }] } });
  assert.equal(n2(BILL.total), 3000 * 1.05 + 2000 * 1.18);
  // a purchase order was made behind the scenes, fully billed and nothing received yet
  const po = (await rpc(db, 'admin', 'list_purchase_orders', { p_status: 'open' })).find((x) => x.supplier_id === SUP.partner_id);
  assert.ok(po, 'auto purchase order');
  assert.deepEqual(po.lines.map((l) => [Number(l.qty), Number(l.billed_qty), Number(l.received_qty)]), [[100, 100, 0], [500, 500, 0]]);
  assert.equal(await accountBal('grni'), 5000, 'billed before received: GRNI waits for the goods');
  await assertBooksBalance();
});

await test('Screen 1: the warehouse sees the invoice waiting to be counted in', async () => {
  const list = await rpc(db, 'warehouse', 'list_bills_to_inward', {});
  const b = list.find((x) => x.id === BILL.bill_id);
  assert.equal(b.supplier, 'Hyderabad Grains');
  assert.equal(b.supplier_invoice_no, 'HG/221');
  assert.equal(b.lines, 2);
  assert.equal(b.pending_lines, 2);
  await rejects(rpc(db, 'packer', 'list_bills_to_inward', {}), /not allowed/);
});

let JL, PL;
await test('Screen 2: the bill lists its items; warehouse staff do not see the money', async () => {
  const w = await rpc(db, 'warehouse', 'get_bill', { p_bill_id: BILL.bill_id });
  assert.equal(w.money, null);
  assert.equal(w.lines.length, 2);
  JL = w.lines.find((l) => l.sku_id === JOWAR.sku_id);
  PL = w.lines.find((l) => l.sku_id === POUCH.sku_id);
  assert.equal(Number(JL.remaining), 100);
  assert.ok(JL.barcode, 'item barcode for the label');
  const a = await rpc(db, 'admin', 'get_bill', { p_bill_id: BILL.bill_id });
  assert.equal(n2(a.money.outstanding), n2(BILL.total));
});

await test('Screen 3: counting part of a line in makes a batch for its labels and clears GRNI', async () => {
  const r = await rpc(db, 'warehouse', 'inward_bill_line', { p_bill_line_id: JL.id, p_qty: 60, p_idempotency_key: 'in-1' });
  assert.match(r.batch_code, /^BAT-/);
  assert.ok(r.expires_on, 'expiry from the shelf life');
  assert.equal(Number(r.remaining), 40);
  const again = await rpc(db, 'warehouse', 'inward_bill_line', { p_bill_line_id: JL.id, p_qty: 60, p_idempotency_key: 'in-1' });
  assert.equal(again.duplicate, true);
  assert.equal(again.batch_code, r.batch_code, 'a repeated tap reprints the same batch');
  await rejects(rpc(db, 'warehouse', 'inward_bill_line', { p_bill_line_id: JL.id, p_qty: 41 }), /Only 40 more/);
  await rejects(rpc(db, 'accountant', 'inward_bill_line', { p_bill_line_id: JL.id, p_qty: 1 }), /not allowed/);
  assert.equal(await accountBal('grni'), 5000 - 60 * 30);
  const b = await rpc(db, 'warehouse', 'get_bill', { p_bill_id: BILL.bill_id });
  const j = b.lines.find((l) => l.id === JL.id);
  assert.equal(Number(j.inwarded), 60);
  assert.equal(j.batches.length, 1);
  await assertBooksBalance();
});

await test('When every line is counted in, the invoice leaves the waiting list', async () => {
  await rpc(db, 'warehouse', 'inward_bill_line', { p_bill_line_id: JL.id, p_qty: 40 });
  await rpc(db, 'warehouse', 'inward_bill_line', { p_bill_line_id: PL.id, p_qty: 500 });
  assert.ok(!(await rpc(db, 'warehouse', 'list_bills_to_inward', {})).some((x) => x.id === BILL.bill_id));
  const done = (await rpc(db, 'warehouse', 'list_bills_to_inward', { p_include_done: true })).find((x) => x.id === BILL.bill_id);
  assert.equal(done.done, true);
  assert.equal(await accountBal('grni'), 0);
  await assertBooksBalance();
});

await test('A bill on an existing purchase order can now come before the goods, up to the ordered quantity', async () => {
  const po = await rpc(db, 'admin', 'create_purchase_order', { p: { supplier_id: SUP.partner_id, lines: [{ sku_id: JOWAR.sku_id, qty: 20, unit_price: 31, gst_rate: 5 }] } });
  const line = (await rpc(db, 'admin', 'list_purchase_orders', { p_status: 'open' })).find((x) => x.id === po.po_id).lines[0];
  await rejects(rpc(db, 'admin', 'record_purchase_bill', { p: { supplier_id: SUP.partner_id, supplier_invoice_no: 'HG/230',
    lines: [{ po_line_id: line.id, qty: 21 }] } }), /at most 20/);
  const b = await rpc(db, 'admin', 'record_purchase_bill', { p: { supplier_id: SUP.partner_id, supplier_invoice_no: 'HG/230',
    lines: [{ po_line_id: line.id, qty: 20 }] } });
  assert.ok((await rpc(db, 'warehouse', 'list_bills_to_inward', {})).some((x) => x.id === b.bill_id));
  await assertBooksBalance();
});

await test('Only the admin pays a bill, never more than is due; the balance shows on the bill', async () => {
  await rejects(rpc(db, 'accountant', 'record_supplier_payment', { p_supplier_id: SUP.partner_id, p_amount: 100, p_bill_id: BILL.bill_id }), /not allowed/);
  await rejects(rpc(db, 'warehouse', 'record_supplier_payment', { p_supplier_id: SUP.partner_id, p_amount: 100, p_bill_id: BILL.bill_id }), /not allowed/);
  await rpc(db, 'admin', 'record_supplier_payment', { p_supplier_id: SUP.partner_id, p_amount: 3000, p_method: 'upi', p_reference: 'UPI-1', p_bill_id: BILL.bill_id });
  let a = await rpc(db, 'admin', 'get_bill', { p_bill_id: BILL.bill_id });
  assert.equal(n2(a.money.paid), 3000);
  await rejects(rpc(db, 'admin', 'record_supplier_payment', { p_supplier_id: SUP.partner_id, p_amount: n2(a.money.outstanding) + 1, p_bill_id: BILL.bill_id }), /still due/);
  await rpc(db, 'admin', 'record_supplier_payment', { p_supplier_id: SUP.partner_id, p_amount: n2(a.money.outstanding), p_method: 'bank_transfer', p_bill_id: BILL.bill_id });
  a = await rpc(db, 'admin', 'get_bill', { p_bill_id: BILL.bill_id });
  assert.equal(n2(a.money.outstanding), 0);
  assert.equal(a.money.payments.length, 2);
  await assertBooksBalance();
});

let SB, SL;
await test('Less came than billed: closing the rest takes it off what we owe and clears GRNI', async () => {
  const grni0 = await accountBal('grni');
  const gst0 = n2(await accountBal('input_cgst') + await accountBal('input_sgst'));
  SB = await rpc(db, 'admin', 'record_purchase_bill', { p: { supplier_id: SUP.partner_id, supplier_invoice_no: 'HG/240',
    lines: [{ sku_id: JOWAR.sku_id, qty: 50, unit_price: 30, gst_rate: 5 }] } });
  SL = (await rpc(db, 'warehouse', 'get_bill', { p_bill_id: SB.bill_id })).lines[0];
  await rpc(db, 'warehouse', 'inward_bill_line', { p_bill_line_id: SL.id, p_qty: 30 });
  await rejects(rpc(db, 'packer', 'close_bill_line_short', { p_bill_line_id: SL.id }), /not allowed/);
  const r = await rpc(db, 'warehouse', 'close_bill_line_short', { p_bill_line_id: SL.id, p_reason: 'Less came than billed' });
  assert.match(r.code, /^SHORT-/);
  assert.equal(Number(r.qty), 20);
  assert.equal(n2(r.total), 630);
  const again = await rpc(db, 'warehouse', 'close_bill_line_short', { p_bill_line_id: SL.id });
  assert.equal(again.duplicate, true);
  assert.equal(await accountBal('grni'), grni0, 'GRNI back where it was');
  assert.equal(n2(await accountBal('input_cgst') + await accountBal('input_sgst')), n2(gst0 + 30 * 30 * 0.05), 'GST input only on what came');
  const w = await rpc(db, 'warehouse', 'get_bill', { p_bill_id: SB.bill_id });
  assert.equal(Number(w.lines[0].short), 20);
  assert.equal(Number(w.lines[0].remaining), 0);
  assert.equal(w.lines[0].short_note.total, null, 'warehouse sees no money');
  const a = await rpc(db, 'admin', 'get_bill', { p_bill_id: SB.bill_id });
  assert.equal(n2(a.money.short), 630);
  assert.equal(n2(a.money.outstanding), n2(SB.total) - 630);
  assert.ok(!(await rpc(db, 'warehouse', 'list_bills_to_inward', {})).some((x) => x.id === SB.bill_id), 'bill leaves the waiting list');
  const due = (await rpc(db, 'admin', 'list_bills', {})).find((x) => x.id === SB.bill_id);
  assert.equal(n2(due.outstanding), n2(SB.total) - 630);
  await assertBooksBalance();
});

await test('A line closed short cannot be counted in again, on the bill or on its purchase order', async () => {
  await rejects(rpc(db, 'warehouse', 'inward_bill_line', { p_bill_line_id: SL.id, p_qty: 1 }), /closed as short/);
  const po = (await rpc(db, 'admin', 'list_purchase_orders', {})).find((x) => x.lines.some((l) => l.id && Number(l.qty) === 50 && Number(l.received_qty) === 30));
  assert.equal(po.status, 'received', 'the order counts as complete');
  await rejects(rpc(db, 'warehouse', 'receive_purchase', { p_po_line_id: po.lines[0].id, p_qty: 1 }), /Only 0 more/);
});

await test('Payments are capped at the reduced balance; a short on a paid bill means the supplier owes us', async () => {
  let a = await rpc(db, 'admin', 'get_bill', { p_bill_id: SB.bill_id });
  await rejects(rpc(db, 'admin', 'record_supplier_payment', { p_supplier_id: SUP.partner_id, p_amount: n2(a.money.outstanding) + 1, p_bill_id: SB.bill_id }), /still due/);
  await rpc(db, 'admin', 'record_supplier_payment', { p_supplier_id: SUP.partner_id, p_amount: n2(a.money.outstanding), p_bill_id: SB.bill_id });
  a = await rpc(db, 'admin', 'get_bill', { p_bill_id: SB.bill_id });
  assert.equal(n2(a.money.outstanding), 0);

  const paid = await rpc(db, 'admin', 'record_purchase_bill', { p: { supplier_id: SUP.partner_id, supplier_invoice_no: 'HG/250',
    lines: [{ sku_id: JOWAR.sku_id, qty: 10, unit_price: 30, gst_rate: 5 }] } });
  await rpc(db, 'admin', 'record_supplier_payment', { p_supplier_id: SUP.partner_id, p_amount: n2(paid.total), p_bill_id: paid.bill_id });
  const line = (await rpc(db, 'warehouse', 'get_bill', { p_bill_id: paid.bill_id })).lines[0];
  await rpc(db, 'warehouse', 'close_bill_line_short', { p_bill_line_id: line.id, p_reason: 'Nothing came' });
  a = await rpc(db, 'admin', 'get_bill', { p_bill_id: paid.bill_id });
  assert.equal(n2(a.money.outstanding), -315, 'supplier owes us for goods never received');
  await assertBooksBalance();
});

const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed} passed, ${failed} failed\n`);
process.exit(failed ? 1 : 0);
