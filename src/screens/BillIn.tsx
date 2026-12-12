// Stock in from the supplier's invoice (owner, 2026-11-29). Three screens:
//   1. #/inventory/in                       supplier bills waiting to be counted in
//   2. #/inventory/in/bill/<billId>         the bill's items (admin also pays the bill here)
//   3. #/inventory/in/bill/<billId>/<line>  how many came + best before -> confirm & print batch stickers
import { useState } from 'react';
import { useAction, useApp, useRpc } from '../lib/app';
import { newKey } from '../lib/backend';
import { useT } from '../lib/i18n';
import { Scanner, feedback } from '../components/Scanner';
import { parseGs1Barcode } from '../lib/gs1';
import { Card, date, Empty, ErrorBox, Field, inr, Loading, Page, qty, Sheet, ymd } from '../components/ui';
import { Icon, ICONS, LangButton, QtyPad } from './Inventory';
import { PrintPage, savedSize, SIZES, Sticker } from './Labels';

const inr2 = (v: unknown) => inr(v, 2);
const num = (s: string) => s.replace(/[^\d.]/g, '');
// finished goods are counted in packs; materials in their stock unit (kg, pcs…)
const unitOf = (l: any, t: ReturnType<typeof useT>['t']) => (l.item_type === 'finished' ? t('packs') : l.unit);

// ---- Screen 1 -------------------------------------------------------------
export function BillsToInward() {
  const { t, lang, setLang } = useT();
  const [showDone, setShowDone] = useState(false);
  const list = useRpc<any[]>('list_bills_to_inward', { p_include_done: showDone }, [showDone]);
  const bills = list.data ?? [];
  const waiting = bills.filter((b) => !b.done);
  const done = bills.filter((b) => b.done);
  return (
    <Page narrow title={t('bills_in_title')} back="inventory" actions={<LangButton lang={lang} setLang={setLang} />}>
      <p className="muted">{t('bills_in_hint')}</p>
      <a className="btn btn-big" href="#/inventory/in/other"><Icon d={ICONS.in} size={22} /> {t('not_on_bill')}</a>
      {list.error && <ErrorBox text={list.error} onRetry={list.reload} />}
      {list.loading && !list.data && <Loading text={t('loading')} />}
      {list.data && waiting.length === 0 && <Empty>{t('bills_in_empty')}</Empty>}
      <div className="stack">
        {waiting.map((b) => <BillCard key={b.id} b={b} t={t} />)}
      </div>
      {showDone && done.length > 0 && (
        <>
          <h2 className="flow-title small-title">{t('bills_recent')}</h2>
          <div className="stack">{done.map((b) => <BillCard key={b.id} b={b} t={t} />)}</div>
        </>
      )}
      <button type="button" className="btn btn-ghost" onClick={() => setShowDone(!showDone)}>{showDone ? t('bills_hide_done') : t('bills_show_done')}</button>
    </Page>
  );
}

function BillCard({ b, t }: { b: any; t: ReturnType<typeof useT>['t'] }) {
  return (
    <a className={`card card-button bill-card ${b.done ? 'is-done' : ''}`} href={`#/inventory/in/bill/${b.id}`}>
      <span className="bill-card-main">
        <strong>{b.supplier}</strong>
        <span className="muted small">{t('invoice_no')} <span className="mono">{b.supplier_invoice_no}</span> · {date(b.bill_date)}</span>
      </span>
      <span className={`bill-card-count ${b.done ? 'ok' : ''}`}>
        {b.done ? <><Icon d={ICONS.check} size={20} /> {t('all_in')}{b.short_lines > 0 ? ` · ${t('bill_short')} ${b.short_lines}` : ''}</> : t('items_left', { n: b.pending_lines, m: b.lines })}
      </span>
    </a>
  );
}

