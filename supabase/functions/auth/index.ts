// ISTATNI · registration & login with a WhatsApp code (Supabase Edge Function "auth")
// Free flow, no paid template: the user sends a normal WhatsApp message to the business
// number; the "wa-webhook" function receives it and replies with the 6-digit code as a
// normal text message inside the customer-service window. This function creates the
// request, checks the code and manages sessions. It never sends WhatsApp messages itself.
// Manual mode: the admin page (admin.html) lists requests and generates the code, which the
// admin sends from the business WhatsApp by hand. Works without any Meta setup.
// Email mode (default): the code is emailed through Brevo's HTTP API (free plan). The Brevo key,
// sender address and sender name live in the locked table admin_settings (set from admin.html).
// Optional secrets: ALLOWED_ORIGINS (comma list), OTP_PEPPER (defaults to the service-role key),
//                   BUSINESS_WA_NUMBER (default 96896334545)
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


// ---------- owner notifications (WhatsApp via CallMeBot / ntfy), handled by the "notify" function ----------
async function notifyEvent(event: string, record: Record<string, unknown>) {
  const run = (async () => {
    try {
      const { data } = await db.from("admin_settings").select("value").eq("key", "notify_secret").maybeSingle();
      if (!data) return null;
      const r = await fetch(`${SB_URL}/functions/v1/notify`, {
        method: "POST", headers: { "Content-Type": "application/json", "x-notify-secret": data.value },
        body: JSON.stringify({ event, record }), signal: AbortSignal.timeout(20000),
      });
      return await r.json().catch(() => null);
    } catch (e) { console.error("notify", String(e)); return null; }
  })();
  const rt = (globalThis as any).EdgeRuntime;
  if (rt?.waitUntil) { rt.waitUntil(run); return null; }
  return await run;
}

