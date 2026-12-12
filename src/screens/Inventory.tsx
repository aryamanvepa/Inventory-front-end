// Simple stock screens for floor staff.
// Every task is the same four steps: scan (or pick) the item → choose →
// how many → "Yes". Big buttons, few words, English or Hindi, and the
// system picks the batch, location and accounting route.
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { BillDetail, BillLineInward, BillsToInward } from './BillIn';
import { Receive } from './Receive';
import { useApp, useRpc } from '../lib/app';
import { friendlyError, newKey } from '../lib/backend';
import { Scanner, feedback, useTestingMode } from '../components/Scanner';
import { dateTime, date, Empty, ErrorBox, Field, inr, Loading, Page, qty, Segmented, Sheet, ymd } from '../components/ui';
import { LANGS, useT, type Lang, type T } from '../lib/i18n';
import { parseGs1Barcode } from '../lib/gs1';
import { Barcode, itemBarcode } from '../lib/barcode';

export type Item = {
  id: string; code: string; name: string; item_type: 'finished' | 'raw_material' | 'packaging'; brand: string | null;
  unit: string; pack_size: number; mrp: number | null; barcode: string; gtin: string | null;
  on_shelf: number; free: number; reorder_level: number; low: boolean; is_batch_tracked: boolean; shelf_life_days: number | null; is_sample?: boolean;
};
export type Batch = { id: string; code: string; qty: number; expires_on: string | null; days_left: number | null; expired: boolean; on_hold: boolean };
export type Detail = Item & {
  location: string; reserved: number; batches: Batch[]; pending_counts: number;
  incoming: { po_line_id: string; po_code: string; supplier: string; remaining: number; expected_date: string | null }[];
  kitchen: null | { planned: { code: string; planned_qty: number } | null; has_recipe: boolean; can_make: boolean };
};
type Action = 'in' | 'out' | 'count' | 'find';

// ---------------------------------------------------------------------
// Small shared pieces
// ---------------------------------------------------------------------
export const ICONS = {
  in: 'M12 3v11M7 9.5l5 5 5-5M4 16v4h16v-4',
  out: 'M12 14V3M7 7.5l5-5 5 5M4 16v4h16v-4',
  count: 'M9 3h6v3H9zM7 4.5H5V21h14V4.5h-2M8.5 11.5l2 2 4-4M8.5 17h7',
  find: 'M10.5 4a6.5 6.5 0 100 13 6.5 6.5 0 000-13zM20 20l-4.8-4.8',
  stickers: 'M4 5v14M7 5v14M10 5v14M13.5 5v14M16 5v14M20 5v14',
  kitchen: 'M7 14h10v6H7zM6.5 14A4 4 0 017 6.1a5 5 0 019.9.1A4 4 0 0117.5 14',
  truck: 'M3 7h11v9H3zM14 10h4l3 3v3h-7M7 19a2 2 0 100-4 2 2 0 000 4zM17 19a2 2 0 100-4 2 2 0 000 4z',
  damaged: 'M4 7.5l8-4 8 4v9l-8 4-8-4zM12 3.5l-1.5 6 3 2.5-2 8.5',
  expired: 'M12 3a9 9 0 100 18 9 9 0 000-18zM12 7v5.5l3.5 2',
  sample: 'M4 10h16v10H4zM3 7h18v3H3zM12 7v13M12 7C10 3 6 3.5 7 6.5M12 7c2-4 6-3.5 5-.5',
  book: 'M5 4.5h11a3 3 0 013 3V20H8a3 3 0 01-3-3zM5 17a3 3 0 013-3h11',
  check: 'M5 12.5l4.5 4.5L19 7.5',
  wait: 'M12 3a9 9 0 100 18 9 9 0 000-18zM12 7v5h4',
};

export function Icon({ d, size = 28 }: { d: string; size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} aria-hidden="true">
      <path d={d} fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export const unitWord = (t: T, item: { item_type: string; unit: string }) =>
  item.item_type === 'finished' ? t('packs') : t(item.unit as 'kg');
const decimalUnit = (item: Item) => item.item_type !== 'finished' && ['kg', 'l'].includes(item.unit);
const initials = (name: string) => name.replace(/[^\p{L}\p{N} ]/gu, '').split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join('').toUpperCase();
const touchDevice = () => typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)').matches;

export function Avatar({ item }: { item: Pick<Item, 'name' | 'item_type'> }) {
  return <span className={`avatar av-${item.item_type}`} aria-hidden="true">{initials(item.name)}</span>;
}

export function LangButton({ lang, setLang }: { lang: Lang; setLang(l: Lang): void }) {
  const other: Lang = lang === 'en' ? 'hi' : 'en';
  return <button type="button" className="btn btn-small lang-btn" onClick={() => setLang(other)} lang={other}>{LANGS[other].name}</button>;
}

export function ItemHead({ item, t, batch, showStock = true, onChange }: {
  item: Item; t: T; batch?: { code: string } | null; showStock?: boolean; onChange?: () => void;
}) {
  return (
    <div className="item-head">
      <Avatar item={item} />
      <div className="grow">
        <div className="item-name">{item.name}</div>
        <div className="muted small">
          {showStock ? `${qty(item.on_shelf)} ${unitWord(t, item)} ${t('on_shelf')}` : <span className="mono">{item.code}</span>}
          {batch && <> · <span className="chip">{t('this_batch', { code: batch.code })}</span></>}
        </div>
      </div>
      {onChange && <button type="button" className="btn btn-small" onClick={onChange}>{t('change')}</button>}
    </div>
  );
}

export function Choice({ icon, title, hint, tone = '', onClick, selected }: {
  icon: string; title: ReactNode; hint?: ReactNode; tone?: string; onClick(): void; selected?: boolean;
}) {
  return (
    <button type="button" className={`choice ${tone ? 'ch-' + tone : ''} ${selected ? 'on' : ''}`} onClick={onClick} aria-pressed={selected}>
      <span className="choice-icon"><Icon d={icon} size={30} /></span>
      <span className="choice-text"><strong>{title}</strong>{hint && <span>{hint}</span>}</span>
    </button>
  );
}

export function QtyPad({ value, onChange, item, t, max, label, unitLabel }: {
  value: string; onChange(v: string): void; item: Item; t: T; max?: number; label: string; unitLabel?: string;
}) {
  const uw = unitLabel ?? unitWord(t, item);
  const dec = decimalUnit(item);
  const v = Number(value || 0);
  const bump = (d: number) => {
    const next = Math.round((v + d) * 1000) / 1000;
    onChange(String(Math.max(0, max != null ? Math.min(max, next) : next)));
  };
  const chips = dec ? [0.5, 1, 5, 10] : [5, 10, 20, 50];
  return (
    <div className="qtypad">
      <div className="qty-label">{label}</div>
      <div className="qty-row">
        <button type="button" className="qty-btn" onClick={() => bump(dec ? -0.5 : -1)} disabled={v <= 0} aria-label="Less">−</button>
        <input className="qty-input" inputMode={dec ? 'decimal' : 'numeric'} value={value} placeholder="0" aria-label={label}
          onChange={(e) => onChange(e.target.value.replace(dec ? /[^\d.]/g : /\D/g, ''))} />
        <button type="button" className="qty-btn" onClick={() => bump(dec ? 0.5 : 1)} aria-label="More">+</button>
      </div>
      <div className="qty-unit">{uw}</div>
      <div className="qty-chips">
        {chips.map((c) => <button type="button" key={c} className="btn" onClick={() => bump(c)}>+{c}</button>)}
        {v > 0 && <button type="button" className="btn btn-ghost" onClick={() => onChange('')}>{t('clear')}</button>}
      </div>
      {max != null && <div className="muted small center">{t('max', { n: `${qty(max)} ${uw}` })}</div>}
    </div>
  );
}

