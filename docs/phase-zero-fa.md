# گیت صفر — scope، محیط و تصمیم‌ها

## تصمیم‌های ثبت‌شده

- اولویت‌های محصول: کیفیت کد، کارایی و UX.
- افزودن/تعویض Bot API token فقط از **وب‌پنل**؛ token در گفتگو گرفته نمی‌شود.
- Owner تفسیر ورود دستی را تأیید کرد: شمارهٔ Owner → کد رسمی Telegram → در صورت نیاز رمز 2FA در فرم موقت. این تصمیم طراحی است؛ هیچ POC MTProto بدون staging و رضایت جداگانهٔ Owner اجرا نمی‌شود.
- هویت عمومی انتشار خود کانال است؛ بدون مجوز/قطعیت `send_as=channel` انتشار fail-closed می‌شود.
- **Vercel:** project اختصاصی `telegram-bot-panel` روی Hobby موجود است. Owner deploy و اقدام‌های لازم برای همین هدف را مجاز کرده؛ دوباره تأیید deploy نخواهید. دامنهٔ `telegram-bot-panel-nine.vercel.app` تخصیص‌یافته/verified و envهای production ثبت شده‌اند، اما source/Git و deployment هنوز نیست.
- **Supabase POC:** project Free `telegram-bot-poc` در Frankfurt (`eu-central-1`) ساخته شد، ref `tngkizgsaczmixbfbgml`, PostgreSQL 17.12. Production/upgrade و هزینه همچنان approval جدا می‌خواهد.
- **DB schema:** migrationهای `202612010001_core` و `202612010002_runtime_role` با runner، transaction, advisory lock و checksum روی دیتابیس خالی اعمال شدند. Vercel فقط runtime DB role کم‌دسترسی می‌گیرد؛ project-owner DB URL برای migration است و نباید در Vercel باشد.
- **ورود مدیر:** username/password تصادفی، تغییر اجباری هر دو، Bootstrap Key یک‌بارمصرف. Owner خودش bootstrap key را مستقیماً در Vercel sensitive env می‌گذارد؛ برنامه credential تصادفی را فقط یک‌بار نشان می‌دهد و DB فقط hash نگه می‌دارد.
- **MFA:** Passkey/WebAuthn اجباری؛ RP ID دقیقاً hostname نهایی است. دو Passkey متمایز برای recovery لازم‌اند؛ enrollment و recovery واقعی اجرا نشده‌اند.
- **مقصدها:** dropdown قابل‌جست‌وجو فقط از چت‌های شناخته‌شده و مجاز bot؛ onboarding برای چت ناشناخته لازم است.
- Bot token هنوز از کاربر دریافت نشده؛ کاربر خودش از فرم پنل وارد و `getMe` می‌کند.

## کارهای باز و گیت‌ها

1. **Deploy:** source پروژه را از مسیر پشتیبانی‌شده به project موجود وصل/بارگذاری کنید؛ پس از deploy، hostname و `fra1` را بازبینی کنید. domain فعلی Vercel `telegram-bot-panel-nine.vercel.app` است. CLI یا Git source در workspace حاضر نیست و GitHub connector در Arena پشتیبانی نمی‌شود.
2. **Vercel env:** `DATABASE_URL` (runtime user `telegram_panel_runtime.<project-ref>` و shared transaction pooler:6543) و `AUTH_RATE_LIMIT_SECRET` به‌صورت sensitive ثبت شده‌اند؛ `PANEL_BASE_URL` و `WEBAUTHN_RP_ID` به domain فعلی bind شده‌اند. Project-owner URL هرگز به function داده نشود. `PANEL_BOOTSTRAP_KEY` عمداً هنوز تنظیم نشده؛ Owner آن را مستقیم در Vercel sensitive settings وارد کند.
3. **DB:** POC اکنون Active Healthy است؛ runtime role با کمترین سطح دسترسی، ۱۴ جدول RLS و wrapperهای محدود Vault نصب و روی pooler+TLS smoke-test شده. آزمون temporary Vault secret پس از حذف، صفر secret test باقی گذاشت. Migration مجدد با checksum متفاوت یا SQL مستقیم ممنوع.
4. **Bootstrap/Passkey:** پس از deploy و env، Owner bootstrap را یک‌بار اجرا، username/password تصادفی را نگه‌داری و عوض کند؛ دو Passkey روی دو دستگاه/کلید مستقل ثبت و recovery عملی آزموده شود. هیچ credential را در چت نفرستید.
5. **مالکیت تلگرام/staging:** Owner گفته خودش Owner است؛ `owner_user_id` فقط از مسیر امن بعدی ثبت شود. Bot جداگانه، گروه moderation و channel آزمایشی پیش از webhook/publish. consent جداگانه برای POC MTProto لازم است.
6. **Worker/production:** publisher تک‌نویسنده، backups/availability و plan production جداگانه لازم‌اند؛ Supabase Free فقط POC است.

## کنترل گیت

- Deploy به Vercel و ساخت Supabase Free POC مجاز شده؛ برای همان اقدام‌ها اجازه را دوباره نپرسید.
- migration فعلی روی POC خالی با runner اجرا شده است؛ migration بعدی فقط از runner و gate/version/checksum/advisory-lock خودش مجاز است.
- تا login مدیر، دو Passkey و Supabase Vault/runtime role واقعی security-tested نشوند، اتصال Bot token fail-closed می‌ماند؛ token در گفتگو گرفته نشود.
- تا رضایت Owner و staging مستقل، POC MTProto، webhook registration و publish انجام نشود.
- هر عدم قطعیت دربارهٔ هویت فرستنده یا secret handling = **NO-GO**؛ fallback به Owner profile وجود ندارد.
