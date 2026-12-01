# برنامهٔ اجرای پروژه با Agentها

**نسخه:** ۱ دسامبر ۲۰۲۶  
**مبنای برنامه:** `/home/user/telegram-bot-research-plan-fa.md`  
**وضعیت:** گیت صفر ثبت شده و اجرای محلی فاز ۱ پیش رفته است. در `/home/user/telegram-bot-panel` UI، Bot API client، repository PostgreSQL، webhook handler (خاموش تا env) و Vercel function/config، domain/service guards، migration و PGlite integration test محلی پیاده شده‌اند. یک Vercel project خالی ساخته شده؛ هنوز auth/WebAuthn، routeهای مدیریتی، DB/Vault متصل، queue/MTProto worker، Supabase resource، Telegram webhook registration یا deployment نداریم.

## ۱) تصمیم‌های تثبیت‌شده

- **Bot API:** دریافت پیام کاربر، منوی دکمه‌ای، کارت‌های بررسی و callbackهای مدیران.
- **MTProto:** نشست حساب Owner، عامل اصلیِ forward/انتشار پس از تأیید. Owner باید عضو گروه moderation و مقصد باشد.
- **هویت عمومی:** پست در کانال باید به‌نام **خود کانال** دیده شود. Worker تنها وقتی می‌فرستد که `channels.getSendAs` اجازهٔ `send_as=channel` را تأیید کند؛ هرگز به پروفایل شخصی Owner fallback نمی‌کند.
- **ورود Owner:** کاربر تفسیر دستی از پنل را تأیید کرد: شمارهٔ Owner → کد رسمی Telegram → در صورت نیاز رمز دومرحله‌ای Telegram؛ QR مسیر اصلی نیست. جریان MTProto: `auth.sendCode` → `auth.signIn` → در صورت `SESSION_PASSWORD_NEEDED`، SRP و `auth.checkPassword`. این تأیید فقط طراحی است؛ POC واقعی به رضایت Owner و staging نیاز دارد.
- **امنیت نشست:** Vercel Function پنل/وب‌هوک را سرو می‌کند؛ session/auth key فقط در vault رمزگذاری‌شده و worker تک‌نویسنده می‌ماند. کد ورود، `phone_code_hash` و رمز 2FA فقط برای جریان ورود فعال و موقت‌اند.
- **ورود مدیر پنل:** username/password تصادفی در setup یک‌بارمصرف؛ هر دو در اولین ورود تغییر می‌کنند. Owner bootstrap key را مستقیماً در Vercel secret settings می‌گذارد؛ Passkey/WebAuthn اجباری و recovery با دو Passkey مستقل انتخاب شده. hostname نهایی Vercel مبنای WebAuthn خواهد بود؛ مقدار دقیق و `RP_ID` پس از ساخت پروژه قفل می‌شوند و enrollment دو Passkey و تست recovery هنوز انجام نشده‌اند.
- **توکن Bot API:** کاربر صریحاً تعیین کرد که توکن از وب‌پنل اضافه شود. توکن فقط از فرم مدیریتی احراز‌شده به endpoint سرور می‌رود؛ در مرورگر/لاگ/چت/URL نگه‌داری نمی‌شود و هرگز به کلاینت برنمی‌گردد. ذخیرهٔ پایدار تا تکمیل auth و provisioning/hardening خزانهٔ POC fail-closed است؛ افزودن/تعویض/وضعیت/قطع از پنل طراحی می‌شود.
- **مقصدها:** Owner dropdown قابل‌جست‌وجو برای کانال و گروه moderation می‌خواهد. فهرست فقط از چت‌های ثبت‌شده با updateهای مجاز Bot API ساخته می‌شود؛ onboarding لازم است و فهرست همهٔ چت‌ها خودکار فرض نمی‌شود. انتخاب/تغییر مقصد server-side verify، step-up و audit دارد.
- **زیرساخت:** Vercel project خالی `telegram-bot-panel` روی Hobby با مجوز Owner ساخته شد (`prj_j6JRZBtY9lyrKyBocr0gdIKTGIWp`)، اما Git/env/domain/deployment ندارد. Supabase Free فقط برای POC در Frankfurt با نام `telegram-bot-poc` و Vault انتخاب شده؛ پروژه/secret و production/upgrade نیازمند approval جدا هستند. Worker باید runtime پایدار، قفل سراسری و یک اتصال MTProto داشته باشد؛ Vercel Daemon فقط اگر entitlement و POC تک‌نویسندگی قبول شد.
- **پنج Skill نصب‌شده:** `system-design`, `api-design`, `messaging`, `secure-coding`, `testing`؛ هر Agent باید از چک‌لیست مربوط به نقش خود استفاده کند.

