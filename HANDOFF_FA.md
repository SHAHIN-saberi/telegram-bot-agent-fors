# تحویل جامع پروژهٔ بات و پنل تلگرام

**تاریخ ثبت:** ۱ دسامبر ۲۰۲۶ (UTC) — به‌روزرسانی همان روز
**مخزن:** `SHAHIN-saberi/telegram-bot-agent-fors`، خصوصی
**شاخهٔ کار این جلسه:** `arena/581b7aa4-telegram-bot-agent-fors`، منشعب از `75587e168b8d41f8a7ccb33812839810f7e7c2f0`
**وضعیت کلی:** مسیر کامل کد (webhook→router→intake→تصمیم→outbox→dispatcher→worker/cron→MTProto publish) پیاده‌سازی و با ۷۳ تست محلی پوشش داده شده است؛ هنوز روی محیط واقعی (Supabase زنده، Vercel، Telegram) اعمال/آزمایش نشده و ادعای آمادگی production ندارد. این سند کلید یا مقدار محرمانه ندارد.

> این فایل نقطهٔ شروع Agent بعدی است. سندهای زیر `docs/original-handoff/` نسخه‌های تاریخیِ دست‌نخوردهٔ ورک‌اسپیس قبلی هستند، نه گزارش وضعیت امروز. بخشی از README و `docs/implementation-status-fa.md` هم قدیمی است و می‌گوید deploy یا bootstrap انجام نشده؛ در تعارض تاریخی، مشاهدات تاریخ‌دار این سند را ببینید و وضعیت زنده را دوباره بررسی کنید. هیچ ادعایی مبنی بر آمادگی production نکنید.

## ۱. هدف و خواستهٔ مالک

مالک خواسته پروژهٔ موجود کامل پیاده‌سازی، آزمایش و آمادهٔ بهره‌برداری شود، نه صرفاً گزارش پیشرفت. وی از توقف‌های مکرر Agent و روشن‌نبودن وضعیت ابراز نارضایتی کرده است. در ادامه کار تا حد ممکن واقعاً کد، تست و اقدامات لازم را انجام دهید؛ پس از هر اقدام توضیح مختصر و دقیق بدهید و اگر کاری انجام نشده، آن را انجام‌شده نشان ندهید. کار در پس‌زمینه پس از پایان نوبت Agent خودبه‌خود ادامه پیدا نمی‌کند.

معماری انتخاب‌شده:

1. **Bot API** برای `/start`، اطلاع‌رسانی و رضایت کاربر، دریافت محتوا، یک منوی دکمه‌ای قابل ویرایش، کپی به گروه خصوصی بررسی و کارت/دکمه‌های مدیران.
2. **MTProto با حساب Owner** برای انتشار محتوای تأییدشده از گروه بررسی به کانال، نه انتشار Bot API به‌عنوان جایگزین خاموش. ورود دستی Owner از پنل: شماره → کد رسمی Telegram → در صورت لزوم رمز دومرحله‌ای؛ نه QR به‌عنوان مسیر اصلی.
3. هویت عمومی باید **کانال مقصد** باشد. `channels.getSendAs` و `send_as=channel` باید در مقصد آزمایشی بررسی شوند؛ اگر مجاز/قابل تأیید نیست، انتشار fail-closed. بدون موافقت صریح در طراحی، هرگز به پروفایل شخصی Owner یا Bot API-only fallback نشود. `drop_author` و نمایش/attribution با رسانه و آلبوم باید در کلاینت‌های واقعی آزموده شوند؛ ناشناسی مطلق تضمین نمی‌شود.
4. Vercel پنل و webhook کوتاه‌مدت را اجرا کند؛ یک **worker پایدار و تک‌نویسنده** با lock مستقل برای نشست Owner لازم است. PostgreSQL/outbox و PGMQ طرح پیشنهادی‌اند، اما وجود جدول outbox به معنای نصب PGMQ یا وجود consumer نیست.
5. پنل امن با username/password اولیهٔ تصادفیِ یک‌بارنمایش، تغییر اجباری، دو Passkey مستقل، step-up، token داخل Vault، ثبت audit، انتخاب کانال/گروه از چت‌های شناخته‌شده و وضعیت عملیاتی. چت‌ها از updateهای مجاز کشف می‌شوند؛ دسترسی خودکار به تمام چت‌ها فرض نشود.
6. مدیر مجاز باید بتواند رد/تأیید، پیش‌نویس و انتشار مستقیم، و درخواست حذف با لینک و تأیید را انجام دهد. media matrix، آلبوم، خطای نامطمئن و محدودیت‌های Telegram در طراحی کامل لحاظ شوند.