// ---------- email (Brevo transactional API over HTTPS; SMTP ports are often blocked on edge runtimes) ----------
const BREVO_URL = env("BREVO_URL", "https://api.brevo.com/v3/smtp/email");
function normEmail(v: unknown) {
  const e = String(v ?? "").trim().toLowerCase();
  return e.length <= 120 && /^[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/.test(e) ? e : null;
}
function maskEmail(e: string) {
  const [u, d] = e.split("@");
  return (u.length <= 2 ? u[0] + "•" : u.slice(0, 2) + "•".repeat(Math.min(6, u.length - 2))) + "@" + d;
}
async function emailSettings() {
  const { data } = await db.from("admin_settings").select("key, value").in("key", ["email_brevo_key", "email_from", "email_from_name"]);
  const m = Object.fromEntries((data ?? []).map((r: any) => [r.key, r.value])) as Record<string, string>;
  return { key: m.email_brevo_key ?? "", from: m.email_from ?? "", name: m.email_from_name || "استطني" };
}
const escHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
function codeEmail(name: string, code: string) {
  const html = `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0;background:#F4F1EA;font-family:Tahoma,Arial,sans-serif">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#F4F1EA;padding:28px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:460px;background:#ffffff;border-radius:14px;padding:28px 24px;text-align:right">
<tr><td style="font-size:20px;font-weight:bold;color:#1F3A5F;padding-bottom:6px">استطني</td></tr>
<tr><td style="font-size:15px;color:#2B2B2B;line-height:1.8;padding-bottom:16px">مرحباً ${escHtml(name || "")}،<br>هذا رمز التحقق لحسابك في استطني:</td></tr>
<tr><td align="center" style="padding:6px 0 18px"><div dir="ltr" style="display:inline-block;font-size:34px;font-weight:bold;letter-spacing:8px;color:#1F3A5F;background:#EEF3EA;border-radius:10px;padding:12px 20px">${code}</div></td></tr>
<tr><td style="font-size:14px;color:#555;line-height:1.8">الرمز صالح لمدة ${OTP_TTL_MIN} دقائق. لا تشاركه مع أي أحد، حتى لو قال إنه من استطني.</td></tr>
<tr><td style="font-size:12px;color:#888;line-height:1.7;padding-top:18px;border-top:1px solid #eee">إذا ما طلبت هذا الرمز، تجاهل الرسالة وما بيصير شي لحسابك.</td></tr>
</table></td></tr></table></body></html>`;
  const text = `رمز التحقق في استطني: ${code}\nصالح لمدة ${OTP_TTL_MIN} دقائق. لا تشاركه مع أي أحد.`;
  return { subject: `رمز التحقق في استطني: ${code}`, html, text };
}
async function sendEmail(s: { key: string; from: string; name: string }, to: string, toName: string, m: { subject: string; html: string; text: string }) {
  try {
    const r = await fetch(BREVO_URL, {
      method: "POST", headers: { "api-key": s.key, "Content-Type": "application/json", accept: "application/json" },
      body: JSON.stringify({ sender: { name: s.name, email: s.from }, to: [{ email: to, ...(toName ? { name: toName } : {}) }], subject: m.subject, htmlContent: m.html, textContent: m.text }),
      signal: AbortSignal.timeout(15000),
    });
    if (r.ok) return { ok: true as const };
    const t = (await r.text()).slice(0, 300);
    console.error("brevo", r.status, t);
    return { ok: false as const, status: r.status, detail: t };
  } catch (e) { console.error("brevo network", String(e)); return { ok: false as const, status: 0, detail: "network" }; }
}

const BUSINESS_WA = env("BUSINESS_WA_NUMBER", "96896334545");
const REQ_TTL_MIN = 15; // time to send the WhatsApp message
function randomRef() {
  const A = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789", a = new Uint8Array(5); crypto.getRandomValues(a);
  return [...a].map((x) => A[x % A.length]).join("");
}

async function handleSend(req: Request, b: any) {
  const phone = normPhone(b.cc ?? "968", b.phone);
  if (!phone) return fail(req, 400, "bad_phone", "رقم الهاتف غير صحيح. اكتب الرقم بدون صفر في البداية، مثل 9XXXXXXX.");
  const name = String(b.name ?? "").replace(/\s+/g, " ").trim();
  const role = ["buyer", "owner", "driver"].includes(b.role) ? b.role : "buyer";
  const emailIn = b.email ? normEmail(b.email) : null;
  if (b.email && !emailIn) return fail(req, 400, "bad_email", "الإيميل غير صحيح. مثال: name@gmail.com");
  const { data: existing } = await db.from("app_users").select("id, full_name, email").eq("phone", phone).maybeSingle();
  if (!existing && (name.length < 2 || name.length > 80)) return fail(req, 400, "bad_name", "اكتب اسمك الكامل (حرفين على الأقل).");
  // an existing account always gets the code at the email it registered with
  const target: string | null = existing?.email ?? emailIn;
  if (!target) return fail(req, 400, "bad_email", "اكتب إيميلك عشان نرسل لك رمز التحقق.");
  if (!existing?.email) {
    const { data: taken } = await db.from("app_users").select("id").ilike("email", target).neq("phone", phone).limit(1);
    if (taken && taken.length) return fail(req, 409, "email_taken", "هذا الإيميل مسجّل برقم ثاني. استخدم إيميل ثاني، أو سجّل دخول بالرقم المرتبط فيه.");
  }

  const ip = ipOf(req), hourAgo = new Date(Date.now() - 3600e3).toISOString();
  const { data: recent } = await db.from("otp_codes").select("created_at").eq("phone", phone).gte("created_at", hourAgo).order("created_at", { ascending: false });
  if (recent && recent.length) {
    const wait = RESEND_COOLDOWN_S - Math.floor((Date.now() - new Date(recent[0].created_at).getTime()) / 1000);
    if (wait > 0) return fail(req, 429, "cooldown", `انتظر ${wait} ثانية قبل ما تطلب رمز جديد.`, { retry_after: wait });
    if (recent.length >= MAX_SENDS_PHONE_H) return fail(req, 429, "too_many", "طلبت رموز كثيرة لهذا الرقم. حاول بعد ساعة.", { retry_after: 3600 });
  }
  const { count: mailCount } = await db.from("otp_codes").select("id", { count: "exact", head: true }).ilike("email", target).gte("created_at", hourAgo);
  if ((mailCount ?? 0) >= MAX_SENDS_PHONE_H) return fail(req, 429, "too_many", "طلبت رموز كثيرة لهذا الإيميل. حاول بعد ساعة.", { retry_after: 3600 });
  const { count: ipCount } = await db.from("otp_codes").select("id", { count: "exact", head: true }).eq("ip", ip).gte("created_at", hourAgo);
  if ((ipCount ?? 0) >= MAX_SENDS_IP_H) return fail(req, 429, "too_many_ip", "طلبات كثيرة من نفس الجهاز. حاول بعد ساعة.", { retry_after: 3600 });

  const es = await emailSettings();
  if (!es.key || !es.from) return fail(req, 503, "email_off", "إرسال الرموز على الإيميل متوقف مؤقتاً. حاول بعد شوي.");

  const ref = randomRef(), code = randomCode(), now = new Date();
  const fullName = existing ? existing.full_name : name;
  const { data: row, error } = await db.from("otp_codes").insert({
    phone, ref, email: target, code_hash: await codeHash(phone, code), full_name: fullName, role, ip,
    code_sent_at: now.toISOString(), code_sends: 1, expires_at: new Date(now.getTime() + OTP_TTL_MIN * 60e3).toISOString(),
  }).select("id").single();
  if (error || !row) { console.error("otp insert", error?.message); return fail(req, 500, "server", "صار خطأ في الخادم. حاول مرة ثانية."); }
  const sent = await sendEmail(es, target, fullName, codeEmail(fullName, code));
  if (!sent.ok) {
    await db.from("otp_codes").update({ consumed_at: new Date().toISOString(), code_hash: null }).eq("id", row.id);
    return fail(req, 502, "email_failed", "ما قدرنا نرسل الإيميل الحين. تأكد من الإيميل وحاول مرة ثانية.");
  }
  notifyEvent("otp_request", { ref, phone, name: fullName, role, email: target });
  return json(req, 200, {
    ok: true, channel: "email", ref, email_masked: maskEmail(target), existing: !!existing,
    other_email: !!(existing?.email && emailIn && existing.email.toLowerCase() !== emailIn),
    phone_masked: "+" + phone.slice(0, 3) + " " + "•".repeat(Math.max(0, phone.length - 7)) + " " + phone.slice(-4),
    code_expires_in: OTP_TTL_MIN * 60, request_expires_in: OTP_TTL_MIN * 60, resend_in: RESEND_COOLDOWN_S,
  });
}

async function handleStatus(req: Request, b: any) {
  const phone = normPhone(b.cc ?? "968", b.phone), ref = String(b.ref ?? "").toUpperCase();
  if (!phone || !/^[A-Z2-9]{5}$/.test(ref)) return fail(req, 400, "bad_request", "طلب غير صالح.");
  const { data: r } = await db.from("otp_codes").select("code_sent_at, expires_at, code_sends").eq("phone", phone).eq("ref", ref).maybeSingle();
  if (!r) return fail(req, 404, "no_request", "ما لقينا الطلب. ابدأ من جديد.");
  return json(req, 200, { ok: true, code_sent: !!r.code_sent_at, sends: r.code_sends,
    expires_in: Math.max(0, Math.floor((new Date(r.expires_at).getTime() - Date.now()) / 1000)) });
}

async function handleVerify(req: Request, b: any) {
  const phone = normPhone(b.cc ?? "968", b.phone);
  const code = String(b.code ?? "").replace(/\D/g, "");
  if (!phone) return fail(req, 400, "bad_phone", "رقم الهاتف غير صحيح.");
  if (code.length !== 6) return fail(req, 400, "bad_code", "اكتب الرمز كامل (6 أرقام).");
  const { data: otp } = await db.from("otp_codes").select("*").eq("phone", phone).is("consumed_at", null)
    .not("code_hash", "is", null).order("code_sent_at", { ascending: false }).limit(1).maybeSingle();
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
    const ins = await db.from("app_users").insert({ phone, full_name: otp.full_name, role: otp.role ?? "buyer", ...(otp.email ? { email: otp.email } : {}) }).select("*").single();
    if (ins.error) {
      const again = await db.from("app_users").select("*").eq("phone", phone).maybeSingle(); // unique phone: a parallel sign-up won
      if (!again.data) { console.error("user insert", ins.error.message); return fail(req, 500, "server", "صار خطأ في الخادم. حاول مرة ثانية."); }
      user = again.data;
    } else { user = ins.data; isNew = true; }
  }
  await db.from("app_users").update({ last_login_at: new Date().toISOString() }).eq("id", user.id);
  if (!user.email && otp.email) { const up = await db.from("app_users").update({ email: otp.email }).eq("id", user.id); if (!up.error) user.email = otp.email; }
  const token = randomToken();
  await db.from("user_sessions").insert({
    user_id: user.id, token_hash: await sha256(token), user_agent: (req.headers.get("user-agent") ?? "").slice(0, 200),
    expires_at: new Date(Date.now() + SESSION_DAYS * 86400e3).toISOString(),
  });
  notifyEvent(isNew ? "signup" : "login", { name: user.full_name, phone: user.phone, role: user.role, email: user.email });
  return json(req, 200, { ok: true, token, is_new: isNew, user: { name: user.full_name, phone: "+" + user.phone, role: user.role, email: user.email ?? null } });
}


