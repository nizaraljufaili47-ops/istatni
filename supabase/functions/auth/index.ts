// ISTATNI · WhatsApp OTP registration & login (Supabase Edge Function)
// Secrets needed (Supabase → Edge Functions → Secrets):
//   WHATSAPP_TOKEN            permanent System User access token (Meta)
//   WHATSAPP_PHONE_NUMBER_ID  phone-number ID of +968 9633 4545 in WhatsApp Manager
//   WHATSAPP_TEMPLATE_NAME    approved AUTHENTICATION template with a copy-code button
// Optional: WHATSAPP_TEMPLATE_LANG (default "ar"), WHATSAPP_API_VERSION (default "v23.0"),
//           ALLOWED_ORIGINS (comma list), OTP_PEPPER (defaults to the service-role key)
import { createClient } from "npm:@supabase/supabase-js@2";

const OTP_TTL_MIN = 5;          // code expires after 5 minutes
const RESEND_COOLDOWN_S = 60;   // wait between two codes for the same number
const MAX_SENDS_PHONE_H = 5;    // codes per number per hour
const MAX_SENDS_IP_H = 15;      // codes per IP per hour
const MAX_ATTEMPTS = 5;         // wrong tries per code
const SESSION_DAYS = 30;

const env = (k: string, d = "") => Deno.env.get(k) ?? d;
const SB_URL = env("SUPABASE_URL");
const SB_KEY = env("SUPABASE_SERVICE_ROLE_KEY");
const db = createClient(SB_URL, SB_KEY, { auth: { persistSession: false } });
const PEPPER = env("OTP_PEPPER", SB_KEY);
const ORIGINS = env("ALLOWED_ORIGINS", "https://nizaraljufaili47-ops.github.io,http://localhost:8080,http://127.0.0.1:8080")
  .split(",").map((s) => s.trim()).filter(Boolean);

function cors(req: Request) {
  const o = req.headers.get("origin") ?? "";
  return {
    "Access-Control-Allow-Origin": ORIGINS.includes(o) ? o : ORIGINS[0],
    "Access-Control-Allow-Headers": "authorization, content-type, apikey, x-client-info",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  };
}
const json = (req: Request, status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors(req), "Content-Type": "application/json; charset=utf-8" } });
const fail = (req: Request, status: number, error: string, message: string, extra: Record<string, unknown> = {}) =>
  json(req, status, { ok: false, error, message, ...extra });

