-- =====================================================================
-- Stock in from the supplier's invoice (owner, 2026-11-29)
--
-- Warehouse flow: list of supplier invoices waiting to be counted in ->
-- tap a bill -> tap an item -> confirm qty + print batch labels.
--  * A bill may now be recorded before the goods are counted in (up to the
--    ordered qty). Items with no purchase order get one made automatically.
--  * purchase_receipts.bill_line_id ties each receipt to the invoice line.
--  * inward_bill_line() receives against a bill line; list_bills_to_inward()
--    and get_bill() feed the three screens.
--  * Supplier payments: admin only, and never more than a bill's balance.
-- =====================================================================

alter table purchase_receipts add column if not exists bill_line_id uuid references purchase_bill_lines(id);
create index if not exists purchase_receipts_bill_line on purchase_receipts (bill_line_id);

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
  if l.received_qty + p_qty > l.qty then
    raise exception 'Only % more can be received on this line', fmt_qty(l.qty - l.received_qty);
  end if;
  v_loc := coalesce(p_location_id, po.deliver_to_location_id);
  v_mfg := coalesce(nullif(p_lot->>'manufactured_on', '')::date, today_ist());
  select pr.shelf_life_days into v_shelf from skus s join products pr on pr.id = s.product_id where s.id = l.sku_id;
  v_exp := coalesce(nullif(p_lot->>'expires_on', '')::date, v_mfg + coalesce(v_shelf, 365));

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
  -- new stock may unblock customer orders waiting for this SKU
  perform reserve_waiting_orders(l.sku_id, v_loc);

  return jsonb_build_object('receipt_id', v_rec, 'batch_id', v_batch,
    'batch_code', (select code from batches where id = v_batch), 'expires_on', v_exp, 'po_status', (select status from purchase_orders where id = po.id));
end; $$;