// Scan, or choose from a list
export function ItemPicker({ t, onPick, hideStock = false, filter }: {
  t: T; onPick(skuId: string, batch?: { id: string; code: string } | null): void; hideStock?: boolean; filter?: (i: Item) => boolean;
}) {
  const { backend } = useApp();
  const [list, setList] = useState(false);
  const [search, setSearch] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const items = useRpc<Item[]>(list ? 'inv_items' : null, {}, [list]);
  const touch = touchDevice();

  const onScan = async (code: string) => {
    setErr(null);
    try {
      const parsed = parseGs1Barcode(code);
      const lookup = parsed.gtin || code;
      const r = await backend.rpc<any>('resolve_scan', { p_code: lookup });
      if (r.kind === 'unknown') { feedback(false); setErr(t('unknown', { code })); return; }
      if (r.kind === 'mismatch') { feedback(false); setErr(r.message); return; }
      feedback(true);
      onPick(r.sku.id, r.batch ? { id: r.batch.id, code: r.batch.code } : null);
    } catch (e) { feedback(false); setErr(friendlyError(e)); }
  };

  const q = search.trim().toLowerCase();
  const shown = (items.data ?? []).filter((i) => (!filter || filter(i)) && (!q || i.name.toLowerCase().includes(q) || i.code.toLowerCase().includes(q)));
  const groups = (['finished', 'raw_material', 'packaging'] as const).map((g) => [g, shown.filter((i) => i.item_type === g)] as const).filter(([, l]) => l.length);

  return (
    <div className="stack">
      <h2 className="flow-title">{t('scan_title')}</h2>
      <p className="muted flow-hint">{t('scan_hint')}</p>
      <Scanner onScan={onScan} placeholder={t('scan_title')} cameraDefault={touch} autoFocus={!touch} />
      {err && <div className="scan-result bad" role="alert">{err}</div>}
      {!list && <button type="button" className="btn btn-big" onClick={() => setList(true)}>{t('no_barcode')}</button>}
      {list && (
        <>
          <input className="search" type="search" placeholder={t('search')} value={search} onChange={(e) => setSearch(e.target.value)} />
          {items.error && <ErrorBox text={items.error} onRetry={items.reload} />}
          {!items.data && !items.error && <Loading text={t('loading')} />}
          {groups.map(([g, l]) => (
            <div key={g} className="stack">
              <h3 className="group-title">{t(g)}</h3>
              <div className="pick-grid">
                {l.map((i) => (
                  <button type="button" key={i.id} className="pick" onClick={() => onPick(i.id, null)}>
                    <Avatar item={i} />
                    <span className="pick-name">{i.name}</span>
                    {!hideStock && <span className="muted small">{qty(i.on_shelf)} {unitWord(t, i)}</span>}
                  </button>
                ))}
              </div>
            </div>
          ))}
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------
// Hub
// ---------------------------------------------------------------------
export function Inventory({ route }: { route: string[] }) {
  const [section, id, extra] = route;
  // Stock IN starts from the supplier's bill: bills -> bill items -> count in + stickers (BillIn.tsx)
  if (section === 'in' && !id) return <BillsToInward />;
  if (section === 'in' && id === 'bill' && extra) return route[3] ? <BillLineInward key={route[3]} billId={extra} lineId={route[3]} /> : <BillDetail key={extra} billId={extra} />;
  if (section === 'in' && id === 'other') return <Receive key="in-other" back="inventory/in" titleKey="in" />;
  if (section === 'in' && id) return <Receive key={'in-' + id} back="inventory/in" titleKey="in" presetId={id} />;
  if (section === 'make') return <MakeWorkflow id={id} />;
  if (section === 'out' || section === 'count' || section === 'find') {
    return <Flow key={section + (id ?? '')} action={section} presetId={id} presetReason={extra} />;
  }
  if (section === 'counts') return <CountsReview />;
  if (section === 'all') return <AllStock />;
  return <Hub />;
}

function Hub() {
  const { can } = useApp();
  const { t, lang, setLang } = useT();
  const pending = useRpc<any[]>(can('manager') ? 'inv_list_counts' : null, { p_status: 'pending' });
  const n = pending.data?.length ?? 0;

  // Exactly 2 main hero buttons at top: Stock IN and Make
  const mainTiles = [
    { id: 'in' as const, href: '#/inventory/in', icon: ICONS.in, title: t('in'), hint: t('in_hint'), show: can('warehouse', 'manager') },
    { id: 'make' as const, href: '#/inventory/make', icon: ICONS.kitchen, title: t('make'), hint: t('make_hint'), show: can('warehouse', 'manager') },
  ].filter((x) => x.show);

  // Remaining 5 actions as full-width horizontal action bars with info
  const horizontalBars = [
    { id: 'out', href: '#/inventory/out', icon: ICONS.out, title: t('stock_out_title'), info: t('stock_out_desc'), show: can('warehouse', 'manager') },
    { id: 'count', href: '#/inventory/count', icon: ICONS.count, title: t('stock_count_title'), info: t('stock_count_desc'), show: can('warehouse', 'packer', 'manager') },
    { id: 'find', href: '#/inventory/find', icon: ICONS.find, title: t('stock_find_title'), info: t('stock_find_desc'), show: true },
    { id: 'stickers', href: '#/labels', icon: ICONS.stickers, title: t('stickers_title'), info: t('stickers_desc'), show: can('warehouse', 'manager') },
    { id: 'all', href: '#/inventory/all', icon: ICONS.book, title: t('all_stock_bar_title'), info: t('all_stock_bar_desc'), show: true },
  ].filter((x) => x.show);

  return (
    <Page title={t('stock')} actions={<LangButton lang={lang} setLang={setLang} />}>
      {n > 0 && (
        <a className="notice notice-link" href="#/inventory/counts">
          <Icon d={ICONS.count} size={22} /> {t('counts_to_check')} · <strong>{n}</strong>
        </a>
      )}

      {/* 2 Main Buttons at Top: Stock IN and Make */}
      <div className="big-tiles">
        {mainTiles.map((x) => (
          <a key={x.id} className={`big-tile bt-${x.id}`} href={x.href}>
            <Icon d={x.icon} size={40} />
            <span className="bt-word">{x.title}</span>
            <span className="bt-hint">{x.hint}</span>
          </a>
        ))}
      </div>

      {/* 5 Horizontal Action Bars Stretching Screen Width */}
      <div className="horizontal-action-list">
        {horizontalBars.map((x) => (
          <a key={x.id} className="horizontal-action-bar" href={x.href}>
            <div className={`hab-icon-wrap hab-icon-${x.id}`}>
              <Icon d={x.icon} size={24} />
            </div>
            <div className="hab-content">
              <span className="hab-title">{x.title}</span>
              <span className="hab-info">{x.info}</span>
            </div>
            <span className="hab-arrow">→</span>
          </a>
        ))}
      </div>

      {can('manager', 'viewer') && (
        <div className="stack" style={{ marginTop: 14 }}>
          <a className="link" href="#/stock">{t('detailed')}</a>
          <a className="link" href="#/labels/book">{t('barcode_book')}</a>
        </div>
      )}
    </Page>
  );
}

// ---------------------------------------------------------------------
// Make Workflow: Produce for Stock OR Fulfill Pending Orders
// ---------------------------------------------------------------------
type MakeMode = 'stock' | 'orders';

export type ProductToMake = {
  skuId: string;
  item: Item;
  recipe: any;
  qty: number;
};

// Things with codes starting in MT and NS are finished goods (excluding sample packs)
export const isFinishedGood = (item: Item) =>
  !item.is_sample && (item.code.startsWith('MT') || item.code.startsWith('NS') || item.item_type === 'finished');

export type MakeResultItem = {
  item: Item;
  qty: number;
  batch: { id: string; code: string; expires_on?: string | null };
  genDate: Date;
  expDate: Date;
};

export function MakeWorkflow({ id }: { id?: string }) {
  const { backend } = useApp();
  const { t, lang, setLang } = useT();

  const [mode, setMode] = useState<MakeMode>('stock');
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);

  const [recipes, setRecipes] = useState<any[]>([]);
  const [items, setItems] = useState<Map<string, Item>>(new Map());
  const [orders, setOrders] = useState<any[]>([]);

  const [search, setSearch] = useState('');
  const [dropdownOpen, setDropdownOpen] = useState(false);

  const [selectedGoods, setSelectedGoods] = useState<ProductToMake[]>([]);
  const [selectedOrderIds, setSelectedOrderIds] = useState<Set<string>>(new Set());

  const [busy, setBusy] = useState(false);
  const [makeResults, setMakeResults] = useState<MakeResultItem[] | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setErr(null);
    try {
      const [recs, itms, ords] = await Promise.all([
        backend.rpc<any[]>('list_recipes'),
        backend.rpc<Item[]>('inv_items'),
        backend.rpc<any[]>('list_orders', { p_filter: 'open' }),
      ]);
      const validRecs = recs.filter((r) => r && r.sku);
      setRecipes(validRecs);
      const itemMap = new Map<string, Item>(itms.map((i) => [i.id, i]));
      setItems(itemMap);

      const details = await Promise.all(
        ords.map((o) => backend.rpc<any>('get_order', { p_order_id: o.id }).catch(() => null))
      );
      setOrders(details.filter(Boolean));

      if (id && itemMap.has(id)) {
        const target = itemMap.get(id)!;
        if (isFinishedGood(target)) {
          const r = validRecs.find((x) => x.sku.id === id);
          setSelectedGoods([
            {
              skuId: id,
              item: target,
              recipe: r ?? null,
              qty: Math.max(1, Number(r?.output_qty || 1)),
            },
          ]);
        }
      }
    } catch (e) {
      setErr(friendlyError(e));
    } finally {
      setLoading(false);
    }
  }, [backend, id]);

  useEffect(() => {
    load();
  }, [load]);

  const matchingFinishedGoods = useMemo(() => {
    const fgList = [...items.values()].filter(isFinishedGood);
    const q = search.trim().toLowerCase();
    if (!q) return fgList;
    return fgList.filter(
      (item) =>
        item.name.toLowerCase().includes(q) ||
        item.code.toLowerCase().includes(q) ||
        (item.brand && item.brand.toLowerCase().includes(q))
    );
  }, [items, search]);

  const addProductToMake = (itm: Item) => {
    const r = recipes.find((x) => x.sku.id === itm.id);
    setSelectedGoods((prev) => {
      const idx = prev.findIndex((x) => x.skuId === itm.id);
      if (idx >= 0) {
        const updated = [...prev];
        updated[idx] = { ...updated[idx], qty: updated[idx].qty + 1 };
        return updated;
      }
      return [
        ...prev,
        {
          skuId: itm.id,
          item: itm,
          recipe: r ?? null,
          qty: Math.max(1, Number(r?.output_qty || 1)),
        },
      ];
    });
    setSearch('');
    setDropdownOpen(false);
  };

  const removeProductFromMake = (skuId: string) => {
    setSelectedGoods((prev) => prev.filter((x) => x.skuId !== skuId));
  };

  const updateProductQty = (skuId: string, delta: number) => {
    setSelectedGoods((prev) =>
      prev.map((x) => (x.skuId === skuId ? { ...x, qty: Math.max(1, x.qty + delta) } : x))
    );
  };

  const setProductQty = (skuId: string, val: number) => {
    setSelectedGoods((prev) =>
      prev.map((x) => (x.skuId === skuId ? { ...x, qty: Math.max(1, val) } : x))
    );
  };

  const aggregatedDemands = useMemo(() => {
    const map = new Map<string, { sku_id: string; name: string; qty: number; orderCodes: string[] }>();
    for (const ord of orders) {
      if (!selectedOrderIds.has(ord.id)) continue;
      for (const line of ord.lines || []) {
        const prev: { sku_id: string; name: string; qty: number; orderCodes: string[] } = map.get(line.sku_id) ?? {
          sku_id: line.sku_id,
          name: line.sku_name || line.name,
          qty: 0,
          orderCodes: [],
        };
        prev.qty += Number(line.qty || 0);
        if (!prev.orderCodes.includes(ord.code)) prev.orderCodes.push(ord.code);
        map.set(line.sku_id, prev);
      }
    }
    return [...map.values()];
  }, [orders, selectedOrderIds]);

  const toggleOrder = (orderId: string) => {
    setSelectedOrderIds((prev) => {
      const next = new Set(prev);
      if (next.has(orderId)) next.delete(orderId);
      else next.add(orderId);
      return next;
    });
  };

  const toggleSelectAll = () => {
    if (selectedOrderIds.size === orders.length) {
      setSelectedOrderIds(new Set<string>());
    } else {
      setSelectedOrderIds(new Set<string>(orders.map((o: any) => String(o.id))));
    }
  };

  const addOrderDemandsToMake = () => {
    for (const d of aggregatedDemands) {
      const itm = items.get(d.sku_id);
      if (itm && isFinishedGood(itm)) {
        const r = recipes.find((x) => x.sku.id === itm.id);
        setSelectedGoods((prev) => {
          const idx = prev.findIndex((x) => x.skuId === itm.id);
          if (idx >= 0) {
            const updated = [...prev];
            updated[idx] = { ...updated[idx], qty: Math.max(updated[idx].qty, d.qty) };
            return updated;
          }
          return [
            ...prev,
            {
              skuId: itm.id,
              item: itm,
              recipe: r ?? null,
              qty: d.qty,
            },
          ];
        });
      }
    }
  };

  const combinedBOM = useMemo(() => {
    const matMap = new Map<
      string,
      { material_sku_id: string; name: string; unit: string; need: number; free: number }
    >();

    for (const g of selectedGoods) {
      if (!g.recipe?.lines) continue;
      const baseOutput = Math.max(1, Number(g.recipe.output_qty || 1));
      const mult = g.qty / baseOutput;

      for (const line of g.recipe.lines) {
        const wasteFactor = 1 + Number(line.wastage_pct || 0) / 100;
        const lineNeed = Number(line.qty) * wasteFactor * mult;
        const mat = items.get(line.material_sku_id);
        const prev = matMap.get(line.material_sku_id) ?? {
          material_sku_id: line.material_sku_id,
          name: line.name || mat?.name || 'Raw Material',
          unit: line.unit || mat?.unit || 'kg',
          need: 0,
          free: Math.max(0, Number(mat?.free ?? 0)),
        };
        prev.need += lineNeed;
        matMap.set(line.material_sku_id, prev);
      }
    }

    return [...matMap.values()].map((m) => {
      const roundedNeed = Math.round(m.need * 1000) / 1000;
      const short = Math.round(Math.max(0, roundedNeed - m.free) * 1000) / 1000;
      return {
        ...m,
        need: roundedNeed,
        short,
        isShort: short > 0,
      };
    });
  }, [selectedGoods, items]);

  const hasShortage = combinedBOM.some((r: any) => r.isShort);
  const totalPacks = selectedGoods.reduce((sum, g) => sum + g.qty, 0);
  const missingRecipes = selectedGoods.filter((g) => !g.recipe);

  const handleConfirmMake = async () => {
    if (selectedGoods.length === 0 || hasShortage || busy) return;
    setBusy(true);
    setErr(null);
    try {
      const results: MakeResultItem[] = [];
      for (const g of selectedGoods) {
        const res = await backend.rpc<any>('inv_stock_in', {
          p: {
            sku_id: g.skuId,
            qty: g.qty,
            source: 'kitchen',
            idempotency_key: newKey(`make-${g.skuId}`),
          },
        });
        const now = new Date();
        const sixMonthsLater = new Date(now);
        sixMonthsLater.setMonth(sixMonthsLater.getMonth() + 6);

        results.push({
          item: g.item,
          qty: g.qty,
          batch: res.batch || {
            id: 'new',
            code: `BAT-${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}-01`,
            expires_on: ymd(sixMonthsLater),
          },
          genDate: now,
          expDate: sixMonthsLater,
        });
      }
      feedback(true);
      setMakeResults(results);
    } catch (e) {
      feedback(false);
      setErr(friendlyError(e));
    } finally {
      setBusy(false);
    }
  };

  if (makeResults && makeResults.length > 0) {
    return (
      <BarcodeGeneratorScreen
        results={makeResults}
        onReset={() => {
          setMakeResults(null);
          setSelectedGoods([]);
          load();
        }}
      />
    );
  }

  return (
    <Page title={t('make')} back="inventory" actions={<LangButton lang={lang} setLang={setLang} />}>
      <div className="make-page">
        {err && <ErrorBox text={err} onRetry={load} />}
        {loading && <Loading text={t('loading')} />}

        {!loading && (
          <>
            <div className="make-mode-toggle">
              <button
                type="button"
                className={`make-mode-btn ${mode === 'stock' ? 'active' : ''}`}
                onClick={() => setMode('stock')}
              >
                {t('make_for_stock_tab')}
              </button>
              <button
                type="button"
                className={`make-mode-btn ${mode === 'orders' ? 'active' : ''}`}
                onClick={() => setMode('orders')}
              >
                {t('fulfill_orders_tab')} {orders.length > 0 && `(${orders.length})`}
              </button>
            </div>

            {mode === 'stock' && (
              <div className="stack">
                <div className="group-title">Search & Add Finished Goods (MT / NS codes):</div>
                <div className="fg-search-container">
                  <div className="fg-search-input-wrap">
                    <input
                      type="text"
                      className="fg-search-input"
                      placeholder="Type a few letters to search finished goods (e.g. cookie, atta, MT, NS)..."
                      value={search}
                      onChange={(e) => {
                        setSearch(e.target.value);
                        setDropdownOpen(true);
                      }}
                      onFocus={() => setDropdownOpen(true)}
                    />
                  </div>

                  {dropdownOpen && (
                    <ul className="fg-dropdown-list">
                      {matchingFinishedGoods.length === 0 ? (
                        <li style={{ padding: '12px 14px', color: 'var(--muted)', textAlign: 'center' }}>
                          No finished goods matching &quot;{search}&quot;
                        </li>
                      ) : (
                        matchingFinishedGoods.map((itm) => {
                          const r = recipes.find((x) => x.sku.id === itm.id);
                          const alreadyIn = selectedGoods.some((x) => x.skuId === itm.id);
                          return (
                            <li
                              key={itm.id}
                              className={`fg-dropdown-item ${alreadyIn ? 'active' : ''}`}
                              onClick={() => addProductToMake(itm)}
                            >
                              <Avatar item={itm} />
                              <div className="grow">
                                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                                  <strong>{itm.name}</strong>
                                  <span className="fg-code-badge">{itm.code}</span>
                                </div>
                                <div className="small muted">
                                  {itm.pack_size} {itm.unit} · {qty(itm.free)} on shelf
                                  {r ? ` · Standard batch: ${r.output_qty}` : ' · (No recipe)'}
                                </div>
                              </div>
                              <span style={{ color: 'var(--brand)', fontWeight: 800 }}>
                                {alreadyIn ? '+ Add more' : '+ Choose'}
                              </span>
                            </li>
                          );
                        })
                      )}
                    </ul>
                  )}
                </div>

                {dropdownOpen && (
                  <div
                    style={{ position: 'fixed', inset: 0, zIndex: 90 }}
                    onClick={() => setDropdownOpen(false)}
                  />
                )}
              </div>
            )}

            {mode === 'orders' && (
              <div className="stack">
                <div className="row-between" style={{ alignItems: 'center' }}>
                  <div className="group-title">{t('select_orders_prompt')}</div>
                  {orders.length > 0 && (
                    <button
                      type="button"
                      className="link small"
                      onClick={toggleSelectAll}
                    >
                      {selectedOrderIds.size === orders.length ? t('deselect_all') : t('select_all')}
                    </button>
                  )}
                </div>

                {orders.length === 0 ? (
                  <Empty>{t('nothing_to_make')}</Empty>
                ) : (
                  <div className="make-orders-list">
                    {orders.map((ord) => {
                      const isChecked = selectedOrderIds.has(ord.id);
                      const customerName = ord.ship_to?.name ?? ord.customer?.name ?? 'Customer';
                      const customerCity = ord.ship_to?.city ?? ord.customer?.city;
                      return (
                        <div
                          key={ord.id}
                          className={`make-order-item ${isChecked ? 'selected' : ''}`}
                          onClick={() => toggleOrder(ord.id)}
                        >
                          <div className="make-order-top">
                            <input
                              type="checkbox"
                              className="make-order-checkbox"
                              checked={isChecked}
                              onClick={(e) => e.stopPropagation()}
                              onChange={() => toggleOrder(ord.id)}
                              aria-label={`Select order ${ord.code}`}
                            />
                            <strong className="mono make-order-code">{ord.code}</strong>
                            <span className="small muted make-order-customer">
                              {customerName}{customerCity ? ` (${customerCity})` : ''}
                            </span>
                          </div>
                          <div className="small make-order-skus">
                            {(ord.lines || []).map((l: any) => `${l.qty} × ${l.sku_name || l.name}`).join(', ')}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}

                {aggregatedDemands.length > 0 && (
                  <div className="stack" style={{ marginTop: 8 }}>
                    <div className="row-between" style={{ alignItems: 'center' }}>
                      <div className="group-title">Finished Goods Required for Selected Orders:</div>
                      <button
                        type="button"
                        className="btn btn-small btn-go go-in"
                        onClick={addOrderDemandsToMake}
                      >
                        + Add All to Make List
                      </button>
                    </div>
                    <div className="list">
                      {aggregatedDemands.map((d) => {
                        const itm = items.get(d.sku_id);
                        return (
                          <div
                            key={d.sku_id}
                            className="make-product-card"
                            onClick={() => itm && addProductToMake(itm)}
                          >
                            {itm && <Avatar item={itm} />}
                            <div className="grow">
                              <div style={{ fontWeight: 700 }}>{d.name}</div>
                              <div className="small muted">
                                Total needed for {d.orderCodes.length} order(s): <strong>{d.qty} packs</strong>
                              </div>
                            </div>
                            <button
                              type="button"
                              className="btn btn-small"
                              onClick={(e) => {
                                e.stopPropagation();
                                if (itm) addProductToMake(itm);
                              }}
                            >
                              + Add to Make
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            )}

            <div className="stack" style={{ marginTop: 12 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'nowrap', gap: 8 }}>
                <strong style={{ fontSize: '1rem', color: 'var(--brand)', flex: '1 1 auto', minWidth: 0, whiteSpace: 'nowrap' }}>
                  Finished Goods to Make ({selectedGoods.length}):
                </strong>
                {selectedGoods.length > 0 && (
                  <span
                    className="chip single-line-chip"
                    style={{
                      fontWeight: 800,
                      whiteSpace: 'nowrap',
                      flexShrink: 0,
                      display: 'inline-flex',
                      alignItems: 'center',
                      padding: '4px 10px',
                      fontSize: '0.85rem',
                    }}
                  >
                    Total: {totalPacks} {totalPacks === 1 ? 'pack' : 'packs'}
                  </span>
                )}
              </div>

              {selectedGoods.length === 0 ? (
                <div
                  style={{
                    padding: '24px 16px',
                    textAlign: 'center',
                    border: '1.5px dashed var(--line)',
                    borderRadius: 14,
                    color: 'var(--muted)',
                  }}
                >
                  Type a few letters in the search box above to choose finished goods (MT/NS codes) to make.
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                  {selectedGoods.map((good) => (
                    <div key={good.skuId} className="multi-make-card">
                      <div className="row-between" style={{ alignItems: 'flex-start' }}>
                        <div className="multi-make-header">
                          <Avatar item={good.item} />
                          <div>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                              <strong style={{ fontSize: '1.05rem' }}>{good.item.name}</strong>
                              <span className="fg-code-badge">{good.item.code}</span>
                            </div>
                            <div className="small muted">
                              {good.item.pack_size} {good.item.unit} · {qty(good.item.free)} on shelf
                              {good.recipe ? ` · Batch: ${good.recipe.output_qty}` : ' · ⚠ No recipe'}
                            </div>
                          </div>
                        </div>

                        <button
                          type="button"
                          className="multi-make-remove"
                          onClick={() => removeProductFromMake(good.skuId)}
                          title="Remove item"
                        >
                          ✕
                        </button>
                      </div>

                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10, marginTop: 8 }}>
                        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                          <button
                            type="button"
                            className="btn btn-small"
                            style={{ width: 38, height: 38, minWidth: 38, padding: 0, fontWeight: 800, fontSize: '1.25rem', display: 'grid', placeItems: 'center' }}
                            onClick={() => updateProductQty(good.skuId, -1)}
                          >
                            −
                          </button>
                          <input
                            type="number"
                            min="1"
                            className="multi-qty-input"
                            value={good.qty}
                            onChange={(e) => setProductQty(good.skuId, parseInt(e.target.value) || 1)}
                          />
                          <button
                            type="button"
                            className="btn btn-small"
                            style={{ width: 38, height: 38, minWidth: 38, padding: 0, fontWeight: 800, fontSize: '1.25rem', display: 'grid', placeItems: 'center' }}
                            onClick={() => updateProductQty(good.skuId, 1)}
                          >
                            +
                          </button>
                        </div>

                        <div className="quick-increment-chips" style={{ display: 'inline-flex', gap: 6, flexWrap: 'nowrap', flexShrink: 0 }}>
                          {[1, 5, 10, 20].map((inc) => (
                            <button
                              key={inc}
                              type="button"
                              className="increment-chip"
                              style={{ padding: '6px 10px', fontSize: '0.85rem', fontWeight: 700 }}
                              onClick={() => updateProductQty(good.skuId, inc)}
                            >
                              +{inc}
                            </button>
                          ))}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {selectedGoods.length > 0 && (
              <div className="bom-section" style={{ marginTop: 8 }}>
                <div className="row-between" style={{ alignItems: 'baseline' }}>
                  <strong style={{ fontSize: '1.05rem', color: 'var(--brand)' }}>
                    {t('bom_checklist_title')} (Combined Total)
                  </strong>
                  <span className="small muted">
                    Aggregated across {selectedGoods.length} finished goods ({totalPacks} packs total)
                  </span>
                </div>

                {missingRecipes.length > 0 && (
                  <div className="notice" style={{ background: 'var(--bad-bg)', color: 'var(--bad)' }}>
                    ⚠ Warning: {missingRecipes.map((m) => m.item.name).join(', ')} do not have active recipes set in system.
                  </div>
                )}

                <div className="bom-table-wrap">
                  <table className="bom-table">
                    <thead>
                      <tr>
                        <th>Raw Material / Ingredient</th>
                        <th className="num">Required</th>
                        <th className="num">In Stock</th>
                        <th className="right">Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      {combinedBOM.map((m: any) => (
                        <tr key={m.material_sku_id}>
                          <td>
                            <strong>{m.name}</strong>
                          </td>
                          <td className="num">
                            {m.need} {m.unit}
                          </td>
                          <td className="num">
                            {m.free} {m.unit}
                          </td>
                          <td className="right">
                            <span className={`bom-status-badge ${m.isShort ? 'bom-status-short' : 'bom-status-ok'}`}>
                              {m.isShort ? `⚠ Short by ${m.short} ${m.unit}` : '✓ In Stock'}
                            </span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                {hasShortage ? (
                  <div className="rm-short" role="alert" style={{ margin: '4px 0' }}>
                    <p style={{ margin: 0, fontWeight: 700 }}>
                      {t('materials_shortage')}
                    </p>
                    <p className="small muted" style={{ margin: '4px 0 0' }}>
                      Cannot proceed with production until insufficient raw materials are restocked.
                    </p>
                  </div>
                ) : (
                  <div className="scan-result ok" style={{ margin: '4px 0', padding: '10px 14px' }}>
                    {t('all_materials_ready')}
                  </div>
                )}

                <button
                  type="button"
                  className="btn btn-big btn-go go-in"
                  disabled={busy || hasShortage || selectedGoods.length === 0}
                  onClick={handleConfirmMake}
                  style={{ width: '100%', marginTop: 8 }}
                >
                  {busy
                    ? t('loading')
                    : hasShortage
                    ? t('cant_make_short')
                    : `Confirm & Make All (${totalPacks} Packs across ${selectedGoods.length} Products)`}
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </Page>
  );
}

// ---------------------------------------------------------------------
// Barcode Generator Screen (Transitions directly post-confirmation)
// ---------------------------------------------------------------------
function BarcodeGeneratorScreen({
  results,
  onReset,
}: {
  results: MakeResultItem[];
  onReset: () => void;
}) {
  const { go } = useApp();
  const { t, lang, setLang } = useT();

  const [activeIdx, setActiveIdx] = useState(0);
  const current = results[activeIdx] || results[0];
  const [copies, setCopies] = useState<number>(current.qty);

  useEffect(() => {
    if (current) setCopies(current.qty);
  }, [current]);

  const mfgFormatted = date(ymd(current.genDate));
  const expFormatted = date(ymd(current.expDate));
  const barcodeValue = current.batch.code || itemBarcode(current.item);
  const handlePrint = () => { window.print(); };
  const totalPacksProduced = results.reduce((sum, r) => sum + r.qty, 0);

  return (
    <Page title={t('barcode_screen_title')} actions={<LangButton lang={lang} setLang={setLang} />}>
      <div className="barcode-generator-screen">
        <div className="done-hero ok" style={{ width: '100%' }}>
          <span className="done-circle">
            <Icon d={ICONS.check} size={50} />
          </span>
          <strong style={{ fontSize: '1.35rem' }}>
            {totalPacksProduced} {t('packs')} Produced Successfully across {results.length} Products!
          </strong>
          <span style={{ color: 'var(--ink-2)' }}>
            Raw materials deducted from inventory via FEFO. Ready for packaging.
          </span>
        </div>

        {results.length > 1 && (
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', width: '100%', maxWidth: 440 }}>
            {results.map((res, idx) => (
              <button
                key={res.item.id}
                type="button"
                className={`btn btn-small ${activeIdx === idx ? 'btn-go go-in' : ''}`}
                onClick={() => setActiveIdx(idx)}
              >
                {res.item.name} ({res.qty})
              </button>
            ))}
          </div>
        )}

        <div className="finished-goods-sticker-card">
          <div className="fg-sticker-header">
            <div className="fg-brand-name">{current.item.brand || 'La Mia Torte'}</div>
            <div className="fg-product-name">{current.item.name}</div>
          </div>

          <div className="fg-sticker-barcode-wrap">
            <Barcode value={barcodeValue} height={52} />
          </div>

          <div className="fg-sticker-grid">
            <div className="fg-meta-item">
              <span className="fg-meta-label">SKU Code</span>
              <span className="fg-meta-val mono">{current.item.code}</span>
            </div>
            <div className="fg-meta-item">
              <span className="fg-meta-label">{t('net_wt')}</span>
              <span className="fg-meta-val">{current.item.pack_size} {current.item.unit || 'g'}</span>
            </div>
            <div className="fg-meta-item">
              <span className="fg-meta-label">{t('mfg_date')} / Generated</span>
              <span className="fg-meta-val">{mfgFormatted}</span>
            </div>
            <div className="fg-meta-item">
              <span className="fg-meta-label">{t('expiry_date')} (6 Months)</span>
              <span className="fg-meta-val expiry-highlight">{expFormatted}</span>
            </div>
            <div className="fg-meta-item">
              <span className="fg-meta-label">Batch Number</span>
              <span className="fg-meta-val mono">{current.batch.code}</span>
            </div>
            <div className="fg-meta-item">
              <span className="fg-meta-label">MRP (Incl. taxes)</span>
              <span className="fg-meta-val">{current.item.mrp != null ? inr(current.item.mrp, 2) : '—'}</span>
            </div>
          </div>

          <div className="fg-sticker-footer">
            <span className="mono small">FSSAI Lic. & Quality Standard</span>
            <span style={{ fontWeight: 700, color: 'var(--brand)' }}>100% Artisan Crafted</span>
          </div>
        </div>

        <div className="make-qty-box" style={{ width: '100%', maxWidth: 440 }}>
          <div className="row-between" style={{ alignItems: 'center' }}>
            <span style={{ fontWeight: 700 }}>
              Number of Stickers to Print ({current.item.name}):
            </span>
            <span className="chip" style={{ fontWeight: 800 }}>{copies} stickers</span>
          </div>

          <div className="quick-increment-chips">
            {[1, 5, 10, 20].map((inc) => (
              <button
                key={inc}
                type="button"
                className="increment-chip"
                onClick={() => setCopies((c) => c + inc)}
              >
                +{inc}
              </button>
            ))}
            <button
              type="button"
              className="increment-chip"
              onClick={() => setCopies(current.qty)}
            >
              Reset ({current.qty})
            </button>
          </div>

          <button
            type="button"
            className="btn btn-big btn-go go-stickers"
            onClick={handlePrint}
            style={{ width: '100%', marginTop: 8 }}
          >
            <Icon d={ICONS.stickers} size={24} /> {t('print_barcodes')} ({copies})
          </button>
        </div>

        <div style={{ display: 'flex', gap: 10, width: '100%', maxWidth: 440 }}>
          <button
            type="button"
            className="btn btn-big"
            style={{ flex: 1 }}
            onClick={onReset}
          >
            {t('make_another')}
          </button>
          <button
            type="button"
            className="btn btn-big"
            style={{ flex: 1 }}
            onClick={() => go('inventory')}
          >
            {t('back_to_inventory')}
          </button>
        </div>
      </div>
    </Page>
  );
}

// ---------------------------------------------------------------------
// One flow for Stock in / Stock out / Count / Find
// ---------------------------------------------------------------------
type Stage = 'pick' | 'choose' | 'qty' | 'confirm' | 'done' | 'show';
type RealSource = { kind: 'kitchen' } | { kind: 'po'; po_line_id: string; po_code: string; supplier: string; remaining: number };
type Source = RealSource | { kind: 'test' };
const REASONS = [
  { id: 'damaged', icon: ICONS.damaged, tone: 'out' },
  { id: 'expired', icon: ICONS.expired, tone: 'warn' },
  { id: 'sample', icon: ICONS.sample, tone: 'count' },
] as const;
type Reason = typeof REASONS[number]['id'];

function Flow({ action, presetId, presetReason }: { action: Action; presetId?: string; presetReason?: string }) {
  const { backend, go, can } = useApp();
  const { t, lang, setLang } = useT();
  const [stage, setStage] = useState<Stage>('pick');
  const [item, setItem] = useState<Detail | null>(null);
  const [batch, setBatch] = useState<{ id: string; code: string } | null>(null);
  const [source, setSource] = useState<Source | null>(null);
  const [reason, setReason] = useState<Reason | null>(REASONS.some((r) => r.id === presetReason) ? presetReason as Reason : null);
  const [n, setN] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [result, setResult] = useState<any>(null);
  const [key, setKey] = useState(() => newKey('inv-' + action));
  // Testing mode: an extra "skip all checks" way in (no recipe / shelf life / purchase order)
  const canTest = useTestingMode() && can('warehouse', 'manager');

  const sourcesOf = (d: Detail): RealSource[] => [
    ...(d.kitchen?.can_make ? [{ kind: 'kitchen' as const }] : []),
    ...d.incoming.map((p) => ({ kind: 'po' as const, ...p })),
  ];

  const load = async (skuId: string, b: { id: string; code: string } | null = null) => {
    setErr(null);
    try {
      const d = await backend.rpc<Detail>('inv_item', { p_sku_id: skuId });
      setItem(d); setBatch(action === 'in' ? null : b);
      // "Take expired off": pre-fill with everything that has expired
      const expiredQty = d.batches.filter((x) => x.expired).reduce((a, x) => a + Number(x.qty), 0);
      setN(action === 'out' && reason === 'expired' && !b && expiredQty > 0 ? String(expiredQty) : '');
      if (action === 'find') setStage('show');
      else if (action === 'count') setStage('qty');
      else if (action === 'out') setStage(reason ? 'qty' : 'choose');
      else {
        const s = sourcesOf(d);
        if (s.length === 1 && !canTest) { setSource(s[0]); setStage('qty'); } else { setSource(null); setStage('choose'); }
      }
    } catch (e) { setErr(friendlyError(e)); }
  };

  useEffect(() => { if (presetId) load(presetId); }, [presetId]); // eslint-disable-line react-hooks/exhaustive-deps

  const restart = () => {
    setStage('pick'); setItem(null); setBatch(null); setSource(null); setN(''); setErr(null); setResult(null);
    setReason(REASONS.some((r) => r.id === presetReason) ? presetReason as Reason : null);
    setKey(newKey('inv-' + action));
  };

  const submit = async () => {
    if (!item) return;
    setBusy(true); setErr(null);
    try {
      let r: any;
      if (action === 'in') {
        r = source!.kind === 'test'
          ? await backend.rpc('test_stock_in', { p: { sku_id: item.id, qty: Number(n), idempotency_key: key } })
          : await backend.rpc('inv_stock_in', { p: { sku_id: item.id, qty: Number(n), source: source!.kind,
          po_line_id: source!.kind === 'po' ? source!.po_line_id : null, idempotency_key: key } });
      } else if (action === 'out') {
        r = await backend.rpc('inv_stock_out', { p: { sku_id: item.id, batch_id: batch?.id ?? null, qty: Number(n), reason, idempotency_key: key } });
      } else {
        r = await backend.rpc('inv_submit_count', { p: { sku_id: item.id, batch_id: batch?.id ?? null, counted: Number(n), idempotency_key: key } });
      }
      setResult(r); setStage('done'); feedback(true);
    } catch (e) {
      feedback(false); setErr(friendlyError(e));
    } finally { setBusy(false); }
  };

  const title = t(action);
  const unit = item ? unitWord(t, item) : '';
  const maxQty = action === 'in' && source?.kind === 'po' ? Number(source.remaining)
    : action === 'out' && item ? Number(batch ? item.batches.find((x) => x.id === batch.id)?.qty ?? 0 : item.on_shelf) : undefined;

  return (
    <Page narrow title={title} back="inventory" actions={<LangButton lang={lang} setLang={setLang} />}>
      {stage !== 'pick' && stage !== 'done' && item && (
        <ItemHead item={item} t={t} batch={batch} showStock={action !== 'count'} onChange={presetId ? undefined : restart} />
      )}

      {stage === 'pick' && presetId && !err && <Loading text={t('loading')} />}
      {stage === 'pick' && !presetId && <ItemPicker t={t} onPick={load} hideStock={action === 'count'} />}

      {stage === 'choose' && item && action === 'in' && (
        <div className="stack">
          <h2 className="flow-title">{t('where_from')}</h2>
          {sourcesOf(item).map((s) => s.kind === 'kitchen'
            ? <Choice key="k" icon={ICONS.kitchen} tone="in" title={t('from_kitchen')}
                hint={[item.kitchen?.planned ? t('from_kitchen_plan', { code: item.kitchen.planned.code }) : '', item.kitchen?.has_recipe ? t('from_kitchen_recipe') : ''].filter(Boolean).join(' · ') || undefined}
                onClick={() => { setSource(s); setStage('qty'); }} />
            : <Choice key={s.po_line_id} icon={ICONS.truck} tone="find" title={t('delivery_from', { supplier: s.supplier })}
                hint={t('still_to_come', { n: `${qty(s.remaining)} ${unit}`, po: s.po_code })}
                onClick={() => { setSource(s); setStage('qty'); }} />)}
          {sourcesOf(item).length === 0 && (
            <div className="blocked"><Icon d={ICONS.wait} size={36} /><p>{item.item_type === 'finished' ? t('cant_make') : t('no_po')}</p></div>
          )}
          {canTest && (
            <button type="button" className="btn scan-override bypass-btn" onClick={() => { setSource({ kind: 'test' }); setStage('qty'); }}>
              <span className="test-tag">TEST</span> {t('test_in')}
            </button>
          )}
          {canTest && <p className="muted small">{t('test_in_hint')}</p>}
        </div>
      )}

      {stage === 'choose' && item && action === 'out' && (
        <div className="stack">
          <h2 className="flow-title">{t('why_out')}</h2>
          {REASONS.map((r) => <Choice key={r.id} icon={r.icon} tone={r.tone} title={t(r.id)} onClick={() => { setReason(r.id); setStage('qty'); }} />)}
        </div>
      )}

      {stage === 'qty' && item && (
        <div className="stack">
          {action === 'count' && (
            <div className="notice"><strong>{t('count_instr')}</strong><br />{t('count_dont')}</div>
          )}
          {action === 'in' && source && <div className="muted">{source.kind === 'test' ? <><span className="test-tag">TEST</span> {t('test_in')}</> : source.kind === 'kitchen' ? t('from_kitchen') : t('delivery_from', { supplier: source.supplier })}</div>}
          {action === 'out' && reason && <div className="muted">{t(reason)}</div>}
          <QtyPad value={n} onChange={setN} item={item} t={t} max={maxQty}
            label={action === 'in' ? t('how_many_in') : action === 'out' ? t('how_many_out') : t('how_many_count')} />
          <button type="button" className={`btn btn-big btn-go go-${action}`}
            disabled={n === '' || (action !== 'count' && !(Number(n) > 0)) || (maxQty != null && Number(n) > maxQty)}
            onClick={() => { setErr(null); setStage('confirm'); }}>OK →</button>
          {action !== 'count' && <button type="button" className="btn btn-ghost" onClick={() => setStage(sourcesOf(item).length === 1 && !canTest && action === 'in' ? 'pick' : 'choose')}>{t('go_back')}</button>}
        </div>
      )}

      {stage === 'confirm' && item && (
        <div className="stack">
          <p className="confirm-text">
            {action === 'in' ? t('confirm_in', { n: qty(n), unit, name: item.name })
              : action === 'out' ? t('confirm_out', { n: qty(n), unit, name: item.name })
              : t('confirm_count', { n: qty(n), unit })}
          </p>
          {err && <div className="scan-result bad" role="alert">{err}</div>}
          <button type="button" className={`btn btn-big btn-go go-${action}`} disabled={busy} onClick={submit}>
            {busy ? t('loading') : action === 'in' ? t('yes_add') : action === 'out' ? t('yes_remove') : t('yes_send')}
          </button>
          <button type="button" className="btn btn-big" disabled={busy} onClick={() => setStage('qty')}>{t('go_back')}</button>
        </div>
      )}

      {stage === 'done' && item && result && <Done action={action} item={item} result={result} n={n} t={t}
        onNext={presetId ? () => go(`inventory/${action}`) : restart} onPrint={result.batch ? () => {
          try {
            sessionStorage.setItem('tl-label', JSON.stringify({ kind: 'batch', sku_id: item.id, code: result.batch.code,
              name: item.name, expires_on: result.batch.expires_on, copies: stickerCopies(item, n), back: `inventory/${action}` }));
          } catch { /* ignore */ }
          go('labels');
        } : undefined} />}

      {stage === 'show' && item && <FindView item={item} t={t} can={can} />}
      {stage === 'pick' && err && <div className="scan-result bad" role="alert">{err}</div>}
    </Page>
  );
}

// One sticker per pack for finished goods and counted pieces; one per delivery for loose kg / litres
const stickerCopies = (item: Item, n: string) =>
  item.item_type === 'finished' || ['pcs'].includes(item.unit) ? Math.min(Math.ceil(Number(n)), 500) : 1;

function Done({ action, item, result, n, t, onNext, onPrint }: {
  action: Action; item: Item; result: any; n: string; t: T; onNext(): void; onPrint?: () => void;
}) {
  const unit = unitWord(t, item);
  const pending = action === 'count' && result.status === 'pending';
  const shelf = result.item?.on_shelf;
  return (
    <div className="stack">
      <div className={`done-hero ${pending ? 'wait' : 'ok'}`}>
        <span className="done-circle"><Icon d={pending ? ICONS.wait : ICONS.check} size={56} /></span>
        <strong>
          {action === 'in' ? t('added', { n: qty(n), unit })
            : action === 'out' ? t('removed', { n: qty(n), unit })
            : result.status === 'matched' ? t('count_ok')
            : pending ? t('count_pending') : t('count_applied')}
        </strong>
        <span>{item.name}</span>
        {pending && <span>{t('count_diff', { sys: `${qty(result.system_qty)} ${unit}`, n: `${qty(result.counted_qty)} ${unit}` })}</span>}
        {!pending && shelf != null && <span>{t('now_on_shelf', { n: `${qty(shelf)} ${unit}` })}</span>}
        {result.batch && <span className="small">{t('batch')} <span className="mono">{result.batch.code}</span> · {t('best_before')} {date(result.batch.expires_on)}</span>}
      </div>
      {/* after anything comes in, printing its barcode stickers is the next step */}
      {onPrint && <button type="button" className="btn btn-big btn-go go-stickers" onClick={onPrint}><Icon d={ICONS.stickers} size={22} /> {t('print_n', { n: stickerCopies(item, n) })}</button>}
      <button type="button" className={`btn btn-big ${onPrint ? '' : `btn-go go-${action}`}`} onClick={onNext}>{t('next')} →</button>
      <a className="btn btn-ghost" href="#/inventory">{t('back_home')}</a>
    </div>
  );
}

function FindView({ item, t, can }: { item: Detail; t: T; can: (...r: any[]) => boolean }) {
  const unit = unitWord(t, item);
  const finished = item.item_type === 'finished';
  const firstGood = item.batches.find((b) => !b.expired && !b.on_hold);
  const hasExpired = item.batches.some((b) => b.expired);
  return (
    <div className="stack">
      <div className={`find-hero ${item.low ? 'low' : ''}`}>
        <span className="find-num">{qty(finished ? item.free : item.on_shelf)}</span>
        <span>{unit} {finished ? t('free_to_sell') : t('on_shelf')}</span>
        {finished && <span className="small">{qty(item.on_shelf)} {t('on_shelf')} · {qty(item.reserved)} {t('promised')}</span>}
      </div>
      {item.batches.length === 0 && <Empty>{t('no_stock')}</Empty>}
      <ul className="batch-list">
        {item.batches.map((b) => (
          <li key={b.id ?? b.code} className={b.expired ? 'expired' : b.on_hold ? 'hold' : ''}>
            <div className="grow">
              <span className="mono small">{b.code}</span>
              <div className="small">
                {b.expires_on ? <>{t('best_before')} {date(b.expires_on)}{!b.expired && b.days_left != null ? ` · ${t('days_left', { n: b.days_left })}` : ''}</> : null}
              </div>
              {b.expired && <span className="tag tag-bad">{t('expired_tag')}</span>}
              {!b.expired && b.on_hold && <span className="tag tag-warn">{t('on_hold')}</span>}
              {firstGood && b.id === firstGood.id && <span className="tag tag-ok">{t('use_first')}</span>}
            </div>
            <strong className="batch-qty">{qty(b.qty)}</strong>
          </li>
        ))}
      </ul>
      {hasExpired && can('warehouse', 'manager') && <a className="btn btn-big go-out btn-go" href={`#/inventory/out/${item.id}/expired`}><Icon d={ICONS.expired} size={22} /> {t('remove_expired')}</a>}
      <div className="mini-tiles">
        {can('warehouse', 'manager') && <a className="mini-tile bt-in" href={`#/inventory/in/${item.id}`}><Icon d={ICONS.in} />{t('in')}</a>}
        {can('warehouse', 'manager') && <a className="mini-tile bt-out" href={`#/inventory/out/${item.id}`}><Icon d={ICONS.out} />{t('out')}</a>}
        {can('warehouse', 'packer', 'manager') && <a className="mini-tile bt-count" href={`#/inventory/count/${item.id}`}><Icon d={ICONS.count} />{t('count')}</a>}
        {can('warehouse', 'manager') && <a className="mini-tile bt-stickers" href={`#/labels/item/${item.id}`}><Icon d={ICONS.stickers} />{t('stickers')}</a>}
      </div>
      <div className="muted small">{item.location} · <span className="mono">{item.code}</span> · {item.gtin || item.barcode}</div>
    </div>
  );
}

// ---------------------------------------------------------------------
// Manager: counts that differ from the system
// ---------------------------------------------------------------------
function CountsReview() {
  const { backend, toast } = useApp();
  const { t } = useT();
  const [view, setView] = useState<'pending' | 'recent'>('pending');
  const list = useRpc<any[]>('inv_list_counts', { p_status: view }, [view]);
  const [rejecting, setRejecting] = useState<any>(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);

  const review = async (c: any, approve: boolean, why?: string) => {
    setBusy(true);
    try {
      await backend.rpc('inv_review_count', { p_id: c.id, p_approve: approve, p_note: why ?? null });
      toast(approve ? `${c.code} applied — stock corrected` : `${c.code} rejected`);
      setRejecting(null); setNote(''); list.reload();
    } catch (e) { toast(friendlyError(e), 'error'); } finally { setBusy(false); }
  };

  return (
    <Page title={t('counts_to_check')} back="inventory">
      <Segmented value={view} onChange={setView} options={[{ value: 'pending', label: 'Waiting' }, { value: 'recent', label: 'All recent' }]} />
      {list.error && <ErrorBox text={list.error} onRetry={list.reload} />}
      {!list.data && !list.error && <Loading />}
      {list.data?.length === 0 && <Empty>{view === 'pending' ? 'Nothing waiting. Counts that match the system close themselves.' : 'No counts yet.'}</Empty>}
      <div className="list">
        {list.data?.map((c) => {
          const unit = unitWord(t, c);
          const diff = Number(c.difference);
          return (
            <div key={c.id} className="card">
              <div className="row-between"><strong>{c.sku_name}</strong><span className="mono small">{c.code}</span></div>
              {c.batch_code && <div className="muted small">Batch <span className="mono">{c.batch_code}</span> only</div>}
              <div className="count-line">
                <span>System {qty(c.system_qty)}</span><span aria-hidden="true">→</span><span>Counted <strong>{qty(c.counted_qty)}</strong> {unit}</span>
                <span className={diff < 0 ? 'bad' : diff > 0 ? 'ok' : ''}><strong>{diff > 0 ? '+' : ''}{qty(diff)}</strong>{Number(c.value) ? ` (${inr(c.value)})` : ''}</span>
              </div>
              <div className="muted small">By {c.counted_by ?? '—'} · {dateTime(c.counted_at)}
                {c.status !== 'pending' && <> · {c.status}{c.reviewed_by ? ` by ${c.reviewed_by}` : ''}{c.review_note ? `: ${c.review_note}` : ''}{c.transaction_code ? ` · ${c.transaction_code}` : ''}</>}</div>
              {c.status === 'pending' && (
                <div className="row-gap">
                  <button type="button" className="btn btn-primary grow" disabled={busy} onClick={() => review(c, true)}>Accept count</button>
                  <button type="button" className="btn grow" disabled={busy} onClick={() => setRejecting(c)}>Reject</button>
                </div>
              )}
            </div>
          );
        })}
      </div>
      <p className="muted small">Accepting posts the difference against what the system showed when the count was taken. Ask for a recount if unsure — a new count replaces this one.</p>
      {rejecting && (
        <Sheet title={`Reject ${rejecting.code}`} onClose={() => setRejecting(null)}>
          <Field label="Why? (required)"><input value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. Recount — stock was in the cold room" /></Field>
          <button type="button" className="btn btn-primary btn-big" disabled={busy || !note.trim()} onClick={() => review(rejecting, false, note.trim())}>Reject count</button>
        </Sheet>
      )}
    </Page>
  );
}

// ---------------------------------------------------------------------
// All stock: every item in one list
// ---------------------------------------------------------------------
type StockRow = Item & {
  brand_code: string | null; category: string | null; web_price: number | null; is_test: boolean; reserved: number;
  expired: number; on_hold: number; packed: number; elsewhere: number; written_off: number; value: number;
  last_cost: number | null; next_expiry: string | null;
};
type TypeFilter = 'all' | 'finished' | 'raw_material' | 'packaging';

function AllStock() {
  const { can, go } = useApp();
  const { t, lang, setLang } = useT();
  const list = useRpc<StockRow[]>('inv_stock_list');
  const [type, setType] = useState<TypeFilter>('all');
  const [brand, setBrand] = useState('');
  const [low, setLow] = useState(false);
  const [tests, setTests] = useState(false);
  const [q, setQ] = useState('');
  const showValue = can('manager', 'viewer', 'accountant');

  const rows = (list.data ?? []).filter((r) => (type === 'all' || r.item_type === type) && (!brand || r.brand_code === brand)
    && (!low || r.low) && (tests || !r.is_test)
    && (!q.trim() || [r.name, r.code, r.category ?? '', r.barcode].some((x) => x.toLowerCase().includes(q.trim().toLowerCase()))));
  const brands = [...new Map((list.data ?? []).filter((r) => r.brand_code).map((r) => [r.brand_code!, r.brand!])).entries()];
  const total = rows.reduce((a, r) => a + Number(r.value), 0);

  const csv = () => {
    const head = ['Code', 'Name', 'Type', 'Brand', 'Category', 'Unit', 'On shelf', 'Kept for orders', 'Free', 'Packed', 'Other locations',
      'Expired', 'On hold', 'Written off', 'Next expiry', 'Value at cost', 'MRP', 'Website price', 'Barcode'];
    const esc = (v: unknown) => { const x = v == null ? '' : String(v); return /[",\n]/.test(x) ? `"${x.replace(/"/g, '""')}"` : x; };
    const body = rows.map((r) => [r.code, r.name, r.item_type, r.brand, r.category, r.item_type === 'finished' ? 'packs' : r.unit, r.on_shelf, r.reserved,
      r.free, r.packed, r.elsewhere, r.expired, r.on_hold, r.written_off, r.next_expiry, showValue ? r.value : '', r.mrp, r.web_price, r.barcode].map(esc).join(','));
    const blob = new Blob([[head.join(','), ...body].join('\n')], { type: 'text/csv' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `stock-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  };

  return (
    <Page title={t('all_stock_title')} back="inventory" actions={<LangButton lang={lang} setLang={setLang} />}>
      <input className="search" type="search" placeholder={t('search')} value={q} onChange={(e) => setQ(e.target.value)} />
      <Segmented value={type} onChange={setType} options={[{ value: 'all', label: t('f_all') }, { value: 'finished', label: t('finished') },
        { value: 'raw_material', label: t('raw_material') }, { value: 'packaging', label: t('packaging') }]} />
      <div className="chip-row">
        {brands.map(([code, name]) => (
          <button type="button" key={code} className={`chip-btn ${brand === code ? 'on' : ''}`} aria-pressed={brand === code}
            onClick={() => setBrand(brand === code ? '' : code)}>{name}</button>
        ))}
        <button type="button" className={`chip-btn ${low ? 'on' : ''}`} aria-pressed={low} onClick={() => setLow(!low)}>{t('low_only')}</button>
        <button type="button" className={`chip-btn ${tests ? 'on' : ''}`} aria-pressed={tests} onClick={() => setTests(!tests)}>{t('show_test')}</button>
      </div>
      {list.error && <ErrorBox text={list.error} onRetry={list.reload} />}
      {!list.data && !list.error && <Loading text={t('loading')} />}
      {list.data && (
        <div className="row-between small">
          <span className="muted">{t('items_n', { n: rows.length })}</span>
          {showValue && <span>{t('value_at_cost')}: <strong>{inr(total)}</strong></span>}
        </div>
      )}
      {list.data && rows.length === 0 && <Empty>{t('nothing_found')}</Empty>}
      <div className="list">
        {rows.map((r) => {
          const unit = unitWord(t, r);
          const finished = r.item_type === 'finished';
          const main = finished ? r.free : r.on_shelf;
          return (
            <button type="button" key={r.id} className={`stock-row ${r.low ? 'low' : ''}`} onClick={() => go(`inventory/find/${r.id}`)}>
              <Avatar item={r} />
              <span className="grow">
                <span className="stock-name">{r.is_test && <span className="test-tag">{t('test_item')}</span>} {r.name}</span>
                <span className="muted small"><span className="mono">{r.code}</span>{r.brand ? ` · ${r.brand}` : ''}{r.category ? ` · ${r.category}` : ''}</span>
                <span className="stock-chips small">
                  {finished && <span>{qty(r.on_shelf)} {t('on_shelf')}</span>}
                  {Number(r.reserved) > 0 && <span>{qty(r.reserved)} {t('promised')}</span>}
                  {Number(r.packed) > 0 && <span>{qty(r.packed)} {t('packed_word')}</span>}
                  {Number(r.elsewhere) > 0 && <span>{qty(r.elsewhere)} {t('elsewhere')}</span>}
                  {Number(r.expired) > 0 && <span className="bad">{t('expired_n', { n: qty(r.expired) })}</span>}
                  {Number(r.on_hold) > 0 && <span className="warn-text">{t('on_hold_n', { n: qty(r.on_hold) })}</span>}
                  {Number(r.written_off) > 0 && <span className="muted">{qty(r.written_off)} {t('written_off')}</span>}
                  {r.next_expiry && <span className="muted">{t('next_expiry', { date: date(r.next_expiry) })}</span>}
                </span>
              </span>
              <span className="right">
                <span className={`big-num ${r.low ? 'bad' : ''}`}>{qty(main)}</span>
                <span className="muted small block">{unit} {finished ? t('free_to_sell') : t('on_shelf')}</span>
                {showValue && Number(r.value) > 0 && <span className="small block">{inr(r.value)}</span>}
              </span>
            </button>
          );
        })}
      </div>
      {showValue && list.data && <button type="button" className="btn" onClick={csv}>{t('download_csv')}</button>}
    </Page>
  );
}
