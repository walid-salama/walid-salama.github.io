// Kashier calls this after every payment event. It is the only thing that marks an order
// paid: the signature must match (HMAC-SHA256 with the Payment API key), and the amount and
// currency must equal the order exactly (public.store_mark_paid). Every call is kept in
// public.payment_events. Deploy with "Verify JWT" OFF: Kashier sends no Supabase key.
// Secrets: KASHIER_API_KEY (same as store-checkout).
// Optional: TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID: the owner gets a message for every sale,
// sent once, only after the order is really marked paid (signature + exact amount).
// GET ?ping=telegram sends one test message (at most one every 10 minutes).

const SB = Deno.env.get('SUPABASE_URL')!;
const SERVICE = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const API_KEY = (Deno.env.get('KASHIER_API_KEY') || '').trim();
const TG_TOKEN = (Deno.env.get('TELEGRAM_BOT_TOKEN') || '').trim();
const TG_CHATS = (Deno.env.get('TELEGRAM_CHAT_ID') || '').split(',').map(s => s.trim()).filter(Boolean);

function db(path: string, init: RequestInit = {}) {
  const headers: Record<string, string> = { apikey: SERVICE, 'Content-Type': 'application/json', Prefer: 'return=representation' };
  if (SERVICE.startsWith('eyJ')) headers.Authorization = `Bearer ${SERVICE}`;
  return fetch(`${SB}/rest/v1/${path}`, { ...init, headers: { ...headers, ...(init.headers as Record<string, string> || {}) } });
}

async function hmacHex(key: string, text: string) {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(text));
  return Array.from(new Uint8Array(sig), b => b.toString(16).padStart(2, '0')).join('');
}

// Kashier: sort signatureKeys, "key=urlencoded(value)" joined with "&", HMAC-SHA256 hex.
// Their own code samples differ on how strictly values are encoded, so both forms are tried.
async function signatureOk(data: Record<string, unknown>, header: string | null) {
  if (!header || !API_KEY || !Array.isArray(data.signatureKeys)) return false;
  const keys = (data.signatureKeys as string[]).map(String).sort();
  const value = (k: string) => (data[k] === undefined || data[k] === null ? '' : String(data[k]));
  const loose = (v: string) => encodeURIComponent(v);
  const strict = (v: string) => encodeURIComponent(v).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  const want = header.trim().toLowerCase();
  for (const enc of [loose, strict]) {
    const text = keys.map(k => `${k}=${enc(value(k))}`).join('&');
    if (await hmacHex(API_KEY, text) === want) return true;
  }
  return false;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ------------------------------------------------------------------ Telegram
const h = (s: unknown) => String(s ?? '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]!));
const cairoTime = () => new Intl.DateTimeFormat('ar-EG-u-nu-latn', { timeZone: 'Africa/Cairo', dateStyle: 'medium', timeStyle: 'short' }).format(new Date());

// Never throws and never holds the payment up: a failed message is only logged.
async function telegram(text: string, orderId: string | null) {
  if (!TG_TOKEN || !TG_CHATS.length) return;
  let ok = true;
  const results: string[] = [];
  for (const chat of TG_CHATS) {
    try {
      const r = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: chat, text, parse_mode: 'HTML', disable_web_page_preview: true }),
        signal: AbortSignal.timeout(8000),
      });
      const out = await r.json().catch(() => ({}));
      results.push(`${r.status} ${out.description || ''}`.trim());
      if (!r.ok) ok = false;
    } catch (e) {
      ok = false;
      results.push(String((e as Error).message || e).slice(0, 120));
    }
  }
  await db('payment_events', { method: 'POST', body: JSON.stringify({ order_id: orderId, source: 'telegram', valid: ok, status: ok ? 'sent' : 'failed', payload: { results } }) }).catch(() => {});
}

function saleMessage(o: Record<string, any>, data: Record<string, any>) {
  const card = data.card?.cardInfo || {};
  const method = String(data.method || '').toLowerCase();
  const way = method === 'wallet' ? 'محفظة إلكترونية'
    : method === 'card' ? `كارت ${h(card.cardBrand || '')} ${h(card.maskedCard || '')}`.trim()
    : h(data.method || '-');
  return [
    `${o.mode === 'live' ? '💰' : '🧪'} <b>عملية بيع جديدة${o.mode === 'live' ? '' : ' (وضع تجريبي)'}</b> ✅`,
    '',
    `📘 <b>الكتاب:</b> ${h(o.title)}`,
    `💵 <b>المبلغ:</b> ${h(Number(o.amount).toFixed(2))} ${o.currency === 'EGP' ? 'جنيه' : h(o.currency)}`,
    `💳 <b>طريقة الدفع:</b> ${way}`,
    card.cardHolderName ? `👤 <b>صاحب الكارت:</b> ${h(card.cardHolderName)}` : null,
    `🧾 <b>رقم الطلب:</b> <code>${h(String(o.id).slice(0, 8).toUpperCase())}</code>`,
    data.transactionId ? `🔖 <b>رقم العملية في Kashier:</b> <code>${h(data.transactionId)}</code>` : null,
    `🕒 <b>الوقت:</b> ${h(cairoTime())}`,
    '',
    '✔️ اتأكدنا من توقيع Kashier ومن إن المبلغ مطابق لسعر الكتاب.',
  ].filter(l => l !== null).join('\n');
}

