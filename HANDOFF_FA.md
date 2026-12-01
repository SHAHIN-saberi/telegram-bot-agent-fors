# تحویل جامع پروژهٔ بات و پنل تلگرام

**تاریخ ثبت:** ۱ دسامبر ۲۰۲۶ (UTC)
**مخزن:** `SHAHIN-saberi/telegram-bot-agent-fors`، خصوصی
**شاخهٔ کار این جلسه:** `arena/a0c0518e-telegram-bot-agent-fors`، منشعب از `c9366b6c3c745a80f72095360c561d680d4e7481`
**آخرین commit کد هنگام تهیهٔ این سند:** `af001f53deb58ae1c05bac6868de9e13b6163600`
**وضعیت کلی:** پنل اولیه مستقر شده، اما بات کامل، سلف و مسیر end-to-end هنوز عملیاتی نیستند. این سند کلید یا مقدار محرمانه ندارد.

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
| `/start` | در تصویر کاربر پیام `/start` بدون پاسخ دیده شد. webhook فعلی فقط metadata/dedupe را ثبت می‌کند؛ منو/پاسخ به آن متصل نیست. بنابراین این علامت به‌تنهایی اثبات یک علت واحد نیست، اما محصول کنونی مسیر پاسخ کامل ندارد. |
| webhook | پیش‌فرض خاموش (`TELEGRAM_WEBHOOK_ENABLED`)، secret header، body bound، metadata و dedupe موجود است؛ registration زنده و پردازش کامل update/response تأیید نشده و نباید فرض شود. |
| moderation | مدل انتقال، API تصمیم ادمین، transaction تصمیم + audit + publish outbox محلی وجود دارد. ایجاد کامل submission، کارت گروه، callback و مصرف outbox وجود ندارد. API تصمیم فقط برای session کامل superadmin در handler فعلی است، با CSRF، origin و step-up؛ عدم اتصال UI/گروه را پنهان نکنید. |
| منوی بات | `sendMenu`, `editMenu`, `answerCallback` به کلاینت اضافه و با stub تست شده‌اند؛ به webhook، ذخیرهٔ state، dispatcher یا Telegram زنده متصل نیستند. |
| مقصدها | سرویس و repository اولیه وجود دارند؛ شناسهٔ session و full auth در سرویس اصلاح شده است. UI/dropdown و routeهای کامل پیکربندی مقصد هنوز عملیاتی نیستند. |
| Owner MTProto | ورود، worker، رمزگذاری session، relay امن، تست send-as و revoke پیاده‌سازی/آزمایش زنده نشده‌اند. |
| صف و انتشار | جدول `outbox_jobs` و ثبت intent وجود دارد؛ PGMQ/consumer، پایش و انتشار MTProto عملیاتی نیستند. |
| deletion / album / retention | مسیرهای کامل، POC، policy و آزمایش نهایی باقی‌اند. |
| staging / rollout | محیط و مقصدهای جداگانه، تست E2E، media matrix، پشتیبان/بازیابی و بررسی امنیتی مستقل هنوز تأیید نشده‌اند. |

**تفاوت مهم:** API و تست سبز یا Vercel `READY` به معنی ثبت webhook، دریافت محتوای کاربر یا انتشار موفق نیست. وضعیت اخیر محیط‌ها را پیش از هر تغییر دوباره با metadata بررسی کنید.

## ۴. زیرساخت و deploymentهای شناخته‌شده