## ۲) نقش‌های Agent و مرز مسئولیت

| نقش | مسئولیت اصلی | مرز/محدودیت |
|---|---|---|
| **Orchestrator / Project Lead** | نگه‌داری SPEC، تقسیم کار، مدیریت dependencyها، ثبت تصمیم‌ها و گزارش گیت‌ها | کد production، credential یا Cloud resource بدون گیت انسانی ایجاد/تغییر نمی‌دهد |
| **System Architect** | معماری، threat model، state machine، ADR، قرارداد بین سرویس‌ها و failure modes | انتخاب پروژه/هزینه/region را به‌جای مالک انجام نمی‌دهد |
| **Security Agent** | احراز هویت پنل، CSRF/RBAC، manual Telegram auth، 2FA/SRP، vault، logging و threat review | رمز/کد/نشست را در issue، چت، log یا DB ذخیره نمی‌کند |
| **Backend & Data Agent** | schema، migrations، Inbox/Outbox، dedupe، PGMQ، audit و APIهای پنل | state را در حافظهٔ Function یا فایل محلی نگه نمی‌دارد |
| **Telegram Integration Agent** | Bot API intake/callback و Owner MTProto worker، media handling، `send_as=channel` | `FLOOD_WAIT` یا محدودیت Telegram را دور نمی‌زند؛ Owner profile را به‌عنوان fallback به‌کار نمی‌برد |
| **UI/UX Agent** | پنل Vercel، bootstrap مدیر با username/password یک‌بارمصرف، ورود دستی Owner، انتخاب مقصد کانال/گروه از پنل، منوی یکتای قابل‌ویرایش و کارت‌های مدیران | هیچ credential در browser storage/analytics نیست؛ تغییر مقصد و فرم‌های حساس در مجوز/step-up محدودند؛ وضعیت فقط با رنگ بیان نمی‌شود |
| **QA / Test Agent** | unit، integration، abuse/failure injection، media matrix و E2E staging مستقل | POC یا تستی روی کانال production اجرا نمی‌کند |
| **Ops / Deployment Agent** | انتخاب/پیکربندی worker runtime، secrets، monitoring، release و rollback | فقط پس از تأیید پروژه، هزینه، region و مقصد؛ rollout نهایی با تأیید Owner انسانی |

### قاعدهٔ همکاری

- Orchestrator مرجع اصلی است؛ هر ماژول یک Agent نویسنده و یک Reviewer مستقل دارد. Agentهای موازی روی همان فایل/ماژول هم‌زمان تغییر اعمال نمی‌کنند.
- Security و QA پیش از عبور از هر گیت حق توقف دارند. «تست سبز» بدون محیط staging و نتیجهٔ قابل‌بازتولید، تأیید محسوب نمی‌شود.
- PRها کوچک، دارای تست و قابل rollback باشند؛ secrets یا دادهٔ واقعی در PR/issue/fixture قرار نمی‌گیرد.

## ۳) مراحل اجرا و گیت‌ها

