# ربط التحقق عبر واتساب (مجاني، رسائل عادية)

## كيف يشتغل
1. المستخدم يكتب اسمه ورقمه ويضغط «إرسال رمز التحقق عبر واتساب».
2. يفتح واتساب برسالة جاهزة إلى رقم استطني +968 9633 4545، مثل: `أبغى رمز التحقق لاستطني #K7Q2M`، ويضغط إرسال.
3. Meta يرسل الرسالة لدالة `wa-webhook`، وهي تتأكد إن الرقم المرسل هو نفس الرقم المكتوب، وترد برسالة **نصية عادية** فيها الرمز (6 أرقام، صالح 5 دقائق).
4. المستخدم يكتب الرمز في التطبيق، ودالة `auth` تتحقق منه وتسوي الحساب والجلسة.

ما فيه قوالب مدفوعة. الرد يكون داخل نافذة خدمة العملاء (24 ساعة بعد رسالة المستخدم).

## الإعداد في Meta (مرة وحدة)
1. developers.facebook.com → Create App → Business → أضف منتج WhatsApp.
2. WhatsApp Manager → أضف رقم +968 9633 4545 وأكّده.
3. App → WhatsApp → Configuration → Webhook:
   - Callback URL: `https://utulrazcpteqzmdcsqwq.supabase.co/functions/v1/wa-webhook`
   - Verify token: نفس قيمة `WA_VERIFY_TOKEN`
   - Subscribe: `messages`
4. Business Settings → System users → توكن دائم بصلاحية `whatsapp_business_messaging`.

## الأسرار في Supabase (Edge Functions → Secrets)
| الاسم | القيمة |
|---|---|
| `WHATSAPP_TOKEN` | التوكن الدائم |
| `WHATSAPP_PHONE_NUMBER_ID` | Phone number ID لرقم استطني |
| `WA_APP_SECRET` | App settings → Basic → App secret |
| `WA_VERIFY_TOKEN` | أي نص عشوائي (نفس اللي تكتبه في Meta) |

## الحماية
- الرمز عشوائي ومشفّر (SHA-256 + مفتاح سري)، 5 دقائق، استخدام مرة وحدة، 5 محاولات خاطئة كحد أقصى.
- 60 ثانية بين كل طلبين، 5 طلبات بالساعة للرقم، 15 بالساعة لنفس الجهاز، و3 رموز لكل طلب.
- الويبهوك يتحقق من توقيع Meta (X-Hub-Signature-256) ويرفض أي طلب بدونه.
- الرقم فريد (ما فيه تسجيل مكرر)، والجلسة توكن 256-bit مشفّر وصالح 30 يوم.
- جداول التسجيل مقفولة عن الواجهة، والتوكنات ما تظهر في الكود.