// ---- Screen 2 -------------------------------------------------------------
export function BillDetail({ billId }: { billId: string }) {
  const { t, lang, setLang } = useT();
  const { can } = useApp();
  const bill = useRpc<any>('get_bill', { p_bill_id: billId }, [billId]);
  const [pay, setPay] = useState(false);
  const [finish, setFinish] = useState(false);
  const b = bill.data;
  const pending = (b?.lines ?? []).filter((l: any) => Number(l.remaining) > 0);
  const done = (b?.lines ?? []).filter((l: any) => Number(l.remaining) <= 0);
  return (
    <Page narrow title={b ? b.supplier : t('loading')} back="inventory/in" actions={<LangButton lang={lang} setLang={setLang} />}>
      {bill.error && <ErrorBox text={bill.error} onRetry={bill.reload} />}
      {!b && !bill.error && <Loading text={t('loading')} />}
      {b && (
        <>
          <p className="muted">{t('invoice_no')} <span className="mono">{b.supplier_invoice_no}</span> · {date(b.bill_date)}</p>
          <h2 className="flow-title">{pending.length ? t('tap_item') : <><Icon d={ICONS.check} size={24} /> {t('inward_completed')}</>}</h2>
          <div className="stack">
            {pending.map((l: any) => (
              <a key={l.id} className="card card-button bill-line" href={`#/inventory/in/bill/${billId}/${l.id}`}>
                <span className="bill-card-main">
                  <strong>{l.name}</strong>
                  <span className="muted small">{t('on_bill')}: {qty(l.qty)} {unitOf(l, t)}{Number(l.inwarded) > 0 ? ` · ${t('counted_in')}: ${qty(l.inwarded)}` : ''}</span>
                </span>
                <span className="bill-card-count">{qty(l.remaining)} {unitOf(l, t)} →</span>
              </a>
            ))}
            {done.map((l: any) => (
              <div key={l.id} className="card bill-line is-done">
                <span className="bill-card-main">
                  <strong>{l.name}</strong>
                  <span className="muted small">{l.batches.map((x: any) => `${x.code} · ${qty(x.qty)} ${unitOf(l, t)}`).join(' · ')}</span>
                  {Number(l.short) > 0 && l.short_note && (
                    <span className="warn-text small">{t('short_line', { n: qty(l.short), unit: unitOf(l, t) })} · {l.short_note.reason}{l.short_note.total != null ? ` · −${inr2(l.short_note.total)}` : ''}</span>
                  )}
                </span>
                <span className={`bill-card-count ${Number(l.short) > 0 ? '' : 'ok'}`}><Icon d={ICONS.check} size={20} /> {qty(l.inwarded)}{Number(l.short) > 0 ? ` / ${qty(l.qty)}` : ''} {unitOf(l, t)}</span>
              </div>
            ))}
          </div>
          {pending.length > 0 && (
            <button type="button" className="btn btn-big" onClick={() => setFinish(true)}><Icon d={ICONS.check} size={22} /> {t('inward_complete')}</button>
          )}
          {finish && <CompleteSheet bill={b} pending={pending} onClose={() => setFinish(false)} onDone={() => { setFinish(false); bill.reload(); }} />}
          {b.money && can('admin') && (
            <Card>
              <strong>{t('bill_payment')}</strong>
              <div className="small">{t('bill_total')} {inr2(b.money.total)}{Number(b.money.short) > 0 ? ` · ${t('bill_short')} −${inr2(b.money.short)}` : ''} · {t('bill_paid')} {inr2(b.money.paid)} · <strong className={Number(b.money.outstanding) > 0 ? 'bad' : ''}>{t('bill_due')} {inr2(Math.max(0, Number(b.money.outstanding)))}</strong></div>
              {Number(b.money.outstanding) < 0 && <p className="warn-text small"><strong>{t('supplier_owes', { amt: inr2(-Number(b.money.outstanding)) })}</strong></p>}
              {b.money.payments.length > 0 && (
                <ul className="plain small">{b.money.payments.map((p: any) => <li key={p.code}>{date(p.paid_on)} · {inr2(p.amount)} · {p.method.replace('_', ' ')}{p.reference ? ` · ${p.reference}` : ''}</li>)}</ul>
              )}
              {Number(b.money.outstanding) > 0
                ? <button type="button" className="btn btn-primary btn-big" onClick={() => setPay(true)}>{t('pay_bill')} · {inr2(b.money.outstanding)}</button>
                : <span className="good small"><Icon d={ICONS.check} size={18} /> {t('bill_cleared')}</span>}
            </Card>
          )}
          {pay && <PayBillSheet bill={b} onClose={() => setPay(false)} onDone={() => { setPay(false); bill.reload(); }} />}
        </>
      )}
    </Page>
  );
}

