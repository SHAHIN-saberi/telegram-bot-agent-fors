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
| webhook | پیش‌فرض خاموش (`TELEGRAM_WEBHOOK_ENABLED`)، secret header، body bound، metadata و dedupe؛ اکنون `router` و `afterIngest` (drain داخل webhook، بدون publish) سیم‌کشی شده‌اند. registration زنده و پردازش update واقعی تأیید نشده است. |
| moderation / intake | مدل انتقال، API تصمیم ادمین، transaction تصمیم + audit + publish outbox + dispatcher و route تصمیم با CSRF/origin/step-up کامل است. `tests/flow-integration.test.mjs` مسیر consent→intake→تصمیم→publish-blocked→rate-limit→owner-session را end-to-end با fake Telegram پوشش می‌دهد. آزمون با بات/کانال واقعی نشده. |
| مقصدها | سرویس + repository + policy موجود؛ اکنون `GET/POST /api/admin/destinations` (بررسی live با `getChat`/`getChatMember`) و بخش UI در پنل اضافه شده. با بات واقعی آزمایش نشده. |
| Owner MTProto | کد کامل: state machine ورود (کد/2FA، بدون ذخیرهٔ رمز)، relay پنل→worker با secret، ذخیرهٔ session فقط در Vault از داخل worker، publisher با گارد مشترک `buildPublishCommand` + `channels.getSendAs` تازه در هر publish + `dropAuthor` + random_id پایدار + نقشه‌برداری `FLOOD_WAIT`/`PUBLISH_UNCERTAIN`؛ همه با fake client تست شده‌اند (`tests/mtproto-flow.test.mjs`). ورود و انتشار زنده انجام نشده. |
| صف و انتشار | dispatcher تک‌نویسنده با طبقه‌بندی complete/defer/fail/uncertain، `worker.mjs` با advisory lock و control server، و `api/cron/drain.mjs` (بدون publish) + `crons` در `vercel.json` وجود دارد. روی محیط واقعی اجرا نشده‌اند. |
| حذف | پارسر `/delete` محدود به مقصد + route گروهی + handler با لاگیک مقصد/۴۸ ساعت + تست E2E محلی. با Telegram واقعی آزمایش نشده. |
| staging / rollout | محیط و مقصدهای جداگانه، media matrix زنده، پشتیبان/بازیابی و بررسی امنیتی مستقل هنوز تأیید نشده‌اند. |

**تفاوت مهم:** API و تست سبز یا Vercel `READY` به معنی ثبت webhook، دریافت محتوای کاربر یا انتشار موفق نیست. وضعیت اخیر محیط‌ها را پیش از هر تغییر دوباره با metadata بررسی کنید.

## ۴. زیرساخت و deploymentهای شناخته‌شده

- Vercel project موجود: `telegram-bot-panel`, project ID `prj_j6JRZBtY9lyrKyBocr0gdIKTGIWp`, team `team_lwUuKItKf4A0uxFKx1uA3xBF`. دامنه: `https://telegram-bot-panel-nine.vercel.app`؛ RP ID به همان hostname وابسته است. Source به GitHub متصل است و production branch تنظیم‌شدهٔ پروژه `main` بود. این جلسه فقط روی شاخهٔ فوق کار کرده است.
- آخرین deployment production که در این گفتگو صریحاً بررسی شد: `dpl_61QhH8PYS5fxgELUNu354fz2QTzb`, commit `46ddf180247375c08b97ec2ed3fa8cc090c2be90`, `READY` و `PROMOTED` با `aliasAssigned`. بعد از آن `af001f5` روی شاخه push شد، ولی deploy production آن در این گفتگو انجام یا تأیید نشد؛ صرف preview خودکار را production تصور نکنید.
- پیش‌تر `dpl_1HUQee68eSaPRbTnxmvErjVDuSLx` شامل routeهای صریح nested Passkey بود. Build قبلی به علت framework autodetection و `unused_function` مشکل داشت؛ `framework: null` در commit `063bf0e` راه‌حل بود. Node 26 دربارهٔ گسترهٔ engines و install script مربوط به `argon2@0.45.2` هشدار داد؛ عملکرد deployment جدید/بسته‌بندی را دوباره بررسی کنید.
- در بررسی قبلی وجود envهای production با نام‌های `DATABASE_URL`, `AUTH_RATE_LIMIT_SECRET`, `PANEL_BOOTSTRAP_KEY`, `PANEL_BASE_URL`, `WEBAUTHN_RP_ID` تأیید شد، بدون افشای مقدار. `PANEL_BOOTSTRAP_KEY` را کاربر خودش در تنظیمات حساس Vercel گذاشت. وضعیت فعلی، targetها و feature flagها را از metadata بازبینی کنید؛ مقدار secret را نخوانید/نمایش ندهید. SSO protection قبلاً `all_except_custom_domains` بود.
- `fetch_page` و curl از محیط قبلی به دامنه به `SSL_ERROR_SYSCALL` رسیدند و `list_deployment_files` برای یکی از buildها 404 داد؛ علت قطعی معلوم نشد. تجربهٔ واقعی Owner در پنل شاهد جداگانهٔ دسترسی اوست. غیرفعال‌سازی TLS یا تغییر دامنه راه‌حل مجاز نیست.
- در این جلسه preview شاخهٔ کاری با commit `ab15605` با موفقیت build شد: `dpl_Barjur9s8Xp8EAF1tANpRdcfSzke`، `READY`، alias `telegram-bot-panel-git-arena-581b7aa4-tel-d30857-shahin-saberi4.vercel.app` (curl مستقیم از sandbox همچنان `SSL_ERROR_SYSCALL` است). خطای اولیهٔ `dpl_Dr93caum449JTz2NnTPx3MeqLd1M` به‌خاطر cron بیش از یک‌بار در روز روی پلن Hobby بود و با `0 3 * * *` حل شد. PR #2 از این شاخه به `main` باز است و تا اعمال migration ۳ و تنظیم envها merge نشود.
- Supabase POC موجود: project ref `tngkizgsaczmixbfbgml`, Free, Frankfurt `eu-central-1`. آخرین بررسی metadata وضعیت `ACTIVE_HEALTHY` برای پروژه، DB و pooler بود. وضعیت لحظه‌ای را دوباره چک کنید؛ بدون گرفتن/افشای credential.
- دو migration طبق گزارش بستهٔ قبلی روی POC اجرا شده‌اند. در این جلسه مجدداً اعمال نشدند و ledger زنده مستقل تأیید نشده است. checksum نسخه‌های مخزن:
  - `202612010001_core.sql`: `286fdbc35cf97d488d105ddce173d37b5a7b6e6e078302c0926b4ce079704fe5`
  - `202612010002_runtime_role.sql`: `fb4883c29c0fe4651772a8a821d1f22380c8006233666bc668cc75f74ff43fb5`