async function sha256(s: string) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
}
const codeHash = (phone: string, code: string) => sha256(`${PEPPER}:${phone}:${code}`);
function randomCode() {
  const a = new Uint32Array(1);
  let n;
  do { crypto.getRandomValues(a); n = a[0]; } while (n >= 4294000000); // avoid modulo bias
  return String(n % 1000000).padStart(6, "0");
}
function randomToken() {
  const a = new Uint8Array(32); crypto.getRandomValues(a);
  return btoa(String.fromCharCode(...a)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function normPhone(cc: unknown, num: unknown) {
  const c = String(cc ?? "").replace(/\D/g, ""), n = String(num ?? "").replace(/\D/g, "").replace(/^0+/, "");
  if (!/^[1-9]\d{0,3}$/.test(c)) return null;
  const full = c + n;
  if (!/^[1-9]\d{7,14}$/.test(full)) return null;
  if (c === "968" && !/^[79]\d{7}$/.test(n)) return null; // Omani mobile: 8 digits starting with 7 or 9
  return full;
}
const ipOf = (req: Request) => (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim() || "unknown";

async function sendWhatsApp(to: string, code: string) {
  const token = env("WHATSAPP_TOKEN"), pid = env("WHATSAPP_PHONE_NUMBER_ID"), tpl = env("WHATSAPP_TEMPLATE_NAME");
  if (!token || !pid || !tpl) return { ok: false, kind: "not_configured" };
  const ver = env("WHATSAPP_API_VERSION", "v23.0"), lang = env("WHATSAPP_TEMPLATE_LANG", "ar");
  let r: Response;
  try {
    r = await fetch(`https://graph.facebook.com/${ver}/${pid}/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        messaging_product: "whatsapp", recipient_type: "individual", to, type: "template",
        template: {
          name: tpl, language: { code: lang },
          components: [
            { type: "body", parameters: [{ type: "text", text: code }] },
            { type: "button", sub_type: "url", index: "0", parameters: [{ type: "text", text: code }] },
          ],
        },
      }),
      signal: AbortSignal.timeout(12000),
    });
  } catch (e) {
    console.error("whatsapp network", String(e));
    return { ok: false, kind: "network" };
  }
  const body = await r.json().catch(() => ({}));
  if (!r.ok) {
    const err = (body as any)?.error ?? {};
    console.error("whatsapp error", r.status, JSON.stringify(err));
    const c = Number(err.code);
    if (c === 190 || c === 10 || c === 200 || r.status === 401) return { ok: false, kind: "auth" };
    if (c === 132001 || c === 132000 || c === 132012 || c === 132015 || c === 132016) return { ok: false, kind: "template" };
    if (c === 131026 || c === 131009 || c === 100) return { ok: false, kind: "recipient" };
    if (c === 130429 || c === 131048 || c === 131056 || c === 80007) return { ok: false, kind: "throttled" };
    return { ok: false, kind: "unknown" };
  }
  return { ok: true, id: (body as any)?.messages?.[0]?.id ?? null };
}

const WA_MSG: Record<string, [number, string]> = {
  not_configured: [503, "خدمة الواتساب ما اكتمل ربطها بعد. حاول لاحقاً."],
  network: [502, "ما قدرنا نوصل لواتساب الحين. تأكد من الاتصال وحاول مرة ثانية."],
  auth: [503, "فيه مشكلة في ربط حساب واتساب للأعمال. نحن نشتغل عليها، حاول لاحقاً."],
  template: [503, "رسالة التحقق ما اعتمدت بعد من واتساب. حاول لاحقاً."],
  recipient: [400, "ما قدرنا نرسل للرقم هذا. تأكد إن الرقم صحيح وعليه واتساب."],
  throttled: [429, "فيه ضغط على الإرسال الحين. انتظر دقيقة وحاول مرة ثانية."],
  unknown: [502, "صار خطأ أثناء إرسال الرمز. حاول مرة ثانية."],
};

async function handleSend(req: Request, b: any) {
  const phone = normPhone(b.cc ?? "968", b.phone);
  if (!phone) return fail(req, 400, "bad_phone", "رقم الهاتف غير صحيح. اكتب الرقم بدون صفر في البداية، مثل 9XXXXXXX.");
  const name = String(b.name ?? "").replace(/\s+/g, " ").trim();
  const role = ["buyer", "owner", "driver"].includes(b.role) ? b.role : "buyer";
  const { data: existing } = await db.from("app_users").select("id, full_name").eq("phone", phone).maybeSingle();
  if (!existing && (name.length < 2 || name.length > 80)) return fail(req, 400, "bad_name", "اكتب اسمك الكامل (حرفين على الأقل).");

  const ip = ipOf(req), hourAgo = new Date(Date.now() - 3600e3).toISOString();
  const { data: recent } = await db.from("otp_codes").select("created_at").eq("phone", phone).gte("created_at", hourAgo).order("created_at", { ascending: false });
  if (recent && recent.length) {
    const wait = RESEND_COOLDOWN_S - Math.floor((Date.now() - new Date(recent[0].created_at).getTime()) / 1000);
    if (wait > 0) return fail(req, 429, "cooldown", `انتظر ${wait} ثانية قبل ما تطلب رمز جديد.`, { retry_after: wait });
    if (recent.length >= MAX_SENDS_PHONE_H) return fail(req, 429, "too_many", "طلبت رموز كثيرة لهذا الرقم. حاول بعد ساعة.", { retry_after: 3600 });
  }
  const { count: ipCount } = await db.from("otp_codes").select("id", { count: "exact", head: true }).eq("ip", ip).gte("created_at", hourAgo);
  if ((ipCount ?? 0) >= MAX_SENDS_IP_H) return fail(req, 429, "too_many_ip", "طلبات كثيرة من نفس الجهاز. حاول بعد ساعة.", { retry_after: 3600 });

  const code = randomCode();
  const { data: row, error } = await db.from("otp_codes").insert({
    phone, code_hash: await codeHash(phone, code), full_name: existing ? existing.full_name : name, role, ip,
    expires_at: new Date(Date.now() + OTP_TTL_MIN * 60e3).toISOString(),
  }).select("id").single();
  if (error) { console.error("otp insert", error.message); return fail(req, 500, "server", "صار خطأ في الخادم. حاول مرة ثانية."); }

  const wa = await sendWhatsApp(phone, code);
  if (!wa.ok) {
    await db.from("otp_codes").delete().eq("id", row.id); // a failed send must not block the user
    const [st, msg] = WA_MSG[wa.kind as string] ?? WA_MSG.unknown;
    return fail(req, st, "whatsapp_" + wa.kind, msg);
  }
  return json(req, 200, {
    ok: true, phone_masked: "+" + phone.slice(0, 3) + " " + "•".repeat(Math.max(0, phone.length - 7)) + " " + phone.slice(-4),
    existing: !!existing, expires_in: OTP_TTL_MIN * 60, resend_in: RESEND_COOLDOWN_S,
  });
}

async function handleVerify(req: Request, b: any) {
  const phone = normPhone(b.cc ?? "968", b.phone);
  const code = String(b.code ?? "").replace(/\D/g, "");
  if (!phone) return fail(req, 400, "bad_phone", "رقم الهاتف غير صحيح.");
  if (code.length !== 6) return fail(req, 400, "bad_code", "اكتب الرمز كامل (6 أرقام).");
  const { data: otp } = await db.from("otp_codes").select("*").eq("phone", phone).is("consumed_at", null)
    .order("created_at", { ascending: false }).limit(1).maybeSingle();
  if (!otp) return fail(req, 400, "no_code", "ما فيه رمز فعّال لهذا الرقم. اطلب رمز جديد.");
  if (new Date(otp.expires_at).getTime() < Date.now()) return fail(req, 400, "expired", "انتهت صلاحية الرمز (5 دقائق). اطلب رمز جديد.");
  if (otp.attempts >= MAX_ATTEMPTS) return fail(req, 429, "locked", "تجاوزت عدد المحاولات. اطلب رمز جديد.");

  const good = (await codeHash(phone, code)) === otp.code_hash;
  if (!good) {
    const left = MAX_ATTEMPTS - (otp.attempts + 1);
    await db.from("otp_codes").update({ attempts: otp.attempts + 1, ...(left <= 0 ? { consumed_at: new Date().toISOString() } : {}) }).eq("id", otp.id);
    return fail(req, 400, left <= 0 ? "locked" : "wrong_code", left <= 0 ? "تجاوزت عدد المحاولات. اطلب رمز جديد." : `الرمز غير صحيح. باقي لك ${left} ${left === 1 ? "محاولة" : "محاولات"}.`, { attempts_left: Math.max(0, left) });
  }
  // consume atomically: only one request can use the code
  const { data: used } = await db.from("otp_codes").update({ consumed_at: new Date().toISOString() }).eq("id", otp.id).is("consumed_at", null).select("id");
  if (!used || !used.length) return fail(req, 400, "no_code", "استُخدم هذا الرمز من قبل. اطلب رمز جديد.");

  let { data: user } = await db.from("app_users").select("*").eq("phone", phone).maybeSingle();
  let isNew = false;
  if (!user) {
    const ins = await db.from("app_users").insert({ phone, full_name: otp.full_name, role: otp.role ?? "buyer" }).select("*").single();
    if (ins.error) {
      const again = await db.from("app_users").select("*").eq("phone", phone).maybeSingle(); // unique phone: a parallel sign-up won
      if (!again.data) { console.error("user insert", ins.error.message); return fail(req, 500, "server", "صار خطأ في الخادم. حاول مرة ثانية."); }
      user = again.data;
    } else { user = ins.data; isNew = true; }
  }
  await db.from("app_users").update({ last_login_at: new Date().toISOString() }).eq("id", user.id);
  const token = randomToken();
  await db.from("user_sessions").insert({
    user_id: user.id, token_hash: await sha256(token), user_agent: (req.headers.get("user-agent") ?? "").slice(0, 200),
    expires_at: new Date(Date.now() + SESSION_DAYS * 86400e3).toISOString(),
  });
  return json(req, 200, { ok: true, token, is_new: isNew, user: { name: user.full_name, phone: "+" + user.phone, role: user.role } });
}

async function sessionUser(req: Request) {
  const t = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (t.length < 30) return null;
  const { data: s } = await db.from("user_sessions").select("id, expires_at, app_users(full_name, phone, role)").eq("token_hash", await sha256(t)).maybeSingle();
  if (!s || new Date(s.expires_at).getTime() < Date.now()) return null;
  return s as any;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors(req) });
  if (req.method !== "POST") return fail(req, 405, "method", "Method not allowed");
  let b: any = {};
  try { b = await req.json(); } catch { return fail(req, 400, "bad_json", "طلب غير صالح."); }
  try {
    switch (b.action) {
      case "send": return await handleSend(req, b);
      case "verify": return await handleVerify(req, b);
      case "me": {
        const s = await sessionUser(req);
        if (!s) return fail(req, 401, "no_session", "انتهت الجلسة. سجّل دخولك مرة ثانية.");
        const u = s.app_users;
        return json(req, 200, { ok: true, user: { name: u.full_name, phone: "+" + u.phone, role: u.role } });
      }
      case "logout": {
        const t = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
        if (t) await db.from("user_sessions").delete().eq("token_hash", await sha256(t));
        return json(req, 200, { ok: true });
      }
      default: return fail(req, 400, "bad_action", "طلب غير معروف.");
    }
  } catch (e) {
    console.error("auth error", String(e));
    return fail(req, 500, "server", "صار خطأ في الخادم. حاول مرة ثانية.");
  }
});