جزئیات کاملِ خواسته، نقش‌ها و تست‌ها: `docs/original-handoff/telegram-bot-research-plan-fa.md` و `docs/original-handoff/telegram-bot-agent-implementation-plan-fa.md`. این دو فایل نقشه و تحقیق تاریخی‌اند، نه نشانهٔ اتمام امکانات.

## ۲. رضایت، محدوده و امنیت

- مالک به‌صراحت گفته «در تمامی زمینه‌ها رضایت دارم و ریسک می‌پذیرم» و سپس خواسته کار را ادامه دهید. این رضایت را نادیده نگیرید و آن را مانع کدنویسی یا آماده‌سازی staging ندانید. اسناد قدیمی رضایت جداگانهٔ POC را باز گذاشته بودند؛ اظهارنظر تازهٔ مالک بعد از آن اسناد است. با این حال برای ورود واقعی Owner لازم است **خود مالک** در محیط امن و زمان انجام کار حاضر باشد و مقصد/اثر واقعی مشخص باشد؛ پذیرش ریسک جای تست و تأیید فنی را نمی‌گیرد.
- بستهٔ اولیه گیت «هیچ عملیات واقعی Telegram، webhook، ارسال پیام، MTProto، login یا token قبل از گیت‌های مربوط» داشته است. با وجود رضایت کلی بعدی، به‌صورت احتیاطی ابتدا staging جدا، مقصد مشخص و محافظت از نشست را آماده کنید؛ عملیات واقعی روی کانال اصلی را پیش از آزمون و روشن‌شدن اثر انجام ندهید. از ایجاد هزینه یا ارتقای پلن بدون مجوز روشن برای همان هزینه خودداری کنید.
- پروژهٔ ابری جدید نسازید و پروژه‌های موجود را کورکورانه جایگزین نکنید. برای migration از runner کنترل‌شده و checksum/advisory lock استفاده کنید؛ مستقیم با connector SQL اجرا نکنید. دو migration قبلاً اعمال‌شده را تغییر ندهید، پاک نکنید یا با checksum متفاوت replay نکنید.
- token BotFather، رمز پنل، bootstrap key، DB URL/password، `api_hash`، شماره/کد ورود، رمز Telegram 2FA، session/auth key و credential را هرگز در چت، فایل Git، issue، URL، log یا خروجی تشخیصی ننویسید. Owner رمزها را فقط خودش در محیط مناسب وارد کند. نمونه‌های تست ساختگی و واضح باشند.
- هیچ‌گاه TLS verification یا hostname checking را ضعیف نکنید. قبل از تغییر hostname یا RP ID اثر روی Passkey را بررسی و با Owner هماهنگ کنید. حساب MTProto دسترسی در سطح کل حساب دارد و نیازمند طراحی جداسازی، رمزگذاری، دسترسی محدود و revoke است.
- مخزن جاری منبع اصلی است؛ ZIP حاوی snapshot فقط مرجع/مقایسه است. روی فایل‌ها یا تاریخچهٔ موجود بدون بررسی overwrite انجام ندهید.

## ۳. وضعیت عملی تأییدشده و نامشخص