- `db/migrate.mjs` اکنون نسخه‌های ۱ ← ۲ ← ۳ را به‌ترتیب با بررسی sequence و checksum اعمال می‌کند. migration سوم `202612010003_flow.sql` (کاربران رضایتی/منو، اینتیک، ادمین‌های تلگرام، نشست Owner، audit، RLS/grants) هنوز روی Supabase زنده اعمال **نشده**؛ checksum نسخهٔ مخزن (قالب): `a256af3f674e6ac20b4d6146cd36d4b6da5585ed6afa1671e4fdf5ca4d4c22a5`. فایل‌های اعمال‌شدهٔ ۱ و ۲ را ویرایش نکنید؛ اعمال زنده فقط با `npm run db:migrate` و runner و checksum.

## ۵. نقشهٔ کد

- `public/index.html`, `public/app.js`, `public/styles.css`: پنل فارسی؛ بخش‌های مقاصد، صف بازبینی (تأیید/رد با step-up)، مدیران تلگرام و ورود/قطع نشست Owner اضافه شده‌اند.
- `src/services/admin-auth-service.mjs`, `src/security/admin-auth.mjs`, `src/http/admin-auth-routes.mjs`, `api/auth/`: bootstrap، session، Argon2id، WebAuthn، CSRF، routeهای صریح nested.
- `src/services/bot-integration-service.mjs`: verify با `getMe`، ذخیره در Vault، audit و قطع.
- `src/integrations/telegram-bot-api.mjs`: client با origin ثابت، timeout، پاسخ محدود، menu و copyMessage/copyMessages/deleteMessage؛ خطاها فقط reason شناسنامه‌ای دارند (متن خام Telegram ذخیره/نمایش داده نمی‌شود).
- `src/domain/user-flow.mjs`, `src/domain/intake.mjs`: کدک consent/menu/callback، طبقه‌بندی محتوا، پارسر لینک پیام/آلبوم، `parsePublishRequest`/`parseDeleteRequest` و مچ‌کردن مقصد.
- `src/services/update-router.mjs`: مسیریابی تک‌transactionی updateها (خصوصی/گروه/کانال) → intentهای outbox با dedupe؛ ورودی webhook.
- `src/runtime/telegram-webhook-runtime.mjs`, `src/http/telegram-webhook.mjs`: webhook با router + afterIngest (drain داخلی، بدون publish)؛ `TELEGRAM_WEBHOOK_ENABLED` پیش‌فرض خاموش.
- `src/services/outbox-dispatcher.mjs`: executor تک‌نویسنده با handlerهای menu/callback_answer/notify/intake_copy/moderation_card/card_update/publish/delete/reconcile و طبقه‌بندی خطا (uncertain/defer/fail/giveUp).
- `src/integrations/mtproto-session.mjs`, `src/integrations/mtproto-publisher.mjs`, `src/services/owner-session-service.mjs`: state machine ورود Owner (فقط در حافظهٔ worker)، publish با `send_as=channel` fail-closed و relay پنل با حذف session از پاسخ‌ها.
- `worker.mjs`: single-writer با `pg_try_advisory_lock`، drain پیوسته، اختیاری control server ورود Owner (`WORKER_CONTROL_*`) و اتصال MTProto (`TELEGRAM_API_ID/HASH`).
- `api/cron/drain.mjs` + `vercel.json#crons`: drain پس‌زمینهٔ هر ۵ دقیقه (بدون publish/delete) با `CRON_SECRET`.
- `src/http/admin-routes.mjs`: مسیرهای `destinations` (GET/POST)، `submissions` (GET با فیلتر)، `telegram-admins` (GET/POST/DELETE)، `owner-session` (GET + start/code/password/cancel/disconnect)؛ همه با session، origin/CSRF و fresh step-up.
- `src/domain/publish-policy.mjs`: گارد مشترک `buildPublishCommand` (state، مقصد کانالی، هویت owner، اثبات send-as تازه) که dispatcher و publisher هر دو از آن عبور می‌کنند.
- `db/migrations/202612010003_flow.sql`, `db/migrate.mjs`: migration سوم + runner سه‌نسخه‌ای.
- `tests/`: ۷۳ تست شامل `flow-integration.test.mjs` (E2E PGlite) و `mtproto-flow.test.mjs` (ورود/publish/relay با fake). برخی integrationها با PGlite ایزوله‌اند، نه Supabase واقعی.

