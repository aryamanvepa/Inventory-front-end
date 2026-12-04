-- =====================================================================
-- DEMO MODE ONLY (loaded by the in-browser demo after the catalogue; never
-- pushed to Supabase, never used by the tests). Sample supplier bills so
-- the Stock IN workflow can be shown end to end:
--   1. Hyderabad Grain Traders HGT/1182 (today)      2 items waiting
--   2. Spice Route Foods SRF/0419 (today)            48 packs waiting (one sticker per pack)
--   3. Deccan Packaging Co. DPC/553 (yesterday)      boxes in, pouches 600 of 1000 in
--   4. Sweet Supplies SS/2041 (3 days ago)           all in, chocolate 5 kg short (damaged); part paid
--   5. Telangana Dairy Farms TD/88 (8 days ago)      all in and fully paid
-- Bills are recorded by the founder (admin); goods are counted in by Sunita (warehouse).
-- =====================================================================

do $$
declare
  c_admin  constant text := '{"sub":"00000000-0000-4000-a000-000000000001","role":"authenticated"}';
  c_store  constant text := '{"sub":"00000000-0000-4000-a000-000000000003","role":"authenticated"}';
  v_sup jsonb := '{}'::jsonb; v_bill jsonb := '{}'::jsonb; r jsonb; n text;
  sku_of jsonb;