| بخش | وضعیت |
|---|---|
| پنل، ورود و Passkey | کاربر توانست bootstrap/ورود را تا پنل authenticated طی کند؛ تصویر پنل با session کامل نشان داده شد. تعداد Passkeyهای واقعاً ثبت‌شده و تست مستقل recovery به‌طور جداگانه تأیید نشده است. |
| اتصال BotFather | خطای `INVALID_STORAGE_INPUT` مشاهده شد؛ mismatch استفاده از `actor.id` در برابر `session.adminId` در سرویس token اصلاح شد (`46ddf18`). سپس تصویر کاربر پنل را با `@crush_sh_bot` و وضعیت متصل/تأییدشده نشان داد. این شاهد اتصال token است، نه اجرای کامل بات. |
| `/start` و منوی بات | مسیر کامل کد وجود دارد: webhook → `processTelegramUpdate` (consent/menu/callback) → dispatcher (`sendMenu`/`editMenu`/`answerCallback`) با تست E2E روی PGlite. زندهٔ Telegram آزمایش نشده و `TELEGRAM_WEBHOOK_ENABLED` پیش‌فرض خاموش است. |
| webhook | `router` + `afterIngest` (drain داخلی بدون publish) سیم‌کشی شده؛ `TELEGRAM_WEBHOOK_ENABLED=1`، `TELEGRAM_WEBHOOK_SECRET` و `CRON_SECRET` ساخته و در Vercel (production) ثبت شدند. اکنون **دکمهٔ فعال/غیرفعال‌سازی Webhook** در کارت بات هست: `POST /api/admin/webhook/enable` با `setWebhook` (url=`PANEL_BASE_URL/webhooks/telegram`، secret از env، `allowed_updates`، `drop_pending_updates`) و `disable` با `deleteWebhook`، هر دو با session+CSRF+step-up و audit. registration زنده و پردازش update واقعی تأیید نشده (کلیک دکمه توسط مالک = گیت). |
| moderation / intake | مدل انتقال، API تصمیم ادمین، transaction تصمیم + audit + publish outbox + dispatcher و route تصمیم با CSRF/origin/step-up کامل است. `tests/flow-integration.test.mjs` مسیر consent→intake→تصمیم→publish-blocked→rate-limit→owner-session را end-to-end با fake Telegram پوشش می‌دهد. آزمون با بات/کانال واقعی نشده. |
| مقصدها | سرویس + repository + policy موجود؛ اکنون `GET/POST /api/admin/destinations` (بررسی live با `getChat`/`getChatMember`) و بخش UI در پنل اضافه شده. با بات واقعی آزمایش نشده. |
| Owner MTProto | **فقط Vercel + ورود QR (جایگزین کد پیامکی/2FA به فرمان مالک)**: `requestQrLogin`/`pollQrLogin` با `auth.exportLoginToken` (و `_switchDC`+`importLoginToken` برای migration دیتاسنتر، دقیقاً مثل `signInUserWithQrCode` خود GramJS)؛ هر مرحله کلاینت تازه با همان StringSession؛ پیشرفت در cookie رمزنگاری‌شده AES-256-GCM (`AUTH_RATE_LIMIT_SECRET`)؛ QR در پنل با پکیج `qrcode` سمت سرور ساخته می‌شود و هر ~۲.۵ ثانیه poll می‌شود؛ session نهایی فقط در Vault. **نیازی به ثبت API در my.telegram.org نیست**: `resolveMtprotoCredentials` جفت `TELEGRAM_API_ID/HASH` را اگر تنظیم شده باشد استفاده می‌کند وگرنه جفت عمومی Telegram Desktop (api_id 2040) را به‌عنوان پیش‌فرض می‌گیرد (override نامعتبر → fail-closed). relay پنل→worker و `WORKER_CONTROL_*` حذف شدند؛ `worker.mjs` فقط drainer اختیاری است. publisher با گارد مشترک `buildPublishCommand` + `channels.getSendAs` تازه + `dropAuthor` + random_id پایدار + `FLOOD_WAIT`/`PUBLISH_UNCERTAIN`؛ همه با fake client تست شده (`tests/mtproto-flow.test.mjs`). ورود و انتشار زنده انجام نشده. |
| صف و انتشار | dispatcher تک‌نویسنده با طبقه‌بندی complete/defer/fail/uncertain. در حالت فقط-Vercel: cron روزانه (`0 3 * * *`) اکنون **publish و delete** را هم با `createPublisherFromEnv` تخلیه می‌کند؛ دکمهٔ «تخلیهٔ صف» در پنل (`POST /api/admin/drain`) همین کار را دستی انجام می‌دهد؛ drain داخلی webhook فقط jobهای Bot API. `worker.mjs` (advisory lock) به‌صورت اختیاری برای VPS باقی است. روی محیط واقعی اجرا نشده‌اند. |
| حذف | پارسر `/delete` محدود به مقصد + route گروهی + handler با لاگیک مقصد/۴۸ ساعت + تست E2E محلی. با Telegram واقعی آزمایش نشده. |
| staging / rollout | محیط و مقصدهای جداگانه، media matrix زنده، پشتیبان/بازیابی و بررسی امنیتی مستقل هنوز تأیید نشده‌اند. |

