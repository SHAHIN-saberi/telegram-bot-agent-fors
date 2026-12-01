# مبنای امنیتی پنل

## تصمیم‌های credential و access

| مورد | پیاده‌سازی/سیاست | کنترل لازم | ممنوع |
|---|---|---|---|
| Bootstrap مدیر | `PANEL_BOOTSTRAP_KEY`، username/password تصادفی یک‌بارمصرف، Argon2id | Origin check، مقایسهٔ constant-time، advisory lock/claim اتمیک، rate-limit، audit؛ هر دو credential در اولین ورود rotate می‌شوند | کلید پیش‌فرض در source، log/build، فایل عمومی یا چت |
| Passkey مدیر | WebAuthn اجباری؛ دو credential متمایز، دومی برای recovery | RP ID و origin از hostname دقیق HTTPS؛ challenge ذخیره‌شده، ۵ دقیقه، یک‌بارمصرف و bound به session/account؛ `userVerification=required`; step-up حداکثر ۱۰ دقیقه | اعتباردهی سمت browser، reuse challenge، اعتماد به forwarded headers، ادعای استقلال فیزیکی بدون آزمون |
| نشست مدیر | session token تصادفی؛ فقط hash در Postgres | cookie `HttpOnly`, `Secure`, `SameSite=Strict`, `Path=/`; CSRF double-submit/hash و origin validation؛ session rotation پس از login و credential rotation | localStorage/sessionStorage، URL یا cookie قابل‌خواندن برای session |
| Bot API token | فقط فرم پنل؛ `getMe` و Supabase Vault | superadmin + full session + step-up + CSRF؛ metadata/audit اتمیک؛ token بعد از ارسال پاک؛ response فقط status/username | chat، browser storage، URL، log، analytics، plain DB، env یا response |
| Telegram webhook | خاموش‌پیش‌فرض | فقط پس از staging: secret مستقل، body محدود، transaction/dedupe، payload hash و metadata حداقلی | روشن‌کردن در deploy اولیه، ذخیرهٔ update کامل یا خاموش‌کردن secret check |
| Telegram login/2FA و Owner MTProto | هنوز پیاده‌سازی نشده | فقط پس از POC/staging و رضایت صریح Owner؛ تطبیق Owner ID و publisher تک‌نویسنده | DB/log/queue/browser برای code/2FA/session، retry خودکار یا fallback به پروفایل شخصی |
| مقصدها و انتشار | domain policy/test موجود؛ UI/server route عملیاتی هنوز ندارد | فقط registry چت‌های مشاهده‌شده؛ پیش از bind `getChat` و permission verify؛ staging/prod جدا؛ `send_as=channel` و audit/step-up | chat ID مورد اعتماد از browser، discovery خیالی یا انتشار به‌نام Owner |

## قرارداد Bootstrap

1. Bootstrap فقط با key سروری فعال است و یک‌بار claim می‌شود؛ key از header می‌آید، نه query/body. مقایسه constant-time است و rate limit روی HMAC bucketها اعمال می‌شود.
2. ایجاد مدیر و نشست موقت در transaction با advisory lock انجام می‌شود. username/password با CSPRNG ساخته می‌شوند؛ فقط hash password در DB می‌ماند. پاسخ `no-store` است و credentialها یک‌بار نمایش داده می‌شوند.
3. اولین نشست فقط اجازهٔ تعویض username/password و ثبت دو Passkey را می‌دهد. با دو credential و user verification، session سطح full می‌گیرد. آزمون recovery با device/key فیزیکی جدا هنوز لازم است.
4. Owner، `PANEL_BOOTSTRAP_KEY` را خودش در Vercel `sensitive` env می‌گذارد؛ این مقدار نباید در source، HTML، build، logs یا گفتگو باشد. account reset/recovery هنوز route ندارد.

## قرارداد token و Vault

- فقط `POST /api/admin/bot-token`؛ JSON تا 16 KB، same-origin، CSRF و step-up. error Telegram فقط کد عمومی دارد و URL دارای token هرگز log/برگردانده نمی‌شود.
- ابتدا `getMe`، سپس wrapper محدود `app_private.create_bot_vault_secret`; metadata/status/audit در transaction عوض می‌شود. token خام نه در جدول app-private و نه audit نوشته می‌شود.
- runtime login دسترسی مستقیم به `vault.secrets` و `vault.decrypted_secrets` ندارد؛ فقط `SECURITY DEFINER` wrapperهای create، read-active و delete-unreferenced را اجرا می‌کند. delete به secret با نام ثابت `telegram_bot_token` و بدون reference محدود است.
- rotation ابتدا token جدید را فعال می‌کند و سپس secret قبلی را حذف می‌کند؛ failure پاک‌سازی ممکن است orphan secret بگذارد ولی secret فعال نمی‌شود. wrapperهای واقعی Vault با secret ساختگی smoke-test شدند و secret آزمایشی حذف شد. Bot token واقعی هنوز وارد/آزمایش نشده است.

