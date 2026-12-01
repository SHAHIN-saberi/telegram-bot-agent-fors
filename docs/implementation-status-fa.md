# وضعیت پیاده‌سازی

## آماده در کد محلی

- `src/security/admin-auth.mjs`, `src/services/admin-auth-service.mjs`: Argon2id، bootstrap یک‌بارمصرف، محدودسازی ورود، credential rotation اجباری، دو Passkey، challenge یک‌بارمصرف و step-up.
- `src/http/admin-auth-routes.mjs`, `api/auth/[...path].mjs`: Origin/CSRF، JSON محدود، secure cookies، no-store و عدم بازگرداندن session token.
- `src/services/bot-integration-service.mjs`, `src/http/admin-routes.mjs`, `api/admin/[...path].mjs`: superadmin + full session + step-up، `getMe` پیش از ذخیره، Vault و audit بدون token.
- `src/repositories/postgres-repository.mjs`: repository تراکنشی، شناسه‌های Telegram به‌صورت رشته، TLS با hostname verification و CA pin‌شده؛ دسترسی Vault فقط از wrapperهای محدودشده.
- `public/index.html`, `public/app.js`, `public/styles.css`: پنل فارسی/RTL responsive؛ token پس از ارسال پاک می‌شود و browser storage وجود ندارد.
- `api/webhooks/telegram.mjs` و `src/http/telegram-webhook.mjs`: bounded stream، secret check، dedupe تراکنشی و metadata حداقلی؛ خاموش‌پیش‌فرض.

## Supabase POC واقعی

- پروژهٔ Free با نام `telegram-bot-poc`، ref `tngkizgsaczmixbfbgml`، منطقهٔ Frankfurt (`eu-central-1`)، PostgreSQL `17.12`؛ DB و pooler هر دو `ACTIVE_HEALTHY`.
- DB پیش از migration بررسی شد: `app_private`/ledger وجود نداشت و صفر object برنامه‌ای بود. هیچ دادهٔ کاربر یا backup بازیابی‌پذیری از قبل وجود نداشت؛ scope فقط ساخت schema افزودنی در پروژهٔ خالی بود.
- `202612010001_core` و `202612010002_runtime_role` از `db/migrate.mjs` با transaction/advisory lock/checksum اجرا شدند؛ checksumهای ثبت‌شده به‌ترتیب `286fdbc35cf97d488d105ddce173d37b5a7b6e6e078302c0926b4ce079704fe5` و `fb4883c29c0fe4651772a8a821d1f22380c8006233666bc668cc75f74ff43fb5` هستند.
- ۱۴ جدول app-private همگی RLS فعال دارند. `telegram_panel_runtime` login مجزا و `NOSUPERUSER/NOCREATEDB/NOCREATEROLE/NOBYPASSRLS` است؛ ledger و جدول‌های خام Vault برایش قابل‌خواندن نیستند.
- اتصال واقعی runtime role از shared transaction pooler با CA رسمی pin‌شده موفق شد؛ مسیر create/read/delete محدودشدهٔ Vault با secret ساختگی smoke-test شد، secret پاک شد و شمارش باقی‌مانده صفر است.

## آزمون‌ها

- `npm test`: آخرین اجرای کامل **۵۹/۵۹ پاس**؛ شامل state machine احراز هویت، CSRF/session، Vault wrappers، migrationهای PGlite، RLS runtime role، TLS config، Telegram API و webhook.
- `npm audit`: **صفر آسیب‌پذیری**.
- WebAuthn تست‌شده با verifier stub است؛ ثبت واقعی دستگاه و recovery دو Passkey روی hostname نهایی هنوز end-to-end آزموده نشده.

## محدودیت‌ها و گام بعدی

- Vercel project `telegram-bot-panel` روی Hobby موجود است؛ دامنهٔ اختصاصیِ project `telegram-bot-panel-nine.vercel.app` تأیید شده، اما هنوز source/Git و deployment ندارد. Vercel CLI هم در محیط حاضر نیست.
- Environment production ثبت شد: `DATABASE_URL` و `AUTH_RATE_LIMIT_SECRET` به‌صورت sensitive؛ `PANEL_BASE_URL` و `WEBAUTHN_RP_ID` به دامنهٔ تأییدشده bind شده‌اند. `PANEL_BOOTSTRAP_KEY` عمداً وجود ندارد؛ Owner خودش آن را مستقیم در Vercel secret settings می‌گذارد.
- مانع deploy فعلی فقط اتصال/بارگذاری source است. GitHub connector در Arena پشتیبانی نمی‌شود؛ باید project به Git provider در Vercel وصل یا archive منبع از UI/CLI آپلود شود.
- هنوز هیچ account مدیریتی، Passkey، Bot token یا Telegram request واقعی وجود ندارد. UI تا تنظیمات امن fail-closed است.
- webhook، dropdown مقصد، queue/worker، moderation UI، publish و Owner MTProto عملیاتی نیستند؛ staging و رضایت جداگانه لازم است.
- Security review مستقل، backup/restore test، bootstrap، دو Passkey و WebAuthn/Vault smoke-test روی hostname نهایی پیش از استفادهٔ عملیاتی لازم‌اند.