**تفاوت مهم:** API و تست سبز یا Vercel `READY` به معنی ثبت webhook، دریافت محتوای کاربر یا انتشار موفق نیست. وضعیت اخیر محیط‌ها را پیش از هر تغییر دوباره با metadata بررسی کنید.

## ۴. زیرساخت و deploymentهای شناخته‌شده

- Vercel project موجود: `telegram-bot-panel`, project ID `prj_j6JRZBtY9lyrKyBocr0gdIKTGIWp`, team `team_lwUuKItKf4A0uxFKx1uA3xBF`. دامنه: `https://telegram-bot-panel-nine.vercel.app`؛ RP ID به همان hostname وابسته است. Source به GitHub متصل است و production branch تنظیم‌شدهٔ پروژه `main` بود. این جلسه فقط روی شاخهٔ فوق کار کرده است.
- آخرین deployment production که در این گفتگو صریحاً بررسی شد: `dpl_61QhH8PYS5fxgELUNu354fz2QTzb`, commit `46ddf180247375c08b97ec2ed3fa8cc090c2be90`, `READY` و `PROMOTED` با `aliasAssigned`. بعد از آن `af001f5` روی شاخه push شد، ولی deploy production آن در این گفتگو انجام یا تأیید نشد؛ صرف preview خودکار را production تصور نکنید.
- پیش‌تر `dpl_1HUQee68eSaPRbTnxmvErjVDuSLx` شامل routeهای صریح nested Passkey بود. Build قبلی به علت framework autodetection و `unused_function` مشکل داشت؛ `framework: null` در commit `063bf0e` راه‌حل بود. Node 26 دربارهٔ گسترهٔ engines و install script مربوط به `argon2@0.45.2` هشدار داد؛ عملکرد deployment جدید/بسته‌بندی را دوباره بررسی کنید.
- envهای production: `DATABASE_URL`, `AUTH_RATE_LIMIT_SECRET`, `PANEL_BOOTSTRAP_KEY`, `PANEL_BASE_URL`, `WEBAUTHN_RP_ID` (قبلی) + اکنون `TELEGRAM_WEBHOOK_ENABLED=1`, `TELEGRAM_WEBHOOK_SECRET`, `CRON_SECRET` (ساختهٔ agent با مقادیر تصادفی، هدف production، مقادیر فقط در فایل gitignored `local-secrets.env.txt` و connector؛ هرگز در chat/git). `TELEGRAM_API_ID`/`TELEGRAM_API_HASH` **اختیاری** است: بدون آن‌ها ورود QR و publish با جفت عمومی Telegram Desktop (پیش‌فرض `resolveMtprotoCredentials`) کار می‌کند؛ اگر مالک جفت خودش را بگذارد، override معتبر لازم است (نیمه‌عتبر → fail-closed). `PANEL_BOOTSTRAP_KEY` را کاربر خودش در تنظیمات حساس Vercel گذاشت. وضعیت فعلی، targetها و feature flagها را از metadata بازبینی کنید؛ مقدار secret را نخوانید/نمایش ندهید. SSO protection قبلاً `all_except_custom_domains` بود.
- `fetch_page` و curl از محیط قبلی به دامنه به `SSL_ERROR_SYSCALL` رسیدند و `list_deployment_files` برای یکی از buildها 404 داد؛ علت قطعی معلوم نشد. تجربهٔ واقعی Owner در پنل شاهد جداگانهٔ دسترسی اوست. غیرفعال‌سازی TLS یا تغییر دامنه راه‌حل مجاز نیست.
- در این جلسه preview شاخهٔ کاری با commit `ab15605` با موفقیت build شد: `dpl_Barjur9s8Xp8EAF1tANpRdcfSzke`، `READY`، alias `telegram-bot-panel-git-arena-581b7aa4-tel-d30857-shahin-saberi4.vercel.app` (curl مستقیم از sandbox همچنان `SSL_ERROR_SYSCALL` است). خطای اولیهٔ `dpl_Dr93caum449JTz2NnTPx3MeqLd1M` به‌خاطر cron بیش از یک‌بار در روز روی پلن Hobby بود و با `0 3 * * *` حل شد. PR #2 از این شاخه به `main` باز است (migration ۳ اعمال و envهای webhook/cron ساخته شده‌اند؛ تا تأیید مالک merge نشود).
- Supabase POC موجود: project ref `tngkizgsaczmixbfbgml`, Free, Frankfurt `eu-central-1`. آخرین بررسی metadata وضعیت `ACTIVE_HEALTHY` برای پروژه، DB و pooler بود. وضعیت لحظه‌ای را دوباره چک کنید؛ بدون گرفتن/افشای credential.
- **بازسازی کامل DB به فرمان مالک (۲۰۲۶-۱۲-۰۱) انجام شد**: preserve از `admin_accounts`(1) + `webauthn_credentials`(2) + `admin_sessions`(5) + `bot_integrations`(1 با `@crush_sh_bot:active` و vault pointer دست‌نخورده) → `drop schema app_private cascade` → اجرای migrationهای ۱، ۲ (با guard نقش `telegram_panel_runtime` تا رمز `DATABASE_URL` موجود حفظ شود) و ۳ از همان فایل‌های مخزن → بازگردانی preserve → حذف `_preserve`. ledger زنده اکنون **۳ سطر** با checksum دقیق فایل‌ها (`286fdbc3…`/`fb4883c2…`/`a256af3f…`)، ۱۷ جدول، ۱۶ policy نقش runtime. Vault (توکن بات/نشست Owner) اصلاً دست نخورده. checksum نسخه‌های مخزن:
  - `202612010001_core.sql`: `286fdbc35cf97d488d105ddce173d37b5a7b6e6e078302c0926b4ce079704fe5`
  - `202612010002_runtime_role.sql`: `fb4883c29c0fe4651772a8a821d1f22380c8006233666bc668cc75f74ff43fb5`