create or replace function receive_purchase(p_po_line_id uuid, p_qty numeric, p_lot jsonb default '{}'::jsonb,
                                            p_location_id uuid default null, p_idempotency_key text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
begin
  return receive_po_line_core(p_po_line_id, p_qty, coalesce(p_lot, '{}'::jsonb), p_location_id, p_idempotency_key, null);
end; $$;

create or replace function record_purchase_bill(p jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_supplier uuid := (p->>'supplier_id')::uuid; v_bill purchase_bills%rowtype; v_key text := nullif(p->>'idempotency_key', '');
  v_supply text; v_company text := company_state_code(); v_sup_state text;
  l jsonb; pol purchase_order_lines%rowtype; v_qty numeric; v_price numeric; v_rate numeric; v_taxable numeric; v_tax numeric;
  v_tot_taxable numeric := 0; v_tot_tax numeric := 0; v_jl jsonb := '[]'::jsonb; v_split jsonb; v_id uuid; v_date date;
  v_lines jsonb := '[]'::jsonb; v_po uuid; v_in jsonb := '[]'::jsonb; v_n int := 0; v_line uuid;
begin
  perform require_role('accountant', 'manager');
  if v_key is not null then
    select * into v_bill from purchase_bills where idempotency_key = v_key;
    if v_bill.id is not null then return jsonb_build_object('bill_id', v_bill.id, 'code', v_bill.code, 'duplicate', true); end if;
  end if;
  if coalesce(trim(p->>'supplier_invoice_no'), '') = '' then raise exception 'Enter the supplier''s invoice number'; end if;
  if v_company is null then raise exception 'Set the company GSTIN and state first (Accounts → Company)'; end if;
  v_sup_state := partner_state_code(v_supplier);
  v_supply := case when v_sup_state is null or v_sup_state = v_company then 'intra' else 'inter' end;
  v_date := coalesce(nullif(p->>'bill_date', '')::date, today_ist());
  if v_date > today_ist() then raise exception 'The bill date can''t be in the future'; end if;

  -- Items on the bill with no purchase order: make one behind the scenes so receipts and GRNI still match
  for l in select * from jsonb_array_elements(coalesce(p->'lines', '[]'::jsonb)) loop
    if nullif(l->>'po_line_id', '') is null and nullif(l->>'sku_id', '') is not null then
      if coalesce((l->>'qty')::numeric, 0) <= 0 then raise exception 'Enter the quantity for each item on the bill'; end if;
      if nullif(l->>'unit_price', '') is null or (l->>'unit_price')::numeric < 0 then raise exception 'Enter the price for each item on the bill'; end if;
      if v_po is null then
        insert into purchase_orders (supplier_id, deliver_to_location_id, notes, created_by)
        values (v_supplier, default_location_id(), 'Made from supplier invoice ' || trim(p->>'supplier_invoice_no'), auth.uid())
        returning id into v_po;
      end if;
      v_n := v_n + 1;
      insert into purchase_order_lines (po_id, line_no, sku_id, qty, unit_price, gst_rate)
      values (v_po, v_n, (l->>'sku_id')::uuid, (l->>'qty')::numeric, (l->>'unit_price')::numeric, coalesce(nullif(l->>'gst_rate', '')::numeric, 0))
      returning id into v_line;
      v_in := v_in || (l - 'sku_id' || jsonb_build_object('po_line_id', v_line));
    else
      v_in := v_in || l;
    end if;
  end loop;
  p := jsonb_set(p, '{lines}', v_in);
  if v_po is not null and nullif(p->>'po_id', '') is null then p := jsonb_set(p, '{po_id}', to_jsonb(v_po)); end if;

  for l in select * from jsonb_array_elements(p->'lines') loop
    if nullif(l->>'po_line_id', '') is not null then
      select * into pol from purchase_order_lines where id = (l->>'po_line_id')::uuid for update;
      if pol.id is null then raise exception 'Purchase order line not found'; end if;
      v_qty := (l->>'qty')::numeric;
      -- The supplier's invoice often arrives with the goods, so a bill may come before the stock is counted in:
      -- up to the ordered quantity. Receiving later clears GRNI.
      if v_qty is null or v_qty <= 0 or pol.billed_qty + v_qty > pol.qty then
        raise exception 'Can bill at most % of % (ordered but not yet billed)', fmt_qty(pol.qty - pol.billed_qty),
          (select code from skus where id = pol.sku_id);
      end if;
      v_price := coalesce(nullif(l->>'unit_price', '')::numeric, pol.unit_price);
      v_rate := coalesce(nullif(l->>'gst_rate', '')::numeric, pol.gst_rate);
      v_taxable := round(v_qty * v_price, 2);
      v_tax := round(v_taxable * v_rate / 100, 2);
      update purchase_order_lines set billed_qty = billed_qty + v_qty where id = pol.id;
      v_jl := v_jl || jsonb_build_object('account', 'grni', 'debit', round(v_qty * pol.unit_price, 2), 'partner_id', v_supplier)
                   || jsonb_build_object('account', 'ppv', 'amount', v_taxable - round(v_qty * pol.unit_price, 2), 'partner_id', v_supplier);
      v_lines := v_lines || jsonb_build_object('po_line_id', pol.id, 'description', (select name from skus where id = pol.sku_id),
                   'qty', v_qty, 'unit_price', v_price, 'taxable', v_taxable, 'rate', v_rate, 'tax', v_tax);
    else
      v_taxable := round((l->>'amount')::numeric, 2);
      if v_taxable is null or v_taxable <= 0 then raise exception 'Enter the amount (before GST) for each expense line'; end if;
      v_rate := coalesce(nullif(l->>'gst_rate', '')::numeric, 0);
      v_tax := round(v_taxable * v_rate / 100, 2);
      v_jl := v_jl || jsonb_build_object('account', coalesce(l->>'expense_account', 'other_expenses'), 'debit', v_taxable,
                                         'partner_id', v_supplier, 'memo', l->>'description');
      v_lines := v_lines || jsonb_build_object('account_id', acct(coalesce(l->>'expense_account', 'other_expenses')),
                   'description', coalesce(nullif(l->>'description', ''), 'Expense'), 'qty', 1, 'unit_price', v_taxable,
                   'taxable', v_taxable, 'rate', v_rate, 'tax', v_tax);
    end if;
    v_tot_taxable := v_tot_taxable + v_taxable; v_tot_tax := v_tot_tax + v_tax;
  end loop;
  if v_tot_taxable <= 0 then raise exception 'The bill has no lines'; end if;

  v_split := gst_split(v_tot_tax, v_supply);
  insert into purchase_bills (supplier_id, supplier_invoice_no, bill_date, due_date, po_id, supply_type, taxable_value,
                              cgst, sgst, igst, total, notes, idempotency_key, created_by)
  values (v_supplier, trim(p->>'supplier_invoice_no'), v_date, nullif(p->>'due_date', '')::date, nullif(p->>'po_id', '')::uuid,
          v_supply, v_tot_taxable, (v_split->>'cgst')::numeric, (v_split->>'sgst')::numeric, (v_split->>'igst')::numeric,
          v_tot_taxable + v_tot_tax, nullif(p->>'notes', ''), v_key, auth.uid())
  returning * into v_bill;

  insert into purchase_bill_lines (bill_id, po_line_id, account_id, description, qty, unit_price, taxable_value, gst_rate, tax)
  select v_bill.id, nullif(x->>'po_line_id', '')::uuid, nullif(x->>'account_id', '')::uuid, x->>'description',
         (x->>'qty')::numeric, (x->>'unit_price')::numeric, (x->>'taxable')::numeric, (x->>'rate')::numeric, (x->>'tax')::numeric
    from jsonb_array_elements(v_lines) x;

  v_jl := v_jl
    || jsonb_build_object('account', 'input_cgst', 'debit', (v_split->>'cgst')::numeric, 'partner_id', v_supplier)
    || jsonb_build_object('account', 'input_sgst', 'debit', (v_split->>'sgst')::numeric, 'partner_id', v_supplier)
    || jsonb_build_object('account', 'input_igst', 'debit', (v_split->>'igst')::numeric, 'partner_id', v_supplier)
    || jsonb_build_object('account', 'payables', 'credit', v_bill.total, 'partner_id', v_supplier);
  v_id := post_journal(v_date, 'purchase_bill', v_bill.id, 'main',
            'Bill ' || v_bill.supplier_invoice_no || ' from ' || (select coalesce(display_name, legal_name) from business_partners where id = v_supplier), v_jl);
  return jsonb_build_object('bill_id', v_bill.id, 'code', v_bill.code, 'total', v_bill.total, 'supply_type', v_supply,
    'journal_code', (select code from journal_entries where id = v_id));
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
  if p_bill_id is not null and p_amount > (select b.total - coalesce((select sum(amount) from supplier_payments where bill_id = b.id), 0)
                                             from purchase_bills b where b.id = p_bill_id) then
    raise exception 'That is more than the % still due on this bill',
      (select '₹' || to_char(b.total - coalesce((select sum(amount) from supplier_payments where bill_id = b.id), 0), 'FM99999999990.00') from purchase_bills b where b.id = p_bill_id);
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

create or replace function bill_line_inwarded(p_bill_line_id uuid)
returns numeric language sql stable security definer set search_path = public as $$
  select coalesce(sum(qty), 0) from purchase_receipts where bill_line_id = p_bill_line_id
$$;

-- Count one invoice line into stock (all or part of it); returns the new batch for its labels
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
  v_left := bl.qty - bill_line_inwarded(bl.id);
  if p_qty > v_left then
    raise exception 'Only % more is on this invoice. If more came, ask your manager.', fmt_qty(v_left);
  end if;
  r := receive_po_line_core(bl.po_line_id, p_qty, coalesce(p_lot, '{}'::jsonb), null, p_idempotency_key, bl.id);
  return r || jsonb_build_object('remaining', v_left - p_qty);
end; $$;

-- Screen 1: supplier invoices with stock to count in (and, if asked, recently finished ones)
create or replace function list_bills_to_inward(p_include_done boolean default false)
returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  perform require_role('warehouse', 'manager', 'accountant');
  return (select coalesce(jsonb_agg(x order by (x->>'pending_lines')::int = 0, x->>'bill_date' desc, x->>'created_at' desc), '[]'::jsonb) from (
    select jsonb_build_object('id', b.id, 'code', b.code, 'supplier_invoice_no', b.supplier_invoice_no, 'bill_date', b.bill_date,
      'created_at', b.created_at, 'supplier', (select coalesce(display_name, legal_name) from business_partners where id = b.supplier_id),
      'lines', s.lines, 'pending_lines', s.pending, 'done', s.pending = 0) x
    from purchase_bills b
    join lateral (select count(*) lines, count(*) filter (where bl.qty > bill_line_inwarded(bl.id)) pending
                    from purchase_bill_lines bl where bl.bill_id = b.id and bl.po_line_id is not null) s on s.lines > 0
    where s.pending > 0 or (p_include_done and b.created_at > now() - interval '14 days')
  ) t);
end; $$;

-- Screen 2: one invoice, its items and what has been counted in. Money only for those who handle it.
create or replace function get_bill(p_bill_id uuid)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v_role staff_role := current_staff_role(); v_money boolean; b purchase_bills%rowtype; v_paid numeric;
begin
  perform require_role('warehouse', 'manager', 'accountant');
  v_money := v_role in ('admin', 'manager', 'accountant');
  select * into b from purchase_bills where id = p_bill_id;
  if b.id is null then raise exception 'Bill not found'; end if;
  v_paid := coalesce((select sum(amount) from supplier_payments where bill_id = b.id), 0);
  return jsonb_build_object('id', b.id, 'code', b.code, 'supplier_invoice_no', b.supplier_invoice_no, 'bill_date', b.bill_date,
    'due_date', b.due_date, 'supplier_id', b.supplier_id,
    'supplier', (select coalesce(display_name, legal_name) from business_partners where id = b.supplier_id),
    'money', case when v_money then jsonb_build_object('taxable_value', b.taxable_value, 'tax', b.cgst + b.sgst + b.igst,
       'total', b.total, 'paid', v_paid, 'outstanding', b.total - v_paid,
       'payments', (select coalesce(jsonb_agg(jsonb_build_object('code', sp.code, 'amount', sp.amount, 'method', sp.method,
                      'reference', sp.reference, 'paid_on', sp.paid_on) order by sp.paid_on, sp.created_at), '[]'::jsonb)
                    from supplier_payments sp where sp.bill_id = b.id)) end,
    'lines', (select coalesce(jsonb_agg(jsonb_build_object('id', bl.id, 'description', bl.description,
       'sku_id', s.id, 'sku_code', s.code, 'name', s.name, 'unit', s.pack_unit, 'barcode', s.barcode, 'mrp', s.mrp,
       'item_type', pr.item_type, 'shelf_life_days', pr.shelf_life_days,
       'qty', bl.qty, 'inwarded', bill_line_inwarded(bl.id), 'remaining', bl.qty - bill_line_inwarded(bl.id),
       'batches', (select coalesce(jsonb_agg(jsonb_build_object('code', bt.code, 'qty', rc.qty, 'expires_on', bt.expires_on,
                     'received_at', rc.received_at, 'by', (select full_name from staff_profiles where user_id = rc.received_by))
                     order by rc.received_at), '[]'::jsonb)
                   from purchase_receipts rc join batches bt on bt.id = rc.batch_id where rc.bill_line_id = bl.id)
       ) order by bl.description), '[]'::jsonb)
      from purchase_bill_lines bl join purchase_order_lines pol on pol.id = bl.po_line_id
      join skus s on s.id = pol.sku_id join products pr on pr.id = s.product_id where bl.bill_id = b.id));
end; $$;

create or replace function list_purchase_orders(p_status text default null)
returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  perform require_role('warehouse', 'manager', 'accountant');
  return (select coalesce(jsonb_agg(x order by x->>'created_at' desc), '[]'::jsonb) from (
    select jsonb_build_object('id', po.id, 'code', po.code, 'status', po.status, 'order_date', po.order_date,
      'expected_date', po.expected_date, 'created_at', po.created_at,
      'supplier', (select coalesce(display_name, legal_name) from business_partners where id = po.supplier_id),
      'supplier_id', po.supplier_id, 'location', (select name from locations where id = po.deliver_to_location_id),
      'value', (select sum(round(qty * unit_price, 2)) from purchase_order_lines where po_id = po.id),
      'lines', (select jsonb_agg(jsonb_build_object('id', l.id, 'sku_id', l.sku_id, 'sku_code', s.code, 'name', s.name,
                  'unit', s.pack_unit, 'qty', l.qty, 'unit_price', l.unit_price, 'gst_rate', l.gst_rate,
                  'received_qty', l.received_qty, 'billed_qty', l.billed_qty) order by l.line_no)
                from purchase_order_lines l join skus s on s.id = l.sku_id where l.po_id = po.id)) x
    from purchase_orders po
    where p_status is null or p_status = '' or po.status = p_status
       or (p_status = 'open_any' and po.status in ('open', 'partially_received'))
       or (p_status = 'to_bill' and exists (select 1 from purchase_order_lines where po_id = po.id and billed_qty < received_qty))
       -- a bill can now come before the goods: anything ordered but not yet billed
       or (p_status = 'billable' and po.status <> 'cancelled' and exists (select 1 from purchase_order_lines where po_id = po.id and billed_qty < qty))
  ) t);
end; $$;

revoke execute on all functions in schema public from public, anon;
revoke execute on function receive_po_line_core(uuid, numeric, jsonb, uuid, text, uuid), bill_line_inwarded(uuid) from authenticated, service_role;
grant execute on function storefront_catalogue(), storefront_order_status(text, text),
  storefront_notify_me(text, text, boolean, text), storefront_request_cancellation(text, text, text)
  to anon, authenticated, service_role;
grant execute on function inward_bill_line(uuid, numeric, jsonb, text), list_bills_to_inward(boolean), get_bill(uuid), list_purchase_orders(text),
  receive_purchase(uuid, numeric, jsonb, uuid, text), record_purchase_bill(jsonb),
  record_supplier_payment(uuid, numeric, text, text, uuid, date, text) to authenticated;