begin
  perform set_config('request.jwt.claims', c_admin, false);

  -- Suppliers (all in Telangana, so CGST + SGST)
  foreach n in array array['Hyderabad Grain Traders', 'Spice Route Foods', 'Deccan Packaging Co.', 'Sweet Supplies', 'Telangana Dairy Farms'] loop
    r := create_partner(jsonb_build_object('legal_name', n, 'roles', jsonb_build_array('supplier'), 'state', 'Telangana'));
    v_sup := v_sup || jsonb_build_object(n, r->>'partner_id');
  end loop;

  select jsonb_object_agg(name, id) into sku_of from skus
   where name in ('Multigrain atta (bulk)', 'Almonds', 'Masala Protein Bean Mix 250 g Pouch', 'Cookie box 200 g', 'Pouch 1 kg',
                  'Sugar', 'Dark chocolate chips', 'Butter');

  -- The supplier invoices (each makes its purchase order behind the scenes)
  v_bill := v_bill || jsonb_build_object('HGT', record_purchase_bill(jsonb_build_object(
    'supplier_id', v_sup->>'Hyderabad Grain Traders', 'supplier_invoice_no', 'HGT/1182', 'bill_date', today_ist(), 'due_date', today_ist() + 15,
    'lines', jsonb_build_array(
      jsonb_build_object('sku_id', sku_of->>'Multigrain atta (bulk)', 'qty', 100, 'unit_price', 48, 'gst_rate', 5),
      jsonb_build_object('sku_id', sku_of->>'Almonds', 'qty', 10, 'unit_price', 900, 'gst_rate', 5))))->>'bill_id');

  v_bill := v_bill || jsonb_build_object('SRF', record_purchase_bill(jsonb_build_object(
    'supplier_id', v_sup->>'Spice Route Foods', 'supplier_invoice_no', 'SRF/0419', 'bill_date', today_ist(), 'due_date', today_ist() + 30,
    'lines', jsonb_build_array(
      jsonb_build_object('sku_id', sku_of->>'Masala Protein Bean Mix 250 g Pouch', 'qty', 48, 'unit_price', 160, 'gst_rate', 5))))->>'bill_id');

  v_bill := v_bill || jsonb_build_object('DPC', record_purchase_bill(jsonb_build_object(
    'supplier_id', v_sup->>'Deccan Packaging Co.', 'supplier_invoice_no', 'DPC/553', 'bill_date', today_ist() - 1, 'due_date', today_ist() + 29,
    'lines', jsonb_build_array(
      jsonb_build_object('sku_id', sku_of->>'Cookie box 200 g', 'qty', 500, 'unit_price', 6, 'gst_rate', 18),
      jsonb_build_object('sku_id', sku_of->>'Pouch 1 kg', 'qty', 1000, 'unit_price', 2, 'gst_rate', 18))))->>'bill_id');

  v_bill := v_bill || jsonb_build_object('SS', record_purchase_bill(jsonb_build_object(
    'supplier_id', v_sup->>'Sweet Supplies', 'supplier_invoice_no', 'SS/2041', 'bill_date', today_ist() - 3, 'due_date', today_ist() + 12,
    'lines', jsonb_build_array(
      jsonb_build_object('sku_id', sku_of->>'Sugar', 'qty', 50, 'unit_price', 45, 'gst_rate', 5),
      jsonb_build_object('sku_id', sku_of->>'Dark chocolate chips', 'qty', 20, 'unit_price', 600, 'gst_rate', 18))))->>'bill_id');

  v_bill := v_bill || jsonb_build_object('TD', record_purchase_bill(jsonb_build_object(
    'supplier_id', v_sup->>'Telangana Dairy Farms', 'supplier_invoice_no', 'TD/88', 'bill_date', today_ist() - 8, 'due_date', today_ist() + 7,
    'lines', jsonb_build_array(
      jsonb_build_object('sku_id', sku_of->>'Butter', 'qty', 25, 'unit_price', 450, 'gst_rate', 12))))->>'bill_id');

  -- Sunita counts the goods in
  perform set_config('request.jwt.claims', c_store, false);
  perform inward_bill_line(bl.id, v.qty, jsonb_build_object('supplier_lot_no', v.lot))
     from (values ('DPC', 'Cookie box 200 g', 500, 'DPC-CB-0912'), ('DPC', 'Pouch 1 kg', 600, 'DPC-P1-0440'),
                  ('SS', 'Sugar', 50, 'SS-SG-77'), ('SS', 'Dark chocolate chips', 15, 'SS-DC-19'),
                  ('TD', 'Butter', 25, 'TD-B-2611')) v(bill, item, qty, lot)
     join purchase_bill_lines bl on bl.bill_id = (v_bill->>v.bill)::uuid and bl.description = v.item;
  -- 5 kg of chocolate chips came melted and went back
  perform close_bill_line_short(bl.id, 'Damaged, sent back')
     from purchase_bill_lines bl where bl.bill_id = (v_bill->>'SS')::uuid and bl.description = 'Dark chocolate chips';

  -- The founder pays: dairy in full, part of the sugar & chocolate bill
  perform set_config('request.jwt.claims', c_admin, false);
  perform record_supplier_payment((v_sup->>'Telangana Dairy Farms')::uuid, bill_due((v_bill->>'TD')::uuid), 'bank_transfer',
                                  'UTR 4419 2210 0087', (v_bill->>'TD')::uuid, today_ist() - 2);
  perform record_supplier_payment((v_sup->>'Sweet Supplies')::uuid, 5000, 'upi', 'UPI 6310 8842', (v_bill->>'SS')::uuid, today_ist() - 1);

  perform set_config('request.jwt.claims', '', false);
end $$;

-- 25 g samples for every La Mia Torte cookie (the live migration does this for the real catalogue;
-- in the demo the catalogue loads after the migrations), with 40 Classic Chocolate Chip samples on the shelf
insert into skus (product_id, name, pack_size, pack_unit, mrp, reorder_level, weight_grams, is_sample)
select p.id, regexp_replace(p.name, '\s*\([^)]*\)\s*$', '') || ' 25 g Sample', 25, 'g', null, 0, 25, true
  from products p join brands b on b.id = p.brand_id join categories c on c.id = p.category_id
 where b.code = 'MT' and c.name = 'Cookies' and p.item_type = 'finished' and p.active
   and not exists (select 1 from skus s where s.product_id = p.id and s.is_sample and s.pack_size = 25 and s.pack_unit = 'g');
select set_config('request.jwt.claims', '{"sub":"00000000-0000-4000-a000-000000000003","role":"authenticated"}', false);
select inv_stock_in(jsonb_build_object('sku_id', (select id from skus where name = 'Classic Chocolate Chip 25 g Sample'),
                                       'qty', 40, 'source', 'kitchen', 'idempotency_key', 'demo-sample-1'));
select set_config('request.jwt.claims', '', false);