// Finish a bill: whatever has not been counted in is closed as short
function CompleteSheet({ bill, pending, onClose, onDone }: { bill: any; pending: any[]; onClose(): void; onDone(): void }) {
  const { t } = useT();
  const reasons = [t('short_reason_less'), t('short_reason_damaged'), t('short_reason_wrong')];
  const [reason, setReason] = useState(reasons[0]);
  const { run, busy } = useAction();
  return (
    <Sheet title={t('inward_complete_q')} onClose={onClose}>
      <p className="muted small">{bill.supplier} · {t('invoice_no')} <span className="mono">{bill.supplier_invoice_no}</span></p>
      <p><strong>{t('inward_will_close')}</strong></p>
      <ul className="plain">{pending.map((l) => <li key={l.id}>{l.name} · <strong>{qty(l.remaining)} {unitOf(l, t)}</strong></li>)}</ul>
      <div className="chip-row">
        {reasons.map((r) => (
          <button type="button" key={r} className={`chip-btn ${reason === r ? 'on' : ''}`} aria-pressed={reason === r} onClick={() => setReason(r)}>{r}</button>
        ))}
      </div>
      <p className="muted small">{t('inward_complete_hint')}</p>
      <button type="button" className="btn btn-primary btn-big" disabled={busy} onClick={async () => {
        const r = await run<any>('complete_bill_inwarding', { p_bill_id: bill.id, p_reason: reason }, t('inward_completed'));
        if (r) onDone();
      }}>{busy ? t('loading') : t('inward_complete_yes')}</button>
    </Sheet>
  );
}

// Admin only: clear (all or part of) a supplier bill
function PayBillSheet({ bill, onClose, onDone }: { bill: any; onClose(): void; onDone(): void }) {
  const { t } = useT();
  const [amount, setAmount] = useState(String(bill.money.outstanding));
  const [method, setMethod] = useState('bank_transfer');
  const [refNo, setRefNo] = useState('');
  const [paidOn, setPaidOn] = useState(ymd());
  const [key] = useState(() => newKey('spay'));
  const { run, busy } = useAction();
  const amt = Number(amount);
  const tooMuch = amt > Number(bill.money.outstanding);
  return (
    <Sheet title={t('pay_bill')} onClose={onClose}>
      <p className="muted">{bill.supplier} · {bill.supplier_invoice_no} · {t('bill_due')} {inr2(bill.money.outstanding)}</p>
      <div className="row-gap">
        <Field label="Amount ₹"><input inputMode="decimal" value={amount} onChange={(e) => setAmount(num(e.target.value))} /></Field>
        <Field label={t('paid_by')}>
          <select value={method} onChange={(e) => setMethod(e.target.value)}>
            <option value="bank_transfer">Bank transfer</option><option value="upi">UPI</option><option value="cheque">Cheque</option><option value="cash">Cash</option>
          </select>
        </Field>
      </div>
      <div className="row-gap">
        <Field label={t('paid_on')}><input type="date" value={paidOn} max={ymd()} onChange={(e) => setPaidOn(e.target.value)} /></Field>
        <Field label="Reference (UTR / cheque no.)"><input value={refNo} onChange={(e) => setRefNo(e.target.value)} /></Field>
      </div>
      {tooMuch && <p className="bad small">{t('pay_too_much')}</p>}
      <button type="button" className="btn btn-primary btn-big" disabled={busy || !(amt > 0) || tooMuch} onClick={async () => {
        const r = await run<any>('record_supplier_payment', { p_supplier_id: bill.supplier_id, p_amount: amt, p_method: method,
          p_reference: refNo || null, p_bill_id: bill.id, p_paid_on: paidOn, p_idempotency_key: key }, t('payment_saved'));
        if (r) onDone();
      }}>{busy ? t('loading') : `${t('pay_bill')} · ${inr2(amt || 0)}`}</button>
    </Sheet>
  );
}