| مرحله | Agent اصلی | کار و خروجی | شرط عبور |
|---|---|---|---|
| **۰. تأیید scope و محیط** | Orchestrator + Owner | SPEC نهایی: Vercel `telegram-bot-panel`/Hobby؛ Supabase Free POC در Frankfurt + Vault با نام `telegram-bot-poc`؛ bootstrap key در Vercel secrets؛ Passkey/WebAuthn اجباری با recovery از دو Passkey مستقل؛ hostname نهایی Vercel مبنای RP ID؛ Owner خودش است، اما consent نهایی POC پس از آماده‌شدن staging | Vercel project خالی ساخته شده اما deployment/hostname ندارد؛ بعد از deployment، hostname دقیق/`RP_ID` قفل شود. Enrollment/backup test، setup-key lifecycle، `owner_user_id`، staging destinations و consent جداگانهٔ POC بازند؛ Supabase هنوز ساخته نشده |
| **۱. اسکلت، قرارداد و threat model** | Architect + Security | **انجام‌شدهٔ محلی:** domain core، Bot API client، webhook handler/Vercel adapter (disabled by default)، PostgreSQL repository، migration runner با dry-run/approval/checksum و integration تست‌شده با PGlite. **باقی:** auth/WebAuthn، routeهای مدیریتی، threat model/ADR نهایی و اتصال DB/Vault | RP ID/origin/challenge و دو Passkey؛ bootstrap/session/RBAC/CSRF review؛ integration در Supabase واقعی پس از approval؛ secret scan؛ فقط webhook route بعد از env؛ هیچ write route مدیریتی پیش از auth فعال نشود |
| **۲. ورود دستی و MTProto POC** | Telegram Integration + Security | با تأیید جداگانهٔ Owner، ورود دستی به حساب Owner و آزمون فقط روی staging channel/group؛ فرم شماره، `auth.sendCode`, کد با `auth.signIn`, چالش `SESSION_PASSWORD_NEEDED`, SRP/`auth.checkPassword`, تطبیق `owner_user_id`, vault، `channels.getSendAs`, `send_as=channel`, forward/album, revoke و single-writer | ADR **GO/NO-GO**؛ Owner آگاهانه تأیید کند؛ sender در clientهای هدف فقط کانال باشد؛ کد/رمز در log/DB/browser storage نباشد؛ worker lock/revoke آزموده شود. NO-GO یعنی توقف publisher و بازطراحی، نه fallback خودکار |
| **۳. دیتابیس و صف پایدار** | Backend & Data + Architect | migrations، `telegram_updates`, `submissions`, `outbox`, `publisher_jobs`, `audit_events`; PGMQ و stored function اتمیک؛ consumer با visibility timeout | transaction/dedupe تست؛ duplicate update/callback اثر موازی نسازد؛ queue redelivery و outbox recovery تست؛ latency و قیمت project انتخاب‌شده سنجیده |
| **۴. Bot API intake و منوی کاربر** | Telegram Integration + UI/UX | `/start`, disclosure/opt-in، شناسهٔ داخلی، webhook secret، یک منوی اصلی که با edit به‌روز می‌شود، rate limit و خطاهای کاربر | webhook نامعتبر رد؛ update تکراری مورد تازه نسازد؛ menu پیام تکراری بی‌دلیل نسازد؛ بدون اطلاع‌رسانی/تأیید لازم محتوا پذیرفته نشود |
| **۵. گروه خصوصی moderation** | Telegram Integration + UI/UX | copy محتوا به گروه، کارت هویت جدا، کارت یکپارچهٔ آلبوم، دکمه‌های تأیید/رد/اصلاح، allowlist و audit | فقط Bot API bot و Owner session مجاز به sourceهای لازم دسترسی داشته باشند؛ غیرادمین رد؛ double-click/رقابت ادمین‌ها فقط یک تصمیم بسازد؛ media matrix ثبت شود |
| **۶. انتشار Owner** | Telegram Integration + Backend | اتمیک‌کردن approve و job؛ Owner worker با `messages.forwardMessages`; `send_as=channel`; stable `random_id`; وضعیت `PUBLISH_UNCERTAIN`; رعایت `FLOOD_WAIT` | خروجی کانال دقیقاً به‌نام کانال؛ source/submitter/Owner attribution ناخواسته نباشد؛ timeout مبهم کورکورانه retry نشود؛ PGMQ redelivery و قفل تک‌نویسنده pass |
| **۷. پنل عملیات و انتشار مدیر** | UI/UX + Backend + Security | setup key یک‌بارمصرف؛ username/password تصادفی و تغییر هر دو در ورود اول؛ Passkey/WebAuthn اجباری و recovery با دو Passkey مستقل؛ افزودن/تعویض Bot token؛ dropdown staging/production از registry چت‌های دیده‌شده؛ وضعیت صف/worker/session و audit | hostname نهایی Vercel/RP ID, WebAuthn challenge/origin و enrollment دو Passkey، lost-device recovery, hash/rate-limit, session/CSRF/RBAC pass؛ token read-back/log نشود؛ تغییر مقصد step-up + audit؛ code/2FA فقط relay موقت؛ non-admin publish رد |
| **۸. حذف با لینک** | Security + Telegram Integration | parser سخت‌گیر، تطبیق مقصد، تأیید دومرحله‌ای، Bot API در صورت حق لازم؛ MTProto aged-delete فقط پس از POC | هیچ URL خارجی fetch نشود؛ کانال/پیام اشتباه حذف نشود؛ حذف قدیمی بدون مجوز POC fail-closed؛ audit و uncertain state داشته باشد |
| **۹. آزمون staging و آمادگی انتشار** | QA + Security + Ops | E2E، failure injection، تست login code/2FA، media matrix، backup/restore، monitoring و runbook | همهٔ گیت‌ها پاس؛ خروجی sender=channel؛ no secrets؛ session revoke و rollback تمرین؛ هیچ تستی روی production channel نباشد |
| **۱۰. Production rollout** | Ops با تأیید Owner | production secrets از مسیر امن، webhook، DB/region، worker تک‌نمونه، مانیتورینگ و rollout مرحله‌ای | Owner مقصد/هزینه را تأیید کند؛ staging sign-off؛ alerts صف/FLOOD_WAIT/uncertain روشن؛ rollback و revoke آماده؛ deployment نهایی با تأیید انسانی |

