# وضعیت کنونی پروژه — snapshot بدون secret

تاریخ snapshot: ۱ دسامبر ۲۰۲۶. هر چیز حساس باید فقط از secret settings امن خوانده/تنظیم شود؛ این فایل هیچ value محرمانه‌ای ندارد.

## Repository و اپلیکیشن

- پروژه در workspace قبلی: `/home/user/telegram-bot-panel`. Source snapshot همراه بسته در `source/telegram-bot-panel.zip` است؛ repo گیت‌هابِ مالک در چت جدید منبع اصلی خواهد بود.
- Stack: Node.js ESM، Vercel serverless APIها و static UI فارسی/RTL، PostgreSQL، Argon2id، WebAuthn/Passkeys، Supabase Vault.
- `vercel.json`: `outputDirectory: public`, `regions: ["fra1"]`, `functions.api/**/*.mjs.includeFiles: db/supabase-prod-ca-2021.crt`, CSP/HSTS و headerهای امنیتی.
- `package.json`: Node `>=20`; Vercel project metadata پیش از deploy روی Node `26.x` و function region پیش‌فرض `iad1` دیده شده بود. **پس از deploy سازگاری argon2/Node، function region واقعی `fra1` و bundling فایل CA را تأیید کن.**
- آخرین اجرای کامل در workspace: `npm test` **۵۹/۵۹ پاس**، `npm audit` **۰ آسیب‌پذیری**؛ `npm run db:migrate` dry-run هم بدون اتصال موفق بود. اجرای مجدد روی repo تازه الزامی است.
- تغییرات امنیتی مهم: runtime DB role کم‌دسترسی، TLS با Supabase Root CA pin‌شده، Vault wrappers، Vercel CA includeFiles، fail-closed APIها، WebAuthn challenge/session/rate-limit.

## Supabase موجود

- Project: `telegram-bot-poc`; ref `tngkizgsaczmixbfbgml`; منطقه `eu-central-1` (Frankfurt); Free POC؛ PostgreSQL 17.12.
- DB و pooler آخرین بار `ACTIVE_HEALTHY` بودند.
- Migrationهای اعمال‌شده در `app_private.schema_migrations`:
  - `202612010001_core` — SHA-256 `286fdbc35cf97d488d105ddce173d37b5a7b6e6e078302c0926b4ce079704fe5`
  - `202612010002_runtime_role` — SHA-256 `fb4883c29c0fe4651772a8a821d1f22380c8006233666bc668cc75f74ff43fb5`
- Project قبل از migration app schema/object نداشت. ۱۴ جدول app-private دارند RLS فعال.
- Runtime role: `telegram_panel_runtime`; بدون superuser/createdb/createrole/bypassrls؛ به migration ledger و `vault.secrets`/`vault.decrypted_secrets` دسترسی مستقیم ندارد؛ فقط ۳ تابع Vault محدود.
- Shared transaction pooler و TLS verification با `db/supabase-prod-ca-2021.crt` از workspace قبلی smoke-test شدند. Dummy Vault secret ایجاد و حذف شد؛ شمارش باقی‌مانده صفر بود.
- هیچ admin account، Passkey، token یا پیام Telegram واقعی در DB وجود ندارد.

## Vercel موجود

- Project name: `telegram-bot-panel`
- Project ID: `prj_j6JRZBtY9lyrKyBocr0gdIKTGIWp`
- Team ID: `team_lwUuKItKf4A0uxFKx1uA3xBF`
- Plan: Hobby
- Domain تخصیص‌یافته و verified: `telegram-bot-panel-nine.vercel.app`; هنوز deployment نداشت.
- آخرین بررسی: **zero deployments**, no Git source.
- envهای Production ثبت‌شده (نام‌ها فقط):
  - `DATABASE_URL` — `sensitive`; باید runtime role + shared transaction pooler باشد.
  - `AUTH_RATE_LIMIT_SECRET` — `sensitive`.
  - `PANEL_BASE_URL` — `https://telegram-bot-panel-nine.vercel.app`.
  - `WEBAUTHN_RP_ID` — `telegram-bot-panel-nine.vercel.app`.
- `PANEL_BOOTSTRAP_KEY` عمداً unset است؛ Owner خودش آن را مستقیماً در Vercel Sensitive Environment Variables وارد می‌کند. هرگز مقدارش را در چت نخواهد داد.
- Vercel CLI در محیط قبلی حاضر/احراز هویت‌شده نبود؛ GitHub connector در آن Arena session `unsupported` بود. چت جدید باید دسترسی رسمی GitHub را بررسی کند. اگر connector باز هم در دسترس نیست، از مسیر Vercel Git integration/CLI که Owner وصل می‌کند استفاده شود.

## موارد انجام‌نشده

- GitHub source اتصال به Vercel و deploy واقعی.
- Smoke-test production URL/headers/function region/CA bundling/DB runtime در محیط خود Vercel.
- Owner bootstrap key را وارد کند؛ Owner credentials را ببیند و هر دو را rotate کند.
- Owner دو Passkey مستقل را ثبت و recovery فیزیکی را آزمایش کند.
- Bot token وارد نشده؛ هیچ Telegram API request، webhook registration، publish، MTProto یا destination binding واقعی انجام نشده.
- Supabase Free فقط POC است؛ backup/restore و production/upgrade/cost gate نیازمند بررسی/تصویب جداگانه.