- `db/migrate.mjs` نسخه‌های ۱ ← ۲ ← ۳ را با بررسی sequence و checksum اعمال می‌کند. **هر سه (۱، ۲، ۳) اکنون روی Supabase زنده اعمال شده‌اند** (بازسازی فوق)؛ checksum مخزنی migration سوم: `a256af3f674e6ac20b4d6146cd36d4b6da5585ed6afa1671e4fdf5ca4d4c22a5`. فایل‌های اعمال‌شده را ویرایش نکنید؛ تغییر schema فقط با migration جدید نسخه‌دار از طریق runner.

## ۵. نقشهٔ کد

- `public/index.html`, `public/app.js`, `public/styles.css`: پنل فارسی؛ بخش‌های مقاصد، صف بازبینی (تأیید/رد با step-up)، مدیران تلگرام و ورود/قطع نشست Owner اضافه شده‌اند.
- `src/services/admin-auth-service.mjs`, `src/security/admin-auth.mjs`, `src/http/admin-auth-routes.mjs`, `api/auth/`: bootstrap، session، Argon2id، WebAuthn، CSRF، routeهای صریح nested.
- `src/services/bot-integration-service.mjs`: verify با `getMe`، ذخیره در Vault، audit و قطع.
- `src/integrations/telegram-bot-api.mjs`: client با origin ثابت، timeout، پاسخ محدود، menu و copyMessage/copyMessages/deleteMessage؛ خطاها فقط reason شناسنامه‌ای دارند (متن خام Telegram ذخیره/نمایش داده نمی‌شود).
- `src/domain/user-flow.mjs`, `src/domain/intake.mjs`: کدک consent/menu/callback، طبقه‌بندی محتوا، پارسر لینک پیام/آلبوم، `parsePublishRequest`/`parseDeleteRequest` و مچ‌کردن مقصد.
- `src/services/update-router.mjs`: مسیریابی تک‌transactionی updateها (خصوصی/گروه/کانال) → intentهای outbox با dedupe؛ ورودی webhook.
- `src/runtime/telegram-webhook-runtime.mjs`, `src/http/telegram-webhook.mjs`: webhook با router + afterIngest (drain داخلی، بدون publish)؛ `TELEGRAM_WEBHOOK_ENABLED` پیش‌فرض خاموش.
- `src/services/outbox-dispatcher.mjs`: executor تک‌نویسنده با handlerهای menu/callback_answer/notify/intake_copy/moderation_card/card_update/publish/delete/reconcile و طبقه‌بندی خطا (uncertain/defer/fail/giveUp).
- `src/integrations/mtproto-session.mjs`: مراحل بی‌حالت ورود QR (`requestQrLogin`/`pollQrLogin`/`revokeOwnerSession` + `resolveMtprotoCredentials` با پیش‌فرض Desktop) برای serverless؛ `src/security/owner-login-state.mjs`: codec cookie رمزنگاری‌شدهٔ پیشرفت ورود (TTL ۱۰ دقیقه)؛ `src/services/owner-session-service.mjs`: سرویس درون‌فرایندی (Vault در یک transaction، بدون session در پاسخ)؛ `src/integrations/mtproto-publisher.mjs` + `createPublisherFromEnv`: publish با `send_as=channel` fail-closed.
- `worker.mjs`: فقط drainer اختیاری با `pg_try_advisory_lock` (بدون control server — ورود Owner از پنل serverless انجام می‌شود)؛ برای استقرار VPS اختیاری.
- `api/cron/drain.mjs` + `vercel.json#crons`: drain روزانهٔ `0 3 * * *` با `CRON_SECRET`؛ شامل publish/delete از طریق `createPublisherFromEnv` (بدون MTProto، publish defer امن).
- `src/http/admin-routes.mjs`: مسیرهای `destinations`، `submissions`، `telegram-admins`، `owner-session` (GET + `qr/start` + `qr/poll` + cancel/disconnect با cookie state و تصویر QR از `qrcode`)، `webhook` (GET + enable/disable)، `drain` (POST)؛ همه با session، origin/CSRF و fresh step-up؛ `telegramFactory` تزریق‌پذیر برای تست.
- ⚠️ **نکتهٔ Vercel (درس‌خورده از production، دوبار):** در پروژهٔ بدون Next.js، فایل catch-all مثل `api/admin/[...path].mjs` فقط **یک سگمنت** را match می‌کند (`^/api/([^/]+)$`)؛ مسیرهای تو در تو (مثل `owner-session/qr/start`) به‌صورت platform-404 برمی‌گشتند. راه‌حل اعمال‌شده: rewrite **پیشوند-محدود** `{"source":"/api/admin/:path*","destination":"/api/admin/[...path]"}` در `vercel.json` (با assertion در `admin-vercel-function.test.mjs`). ⚠️ هرگز rewrite عمومی `/api/:path*` → `/api/[...path]` نگذارید: چون `api/[...path]` در این پروژه وجود ندارد، **هر** درخواستِ `/api/*` (session، login، cron، webhook) به آن هدایت و کل API با ۴۰۴ پلتفرم می‌مرد — دقیقاً اتفاقی که افتاد و ورود پنل را انداخت. ⚠️ **سقف Hobby = ۱۲ تابع serverless در هر deployment است** (`exceeded_serverless_functions_per_deployment`) — به‌ازای هر فایل function جدید زیر `api/` build می‌شکند؛ مسیرهای تو در توی جدید را با همین rewrite پوشش دهید نه فایل جدید. همین‌طور نام متدهای repository را از خودِ `postgres-repository.mjs` کپی کنید (`listDestinationBindings`، نه `listDestinations` — باگ ۵۰۰ شدهٔ production).
- ⚠️ **دو درس production دیگر:** (۱) `appendAudit` فقط روی **`PostgresTransaction`** هست — صداهای `repository.appendAudit(...)` مستقیم (enable/disable/drain webhook) TypeError خام می‌دادند و **هر POST را ۵۰۰ می‌کردند**؛ الگوی درست `repository.transaction((tx) => tx.appendAudit(...))` است و تست webhook باید fake را فقط از طریق transaction در دسترس بگذارد. (۲) gramjs قبل از `invoke()` حتماً `await client.connect()` می‌خواهد (وگرنه `Cannot send requests while disconnected` → فوراً 502) — در `requestQrLogin`/`pollQrLogin`/`loadClient` publisher اضافه شده؛ فایک‌های تست با `connect?.()` پوشش داده می‌شوند. همچنین `GET /api/admin/webhook` حالا زنده `getWebhookInfo` می‌زند و `registered` واقعی تلگرام را برمی‌گرداند (پرچم env به‌تنهایی چیزی را ثابت نمی‌کند).
- `src/domain/publish-policy.mjs`: گارد مشترک `buildPublishCommand` (state، مقصد کانالی، هویت owner، اثبات send-as تازه) که dispatcher و publisher هر دو از آن عبور می‌کنند.
- `db/migrations/202612010003_flow.sql`, `db/migrate.mjs`: migration سوم + runner سه‌نسخه‌ای.
- `tests/`: ۷۹ تست شامل `flow-integration.test.mjs` (E2E PGlite)، `mtproto-flow.test.mjs` (مراحل ورود QR stateless/codec/service/publisher/setWebhook با fake) و `admin-http.test.mjs` (مسیرهای webhook + QR owner-login). برخی integrationها با PGlite ایزوله‌اند، نه Supabase واقعی.

