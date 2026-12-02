> جریان جدید ارسال ناشناس و پیش‌نیازهای آن: [docs/anonymous-flow-fa.md](docs/anonymous-flow-fa.md). این سند رفتار شاخه را توصیف می‌کند و لزوماً deployed نیست.

# پنل راهبری تلگرام

> **وضعیت فعلی و راهنمای تحویل:** ابتدا [`HANDOFF_FA.md`](./HANDOFF_FA.md) را بخوانید. متن زیر گزارش تاریخی است و اطلاعات deployment، bootstrap و token آن به‌روز نیست؛ بات و ناشر MTProto هنوز کامل و آمادهٔ بهره‌برداری نیستند.

پنل خصوصی فارسی/RTL برای مدیریت اتصال Bot API و گیت‌های عملیاتی تلگرام. هستهٔ احراز هویت، WebAuthn، routeهای مدیریتی، token-to-Vault flow و PostgreSQL repository پیاده‌سازی و آزموده شده‌اند؛ Supabase POC در Frankfurt provision شده، دو migration کنترل‌شده و runtime role کم‌دسترسی نصب شده، اما Vercel deployment و آزمون WebAuthn روی hostname واقعی باقی است؛ **فعلاً آمادهٔ استفادهٔ عملیاتی نیست.**

## وضعیت و مرزبندی‌های ثابت

- Bot token فقط از فرم وب‌پنل وارد می‌شود؛ در گفتگو یا env قرار نمی‌گیرد. سرور با Telegram `getMe` بررسی‌اش می‌کند و فقط در Supabase Vault ذخیره می‌کند. UI هرگز مقدار را دریافت یا بازخوانی نمی‌کند.
- Bootstrap مدیر یک‌بارمصرف است: `PANEL_BOOTSTRAP_KEY`، username/password تصادفی، Argon2id، تغییر اجباری اولیه، دو Passkey مستقل، rate limit و audit. پنل token، Owner MTProto یا انتشار را تا احراز هویت کامل نمی‌پذیرد.
- Session ID و CSRF secret به‌شکل hash در Postgres نگه‌داری می‌شوند؛ cookie نشست `HttpOnly`, `Secure` و `SameSite=Strict` است. درخواست‌های تغییردهنده origin و CSRF را کنترل می‌کنند؛ عملیات حساس step-up با Passkey می‌خواهد.
- وب‌هوک پیش‌فرض خاموش و fail-closed است؛ dedupe و metadata حداقلی در transaction انجام می‌شوند، Telegram ID به رشتهٔ دقیق تبدیل می‌شوند و payload خام ذخیره نمی‌شود.
- مقصدهای staging/production جدا هستند. تا زمانی که bot updates مقصد را ثبت نکرده و دسترسی/هویت کانال از سرور تأیید نشده، dropdown مقصدی پیشنهاد نمی‌دهد. انتشار و MTProto publisher هنوز فعال نیست.
- Vercel project `telegram-bot-panel` روی Hobby است؛ دامنهٔ `telegram-bot-panel-nine.vercel.app` و envهای production ثبت شده‌اند اما source/deploy ندارد. Supabase Free POC با نام `telegram-bot-poc`، ref `tngkizgsaczmixbfbgml`، در Frankfurt/`eu-central-1` و PostgreSQL 17.12 فعال است؛ migrationهای `202612010001_core` و `202612010002_runtime_role` اجرا شده‌اند. production/upgrade تصمیم هزینه/مجوز جدا می‌خواهد. Bot token دریافت نشده است.

## احراز هویت و routeهای موجود

- `GET /api/auth/session`, `GET /api/auth/bootstrap-status`
- `POST /api/auth/bootstrap`, `POST /api/auth/login`, `POST /api/auth/logout`
- `POST /api/auth/credentials`
- `POST /api/auth/passkeys/registration/options`, `/verify`
- `POST /api/auth/passkeys/authentication/options`, `/verify`
- `POST /api/auth/passkeys/step-up/options`, `/verify`
- `GET /api/admin/bot-token`, `POST /api/admin/bot-token`, `POST /api/admin/bot-token/disconnect`

