# LAPS — laps.hostaka.fun

مستودع مستقل تابع لمنظومة هوستاكا، بنفس نمط aethercast/orbithub:
- سيرفر Express بسيط يخدّم `public/` ويعمل بروكسي شفاف لكل `/api/*` نحو `hostaka.fun`.
- **تسجيل دخول تلقائي عبر `oauth.hostaka.fun`**: عند فتح الصفحة، لو ما فيه توكن محلي، يسحبه الموقع بصمت من الوسيط المركزي (`GET /api/token` بكوكي مشترك `Domain=.hostaka.fun`)، ثم يتحقق من الهوية عبر `/api/me` — نفس آلية باقي النطاقات الفرعية (`short.js` بمشروع aethercast بعد إصلاحه).
- اللغة الافتراضية **إنجليزي**، مع زر تبديل للعربية (يحفظ التفضيل بـ`localStorage.hostaka_lang` ويُطبَّق فوراً بكل الصفحات المستقبلية عبر `i18n.js` المشترك).
- الثيم (فاتح/داكن) يتزامن تلقائياً مع باقي نطاقات هوستاكا الفرعية عبر كوكي مشتركة (`shared.js`).
- متوافق مع حزمة إيموجي هوستاكا (Fluent Emoji) عبر `emoji.js`/`emoji.css`/`emoji-catalog.json`.
- الصفحة الحالية الوحيدة: حالة فارغة تقول "لا توجد حالياً تجارب، يمكنك العودة لاحقاً"، بانتظار إضافة تجارب فعلية لاحقاً.
- 3 أزرار جانبية ثابتة: **Wiki** → `wiki.hostaka.fun`، **Main** → `hostaka.fun`، **Re-Console** → `reconsole.laps.hostaka.fun`.

## التشغيل محلياً
```bash
npm install
npm start
```

## متغيرات البيئة
- `HOSTAKA_API_BASE` (اختياري): عنوان الـ API الرئيسي المُستهدف بالبروكسي، افتراضياً `https://hostaka.fun`.
- `PORT` (اختياري): افتراضياً `3000`.

---

# Panya — معرض عام بتخزين ImgBed

Panya صفحة عامة بدون تسجيل دخول: أي زائر يفتح `/panya/` ويشاهد الصور والفيديوهات، وأي زائر يقدر يرفع صورة أو فيديو.

النشر العام الحالي لا يحتاج جهازك:

- **ImgBed** على Cloudflare Pages: `https://panya-imgbed.pages.dev`
- **Panya API** على Cloudflare Worker: `https://panya-api.panya-hostaka.workers.dev/panya/api`
- **D1** لحفظ بيانات الصور والأوصاف.
- **Telegram Bot** لتخزين ملفات الوسائط، بدون R2 وبدون بطاقة دفع.

النسخة المحلية (Docker + جسر Express) باقية كخيار رجوع. الصفحات المحلية تستخدم الجسر المحلي، والصفحات العامة تستخدم Worker. كود الـ Worker في `deploy/panya/cloudflare-worker/`.

## التشغيل محلياً (Podman + ImgBed)

1. أنشئ مجلد البيانات وشغّل حاوية ImgBed:

```bash
mkdir -p "$HOME/repos/panya-imgbed-data"
podman run -d --name panya-imgbed \
  -p 127.0.0.1:7658:8080 \
  -v "$HOME/repos/panya-imgbed-data:/app/data:Z" \
  docker.io/marseventh/cloudflare-imgbed:latest
```

2. من لوحة إدارة ImgBed (`http://127.0.0.1:7658`) فعّل **Public Browse** (أو اتركه مقيّداً على مجلد Panya فقط). تأكد أن قناة الرفع `cfr2` متاحة.
3. انسخ `.env.example` إلى `.env.panya` واضبط:
   - `PANYA_STORAGE=imgbed`
   - `PANYA_IMGBED_URL=http://127.0.0.1:7658`
   - `PANYA_IMGBED_UPLOAD_CHANNEL=cfr2`
   - `PANYA_IMGBED_AUTH_CODE` فقط إذا فعّلت حماية الرفع في ImgBed.
4. شغّل جسر Panya:

```bash
npm install
# الجسر الكامل (LAPS + Panya) على 3000
npm run start:panya

# أو جسر Panya فقط على 3100 — هذا هو اللي يُعرَّض للنفق العام
npm run panya
```

> السكربتان يقرآن `.env.panya` تلقائياً. للتحكم اليدوي: `node --env-file=.env.panya panya-standalone.js`.

## النشر العام (Vercel + نفق Cloudflare)

- صفحة Panya تُخدَّم من `laps.hostaka.fun/panya/` عبر Vercel.
- الـ API يحتاج جسراً محلياً لأن ImgBed يعمل على جهازك. عرّض **الجسر المستقل فقط** (منفذ `3100`) عبر Cloudflare Tunnel:

```bash
cloudflared tunnel --url http://127.0.0.1:3100
```

- في Vercel أضف متغير البيئة:
  - `PANYA_PUBLIC_API_BASE=https://<tunnel-host>/panya/api`
- لو ما تقدر تضيف متغير على Vercel، استخدم `?api=https://<tunnel-host>/panya/api` في رابط الصفحة (مفيد للتجربة فقط).
- للنشر الدائم استخدم **Named Tunnel** من Cloudflare بدل quick tunnel، وثبّت الـ hostname. النفق السريع (`trycloudflare.com`) مؤقت ويتغير عند إعادة التشغيل.

## ملاحظات مهمة

- **لا تسجيل دخول**: الرفع مفتوح للجميع. الجسر يطبّق حدود معدل، قائمة أنواع MIME مسموحة، وحد حجم افتراضي `95MB` (Cloudflare Free يحد الطلب بـ~100MB).
- **الوسائط في ImgBed**، بينما الوصف/الاسم الأصلي في `.panya-data/manifest.json` محلياً. لا تُرفع `.panya-data/` إلى Git.
- **حاوية ImgBed يجب أن تبقى شغالة**. لو توقفت، سيرجع الجسر خطأ تخزين. الوحدة `deploy/panya/panya-imgbed.service` تشغّلها تلقائياً.
- ImgBed يدعم قنوات متعددة (`cfr2`، `telegram`، `s3`، وغيرها). حالياً نستخدم R2 المحلي داخل Docker للتجربة؛ يمكن تحويل القناة إلى Telegram Bot أو Cloudflare R2 لاحقاً دون تغيير واجهة Panya.
- **الرجوع إلى Telegram Drive**: اضبط `PANYA_STORAGE=telegram-drive` واملأ متغيرات `PANYA_TELEGRAM_*` في `.env.panya`. كود Telegram Drive باقٍ كخيار احتياطي.
- لا يظهر أي مفتاح تخزين في `/panya/config` أو الواجهة؛ يبقى في `.env.panya` على السيرفر فقط.
- زمن تحميل الوسائط أول مرة قد يعتمد على قناة ImgBed. بعدها يعتمد على كاش المتصفح و Range requests.
