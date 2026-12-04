// Supabase Edge Function: read a supplier invoice from a photo or PDF (owner request 16, 2026-12-04).
//
//   POST /functions/v1/read-invoice  { file: <base64>, media_type: 'image/jpeg' | 'image/png' | 'image/webp' | 'application/pdf' }
//   → { ok: true, draft: { supplier_id, supplier_name, supplier_gstin, supplier_state, invoice_no, invoice_date,
//                          due_date, lines: [{ description, sku_id, qty, unit, unit_price, gst_rate }], total } }
//
// Only a signed-in manager or accountant can use it: invoice_reader_context() runs with the caller's own
// token and refuses anyone else. Claude only drafts; nothing is saved until a person checks the bill and
// taps "Record bill". The photo is not stored.
//
// Setup (once, done by the owner; never paste the key into chat or code):
//   npx supabase@2 secrets set ANTHROPIC_API_KEY=<key from console.anthropic.com>
// Deploy:
//   npx supabase@2 functions deploy read-invoice
// Optional secret: OPS_ORIGINS="https://aryamanvepa.github.io,http://localhost:5173"
import { createClient } from 'npm:@supabase/supabase-js@2';
import Anthropic from 'npm:@anthropic-ai/sdk@1';

const ORIGINS = (Deno.env.get('OPS_ORIGINS') ??
  'https://aryamanvepa.github.io,http://localhost:5173,http://localhost:5176,http://localhost:4173')
  .split(',').map((s) => s.trim()).filter(Boolean);
const MEDIA = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];
const MAX_BASE64 = 12 * 1024 * 1024; // ~9 MB file

function cors(origin: string | null): Record<string, string> {
  const h: Record<string, string> = { Vary: 'Origin' };
  if (origin && ORIGINS.includes(origin)) {
    h['Access-Control-Allow-Origin'] = origin;
    h['Access-Control-Allow-Methods'] = 'POST, OPTIONS';
    h['Access-Control-Allow-Headers'] = 'content-type, apikey, authorization, x-client-info';
    h['Access-Control-Max-Age'] = '86400';
  }
  return h;
}

const nullable = (type: string) => ({ anyOf: [{ type }, { type: 'null' }] });
const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['supplier_id', 'supplier_name', 'supplier_gstin', 'supplier_state', 'invoice_no', 'invoice_date', 'due_date', 'lines', 'total', 'notes'],
  properties: {
    supplier_id: { ...nullable('string'), description: 'id from the known suppliers list when it is clearly the same business (GSTIN match first), else null' },
    supplier_name: nullable('string'),
    supplier_gstin: { ...nullable('string'), description: '15-character GSTIN of the seller, exactly as printed' },
    supplier_state: { ...nullable('string'), description: "Seller's Indian state name, e.g. Telangana" },
    invoice_no: nullable('string'),
    invoice_date: { ...nullable('string'), description: 'YYYY-MM-DD' },
    due_date: { ...nullable('string'), description: 'YYYY-MM-DD, only if printed' },
    total: { ...nullable('number'), description: 'Grand total including GST, in rupees' },
    notes: { ...nullable('string'), description: 'Anything the person checking should know: unreadable parts, freight or discounts not in the lines, a total that does not add up' },
    lines: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['description', 'sku_id', 'qty', 'unit', 'unit_price', 'gst_rate'],
        properties: {
          description: { type: 'string', description: 'Item as printed on the invoice' },
          sku_id: { ...nullable('string'), description: 'sku_id from the known items list when it is clearly the same item, else null' },
          qty: { type: 'number', description: 'Quantity in the known item’s unit (convert, e.g. 2 bags of 25 kg = 50 when the unit is kg)' },
          unit: { type: 'string' },
          unit_price: { type: 'number', description: 'Price per unit BEFORE GST, after any line discount, in rupees' },
          gst_rate: { type: 'number', description: 'GST % for the line (CGST + SGST, or IGST), e.g. 5, 12, 18' },
        },
      },
    },
  },
};

const SYSTEM = `You read Indian GST supplier invoices for a small food business (Torte Living, Hyderabad, Telangana) and draft a purchase bill from them.
A person checks every draft before it is saved, so never guess: leave a field null when it is not printed or not readable, and say what was unclear in notes.
Match the seller to the known suppliers (GSTIN first, then name) and each line to the known items only when it is clearly the same thing.
Quantities must be in the matched item's unit; prices are per unit before GST. Ignore the buyer's details.`;

