// ISTATNI · WhatsApp webhook (Supabase Edge Function "wa-webhook")
// Receives the user's WhatsApp message "أبغى رمز التحقق لاستطني #REF" and replies with the
// 6-digit code as a normal free-form text message (no paid template).
// Secrets: WHATSAPP_TOKEN, WHATSAPP_PHONE_NUMBER_ID, WA_APP_SECRET (Meta app secret, to check
//          the X-Hub-Signature-256 header), WA_VERIFY_TOKEN (any random text you also type in Meta).
// Optional: WHATSAPP_API_VERSION (default v23.0), OTP_PEPPER (must match the auth function).
import { createClient } from "npm:@supabase/supabase-js@2";

const env = (k: string, d = "") => Deno.env.get(k) ?? d;
const SB_KEY = env("SUPABASE_SERVICE_ROLE_KEY");
const db = createClient(env("SUPABASE_URL"), SB_KEY, { auth: { persistSession: false } });
const PEPPER = env("OTP_PEPPER", SB_KEY);
const OTP_TTL_MIN = 5, MAX_CODE_SENDS = 3;

const enc = new TextEncoder();
async function sha256(s: string) {
  const b = await crypto.subtle.digest("SHA-256", enc.encode(s));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
}
async function validSignature(raw: string, header: string | null) {
  const secret = env("WA_APP_SECRET");
  if (!secret || !header?.startsWith("sha256=")) return false;
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(raw)));
  const hex = [...mac].map((x) => x.toString(16).padStart(2, "0")).join("");
  const got = header.slice(7);
  if (got.length !== hex.length) return false;
  let d = 0; for (let i = 0; i < hex.length; i++) d |= hex.charCodeAt(i) ^ got.charCodeAt(i);
  return d === 0;
}
function randomCode() {
  const a = new Uint32Array(1); let n;
  do { crypto.getRandomValues(a); n = a[0]; } while (n >= 4294000000);
  return String(n % 1000000).padStart(6, "0");
}
async function reply(to: string, body: string) {
  const token = env("WHATSAPP_TOKEN"), pid = env("WHATSAPP_PHONE_NUMBER_ID");
  if (!token || !pid) { console.error("whatsapp not configured"); return false; }
  try {
    const r = await fetch(`https://graph.facebook.com/${env("WHATSAPP_API_VERSION", "v23.0")}/${pid}/messages`, {
      method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ messaging_product: "whatsapp", recipient_type: "individual", to, type: "text", text: { preview_url: false, body } }),
      signal: AbortSignal.timeout(12000),
    });
    if (!r.ok) { console.error("whatsapp reply error", r.status, (await r.text()).slice(0, 400)); return false; }
    return true;
  } catch (e) { console.error("whatsapp reply network", String(e)); return false; }
}
const toLatinDigits = (s: string) => s.replace(/[٠-٩]/g, (d) => String("٠١٢٣٤٥٦٧٨٩".indexOf(d)));

async function handleMessage(from: string, text: string) {
  const m = toLatinDigits(text).toUpperCase().match(/#\s*([A-Z2-9]{5})\b/);
  if (!m) {
    await reply(from, "هلا والله في استطني 🌴\nلطلب رمز التحقق، افتح التطبيق واضغط «إرسال رمز التحقق عبر واتساب»، وأرسل الرسالة الجاهزة مثل ما هي.");
    return;
  }
  const ref = m[1];
  const { data: r } = await db.from("otp_codes").select("*").eq("ref", ref).is("consumed_at", null).maybeSingle();
  if (!r || new Date(r.expires_at).getTime() < Date.now() && !r.code_sent_at) {
    await reply(from, "انتهت صلاحية الطلب أو ما لقيناه. ارجع للتطبيق واطلب رمز جديد.");
    return;
  }
  if (r.phone !== from) {
    await reply(from, "الرقم اللي أرسلت منه غير الرقم اللي كتبته في التطبيق. أرسل الرسالة من نفس الرقم، أو عدّل الرقم في التطبيق.");
    return;
  }
  if (r.code_sends >= MAX_CODE_SENDS) {
    await reply(from, "طلبت رموز كثيرة لهذا الطلب. ارجع للتطبيق وابدأ من جديد.");
    return;
  }
  const code = randomCode();
  await db.from("otp_codes").update({
    code_hash: await sha256(`${PEPPER}:${from}:${code}`), attempts: 0, code_sends: r.code_sends + 1,
    code_sent_at: new Date().toISOString(), expires_at: new Date(Date.now() + OTP_TTL_MIN * 60e3).toISOString(),
  }).eq("id", r.id);
  const ok = await reply(from, `رمز التحقق في استطني: ${code}\n\nصالح لمدة ${OTP_TTL_MIN} دقائق. لا تشاركه مع أي أحد، وفريق استطني ما يطلبه منك أبداً.`);
  if (!ok) await db.from("otp_codes").update({ code_hash: null, code_sent_at: null }).eq("id", r.id);
}

Deno.serve(async (req) => {
  const url = new URL(req.url);
  if (req.method === "GET") { // Meta webhook verification
    const vt = env("WA_VERIFY_TOKEN");
    if (vt && url.searchParams.get("hub.mode") === "subscribe" && url.searchParams.get("hub.verify_token") === vt)
      return new Response(url.searchParams.get("hub.challenge") ?? "", { status: 200 });
    return new Response("forbidden", { status: 403 });
  }
  if (req.method !== "POST") return new Response("method not allowed", { status: 405 });
  const raw = await req.text();
  if (!(await validSignature(raw, req.headers.get("x-hub-signature-256")))) {
    console.error("bad signature"); return new Response("bad signature", { status: 401 });
  }
  let body: any = {};
  try { body = JSON.parse(raw); } catch { return new Response("ok"); }
  const jobs: Promise<void>[] = [];
  for (const entry of body.entry ?? []) for (const ch of entry.changes ?? []) {
    for (const msg of ch.value?.messages ?? []) {
      const from = String(msg.from ?? "").replace(/\D/g, "");
      const text = msg.type === "text" ? String(msg.text?.body ?? "") : msg.type === "button" ? String(msg.button?.text ?? "") : "";
      if (from) jobs.push(handleMessage(from, text).catch((e) => console.error("handle", String(e))));
    }
  }
  await Promise.all(jobs);
  return new Response("ok", { status: 200 });
});
