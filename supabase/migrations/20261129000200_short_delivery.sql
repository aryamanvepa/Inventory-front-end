-- =====================================================================
-- Close a short delivery (owner, 2026-11-29)
--
-- When less arrives than the supplier billed, the warehouse (or a manager)
-- closes the rest of that invoice line. That records a shortfall (SHORT-…):
--   Dr Payables  (what we no longer owe, incl. GST)
--   Cr GRNI      (the goods that never came, at PO cost)
--   Cr PPV       (any price difference the bill had booked)
--   Cr Input GST (no input credit on goods not received)
-- The bill's balance due drops by the same amount; ask the supplier for a
-- credit note. The PO line counts the short qty as closed.
-- =====================================================================

alter table purchase_order_lines add column if not exists short_qty numeric(14,3) not null default 0;

create table if not exists bill_shortfalls (
  id            uuid primary key default gen_random_uuid(),
  code          text unique,                               -- SHORT-2026-000001
  bill_id       uuid not null references purchase_bills(id),
  bill_line_id  uuid not null unique references purchase_bill_lines(id),
  qty           numeric(14,3) not null check (qty > 0),
  taxable_value numeric(14,2) not null,
  tax           numeric(14,2) not null default 0,
  total         numeric(14,2) not null,
  reason        text not null,
  created_by    uuid,
  created_at    timestamptz not null default now()
);
create index if not exists bill_shortfalls_bill on bill_shortfalls (bill_id);
create trigger assign_code before insert on bill_shortfalls for each row execute function trg_assign_code('SHORT', 'yearly');
create trigger immutable before update or delete on bill_shortfalls for each row execute function trg_immutable();
alter table bill_shortfalls enable row level security;

create or replace function bill_line_short(p_bill_line_id uuid)
returns numeric language sql stable security definer set search_path = public as $$
  select coalesce((select qty from bill_shortfalls where bill_line_id = p_bill_line_id), 0)
$$;

-- What is still owed on a bill: total, less payments, less shortfalls
create or replace function bill_due(p_bill_id uuid)
returns numeric language sql stable security definer set search_path = public as $$
  select b.total - coalesce((select sum(amount) from supplier_payments where bill_id = b.id), 0)
                 - coalesce((select sum(total) from bill_shortfalls where bill_id = b.id), 0)
    from purchase_bills b where b.id = p_bill_id
$$;

create or replace function refresh_po_status(p_po uuid)
returns void language sql security definer set search_path = public as $$
  update purchase_orders po set status = case
      when po.status in ('cancelled', 'closed') then po.status
      when not exists (select 1 from purchase_order_lines where po_id = po.id and received_qty + short_qty < qty) then 'received'
      when exists (select 1 from purchase_order_lines where po_id = po.id and received_qty > 0) then 'partially_received'
      else 'open' end
   where po.id = p_po
$$;

