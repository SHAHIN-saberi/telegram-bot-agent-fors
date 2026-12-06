# تحویل جامع پروژهٔ بات و پنل تلگرام

**تاریخ ثبت:** ۱ دسامبر ۲۰۲۶ (UTC) — آخرین به‌روزرسانی: **۲ دسامبر ۲۰۲۶**
**مخزن:** `SHAHIN-saberi/telegram-bot-agent-fors`، خصوصی
**شاخهٔ کار این جلسه:** `arena/581b7aa4-telegram-bot-agent-fors`، منشعب از `75587e168b8d41f8a7ccb33812839810f7e7c2f0`
**وضعیت کلی:** مسیر کامل کد پیاده‌سازی شده و با **۸۲/۸۲ تست محلی** پوشش داده می‌شود. PRهای **#2 تا #5 همه merge شده‌اند** و production روی commit `1c511d1` (merge پنجم) READY/PROMOTED است. با این حال **دو مشکل زنده باقی است** (بات جواب `/start` نمی‌دهد؛ ورود QR خطای 502 می‌دهد) — ریشه‌یابی‌های انجام‌شده و **runbook تشخیص بعدی در بخش «۳٫الف»** آمده است؛ **پیش از هر کاری آن بخش را کامل بخوانید.** این سند کلید یا مقدار محرمانه ندارد.

> این فایل نقطهٔ شروع Agent بعدی است. سندهای زیر `docs/original-handoff/` نسخه‌های تاریخیِ دست‌نخوردهٔ ورک‌اسپیس قبلی هستند، نه گزارش وضعیت امروز. بخشی از README و `docs/implementation-status-fa.md` هم قدیمی است و می‌گوید deploy یا bootstrap انجام نشده؛ در تعارض تاریخی، مشاهدات تاریخ‌دار این سند را ببینید و وضعیت زنده را دوباره بررسی کنید. هیچ ادعایی مبنی بر آمادگی production نکنید.

## ۰. به‌روزرسانی این جلسه (۲ دسامبر ۲۰۲۶ — شاخهٔ `arena/ac0e492f-telegram-bot-agent-fors`)

خواستهٔ مالک: «پذیرش قوانین کلاً حذف شود» و سناریوی زیر کار کند: `/start` ← «در حال ارسال پیام به crush / برای لغو ارسال /start» ← ارسال هر محتوا ← «پیام ارسال شد» ← محتوای ناشناس در گروه بررسی همراه لینک پروفایل فرستنده و دکمه‌های تأیید/رد ← تأیید = ارسال به کانال.