// ---- Screen 3 -------------------------------------------------------------
export function BillLineInward({ billId, lineId }: { billId: string; lineId: string }) {
  const { t, lang, setLang } = useT();
  const bill = useRpc<any>('get_bill', { p_bill_id: billId }, [billId]);
  const line = bill.data?.lines.find((l: any) => l.id === lineId);
  return (
    <Page narrow title={line ? line.name : t('loading')} back={`inventory/in/bill/${billId}`} actions={<LangButton lang={lang} setLang={setLang} />}>
      {bill.error && <ErrorBox text={bill.error} onRetry={bill.reload} />}
      {!bill.data && !bill.error && <Loading text={t('loading')} />}
      {bill.data && !line && <ErrorBox text={t('line_missing')} />}
      {line && <InwardForm key={line.id} billId={billId} bill={bill.data} line={line} />}
    </Page>
  );
}

function InwardForm({ billId, bill, line }: { billId: string; bill: any; line: any }) {
  const { t } = useT();
  const remaining = Number(line.remaining);
  const [n, setN] = useState(remaining > 0 ? String(remaining) : '');
  // Manual expiry by default unless filled directly from a scanned GS1 barcode
  const [exp, setExp] = useState('');
  const [lot, setLot] = useState('');
  // packed products get one sticker per pack; bags/crates of material one each (staff can change it)
  const [stickers, setStickers] = useState(String(line.item_type === 'finished' ? Math.max(1, Math.min(200, Math.floor(remaining))) : 1));
  const [key] = useState(() => newKey('billin'));
  const [result, setResult] = useState<any>(null);
  const [shortOpen, setShortOpen] = useState(false);
  const { run, busy } = useAction();

  const onScan = (code: string) => {
    const parsed = parseGs1Barcode(code);
    if (parsed.lot) setLot(parsed.lot);
    if (parsed.expiry) setExp(parsed.expiry);
    if (parsed.qty && parsed.qty > 0) setN(String(Math.min(parsed.qty, remaining)));
    feedback(true);
  };
  const size = savedSize();
  const shortSheet = (left: number) => shortOpen && (
    <ShortSheet line={line} left={left} onClose={() => setShortOpen(false)}
      onDone={() => { setShortOpen(false); window.location.hash = `#/inventory/in/bill/${billId}`; }} />
  );
  const s = SIZES.find((x) => x.id === size)!;
  const item = { name: line.name, item_type: line.item_type, unit: line.unit, mrp: line.mrp, barcode: line.barcode, gtin: null } as any;
  const count = Math.max(1, Math.min(200, Math.floor(Number(stickers) || 1)));
  const q = Number(n);

  if (result) {
    const batch = { code: result.batch_code, expires_on: result.expires_on };
    return (
      <div className="stack">
        <PrintPage css={s.page} />
        <div className="no-print stack">
          <div className="done-hero ok">
            <span className="done-circle"><Icon d={ICONS.check} size={56} /></span>
            <strong>{t('added', { n: qty(q), unit: unitOf(line, t) })}</strong>
            <span>{line.name}</span>
            <span className="small">{t('batch')} <span className="mono">{batch.code}</span> · {t('best_before')} {date(batch.expires_on)}</span>
          </div>
          <div className="sticker-preview"><Sticker item={item} batch={batch} size={size} /></div>
          <p className="center"><strong>{t('stick_them')}</strong></p>
          <button type="button" className="btn btn-big btn-go go-stickers" onClick={() => window.print()}><Icon d={ICONS.stickers} size={22} /> {t('print_again')} · {count}</button>
          <a className="btn btn-primary btn-big" href={`#/inventory/in/bill/${billId}`}>{t('next_item')} →</a>
          {Number(result.remaining) > 0 && (
            <button type="button" className="btn btn-ghost" onClick={() => setShortOpen(true)}>{t('close_short')} ({qty(result.remaining)} {unitOf(line, t)})</button>
          )}
          {shortSheet(Number(result.remaining))}
        </div>
        <div className="sticker-sheet print-only" style={{ gridTemplateColumns: `repeat(${s.cols}, ${s.w}mm)` }}>
          {Array.from({ length: count }).map((_, i) => <Sticker key={i} item={item} batch={batch} size={size} />)}
        </div>
      </div>
    );
  }

  return (
    <div className="stack">
      <p className="muted">{bill.supplier} · {t('invoice_no')} <span className="mono">{bill.supplier_invoice_no}</span></p>
      <p>{t('on_bill')}: <strong>{qty(line.qty)} {unitOf(line, t)}</strong>{Number(line.inwarded) > 0 ? ` · ${t('counted_in')}: ${qty(line.inwarded)}` : ''}</p>
      <Scanner onScan={onScan} placeholder={t('scan_or_manual')} autoFocus={false} />
      <QtyPad value={n} onChange={setN} item={item} t={t} max={remaining} label={t('how_many_came')} unitLabel={unitOf(line, t)} />
      <Field label={t('best_before')}><input type="date" value={exp} min={ymd()} onChange={(e) => setExp(e.target.value)} /></Field>
      <Field label={t('supplier_lot')}><input value={lot} onChange={(e) => setLot(e.target.value)} /></Field>
      <QtyPad value={stickers} onChange={setStickers} item={{ ...item, item_type: 'packaging', unit: 'pcs' }} t={t} max={200} label={t('how_many_stickers')} unitLabel={t('stickers_unit')} />
      <p className="muted small">{t('sticker_count_hint')}</p>
      <button type="button" className="btn btn-primary btn-big" disabled={busy || !(q > 0) || q > remaining || !exp} onClick={async () => {
        const r = await run<any>('inward_bill_line', { p_bill_line_id: line.id, p_qty: q,
          p_lot: { expires_on: exp, supplier_lot_no: lot || null }, p_idempotency_key: key });
        if (r) { setResult(r); setTimeout(() => window.print(), 300); }
      }}>
        <Icon d={ICONS.stickers} size={22} /> {busy ? t('loading') : t('confirm_print', { n: qty(q || 0), unit: unitOf(line, t) })}
      </button>
      {remaining > 0 && <button type="button" className="btn btn-ghost" onClick={() => setShortOpen(true)}>{t('close_short')}</button>}
      {shortSheet(remaining)}
    </div>
  );
}

