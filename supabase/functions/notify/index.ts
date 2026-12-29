// ISTATNI · owner notifications (Supabase Edge Function "notify")
// Called by the database (new order / new equipment rental) and by the "auth" function
// (code request, sign-up, login). Sends a WhatsApp message to the owner's own number through
// CallMeBot (free, personal use) and/or a push notification through ntfy.sh.
// Settings live in the locked table admin_settings (set them from admin.html):
//   notify_wa_phone, notify_wa_apikey, notify_ntfy_topic, notify_secret
import { createClient } from "npm:@supabase/supabase-js@2";

const env = (k: string, d = "") => Deno.env.get(k) ?? d;
const db = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"), { auth: { persistSession: false } });
const ADMIN_URL = "https://nizaraljufaili47-ops.github.io/istatni/admin.html";
const ROLE: Record<string, string> = { buyer: "مشتري", owner: "بائع", driver: "سائق" };
const omr = (n: unknown) => `${Number(n ?? 0).toFixed(3)} ر.ع`;
const when = () => new Date().toLocaleString("ar-OM", { timeZone: "Asia/Muscat", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });

async function settings() {
  const { data } = await db.from("admin_settings").select("key, value").in("key", ["notify_secret", "notify_wa_phone", "notify_wa_apikey", "notify_ntfy_topic"]);
  return Object.fromEntries((data ?? []).map((r: any) => [r.key, r.value])) as Record<string, string>;
}

function format(event: string, r: any): [string, string] {
  switch (event) {
    case "orders": {
      const deliv = r.delivery ? `${r.cold ? "توصيل مبرّد" : "توصيل"}${r.address ? " إلى " + r.address : ""}` : "استلام من المزرعة";
      const map = r.lat != null ? `\n📍 https://www.google.com/maps?q=${r.lat},${r.lng}` : "";
      return ["🛒 طلب جديد", `🛒 *طلب جديد ${r.no}*\n${r.item}\n${r.qty_txt ?? ""}\nالمبلغ: ${omr(r.total)}${r.cod ? " (دفع عند الاستلام)" : ""}\n${deliv}${map}`];
    }
    case "rentals":
      return ["🚜 حجز معدة", `🚜 *حجز معدة ${r.no}*\n${r.item}${r.owner ? " · " + r.owner : ""}\nمن ${r.start_date} لمدة ${r.days} ${r.days == 1 ? "يوم" : "أيام"}\nالمبلغ: ${omr(r.total)}${r.delivery ? "\nمع توصيل" + (r.address ? " إلى " + r.address : "") : ""}`];
    case "otp_request":
      return ["📲 طلب رمز تحقق", `📲 *طلب رمز تحقق #${r.ref}*\n${r.name} · +${r.phone}${r.role ? " · " + (ROLE[r.role] ?? r.role) : ""}${r.email ? "\n📧 انرسل الرمز إلى " + r.email : "\nلو ما وصله الرمز تلقائياً، افتح لوحة الرموز:\n" + ADMIN_URL}`];
    case "signup":
      return ["🎉 تسجيل جديد", `🎉 *تسجيل جديد في استطني*\n${r.name} · +${r.phone}${r.role ? " · " + (ROLE[r.role] ?? r.role) : ""}${r.email ? "\n📧 " + r.email : ""}`];
    case "login":
      return ["🔑 تسجيل دخول", `🔑 *تسجيل دخول*\n${r.name} · +${r.phone}`];
    case "test":
      return ["✅ تجربة", "✅ إشعارات استطني شغّالة. بيوصلك هنا كل طلب وكل تسجيل."];
    default:
      return ["استطني", `إشعار: ${event}`];
  }
}

async function sendWhatsApp(s: Record<string, string>, text: string) {
  if (!s.notify_wa_phone || !s.notify_wa_apikey) return "off";
  const url = `https://api.callmebot.com/whatsapp.php?phone=${encodeURIComponent("+" + s.notify_wa_phone)}&text=${encodeURIComponent(text)}&apikey=${encodeURIComponent(s.notify_wa_apikey)}`;
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(15000) });
    const t = (await r.text()).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 200);
    if (!r.ok || /error|invalid|not/i.test(t) && !/queued|sent/i.test(t)) { console.error("callmebot", r.status, t); return "error: " + t; }
    return "ok";
  } catch (e) { console.error("callmebot network", String(e)); return "error: network"; }
}
async function sendNtfy(s: Record<string, string>, title: string, text: string) {
  if (!s.notify_ntfy_topic) return "off";
  try {
    const r = await fetch("https://ntfy.sh/", { // JSON publish keeps Arabic titles intact
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ topic: s.notify_ntfy_topic, title, message: text.replace(/\*/g, ""), tags: ["seedling"] }),
      signal: AbortSignal.timeout(10000),
    });
    if (!r.ok) { console.error("ntfy", r.status); return "error: " + r.status; }
    return "ok";
  } catch (e) { console.error("ntfy network", String(e)); return "error: network"; }
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("method not allowed", { status: 405 });
  const s = await settings();
  if (!s.notify_secret || req.headers.get("x-notify-secret") !== s.notify_secret) return new Response("forbidden", { status: 403 });
  let b: any = {};
  try { b = await req.json(); } catch { return new Response("bad json", { status: 400 }); }
  const [title, body] = format(String(b.event ?? ""), b.record ?? {});
  const text = `${body}\n🕒 ${when()}`;
  const [wa, push] = await Promise.all([sendWhatsApp(s, text), sendNtfy(s, title, text)]);
  return new Response(JSON.stringify({ ok: true, whatsapp: wa, ntfy: push }), { headers: { "Content-Type": "application/json" } });
});
