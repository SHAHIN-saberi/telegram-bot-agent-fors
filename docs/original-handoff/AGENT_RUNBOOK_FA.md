# Runbook تکمیل deploy و عیب‌یابی

## ۰) کنترل اولیهٔ دسترسی و وضعیت

1. در چت جدید، فهرست connectorهای GitHub و Vercel را ببین. ابزار GitHub فقط وقتی استفاده شود که واقعاً enabled و برای repo مالک مجاز شده باشد. هیچ token شخصی از کاربر نخواه.
2. با GitHub/Vercel tools، repo واقعی، branch، پروژهٔ Vercel و آخرین deployment/env metadata را بخوان. هر ID را فقط از پاسخ ابزار یا کاربر بگیر؛ از روی نام حدس نزن.
3. Vercel project موجود باید همان `prj_j6JRZBtY9lyrKyBocr0gdIKTGIWp` در team `team_lwUuKItKf4A0uxFKx1uA3xBF` باشد. Supabase ref موجود `tngkizgsaczmixbfbgml` است. resource دوم نساز.
4. Repository را بررسی کن: `git status`, branch، `git log`, `find`, `git diff`; اگر repo با snapshot فرق دارد، اختلاف را بفهم و امن‌ترین source of truth را مشخص کن. فایل‌های migration اعمال‌شده را با snapshot مقایسه کن و آن‌ها را بی‌اجازه بازنویسی نکن.
5. اگر GitHub source در دسترس نیست، به مالک بگو کدام اتصال رسمی را لازم است فعال کند. این به معنی درخواست approval مجدد برای deploy نیست؛ فقط دسترسی source است.

## ۱) تست و code review

در root repository:

```bash
npm ci
npm test
npm audit
```

پیشینۀ قبلی: ۵۹ تست پاس، audit صفر. اگر repo تازه نتیجه‌ای متفاوت دارد، ابتدا اختلاف commit/dependency را پیدا کن؛ از روی snapshot انتظار کورکورانه نساز.

بازبینی‌های لازم:

- `src/repositories/postgres-repository.mjs`: `ssl.ca` از CA رسمی و `rejectUnauthorized: true`; certificate/hostname validation هرگز disable نشود.
- `src/runtime/*` و API catch-allها: APIهای auth/admin در config ناقص 503 fail-closed؛ body parser خاموش، بدون log کردن body/token.
- `src/services/admin-auth-service.mjs`: Argon2id، rate limit، single-use challenge، origin/RP matching، two Passkey policy، session rotation, CSRF, step-up.
- `db/migrations/202612010001_core.sql`, `202612010002_runtime_role.sql`: این دو migration اعمال شده‌اند؛ **محتوای فایل را دست‌کاری نکن.** تغییر لازم یعنی migration شماره‌دار جدید و runner/checksum/test تازه.
- `vercel.json`: default static output، function `includeFiles` برای CA و `fra1`؛ پروژهٔ Vercel قبل از deploy `iad1` پیش‌فرض نشان می‌داد، پس region واقعی بعد deploy را بازبینی کن.
- `package.json` Node `>=20`, project metadata Node `26.x`: deployment build لاگ را بررسی کن؛ اگر native argon2 با Node 26 ناسازگار شد، نسخهٔ Node سازگار و پشتیبانی‌شدهٔ Vercel را انتخاب و همهٔ تست‌ها را دوباره اجرا کن. مشکل را با حذف Argon2/WebAuthn یا کاهش امنیت حل نکن.

هر تغییر را با regression test همراه کن. سپس `npm test && npm audit` را مجدداً اجرا کن و نتیجهٔ واقعی را در docs ثبت کن.

## ۲) آماده‌کردن Vercel source و deployment

1. منبع GitHub را به پروژهٔ موجود Vercel وصل کن. اگر repo هنوز به Vercel وصل نیست، اتصال را از ابزار/مسیر رسمی انجام بده؛ project جدید نساز.
2. Environment variables را با ابزار metadata بررسی کن؛ برای فهمیدن وضعیت، مقدار `sensitive` را decrypt/fetch نکن.
3. تأیید کن Production دارد: `DATABASE_URL` (`sensitive` و runtime role)، `AUTH_RATE_LIMIT_SECRET` (`sensitive`)، `PANEL_BASE_URL` و `WEBAUTHN_RP_ID` مطابق domain فعلی. `MIGRATION_DATABASE_URL` یا project-owner credential نباید در Vercel باشد.
4. `PANEL_BOOTSTRAP_KEY` عمداً unset است. فقط به Owner بگو آن را خودش مستقیم در Vercel Sensitive Environment Variables اضافه کند. نه مقدار را بساز، نه از Owner بخواه در چت بنویسد.
5. Deploy کد بررسی‌شده روی **project موجود**؛ deployment مجاز است. قبل از deploy تأیید تازه نخواه. اگر Vercel build error داد، diagnosis را از deployment logs/events با redaction انجام بده؛ لاگ‌ها را بی‌نیاز باز یا secret-bearing خروجی را کپی نکن.
6. Deployment باید `READY` شود. Domain فعلی: `telegram-bot-panel-nine.vercel.app`; بعد از deploy alias/domain واقعی را دوباره از Vercel بخوان و با `PANEL_BASE_URL` و `WEBAUTHN_RP_ID` تطبیق بده. اگر hostname عوض است، بدون هماهنگی دربارهٔ اثر RP ID و Passkey، مقدار را کورکورانه عوض نکن.
7. تأیید کن TLS cert فایل `db/supabase-prod-ca-2021.crt` در تمام functions بسته‌بندی شده؛ `vercel.json` includeFiles برای `api/**/*.mjs` آن را مشخص می‌کند.