- Vercel project موجود: `telegram-bot-panel`, project ID `prj_j6JRZBtY9lyrKyBocr0gdIKTGIWp`, team `team_lwUuKItKf4A0uxFKx1uA3xBF`. دامنه: `https://telegram-bot-panel-nine.vercel.app`؛ RP ID به همان hostname وابسته است. Source به GitHub متصل است و production branch تنظیم‌شدهٔ پروژه `main` بود. این جلسه فقط روی شاخهٔ فوق کار کرده است.
- آخرین deployment production که در این گفتگو صریحاً بررسی شد: `dpl_61QhH8PYS5fxgELUNu354fz2QTzb`, commit `46ddf180247375c08b97ec2ed3fa8cc090c2be90`, `READY` و `PROMOTED` با `aliasAssigned`. بعد از آن `af001f5` روی شاخه push شد، ولی deploy production آن در این گفتگو انجام یا تأیید نشد؛ صرف preview خودکار را production تصور نکنید.
- پیش‌تر `dpl_1HUQee68eSaPRbTnxmvErjVDuSLx` شامل routeهای صریح nested Passkey بود. Build قبلی به علت framework autodetection و `unused_function` مشکل داشت؛ `framework: null` در commit `063bf0e` راه‌حل بود. Node 26 دربارهٔ گسترهٔ engines و install script مربوط به `argon2@0.45.2` هشدار داد؛ عملکرد deployment جدید/بسته‌بندی را دوباره بررسی کنید.
- در بررسی قبلی وجود envهای production با نام‌های `DATABASE_URL`, `AUTH_RATE_LIMIT_SECRET`, `PANEL_BOOTSTRAP_KEY`, `PANEL_BASE_URL`, `WEBAUTHN_RP_ID` تأیید شد، بدون افشای مقدار. `PANEL_BOOTSTRAP_KEY` را کاربر خودش در تنظیمات حساس Vercel گذاشت. وضعیت فعلی، targetها و feature flagها را از metadata بازبینی کنید؛ مقدار secret را نخوانید/نمایش ندهید. SSO protection قبلاً `all_except_custom_domains` بود.
- `fetch_page` و curl از محیط قبلی به دامنه به `SSL_ERROR_SYSCALL` رسیدند و `list_deployment_files` برای یکی از buildها 404 داد؛ علت قطعی معلوم نشد. تجربهٔ واقعی Owner در پنل شاهد جداگانهٔ دسترسی اوست. غیرفعال‌سازی TLS یا تغییر دامنه راه‌حل مجاز نیست.
- Supabase POC موجود: project ref `tngkizgsaczmixbfbgml`, Free, Frankfurt `eu-central-1`. آخرین بررسی metadata وضعیت `ACTIVE_HEALTHY` برای پروژه، DB و pooler بود. وضعیت لحظه‌ای را دوباره چک کنید؛ بدون گرفتن/افشای credential.
- دو migration طبق گزارش بستهٔ قبلی روی POC اجرا شده‌اند. در این جلسه مجدداً اعمال نشدند و ledger زنده مستقل تأیید نشده است. checksum نسخه‌های مخزن:
  - `202612010001_core.sql`: `286fdbc35cf97d488d105ddce173d37b5a7b6e6e078302c0926b4ce079704fe5`
  - `202612010002_runtime_role.sql`: `fb4883c29c0fe4651772a8a821d1f22380c8006233666bc668cc75f74ff43fb5`
- `db/migrate.mjs` فعلاً فقط نسخه‌های ۱ و ۲ را پشتیبانی می‌کند. برای schema جدید باید migration افزایشی جدید، پشتیبانی ledger/sequence/checksum و تست‌های مربوطه نوشته شود؛ فایل‌های اعمال‌شده را ویرایش نکنید.

## ۵. نقشهٔ کد

- `public/index.html`, `public/app.js`, `public/styles.css`: پنل فارسی فعلی؛ ساختار عملیاتی مربوط به دریافت/صف/MTProto هنوز کامل نیست.
- `src/services/admin-auth-service.mjs`, `src/security/admin-auth.mjs`, `src/http/admin-auth-routes.mjs`, `api/auth/`: bootstrap، session، Argon2id، WebAuthn، CSRF، routeهای صریح nested.
- `src/services/bot-integration-service.mjs`: verify با `getMe`، ذخیره در Vault، audit و قطع؛ شناسهٔ درست `actor.adminId` است.
- `src/integrations/telegram-bot-api.mjs`: client با origin ثابت، timeout، پاسخ محدود و متدهای پایه و menu. URL محتوی token است و نباید log شود. هیچ retry اتوماتیک در menu انجام نمی‌شود.
- `src/runtime/telegram-webhook-runtime.mjs`, `src/http/telegram-webhook.mjs`, `src/services/telegram-update-ingestion.mjs`: webhook خاموش پیش‌فرض؛ فقط دریافت امن، hash/update ID و metadata/known-chat. Raw content را ذخیره نمی‌کند؛ برای workflow کامل باید قرارداد و ذخیره‌سازی لازم افزوده شود.
- `src/domain/destination-policy.mjs`, `src/services/destination-service.mjs`: گیت مقصد، اطلاعات known chat و rights. اتصال به UI/API کامل نشده.
- `src/domain/moderation.mjs`, `src/services/submission-decision-service.mjs`, `src/repositories/postgres-repository.mjs`: تصمیم optimistic-concurrency؛ approve یک publish intent و audit را در همان transaction ثبت می‌کند. تکرار یا تضاد version رد می‌شود، reject job نمی‌سازد، و تضاد outbox rollback می‌شود. **خود job به معنی مجوز ارسال نیست**؛ worker آینده باید تمام گیت‌های مقصد، Owner و send-as را دوباره enforce کند.
- `src/http/admin-routes.mjs`, `api/admin/submission-decision.mjs`: مسیر `POST /api/admin/submission-decision`، ولی UI و intake پرونده متصل نیستند. بدنهٔ مفهومی `submissionId`, `decision`, `expectedVersion`؛ session کامل، origin/CSRF و fresh step-up لازم‌اند. مستقرشدن این commit در production تأیید نشده است.
- `src/domain/publish-policy.mjs`: گارد ساخت command برای owner identity و send-as؛ وجود آن به معنی تحقق MTProto نیست.
- `db/migrations/`, `db/migrate.mjs`, `tests/`: schema و migration runner و تست. برخی integration testها با PGlite ایزوله‌اند، نه Supabase واقعی.