## ۴) طراحی جریان دستی ورود Owner

1. مدیر با bootstrap key که Owner مستقیماً در Vercel secret settings می‌گذارد setup را claim می‌کند؛ username/password تصادفی فقط یک‌بار نشان داده و در اولین login هر دو عوض می‌شوند. سپس یک Passkey اصلی و یک Passkey پشتیبان مستقل ثبت و مسیر بازیابی تست می‌شود. پروژهٔ Vercel ساخته شده اما deployment hostname ندارد؛ مقدار دقیق hostname و `RP_ID` پس از اولین deployment قفل می‌شوند و تا آن زمان auth عملیاتی فعال نیست. نقش «شروع اتصال Owner» فقط superadmin است؛ این login با login تلگرام فرق دارد.
2. خود Owner شمارهٔ حساب را در پنل وارد می‌کند. Vercel route درخواست مجاز را به Owner worker می‌رساند؛ **همان worker** که auth connection را باز کرده `auth.sendCode` را اجرا می‌کند.
3. UI فقط روش تحویل رسمی‌ای را که Telegram برگردانده نمایش می‌دهد؛ Owner کد را شخصاً در فرم پنل وارد می‌کند. Worker `phone_code_hash` و challenge را موقتاً در حافظه نگه می‌دارد و `auth.signIn` را اجرا می‌کند.
4. اگر `SESSION_PASSWORD_NEEDED` آمد، پنل فیلد 2FA را باز می‌کند؛ رمز از مسیر HTTPS/CSRF-protected به همان worker relay می‌شود. کتابخانهٔ معتبر SRP را می‌سازد و `auth.checkPassword` را اجرا می‌کند. رمز تلگرام، کد ورود و `phone_code_hash` نباید در bot chat، log، DB، queue، browser storage یا Vercel env بمانند.
5. Worker شناسهٔ Telegram حساب را با `owner_user_id` ثابت مقایسه می‌کند. mismatch: authorization قطع/رد می‌شود. موفقیت: session/auth key با envelope encryption در vault ذخیره و فقط worker ناشر به آن دسترسی می‌گیرد.
6. UI وضعیت اتصال، زمان، worker، cooldown/`FLOOD_WAIT` و revoke را نشان می‌دهد. Owner می‌تواند از پنل disconnect کند و در Telegram Active Sessions هم authorization را revoke کند.

**محدودیت:** login code و رمز 2FA secret هستند؛ از کاربر نخواهید آن‌ها را در همین چت یا گروه مدیران بفرستد. اگر کتابخانه/relay نتواند ورود موقت را بدون ماندگاری و log تضمین کند، اتصال باید fail-closed شود. فقط روش تحویل رسمی‌ای که خود Telegram اعلام می‌کند پذیرفته می‌شود؛ SMS یا درخواست مجدد کد هرگز برای دورزدن محدودیت به‌زور انتخاب/تکرار نمی‌شود.

## ۵) گیت‌های تست اجباری