## ۳) Live smoke tests پس از deploy

فقط endpointهای read-only/safe را تست کن و response bodyها را بدون secret ذخیره کن:

- `GET /` → 200، CSS/JS خود پروژه، UI فارسی/RTL؛ بدون CDN/font خارجی.
- Headerها: CSP، `frame-ancestors 'none'`, HSTS, `X-Content-Type-Options`, `X-Frame-Options`, no-store.
- `GET /api/auth/session` → unauthenticated safe response; نه 500/503 وقتی env/DB درست‌اند.
- `GET /api/auth/bootstrap-status`: تا وقتی Owner bootstrap key را نگذاشته، available false است؛ پس از set شدن key و نبود مدیر، available true می‌شود.
- `GET /api/admin/bot-token` بدون session → رد دسترسی safe؛ نباید DB error/stack یا token نشان دهد.
- Check Vercel deployment metadata/function region: انتظار `fra1`; اگر `iad1` باقی مانده، علت config/deployment را پیدا کن و یک deploy اصلاح‌شده انجام بده.
- با route read-only مجاز، اطمینان حاصل کن runtime DB role اتصال دارد و status خالی است. از اتصال project-owner در runtime استفاده نکن.

### Bootstrap و Passkey (حضور Owner لازم است)

بعد از اینکه Owner خودش کلید را در Vercel گذاشت و redeploy شد، راهنمایی‌اش کن از UI:

1. bootstrap را یک‌بار انجام دهد و credentialهای تصادفی را در password manager ذخیره کند؛ ایجنت آن‌ها را نبیند/نگه ندارد.
2. username و password هر دو را rotate کند.
3. دو Passkey واقعاً متمایز (دستگاه/کلید مستقل) ثبت کند.
4. step-up و recovery را عملی بیازماید.

ایجنت می‌تواند endpoint/backend behavior را تأیید کند، اما نباید ادعا کند فیزیکی Passkey ثبت یا recovery انجام شده است.

## ۴) عیب‌یابی شرطی

### Build/Functions
- `Cannot find module` یا function packaging error: source root/outputDirectory، imports ESM، dependency list و Vercel file tracing را بررسی کن.
- `argon2` native binary error: Node version/build environment را بررسی کن؛ نسخهٔ سازگار Vercel را انتخاب، `npm ci`, suite و audit را دوباره اجرا و deploy کن.
- فایل CA پیدا نمی‌شود: بررسی کن `functions` includeFiles و مسیر relative از `src/repositories/postgres-repository.mjs` به `db/supabase-prod-ca-2021.crt` درست باشد و deployment file list آن را دارد.

### DB/TLS
- `SELF_SIGNED_CERT_IN_CHAIN`: CA pinning/package path را درست کن؛ `rejectUnauthorized=false` راه‌حل مجاز نیست.
- `password authentication failed`: metadata/env target را بررسی کن. مقدار `DATABASE_URL` را در log/chat چاپ نکن. اگر password باید rotate شود، از Vercel/Supabase secret UI و runner/متد امن استفاده کن.
- `permission denied` در app-private/Vault: ابتدا role migration و grants/policies را فقط با read-only inspection بررسی کن. هر DDL اصلاحی، migration نسخه‌دار جدید از runner است؛ SQL مستقیم connector ممنوع.
- `STORAGE_UNAVAILABLE` یا 503: بررسی کن env production، runtime role، TLS CA و region؛ failure را با output sanitized debug کن.

### Origin/WebAuthn/Headers
- origin mismatch/RP ID: فقط hostname واقعی Vercel domain را از ابزار بخوان؛ forward headers حدس نزن. اگر RP ID تغییر، به Owner بگو Passkey credentialها ممکن است به origin قبلی bind شده باشند؛ قبل از تغییر/حذف registration، تصمیم بگیر.
- CORS/host rejection: origin allowlist/config را بر مبنای hostname واقعی دقیق تنظیم کن؛ host wildcard یا all-origin مجاز نیست.

هر بار که مشکل رفع شد، unit/integration tests, audit, deployment smoke test را تکرار و docs را به‌روز کن.

## ۵) مواردی که مطلقاً فعال نمی‌شوند

- `TELEGRAM_WEBHOOK_ENABLED`/`TELEGRAM_WEBHOOK_SECRET`, `setWebhook` یا webhook registration.
- Bot token واقعی/`getMe`, ارسال پیام، publish، channel/group access یا destination binding.
- MTProto، شماره تلفن، OTP، 2FA، session یا owner identity verification.
- Supabase Free را به plan پولی/production ارتقا نده، backup policy/cost را تغییر نده و resource جدید هزینه‌دار نساز.

این‌ها به token/Owner consent/staging/budget/security approvals جدا نیاز دارند. در پایان، موارد یادشده را «خاموش/انجام‌نشده» گزارش کن.