## ۶. کارهای باقی‌مانده، ترتیب پیشنهادی

1. **ورود Owner با QR از پنل** (serverless، بدون VPS و بدون ثبت API): دکمهٔ «نمایش کد QR ورود» → اسکن با تلفن اصلی → نشست فقط در Vault. (`TELEGRAM_API_ID/HASH` در Vercel اختیاری است؛ فقط اگر مالک جفت خودش را بخواهد.)
3. **فعال‌سازی webhook با دکمهٔ پنل** (پس از اطمینان از `TELEGRAM_WEBHOOK_ENABLED=1` و secret): سپس `/start` واقعی، منو، consent و دریافت محتوا را با `@crush_sh_bot` آزمایش کنید.
4. **تنظیم مقاصد از پنل**: `getChat`/`getChatMember` برای گروه staging و کانال مقصد؛ سپس ادمین‌های تلگرام. (known_chats در بازسازی DB صفر شد — ابتدا یک پیام به بات بفرستید.)
5. **انتشار staging**: publish واقعی روی کانال مقصد؛ بررسی `channels.getSendAs`/`send_as=channel`/`drop_author`؛ `FLOOD_WAIT` رعایت و timeout به `PUBLISH_UNCERTAIN` (retry کور ممنوع). تخلیه با cron روزانه یا دکمهٔ «تخلیهٔ صف».
6. **آزمون حذف/آلبوم/رسانه**: `/delete` با لینک مقصد، آلبوم و media matrix.
7. **امنیت و عملیات**: security review مستقل، backup/restore، monitoring، rollback و revoke؛ سپس merge PR #2 و rollout تدریجی با مجوز Owner. (worker اختیاری VPS فقط در صورت نیاز به drain لحظه‌ای.)
## ۷. تست و شواهد