async function orderRow(id: string) {
  const r = await db(`orders?id=eq.${id}&select=id,title,amount,currency,mode`);
  return r.ok ? (await r.json())[0] : null;
}

Deno.serve(async req => {
  if (req.method === 'GET' && new URL(req.url).searchParams.get('ping') === 'telegram') {
    if (!TG_TOKEN || !TG_CHATS.length) return new Response('telegram not configured', { status: 503 });
    // At most one test message every 10 minutes, so the address can't be used to spam.
    const since = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    const recent = await db(`payment_events?source=eq.telegram&status=eq.test&created_at=gte.${since}&select=id&limit=1`);
    if (recent.ok && (await recent.json()).length) return new Response('wait 10 minutes', { status: 429 });
    await db('payment_events', { method: 'POST', body: JSON.stringify({ source: 'telegram', valid: true, status: 'test', payload: {} }) });
    await telegram(`🔔 <b>تجربة إشعارات المتجر</b>\n\nلو الرسالة دي وصلتك، يبقى أي عملية بيع هتوصلك هنا أول ما الدفع يتأكد.\n🕒 ${h(cairoTime())}`, null);
    return new Response('sent');
  }
  if (req.method !== 'POST') return new Response('ok');
  let body: Record<string, unknown> = {};
  try { body = JSON.parse(await req.text()); } catch { return new Response('bad json', { status: 400 }); }
  const data = (body.data || {}) as Record<string, unknown>;
  const event = String(body.event || '');
  const status = String(data.status || '');
  const orderId = UUID.test(String(data.merchantOrderId || '')) ? String(data.merchantOrderId) : null;
  const valid = await signatureOk(data, req.headers.get('x-kashier-signature'));

  await db('payment_events', {
    method: 'POST',
    body: JSON.stringify({ order_id: orderId, source: 'webhook', valid, status: `${event}:${status}`, amount: Number(data.amount) || null, payload: body }),
  });
  if (!valid) return new Response('bad signature', { status: 400 });
  if (!orderId) return new Response('ok');

  if ((event === 'pay' || event === 'capture') && status === 'SUCCESS') {
    const r = await db('rpc/store_mark_paid', {
      method: 'POST',
      body: JSON.stringify({
        p_order: orderId, p_amount: Number(data.amount), p_currency: String(data.currency || ''),
        p_transaction: data.transactionId ? String(data.transactionId) : null,
        p_kashier_order: data.kashierOrderId ? String(data.kashierOrderId) : null,
      }),
    });
    if (!r.ok) return new Response('db error', { status: 500 }); // Kashier tries again later
    const result = await r.json().catch(() => '');
    // The site asks the buyer nothing, so the card holder's name (from Kashier) names the order.
    const holder = String((data.card as any)?.cardInfo?.cardHolderName || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 80);
    if (holder) await db(`orders?id=eq.${orderId}&name=eq.`, { method: 'PATCH', body: JSON.stringify({ name: holder }) });
    // 'paid' comes back once only, at the moment the order turns paid (Kashier's repeats get
    // 'already_paid'), so each sale is announced exactly once.
    if (result === 'paid') {
      const o = await orderRow(orderId);
      if (o) await telegram(saleMessage(o, data as Record<string, any>), orderId);
    } else if (result === 'amount_mismatch') {
      const o = await orderRow(orderId);
      await telegram(`⚠️ <b>دفع بمبلغ مش مطابق</b>\n\nالطلب <code>${h(orderId.slice(0, 8).toUpperCase())}</code> (${h(o?.title || '')})\nسعر الكتاب ${h(o?.amount)} جنيه، واللي اتدفع ${h(data.amount)} ${h(data.currency || '')}.\nالطلب <b>ما اتفتحش</b>. راجع العملية في Kashier.`, orderId);
    }
  } else if ((event === 'refund' || event === 'partial_refund' || event === 'void') && status === 'SUCCESS') {
    // Money went back to the buyer: the download closes.
    await db(`orders?id=eq.${orderId}`, { method: 'PATCH', body: JSON.stringify({ status: 'refunded', updated_at: new Date().toISOString() }) });
  }
  return new Response('ok');
});
