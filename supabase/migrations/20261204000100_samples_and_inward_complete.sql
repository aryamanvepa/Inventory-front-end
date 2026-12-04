-- =====================================================================
-- Owner requests 2026-12-04 (forwarded from the shop session, items 18–19)
--
-- 1. "Inwarding complete": one button on a supplier bill that finishes it.
--    Anything not yet counted in is closed as short (same accounting as
--    close_bill_line_short). Payment stays separate and admin-only.
--
-- 2. Sample packs (25 g, every La Mia Torte cookie): proper SKUs with
--    batches, stickers and stock, handed out with Stock out → Free sample.
--    * skus.is_sample; a sample can never be given a price, so the shop
--      never lists or sells it (catalogue needs a WEB price; quote refuses
--      anything without one).
--    * Free samples leave stock to Marketing (6600), not stock adjustments.
--    * add_sample_pack() adds one for any finished product later.
-- =====================================================================

-- ---- 1. Inwarding complete -------------------------------------------
create or replace function complete_bill_inwarding(p_bill_id uuid, p_reason text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_uid uuid := require_role('warehouse', 'manager');
  bl record; v_closed jsonb := '[]'::jsonb; r jsonb;
begin
  if not exists (select 1 from purchase_bills where id = p_bill_id) then raise exception 'Bill not found'; end if;
  perform 1 from purchase_bills where id = p_bill_id for update;
  for bl in select l.id, l.description from purchase_bill_lines l
             where l.bill_id = p_bill_id and l.po_line_id is not null
               and l.qty > bill_line_inwarded(l.id) + bill_line_short(l.id)
             order by l.description loop
    r := close_bill_line_short(bl.id, coalesce(nullif(trim(p_reason), ''), 'Not received when inwarding was completed'));
    v_closed := v_closed || jsonb_build_object('item', bl.description, 'qty', r->'qty', 'code', r->'code');
  end loop;
  return jsonb_build_object('bill_id', p_bill_id, 'closed_short', v_closed, 'complete', true);
end; $$;

-- ---- 2. Sample packs --------------------------------------------------
alter table skus add column if not exists is_sample boolean not null default false;

create or replace function trg_no_price_for_samples()
returns trigger language plpgsql set search_path = public as $$
begin
  if exists (select 1 from skus where id = new.sku_id and is_sample) then
    raise exception 'Sample packs are free and not for sale, so they can''t have a price';
  end if;
  return new;
end; $$;
drop trigger if exists no_price_for_samples on price_list_items;
create trigger no_price_for_samples before insert or update on price_list_items
  for each row execute function trg_no_price_for_samples();

create or replace function add_sample_pack(p_product_id uuid, p_grams numeric default 25)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_uid uuid := require_role('manager'); p products%rowtype; v_name text; v_id uuid;
begin
  select * into p from products where id = p_product_id;
  if p.id is null then raise exception 'Product not found'; end if;
  if p.item_type <> 'finished' then raise exception 'Only products we sell can have a sample pack'; end if;
  if p_grams is null or p_grams <= 0 or p_grams > 100 then raise exception 'A sample is between 1 and 100 g'; end if;
  select id into v_id from skus where product_id = p.id and is_sample and pack_size = p_grams and pack_unit = 'g';
  if v_id is not null then
    update skus set active = true where id = v_id;
    return jsonb_build_object('sku_id', v_id, 'code', (select code from skus where id = v_id), 'existing', true);
  end if;
  v_name := regexp_replace(p.name, '\s*\([^)]*\)\s*$', '') || ' ' || trim(to_char(p_grams, 'FM999990.###')) || ' g Sample';
  insert into skus (product_id, name, pack_size, pack_unit, mrp, reorder_level, weight_grams, is_sample)
  values (p.id, v_name, p_grams, 'g', null, 0, p_grams, true)
  returning id into v_id;
  return jsonb_build_object('sku_id', v_id, 'code', (select code from skus where id = v_id), 'name', v_name);
end; $$;

-- Every La Mia Torte cookie gets a 25 g sample
insert into skus (product_id, name, pack_size, pack_unit, mrp, reorder_level, weight_grams, is_sample)
select p.id, regexp_replace(p.name, '\s*\([^)]*\)\s*$', '') || ' 25 g Sample', 25, 'g', null, 0, 25, true
  from products p join brands b on b.id = p.brand_id join categories c on c.id = p.category_id
 where b.code = 'MT' and c.name = 'Cookies' and p.item_type = 'finished' and p.active
   and not exists (select 1 from skus s where s.product_id = p.id and s.is_sample and s.pack_size = 25 and s.pack_unit = 'g');

-- Items now say whether they are a sample (stickers print "Free sample · not for sale")
create or replace function inv_item_json(p_sku uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'id', s.id, 'code', s.code, 'name', s.name, 'item_type', p.item_type, 'brand', b.name,
    'unit', s.pack_unit, 'pack_size', s.pack_size, 'mrp', s.mrp, 'barcode', s.barcode,
    'gtin', (select g.gtin from gtins g where g.sku_id = s.id and g.level = 'each' order by g.created_at limit 1),
    'on_shelf', shelf_qty(s.id, default_location_id()),
    'free', atp_qty(s.id, default_location_id()),
    'reorder_level', s.reorder_level,
    'low', atp_qty(s.id, default_location_id()) <= s.reorder_level,
    'is_batch_tracked', p.is_batch_tracked, 'shelf_life_days', p.shelf_life_days,
    'is_sample', s.is_sample)
  from skus s join products p on p.id = s.product_id left join brands b on b.id = p.brand_id
  where s.id = p_sku
$$;

-- Free samples handed out are a marketing cost
create or replace function ledger_post_stock_txn(p_txn_id uuid)
returns void language plpgsql security definer set search_path = public as $$
declare
  t stock_transactions%rowtype; r record; v_counter text; v_jl jsonb := '[]'::jsonb; v_uncosted int; v_err text;
begin
  select * into t from stock_transactions where id = p_txn_id;
  -- purchases and production post their own, richer journals
  if t.reference_type in ('purchase_receipt', 'production_order') then return; end if;
  v_counter := case
    when t.txn_type in ('goods_receipt', 'production_receipt') then 'opening'
    when t.txn_type in ('sale_issue', 'ownership_transfer', 'return_receipt') then 'cogs'
    when t.txn_type = 'adjustment' and t.reason like 'Free sample%' then 'marketing'
    else 'inventory_adj' end;
  begin
    for r in select inventory_account_key(m.sku_id) acct, sku_brand(m.sku_id) brand,
                    round(sum(m.qty * b.unit_cost), 2) val
               from stock_movements m join batches b on b.id = m.batch_id
              where m.transaction_id = t.id and m.owner_id = company_owner_id()
                and m.status not in ('damaged', 'expired') and b.unit_cost is not null
              group by 1, 2 loop
      continue when r.val = 0;
      v_jl := v_jl || jsonb_build_object('account', r.acct, 'amount', r.val, 'brand_id', r.brand)
                   || jsonb_build_object('account', v_counter, 'amount', -r.val, 'brand_id', r.brand);
    end loop;
    perform post_journal((t.created_at at time zone 'Asia/Kolkata')::date, 'stock_txn', t.id, 'main',
                         coalesce(t.code, '') || ' ' || t.txn_type || coalesce(': ' || t.reason, ''), v_jl);

    select count(*) into v_uncosted from stock_movements m left join batches b on b.id = m.batch_id
     where m.transaction_id = t.id and m.owner_id = company_owner_id() and m.status not in ('damaged', 'expired')
       and (b.id is null or b.unit_cost is null);
    if v_uncosted > 0 and t.txn_type not in ('pack', 'unpack', 'transfer') then
      perform log_accounting_exception('uncosted_stock', 'stock_txn', t.id,
        coalesce(t.code, 'Stock movement') || ': ' || v_uncosted || ' line(s) have no batch cost, so inventory value is incomplete');
    end if;
  exception when others then
    get stacked diagnostics v_err = message_text;
    perform log_accounting_exception('posting_failed', 'stock_txn', t.id, coalesce(t.code, 'Stock movement') || ' not posted: ' || v_err);
  end;
end; $$;

-- ---- 3. Reading a supplier invoice photo (request 16) -------------------
-- The read-invoice edge function calls this with the signed-in user's token:
-- it checks the person may record bills and gives Claude the suppliers and
-- items to match the invoice against. Nothing is written here.
create or replace function invoice_reader_context()
returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  perform require_role('accountant', 'manager');
  return jsonb_build_object(
    'suppliers', (select coalesce(jsonb_agg(jsonb_build_object('id', bp.id, 'name', coalesce(bp.display_name, bp.legal_name),
                     'gstin', bp.gstin, 'state', bp.state) order by bp.legal_name), '[]'::jsonb)
                    from business_partners bp
                   where exists (select 1 from partner_roles r where r.partner_id = bp.id and r.role in ('supplier', 'manufacturer'))),
    'items', (select coalesce(jsonb_agg(jsonb_build_object('sku_id', s.id, 'name', s.name, 'unit', s.pack_unit, 'type', p.item_type)
                     order by p.item_type, s.name), '[]'::jsonb)
                from skus s join products p on p.id = s.product_id
               where s.active and p.active and not s.is_sample));
end; $$;

revoke execute on all functions in schema public from public, anon;
grant execute on function storefront_catalogue(), storefront_order_status(text, text),
  storefront_notify_me(text, text, boolean, text), storefront_request_cancellation(text, text, text)
  to anon, authenticated, service_role;
grant execute on function complete_bill_inwarding(uuid, text), add_sample_pack(uuid, numeric), invoice_reader_context() to authenticated;
