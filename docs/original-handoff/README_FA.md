# بستهٔ تحویل برای تکمیل راه‌اندازی پنل تلگرام

این ZIP برای شروع یک چت جدید با ایجنت ساخته شده است. در چت جدید:

1. این ZIP را پیوست کنید.
2. دسترسی لازم به repository گیت‌هاب را از مسیر امن/اتصال رسمی Arena یا GitHub/Vercel برقرار کنید؛ هیچ PAT، password، database URL یا secret را در پیام نفرستید.
3. فایل `START_HERE_FA.md` را به‌عنوان درخواست اصلی ایجنت بخوانید و اجرا کنید.
4. اگر repository خالی یا عقب‌تر از snapshot باشد، `source/telegram-bot-panel.zip` فقط snapshot پشتیبان است؛ پیش از هر import، تاریخچهٔ Git و فایل‌های فعلی را مقایسه کنید و چیزی را بدون review overwrite نکنید.

## مرزهای امنیتی

- هیچ secret واقعی داخل این بسته نیست. نام envها و شناسه‌های cloud غیرمحرمانه‌اند.
- Owner باید `PANEL_BOOTSTRAP_KEY` را شخصاً مستقیم در Vercel Sensitive Environment Variables وارد کند؛ آن را برای ایجنت یا چت ارسال نکند.
- Bot token، MTProto، Telegram login/2FA، `setWebhook`، پیام یا publish خارج از scope این مرحله‌اند.
- Supabase فعلی POC رایگان است؛ upgrade/production و هزینهٔ جدید نیازمند تأیید جداگانه است.