## ۶. کارهای باقی‌مانده، ترتیب پیشنهادی

1. **اعمال migration سوم روی Supabase زنده**: ابتدا `npm run db:migrate` را با `DATABASE_URL` واقعی و در پنجرهٔ کنترل‌شده اجرا کنید و ledger (نسخه ۱، ۲، ۳ + checksum) را تأیید کنید. فایل‌های ۱ و ۲ دست‌نخورده بمانند.
2. **تنظیم env و deploy**: `TELEGRAM_WEBHOOK_ENABLED`/`TELEGRAM_WEBHOOK_SECRET`، `CRON_SECRET`، `TELEGRAM_API_ID`/`TELEGRAM_API_HASH` (worker)، `WORKER_CONTROL_URL`+`WORKER_CONTROL_SECRET` (یا `OWNER_SESSION_CONTROL_*` در Vercel)، و اجرای worker در محیط پایدار (VPS/container؛ Function کوتاه Vercel جای daemon نیست). سپس preview و بعد production؛ وضعیت build را چک کنید.
3. **فعال‌سازی webhook زنده**: `setWebhook` فقط پس از secret و `TELEGRAM_WEBHOOK_ENABLED=1`؛ سپس `/start` واقعی، منو، consent و دریافت محتوا را با بات `@crush_sh_bot` آزمایش کنید.
4. **تنظیم مقاصد از پنل**: با بات متصل، `getChat`/`getChatMember` برای گروه بازبینی (staging) و کانال مقصد؛ سپس ادمین‌های تلگرام را ثبت کنید.
5. **ورود Owner و انتشار staging**: با حضور خود مالک، ورود شماره→کد→(2FA) از پنل؛ سپس publish واقعی روی کانال staging و بررسی `channels.getSendAs`/`send_as=channel`/`drop_author` در کلاینت‌های واقعی؛ `FLOOD_WAIT` رعایت و timeout به `PUBLISH_UNCERTAIN` می‌رود (retry کور ممنوع).
6. **آزمون حذف/آلبوم/رسانه**: `/delete` با لینک مقصد، آلبوم و media matrix روی محیط واقعی.
7. **امنیت و عملیات**: security review مستقل، backup/restore، monitoring/alert، rollback و revoke؛ سپس rollout تدریجی با مجوز Owner روی مقصد اصلی.

## ۷. تست و شواهد

آخرین اجرای محلی (این جلسه، پس از افزودن flow/MTProto/worker): `npm ci`، `npm test` **۷۳/۷۳ موفق**؛ `npm audit` **صفر آسیب‌پذیری** (شامل `telegram@2.26.22`). پوشش: migrationهای ۱–۳ با PGlite، E2E جریان کاربر (رضایت→اینتیک→تصمیم→انتشار مسدود→نرخ→نشست owner)، state machine ورود Owner، گردش publish با fake MTProto (send-as/هویت/FLOOD_WAIT)، relay بدون افشای session، webhook با stub، تصمیم اتمیک و rollback. smoke سرور dev: UI و routeهای جدید پاسخ درست دادند. این نتایج تست زندهٔ Telegram، تست load، ممیزی امنیتی مستقل یا اثبات سازگاری runtime تولید نیست.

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
