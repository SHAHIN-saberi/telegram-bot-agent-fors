# درخواست اصلی برای ایجنت در چت جدید

لطفاً فایل‌های این بسته را بخوان و با دسترسی GitHubی که من از مسیر رسمی می‌دهم، تسک‌های نهایی برای deploy امن و آماده‌سازی عملیاتی پروژه را انجام بده. هدف، تکمیل راه‌اندازی همین پروژهٔ موجود است، نه ساخت project جدید یا بازطراحی scope.

## روش کار

1. ابتدا GitHub/Vercel/Supabase connectorهای در دسترس را طبق دستورهای Arena بررسی کن؛ قبل از هر connector، ابزارهای همان connector را فهرست کن. اگر GitHub در Arena پشتیبانی نمی‌شود، از مسیر رسمی Vercel Git integration/CLI که واقعاً در دسترس است استفاده کن؛ هرگز از من PAT یا رمز در چت نخواه. اگر ابزار/دسترسی لازم وجود ندارد، دقیقاً همان مانع را گزارش بده.
2. Repository را به‌عنوان منبع اصلی بخوان: branch، status، commitها، `package.json`, `vercel.json`, migrationها، تست‌ها و مستندات را بررسی کن. Snapshot پیوست فقط برای مقایسه/بازیابی است؛ فایل‌های repo را کورکورانه با آن جایگزین نکن.
3. با `npm ci`, `npm test`, `npm audit` شروع کن. هر خطای واقعی را با root cause رفع کن، regression test اضافه/اصلاح کن، و suite/audit را دوباره اجرا کن. مسیرهای امنیتی را برای سبزشدن تست سست نکن.
4. بعد از review موفق، source را به **Vercel project موجود** وصل کن و production deploy انجام بده. Owner قبلاً خود deployment و اقدامات ضروری همین هدف را مجاز کرده است؛ برای همان deploy دوباره تأیید نخواه و project دوم نساز.
5. تا وقتی Deploy READY نشده، health و runtime config را بررسی کن؛ بعد production URL را smoke-test کن و در صورت خطا خودت debug → fix → retest → redeploy را تکرار کن. پایان کار فقط وقتی اعلام شود که deployment و آزمون‌های live سالم‌اند، یا مانع مشخصی خارج از دسترسی/رضایت مالک باقی مانده باشد.
6. مستندات وضعیت را با نتیجهٔ واقعی به‌روز کن؛ حدس را به‌عنوان موفقیت گزارش نکن. آخر کار خلاصهٔ commitها، deployment ID/URL، تست‌ها، envهای تأییدشده فقط با نام/type، و موارد باز را بده.

## معیار موفقیت

- کد از همان repository deploy شود؛ deployment production در project موجود آماده باشد و domain دقیق و region واقعی تأیید شوند.
- `/` و assetها پاسخ سالم بدهند؛ headerهای امنیتی و no-store/CSP بررسی شوند.
- functionهای auth/admin به DB واقعی با runtime role کم‌دسترسی و TLS CA pin‌شده وصل شوند؛ هیچ پاسخ ناخواستهٔ 500/503 برای envهای سالم باقی نماند.
- auth bootstrap status/session و APIهای admin مطابق حالت بدون credential/با credential باشند؛ cookie، origin، CSRF و حالت‌های fail-closed بررسی شوند.
- Vercel deployment شامل `db/supabase-prod-ca-2021.crt` باشد؛ TLS verification هرگز با `rejectUnauthorized=false` یا راه میان‌بُر غیرفعال نشود.
- webhook و همهٔ عملیات Telegram جانبی همچنان خاموش باشند. هیچ Bot token واقعی وجود ندارد.
- Owner را برای ساختن bootstrap key داخل پنل Vercel راهنمایی کن، اما مقدار key را نساز/نخوان/درخواست نکن. پس از آن Owner خودش از مرورگر bootstrap را انجام می‌دهد.

## قواعد توقف/عدم‌تجاوز

- این پروژه هنوز Bot token ندارد: هیچ token نساز، حدس نزن یا درخواست نکن؛ به Telegram API، `getMe`, `setWebhook` یا ارسال پیام واقعی call نزن.
- webhook registration، queue/publish، MTProto/login کد/2FA، ساخت channel/group و production/upgrade Supabase خارج از مجوز این مرحله‌اند؛ حتی اگر کدشان حاضر باشد، فعالشان نکن.
- migrationهای اعمال‌شده `202612010001_core` و `202612010002_runtime_role` را هرگز edit/replay با checksum متفاوت نکن. SQL مستقیم از Supabase connector ممنوع است؛ هر migration تازه فقط با runner، نسخهٔ جدید، checksum، transaction، advisory lock و approval gate مناسب.
- Vercel `DATABASE_URL` باید runtime role باشد، نه project-owner. `MIGRATION_DATABASE_URL` فقط در shellِ migration است و به Vercel نرود. secretهای حساس را read/decrypt نکن مگر برای یک تست مجاز و ضروری؛ هیچ‌وقت مقدارشان را در خروجی، commit، build log یا این چت نیاور.
- دامنه/RP ID فعلی بر اساس domain تأییدشده است. اگر hostname تغییر کرده یا passkeyها به domain دیگری منتقل می‌شوند، قبل از تغییر RP ID توقف کن و اثر آن بر credentials را به Owner توضیح بده.
- هزینه/upgrade یا ساخت resource جدید ویرانگر نیازمند approval جداست. برای deploy موجود تأیید تازه نخواه.
- ثبت دو Passkey روی دستگاه‌های واقعی، حفظ credential یک‌بارمصرف و recovery فیزیکی نیازمند حضور Owner؛ ایجنت نباید ادعا کند این گام را انجام داده.

جزئیات resourceها، envهای فعلی، migration checksumها و آخرین نتایج آزمون در `CURRENT_STATE_FA.md` است؛ ترتیب عیب‌یابی در `AGENT_RUNBOOK_FA.md`.
