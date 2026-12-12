// GS1 Barcode & DataMatrix parser for food raw materials and packaging.
// Extracts:
//   (01) GTIN-14 / item identifier
//   (10) Batch / Lot number
//   (17) Expiry date (YYMMDD -> YYYY-MM-DD)
//   (3100-3105) Net weight in kg
//   (30) Count / quantity

export interface ParsedBarcode {
  raw: string;
  gtin: string | null;
  lot: string | null;
  expiry: string | null; // YYYY-MM-DD
  qty: number | null;
}

export function parseYYMMDD(yymmdd: string): string | null {
  if (!/^\d{6}$/.test(yymmdd)) return null;
  const yy = parseInt(yymmdd.slice(0, 2), 10);
  const mm = yymmdd.slice(2, 4);
  const dd = yymmdd.slice(4, 6);
  // Year rollover threshold: 2000-2049, 1950-1999
  const year = yy >= 50 ? 1900 + yy : 2000 + yy;
  // Basic validation of month/day
  const mNum = parseInt(mm, 10);
  const dNum = parseInt(dd, 10);
  if (mNum < 1 || mNum > 12) return null;
  if (dNum < 1 || dNum > 31) return null;
  return `${year}-${mm}-${dd}`;
}

export function parseWeight(decimals: string, val: string): number | null {
  const dec = parseInt(decimals, 10);
  const n = parseFloat(val);
  if (isNaN(n) || isNaN(dec)) return null;
  return Math.round((n / Math.pow(10, dec)) * 1000) / 1000;
}

export function parseGs1Barcode(raw: string): ParsedBarcode {
  const code = (raw ?? '').trim();
  let gtin: string | null = null;
  let lot: string | null = null;
  let expiry: string | null = null;
  let qty: number | null = null;

  if (!code) return { raw: '', gtin: null, lot: null, expiry: null, qty: null };

  // 1. GS1 Digital Link URL
  // e.g. https://id.example.com/01/08901234567890/10/LOT1234?17=270531&3102=002500
  const dlMatch = code.match(/\/01\/(\d{8,14})(?:\/10\/([^/?#]+))?/);
  if (dlMatch) {
    gtin = dlMatch[1];
    if (dlMatch[2]) lot = dlMatch[2];
    const expMatch = code.match(/[?&]17=(\d{6})/);
    if (expMatch) expiry = parseYYMMDD(expMatch[1]);
    const wtMatch = code.match(/[?&]310(\d)=(\d+)/);
    if (wtMatch) qty = parseWeight(wtMatch[1], wtMatch[2]);
    const cntMatch = code.match(/[?&]30=(\d+)/);
    if (!qty && cntMatch) qty = Number(cntMatch[1]);
    return { raw: code, gtin, lot, expiry, qty };
  }

  // 2. Bracketed AI string: (01)08901234567890(17)270531(10)LOT1234(3102)002500
  if (code.includes('(')) {
    const ai01 = code.match(/\(01\)(\d{8,14})/);
    if (ai01) gtin = ai01[1];
    const ai10 = code.match(/\(10\)([^()]+)/);
    if (ai10) lot = ai10[1].trim();
    const ai17 = code.match(/\(17\)(\d{6})/);
    if (ai17) expiry = parseYYMMDD(ai17[1]);
    const ai310 = code.match(/\(310(\d)\)(\d+)/);
    if (ai310) qty = parseWeight(ai310[1], ai310[2]);
    const ai30 = code.match(/\(30\)(\d+)/);
    if (!qty && ai30) qty = Number(ai30[1]);
    if (gtin || lot || expiry || qty) {
      return { raw: code, gtin, lot, expiry, qty };
    }
  }

  // 3. Raw GS1 element string without brackets: 01089012345678901727053110LOT1234
  if (code.startsWith('01') && code.length >= 16) {
    gtin = code.slice(2, 16);
    let rest = code.slice(16);
    if (rest.startsWith('17') && rest.length >= 8) {
      expiry = parseYYMMDD(rest.slice(2, 8));
      rest = rest.slice(8);
    }
    if (rest.startsWith('10')) {
      lot = rest.slice(2);
    }
    return { raw: code, gtin, lot, expiry, qty };
  }

  // 4. Plain standard codes
  // Plain batch code e.g. BAT-2026-000001
  if (/^BAT-\d{4}-\d{6}$/i.test(code)) {
    return { raw: code, gtin: null, lot: code.toUpperCase(), expiry: null, qty: null };
  }

  // Plain SKU code e.g. RM-000001, MT-000001, NS-000001
  if (/^[A-Z]{2,4}-\d{6}$/i.test(code)) {
    return { raw: code, gtin: null, lot: null, expiry: null, qty: null };
  }

  // Plain GTIN (8, 12, 13, 14 digits)
  if (/^\d{8}$|^\d{12,14}$/.test(code)) {
    return { raw: code, gtin: code, lot: null, expiry: null, qty: null };
  }

  return { raw: code, gtin: null, lot: null, expiry: null, qty: null };
}