- **Admin bootstrap/Passkey:** bootstrap key یک‌بار مصرف و atomically consumed؛ credential تصادفی فقط یک‌بار؛ تغییر اجباری username/password؛ hash مقاوم، rate-limit/lockout، CSRF/session rotation؛ WebAuthn challenge replay/expiry، origin/RP ID mismatch، credential duplicate، enrollment و recovery path تست شود.
- **Manual auth:** کد منقضی/اشتباه، replay، `phone_code_hash` اشتباه، rate-limit، `SESSION_PASSWORD_NEEDED`، رمز 2FA اشتباه، cooldown، `owner_user_id` mismatch، قطع worker وسط ورود، حذف تمام state موقت.
- **Secrets:** log/trace/analytics/DB/queue/preview build/browser storage اسکن شود؛ کد و رمز 2FA و auth key هرگز ظاهر نشوند. فرم‌ها `no-store`, `autocomplete=off`, same-origin, CSRF-protected باشند.
- **Sender identity:** `channels.getSendAs` فقط peerهای مجاز را نشان دهد؛ پست واقعی staging فقط channel identity داشته باشد؛ Owner personal profile یا origin نویسنده نشان داده نشود؛ در عدم امکان publish مسدود باشد.
- **Moderation:** غیرادمین، callback replay، دو ادمین هم‌زمان، reject، آلبوم ناقص، source/card separation، update duplicate و queue redelivery.
- **Telegram limits:** `FLOOD_WAIT` به cooldown تبدیل شود؛ `allow_paid_floodskip` استفاده نشود؛ هیچ retry به‌قصد دور زدن محدودیت انجام نشود.
- **Deletion:** لینک public/private/Discussion، کانال اشتباه، host تزریقی، حذف خارج از حق/محدوده، aged-delete POC، uncertain outcome و تأیید نهایی.
- **Privacy/media:** متن، عکس، ویدیو، voice, document, sticker, poll, album, forwarded input و protected/unsupported; مدیران/Owner به‌عنوان بینندگان مجاز در disclosure؛ channel هیچ کارت هویت یا byline ناخواسته‌ای نگیرد.
- **E2E:** `manual Owner login → /start → submit → review → approve → Owner forward as channel`, reject، ارسال مدیر، delete با لینک، disconnect/revoke. فقط staging.

## ۶) موازی‌سازی مجاز

- پس از مرحلهٔ ۱، Backend/DB و UI user-menu می‌توانند موازی شوند، چون قراردادهای schema/API تثبیت شده‌اند.
- Manual Owner auth POC با Bot API intake مستقل است، اما Owner Publisher/production send تا **GO** آن POC مسدود می‌ماند.
- QA test matrix را هم‌زمان با پیاده‌سازی می‌نویسد ولی test نتیجه را مستقل می‌کند؛ نویسندهٔ ماژول، reviewer نهایی همان ماژول نیست.
- Deployment و Cloud provisioning موازی با کدنویسی نیست مگر Owner project/plan/region را تأیید کرده باشد؛ هیچ Agent پروژه یا secret ایجاد/تغییر نمی‌دهد.

## ۷) ورودی‌های باقی‌مانده پیش از ادامه و اتصال ابری

- Vercel: `telegram-bot-panel` روی Hobby انتخاب شده؛ روش دامنه هم انتخاب شده—hostname نهایی Vercel؛ مقدار دقیق/`RP_ID` پس از ساخت و زمان ساخت/deploy هنوز باز است. چیزی ساخته نشده.
- Supabase Free فقط برای POC در Frankfurt + Vault انتخاب شده؛ نام `telegram-bot-poc` ثبت شده؛ روش نگه‌داری DB password و حدود واقعی سرویس باید پیش از provisioning بررسی شود. Production/upgrade جداگانه approval می‌خواهد؛ پروژه‌ای ساخته نشده.
- Passkey/WebAuthn اجباری؛ recovery با دو Passkey مستقل انتخاب شده. hostname/`RP_ID` پس از ساخت Vercel و enrollment/backup test هنوز لازم‌اند؛ setup-key lifecycle و `owner_user_id` مورد انتظار بازند. Bootstrap key را Owner خودش در secret settings می‌گذارد؛ هرگز در گفتگو نفرستد.
- مقصدهای staging: dropdown از chatهایی که Bot API updates ثبت کرده؛ onboarding bot/member/admin rights قبل از فهرست‌شدن لازم است. Destination IDs و production scope هنوز بازند. Bot token فقط پس از auth/Vault از پنل وارد می‌شود؛ هیچ token/code/password/bootstrap key را در گفتگو نفرستید.
- تصمیم feed یا Discussion، حذف پیام‌های قدیمی، retention و disclosure/opt-in.
- کاربر گفته خودش Owner است و ورود دستی را تأیید کرده؛ رضایت جداگانهٔ POC را فقط پس از آماده‌شدن staging می‌دهد. `owner_user_id` و staging destinations هنوز لازم‌اند.

تا پیش از این ورودی‌ها، Agentها می‌توانند SPEC، migrations پیشنهادی، threat model و test plan بسازند؛ ولی نباید پروژهٔ ابری، webhook، credential یا deployment بسازند.