// Less came than the supplier billed: close the rest of the line (the bill goes down by it)
function ShortSheet({ line, left, onClose, onDone }: { line: any; left: number; onClose(): void; onDone(): void }) {
  const { t } = useT();
  const reasons = [t('short_reason_less'), t('short_reason_damaged'), t('short_reason_wrong')];
  const [reason, setReason] = useState(reasons[0]);
  const { run, busy } = useAction();
  const n = { n: qty(left), unit: unitOf(line, t) };
  return (
    <Sheet title={t('close_short_title')} onClose={onClose}>
      <p><strong>{t('close_short_q', n)}</strong></p>
      <p className="muted small">{line.name} · {t('on_bill')} {qty(line.qty)} · {t('counted_in')} {qty(Number(line.qty) - left)}</p>
      <div className="chip-row">
        {reasons.map((r) => (
          <button type="button" key={r} className={`chip-btn ${reason === r ? 'on' : ''}`} aria-pressed={reason === r} onClick={() => setReason(r)}>{r}</button>
        ))}
      </div>
      <p className="muted small">{t('close_short_hint')}</p>
      <button type="button" className="btn btn-primary btn-big" disabled={busy} onClick={async () => {
        const r = await run<any>('close_bill_line_short', { p_bill_line_id: line.id, p_reason: reason }, t('short_saved'));
        if (r) onDone();
      }}>{busy ? t('loading') : t('close_short_yes', n)}</button>
    </Sheet>
  );
}