// ---------- manual mode: the admin generates the code and sends it from the business WhatsApp ----------
const MAX_ADMIN_FAILS_IP_H = 10, MAX_CODE_SENDS = 3;
async function adminOk(req: Request, pw: unknown) {
  const ip = ipOf(req), hourAgo = new Date(Date.now() - 3600e3).toISOString();
  const { count } = await db.from("admin_logins").select("id", { count: "exact", head: true }).eq("ip", ip).eq("ok", false).gte("created_at", hourAgo);
  if ((count ?? 0) >= MAX_ADMIN_FAILS_IP_H) return "locked";
  const { data } = await db.from("admin_settings").select("value").eq("key", "admin_password_sha256").maybeSingle();
  const good = !!data && typeof pw === "string" && pw.length >= 8 && (await sha256("istatni-admin:" + pw)) === data.value;
  if (!good) { await db.from("admin_logins").insert({ ip, ok: false }); return "bad"; }
  return "ok";
}
async function handleAdmin(req: Request, b: any) {
  const a = await adminOk(req, b.password);
  if (a === "locked") return fail(req, 429, "admin_locked", "محاولات خاطئة كثيرة. حاول بعد ساعة.");
  if (a !== "ok") return fail(req, 401, "admin_bad", "كلمة السر غير صحيحة.");
  if (b.action === "admin_list") {
    const since = new Date(Date.now() - 24 * 3600e3).toISOString();
    const { data } = await db.from("otp_codes").select("id, ref, phone, email, full_name, role, created_at, expires_at, code_sent_at, code_sends, consumed_at, attempts, code_hash")
      .not("ref", "is", null).gte("created_at", since).order("created_at", { ascending: false }).limit(50);
    const now = Date.now();
    return json(req, 200, { ok: true, items: (data ?? []).map((r: any) => ({
      ref: r.ref, phone: "+" + r.phone, wa: r.phone, email: r.email ?? "", name: r.full_name, role: r.role, created_at: r.created_at,
      code_sent: !!r.code_sent_at, sends: r.code_sends, verified: !!r.consumed_at && !!r.code_hash && r.attempts < 5,
      state: r.consumed_at ? (!r.code_hash ? "failed" : r.attempts >= 5 ? "locked" : "done") : new Date(r.expires_at).getTime() < now ? "expired" : r.code_sent_at ? "sent" : "waiting",
    })) });
  }
  if (b.action === "admin_code") {
    const ref = String(b.ref ?? "").toUpperCase();
    const { data: r } = await db.from("otp_codes").select("*").eq("ref", ref).is("consumed_at", null).maybeSingle();
    if (!r) return fail(req, 404, "no_request", "الطلب غير موجود أو استُخدم.");
    if (!r.code_sent_at && new Date(r.expires_at).getTime() < Date.now()) return fail(req, 400, "expired", "انتهت مدة الطلب. خلّ المستخدم يطلب من جديد.");
    if (r.code_sends >= MAX_CODE_SENDS) return fail(req, 429, "too_many", "طلع لهذا الطلب 3 رموز. خلّ المستخدم يبدأ من جديد.");
    const code = randomCode();
    await db.from("otp_codes").update({
      code_hash: await codeHash(r.phone, code), attempts: 0, code_sends: r.code_sends + 1,
      code_sent_at: new Date().toISOString(), expires_at: new Date(Date.now() + OTP_TTL_MIN * 60e3).toISOString(),
    }).eq("id", r.id);
    const text = `رمز التحقق في استطني: ${code}\n\nصالح لمدة ${OTP_TTL_MIN} دقائق. لا تشاركه مع أي أحد.`;
    return json(req, 200, { ok: true, code, phone: "+" + r.phone, wa_link: `https://wa.me/${r.phone}?text=${encodeURIComponent(text)}`, expires_in: OTP_TTL_MIN * 60 });
  }
  if (b.action === "admin_email_get") {
    const es = await emailSettings();
    return json(req, 200, { ok: true, from: es.from, from_name: es.name, has_key: !!es.key });
  }
  if (b.action === "admin_email_save") {
    const from = String(b.from ?? "").trim().toLowerCase(), fname = String(b.from_name ?? "").replace(/\s+/g, " ").trim().slice(0, 60), key = String(b.key ?? "").trim();
    if (!normEmail(from)) return fail(req, 400, "bad_email", "اكتب إيميل المرسل صح، نفس اللي وثّقته في Brevo.");
    if (key && !/^[A-Za-z0-9_-]{20,200}$/.test(key)) return fail(req, 400, "bad_key", "مفتاح Brevo غير صحيح. انسخه كامل (يبدأ غالباً بـ xkeysib-).");
    const rows = [{ key: "email_from", value: from }, { key: "email_from_name", value: fname || "استطني" }];
    if (key) rows.push({ key: "email_brevo_key", value: key });
    for (const r of rows) await db.from("admin_settings").upsert({ ...r, updated_at: new Date().toISOString() });
    return json(req, 200, { ok: true });
  }
  if (b.action === "admin_email_test") {
    const es = await emailSettings();
    if (!es.key || !es.from) return fail(req, 400, "email_off", "احفظ مفتاح Brevo وإيميل المرسل أول.");
    const to = b.to ? normEmail(b.to) : es.from;
    if (!to) return fail(req, 400, "bad_email", "إيميل التجربة غير صحيح.");
    const m = codeEmail("فريق استطني", "123456");
    const r = await sendEmail(es, to, "", { ...m, subject: "تجربة: إيميلات استطني شغّالة ✅" });
    if (!r.ok) return fail(req, 502, "email_failed", r.status === 401 ? "Brevo رفض المفتاح. تأكد إنك نسخته صح." : r.status === 400 ? "Brevo رفض الإرسال. غالباً إيميل المرسل مو موثّق في Brevo. التفاصيل: " + (r.detail || "") : "ما قدرنا نرسل. " + (r.detail || ""));
    return json(req, 200, { ok: true, to });
  }
  if (b.action === "admin_notify_get") {
    const { data } = await db.from("admin_settings").select("key, value").in("key", ["notify_wa_phone", "notify_wa_apikey", "notify_ntfy_topic"]);
    const m = Object.fromEntries((data ?? []).map((r: any) => [r.key, r.value]));
    return json(req, 200, { ok: true, wa_phone: m.notify_wa_phone ?? "", has_apikey: !!m.notify_wa_apikey, ntfy_topic: m.notify_ntfy_topic ?? "" });
  }
  if (b.action === "admin_notify_save") {
    const phone = String(b.wa_phone ?? "").replace(/\D/g, ""), key = String(b.wa_apikey ?? "").trim(), topic = String(b.ntfy_topic ?? "").trim();
    if (phone && !/^[1-9]\d{7,14}$/.test(phone)) return fail(req, 400, "bad_phone", "اكتب رقمك مع رمز الدولة، مثل 96896334545.");
    if (topic && !/^[A-Za-z0-9_-]{8,64}$/.test(topic)) return fail(req, 400, "bad_topic", "اسم قناة ntfy لازم 8 أحرف أو أكثر، إنجليزي وأرقام بس.");
    if (key && !/^[A-Za-z0-9]{4,40}$/.test(key)) return fail(req, 400, "bad_key", "مفتاح CallMeBot غير صحيح.");
    const rows = [{ key: "notify_wa_phone", value: phone }, { key: "notify_ntfy_topic", value: topic }];
    if (key) rows.push({ key: "notify_wa_apikey", value: key });
    for (const r of rows) await db.from("admin_settings").upsert({ ...r, updated_at: new Date().toISOString() });
    return json(req, 200, { ok: true });
  }
  if (b.action === "admin_notify_test") {
    const { data } = await db.from("admin_settings").select("value").eq("key", "notify_secret").maybeSingle();
    if (!data) return fail(req, 500, "server", "الإشعارات غير مفعّلة في الخادم.");
    try {
      const res = await fetch(`${SB_URL}/functions/v1/notify`, { method: "POST", headers: { "Content-Type": "application/json", "x-notify-secret": data.value }, body: JSON.stringify({ event: "test", record: {} }), signal: AbortSignal.timeout(20000) });
      const j = await res.json().catch(() => ({}));
      return json(req, 200, { ok: true, result: j });
    } catch (e) { return fail(req, 502, "notify_down", "ما قدرنا نوصل لخدمة الإشعارات."); }
  }
  return fail(req, 400, "bad_action", "طلب غير معروف.");
}

async function sessionUser(req: Request) {
  const t = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (t.length < 30) return null;
  const { data: s } = await db.from("user_sessions").select("id, expires_at, app_users(full_name, phone, role, email)").eq("token_hash", await sha256(t)).maybeSingle();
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
      case "status": return await handleStatus(req, b);
      case "admin_list": case "admin_code": case "admin_notify_get": case "admin_notify_save": case "admin_notify_test":
      case "admin_email_get": case "admin_email_save": case "admin_email_test": return await handleAdmin(req, b);
      case "me": {
        const s = await sessionUser(req);
        if (!s) return fail(req, 401, "no_session", "انتهت الجلسة. سجّل دخولك مرة ثانية.");
        const u = s.app_users;
        return json(req, 200, { ok: true, user: { name: u.full_name, phone: "+" + u.phone, role: u.role, email: u.email ?? null } });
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
