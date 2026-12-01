# پژوهش و طرح فنی: سامانهٔ دریافت، moderation و انتشار محتوای تلگرام

**تاریخ بررسی:** ۱ دسامبر ۲۰۲۶  
**دامنهٔ پژوهش:** تحقیق مستند و برنامهٔ اجرا. از آن زمان کد محلی ساخته شده و بنا به مجوز تازه، پروژهٔ خالی Vercel `telegram-bot-panel` ایجاد شده است؛ هنوز deployment یا پروژهٔ Supabase/Telegram integration نداریم.

## خلاصهٔ تصمیم

پیشنهاد به‌روز بر اساس توضیح شما **Bot API intake/UI + MTProto Owner Publisher + پنل وب امن + worker تک‌نمونه** است. این انتخاب هنوز منوط به POC نشست، `send_as` و forward metadata است:

1. بر اساس نیاز شما، معماری **Bot API برای دریافت/تعامل + MTProto user session حساب Owner برای عملیات اصلیِ ارسال و forward پس از تأیید** است. Bot API پیام کاربران را می‌گیرد، کپی staging را به گروه خصوصی مدیران می‌فرستد و منو/کارت‌های دکمه‌ای را مدیریت می‌کند؛ Owner worker همان پیام staging را با MTProto به مقصد می‌فرستد. حساب Owner باید عضو گروه moderation و مقصدهای لازم باشد. **هویت قابل‌مشاهدهٔ فرستنده در کانال: خودِ کانال**؛ Owner فقط actor اجرایی است. `send_as` باید به کانال مقصد تنظیم و در POC تأیید شود؛ در صورت نبود مجوز، هرگز به پروفایل شخصی Owner fallback نشود.
2. `copyMessage`/`copyMessages` فقط در مسیر **intake → گروه بررسی** به‌کار می‌رود؛ انتشار اصلی از مسیر Owner MTProto و `messages.forwardMessages` است. `drop_author` و `send_as` در schema وجود دارند، اما نبود attribution یا مجوز را تضمین نمی‌کنند؛ باید روی staging، با متن/رسانه/آلبوم/forwardشده و کلاینت‌های هدف آزموده شوند. کارت هویت و دکمه‌های مدیران هرگز منبع انتشار نیستند. محتوای خود-افشاگرِ داخل متن/رسانه پاک نمی‌شود. [Telegram Bot API](https://core.telegram.org/bots/api) [Telegram MTProto schema](https://github.com/tdlib/td/blob/5d2c992b045cbe2cb17116b64d7dad36cadce16e/td/generate/scheme/telegram_api.tl)
3. وب‌هوک، پنل وب و APIهای کوتاه روی **Vercel Functions** بمانند؛ نشست MTProto فقط در یک **Worker پایدارِ تک‌نویسنده** اجرا شود. صف پیشنهادی PostgreSQL + **Supabase PGMQ** است، اما در اتصال فعلی پروژهٔ Supabase پیدا نشده و worker persistence باید جداگانه انتخاب/POC شود. Vercel Queues یا Daemon فقط اگر پروژهٔ مقصد entitlement، اتصال پایدار و single-writer را ثابت کند، جایگزین‌اند. صف‌ها duplicate side effect تلگرام را حذف نمی‌کنند. [Supabase Queues](https://supabase.com/docs/guides/queues) [Supabase PGMQ reference](https://supabase.com/docs/guides/queues/pgmq) [Vercel Queues](https://vercel.com/docs/queues) [Vercel Queue concepts](https://vercel.com/docs/queues/concepts)
4. **ورود Owner دستی از پنل وب** است: مالک شمارهٔ خودش را وارد می‌کند، کد ورود را طبق روشی که Telegram اعلام می‌کند دریافت و در پنل وارد می‌کند؛ worker از `auth.sendCode`/`auth.signIn` استفاده می‌کند و اگر `SESSION_PASSWORD_NEEDED` برسد، رمز دومرحله‌ای با SRP/`auth.checkPassword` گرفته می‌شود. کد و 2FA فقط در فرم احراز‌شدهٔ یک‌بارمصرف و به‌صورت transient از پنل به همان worker می‌روند؛ session پایدار و `api_id/api_hash` فقط server-side. Vercel Function session زنده را نگه نمی‌دارد؛ یک worker تک‌نویسنده لازم است. [Telegram user auth](https://core.telegram.org/api/auth) [auth.sendCode](https://core.telegram.org/method/auth.sendCode) [auth.signIn](https://core.telegram.org/method/auth.signIn) [auth.checkPassword](https://core.telegram.org/method/auth.checkPassword) [Vercel background workers](https://vercel.com/docs/background-workers)
5. **توکن Bot API از وب‌پنل تنظیم می‌شود**؛ نه در گفتگو و نه از فرمی که فقط در مرورگر ذخیره کند. endpoint سرور باید درخواست را پس از مجوز مدیر و CSRF بررسی کند، body/URL حساس را log نکند، با `getMe` سمت سرور اعتبارسنجی کند و secret را در Vault رمزگذاری‌شده نگه دارد. پنل فقط bot identity و status را نمایش می‌دهد؛ token read-back نمی‌شود. کاربر Supabase Vault و Supabase Free در Frankfurt را فقط برای POC انتخاب کرده؛ production/upgrade نیازمند approval جداست. تا ساخت و hardening Vault و auth، فرم واقعی غیرفعال و fail-closed می‌ماند. وب‌هوک و Owner MTProto credentialهای جدا هستند.
5. «پشتیبانی از هر نوع پیام بدون استثنا» را نمی‌شود با Bot API تضمین کرد: چند دسته پیام رسماً قابل‌کپی نیستند. موارد استثنا باید آشکارا به کاربر/مدیر گزارش شوند، نه اینکه بی‌صدا حذف شوند. [Telegram Bot API](https://core.telegram.org/bots/api)
6. `deleteMessage` در Bot API قاعدهٔ عمومی ۴۸ساعته دارد. حذف قدیمی‌تر با MTProto از نظر امکان متد قابل‌طرح است، اما مجوز دقیق حساب/کانال را هنوز تأیید نکرده‌ایم؛ فقط با POC و تأیید انسانی، وگرنه حذف دستی. [Telegram Bot API](https://core.telegram.org/bots/api) [Telegram MTProto schema](https://github.com/tdlib/td/blob/5d2c992b045cbe2cb17116b64d7dad36cadce16e/td/generate/scheme/telegram_api.tl)
7. **اکانت کاربری به معنی نامحدود یا مجازبودن دورزدن محدودیت نیست.** MTProto هم `FLOOD_WAIT` دارد؛ worker باید مکث کند و زمان اعلام‌شده را رعایت کند. از `allow_paid_floodskip` یا هر مسیر پولی برای دورزدن محدودیت استفاده نمی‌شود. Telegram اعلام می‌کند flooding/spam می‌تواند به ban منجر شود و third-party client باید ToS را رعایت کند؛ این سامانه فقط برای محتوای opt-in و workflow مجازِ کانال خود طراحی می‌شود. [Telegram API errors](https://core.telegram.org/api/errors) [Telegram API terms](https://core.telegram.org/api/terms) [Telegram MTProto schema](https://github.com/tdlib/td/blob/5d2c992b045cbe2cb17116b64d7dad36cadce16e/td/generate/scheme/telegram_api.tl) [Telegram app ID rules](https://core.telegram.org/api/obtaining_api_id)

**نتیجهٔ انتخاب:** مسیر پایه Bot API intake/UI + Owner MTProto publisher؛ **هویت عمومی فقط کانال**؛ ورود دستی Owner از پنل با کد و در صورت نیاز 2FA (کاربر تأیید کرد)؛ Bot token و dropdown مقصدها از وب‌پنل. Vercel project `telegram-bot-panel` روی Hobby با اجازهٔ Owner ساخته شده ولی Git/domain/env/deployment ندارد؛ hostname نهایی بعد از اولین deployment مشخص و مبنای WebAuthn/RP ID خواهد بود. Supabase Free در Frankfurt + Vault فقط برای POC انتخاب شده و نام پروژه `telegram-bot-poc` است؛ production/upgrade نیازمند approval جداست. مدیر با bootstrap username/password تصادفی، تغییر اجباری در ورود اول و Passkey/WebAuthn اجباری طراحی می‌شود؛ بازیابی با دو Passkey مستقل انتخاب شده؛ bootstrap key در secret settings گذاشته می‌شود. Dropdown فقط چت‌هایی را نشان می‌دهد که Bot API updateهای مجاز ثبت کرده‌اند. کاربر تأیید کرده خودش Owner است، اما رضایت جداگانهٔ POC را فقط پس از آماده‌شدن staging می‌دهد؛ هنوز `owner_user_id` یا هیچ authorizationی ثبت نشده. نشست Owner account-wide است. اگر POC رد شود، به Bot API-only یا ارسال با پروفایل شخصی Owner بی‌صدا fallback نمی‌کنیم؛ انتشار متوقف می‌ماند تا مالک runtime/طرح امن را عوض یا نیازمندی را صریحاً تغییر دهد. [Telegram user auth](https://core.telegram.org/api/auth)

---

## ۱) پنج Skill پیدا و نصب شد

پنج Skill زیر از مخزن Agent Skills انتخاب، بازبینی و به‌صورت project-local زیر `.agents/skills/` نصب شدند.

| Skill | کاربرد در این پروژه | مسیر نصب |
|---|---|---|
| `system-design` | مرزبندی سرویس‌ها، failure modeها و انتخاب کمینهٔ معماری | `.agents/skills/system-design/` |
| `api-design` | قرارداد وب‌هوک/Callback، timeout، خطا و idempotency | `.agents/skills/api-design/` |
| `messaging` | Inbox/Outbox، تحویل at-least-once، بازیابی و اثرهای تکراری | `.agents/skills/messaging/` |
| `secure-coding` | احراز هویت ادمین، اعتبارسنجی لینک، secrets و ورودی‌های غیرقابل‌اعتماد | `.agents/skills/secure-coding/` |
| `testing` | تست state machine، مرزها، integration و خرابی‌های بین سرویس‌ها | `.agents/skills/testing/` |

**منبع و بازبینی:** این Skillها از مخزن جامعهٔ `Quegenx/agent-skills` در commit ثابت `935b8a241aba255b6c790ed6c7426b6d148ab3eb` انتخاب شدند؛ محتوای `SKILL.md`ها پیش از نصب بازبینی و فقط پوشه‌های همین پنج Skill کپی شدند. در این پوشه‌ها فایل اجرایی نصب نشده است. این Skillها چک‌لیست مهندسی‌اند، نه منبع حقیقت دربارهٔ Telegram؛ واقعیت‌های محصول در ادامه از مستندات رسمی Telegram، Vercel، Supabase و EUR-Lex گرفته شده‌اند. [Agent Skills source commit](https://github.com/Quegenx/agent-skills/tree/935b8a241aba255b6c790ed6c7426b6d148ab3eb)

در طراحی زیر عملاً از قواعدشان استفاده شده است: state پایدار در دیتابیس، هر callback با انتقال state اتمیک، Inbox/Outbox و dedupe، تست failure path و عدم ادعای «exactly once» برای اثر خارجی‌ای که API ارائه‌دهنده idempotency key ندارد.

---

## ۲) یافته‌های فنی از مستندات رسمی

### ۲.۱ Bot API برای intake گروه بررسی؛ MTProto Owner برای انتشار

- **مرز مسئولیت:** Bot API `copyMessage`/`copyMessages` را برای رساندن ورودی کاربر به گروه moderation و حفظ آلبوم به‌کار می‌برد؛ این APIها به پیام مبدأ لینک نمی‌سازند. اما انتشار عمومیِ مصوب در این طرح با MTProto `messages.forwardMessages` از نشست Owner انجام می‌شود، نه با Bot API copy. [Telegram Bot API](https://core.telegram.org/bots/api) [Telegram MTProto schema](https://github.com/tdlib/td/blob/5d2c992b045cbe2cb17116b64d7dad36cadce16e/td/generate/scheme/telegram_api.tl)
- پیام‌های معمولی مانند متن، عکس، ویدیو، ویس، video note، استیکر، animation/GIF و سند از مسیر کپی قابل‌پیاده‌سازی‌اند؛ اما «هر چیزی» تضمین‌شدنی نیست. نمونهٔ استثناهای مستند: پیام service، paid media، giveaway و giveaway winners، invoice و widget. کپی quiz poll هم به معلوم‌بودن `correct_option_ids` وابسته است. [Telegram Bot API](https://core.telegram.org/bots/api)
- `copyMessages` می‌تواند پیام‌های ناموجود/غیرقابل‌کپی را رد کند و بعضی موارد را از خروجی جا بیندازد؛ بنابراین تعداد IDهای برگشتی باید با تعداد موردانتظار مقایسه شود و خروجی ناقص به‌عنوان موفقیت ثبت نشود. [Telegram Bot API](https://core.telegram.org/bots/api)
- `copyMessage` پارامتر `reply_markup` دارد، اما `copyMessages` چنین پارامتری ندارد و `sendMediaGroup` هم دکمهٔ inline برای کل آلبوم ارائه نمی‌کند. برای یک پیام تکی، دکمه‌ها می‌توانند روی همان پیام کپی‌شده باشند؛ برای آلبوم، کنترل‌های تأیید/رد باید روی یک کارت جدا در همان گروه قرار گیرند. [Telegram Bot API](https://core.telegram.org/bots/api)
- مسیر عادی نباید فایل را از Telegram دانلود و دوباره آپلود کند؛ این کار برای Bot API محدودیت دانلود ۲۰ مگابایت و سقف‌های ارسال/آپلود جداگانه دارد. کپی server-side از خود Telegram، بدون عبور بایت‌های رسانه از Vercel، مسیر مناسب‌تری است؛ اگر بعداً تبدیل/پاک‌سازی رسانه خواسته شود باید محدودیت‌ها دوباره بررسی شوند. [Telegram Bot API](https://core.telegram.org/bots/api)

**قید مهم:** «کپی بدون پیوند به پیام مبدأ» با «پاک‌کردن نشانه‌های هویتی از محتوای پیام» یکی نیست. نام/آیدی داخل متن، چهره یا صدای فرستنده، watermark، دادهٔ داخل فایل یا متن forwardشده باید جداگانه در POC و بازبینی انسانی بررسی شود. مستند Bot API چنین پاک‌سازی‌ای را تضمین نمی‌کند. همچنین پیام Bot API که در گروه مدیران دیده می‌شود، فقط برای اعضای مورداعتماد همان گروه است؛ کارت هویت عمداً اطلاعات فرستنده را جداگانه نشان می‌دهد. [Telegram Bot API](https://core.telegram.org/bots/api)

### ۲.۲ الگوی منو و دکمه‌ها

- در گفت‌وگوی خصوصی بات، یک **پیام منوی اصلیِ پایدار** نگه دارید: `chat_id` و `menu_message_id` ذخیره شود و با `editMessageText`/`editMessageReplyMarkup` صفحهٔ فعلی و دکمه‌ها به‌روزرسانی شوند، به‌جای ارسال یک پیام منوی تازه برای هر جابه‌جایی. اگر پیام پاک شده یا دیگر قابل‌ویرایش نیست، آن‌وقت منو دوباره ساخته و شناسه‌اش جایگزین شود. [Telegram Bot API — Updating messages](https://core.telegram.org/bots/api#updating-messages)
- Inline keyboard دکمه‌های callbackدار را برای مسیرهای «ارسال محتوا / راهنما / وضعیت / لغو» و برای مدیران «تأیید / رد / درخواست اصلاح / حذف» به‌کار ببرد. پس از callback سریع `answerCallbackQuery` برگردانده شود؛ مجوز و وضعیت در backend بررسی شوند، نه در callback data.
- اگر Bot API و Telegram client هدف دکمه‌های رنگی را پشتیبانی کنند، از styleهای `primary` (آبی)، `success` (سبز) و `danger` (قرمز) استفاده شود؛ رنگ به‌تنهایی معنی/مجوز نیست، برچسب نوشتاری باید واضح باشد و طراحی بدون رنگ هم قابل استفاده بماند. [Telegram Bot API — InlineKeyboardButton](https://core.telegram.org/bots/api#inlinekeyboardbutton)
- در گروه مدیران، برخلاف منوی کاربر، برای **هر پرونده یک کارت مستقل** بماند تا audit و context گم نشود؛ دکمه‌های هر کارت بعد از تصمیم، غیرفعال/ویرایش شوند. آلبوم یک کارت کنترل مشترک دارد، نه چند کارت تکراری.
- UI عمدتاً دکمه‌ای باشد؛ commandها (`/start`, `/publish`, `/delete`) فقط به‌عنوان entry point یا مسیر پشتیبان بمانند. ظاهر دکمه‌ها بین Telegram clientها متفاوت است و باید در کلاینت‌های هدف آزمایش شود.

### ۲.۳ بات در گروه مدیران

- بات‌های عادی در گروه به‌طور پیش‌فرض Privacy Mode دارند؛ باتی که ادمین گروه باشد همهٔ پیام‌های گروه را می‌گیرد. پس برای خواندن پیام‌های مدیران در گروه، بات را در گروه بررسی ادمین کنید یا تنظیمات Privacy Mode را آگاهانه تغییر دهید. [Telegram Bot features](https://core.telegram.org/bots/features)
- طبق FAQ تلگرام، بات‌ها حتی در حالت ادمین پیام‌های بات‌های دیگر را دریافت نمی‌کنند؛ برای جلوگیری از loop این رفتار وجود دارد. اگر قرار است یک ربات دیگر در گروه پست منتشر کند، باید این مورد جداگانه طراحی و آزمایش شود. [Telegram Bots FAQ](https://core.telegram.org/bots/faq)
- Owner publisher برای forwardکردن source messageهای staging باید با همان حساب MTProto عضو گروه بررسی و مجاز به خواندن آن باشد؛ بنابراین گروه private و اعضایش allowlist‌شده بمانند. این عضویت به Owner و سایر مدیران دسترسی به محتوا و کارت هویت می‌دهد و باید در disclosure/سیاست دسترسی لحاظ شود.

### ۲.۴ ارسال با نشست Owner و هویت قابل‌مشاهده

- عملیات ارسال/forward از **نشست حساب Owner** اجرا می‌شود، اما انتخاب محصول برای مخاطب این است که sender فقط **کانال مقصد** باشد، نه پروفایل شخصی Owner. در POC باید `channels.getSendAs` برای مقصد فراخوانی شود و `send_as` فقط روی هویت کانالِ مجاز تنظیم شود؛ فقط peerهایی که Telegram برای همان مقصد برمی‌گرداند قابل‌استفاده‌اند. اگر کانال در لیست مجاز نباشد یا ارسال با آن رد شود، fail-closed؛ هرگز به Owner profile یا Bot API انتشار fallback نکنید. [Telegram channel API](https://core.telegram.org/api/channel) [channels.getSendAs](https://core.telegram.org/method/channels.getSendAs)
- برای نیاز فعلی، کانال باید فرستندهٔ قابل‌مشاهده بماند و پروفایل/امضای شخصی Owner به مخاطب نمایش داده نشود. `send_as=channel` و نتیجهٔ دیداری در کلاینت‌ها بررسی شود؛ اگر تنظیم signatures/profiles فعلی نام Owner را نشان می‌دهد، go-live متوقف می‌شود تا مالک دربارهٔ تنظیم سراسری تصمیم بگیرد. در این طرح بدون تأیید، تنظیمات کانال production تغییر نمی‌کنند. [Telegram channel API](https://core.telegram.org/api/channel) [Telegram channel signatures](https://core.telegram.org/method/channels.toggleSignatures)
- نشست MTProto پس از احراز هویت درخواست‌ها را با هویت حساب اجرا می‌کند و دامنه‌اش به یک کانال محدود نیست. Telegram حساب می‌تواند نشست‌های فعال را ببیند و revoke کند؛ session/auth key را مانند credential کامل login محافظت کنید. [Telegram user auth](https://core.telegram.org/api/auth)

### ۲.۵ معنی «ریپلای در کانال»

اگر منظور کامنت زیر یک پست کانال است، Telegram آن را در خود feed کانال ذخیره نمی‌کند؛ کامنت‌ها threadهای پیام در **گروه Discussion لینک‌شده به کانال** هستند. پس برای این قابلیت باید گروه Discussion وجود داشته باشد و Publisher پیام را در thread درست بفرستد. اگر منظور فقط پست جدید در feed است، این نیاز جدا و ساده‌تر است. [Telegram Discussion API](https://core.telegram.org/api/discussion)

### ۲.۶ لینک حذف و مجوزها

- لینک پیام عمومی معمولاً `t.me/<username>/<id>` و لینک خصوصی `t.me/c/<channel>/<id>` است؛ لینک‌های thread/کامنت هم شکل‌های بیشتری دارند. پارسر باید فقط کانال تنظیم‌شده را قبول کند و لینک‌های گروه/کانال دیگر را رد کند. [Telegram message links](https://core.telegram.org/api/links)
- `deleteMessage` در Bot API قاعدهٔ عمومیِ کمتر از ۴۸ ساعت و محدودیت‌های دیگری دارد؛ برای حذف پیام متعلق به دیگران در کانال، بات به حق `can_delete_messages` نیاز دارد؛ `can_post_messages` برای حذف پیام خروجی خود بات کافی است. [Telegram Bot API](https://core.telegram.org/bots/api)
- schema رسمی MTProto متد `channels.deleteMessages` را نشان می‌دهد، اما وجود متد نه محدودیت سن/مجوز حساب Owner را ثابت می‌کند و نه تضمین می‌کند کانال واقعی قابل‌حذف باشد. برای پیام قدیمی، فقط پس از POC با حساب و کانال staging و تأیید انسانی اجرا شود؛ تا آن زمان رویهٔ دستی حفظ شود. [Telegram MTProto schema](https://github.com/tdlib/td/blob/5d2c992b045cbe2cb17116b64d7dad36cadce16e/td/generate/scheme/telegram_api.tl)
- لینک را نباید به‌عنوان URL آزاد `fetch` کرد. آن را با parser استاندارد تجزیه کنید، `hostname/path/channel/message_id` را allowlist کنید و هیچ درخواست HTTP به مقصد دلخواه نفرستید. این کار هم SSRF را حذف می‌کند و هم از حذف در کانال اشتباه جلوگیری می‌کند.

### ۲.۷ Webhook و Vercel

- Telegram دو شیوهٔ دریافت update دارد: polling با `getUpdates` یا webhook؛ هم‌زمان قابل استفاده نیستند. برای Vercel، webhook مناسب است: HTTPS، endpoint کوتاه، و بررسی header `X-Telegram-Bot-Api-Secret-Token`. Telegram برای پاسخ ناموفق webhook دوباره تلاش می‌کند و updateهای دریافتی بیش از ۲۴ ساعت نگه داشته نمی‌شوند؛ `update_id` برای حذف تکرارها به کار می‌آید. [Telegram Bot API](https://core.telegram.org/bots/api)
- Vercel Queues در مستندات بررسی‌شده Beta و برای همهٔ planها اعلام شده؛ delivery at-least-once است. Idempotency key می‌تواند enqueue تکراری را مهار کند، اما به‌تنهایی side effect بیرونیِ MTProto `messages.forwardMessages` را exactly-once نمی‌کند و تضمین single-writer یا session persistence نیست. [Vercel Queues](https://vercel.com/docs/queues) [Vercel Queue concepts](https://vercel.com/docs/queues/concepts)
- **برای Owner Publisher، پیشنهاد معماری Supabase PGMQ** است: صف Postgres-native، jobهای DB می‌توانند با state/outbox اتمیک شوند، و `read` با visibility timeout برای pull consumer است؛ پیام در عدم ack دوباره قابل‌دیدن می‌شود. PGMQ به‌تنهایی worker دائمی، session lock یا exactly-once تلگرام را فراهم نمی‌کند؛ consumer پایدار و تک‌نویسنده باید جداگانه اجرا شود. اتصال فعلی پروژهٔ Supabase ندارد، بنابراین این تصمیم هنوز ساخت/قیمت‌سنجی/POC می‌خواهد. [Supabase Queues](https://supabase.com/docs/guides/queues) [Supabase PGMQ reference](https://supabase.com/docs/guides/queues/pgmq) [Supabase Queue consumer guide](https://supabase.com/docs/guides/queues/consuming-messages-with-edge-functions)
- Vercel Schedules جایگزین event-driven queue برای dispatch فوری نیست: در مستندات بررسی‌شده، Hobby حداقل فاصلهٔ ۱۵ دقیقه‌ای و jitter دارد؛ برخی صفحه‌های قدیمی Cron Jobs هم محدودیت‌های متفاوتی نشان می‌دهند، پس رفتار/plan پروژهٔ مقصد باید جدا تأیید شود. در این طرح schedule فقط recovery/reconciliation و housekeeping است. [Vercel Schedules](https://vercel.com/docs/schedules) [Vercel Schedule limits](https://vercel.com/docs/schedules/limits) [Vercel Cron pricing](https://vercel.com/docs/schedules/cron-jobs/usage-and-pricing)
- Vercel برای کارهای بلندمدت گزینه‌هایی مثل Queues، Workflows و Daemons دارد؛ Daemon برای worker پیوسته مناسب است، ولی در Beta مستند شده و storage محلی‌اش پایدار نیست. وضعیت باید در دیتابیس/صف بماند، نه در فایل محلی تابع. [Vercel background workers](https://vercel.com/docs/background-workers)
- توابع Vercel باید نزدیک دیتابیس قرار گیرند تا latency رفت‌وبرگشت کم شود؛ پروژه‌های جدید به‌طور پیش‌فرض `iad1` دارند مگر region تنظیم شود و `fra1` هم در فهرست رسمی است. برای Supabase در Frankfurt، `fra1` را در POC ارزیابی کنید؛ مجازبودن/تنظیم دقیق در پروژهٔ هدف را هنوز بررسی نکرده‌ایم. [Vercel Function regions](https://vercel.com/docs/functions/regions)
- Supabase منطقهٔ مشخص Central EU با نام `eu-central-1` در Frankfurt دارد و region یک پروژه بعد از ساخت قابل‌تغییر نیست؛ بنابراین انتخاب region باید پیش از ساخت انجام شود. این انتخاب برای latency/data residency مفید است، اما به‌تنهایی ادعای انطباق قانونی نیست. [Supabase regions](https://supabase.com/docs/guides/platform/regions)

### ۲.۸ دادهٔ شخصی

Telegram user ID، نام کاربری، متن/رسانه و پیوند بین شناسهٔ داخلی و شخص، دادهٔ قابل‌شناسایی‌اند. GDPR اصولی مانند محدودیت هدف، کمینه‌سازی داده و محدودیت مدت نگه‌داری را مقرر می‌کند؛ پیش از انتشار عمومی باید متن اطلاع‌رسانی، مبنای پردازش و retention policy روشن شود. این طراحی مشاورهٔ حقوقی نیست. [GDPR (EUR-Lex)](https://eur-lex.europa.eu/legal-content/EN-DE/TXT/?uri=CELEX%3A32016R0679)

### ۲.۹ مرور نمونه‌بات‌های ناشناس: الگوی UX و معماری، نه کد قابل‌اعتماد

این مخزن‌های عمومی برای فهم کارکرد و تجربهٔ کاربری مرور شده‌اند؛ featureها بر اساس README/صفحهٔ مخزن گزارش می‌شوند، نه اجرای مستقل. هیچ‌کدام در این بررسی audit امنیتی یا تأیید ناشناس‌بودن قطعی نگرفته‌اند؛ پیش از اقتباس کد باید license، وابستگی‌ها و threat model جدا بررسی شود.

| نمونه | فناوری/الگوی اجرا | الگوهای قابل‌استفاده برای این نیاز | محدودیت و تفاوت |
|---|---|---|---|
| [TelegramDirect](https://github.com/DanMotive/TelegramDirect) | Go + SQLite؛ self-hosted و long polling روی VPS، گروه خصوصی ادمین‌ها | anonymous/named submission، شناسهٔ مستعار، چند مدیر، approve/reject، reply، متن/رسانه/آلبوم، انتشار کانال، تنظیم متن/دکمه و audit log | نمونهٔ نزدیک به moderation؛ معماری VPS/long-polling آن مستقیماً معماری Vercel webhook + MTProto worker نیست. قابلیت‌ها و امنیت فقط ادعاهای README هستند. |
| [telegram-anonymous-suggestion-bot](https://github.com/suvebka/telegram-anonymous-suggestion-bot) | JavaScript/Cloudflare Workers + Telegram webhook و KV برای جریان moderation | کپی به گروه بسته، برچسب و یادداشت مدیر، آلبوم و رسانه، انتشار کانال؛ README صریحاً می‌گوید این E2E/ناشناس‌بودن مطلق نیست و مدیر/مالک زیرساخت محتوا را می‌بیند | برای serverless intake و disclosure الگو می‌دهد؛ KV/Worker و ناشناس‌سازیِ مبتنی بر copy، جایگزین نیاز Owner MTProto و نشست پایدار ما نیست. |
| [AnonymosMessagesBot](https://github.com/ParsaAzima/AnonymosMessagesBot) | Python + SQLite؛ bot با منوی دکمه‌ای و deep link شخصی | inbox/pagination، reply و reaction دکمه‌ای، گزارش/بلاک، rate limit و تشخیص spam؛ نمونهٔ خوب برای «یک جریان کار با دکمه‌ها» | بیشتر anonymous inbox بین کاربران است، نه moderation و انتشار کانالی؛ پیکربندی/کد مخزن امنیتاً تأیید نشده و باید پیش از reuse بازبینی شود. |

**جمع‌بندی الگوها برای طراحی ما:** کارت moderation مشخص برای هر submission؛ شناسهٔ داخلی جدا از Telegram ID؛ چند ادمین و کنترل اتمیک double-click؛ دکمه‌های reply/edit/approve/reject و pagination؛ مدیریت آلبوم و گزارش/بلاک/rate-limit؛ audit کمینه؛ disclosure روشن اینکه مدیران هویت/محتوا را می‌بینند. از نمونه‌ها، این رفتارها را به‌عنوان نیاز UX می‌گیریم، نه اینکه repository را deploy یا credential/داده‌اش را اعتماد کنیم. برای منوی یکتای قابل‌ویرایش از الگوی بخش ۲.۲ استفاده می‌شود و کارت‌های مستقل پرونده‌های مدیران حفظ می‌شوند.

---

## ۳) مقایسهٔ راه‌حل‌ها

| معیار | A) Bot API فقط | B) Bot API + MTProto Owner Publisher | C) MTProto به‌تنهایی |
|---|---|---|---|
| دریافت پیام کاربران در بات | بله؛ بات DM را می‌گیرد | بله؛ Bot API این کار را می‌کند | برای سناریوی «کاربر به بات پیام می‌دهد» انتخاب طبیعی نیست؛ در عمل باز Bot API لازم می‌شود |
| نسبت‌دادن منبع در خروجی | `copyMessage`/`copyMessages` پیوند به پیام مبدأ نمی‌سازند؛ نبود هر attribution دیداری تضمین نیست | Bot API copy فقط تا گروه بررسی؛ Owner MTProto forward با `drop_author` نامزد POC است؛ منبع/هویت خروجی باید روی clientهای هدف تأیید شود | `drop_author`/send-as و نوع پیام‌ها جداگانه POC؛ معادل copy فرض نشود |
| هویت عمومی/عملیات Owner | فقط bot/channel، نه پروفایل Owner | Owner session ناشر است؛ **هویت قابل‌مشاهده باید کانال** باشد با `send_as=channel` و مجوز تأییدشده؛ در صورت شکست، fail-closed بدون personal-profile fallback | نشست کاربر، ولی دریافت خصوصی/دکمه‌های Bot API باز هم جایگزین نمی‌شود |
| فرمت‌ها | بیشتر پیام‌های معمول؛ چند استثنای رسمی | forward با user session، اما پشتیبانی هر نوع پیام/آلبوم جداگانه POC می‌خواهد؛ «همه بدون استثنا» تضمین نیست | بدون POC هیچ برتری کامل در همهٔ انواع فرض نمی‌شود |
| تناسب با Vercel | بهترین؛ webhook/functionهای کوتاه | متوسط/پرریسک؛ session امن و احتمالاً worker پیوسته لازم است | ضعیف‌تر؛ نشست و دریافت updateهای کاربر باید مدیریت شود |
| ریسک credentials | توکن بات | توکن بات + نشست با اختیار حساب کاربر | نشست حساب کاربر با دامنهٔ دسترسی بالاتر |
| حذف پیام قدیمی‌تر از ۴۸ ساعت | Bot API مستنداً محدود است | فقط پس از POC و تأیید مجوزها؛ در غیر این صورت دستی | فقط پس از POC؛ در این تحقیق تضمین نمی‌شود |
| ارزیابی | ساده‌تر، اما **نیاز شما دربارهٔ عامل اصلیِ ارسال/forward با حساب Owner را برآورده نمی‌کند**؛ فقط پس از تغییر صریح scope قابل‌قبول است | **گزینهٔ پیشنهادی با POC، رضایت Owner و worker تک‌نویسنده** | توصیه نمی‌شود؛ دریافت خصوصی کاربر و دکمه‌ها همچنان Bot API می‌خواهند |

### چرا ترکیب Bot API + Owner MTProto انتخاب شد؟

- Bot API دروازهٔ کاربر و لایهٔ UX است: intake، دکمه‌های رنگی callbackدار، منوی ادیت‌شونده و کارت‌های moderation.
- مطابق نیاز جدید، ارسال/forward تأییدشده به کانال و کارهای خاصی که باید با identity/مجوز Owner انجام شود از یک MTProto client جدا می‌آید؛ این client یک worker تک‌نویسنده می‌خواهد.
- `messages.forwardMessages` در schema رسمی TDLib شامل flagهای `drop_author` و `send_as` است؛ اینها نامزد POC هستند، نه اثبات نهایی نمایش بی‌انتساب یا مجوز کانال. خروجی و مجوزها باید روی کانال staging با کلاینت‌های تلگرام آزمایش شوند. [Telegram MTProto schema](https://github.com/tdlib/td/blob/5d2c992b045cbe2cb17116b64d7dad36cadce16e/td/generate/scheme/telegram_api.tl)
- نشست Owner دسترسی در سطح حساب کاربری است؛ MTProto محدودیت FLOOD_WAIT را حذف نمی‌کند و نباید به‌عنوان راه دورزدن rate-limit/ToS استفاده شود.
- اگر POC/security review نشست Owner را رد کرد، انتشار متوقف و طراحی دوباره می‌شود؛ Bot API-only فقط در صورت تغییر صریح نیازمندی توسط مالک قابل‌انتخاب است و fallback خودکار نیست.

---

## ۴) معماری پیشنهادی

```text
کاربر ── /start / متن / رسانه ─► Telegram Bot API
                                      │ webhook HTTPS + secret_token
                                      ▼
                                 Vercel Functions ◄──── پنل وب Vercel
                           auth/session + route checks       │
                                      │                     ├─ settings / archive / audit
                                      │                     └─ ورود دستی Owner: phone / code / 2FA
                                      ▼
                 Supabase PostgreSQL + PGMQ (Frankfurt, proposed)
              users / submissions / audit / outbox / publisher_jobs
                         │                          ▲
         Bot API copy + │                          │ result/status
         identity card  │                          │
                         ▼                          │
      گروه خصوصی بررسی مدیران (Bot admin + Owner session member)
            content + card + per-case buttons
                         │ callback (Bot API)
                         ▼
                Vercel Function (auth + atomic state)
                         │ enqueue approved job
                         ▼
                       PGMQ ──pull(1)──► MTProto Owner Worker
                                          one process / single-writer lock
                                          session from encrypted server-side vault
                                                │
                              messages.forwardMessages(drop_author, send_as=channel)
                                                ▼
                                      کانال یا thread گروه Discussion

مدیر ── /delete link + confirm ─► strict parse + rights/policy check ─► Bot API recent or Owner worker (POC-gated)

Vercel Daemon فقط اگر entitlement و تک‌نویسندگی در POC پاس شوند؛ در غیر این صورت worker پایدار جدا.
Vercel Functions هیچ‌وقت session/auth key را بارگذاری یا نگه‌داری نمی‌کنند.
```

### جریان‌های مورد انتظار

#### الف) `/start` و شناسهٔ داخلی

1. کاربر `/start` می‌زند؛ بات پیام اطلاع‌رسانی می‌دهد که مدیران محتوای ارسالی و مشخصات فرستنده را در گروه خصوصی می‌بینند و در صورت تأیید محتوا، انتشار عمومی می‌شود؛ برای ادامه باید اطلاع‌رسانی/شرایط انتشار را تأیید کند. مبنای قانونی پردازش را مالک با مشاورهٔ لازم تعیین می‌کند؛ این متن به‌تنهایی مشاورهٔ حقوقی نیست.
2. پس از تأیید کاربر، یک `public_number` عددی جدا از Telegram ID ساخته می‌شود؛ پیشنهاد: عدد تصادفی با unique constraint و retry در صورت برخورد. بات این شماره را به خود کاربر اعلام می‌کند؛ شماره **کد ورود/احراز هویت نیست** و در کانال منتشر نمی‌شود.
3. Telegram ID واقعی فقط در دیتابیس محدود و کارت گروه مدیران نگه‌داری شود؛ در کانال هیچ‌وقت قرار نگیرد.

#### ب) دریافت و ساخت آیتم بررسی

1. Webhook، secret header را بررسی می‌کند؛ `update_id` با unique constraint ثبت می‌شود تا retry تلگرام همان ورودی را دوباره نسازد.
2. متن/رسانه بدون دانلود فایل با Bot API `copyMessage`/`copyMessages` به گروه خصوصی بررسی کپی می‌شود؛ این کپی، source messageی است که Owner worker بعداً می‌تواند forward کند. «بدون پیوند به پیام مبدأ» اثبات نمی‌کند هر نوع attribution یا metadata در clientها حذف شده باشد. در POC هم پیام اولیهٔ خود کاربر و هم forward قبلی/آلبوم را بررسی کنید؛ اگر source/author ناخواسته در کانال دیده شد، آن مورد خودکار منتشر نشود و مسیر اصلاح/عدم‌پذیرش جدا طراحی شود.
3. اطلاعات فرستنده در یک کارت جداگانهٔ گروه مدیران می‌آید: `public_number`، Telegram user ID، نام/username (اگر تلگرام ارائه کند)، زمان و case code. در صورت مجازبودن تنظیمات حریم خصوصی تلگرام، دکمهٔ `tg://user?id=<id>` هم می‌تواند مدیر را به پروفایل کاربر ببرد؛ کارکرد آن باید روی کلاینت‌های مورد استفاده تست شود. این کارت در کانال منتشر نمی‌شود. [Telegram Bot API](https://core.telegram.org/bots/api)
4. برای پیام تکی دکمه‌های «تأیید» و «رد» روی کارت کنترل قرار می‌گیرند. برای آلبوم، updateها با `media_group_id` جمع می‌شوند؛ پس از پایان quiet-window کالیبره‌شده، `copyMessages` به گروه می‌رود، source chat/message IDs و ترتیب در DB ثبت می‌شود و یک کارت مشترک تصمیم‌گیری ساخته می‌شود. تا آلبوم کامل/پایدار نشده، انتشار ممنوع است.
5. گروه باید private و اعضایش allowlist‌شده باشند؛ Bot API bot برای دیدن پیام مدیران ادمین گروه باشد و حساب Owner هم عضوِ محدودشده به همین workflow باشد تا worker بتواند source messageهای تأییدشده را بخواند. ردکردن، محتوا را در همان گروه نگه می‌دارد و وضعیت/دکمه‌ها را به «رد شد» تغییر می‌دهد؛ می‌توان آن را در topic آرشیو همان گروه سامان داد.

#### پ) تأیید و انتشار با حساب Owner

1. Callback فقط وقتی پذیرفته می‌شود که `chat_id` همان گروه مدیران و `from.id` در allowlist ادمین‌ها باشد؛ نام/username به‌تنهایی مجوز نیست.
2. تغییر `PENDING → APPROVED` با update شرطی/transaction انجام می‌شود؛ فقط یک مدیر برنده می‌شود. Outbox در همان transaction ساخته می‌شود.
3. Owner worker، source message/آلبومِ کپی‌شده در گروه بررسی را با MTProto `messages.forwardMessages` به کانال می‌فرستد؛ حساب Owner باید همان گروه را بخواند. هویت عمومی طبق تصمیم شما باید **کانال مقصد** باشد: POC مجازبودن `send_as=channel` را با `channels.getSendAs` بررسی کند و `drop_author` را برای حذف source attribution ناخواسته آزمایش کند. وجود این flagها در schema، خروجی یا مجوز را تضمین نمی‌کند؛ اگر هویت کانال قابل‌اجرا/تأیید نیست، ارسال fail-closed و بدون نمایش پروفایل Owner متوقف شود. فقط message IDهای محتوای مصوب می‌روند؛ کارت هویت، callback و دکمه‌های گروه هرگز source انتشار نیستند. [Telegram MTProto schema](https://github.com/tdlib/td/blob/5d2c992b045cbe2cb17116b64d7dad36cadce16e/td/generate/scheme/telegram_api.tl) [Telegram channel API](https://core.telegram.org/api/channel)
4. در موفقیت، `random_id` ثابت هر پیام، message IDهای کانال، `send_as` انتخاب‌شده و نتیجه در DB ثبت می‌شود؛ گروه review با Bot API به `PUBLISHED` تغییر می‌کند. آلبوم/ترتیب/caption و انواع پیام هرکدام تست مستقل دارند.
5. خطای `FLOOD_WAIT_X` یعنی worker کارهای همان حساب را تا زمان مجاز مکث می‌کند؛ `allow_paid_floodskip` یا مسیر دورزننده استفاده نمی‌شود. timeout مبهم به `PUBLISH_UNCERTAIN` می‌رود؛ `random_id`/reconciliation کمک می‌کنند، اما برای side effect بیرونی ادعای exactly-once نمی‌کنیم. [Telegram API errors](https://core.telegram.org/api/errors) [Telegram MTProto schema](https://github.com/tdlib/td/blob/5d2c992b045cbe2cb17116b64d7dad36cadce16e/td/generate/scheme/telegram_api.tl)

#### ت) انتشار مستقیم مدیر یا مالک

برای انتشار متن/رسانهٔ مدیر از داخل گروه:

- **پیشنهاد پایه:** topic جداگانهٔ «پیش‌نویس انتشار»؛ ادمین مجاز محتوا را می‌فرستد، Bot API کارت کنترل جدا با «پیش‌نمایش / درخواست اصلاح / انتشار با Owner / لغو» می‌سازد، و فقط پس از تأیید ادمین مجاز، Owner worker message ID مشخص‌شده را با MTProto به مقصد می‌فرستد. Bot API پیام ادمین را ویرایش نمی‌کند؛ اصلاح با ارسال نسخهٔ جدید/تعویض draft انجام می‌شود.
- برای متن، مدیر می‌تواند روی متن reply کند و `/publish` بزند؛ bot باید پیام مرجع را ثبت کند، اما عملیات خروجی را Owner worker انجام می‌دهد.
- برای آلبوم، بات updateها را تا پایان quiet-window در گروه‌بندی جمع می‌کند؛ worker با `messages.forwardMessages` فقط بعد از تأیید منتشر می‌کند. تست شود که grouping/caption/ترتیب حفظ می‌شوند.
- Owner account باید عضو/ادمین مقصدهای لازم باشد؛ پست باید با `send_as=channel` دیده شود، نه پروفایل Owner. مجوز را با `channels.getSendAs` بررسی و در POC تأیید کنید؛ اگر کانال در فهرست مجاز نیست، انتشار متوقف شود.
- اگر «ریپلای» منظور کامنت زیر پست کانال است، مقصد thread گروه Discussion لینک‌شده است؛ پست جدید در feed عملیات جداست. [Telegram Discussion API](https://core.telegram.org/api/discussion)
- Bot API همچنان کارت و callbackها را می‌فرستد؛ این انتخاب عمداً پیام‌های moderation را از کاربر مخفی نمی‌کند و دکمه‌های قابل اتکا را حفظ می‌کند.

#### ث) درخواست حذف پیام با لینک

1. فقط ادمین مجاز `/delete <message-link>` می‌فرستد.
2. Parser فقط شکل‌های لینک پیام عمومی/خصوصی را می‌پذیرد، کانال را با مقدار تنظیم‌شده تطبیق می‌دهد، شناسهٔ پیام را استخراج می‌کند و **هیچ URL خارجی را fetch نمی‌کند**. لینک کامنت در Discussion باید مسیر جدا داشته باشد.
3. بات کارت تأیید نشان می‌دهد: کانال هدف، شناسهٔ پیام، لینک و در صورت امکان preview. دکمهٔ «حذف قطعی» فقط برای ادمین مجاز کار می‌کند.
4. پیام اخیر را Bot API فقط در صورت داشتن حق لازم حذف کند؛ چون پست معمولاً با Owner منتشر شده، بات برای حذف پیام مدیر/حساب دیگر به `can_delete_messages` نیاز دارد (حق حذف پیام‌های خود بات کافی نیست). اگر سن یا مجوز خارج از محدوده بود، پس از POC می‌توان `channels.deleteMessages` را از Owner worker امتحان کرد. حق حذف/اثر واقعی هنوز تضمین نیست؛ بدون POC خطای روشن + حذف دستی. [Telegram Bot API](https://core.telegram.org/bots/api) [Telegram message links](https://core.telegram.org/api/links) [Telegram MTProto schema](https://github.com/tdlib/td/blob/5d2c992b045cbe2cb17116b64d7dad36cadce16e/td/generate/scheme/telegram_api.tl)

#### ج) پنل مدیریت و ورود نشست Owner

- **دو login جدا** هستند: (۱) احراز هویت مدیر پنل، (۲) مجوز MTProto برای حساب Owner. انتخاب کاربر: bootstrap یک‌بارمصرف با key که Owner خودش مستقیماً در Vercel secret settings می‌گذارد؛ username/password تصادفی فقط یک‌بار نمایش داده و در ورود اول هر دو عوض می‌شوند؛ Passkey/WebAuthn برای مدیر اجباری است. دامنهٔ RP از hostname نهایی Vercel می‌آید و `RP_ID` پس از ایجاد/تثبیت آن قفل می‌شود؛ بازیابی با دو Passkey مستقل انتخاب شده، اما enrollment و تست recovery هنوز انجام نشده‌اند. این credential با ورود Vercel و Telegram user-session فرق دارد. Telegram Login Widget یا هویت Mini App به‌تنهایی user-session MTProto نمی‌دهد. تا تعیین hostname/`RP_ID` و تست enrollment، backup Passkey و کنترل‌های دیگر، پنل واقعی/routeهای حساس فعال نشوند.
- نشست پنل در cookieهای `Secure; HttpOnly; SameSite` با rotation پس از login/تغییر نقش و idle/absolute expiry باشد؛ CSRF و authorization سمت سرور برای هر route/action اجباری، و برای عملیات حساس step-up re-auth لازم باشد. نه session token و نه Telegram credential در `localStorage`/URL قرار نگیرد؛ صفحات حساس `no-store` و سیاست CSP/امنیت مناسب داشته باشند. [OWASP Authentication Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Authentication_Cheat_Sheet.html) [OWASP Session Management Cheat Sheet](https://cheatsheetsseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html)
- **کانال و گروه moderation از پنل مدیریت شوند**؛ انتخاب کاربر: dropdown قابل‌جست‌وجو که فقط chatهایی را نشان می‌دهد که بات از updateهای مجاز شناخته/ثبت کرده است، نه فهرست خودکار همهٔ چت‌ها. Onboarding و rights لازم (از جمله ثبت updateهای مرتبط) پیش‌شرط‌اند؛ هر محیط staging/production مقصدهای مجزای server-side دارد. انتخاب نهایی server-side با `getChat`/`getChatMember` و حق‌های لازم verify شود؛ تغییر مقصد step-up و audit قبل/بعد می‌خواهد. اگر چت هنوز شناخته نشده یا permission ناقص است، راهنمای onboarding نشان داده و ذخیره/انتشار fail-closed شود. [Telegram Bot API](https://core.telegram.org/bots/api)
- فقط superadmin مجاز است login را آغاز کند؛ **خود Owner** شمارهٔ تلفن حساب را در پنل وارد می‌کند. Owner worker همان auth connection را باز می‌کند و `auth.sendCode` را فراخوانی می‌کند؛ UI بر اساس روش تحویل اعلام‌شدهٔ Telegram از Owner می‌خواهد کد را از برنامهٔ رسمی Telegram یا مسیر رسمیِ ارائه‌شده دریافت و در پنل وارد کند، سپس worker با `auth.signIn` وارد می‌شود. کد را از کاربر در Telegram chat نخواهید و روش SMS را دور نزنید/به‌زور انتخاب نکنید. [Telegram user auth](https://core.telegram.org/api/auth) [auth.sendCode](https://core.telegram.org/method/auth.sendCode) [auth.signIn](https://core.telegram.org/method/auth.signIn)
- Phone, code, `phone_code_hash` و challenge state فقط در حافظهٔ همان worker و تا پایان/انقضای جریان بمانند؛ هرگز در DB, queue, logs, analytics, browser storage, URL یا Vercel env ذخیره نشوند. فرم‌ها same-origin HTTPS, CSRF-protected, `Cache-Control: no-store`, بدون third-party scripts و `autocomplete=off` باشند؛ هر مرحله پس از ارسال پاک شود. کدِ نامعتبر/منقضی فقط با اقدام دستی Owner و رعایت rate limit دوباره درخواست شود؛ هیچ retry خودکار یا چرخهٔ بی‌نهایت درخواست کد نباشد.
- پس از login، Telegram `user_id` را با `owner_user_id` از پیش پیکربندی‌شده مقایسه کنید؛ mismatch یعنی قطع همان authorization و رد فوری، نه اتصال حساب دیگری به‌عنوان ناشر.
- **رمز دومرحله‌ای تلگرام (2-Step Verification password) را در login flow صریحاً پشتیبانی کنید**؛ این رمز با کد ورود Telegram و رمز پنل فرق دارد. اگر پس از `auth.signIn`، Telegram `SESSION_PASSWORD_NEEDED` برگرداند، پنلِ مدیرِ احراز‌شده یک فرم یک‌بارمصرف می‌دهد؛ رمز از same-origin HTTPS/CSRF-protected endpoint فقط به auth flow معلقِ همان Owner worker تحویل می‌شود. همان MTProto client با کتابخانهٔ معتبر، SRP را طبق پروتکل محاسبه و `auth.checkPassword` را اجرا می‌کند؛ Vercel route صرفاً relay است و session زنده را نگه نمی‌دارد. رمز در bot chat، log، analytics، database، Vercel env، `localStorage`/`sessionStorage` ذخیره نمی‌شود؛ فرم `autocomplete=off` باشد، ورودی پس از ارسال پاک شود و server آن را فقط در حافظهٔ کوتاه‌عمر نگه دارد و فوراً discard کند. `PASSWORD_HASH_INVALID` با خطای امن و cooldown نشان داده شود؛ retry خودکار/حدس‌زدن و دورزدن 2FA ممنوع است. اگر relay امن/کتابخانهٔ درست فراهم نیست، fail-closed و login لغو شود. [Telegram user auth — 2FA/SRP](https://core.telegram.org/api/auth) [auth.checkPassword](https://core.telegram.org/method/auth.checkPassword)
- `api_id/api_hash` فقط server-side، از اپ ثبت‌شدهٔ خودتان؛ session/auth key مثل credential کامل حساب نگه‌داری شود: رمزگذاری envelope/KMS، کلید جدا از ciphertext، بدون log/analytics/browser storage، دسترسی فقط برای Publisher worker. [Telegram app ID rules](https://core.telegram.org/api/obtaining_api_id)
- پنل `owner session status`, زمان اتصال، نوع کلاینت/دستگاه، وضعیت worker، FLOOD_WAIT، صف و `UNCERTAIN`ها را نشان دهد؛ actionهای اتصال/قطع/حذف/تغییر مقصد step-up confirmation و audit داشته باشند. Owner باید بتواند session را از پنل قطع کند و از Telegram Active Sessions هم آن را revoke کند. [Telegram user auth](https://core.telegram.org/api/auth) [Telegram authorization methods](https://core.telegram.org/methods)
- این نشست به کل حساب کاربری دسترسی دارد، نه فقط به یک کانال. اگر ممکن است از یک حساب عملیاتِ اختصاصی با حداقل دسترسی‌های لازم استفاده شود؛ اگر حساب اصلی Owner الزام است، ریسک account-wide را صریح بپذیرید.
- اگر پنل به شکل Telegram Mini App باز شود، `initData` باید در سرور validate شود؛ `initDataUnsafe` قابل‌اعتماد نیست و خودش جایگزین مجوزهای سرور نیست. [Telegram Mini Apps](https://core.telegram.org/bots/webapps)

---

## ۵) state و دادهٔ پایدار

نمونهٔ state machine:

```text
COLLECTING_ALBUM → PENDING_REVIEW → APPROVED → PUBLISHING → PUBLISHED
                                      └──────→ PUBLISH_UNCERTAIN
                  └───────────────→ REJECTED
DELETE_REQUESTED → DELETE_PENDING → DELETED | DELETE_FAILED | DELETE_UNCERTAIN
```

حداقل دادهٔ پیشنهادی:

| جدول | داده‌های کلیدی |
|---|---|
| `telegram_users` | Telegram user ID (خصوصی)، `public_number` عددی، username/name حداقلی، زمان start/consent |
| `telegram_updates` | `update_id` unique، زمان دریافت، نوع رویداد، وضعیت پردازش |
| `submissions` | case UUID، کاربر داخلی، source/staging chat و message IDs، `media_group_id`، state، مدیر تصمیم‌گیر، channel message IDs |
| `outbox` / `pgmq` | job پایدار با dedupe key، ترتیب، visibility timeout، attempts، retry-after، و خطای خلاصه‌شده |
| `owner_sessions` | فقط metadata/status/device/session reference؛ ciphertext در vault رمزگذاری‌شده، نه مقدار خام در جدول عمومی |
| `publisher_jobs` | case/source IDs، channel target، `send_as`, stable `random_id`s، state `UNCERTAIN`، نتیجه و timestamp |
| `web_admins` / `admins` | username یکتا، password hash (نه خام)، `must_rotate_credentials`، role/permissions، MFA state و audit metadata؛ owner/role سمت سرور تعیین می‌شود و به ورودی browser اعتماد نمی‌شود |
| `audit_events` | چه ادمینی چه عملی را روی کدام case/session/target انجام داد و چه زمانی؛ بدون کد ورود، token، session material یا متن کامل بی‌دلیل |

قواعد:

- دیتابیس منبع حقیقت است؛ حافظهٔ Function و فایل محلی مبنای وضعیت نباشد.
- روی `update_id`، `(case_id, action)` و mappingهای لازم unique constraint بگذارید.
- update، outbox و در مسیر پیشنهادی PGMQ enqueue باید در transaction واحد/stored function اتمیک ثبت شوند؛ پس از commit job فوراً برای consumer visible است. اگر به‌جای PGMQ از Vercel Queues استفاده شود، outbox relay بلافاصله publish را تلاش کند و در شکست رکورد را باز بگذارد؛ webhook retry با `update_id` تکراری هم نباید زود برگردد، باید outboxهای منتشرنشده را دوباره dispatch کند. reconciliation دوره‌ای فقط recovery است، نه مسیر اصلی.
- PGMQ job با `read`/visibility timeout مصرف و فقط بعد از ثبت نتیجه ack/archive شود؛ crash پیش از ack باعث visible شدن مجدد می‌شود، پس side effect بیرونی باید `UNCERTAIN`/reconcile داشته باشد.
- Owner MTProto credential را به‌صورت **تک‌نویسنده** اجرا کنید: قفل سراسری DB/advisory lock برای `owner_session_id` + process mutex + یک اتصال اصلی؛ concurrency صف روی یک job برای account تنظیم شود، اما PGMQ visibility timeout به‌تنهایی session lock نیست. در از دست‌رفتن lock، worker ارسال تازه را fail-closed و اتصال را می‌بندد؛ deployment هنگام drain تا پایان/ثبت نتیجهٔ کار جاری صبر می‌کند. هرگز دو process هم‌زمان با یک auth key یا Vercel Function مستقیم به Owner session نداشته باشید.
- session فقط از encrypted vault خوانده شود؛ local ephemeral disk نه منبع حقیقت باشد نه جای session پایدار. اگر این runtime نتواند تک‌نمونه بودن و بازخوانی session امن را تضمین کند، worker باید روی سرویس پایدار دیگری اجرا شود.
- مجوزها در backend بررسی شوند؛ callback data را secret یا مجوز حساب نکنید.
- جداول از client عمومی قابل‌خواندن نباشند؛ اگر Supabase استفاده می‌شود، RLS روی جداول exposed و service-role فقط روی server باشد.
- بایت رسانه‌ها در Vercel/Supabase ذخیره نشوند مگر محصول واقعاً نیاز داشته باشد؛ برای کپی/فوروارد server-side، source chat/message IDs کافی‌اند. دانلود/پردازش رسانه مسیر جدا با سقف‌ها و threat model خودش است.
- retention برای هویت، محتوای staging و audit جدا تعریف شود. مدت را الان حدس نمی‌زنم؛ باید مالک سرویس تعیین کند.

---

## ۶) حریم خصوصی و نسبت‌دادن منبع

- در مسیر عادی، کاربر به بات می‌فرستد و Bot API محتوا را به گروه خصوصی moderation کپی می‌کند؛ سپس Owner worker همان staging message را با MTProto forward می‌کند. این copy برای moderatorها ناشناس نیست: گروه و حساب Owner می‌بینند متن/رسانه و کارت هویت. در هر دو hop باید با clientهای واقعی دید آیا byline، منبع، forward metadata یا هویت دیگری نمایش داده می‌شود.
- MTProto `drop_author` یک candidate برای حذف نام/منبع پیام اصلی است؛ وجود این flag در schema دلیل کافی برای وعدهٔ ناشناسی یا پنهان‌کردن مبدأ نیست. تست روی متن، رسانه، آلبوم، پیام forwardشده و کلاینت‌های Telegram هدف الزامی است. انتخاب محصول، نمایش **کانال به‌عنوان فرستنده** با `send_as=channel` است؛ `channels.getSendAs` و خروجی دیداری باید ثابت کنند کانال مجاز است و پروفایل Owner/نویسندهٔ ورودی به‌عنوان فرستنده ظاهر نمی‌شود.
- کارت شناسایی کاربر، Telegram ID و `public_number` جداگانه در گروه مدیران می‌آید؛ کارت و callbackها هیچ‌وقت منبع انتشار نیستند. `public_number` از Telegram ID مستقل است و در کانال درج نمی‌شود.
- نمی‌توان با forward هویت/اطلاعاتی را که کاربر در خود متن، تصویر، صدا یا زمینه گذاشته حذف کرد: نام، شماره، username، watermark، چهره، صدای قابل‌شناسایی، لینک و جزئیات شناسایی‌کننده. پاک‌سازی فایل به پردازش/آپلود مجدد نیاز دارد و در این طرح انجام نمی‌شود.

**معیار go-live:** پیش از ارسال، کاربر باید بداند moderatorهای مجاز **و حساب Owner** محتوای او و مشخصات حسابش را می‌بینند؛ انتشار تأییدشده عمومی است. POC تصویری روی staging باید نشان دهد sender قابل‌مشاهده **کانال مقصد** است، نه پروفایل Owner یا نویسندهٔ اصلی/forward origin؛ این را برای متن، رسانه، آلبوم و clientهای هدف بسنجید. اگر نتیجه نامطمئن است یا `send_as=channel` مجاز/قابل‌تأیید نیست، خودکار publish نشود و به پروفایل شخصی Owner fallback نکند. محصول همچنان نباید وعدهٔ «ناشناس‌بودن مطلق» بدهد: محتوای خود-افشاگر ممکن است شخص را شناسایی کند.

---

## ۷) Vercel و ذخیره‌سازی در دسترس فعلی

### بررسی دسترسی انجام‌شده

- **Vercel:** team متصل روی Hobby است. پس از تأیید صریح Owner، پروژهٔ خالی `telegram-bot-panel` ساخته شد (`prj_j6JRZBtY9lyrKyBocr0gdIKTGIWp`)، با output directory برابر `public`; Git repo، env، domain و deployment ندارد. پیکربندی محلی `vercel.json` توابع را برای Frankfurt (`fra1`) هدف می‌گیرد؛ این config هنوز با deployment واقعی validate نشده. دسترسی/entitlement عملی Queues یا Daemon و تک‌نویسندگی worker هنوز POC نشده‌اند. [Vercel Queues](https://vercel.com/docs/queues) [Vercel background workers](https://vercel.com/docs/background-workers)
- **Supabase:** اعتبار اتصال معتبر است؛ یک organization در دسترس است. پاسخ قبلی `list_projects` نامعتبر/بریده بود و به‌عنوان شاهدی برای وجود یا نبود پروژه استفاده نمی‌شود. کاربر Supabase Free در Frankfurt و Vault را فقط برای POC انتخاب کرده و نام پروژه را `telegram-bot-poc` تعیین کرده؛ هنوز project، DB یا Vault ساخته نشده و انتخاب production/upgrade به approval جداگانه نیاز دارد.
- **Telegram:** توکن BotFather، chat ID کانال/گروه، `api_id/api_hash` و session کاربر در اختیار نیست؛ بنابراین تست زندهٔ Telegram انجام نشده و هیچ credentialی نباید در این گفتگو فرستاده شود.

### استقرار پیشنهادی

- Webhook در Vercel Function و HTTPS؛ update پس از ثبت پایدار در DB جواب موفق بگیرد.
- DB گزینهٔ POC: Supabase Free Postgres در `eu-central-1`/Frankfurt؛ این انتخاب production را پوشش نمی‌دهد. Vercel Function هم نزدیک دیتابیس تنظیم شود. Region پروژهٔ Supabase بعد از ساخت قابل‌تغییر نیست؛ قبل از provisioning، سازگاری/حدود پلن Free و سرویس‌های لازم باید POC و تأیید شوند. [Supabase regions](https://supabase.com/docs/guides/platform/regions) [Vercel Function regions](https://vercel.com/docs/functions/regions)
- **صف پیشنهادی فعلی: Supabase PGMQ** transactional با PostgreSQL، چون Owner publisher باید worker پایدارِ pull-based و تک‌نویسنده داشته باشد؛ ولی در حال حاضر هیچ Supabase projectی در اتصال پیدا نشده و این انتخاب هنوز اجرا/قیمت‌سنجی نشده است. برای Bot API callback/webhookهای کوتاه‌مدت، Vercel Function مناسب است؛ برای صف MTProto به Function موازی/بی‌حالت تکیه نمی‌کنیم.
- Vercel Queues فقط اگر پروژهٔ مقصد دسترسی/entitlement آن را دارد و POC نشان دهد consumer می‌تواند MTProto auth key را با single-writer lock و اتصال پایدارِ session-safe حفظ کند، جایگزین قابل بررسی است؛ وجود queue به‌تنهایی تضمین single-process نیست. Vercel Daemon نیز فقط پس از اثبات entitlement, liveness, persistence, concurrency. اگر شرط‌ها برقرار نیست، worker persistent جداگانه لازم است. هیچ schedule دوره‌ای با فاصلهٔ طولانی مسیر فوری publish نیست؛ queue event-driven باشد، schedule فقط برای recovery/reconciliation. [Vercel Queues](https://vercel.com/docs/queues) [Vercel Queue concepts](https://vercel.com/docs/queues/concepts) [Supabase Queues](https://supabase.com/docs/guides/queues) [Supabase PGMQ reference](https://supabase.com/docs/guides/queues/pgmq) [Vercel background workers](https://vercel.com/docs/background-workers) [Vercel Schedules](https://vercel.com/docs/schedules) [Vercel Schedule limits](https://vercel.com/docs/schedules/limits)
- برای MVP، هیچ long-polling دائمی یا دانلود و تبدیل رسانه در Function لازم نیست. اگر MTProto انتخاب شد، نشست پایدار را در Function محلی/فایل نگه نمی‌داریم؛ Daemon فقط پس از تأیید entitlement پروژه و POC، یا یک worker جدا با storage/secret امن بررسی می‌شود. [Vercel background workers](https://vercel.com/docs/background-workers)

#### مقایسهٔ صف و worker

| گزینه | تناسب | محدودیت/ریسک | تصمیم |
|---|---|---|---|
| Supabase PGMQ + persistent consumer | transactional queue نزدیک PostgreSQL، visibility timeout/retry؛ مناسب pull تک‌نویسنده | پروژهٔ Supabase فعلی یافت نشد؛ هزینه/region/worker hosting باید انتخاب و POC شود | **پیشنهاد معماری**؛ منتظر پروژه/مالکیت و latency POC |
| Vercel Queues | event-driven consumer؛ Vercel Function برای jobs کوتاه | Queue به‌تنهایی MTProto session persistence/single-process را تضمین نمی‌کند؛ beta/at-least-once و entitlement عملی project-specific است | جایگزین فقط اگر worker/session شرط‌ها پاس شوند |
| Vercel Schedules / polling | reconciliation، stale job و cleanup | Hobby حداقل فاصلهٔ ۱۵ دقیقه‌ای به‌علاوه jitter؛ مناسب dispatch فوری نیست | فقط recovery/housekeeping |
| Vercel Daemon | worker پیوسته در صورت entitlement | وضعیت/دسترسی plan و persistence session باید تست شود؛ تک‌نمونه بودن فرض نشود | گزینهٔ مشروط؛ اگر POC fail شد worker persistent خارج Vercel |

---

## ۸) برنامهٔ چندمرحله‌ای برای Agent pipeline

هر مرحله باید خروجی قابل‌بازبینی، تست و شرط عبور داشته باشد. از فاز بعدی عبور نمی‌کنیم اگر شرطش پاس نشده باشد. برنامهٔ اجرایی جزئی‌تر—نقش Agentها، hand-off، جریان دستی ورود Owner از پنل، موازی‌سازی، گیت‌ها و ورودی‌های لازم—در [برنامهٔ پیاده‌سازی Agentها](./telegram-bot-agent-implementation-plan-fa.md) آمده است.

| فاز | نقش Agent و کار | خروجی | شرط عبور |
|---|---|---|---|
| 0. تصمیم محصول | Research/Architect: Owner به‌عنوان actor و **کانال به‌عنوان sender عمومی**؛ Vercel `telegram-bot-panel`/Hobby و Supabase Free Frankfurt + Vault برای POC (`telegram-bot-poc`) انتخاب شده‌اند؛ bootstrap key در Vercel secrets، password rotation اجباری و Passkey/WebAuthn اجباری با دو Passkey مستقل برای recovery؛ Owner دستی و dropdown از چت‌های شناخته‌شده | `SPEC.md` + ADR + media matrix | Vercel project خالی ساخته شده؛ پس از اولین deployment hostname دقیق و `RP_ID` ثبت شود. Supabase resource هنوز ساخته نشده؛ enrollment/backup Passkey، `owner_user_id`، رضایت جداگانهٔ POC پس از آماده‌شدن staging، feed/Discussion، delete scope، retention و production budget بازند |
| 1. پایه، پنل و threat model | **کد محلی نوشته‌شده:** Node.js domain core، Bot API client، PostgreSQL repository، webhook handler/Vercel adapter (خاموش پیش‌فرض)، migration runner با گیت dry-run/approval و integration test با PGlite؛ UI prototype و test suite. **باقی:** auth/WebAuthn، routeهای مدیریتی، threat model/ADR نهایی و DB/Vault متصل | schema/config/threat model/CI + UX | hostname نهایی Vercel و `RP_ID`/origin/challenge، enrollment/recovery با دو Passkey، bootstrap/session/CSRF/RBAC، Vault permission، Supabase integration پس از approval؛ هیچ secret در repo/log/preview |
| 2. Owner MTProto feasibility POC | Architect/Security: ورود دستی Owner فقط پس از رضایت جداگانه در زمان آماده‌شدن staging؛ staging channel/group؛ `auth.sendCode`/`auth.signIn` و `auth.checkPassword` در صورت 2FA، `owner_user_id` check، encrypted session vault، group membership، `send_as=channel`, `drop_author`, album/forward, stable `random_id`, single-writer runtime, revoke و deletion age/rights | report + ADR **GO / NO-GO** | کاربر گفته خودش Owner است، اما consent نهایی POC هنوز داده نشده؛ code/2FA flow امن pass؛ `send_as=channel` واقعاً channel را نشان دهد و Owner/submitter byline ناخواسته نباشد؛ session restore-revoke/worker lock pass؛ NO-GO یعنی توقف، نه Bot-only یا Owner-profile fallback خودکار |
| 3. Bot API intake و user menu | Implementer: `/start`, disclosure/opt-in، internal number، webhook secret, update dedupe, rate limit؛ یک menu message قابل‌ویرایش | Bot API intake flow | duplicate update مورد جدید نسازد؛ webhook نامعتبر رد؛ بدون disclosure/opt-in submission نه؛ menu بی‌جهت duplicate نسازد |
| 4. staging و media matrix | Implementer + Test: Bot API copy به private moderation group، sender card، album aggregation، per-case button card؛ Owner session read-only member | moderation intake | media matrix staging pass؛ هر type نامعتبر روشن گزارش شود؛ identity فقط برای اعضای مجاز؛ کارت جدا از source |
| 5. approve/reject/Owner publish | Implementer: callback authorization، اتمیک state + PGMQ job، MTProto Owner forward، uncertainty recovery | moderation pipeline | فقط یک تصمیم؛ reject هرگز publish نشود؛ آلبوم کامل؛ stable random IDs؛ timeout مبهم کور retry نشود |
| 6. انتشار مدیر/Discussion | Implementer: draft topic + preview/request-edit/confirm؛ Owner worker به feed یا thread بفرستد | admin publishing flow | فقط مدیر مجاز؛ مقصد/thread/send_as صحیح؛ پیش‌نمایش و تأیید؛ source message قابل‌خواندن؛ attribution POC pass |
| 7. حذف لینک | Security + Implementer: strict parser، تأیید دومرحله‌ای، Bot API recent، Owner MTProto aged-delete فقط در صورت POC | delete flow | URL/host/target اشتباه و غیرادمین رد؛ age/permission/uncertain شفاف؛ حذف قدیمی فقط با اثبات و runbook |
| 8. E2E و آماده‌سازی انتشار | Test/Security/Ops: staging، failure injection، monitoring، runbook، rollback/incident drill | گزارش تست و عملیاتی | تمام ماتریس‌ها پاس؛ sender دقیقاً کانال و بدون profile/forward attribution ناخواسته؛ panel/manual code/2FA/revoke/queue/FLOOD_WAIT و rollback تمرین؛ target production انسانی تأیید |
| 9. Production rollout | Deployment Agent با تأیید انسانی: Vercel panel/webhook، DB/region، persistent worker، secret scope و rollout تدریجی | deployment + runbook | preview/staging سلامت و بدون production secrets؛ alerts queue lag/uncertain/FLOOD_WAIT؛ session revoke/rollback تمرین؛ Owner sign-off |

### ماتریس تست لازم

1. **ورودی/هویت:** `/start` دوباره، دو user با username یکسان/بدون username، collision شناسهٔ داخلی، نمایش Telegram ID و دکمهٔ `tg://user?id=` در گروه خصوصی مدیران، متن شامل HTML/Markdown، user نامعتبر/محدود، rate limit.
2. **انواع پیام:** متن entityدار، عکس با caption، ویدیو، voice، video note، GIF/animation، sticker، سند، poll و quiz، چندرسانه‌ای/آلبوم، پیام forwardشده، protected/paid یا نوع غیرقابل‌forward. برای هر مورد بررسی شود: در گروه مدیران قابل‌مشاهده است؟ با MTProto `drop_author` در کانال چه attributionی دارد؟ در خطا چه می‌شود؟
3. **مجوز مدیر:** callback دستکاری‌شده، callback replay، user غیرادمین، مدیر خارج از گروه، دو مدیر هم‌زمان، دستور `/publish` عادی/غلط.
4. **خرابی بین سرویس‌ها:** webhook retry، duplicate `update_id`، 429 با `Retry-After`، timeout قبل/بعد از اثر خارجی، DB down، Queue redelivery، worker crash بعد از پاسخ Telegram اما قبل از commit.
5. **حذف:** لینک public، private `t.me/c`, لینک با query/thread، host مشابه یا URL تزریقی، کانال اشتباه، پیام زیر/بالای محدودیت ۴۸ ساعت، پیام حذف‌شده، تأیید دوباره.
6. **پنل و session:** CSRF/session fixation، MFA مدیر پنل، authorization هر route/action، phone-code expiry/replay، `phone_code_hash` replay، تطبیق `owner_user_id`، `SESSION_PASSWORD_NEEDED` → 2FA password → `auth.checkPassword`، `PASSWORD_HASH_INVALID`/cooldown، عدم ذخیره/log/autofill code/password، XSS/callback forgery، encryption/restore vault، worker lock، revoke، backup/incident drill.
7. **Privacy:** کارت هویت در کانال ظاهر نشود؛ هشدار محتوای خود-افشاگر؛ log بدون token/session/code؛ retention/withdrawal طبق سیاست؛ consent به‌عنوان UX نه ادعای حقوقی قطعی.
8. **E2E staging:** `/start → submit → review → approve → Owner forward (sender=channel) → channel`, reject، پنل و approval، انتشار مستقیم مدیر، comment در Discussion، delete با تأیید، manual phone/code/2FA connect/disconnect/revoke. Production channel برای تست نشود.

به‌جای ادعای exactly-once، معیار تست این است: duplicate update/callback/queue delivery اثر موازی نسازد؛ timeout مبهم به `UNCERTAIN` رود و reconciliation انسانی/سیستمی داشته باشد. MTProto `random_id` در متدهای send یکی از ابزارهای dedupe است، اما جای تست forward/media/session را نمی‌گیرد. [MTProto sendMessage](https://core.telegram.org/method/messages.sendMessage)

---

## ۹) تصمیم‌های لازم پیش از ادامهٔ اجرا

1. **هویتِ قابل‌مشاهده — تصمیم شما دریافت شد:** sender عمومی باید **خودِ کانال** باشد؛ Owner فقط actor MTProto است. پیاده‌سازی باید `send_as=channel` را با `channels.getSendAs` بررسی کند و نشان دهد پروفایل شخصی Owner/نویسندهٔ اصلی ظاهر نمی‌شود؛ در غیر این صورت fail-closed.
2. **Reply:** منظور پست تازه در feed کانال است یا کامنت زیر پست؟ کامنت به thread گروه Discussion لینک‌شده نیاز دارد. [Telegram Discussion API](https://core.telegram.org/api/discussion)
3. **حذف قدیمی:** آیا حذف پیام بیش از ۴۸ ساعت الزام است؟ Bot API محدودیت عمومی دارد؛ حذف MTProto فقط پس از POC مجوز/اثر، وگرنه حذف دستی. [Telegram Bot API](https://core.telegram.org/bots/api)
4. **پروژهٔ Vercel — انتخاب ثبت شد:** پروژهٔ اختصاصی جدید با نام `telegram-bot-panel` روی Hobby؛ WebAuthn از hostname نهایی Vercel استفاده می‌کند. بعد از ساخت باید hostname دقیق و `RP_ID` قفل شوند؛ زمان ساخت/deploy هنوز باز است و هیچ پروژه یا deploymentی ساخته/تغییر داده نشده است.
5. **DB و هزینه — انتخاب ثبت شد:** Supabase Free در Frankfurt با Vault فقط برای POC؛ نام پروژه `telegram-bot-poc` انتخاب شده. DB password storage و سقف‌های واقعی سرویس باید پیش از provisioning بررسی شوند. Production/upgrade و بودجهٔ آن نیازمند approval جداگانه است؛ هیچ پروژه‌ای ساخته نشده. [Supabase pricing](https://supabase.com/pricing) [Supabase regions](https://supabase.com/docs/guides/platform/regions)
6. **Worker پایدار:** پس از POC، آیا هزینه/مجوز Vercel Daemon برای یک worker تک‌نویسنده را بررسی کنیم یا host پایدار دیگری انتخاب شود؟ PGMQ صف است و به‌تنهایی worker session-safe نمی‌سازد.
7. **مدیران/Owner:** bootstrap یک‌بارمصرف با key در Vercel secret settings؛ username/password تصادفی، تغییر اجباری هر دو در ورود اول؛ Passkey/WebAuthn اجباری و recovery با دو Passkey مستقل انتخاب شده. hostname نهایی Vercel انتخاب شده اما مقدار دقیق و `RP_ID` پس از ساخت باید قفل شوند؛ enrollment/backup test، چرخهٔ setup key و `owner_user_id` هنوز لازم‌اند. کاربر گفته خودش Owner است؛ رضایت جداگانهٔ POC را فقط پس از آماده‌شدن staging می‌دهد. جریان ورود Owner تأیید شده: شماره → کد رسمی Telegram → در صورت `SESSION_PASSWORD_NEEDED` رمز 2FA در فرم موقت پنل، نه QR به‌عنوان مسیر اصلی. هیچ token، کد، 2FA password، bootstrap key یا session را در چت نفرستید.
8. **حریم خصوصی:** retention جداگانهٔ هویت، پیام moderation و audit چه باشد و متن disclosure/opt-in را چه کسی تصویب کند؟ تا تعیین آن، آن را در SPEC به‌عنوان policy gate نگه می‌داریم.
9. **توکن Bot API:** محل ورود قطعی وب‌پنل است؛ Supabase Vault انتخاب شده و Supabase Free فقط برای POC در Frankfurt است. Provisioning/hardening Vault، least-privilege permissions، auth و rotation/revoke policy هنوز لازم‌اند؛ تا آن زمان فرم واقعی غیرفعال می‌ماند. Token را در گفتگو نفرستید.
10. **انتخاب مقصد کانال/گروه:** کاربر dropdown قابل‌جست‌وجو می‌خواهد که فقط چت‌های شناخته‌شده از updateهای مجاز Bot API را نمایش دهد؛ auto-discovery همهٔ چت‌ها وعده داده نمی‌شود. Onboarding bot و ثبت updateهای لازم باید قبل از انتخاب انجام شود؛ server هنگام انتخاب، چت و دسترسی‌ها را دوباره verify کند و تغییر را audit کند. مقصدهای staging/production هنوز بازند. [Telegram Bot API](https://core.telegram.org/bots/api)

## منابع اصلی

- Telegram Bot API: [Telegram Bot API](https://core.telegram.org/bots/api)
- Telegram Bot Features / Privacy Mode: [Telegram Bot features](https://core.telegram.org/bots/features)
- Telegram Bots FAQ: [Telegram Bots FAQ](https://core.telegram.org/bots/faq)
- Telegram channel posting and `send_as`: [Telegram channel API](https://core.telegram.org/api/channel), [channels.getSendAs](https://core.telegram.org/method/channels.getSendAs), [MTProto sendMessage](https://core.telegram.org/method/messages.sendMessage), [Telegram channel signatures](https://core.telegram.org/method/channels.toggleSignatures)
- Telegram discussion groups: [Telegram Discussion API](https://core.telegram.org/api/discussion)
- Telegram message deep links: [Telegram message links](https://core.telegram.org/api/links)
- Telegram manual user authorization / 2FA: [Telegram user auth](https://core.telegram.org/api/auth), [`auth.sendCode`](https://core.telegram.org/method/auth.sendCode), [`auth.signIn`](https://core.telegram.org/method/auth.signIn), [`auth.checkPassword`](https://core.telegram.org/method/auth.checkPassword), [app ID rules](https://core.telegram.org/api/obtaining_api_id), [API errors/FLOOD_WAIT](https://core.telegram.org/api/errors), [API terms](https://core.telegram.org/api/terms)
- Pinned MTProto schema: [TDLib telegram_api.tl at commit `5d2c992b045cbe2cb17116b64d7dad36cadce16e`](https://github.com/tdlib/td/blob/5d2c992b045cbe2cb17116b64d7dad36cadce16e/td/generate/scheme/telegram_api.tl)
- Anonymous-bot design references (README-level review, not security audits): [TelegramDirect](https://github.com/DanMotive/TelegramDirect), [Cloudflare anonymous suggestion bot](https://github.com/suvebka/telegram-anonymous-suggestion-bot), [AnonymosMessagesBot](https://github.com/ParsaAzima/AnonymosMessagesBot)
- Secret storage: [Supabase Vault](https://supabase.com/docs/guides/database/vault) — encrypted at rest; restrict decrypted-view privileges to least-privilege server roles.
- Admin panel security: [OWASP Authentication Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Authentication_Cheat_Sheet.html), [OWASP Session Management Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html)
- Vercel Queues: [Vercel Queues](https://vercel.com/docs/queues), [Vercel Queue concepts](https://vercel.com/docs/queues/concepts)
- Vercel background workers / Daemons: [Vercel background workers](https://vercel.com/docs/background-workers)
- Vercel Function regions: [Vercel Function regions](https://vercel.com/docs/functions/regions)
- Vercel Schedules and plan limits: [Vercel Schedules](https://vercel.com/docs/schedules), [Vercel Schedule limits](https://vercel.com/docs/schedules/limits), [Vercel Cron pricing](https://vercel.com/docs/schedules/cron-jobs/usage-and-pricing)
- Supabase Queues/PGMQ and consumer model: [Supabase Queues](https://supabase.com/docs/guides/queues), [PGMQ reference](https://supabase.com/docs/guides/queues/pgmq), [Edge Function consumer guide](https://supabase.com/docs/guides/queues/consuming-messages-with-edge-functions)
- Supabase regions: [Supabase regions](https://supabase.com/docs/guides/platform/regions)
- GDPR (EUR-Lex): [GDPR (EUR-Lex)](https://eur-lex.europa.eu/legal-content/EN-DE/TXT/?uri=CELEX%3A32016R0679)
- Skill source repository/commit: [Agent Skills source commit](https://github.com/Quegenx/agent-skills/tree/935b8a241aba255b6c790ed6c7426b6d148ab3eb)