- **رضایت/منو کاملاً حذف شد:** `decodeCallback` دیگر kind `consent`/`menu` ندارد (فقط پاسخ انقضا)، `menu_send`/`menu_edit` به یک اعلان ساده تبدیل شدند، `menuTextFor`/`menuButtonsFor`/`normalizeMenuPage` حذف شدند. مقدار `awaiting_consent` و ستون `consent_at` فقط به‌دلیل سازگاری schema دست‌نخورده‌اند (بدون migration).
- **متن‌ها** در `FLOW_TEXTS` (`src/domain/user-flow.mjs`) متمرکز شدند. «پیام ارسال شد» فقط **بعد از کپی موفق به گروه** فرستاده می‌شود. به درخواست مالک، هر خطایی که فرستنده می‌بیند فقط «مشکلی هست. مجدداً بعد از کمی وقت دوباره تست کنید.» است و هیچ اشاره‌ای به گروه بررسی یا تأیید مدیر ندارد.
- **کارت بررسی:** برای پیام تکی، دکمه‌های «✓ تأیید و ارسال به کانال / ✗ رد / 👤 پروفایل فرستنده (tg://) / 🔗 لینک عمومی (t.me)» مستقیماً زیر خود پیام کپی‌شده‌اند (`copyMessage` با `reply_markup`؛ شناسهٔ submission از `randomUUID()` قبل از insert). برای آلبوم، کارت جداگانه در پاسخ به اولین آیتم فرستاده می‌شود.
- **انتشار کانال با Bot API (پیش‌فرض):** `publishWithBotApi` پیام ناشناسِ گروه بررسی را به کانال کپی می‌کند؛ دیگر به نشست Owner/worker/MTProto وابسته نیست و در همان درخواست webhook انجام می‌شود (تخلیهٔ درون‌خطی دیگر `publish` را حذف نمی‌کند). `TELEGRAM_PUBLISH_MODE=mtproto` مسیر قبلی را برمی‌گرداند. خطای مجوز کانال ⇒ `PUBLISH_BLOCKED_BOT_RIGHTS` (قابل تلاش مجدد + یک اطلاع در گروه)؛ خطای «پیام پیدا نشد/قابل کپی نیست» ⇒ fail؛ ابهام شبکه ⇒ `publish_uncertain`.
- **مدیران گروه بررسی:** علاوه بر `telegram_admins` پنل، مدیران خود گروه در تلگرام (`creator`/`administrator`) با `getChatMember` (پیش از تراکنش، در `src/services/decision-actor.mjs`) مجاز به تأیید/رد شدند.
- **مقصدهای محیطی:** `TELEGRAM_MODERATION_CHAT_ID` و `TELEGRAM_PUBLISH_CHAT_ID` (وقتی binding فعال پنل نباشد) — `src/domain/destination-config.mjs`. هنگام اضافه‌شدن بات به گروه، یک پیام حاوی شناسهٔ گروه در همان گروه ارسال می‌شود.
- **آلبوم:** وب‌هوک پس از پنجرهٔ آرامش ۱٫۵ ثانیه‌ای دوباره صف را تخلیه می‌کند (`delayedDrainWaitMs`) تا آلبوم معطل cron روزانه نماند. update تکراری هم صف را تخلیه می‌کند.
- **تست:** ۱۰۵ تست محلی سبز (`npm test`)، شامل سه سناریوی E2E در `tests/flow-integration.test.mjs` (جریان کامل با انتشار، مقصد محیطی + مدیر گروه، خطای کپی/مجوز کانال) و `tests/decision-flow.test.mjs`.
- **وضعیت زندهٔ بررسی‌شده (۲ دسامبر):** production روی `d1a0397` (`dpl_FWSg5jVLAuSKW7Ho2Lm9KwHjweNa`, READY/PROMOTED)؛ `TELEGRAM_WEBHOOK_ENABLED=true`؛ webhook با دکمهٔ پنل ثبت شده (audit `webhook.enable` ساعت ۱۶:۰۰)؛ ۱۶ update دریافت شده؛ یک کاربر (`flow_state=active`)؛ **۰ known_chats، ۰ destination_bindings، ۰ telegram_admins، ۰ submissions**. یعنی بات هنوز به هیچ گروه/کانالی اضافه نشده و مقصدی تنظیم نشده است.
- **ریشهٔ «ارور لاگین Owner» پیدا و رفع شد (۶ دسامبر):** پاسخ خطای routeهای ادمین فقط کدهای تماماً حروف بزرگ را عبور می‌داد (`/^[A-Z0-9_]{1,80}$/`)، پس هر کد `MTProto_*` (مثل `MTProto_CONNECT_FAILED`) به `INTERNAL_ERROR` تبدیل می‌شد و پنل هیچ‌وقت علت واقعی را نشان نمی‌داد. regex به `/^[A-Za-z0-9_]{1,80}$/` اصلاح شد (در `admin-routes.mjs` و `admin-auth-routes.mjs`). علاوه بر آن، GramJS پس از شکست اتصال `connect()` را با `false` resolve می‌کند (throw نمی‌کند) و `invoke()` روی چنین کلاینتی هرگز settle نمی‌شود؛ کد قبلی آن را «متصل» می‌دانست و درخواست تا timeout پلتفرم معطل می‌ماند. اکنون نتیجهٔ `connect()` و `client.connected` بررسی می‌شود، هر گام (connect/invoke/disconnect) سقف زمانی دارد (`MTPROTO_TIMEOUTS`)، تلاش داخلی GramJS به یک بار در هر پورت کاهش یافته و خطای غیرمنتظرهٔ مسیر ورود Owner به `OWNER_LOGIN_FAILED` تبدیل می‌شود. تست‌های رگرسیون در `tests/mtproto-flow.test.mjs` و `tests/admin-http.test.mjs` اضافه شدند. **ورود Owner برای جریان فعلی لازم نیست** (انتشار پیش‌فرض Bot API است) و فقط برای حالت `TELEGRAM_PUBLISH_MODE=mtproto` کاربرد دارد.
- **علت دوم «ارور لاگین Owner» (۶ دسامبر، بعد از رفع فیلتر کدها):** سرور برای هر POST ادمین یک step-up تازهٔ Passkey می‌خواهد (پنجرهٔ ۱۰ دقیقه‌ای)، ولی handlerهای «نمایش کد QR ورود» و «تخلیهٔ صف» در `public/app.js` مراسم step-up را صدا نمی‌زدند؛ نتیجه `STEP_UP_REQUIRED` (403) بود. اکنون این handlerها اول `ensureFreshStepUp()` را اجرا می‌کنند، هر POST ادمین در صورت دریافت `STEP_UP_REQUIRED` یک‌بار پس از مراسم Passkey دوباره تلاش می‌شود، و poll پس‌زمینهٔ QR (بدون user gesture) در این حالت با پیام روشن متوقف می‌شود. **اگر باز هم خطا دیدید، متن دقیق toast پنل را بخواهید؛ کدها دیگر پنهان نمی‌شوند.**
- **علت سوم «ارور لاگین Owner» (۶ دسامبر): `MTProto_API_CREDENTIALS_INVALID`.** `api_hash` پیش‌فرض Telegram Desktop در کد اشتباه بود (`b18441a1ff607e10a989891a570bbf15` به‌جای `b18441a1ff607e10a989891a5462e627`)، پس تلگرام در `auth.exportLoginToken` پاسخ `API_ID_INVALID` می‌داد و QR هرگز ساخته نمی‌شد. اصلاح شد. مالک همان روز دوباره تأکید کرد ثبت برنامه در my.telegram.org برایش ممکن نیست و روش مورد توافق **ورود QR با نشست اکانت و جفت پیش‌فرض** است؛ بنابراین جفت پیش‌فرض حفظ شد (`TELEGRAM_API_ID/HASH` همچنان override اختیاری است). خطای `API_ID_PUBLISHED_FLOOD` به کد `MTProto_API_ID_PUBLISHED` نگاشت شد. **جفت `17349`/`344583e45741c457fe1862106095a5eb` را به‌عنوان جایگزین نگذارید:** خود tdesktop آن را «TEST ONLY» و «very limited by the Telegram API server» می‌نامد. ریسک شناخته‌شده و پذیرفته‌شده: جفت عمومی خلاف شرایط API تلگرام است و ممکن است با `API_ID_PUBLISHED_FLOOD` مسدود شود؛ در آن صورت تنها راه، جفت اختصاصی است. ورود Owner برای جریان فعلی (انتشار Bot API) لازم نیست.
- **پایداری poll ورود QR (۶ دسامبر):** در اسکرین‌شات کاربر، بعد از ۳ poll موفق و چرخش توکن، poll چهارم خطا داد و پنل بلافاصله QR را بست (کد دقیقش در لاگ runtime بود که از بیرون قابل خواندن نیست؛ `get_deployment_events` فقط لاگ build می‌دهد). تغییرات: (۱) پنل تا ۳ خطای پیاپی به poll ادامه می‌دهد و کد خطا را زیر QR نشان می‌دهد؛ (۲) هرگز دو poll هم‌زمان روی یک auth session اجرا نمی‌شود (زنجیرهٔ `setTimeout` + epoch؛ هم‌پوشانی می‌تواند `AUTH_KEY_DUPLICATED` بدهد)؛ (۳) `FLOOD_WAIT_n` → صبر و ادامه؛ (۴) `AUTH_RESTART`/`AUTH_KEY_DUPLICATED`/`AUTH_KEY_UNREGISTERED`/`SESSION_REVOKED`/`SESSION_EXPIRED` → کد `OWNER_QR_RESTART` (409) و توقف، چون آن نشست دیگر ادامه‌پذیر نیست؛ (۵) نتیجهٔ هر گام در `app_private.audit_events` با actionهای `owner_login.failed`/`owner_login.connected` ثبت می‌شود (`step`، `code`، `rpc`) — برای دیدن خطای واقعی بدون DevTools از Supabase بخوانید: `select created_at, action, metadata from app_private.audit_events where resource_type = 'owner_session' order by created_at desc limit 20;`.
- **گام‌های باقی‌مانده برای مالک:** (۱) merge این شاخه به `main` (production)؛ (۲) ساخت گروه خصوصی بررسی و کانال مقصد و افزودن بات به هر دو به‌عنوان ادمین (کانال: اجازهٔ ارسال؛ گروه: بدون «محدودیت ذخیرهٔ محتوا»)؛ (۳) تنظیم مقصدها در پنل یا با دو متغیر محیطی بالا؛ (۴) تست زندهٔ `/start`، ارسال، تأیید و انتشار.



## ۱. هدف و خواستهٔ مالک

مالک خواسته پروژهٔ موجود کامل پیاده‌سازی، آزمایش و آمادهٔ بهره‌برداری شود، نه صرفاً گزارش پیشرفت. وی از توقف‌های مکرر Agent و روشن‌نبودن وضعیت ابراز نارضایتی کرده است. در ادامه کار تا حد ممکن واقعاً کد، تست و اقدامات لازم را انجام دهید؛ پس از هر اقدام توضیح مختصر و دقیق بدهید و اگر کاری انجام نشده، آن را انجام‌شده نشان ندهید. کار در پس‌زمینه پس از پایان نوبت Agent خودبه‌خود ادامه پیدا نمی‌کند.

معماری انتخاب‌شده:

1. **Bot API** برای `/start`، اطلاع‌رسانی و رضایت کاربر، دریافت محتوا، یک منوی دکمه‌ای قابل ویرایش، کپی به گروه خصوصی بررسی و کارت/دکمه‌های مدیران.
2. **MTProto با حساب Owner** برای انتشار محتوای تأییدشده از گروه بررسی به کانال، نه انتشار Bot API به‌عنوان جایگزین خاموش. ورود Owner از پنل با **QR-Code (account-session)** به فرمان صریح مالک (جایگزین شماره/کد پیامکی و 2FA و جایگزین ثبت API در my.telegram.org): پیش‌فرض جفت عمومی Telegram Desktop (`2040`) مگر اینکه `TELEGRAM_API_ID/HASH` تنظیم شده باشد.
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

## ۳٫الف. مشکلات باز و ریشه‌یابی‌ها — **مهم‌ترین بخش برای چت جدید** (۲ دسامبر ۲۰۲۶)

**اولویت‌های صریح مالک:** (۱) **بات در تلگرام به `/start` پاسخ دهد**؛ (۲) **ورود QR و کارکرد انتشار سلف**. مالک دستور داده به‌جای ادامهٔ کدنویسی کور، کل دانسته‌ها اینجا نوشته شود.

### الف) بات هنوز به `/start` جواب نمی‌دهد — وضعیت تشخیص

- **شواهد قطعی اولیه (Supabase):** `app_private.telegram_updates` = **۰**، `app_private.audit_events` = **۰** → یعنی تا قبل از PR#5 هیچ اپدیتی به webhook نرسیده و `setWebhook` هرگز با موفقیت اجرا نشده بود. پیل «فعال» قدیمی فقط **پرچم env** را نشان می‌داد نه وضعیت واقعی تلگرام.
- **PR#5 انجام داد:** اصلاح ۵۰۰ شدن enable/disable/drain (درس appendAudit — پایین)، و `GET /api/admin/webhook` حالا زنده `getWebhookInfo` می‌زند و فیلدهای `enabled` (پرچم)، `registered` (ثبت واقعی در تلگرام)، `pendingUpdateCount`، `liveState` (`ok|unavailable|bot_missing`) و `url` برمی‌گرداند؛ پیل پنل بر اساس `registered` رنگ/متن می‌گیرد.
- **اسکرین‌شاوت آخر مالک:** درخواست `enable` در network دیده می‌شود (وضعیتش معلوم نیست) ولی تلگرام تا ساعت ۲۰:۴۱ همچنان بی‌پاسخ است.
- **احتمال‌های باقی‌مانده به ترتیب اهمیت:**
  1. **🔴 ناسازگاری پرچم (احتمال اول):** `src/runtime/telegram-webhook-runtime.mjs` فقط `env.TELEGRAM_WEBHOOK_ENABLED === 'true'` را قبول دارد، ولی `GET /api/admin/webhook` هم `'1'` هم `'true'` را «فعال» نشان می‌دهد. اگر مقدار env برابر `1` باشد ⇒ پیل «فعال» + runtime **خاموش** + هر درخواست ورودی با **503 `WEBHOOK_NOT_CONFIGURED`** رد می‌شود ⇒ سکوت کامل بدون هیچ ردی در دیتابیس. **اول از پاسخ GET /webhook فیلد `enabled` را ببینید؛ اگر با `1` فعال می‌شود یا runtime را `['true','1']` کنید یا مقدار env را `true` کنید** (خواندن مقدار env ممنوع است — از پاسخ API بفهمید).
  2. `enable` اجرا نشده یا شکسته (ردیف `webhook.enable` در audit نیست → کد خطای toast/network را ببینید؛ قبلاً `WEBHOOK_REGISTRATION_FAILED` 502 یا خطای سمت شبکه ممکن است).
  3. ثبت شده ولی **secret یا URL نادرست** → تلگرام با خطای 401/404 retry می‌کند؛ در `pendingUpdateCount` و `lastError` پنل دیده می‌شود.
  4. اپدیت می‌رسد ولی پردازش شکست می‌خورد → `outbox_jobs` (وضعیت/خطا) و `telegram_users` (آیا `/start` به `upsertTelegramUserStart` رسیده).
- **Runbook تشخیص (Supabase connector با `project_ref: tngkizgsaczmixbfbgml`؛ حتماً schema کامل `app_private.` بدهید وگرنه 42P01):**
  ```sql
  select action, metadata->>'url' as url, created_at
    from app_private.audit_events order by created_at desc limit 10;
  select count(*) as updates, max(received_at) as last_at from app_private.telegram_updates;
  select job_type, status, count(*) from app_private.outbox_jobs group by 1, 2;
  select count(*) from app_private.telegram_users;
  ```
  + پاسخ `GET /api/admin/webhook` از پنل (فیلدهای بالا).
  **تفسیر:** audit ندارد → enable شکسته؛ audit دارد ولی updates صفر → ثبت واقعی نشده یا پرچم/secret/URL مشکل دارد؛ updates > 0 ولی jobs صفر → router داخل webhook شکست خورده (خطای ورودی در getWebhookInfo)؛ jobs هست و failed → متن خطا از outbox (بدون افشای token).

### ب) `qr/start` هنوز → 502 `OWNER_QR_FAILED` **بعد از** اصلاح connect (PR#5)

- قبلاً ریشهٔ قطعی پیدا شده بود: gramjs بدون `connect()` صریحاً throw می‌کند (`Cannot send requests while disconnected`) → همان 502 فوری. **`connect()` در `requestQrLogin`/`pollQrLogin`/`loadClient` publisher اضافه و در PR#5 merge شد، ولی مالک همچنان 502 می‌بیند.**
- **یعنی یکی از این‌ها:**
  1. **خودِ `connect()` شکست می‌خورد** (شبکهٔ خروجی Vercel fra1 به DCهای تلگرام / WSS) و چون `mapQrError` فقط FLOOD_WAIT و API_ID/HASH_INVALID را تفکیک می‌کند، همه چیز همان `OWNER_QR_FAILED` 502 عمومی می‌شود. **اولین قدم: تفکیک فاز خطا** — در catch مسیر QR، خطای `connect` را با کد مجزا (مثلاً `MTProto_CONNECT_FAILED`، وضعیت 502، بدون متن خام) مپ کنید تا toast/network علت را نشان دهد؛ سپس اگر connect بود `useWSS: false` (TCP به‌جای WSS) یا گزینهٔ اتصال جایگزین را امتحان کنید.
  2. خطای RPC غیرمنتظرهٔ `ExportLoginToken` که در لیست تفکیک‌شده نیست (نادر روی اولین export).
  3. `assertApiCredentials` TypeError (502 سریع) — فقط اگر credential ناقص برسد؛ override نامعتبر env قبلاً به `MTProto_NOT_CONFIGURED` 503 یا TypeError 500 می‌خورد نه 502، پس بعید است.
- **راستی‌آزمایی deploy:** production = merge پنجم `1c511d1` با `dpl_5Hgy4LcLRtk1AtqNZ7nd8xLSsGPR` (READY/PROMOTED) — یعنی کد connect واقعاً روی production هست؛ پس 502ی اخیر از نبودِ کد نیست.
- تست محلی: `node --test tests/mtproto-flow.test.mjs` — فایک‌ها `invoke` قبل از `connect` را رد می‌کنند.

### ج) مشکلات کوچک‌تر مشاهده‌شده

- **مقصد staging ثبت نشده** (پنل: «مقصد تنظیم نشده است») — بدون آن intake بسته است و به کاربر پیام «پذیرش محتوا فعلاً بسته است» داده می‌شود. فرم «مقاصد ارسال» chat id را دستی هم قبول دارد و زنده `getChat` چک می‌کند؛ برای `known_chats` یا پیام/عضویت بات لازم است (بعد از درست‌شدن webhook).
- درخواست‌های `options`/`verify` در network = ceremony سلامت step-up هنگام POSTهای حساس — **طبیعی است، خطا نیست**.

### قواعد ثابت (یادآوری)

فقط Vercel + Supabase (بدون VPS، بدون پلن پولی)؛ هیچ secret در چت/git/log؛ migrationهای اعمال‌شده دست‌نخورده (فقط نسخهٔ جدید نسخه‌دار)؛ **rewrite عمومی `/api/:path*` ممنوع**؛ **فایل function جدید زیر `api/` ممنوع (سقف ۱۲)**؛ نام متدها از خود repository/transaction کپی شود؛ تست نباید method غیرواقعی به fake بدهد؛ curl به vercel.app از sandbox جواب نمی‌دهد (SSL_ERROR_SYSCALL) — راستی‌آزمایی با metadata و connector.

## ۴. زیرساخت و deploymentهای شناخته‌شده

- Vercel project موجود: `telegram-bot-panel`, project ID `prj_j6JRZBtY9lyrKyBocr0gdIKTGIWp`, team `team_lwUuKItKf4A0uxFKx1uA3xBF`. دامنه: `https://telegram-bot-panel-nine.vercel.app`؛ RP ID به همان hostname وابسته است. Source به GitHub متصل است و production branch تنظیم‌شدهٔ پروژه `main` بود. این جلسه فقط روی شاخهٔ فوق کار کرده است.
- **تاریخچهٔ production (به‌روز ۲ دسامبر):** merge پنجم → `1c511d1` با `dpl_5Hgy4LcLRtk1AtqNZ7nd8xLSsGPR` (**READY + PROMOTED**؛ از شاخه: `abf9e05` → `723e957` → `38e1f0c`). قبلی‌ها: `22a9493` (`dpl_9JypcTGcTGdVD6VuTBqUGA8rWdXg`) = scoped rewrite + دارک‌مود + پیام خوش‌آمد و «دریافت پیام»؛ `b6f218f` (`dpl_Gh6T2E2Qr614r1mVZJYGQ8Dpu8Vs`) = rewrite عمومی که **کل API را ۴۰۴ کرد** (اصلاح‌شده)؛ `abf9e05` (`dpl_76hDjkoz2QRR4f18zyRehf2ooLJW`)؛ `46ddf18` (`dpl_61QhH8PYS5fxgELUNu354fz2QTzb`) قدیمی. deployment ناموفق: `dpl_Hm9p1GBiaXwcfBr1HgakFjPTqdTK` (سقف ۱۲ تابع)، `dpl_Dr93caum449JTz2NnTPx3MeqLd1M` (Cron روزانه نبودن). **صرف preview خودکار را production تصور نکنید.**
- پیش‌تر `dpl_1HUQee68eSaPRbTnxmvErjVDuSLx` شامل routeهای صریح nested Passkey بود. Build قبلی به علت framework autodetection و `unused_function` مشکل داشت؛ `framework: null` در commit `063bf0e` راه‌حل بود. Node 26 دربارهٔ گسترهٔ engines و install script مربوط به `argon2@0.45.2` هشدار داد؛ عملکرد deployment جدید/بسته‌بندی را دوباره بررسی کنید.
- envهای production: `DATABASE_URL`, `AUTH_RATE_LIMIT_SECRET`, `PANEL_BOOTSTRAP_KEY`, `PANEL_BASE_URL`, `WEBAUTHN_RP_ID` (قبلی) + اکنون `TELEGRAM_WEBHOOK_ENABLED`، `TELEGRAM_WEBHOOK_SECRET`، `CRON_SECRET` (ساختهٔ agent با مقادیر تصادفی، هدف production، مقادیر فقط در فایل gitignored `local-secrets.env.txt` و connector؛ هرگز در chat/git). **⚠️ ناسازگاری پرچم:** runtime فقط `'true'` را قبول دارد ولی GET /webhook هم `'1'` را «فعال» نشان می‌دهد — قبل از هر چیز از فیلد `enabled` پاسخ API مطمئن شوید (جزئیات در ۳٫الف). `TELEGRAM_API_ID`/`TELEGRAM_API_HASH` **اختیاری** است: بدون آن‌ها ورود QR و publish با جفت عمومی Telegram Desktop (پیش‌فرض `resolveMtprotoCredentials`) کار می‌کند؛ اگر مالک جفت خودش را بگذارد، override معتبر لازم است (نیمه‌عتبر → fail-closed). `PANEL_BOOTSTRAP_KEY` را کاربر خودش در تنظیمات حساس Vercel گذاشت. وضعیت فعلی، targetها و feature flagها را از metadata بازبینی کنید؛ مقدار secret را نخوانید/نمایش ندهید. SSO protection قبلاً `all_except_custom_domains` بود.
- `fetch_page` و curl از محیط قبلی به دامنه به `SSL_ERROR_SYSCALL` رسیدند و `list_deployment_files` برای یکی از buildها 404 داد؛ علت قطعی معلوم نشد. تجربهٔ واقعی Owner در پنل شاهد جداگانهٔ دسترسی اوست. غیرفعال‌سازی TLS یا تغییر دامنه راه‌حل مجاز نیست.
- در این جلسه preview شاخهٔ کاری با commit `ab15605` با موفقیت build شد: `dpl_Barjur9s8Xp8EAF1tANpRdcfSzke`، `READY`، alias `telegram-bot-panel-git-arena-581b7aa4-tel-d30857-shahin-saberi4.vercel.app` (curl مستقیم از sandbox همچنان `SSL_ERROR_SYSCALL` است). خطای اولیهٔ `dpl_Dr93caum449JTz2NnTPx3MeqLd1M` به‌خاطر cron بیش از یک‌بار در روز روی پلن Hobby بود و با `0 3 * * *` حل شد. PR #2 از این شاخه به `main` باز است (migration ۳ اعمال و envهای webhook/cron ساخته شده‌اند؛ تا تأیید مالک merge نشود).
- Supabase POC موجود: project ref `tngkizgsaczmixbfbgml`, Free, Frankfurt `eu-central-1`. آخرین بررسی metadata وضعیت `ACTIVE_HEALTHY` برای پروژه، DB و pooler بود. وضعیت لحظه‌ای را دوباره چک کنید؛ بدون گرفتن/افشای credential.
- **بازسازی کامل DB به فرمان مالک (۲۰۲۶-۱۲-۰۱) انجام شد**: preserve از `admin_accounts`(1) + `webauthn_credentials`(2) + `admin_sessions`(5) + `bot_integrations`(1 با `@crush_sh_bot:active` و vault pointer دست‌نخورده) → `drop schema app_private cascade` → اجرای migrationهای ۱، ۲ (با guard نقش `telegram_panel_runtime` تا رمز `DATABASE_URL` موجود حفظ شود) و ۳ از همان فایل‌های مخزن → بازگردانی preserve → حذف `_preserve`. ledger زنده اکنون **۳ سطر** با checksum دقیق فایل‌ها (`286fdbc3…`/`fb4883c2…`/`a256af3f…`)، ۱۷ جدول، ۱۶ policy نقش runtime. Vault (توکن بات/نشست Owner) اصلاً دست نخورده. checksum نسخه‌های مخزن:
  - `202612010001_core.sql`: `286fdbc35cf97d488d105ddce173d37b5a7b6e6e078302c0926b4ce079704fe5`
  - `202612010002_runtime_role.sql`: `fb4883c29c0fe4651772a8a821d1f22380c8006233666bc668cc75f74ff43fb5`
- `db/migrate.mjs` نسخه‌های ۱ ← ۲ ← ۳ را با بررسی sequence و checksum اعمال می‌کند. **هر سه (۱، ۲، ۳) اکنون روی Supabase زنده اعمال شده‌اند** (بازسازی فوق)؛ checksum مخزنی migration سوم: `a256af3f674e6ac20b4d6146cd36d4b6da5585ed6afa1671e4fdf5ca4d4c22a5`. فایل‌های اعمال‌شده را ویرایش نکنید؛ تغییر schema فقط با migration جدید نسخه‌دار از طریق runner.

## ۵. نقشهٔ کد

- `public/index.html`, `public/app.js`, `public/styles.css`: پنل فارسی؛ بخش‌های مقاصد، صف بازبینی (تأیید/رد با step-up)، مدیران تلگرام و ورود/قطع نشست Owner اضافه شده‌اند. **به‌روز ۲ دسامبر:** دارک‌مود کامل (توکن‌های رنگ متکی بر CSS vars + سوییچ روشنه/تاریک در هدر با `localStorage` + `<meta name="color-scheme">`)؛ پیام خوش‌آمد بعد از ورود موفق بدون token در متن؛ صفحهٔ «دریافت پیام» (`GET /api/admin/telegram/updates` → `telegram_updates` با `LIMIT 100 DESC`، بدون توکن) با لینک کنار سکشن بات؛ پیل وب‌هیوک بر اساس `registered` زنده با کلاس `is-warning`.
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
- `tests/`: **۸۲ تست** شامل `flow-integration.test.mjs` (E2E PGlite)، `mtproto-flow.test.mjs` (مراحل ورود QR stateless/codec/service/publisher/setWebhook با fake؛ فایک client الزام `connect` قبل از `invoke` را assert می‌کند)، `admin-http.test.mjs` (webhook + QR owner-login؛ fake repository متد transaction-only را فقط از طریق `transaction` می‌دهد)، `admin-vercel-function.test.mjs` (assertion ممنوعیت rewrite عمومی `/api`). برخی integrationها با PGlite ایزوله‌اند، نه Supabase واقعی.

## ۶. کارهای باقی‌مانده — **اولویت فعلی مالک: (۱) جواب `/start` در تلگرام  (۲) QR و انتشار سلف**

1. **[اول] تشخیص سکوت بات با runbook بخش ۳٫الف** — اول فیلد `enabled` از `GET /api/admin/webhook` و ناسازگاری `'1'`/`'true'` با runtime را بررسی کنید؛ بعد audit → updates → jobs. رفعِ همان یک قدم احتمالاً کل مسئله را باز می‌کند.
2. **[دوم] تفکیک خطای QR:** کد خطای مجزا برای فاز `connect` در `requestQrLogin`/`pollQrLogin` (جزئیات در ۳٫الف ب) + در صورت تأیید `useWSS:false` یا مسیر اتصال جایگزین؛ فقط بعد از دیدن کد خطای جدید تصمیم بگیرید. (`TELEGRAM_API_ID/HASH` در Vercel اختیاری است؛ پیش‌فرض جفت Desktop.)
3. **پس از ورود QR:** انتشار سلف (`loadClient` → `client.invoke(startChannelMessagesCopy(...))`) و `sendAsAdmin = channel`؛ اولین پاسخ واقعی بات (`/start` و پیام خوش‌آمد) را در تلگرام ببینید — راستی‌آزمایی از داخل sandbox با curl به vercel.app ممکن نیست؛ از پنل/network انجام دهید.
4. **فعال‌سازی webhook با دکمهٔ پنل** (دراپ‌اون تلگرام باید از «Disable» به «Enable» تبدیل شود): سپس `GET /api/admin/webhook` باید `registered: true` و `pendingUpdateCount: 0` و `liveState: ok` بدهد و ردیف `webhook.enable` در `app_private.audit_events` موجود باشد؛ بعد `/start` واقعی، منو، consent و دریافت محتوا را با `@crush_sh_bot` آزمایش کنید.
5. **تنظیم مقاصد از پنل**: `getChat`/`getChatMember` برای گروه staging و کانال مقصد (chat id دستی هم می‌پذیرد)؛ سپس ادمین‌های تلگرام. (`known_chats` در بازسازی DB صفر شد — بعد از درست‌شدن webhook یک پیام به بات بفرستید.)
6. **انتشار staging**: publish واقعی روی کانال مقصد؛ بررسی `channels.getSendAs`/`send_as=channel`/`drop_author`؛ `FLOOD_WAIT` رعایت و timeout به `PUBLISH_UNCERTAIN` (retry کور ممنوع). تخلیه با cron روزانه یا دکمهٔ «تخلیهٔ صف».
7. **آزمون حذف/آلبوم/رسانه**: `/delete` با لینک مقصد، آلبوم و media matrix.
8. **امنیت و عملیات**: security review مستقل، backup/restore، monitoring، rollback و revoke؛ سپس rollout تدریجی با مجوز Owner. (worker اختیاری VPS فقط در صورت نیاز به drain لحظه‌ای.)
## ۷. تست و شواهد

آخرین اجرای محلی (این جلسه، پس از PR پنجم): `npm ci`، `npm test` **۸۲/۸۲ موفق**؛ `npm audit` **صفر آسیب‌پذیری** (شامل `telegram@2.26.22`). پوشش: migrationهای ۱–۳ با PGlite، E2E جریان کاربر (رضایت→اینتیک→تصمیم→انتشار مسدود→نرخ→نشست owner)، state machine ورود Owner (با الزام connect-before-invoke در فایک‌ها)، گردش publish با fake MTProto (send-as/هویت/FLOOD_WAIT)، relay بدون افشای session، webhook با stub transaction-only، تصمیم اتمیک و rollback، assertion ممنوعیت rewrite عمومی `/api`. smoke سرور dev: UI و routeهای جدید پاسخ درست دادند. این نتایج تست زندهٔ Telegram، تست load، ممیزی امنیتی مستقل یا اثبات سازگاری runtime تولید نیست — **دو مشکل باز بخش ۳٫الف با تست محلی پوشش داده نمی‌شوند.**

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
- **تاریخچهٔ PRهای این جلسه (همه merge شده‌اند):** PR #2 (`abf9e05` — QR، flow، معماری فقط-Vercel) → PR #3 (`b6f218f` — `listDestinationBindings` + rewrite عمومی که API را شکست) → PR #4 (`22a9493` — rewrite پیشوندی، دارک‌مود، پیام خوش‌آمد، «دریافت پیام») → PR #5 (`38e1f0c`/merge `1c511d1` — transaction کردن appendAuditها، GET /webhook زنده، `connect()` در QR/publisher). رشتهٔ commit شاخه: `…254da43…e24e364` → `39e922d` → `3681a03` → `723e957` → `38e1f0c`.
- **حادثهٔ بازگیت (حل‌شده، الگوی بازیابی):** وسط جلسه HEAD محلی به base `75587e1` reset شد و `node_modules` پاک شد (یک رویداد). الگوی درست: `git fetch` → `git diff origin/<branch> --stat` برای دیدن فایل‌های ازدست‌رفته → `git reset origin/<branch>` (index+HEAD به remote، کار‌درخت حفظ) → بازسازی/commit مجدد. هرگز `git reset --hard` بدون مقایسه با remote. بعد از هر reset هم `npm ci` لازم است.
- **quirkهای ابزار:** `gh pr create` با backticks در body متن را خراب می‌کند → از `--body-file` با heredoc نقل‌قول‌دار استفاده کنید؛ `gh pr edit --body-file` با خطای GraphQL در پروژه‌ها می‌شکند → با REST `gh api -X PATCH`؛ `gh pr merge --merge` ممکن است exit0 بی‌صدا بدهد → state را با `gh pr view --json state` تأیید کنید؛ `execute_query` Supabase فقط **آخرین statement** را برمی‌گرداند (هر query جدا اجرا شود) و به `project_ref: tngkizgsaczmixbfbgml` و schema کامل `app_private.` نیاز دارد؛ curl/fetch_page به هر `vercel.app` از sandbox = `SSL_ERROR_SYSCALL` (بدون استثنا).

## ۹. هشدار دربارهٔ اسناد تاریخی

`docs/original-handoff/` بدون تغییر از ZIP استخراج شده؛ جملاتی مثل «پروژه هنوز ساخته نشده»، «production deployment ندارد»، «رضایت هنوز داده نشده» توصیف زمان نویسندهٔ قبلی‌اند. همچنین `docs/handoff-deployment-status-fa.md`, `README.md` و `docs/implementation-status-fa.md` ممکن است گزارش‌های زمانی قدیمی و متناقض داشته باشند. هیچ‌کدام مجوز افشای credential یا بازپخش migration نیستند. Agent بعدی باید با Git و metadata وضعیت روز را بررسی کند، نه اینکه صرفاً از تاریخ سند نتیجه بگیرد.