-- Same as before, but a line closed short can't be received again
create or replace function receive_po_line_core(p_po_line_id uuid, p_qty numeric, p_lot jsonb,
                                                p_location_id uuid, p_idempotency_key text, p_bill_line_id uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_uid uuid := require_role('warehouse', 'manager');
  l purchase_order_lines%rowtype; po purchase_orders%rowtype; v_loc uuid; v_batch uuid; v_txn uuid; v_rec uuid;
  v_shelf int; v_exp date; v_mfg date;
begin
  if p_idempotency_key is not null then
    select id into v_rec from purchase_receipts where idempotency_key = p_idempotency_key;
    if v_rec is not null then return jsonb_build_object('receipt_id', v_rec, 'duplicate', true); end if;
  end if;
  select * into l from purchase_order_lines where id = p_po_line_id for update;
  if l.id is null then raise exception 'Purchase order line not found'; end if;
  select * into po from purchase_orders where id = l.po_id;
  if po.status in ('cancelled', 'closed') then raise exception 'Purchase order % is %', po.code, po.status; end if;
  if p_qty is null or p_qty <= 0 then raise exception 'Quantity must be more than zero'; end if;
  if l.received_qty + l.short_qty + p_qty > l.qty then
    raise exception 'Only % more can be received on this line', fmt_qty(greatest(l.qty - l.received_qty - l.short_qty, 0));
  end if;
  v_loc := coalesce(p_location_id, po.deliver_to_location_id);
  v_mfg := coalesce(nullif(p_lot->>'manufactured_on', '')::date, today_ist());
  select pr.shelf_life_days into v_shelf from skus s join products pr on pr.id = s.product_id where s.id = l.sku_id;
  v_exp := coalesce(nullif(p_lot->>'expires_on', '')::date, v_mfg + coalesce(v_shelf, default_shelf_life_days()));

  insert into batches (sku_id, manufacturer_partner_id, external_lot_no, manufactured_on, expires_on, quantity_produced,
                       unit_cost, qa_status, created_by)
  values (l.sku_id, case when item_type_of(l.sku_id) = 'finished' then po.supplier_id end, nullif(p_lot->>'supplier_lot_no', ''),
          v_mfg, v_exp, p_qty, l.unit_price,
          coalesce(nullif(p_lot->>'qa_status', '')::qa_status, 'released'), v_uid)
  returning id into v_batch;

  insert into purchase_receipts (po_line_id, batch_id, location_id, qty, unit_cost, idempotency_key, received_by, bill_line_id)
  values (l.id, v_batch, v_loc, p_qty, l.unit_price, p_idempotency_key, v_uid, p_bill_line_id) returning id into v_rec;

  v_txn := post_stock_txn('goods_receipt', jsonb_build_array(jsonb_build_object('sku_id', l.sku_id, 'batch_id', v_batch,
              'location_id', v_loc, 'owner_id', company_owner_id(), 'status', 'available', 'qty', p_qty)),
            'Received against ' || po.code, 'purchase_receipt', v_rec, null, true, true);

  perform post_journal(today_ist(), 'purchase_receipt', v_rec, 'main', 'Goods received ' || po.code,
    jsonb_build_array(
      jsonb_build_object('account', inventory_account_key(l.sku_id), 'debit', round(p_qty * l.unit_price, 2),
                         'brand_id', sku_brand(l.sku_id), 'partner_id', po.supplier_id),
      jsonb_build_object('account', 'grni', 'credit', round(p_qty * l.unit_price, 2), 'partner_id', po.supplier_id)));

  update purchase_order_lines set received_qty = received_qty + p_qty where id = l.id;
  perform refresh_po_status(po.id);
  perform reserve_waiting_orders(l.sku_id, v_loc);

  return jsonb_build_object('receipt_id', v_rec, 'batch_id', v_batch,
    'batch_code', (select code from batches where id = v_batch), 'expires_on', v_exp, 'po_status', (select status from purchase_orders where id = po.id));
end; $$;

create or replace function inward_bill_line(p_bill_line_id uuid, p_qty numeric, p_lot jsonb default '{}'::jsonb,
                                            p_idempotency_key text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_uid uuid := require_role('warehouse', 'manager');
  bl purchase_bill_lines%rowtype; v_left numeric; r jsonb; v_rec uuid;
begin
  if p_idempotency_key is not null then
    select id into v_rec from purchase_receipts where idempotency_key = p_idempotency_key;
    if v_rec is not null then
      return (select jsonb_build_object('receipt_id', pr.id, 'duplicate', true, 'batch_id', b.id, 'batch_code', b.code, 'expires_on', b.expires_on)
                from purchase_receipts pr join batches b on b.id = pr.batch_id where pr.id = v_rec);
    end if;
  end if;
  select * into bl from purchase_bill_lines where id = p_bill_line_id for update;
  if bl.id is null then raise exception 'Bill line not found'; end if;
  if bl.po_line_id is null then raise exception 'This line is an expense, not stock'; end if;
  if p_qty is null or p_qty <= 0 then raise exception 'Quantity must be more than zero'; end if;
  if bill_line_short(bl.id) > 0 then raise exception 'This item was closed as short. If the rest came later, ask your manager.'; end if;
  v_left := bl.qty - bill_line_inwarded(bl.id);
  if p_qty > v_left then
    raise exception 'Only % more is on this invoice. If more came, ask your manager.', fmt_qty(v_left);
  end if;
  r := receive_po_line_core(bl.po_line_id, p_qty, coalesce(p_lot, '{}'::jsonb), null, p_idempotency_key, bl.id);
  return r || jsonb_build_object('remaining', v_left - p_qty);
end; $$;

-- Less came than billed: close the rest of the line and take it off what we owe
create or replace function close_bill_line_short(p_bill_line_id uuid, p_reason text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_uid uuid := require_role('warehouse', 'manager');
  bl purchase_bill_lines%rowtype; b purchase_bills%rowtype; pol purchase_order_lines%rowtype; s bill_shortfalls%rowtype;
  v_qty numeric; v_grni numeric; v_taxable numeric; v_tax numeric; v_split jsonb;
begin
  select * into bl from purchase_bill_lines where id = p_bill_line_id for update;
  if bl.id is null then raise exception 'Bill line not found'; end if;
  if bl.po_line_id is null then raise exception 'This line is an expense, not stock'; end if;
  select * into s from bill_shortfalls where bill_line_id = bl.id;
  if s.id is not null then
    return jsonb_build_object('shortfall_id', s.id, 'code', s.code, 'qty', s.qty, 'duplicate', true);
  end if;
  v_qty := bl.qty - bill_line_inwarded(bl.id);
  if v_qty <= 0 then raise exception 'Everything on this line has already come in'; end if;
  select * into b from purchase_bills where id = bl.bill_id;
  select * into pol from purchase_order_lines where id = bl.po_line_id for update;

  v_grni := round(v_qty * pol.unit_price, 2);
  v_taxable := round(v_qty * bl.unit_price, 2);
  v_tax := round(v_taxable * bl.gst_rate / 100, 2);
  -- If the bill was already paid, the balance goes below zero: the supplier owes us (shown on the bill).
  v_split := gst_split(v_tax, b.supply_type);

  insert into bill_shortfalls (bill_id, bill_line_id, qty, taxable_value, tax, total, reason, created_by)
  values (b.id, bl.id, v_qty, v_taxable, v_tax, v_taxable + v_tax,
          coalesce(nullif(trim(p_reason), ''), 'Less came than billed'), v_uid)
  returning * into s;

  update purchase_order_lines set short_qty = short_qty + v_qty where id = pol.id;
  perform refresh_po_status(pol.po_id);

  perform post_journal(today_ist(), 'bill_shortfall', s.id, 'main',
    'Short delivery ' || s.code || ' on bill ' || b.supplier_invoice_no || ' — ask the supplier for a credit note',
    jsonb_build_array(
      jsonb_build_object('account', 'payables', 'debit', s.total, 'partner_id', b.supplier_id),
      jsonb_build_object('account', 'grni', 'credit', v_grni, 'partner_id', b.supplier_id),
      jsonb_build_object('account', 'ppv', 'amount', -(v_taxable - v_grni), 'partner_id', b.supplier_id),
      jsonb_build_object('account', 'input_cgst', 'credit', (v_split->>'cgst')::numeric, 'partner_id', b.supplier_id),
      jsonb_build_object('account', 'input_sgst', 'credit', (v_split->>'sgst')::numeric, 'partner_id', b.supplier_id),
      jsonb_build_object('account', 'input_igst', 'credit', (v_split->>'igst')::numeric, 'partner_id', b.supplier_id)));

  return jsonb_build_object('shortfall_id', s.id, 'code', s.code, 'qty', s.qty, 'total', s.total);
end; $$;

create or replace function list_bills_to_inward(p_include_done boolean default false)
returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  perform require_role('warehouse', 'manager', 'accountant');
  return (select coalesce(jsonb_agg(x order by (x->>'pending_lines')::int = 0, x->>'bill_date' desc, x->>'created_at' desc), '[]'::jsonb) from (
    select jsonb_build_object('id', b.id, 'code', b.code, 'supplier_invoice_no', b.supplier_invoice_no, 'bill_date', b.bill_date,
      'created_at', b.created_at, 'supplier', (select coalesce(display_name, legal_name) from business_partners where id = b.supplier_id),
      'lines', s.lines, 'pending_lines', s.pending, 'short_lines', s.short, 'done', s.pending = 0) x
    from purchase_bills b
    join lateral (select count(*) lines,
                         count(*) filter (where bl.qty > bill_line_inwarded(bl.id) + bill_line_short(bl.id)) pending,
                         count(*) filter (where bill_line_short(bl.id) > 0) short
                    from purchase_bill_lines bl where bl.bill_id = b.id and bl.po_line_id is not null) s on s.lines > 0
    where s.pending > 0 or (p_include_done and b.created_at > now() - interval '14 days')
  ) t);
end; $$;

create or replace function get_bill(p_bill_id uuid)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v_role staff_role := current_staff_role(); v_money boolean; b purchase_bills%rowtype; v_paid numeric; v_short numeric;
begin
  perform require_role('warehouse', 'manager', 'accountant');
  v_money := v_role in ('admin', 'manager', 'accountant');
  select * into b from purchase_bills where id = p_bill_id;
  if b.id is null then raise exception 'Bill not found'; end if;
  v_paid := coalesce((select sum(amount) from supplier_payments where bill_id = b.id), 0);
  v_short := coalesce((select sum(total) from bill_shortfalls where bill_id = b.id), 0);
  return jsonb_build_object('id', b.id, 'code', b.code, 'supplier_invoice_no', b.supplier_invoice_no, 'bill_date', b.bill_date,
    'due_date', b.due_date, 'supplier_id', b.supplier_id,
    'supplier', (select coalesce(display_name, legal_name) from business_partners where id = b.supplier_id),
    'money', case when v_money then jsonb_build_object('taxable_value', b.taxable_value, 'tax', b.cgst + b.sgst + b.igst,
       'total', b.total, 'paid', v_paid, 'short', v_short, 'outstanding', b.total - v_paid - v_short,
       'payments', (select coalesce(jsonb_agg(jsonb_build_object('code', sp.code, 'amount', sp.amount, 'method', sp.method,
                      'reference', sp.reference, 'paid_on', sp.paid_on) order by sp.paid_on, sp.created_at), '[]'::jsonb)
                    from supplier_payments sp where sp.bill_id = b.id)) end,
    'lines', (select coalesce(jsonb_agg(jsonb_build_object('id', bl.id, 'description', bl.description,
       'sku_id', s.id, 'sku_code', s.code, 'name', s.name, 'unit', s.pack_unit, 'barcode', s.barcode, 'mrp', s.mrp,
       'item_type', pr.item_type, 'shelf_life_days', pr.shelf_life_days,
       'qty', bl.qty, 'inwarded', bill_line_inwarded(bl.id), 'short', bill_line_short(bl.id),
       'remaining', bl.qty - bill_line_inwarded(bl.id) - bill_line_short(bl.id),
       'short_note', (select jsonb_build_object('code', sf.code, 'reason', sf.reason, 'at', sf.created_at,
                        'by', (select full_name from staff_profiles where user_id = sf.created_by),
                        'total', case when v_money then sf.total end)
                        from bill_shortfalls sf where sf.bill_line_id = bl.id),
       'batches', (select coalesce(jsonb_agg(jsonb_build_object('code', bt.code, 'qty', rc.qty, 'expires_on', bt.expires_on,
                     'received_at', rc.received_at, 'by', (select full_name from staff_profiles where user_id = rc.received_by))
                     order by rc.received_at), '[]'::jsonb)
                   from purchase_receipts rc join batches bt on bt.id = rc.batch_id where rc.bill_line_id = bl.id)
       ) order by bl.description), '[]'::jsonb)
      from purchase_bill_lines bl join purchase_order_lines pol on pol.id = bl.po_line_id
      join skus s on s.id = pol.sku_id join products pr on pr.id = s.product_id where bl.bill_id = b.id));
end; $$;

create or replace function record_supplier_payment(p_supplier_id uuid, p_amount numeric, p_method text default 'bank_transfer',
  p_reference text default null, p_bill_id uuid default null, p_paid_on date default null, p_idempotency_key text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_id uuid; v_code text; v_date date := coalesce(p_paid_on, today_ist());
begin
  perform require_role('admin');   -- owner decision 2026-11-29: only the admin clears supplier bills
  if p_idempotency_key is not null then
    select id, code into v_id, v_code from supplier_payments where idempotency_key = p_idempotency_key;
    if v_id is not null then return jsonb_build_object('payment_id', v_id, 'code', v_code, 'duplicate', true); end if;
  end if;
  if p_amount is null or p_amount <= 0 then raise exception 'Amount must be more than zero'; end if;
  if p_bill_id is not null and not exists (select 1 from purchase_bills where id = p_bill_id and supplier_id = p_supplier_id) then
    raise exception 'That bill belongs to a different supplier';
  end if;
  if p_bill_id is not null and p_amount > bill_due(p_bill_id) then
    raise exception 'That is more than the % still due on this bill', '₹' || to_char(bill_due(p_bill_id), 'FM99999999990.00');
  end if;
  insert into supplier_payments (supplier_id, bill_id, amount, method, reference, paid_on, idempotency_key, created_by)
  values (p_supplier_id, p_bill_id, p_amount, coalesce(p_method, 'bank_transfer'), p_reference, v_date, p_idempotency_key, auth.uid())
  returning id, code into v_id, v_code;
  perform post_journal(v_date, 'supplier_payment', v_id, 'main', 'Payment ' || v_code || coalesce(' ref ' || p_reference, ''),
    jsonb_build_array(
      jsonb_build_object('account', 'payables', 'debit', p_amount, 'partner_id', p_supplier_id),
      jsonb_build_object('account', payment_account_key(p_method), 'credit', p_amount, 'partner_id', p_supplier_id)));
  return jsonb_build_object('payment_id', v_id, 'code', v_code);
end; $$;

create or replace function list_bills(p_supplier_id uuid default null)
returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  perform require_role('manager', 'accountant');
  return (select coalesce(jsonb_agg(x order by x->>'bill_date' desc), '[]'::jsonb) from (
    select jsonb_build_object('id', b.id, 'code', b.code, 'supplier_invoice_no', b.supplier_invoice_no, 'bill_date', b.bill_date,
      'due_date', b.due_date, 'supplier', (select coalesce(display_name, legal_name) from business_partners where id = b.supplier_id),
      'supplier_id', b.supplier_id, 'taxable_value', b.taxable_value, 'tax', b.cgst + b.sgst + b.igst, 'total', b.total,
      'paid', (select coalesce(sum(amount), 0) from supplier_payments where bill_id = b.id),
      'short', (select coalesce(sum(total), 0) from bill_shortfalls where bill_id = b.id),
      'outstanding', bill_due(b.id)) x
    from purchase_bills b where p_supplier_id is null or b.supplier_id = p_supplier_id
  ) t);
end; $$;

create or replace function payables_ageing()
returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  perform require_finance();
  return (with b as (
      select pb.id, pb.code, pb.supplier_invoice_no, pb.bill_date, coalesce(pb.due_date, pb.bill_date) due_date,
             (select coalesce(display_name, legal_name) from business_partners where id = pb.supplier_id) supplier,
             bill_due(pb.id) due
        from purchase_bills pb)
    select jsonb_build_object(
      'total_due', coalesce(sum(due) filter (where due > 0), 0),
      'overdue', coalesce(sum(due) filter (where due > 0 and due_date < today_ist()), 0),
      'unallocated_payments', (select coalesce(sum(amount), 0) from supplier_payments where bill_id is null),
      'open_bills', coalesce(jsonb_agg(jsonb_build_object('code', code, 'supplier_invoice_no', supplier_invoice_no, 'supplier', supplier,
                      'bill_date', bill_date, 'due_date', due_date, 'due', due, 'overdue', due_date < today_ist())
                      order by due_date) filter (where due > 0), '[]'::jsonb))
    from b);
end; $$;

revoke execute on all functions in schema public from public, anon;
revoke execute on function receive_po_line_core(uuid, numeric, jsonb, uuid, text, uuid), bill_line_inwarded(uuid),
  bill_line_short(uuid), bill_due(uuid) from authenticated, service_role;
grant execute on function storefront_catalogue(), storefront_order_status(text, text),
  storefront_notify_me(text, text, boolean, text), storefront_request_cancellation(text, text, text)
  to anon, authenticated, service_role;
grant execute on function close_bill_line_short(uuid, text), inward_bill_line(uuid, numeric, jsonb, text), list_bills_to_inward(boolean),
  get_bill(uuid), list_bills(uuid), payables_ageing(), record_supplier_payment(uuid, numeric, text, text, uuid, date, text) to authenticated;
