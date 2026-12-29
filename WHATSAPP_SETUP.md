# ربط التحقق عبر واتساب (WhatsApp Cloud API)

الخادم (Supabase Edge Function اسمها `auth`) جاهز. يحتاج 3 قيم من Meta تنحط في:
**Supabase → Project istatni → Edge Functions → Secrets**

| السر | من وين |
|---|---|
| `WHATSAPP_TOKEN` | توكن دائم من System User في Meta Business Settings (صلاحيات whatsapp_business_messaging) |
| `WHATSAPP_PHONE_NUMBER_ID` | من WhatsApp Manager → Phone numbers → رقم +968 9633 4545 → Phone number ID |
| `WHATSAPP_TEMPLATE_NAME` | اسم قالب Authentication معتمد فيه زر Copy code (مثلاً `istatni_otp`) |

اختياري: `WHATSAPP_TEMPLATE_LANG` (الافتراضي `ar`)، `WHATSAPP_API_VERSION` (الافتراضي `v23.0`).

## الحماية المطبّقة
- الرمز 6 أرقام عشوائي، ينحفظ مشفّر (SHA-256 + مفتاح سري)، وينتهي بعد 5 دقائق ويُستخدم مرة وحدة.
- 60 ثانية بين كل رمزين لنفس الرقم، و5 رموز بالساعة للرقم، و15 بالساعة لنفس الجهاز/IP.
- 5 محاولات خاطئة لكل رمز، بعدها يلغى.
- رقم الهاتف فريد في جدول `app_users` (ما فيه تسجيل مكرر؛ الرقم المسجّل يدخل على حسابه).
- جلسة آمنة: توكن عشوائي 256-bit، ينحفظ مشفّر في `user_sessions`، صالح 30 يوم.
- التوكنات والأسرار ما تظهر أبداً في الواجهة؛ جداول التسجيل مقفولة عن المفتاح العام.