Functionهای API بدنهٔ JSON را خودشان با سقف 16 KB می‌خوانند؛ body parser خودکار خاموش است. هیچ error response یا audit log شامل token، password، session ID یا کلید bootstrap نیست. پاسخ bootstrap فقط یک‌بار username/password تصادفی برمی‌گرداند و بلافاصله session موقت می‌سازد.

## اجرای محلی و آزمون

نیازمندی Node.js 20 یا بالاتر.

```bash
npm ci
npm test
npm audit
npm run dev
```

بدون تنظیمات امن، APIهای احراز هویت و ادمین `503` fail-closed می‌دهند و فقط پوستهٔ ورود نمایش داده می‌شود. برای توسعهٔ محلی باید `.env` امن بسازید و `PANEL_ADMIN_AUTH_ENABLED=true`, `PANEL_BASE_URL=http://localhost:4173`, `WEBAUTHN_RP_ID=localhost`, `DATABASE_URL`, `PANEL_BOOTSTRAP_KEY` و `AUTH_RATE_LIMIT_SECRET` را تعریف کنید. برای Supabase/Vercel از shared transaction pooler و port `6543` استفاده کنید؛ اتصال PostgreSQL گواهی و hostname را با CA رسمیِ pin‌شده در `db/supabase-prod-ca-2021.crt` بررسی می‌کند. این مقادیر را commit یا در فایل/گفتگو منتشر نکنید.

## Migration

Migrationها هم در PGlite و هم روی POC خالی با runner اجرا شده‌اند. قبل از اجرا، project خالی و فاقد app schema/table/migration ثبت شد؛ migrationها در یک transaction با advisory lock و checksum ثبت شدند. Runtime DB login از project-owner جداست: محدود به app schema با RLS، بدون `BYPASSRLS`, `CREATEROLE`, `CREATEDB` و دسترسی مستقیم به Vault؛ فقط سه تابع محدودشده برای Bot token دارد. اتصال واقعی از shared transaction pooler `aws-0-eu-central-1.pooler.supabase.com:6543` با TLS و CA pin‌شده موفق شد؛ آزمون dummy Vault secret پس از پاک‌سازی هیچ secretی باقی نگذاشت.

`npm run db:migrate` dry-run است و اتصال نمی‌سازد. برای migration جدید فقط runner، checksum/advisory lock و approval gate را به‌کار ببرید. هنگام `--apply`، `MIGRATION_DATABASE_URL` باید موقتاً در shell به project-owner URL اشاره کند؛ آن را در Vercel نگذارید. `PANEL_DATABASE_RUNTIME_PASSWORD` فقط برای اولین ساخت role لازم است. `DATABASE_URL` در Vercel فقط با کاربر `telegram_panel_runtime.<project-ref>` باشد. مقادیر credential را در فایل، گفتگو یا log قرار ندهید.

## هنوز انجام نشده / محدودیت‌ها

- Supabase POC provision و schema migrate شده؛ DB health، TLS، نقش کم‌دسترسی، RLS و مسیرهای Vault محدودشده در DB واقعی بررسی شدند. هنوز Vercel runtime به DB متصل نشده است.
- WebAuthn روی hostname واقعی Vercel و دو دستگاه/کلید مجزا end-to-end آزموده نشده؛ Security review مستقل هم باقی است.
- توکن Telegram هنوز دریافت نشده؛ هیچ درخواست زندهٔ Telegram، `setWebhook` یا پیام آزمایشی ارسال نشده است.
- webhook، moderation queue/worker، publisher و Owner MTProto عمداً خاموش/ناقص‌اند. این محصول در این مرحله برای ingest/review/publish عملیاتی نیست.
- Vercel deployment/source هنوز تنظیم نشده؛ چهار env production مربوط به DB/runtime auth و origin/RP ثبت شده‌اند. `PANEL_BOOTSTRAP_KEY` عمداً unset است و Owner باید آن را مستقیم در Vercel sensitive settings وارد کند. برای deploy باید source به روش پشتیبانی‌شده به project برسد؛ `vercel.json` روی `fra1` است و domain/env پس از deploy باید verify شوند.

جزئیات: `docs/implementation-status-fa.md`, `docs/phase-zero-fa.md`, `docs/security-baseline-fa.md`, `docs/ux-acceptance-fa.md`.