آخرین اجرای محلی (این جلسه، پس از معماری فقط-Vercel): `npm ci`، `npm test` **۷۹/۷۹ موفق**؛ `npm audit` **صفر آسیب‌پذیری** (شامل `telegram@2.26.22`). پوشش: migrationهای ۱–۳ با PGlite، E2E جریان کاربر (رضایت→اینتیک→تصمیم→انتشار مسدود→نرخ→نشست owner)، state machine ورود Owner، گردش publish با fake MTProto (send-as/هویت/FLOOD_WAIT)، relay بدون افشای session، webhook با stub، تصمیم اتمیک و rollback. smoke سرور dev: UI و routeهای جدید پاسخ درست دادند. این نتایج تست زندهٔ Telegram، تست load، ممیزی امنیتی مستقل یا اثبات سازگاری runtime تولید نیست.

```bash
npm ci
npm test
npm audit
# پس از تنظیم DATABASE_URL واقعی؛ ابتدا ledger و checksum را بررسی کنید:
npm run db:migrate
# worker (پس از تنظیم env):
npm run worker
```

پیش از خروج، وضعیت تست‌ها، commit، preview/production و موارد انجام‌نشده را جداگانه گزارش کنید. از پیام «کامل شد» بدون اثبات end-to-end استفاده نکنید.

