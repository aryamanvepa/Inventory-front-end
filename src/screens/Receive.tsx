import { useEffect, useState } from 'react';
import { useAction, useApp, useRpc } from '../lib/app';
import { friendlyError, newKey } from '../lib/backend';
import { Scanner, feedback } from '../components/Scanner';
import { Card, date, Field, Loading, Page, ymd } from '../components/ui';
import { LangButton } from './Inventory';
import { useT } from '../lib/i18n';
import { parseGs1Barcode } from '../lib/gs1';

export function Receive({
  back = 'inventory',
  titleKey = 'in',
  presetId,
}: {
  back?: string;
  titleKey?: 'in' | 'raw_material_intake';
  presetId?: string;
} = {}) {
  const { backend, toast, go } = useApp();
  const { t, lang, setLang } = useT();
  const title = t(titleKey);
  const ref = useRpc<any>('get_reference_data');
  const skus = useRpc<any[]>('inv_items');
  const { run, busy } = useAction();

  const [materialName, setMaterialName] = useState('');
  const [matchedSku, setMatchedSku] = useState<any>(null);
  const [showList, setShowList] = useState(false);
  const [sku, setSku] = useState<any>(null);
  const [batches, setBatches] = useState<any[]>([]);
  const [batch, setBatch] = useState<any>(null);
  const [lot, setLot] = useState('');
  const [exp, setExp] = useState('');
  const mfg = ymd();
  const [n, setN] = useState('');
  const [loc, setLoc] = useState('');
  const [maker, setMaker] = useState('');
  const [cost, setCost] = useState('');
  const [source, setSource] = useState<'production' | 'contract_manufacturer' | 'purchase'>('purchase');
  const [key, setKey] = useState(() => newKey('grn'));
  const [result, setResult] = useState<any>(null);
  const [scanNote, setScanNote] = useState<string | null>(null);

  const matchRawMaterial = (input: string, allSkus: any[]) => {
    if (!input.trim() || !allSkus?.length) return null;
    const clean = input.trim().toLowerCase();

    // 1. Common aliases for raw materials
    if (clean === 'maida' || clean === 'flour' || clean === 'all purpose flour') {
      const found = allSkus.find((s) => s.name.toLowerCase().includes('refined wheat flour') || s.name.toLowerCase().includes('maida'));
      if (found) return found;
    }
    if (clean === 'atta' || clean === 'wheat' || clean === 'gehu') {
      const found = allSkus.find((s) => s.name.toLowerCase().includes('multigrain atta') || s.name.toLowerCase().includes('atta'));
      if (found) return found;
    }
    if (clean === 'sugar' || clean === 'cheeni') {
      const found = allSkus.find((s) => s.name.toLowerCase().includes('sugar'));
      if (found) return found;
    }
    if (clean === 'butter' || clean === 'makhan') {
      const found = allSkus.find((s) => s.name.toLowerCase().includes('butter'));
      if (found) return found;
    }
    if (clean === 'almonds' || clean === 'badam') {
      const found = allSkus.find((s) => s.name.toLowerCase().includes('almond'));
      if (found) return found;
    }
    if (clean === 'chocolate' || clean === 'chips' || clean === 'choco chips') {
      const found = allSkus.find((s) => s.name.toLowerCase().includes('chocolate chip'));
      if (found) return found;
    }

    // 2. Exact match on name or code (case-insensitive)
    const exact = allSkus.find((s) => s.name.trim().toLowerCase() === clean || s.code.trim().toLowerCase() === clean);
    if (exact) return exact;

    // 3. Substring match prioritizing raw materials
    const rawMatch = allSkus.find((s) => s.item_type === 'raw_material' && (s.name.toLowerCase().includes(clean) || clean.includes(s.name.toLowerCase())));
    if (rawMatch) return rawMatch;

    // 4. Any substring match
    return allSkus.find((s) => s.name.toLowerCase().includes(clean) || clean.includes(s.name.toLowerCase())) ?? null;
  };

  const getMatchingSkus = (input: string, allSkus: any[]) => {
    if (!allSkus?.length) return [];
    const clean = input.trim().toLowerCase();
    if (!clean) return allSkus;
    return allSkus.filter((s) =>
      s.name.toLowerCase().includes(clean) ||
      s.code.toLowerCase().includes(clean) ||
      (clean === 'maida' && s.name.toLowerCase().includes('refined wheat flour')) ||
      (clean === 'atta' && s.name.toLowerCase().includes('atta')) ||
      (clean === 'sugar' && s.name.toLowerCase().includes('sugar')) ||
      (clean === 'butter' && s.name.toLowerCase().includes('butter')) ||
      ((clean === 'almonds' || clean === 'badam') && s.name.toLowerCase().includes('almond')) ||
      (clean.includes('choc') && s.name.toLowerCase().includes('choc'))
    );
  };

  const handleMaterialChange = (val: string) => {
    setMaterialName(val);
    const matched = matchRawMaterial(val, skus.data ?? []);
    setMatchedSku(matched);
    if (matched) {
      selectSku(matched);
    } else {
      setSku(null);
    }
  };

  const pickSuggestedSku = (chosen: any) => {
    setMaterialName(chosen.name);
    setMatchedSku(chosen);
    setShowList(false);
    selectSku(chosen);
  };

  useEffect(() => {
    if (presetId && skus.data) {
      const found = skus.data.find((s) => s.id === presetId);
      if (found) {
        setMaterialName(found.name);
        setMatchedSku(found);
        selectSku(found);
      }
    }
  }, [presetId, skus.data]);

  const manufacturers = (ref.data?.partners ?? []).filter((p: any) => p.roles.some((r: any) => r.role === 'manufacturer'));
  const locations = ref.data?.locations ?? [];
  const locId = loc || locations.find((l: any) => l.is_default)?.id || locations[0]?.id;

  const selectSku = async (selected: any, overrideExp?: string | null) => {
    setSku(selected);
    if (!selected) {
      setBatches([]);
      setBatch(null);
      return;
    }
    // Set appropriate default source (raw materials default to purchase; finished goods to production)
    if (selected.item_type === 'raw_material' || selected.item_type === 'packaging') {
      setSource('purchase');
    } else {
      setSource('production');
    }
    // Auto-populate expiry ONLY if provided directly from barcode
    if (overrideExp) {
      setExp(overrideExp);
    }
    // Load existing batches for reference
    try {
      const st = await backend.rpc<any>('get_sku_stock', { p_sku_id: selected.id });
      setBatches(st.batches?.filter((b: any) => !b.expired) ?? []);
    } catch {
      setBatches([]);
    }
  };

  // Barcode scan handler with GS1 parsing and auto-population
  const onScan = async (code: string) => {
    setScanNote(null);
    try {
      const parsed = parseGs1Barcode(code);
      let matchedSku: any = null;

      // 1. Try backend resolve_scan
      const lookupCode = parsed.gtin || code;
      const r = await backend.rpc<any>('resolve_scan', { p_code: lookupCode });
      if (r && r.kind !== 'unknown') {
        matchedSku = skus.data?.find((x) => x.id === r.sku?.id) ?? r.sku;
        if (r.batch) {
          setBatch(r.batch);
          setLot(r.batch.code);
          if (r.batch.expires_on) setExp(r.batch.expires_on);
        }
      }

      // 2. Fallback: match by barcode, SKU code, or GTIN in skus list
      if (!matchedSku && skus.data) {
        const clean = code.trim().toUpperCase();
        matchedSku = skus.data.find((s) => s.code === clean || s.barcode === clean || (parsed.gtin && (s.barcode === parsed.gtin || s.gtin === parsed.gtin)));
      }

      // Auto-populate derived values
      if (parsed.lot) setLot(parsed.lot);
      if (parsed.expiry) setExp(parsed.expiry);
      if (parsed.qty && parsed.qty > 0) setN(String(parsed.qty));

      if (matchedSku) {
        feedback(true);
        setMaterialName(matchedSku.name);
        setMatchedSku(matchedSku);
        setShowList(false);
        await selectSku(matchedSku, parsed.expiry || null);
        const mUnit = matchedSku.unit || matchedSku.pack_unit || 'kg';
        const derivedParts = [
          matchedSku.name,
          parsed.lot ? `Lot: ${parsed.lot}` : '',
          parsed.expiry ? `Exp: ${parsed.expiry}` : '',
          parsed.qty ? `${parsed.qty} ${mUnit}` : '',
        ].filter(Boolean);
        setScanNote(`${t('derived_from_scan')}: ${derivedParts.join(' · ')}`);
        toast(`${matchedSku.name} identified`, 'ok');
      } else {
        feedback(false);
        if (parsed.lot || parsed.expiry) {
          toast(t('scan_or_manual'), 'info');
          setScanNote(`Barcode lot (${parsed.lot ?? ''}) / expiry read. Please select the material.`);
        } else {
          toast(t('unknown', { code }), 'error');
        }
      }
    } catch (e) {
      feedback(false);
      toast(friendlyError(e), 'error');
    }
  };

  const bump = (delta: number) => {
    const cur = parseFloat(n || '0');
    const next = Math.max(0, Math.round((cur + delta) * 1000) / 1000);
    setN(String(next));
  };

  const reset = () => {
    setMaterialName('');
    setMatchedSku(null);
    setSku(null);
    setBatch(null);
    setLot('');
    setExp('');
    setN('');
    setCost('');
    setResult(null);
    setScanNote(null);
    setKey(newKey('grn'));
  };

  const handleConfirm = async () => {
    if (!sku || !n || Number(n) <= 0) return;
    let targetBatchId = batch?.id ?? null;

    // Create a new batch if a lot number or expiry date is provided and no batch is selected
    if (!targetBatchId && (lot.trim() || exp || sku.is_batch_tracked)) {
      const batchRes = await run<any>('create_batch', {
        p: {
          sku_id: sku.id,
          manufactured_on: mfg,
          expires_on: exp || null,
          manufacturer_partner_id: maker || null,
          external_lot_no: lot.trim() || null,
          unit_cost: cost ? Number(cost) : null,
        },
      }, 'Batch prepared');
      if (batchRes?.batch_id) {
        targetBatchId = batchRes.batch_id;
      }
    }

    const r = await run<any>('receive_stock', {
      p_sku_id: sku.id,
      p_batch_id: targetBatchId,
      p_location_id: locId,
      p_qty: Number(n),
      p_source: source,
      p_idempotency_key: key,
    });

    if (r) {
      setResult(r);
      feedback(true);
    }
  };

  if (!ref.data || !skus.data) {
    return (
      <Page narrow title={title} back={back} actions={<LangButton lang={lang} setLang={setLang} />}>
        <Loading />
      </Page>
    );
  }

  const unit = sku?.unit || sku?.pack_unit || 'kg';
  const isPcs = unit === 'pcs';
  const stepSize = isPcs ? 1 : 0.5;
  const chips = isPcs ? [1, 5, 10, 25, 50, 100] : [0.5, 1, 5, 10, 25, 50];
  const suggestions = materialName.trim().length > 0
    ? getMatchingSkus(materialName, skus.data ?? []).slice(0, 6)
    : [];
  const labelBack = presetId ? `inventory/in/${presetId}` : back === 'inventory/in' ? 'inventory/in/other' : back;

  return (
    <Page narrow title={title} back={back} actions={<LangButton lang={lang} setLang={setLang} />}>
      {result ? (
        <div className="stack">
          <div className="scan-result ok">
            {t('intake_success', {
              n,
              unit,
              name: sku?.name ?? materialName,
              code: result.batch_code ?? batch?.code ?? (lot || 'General'),
            })}
          </div>
          <div className="muted">{t('free_to_sell')}: {result.atp} {unit}</div>
          {result.orders_unblocked?.length > 0 && (
            <div className="notice">
              Orders unblocked: {result.orders_unblocked.join(', ')}
            </div>
          )}
          <a
            className="btn btn-big btn-go"
            href="#/labels"
            onClick={() =>
              sessionStorage.setItem(
                'tl-label',
                JSON.stringify({
                  kind: 'batch',
                  code: result.batch_code ?? batch?.code ?? lot,
                  name: sku.name,
                  expires_on: exp || undefined,
                  copies: isPcs ? Math.min(Math.ceil(Number(n)), 500) : 1,
                  back: labelBack,
                })
              )
            }
          >
            {t('print_stickers_delivery')}
          </a>
          <button type="button" className="btn btn-primary btn-big" onClick={reset}>
            {t('receive_next')}
          </button>
          <button type="button" className="btn btn-ghost" onClick={() => go(back)}>
            {t('back_home')}
          </button>
        </div>
      ) : (
        <div className="stack">
          {/* Top Barcode Scanner */}
          <Scanner onScan={onScan} placeholder={t('scan_or_manual')} autoFocus={true} />

          {scanNote && (
            <div className="notice small row-between">
              <span>{scanNote}</span>
              <button type="button" className="linkbtn" onClick={() => setScanNote(null)}>{t('clear')}</button>
            </div>
          )}

          <Card>
            {/* Property 1: Item / Raw Material */}
            <Field label={t('item_material')}>
              <input
                type="text"
                value={materialName}
                placeholder="e.g. Maida, Atta, Flour, Sugar, Cookies..."
                onChange={(e) => handleMaterialChange(e.target.value)}
                autoCapitalize="words"
              />
              {matchedSku && (
                <div className="row-between small" style={{ marginTop: '4px' }}>
                  <span className="muted" style={{ color: 'var(--ok)' }}>
                    ✓ {matchedSku.name} ({matchedSku.code})
                  </span>
                  <button type="button" className="linkbtn" onClick={() => setShowList(!showList)}>
                    {showList ? t('clear') : t('no_barcode')}
                  </button>
                </div>
              )}
              {!matchedSku && (
                <div className="row-between small" style={{ marginTop: '4px' }}>
                  <span className="muted" style={materialName.trim().length > 0 ? { color: 'var(--warn)' } : undefined}>
                    {materialName.trim().length > 0
                      ? 'Type a material or product name (e.g. Maida, Atta, Sugar, Cookies...)'
                      : ''}
                  </span>
                  <button type="button" className="linkbtn" onClick={() => setShowList(!showList)}>
                    {showList ? t('clear') : t('no_barcode')}
                  </button>
                </div>
              )}
              {suggestions.length > 1 && (
                <div className="row-gap wrap small" style={{ marginTop: '0.4rem' }}>
                  {suggestions.map((s) => (
                    <button
                      key={s.id}
                      type="button"
                      className={`chip ${matchedSku?.id === s.id ? 'active' : ''}`}
                      onClick={() => pickSuggestedSku(s)}
                    >
                      {s.name} ({s.code})
                    </button>
                  ))}
                </div>
              )}
              {showList && (
                <div className="stack" style={{ marginTop: '0.5rem', maxHeight: '220px', overflowY: 'auto', gap: '0.35rem' }}>
                  {getMatchingSkus(materialName, skus.data ?? []).map((s) => (
                    <button
                      key={s.id}
                      type="button"
                      className={`btn btn-small ${matchedSku?.id === s.id ? 'btn-primary' : 'btn-ghost'}`}
                      style={{ justifyContent: 'space-between', textAlign: 'left' }}
                      onClick={() => pickSuggestedSku(s)}
                    >
                      <span>{s.name}</span>
                      <span className="muted small mono">{s.code} · {s.unit || 'kg'}</span>
                    </button>
                  ))}
                </div>
              )}
            </Field>

            {/* Property 2: Quantity Received */}
            <Field label={`${t('qty_received')} (${unit})`}>
              <div className="qty-row">
                <button
                  type="button"
                  className="qty-btn"
                  onClick={() => bump(-stepSize)}
                  disabled={!n || Number(n) <= 0}
                  aria-label="Less"
                >
                  −
                </button>
                <input
                  className="input-big qty-input"
                  inputMode="decimal"
                  value={n}
                  placeholder="0"
                  onChange={(e) => setN(e.target.value.replace(/[^\d.]/g, ''))}
                />
                <button
                  type="button"
                  className="qty-btn"
                  onClick={() => bump(stepSize)}
                  aria-label="More"
                >
                  +
                </button>
              </div>
              <div className="qty-chips">
                {chips.map((c) => (
                  <button type="button" key={c} className="btn btn-small" onClick={() => bump(c)}>
                    +{c} {unit}
                  </button>
                ))}
                {n && (
                  <button type="button" className="btn btn-small btn-ghost" onClick={() => setN('')}>
                    {t('clear')}
                  </button>
                )}
              </div>
            </Field>

            {/* Property 3: Supplier Lot / Batch Number */}
            <Field label={t('supplier_lot')} hint={batch ? `Batch ${batch.code}` : undefined}>
              <input
                value={lot}
                onChange={(e) => {
                  setLot(e.target.value);
                  setBatch(null);
                }}
                placeholder="e.g. LOT-9821 or supplier lot"
              />
              {batches.length > 0 && !batch && (
                <div className="row-gap wrap small" style={{ marginTop: '0.4rem' }}>
                  <span className="muted">{t('which_batch')}:</span>
                  {batches.slice(0, 3).map((b) => (
                    <button
                      key={b.id}
                      type="button"
                      className="chip"
                      onClick={() => {
                        setBatch(b);
                        setLot(b.code);
                        if (b.expires_on) setExp(b.expires_on);
                      }}
                    >
                      {b.code} ({b.expires_on ? date(b.expires_on) : 'no exp'})
                    </button>
                  ))}
                </div>
              )}
            </Field>

            {/* Property 4: Expiry / Best Before Date */}
            <Field label={t('expiry_date')}>
              <input type="date" value={exp} onChange={(e) => setExp(e.target.value)} />
            </Field>

            {/* Location & Source (Compact) */}
            <div className="row-gap">
              <Field label={t('location')}>
                <select value={locId} onChange={(e) => setLoc(e.target.value)}>
                  {locations.map((l: any) => (
                    <option key={l.id} value={l.id}>
                      {l.name}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label={t('source_label')}>
                <select
                  value={source}
                  onChange={(e) => setSource(e.target.value as any)}
                >
                  <option value="purchase">{t('purchase')}</option>
                  <option value="production">{t('our_prod')}</option>
                  <option value="contract_manufacturer">{t('contract_mfr')}</option>
                </select>
              </Field>
            </div>

            {source === 'contract_manufacturer' && (
              <Field label="Contract Manufacturer">
                <select value={maker} onChange={(e) => setMaker(e.target.value)}>
                  <option value="">— Select Manufacturer —</option>
                  {manufacturers.map((m: any) => (
                    <option key={m.id} value={m.id}>
                      {m.name}
                    </option>
                  ))}
                </select>
              </Field>
            )}

            {/* Big Single Action Button */}
            <button
              type="button"
              className="btn btn-primary btn-big"
              disabled={busy || !sku || !n || Number(n) <= 0}
              onClick={handleConfirm}
              style={{ marginTop: '0.8rem' }}
            >
              {t('confirm_intake')} {n ? `(${n} ${unit})` : ''}
            </button>
          </Card>
        </div>
      )}
    </Page>
  );
}