## اتصال DB و Vercel

- Supabase POC با PostgreSQL 17.12 در Frankfurt (`eu-central-1`) provision شده؛ app-private schema با دو migration نسخه‌دار ساخته شده. ۱۴ جدول app-private RLS فعال دارند.
- runtime DB login `telegram_panel_runtime` است: `NOSUPERUSER`, `NOCREATEDB`, `NOCREATEROLE`, `NOBYPASSRLS`; فقط جدول‌های برنامه و sequence لازم دسترسی دارند. migration ledger برایش قابل‌خواندن نیست.
- `DATABASE_URL` در Vercel باید username به‌شکل `telegram_panel_runtime.<project-ref>` داشته باشد و از Supabase shared transaction pooler/port `6543` استفاده کند. URL project-owner فقط برای اجرای migration است و نباید به Vercel داده شود.
- `AUTH_RATE_LIMIT_SECRET` و `DATABASE_URL` در Vercel به‌صورت `sensitive` ثبت شده‌اند؛ `PANEL_BASE_URL`/`WEBAUTHN_RP_ID` روی domain تأییدشده `telegram-bot-panel-nine.vercel.app` تنظیم شده‌اند و پس از deployment باید دوباره verify شوند. `PANEL_BOOTSTRAP_KEY` عمداً unset است؛ Owner آن را خودش به‌صورت `sensitive` اضافه می‌کند. hostname از forwarded headers استنتاج نمی‌شود.
- Postgres TLS با CA رسمی Supabase pin‌شده در `db/supabase-prod-ca-2021.crt`, `rejectUnauthorized=true` و hostname validation برقرار می‌شود؛ تنظیم query string نمی‌تواند trust-store را جایگزین کند. اثر انگشت SHA-256: `80:70:25:AD:50:D4:ED:21:9D:2C:9C:7D:29:9C:00:4F:82:4E:B0:0C:F7:F6:5A:FE:F6:07:D0:7B:72:E6:CA:FA`.
- Vercel project و domain verified وجود دارند و چهار environment variable production تنظیم شده‌اند؛ هنوز source/deployment نیست. frame/security headers و WebAuthn باید روی deploy واقعی بازبینی شوند.

## Migration و rollout gates

1. قبل از migration، DB بررسی شد: پروژهٔ تازه و خالی بود و هیچ app schema/object یا دادهٔ برنامه‌ای نداشت؛ بنابراین backup/rollback plan برای empty POC ثبت شد. Migrationها فقط DDL افزایشی، role/policy/function و ledger هستند؛ SQL خارج از transaction/checksum استفاده نشد.
2. `202612010001_core` و `202612010002_runtime_role` از `db/migrate.mjs` با `MIGRATION_APPROVAL=telegram-bot-poc`, checksum، transaction و advisory lock اعمال شده‌اند. checksumها در `app_private.schema_migrations` ثبت‌اند. اجرای بعدی فقط با همان runner؛ SQL مستقیم یا تغییر checksum ممنوع.
3. `npm run db:migrate` dry-run است؛ در apply، `MIGRATION_DATABASE_URL` در shell باید به project-owner URL اشاره کند و هرگز در Vercel قرار نگیرد. اولین role provisioning به `PANEL_DATABASE_RUNTIME_PASSWORD` نیاز دارد؛ این secret در migration SQL/log/file قرار نمی‌گیرد. app/Vercel فقط از runtime role استفاده می‌کند.
4. بعد از deploy: hostname، env، DB health، auth/session/CSRF، bootstrap مدیر یک‌بار، دو Passkey روی دو credential/device و recovery واقعی را smoke-test کنید.
5. Security review مستقل WebAuthn origin/challenge، cookies، CSRF، rate-limit/lockout، bootstrap race، audit leakage، Vault permissions، secret scan، backup/restore لازم است.
6. Bot token را فقط Owner از فرم وارد و `getMe` را آزمایش کند. webhook registration، destination binding، queue/publish، MTProto و production rollout گیت‌های جدا با approvals/test/consent هستند و فعلاً خاموش می‌مانند.