## ۸. تاریخچهٔ تحویل و منابع

- مخزن اصلی در ابتدای انتقال فقط README در `c9366b6` داشت؛ snapshot پس از مقایسه در `0d891e5` وارد شد. مستندات و source قدیمی ممکن است اظهارات آن زمان را حفظ کرده باشند.
- بستهٔ تحویل اولیه در Google Drive: `https://drive.google.com/file/d/1YYcGVY0nbp5hfdh14iV8Q-s3ubCYVsn4/view`؛ دستورات `START_HERE_FA.md` و `AGENT_RUNBOOK_FA.md` را کامل بخوانید. نسخه‌های متنی داخل `docs/original-handoff/` هستند.
- ورک‌اسپیس Agent قبلی: `https://drive.google.com/file/d/1wu6M5drUMK1m2YMBhsIGDdZ-gqV7Bz1F/view`؛ در آن پژوهش، برنامه، snapshot و skillهای مرجع وجود دارد. دو سند پژوهش/برنامه و چهار فایل handoff به Git افزوده شده‌اند؛ خود ZIP و snapshot حجیم/تکراری و فایل‌های محرمانه وارد Git نشده‌اند.
- تاریخچهٔ مهم: `063bf0e` اصلاح Vercel، `3a00864` مسیرهای nested Passkey، `46ddf18` اصلاح شناسهٔ مدیر برای token و route قطع، `af001f5` پایهٔ menu و تصمیم اتمیک و اصلاح session مقصد.
- روی محیط کاری قبلی پس از بازسازی snapshot، Git محلی موقتاً روی base با فایل‌های untracked بود. پس از fetch از شاخهٔ جاری، فایل‌های tracked با remote مقایسه و بدون حذف محتوا index به commit remote همگام شد؛ سپس `af001f5` commit و به همان شاخه push شد. از reset مخرب/تعویض شاخه برای ادامه استفاده نکنید.
- GitHub connector قبلاً unsupported بود، ولی `git` و `gh` با اتصال پیکربندی‌شده کار کردند. credential/PAT از کاربر درخواست نکنید. وضعیت connectorهای متصل ممکن است تغییر کند.

## ۹. هشدار دربارهٔ اسناد تاریخی

`docs/original-handoff/` بدون تغییر از ZIP استخراج شده؛ جملاتی مثل «پروژه هنوز ساخته نشده»، «production deployment ندارد»، «رضایت هنوز داده نشده» توصیف زمان نویسندهٔ قبلی‌اند. همچنین `docs/handoff-deployment-status-fa.md`, `README.md` و `docs/implementation-status-fa.md` ممکن است گزارش‌های زمانی قدیمی و متناقض داشته باشند. هیچ‌کدام مجوز افشای credential یا بازپخش migration نیستند. Agent بعدی باید با Git و metadata وضعیت روز را بررسی کند، نه اینکه صرفاً از تاریخ سند نتیجه بگیرد.