## ۶. کارهای باقی‌مانده، ترتیب پیشنهادی

1. وضعیت Git، Vercel و Supabase را مجدداً بررسی کنید؛ تغییرات کاری کاربر را حفظ کنید. `git status`, `git log`, metadata deployment و health را ببینید. فقط روی شاخهٔ جاری جلسه کار کنید. تغییرات `af001f5` را قبل از انتشار production بازبینی و preview test کنید.
2. قرارداد داده و migration افزایشی را برای کاربران/consent/menu، inbox/outbox و stateهای پردازش طراحی کنید. webhook فعلی raw update را عمداً نگه نمی‌دارد؛ با حفظ حریم خصوصی باید دادهٔ کافی برای پردازش پایدار به transaction وارد شود. duplicate update و crash نباید silent loss یا ارسال تکراری بدون کنترل بسازد.
3. `/start`، disclosure و opt-in، شمارهٔ داخلی، منوی پایدار قابل ویرایش، callback authorization، نرخ و خطای کاربر را با تست unit/integration پیاده و متصل کنید. API تلگرام side effect بیرونی است؛ timeout مبهم و retry را با state/reconciliation طراحی کنید.
4. onboarding گروه خصوصی و کانال، dropdown قابل جست‌وجو، بررسی حقوق server-side، CSRF/step-up/audit و جداسازی staging/production را کامل کنید. برای group/card/callback اجازه بر اساس Telegram user ID و گروه مجاز، نه username یا callback data، باشد.
5. intake رسانه/آلبوم، کپی به گروه، کارت هویت جدا و تصمیم‌های اتمیک، صف پایدار و consumer را تکمیل کنید. PGMQ به‌تنهایی single-writer یا exactly-once را تضمین نمی‌کند. بررسی double-click، redelivery، timeout و عدم انتشار مورد ردشده لازم است.
6. worker پایدار و single-writer با قفل و drain، کلید امن، session محدودشده، تطبیق `owner_user_id`, secure manual login/2FA relay و revoke بسازید. Runtime و هزینه/entitlement را با شرایط واقعی موجود بررسی کنید؛ Function کوتاه Vercel جای daemon نیست.
7. در staging آزمایش `channels.getSendAs`, `send_as=channel`, `drop_author`, متن/عکس/ویدیو/voice/document/album/forward و نمایش واقعی sender در کلاینت‌ها. `FLOOD_WAIT` باید رعایت شود؛ timeout مبهم به `PUBLISH_UNCERTAIN` و reconciliation برود، retry کور و paid bypass ممنوع.
8. انتشار مدیر، حذف با parser محدود به مقصد و تأیید، حقوق و سن پیام، audit و uncertain state؛ هیچ URL دلخواه fetch نشود. retention، disclosure، feed در برابر Discussion و حذف قدیمی هنوز تصمیم/تست دقیق می‌خواهند.
9. امنیت و عملیات: security review مستقل، حداقل دسترسی، no-secret logging، دو Passkey/recovery، backup/restore، monitoring، alert، rollback و revoke تمرین شوند. سپس rollout تدریجی و تست‌های متناسب با مجوز Owner روی مقصد انتخاب‌شده.

## ۷. تست و شواهد

آخرین اجرای محلی پس از `af001f5`: `npm ci`، `npm test` **۶۵/۶۵ موفق**؛ `npm audit` **صفر آسیب‌پذیری**. شامل تست HTTP با stub و PGlite برای migration، ثبت اتمیک تصمیم، audit و rollback است. این نتایج تست زندهٔ Telegram، تست load، ممیزی امنیتی مستقل یا اثبات سازگاری runtime تولید نیست.

```bash
npm ci
npm test
npm audit
# این دستور dry-run است؛ پیش از هر اعمال migration، runner و project را مستقل بررسی کنید:
npm run db:migrate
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