Deno.serve(async (req) => {
  const origin = req.headers.get('origin');
  const headers = { ...cors(origin), 'content-type': 'application/json' };
  const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers });
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(origin) });
  if (req.method !== 'POST') return reply(405, { ok: false, error: 'Use POST' });

  // Who is asking: the caller's own token, checked by the database
  const auth = req.headers.get('authorization') ?? '';
  const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!, {
    auth: { persistSession: false }, global: { headers: { Authorization: auth } },
  });
  const { data: ctx, error: ctxErr } = await db.rpc('invoice_reader_context');
  if (ctxErr) return reply(403, { ok: false, error: ctxErr.message });

  if (!Deno.env.get('ANTHROPIC_API_KEY')) {
    return reply(503, { ok: false, error: 'Reading invoices isn’t switched on yet: the ANTHROPIC_API_KEY secret is missing.' });
  }

  let body: { file?: string; media_type?: string };
  try { body = await req.json(); } catch { return reply(400, { ok: false, error: 'Send the photo as JSON' }); }
  const file = (body.file ?? '').replace(/^data:[^,]*,/, '').replace(/\s/g, '');
  const media = body.media_type ?? '';
  if (!file || !MEDIA.includes(media)) return reply(400, { ok: false, error: 'Use a JPG, PNG or WebP photo, or a PDF' });
  if (file.length > MAX_BASE64) return reply(413, { ok: false, error: 'That file is too big. Take the photo again, or use a smaller PDF.' });

  const source = media === 'application/pdf'
    ? { type: 'document' as const, source: { type: 'base64' as const, media_type: 'application/pdf' as const, data: file } }
    : { type: 'image' as const, source: { type: 'base64' as const, media_type: media as 'image/jpeg' | 'image/png' | 'image/webp', data: file } };

  const client = new Anthropic();
  try {
    const msg = await client.beta.messages.create({
      model: 'claude-opus-5-5',
      max_tokens: 16000,
      // a declined request is retried on a fallback model chosen by the API
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      output_config: { effort: 'medium', format: { type: 'json_schema', schema: SCHEMA } },
      system: SYSTEM,
      messages: [{
        role: 'user',
        content: [
          source,
          { type: 'text', text: `Known suppliers:\n${JSON.stringify(ctx.suppliers)}\n\nKnown items:\n${JSON.stringify(ctx.items)}\n\nDraft the bill from this invoice.` },
        ],
      }],
    } as any);
    if (msg.stop_reason === 'refusal') return reply(422, { ok: false, error: 'This file couldn’t be read as an invoice. Enter the bill by hand.' });
    if (msg.stop_reason === 'max_tokens') return reply(422, { ok: false, error: 'The invoice is too long to read in one go. Enter the bill by hand.' });
    const text = msg.content.find((b: { type: string }) => b.type === 'text') as { text: string } | undefined;
    if (!text) return reply(502, { ok: false, error: 'No answer came back. Try again.' });
    const draft = JSON.parse(text.text);
    // keep only ids that really exist
    const sup = new Set((ctx.suppliers as { id: string }[]).map((s) => s.id));
    const sku = new Set((ctx.items as { sku_id: string }[]).map((s) => s.sku_id));
    if (draft.supplier_id && !sup.has(draft.supplier_id)) draft.supplier_id = null;
    for (const l of draft.lines ?? []) if (l.sku_id && !sku.has(l.sku_id)) l.sku_id = null;
    return reply(200, { ok: true, draft });
  } catch (e) {
    if (e instanceof Anthropic.RateLimitError) return reply(429, { ok: false, error: 'Too many invoices at once. Wait a minute and try again.' });
    if (e instanceof Anthropic.AuthenticationError) return reply(503, { ok: false, error: 'The invoice reader’s API key isn’t valid. Ask the admin to check it.' });
    if (e instanceof Anthropic.APIError) return reply(502, { ok: false, error: `The invoice reader had a problem (${e.status}). Try again.` });
    console.error(e);
    return reply(500, { ok: false, error: 'Couldn’t read the invoice. Try again, or enter it by hand.' });
  }
});
