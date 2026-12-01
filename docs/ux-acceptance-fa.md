# معیار پذیرش UX — ورود مدیر و اتصال Bot API

## اصول

- فارسی و RTL بومی؛ کپی کوتاه، روشن و بدون ادعای اتصال‌های آزمایش‌نشده.
- هر وضعیت با متن روشن است؛ صرفاً به رنگ/آیکون تکیه نمی‌کند. خطاها sanitized هستند و action بعدی را می‌گویند.
- موبایل، تبلت و دسکتاپ؛ focus-visible، skip link، reduced-motion و بدون CDN/font/script شخص ثالث.
- ورود اولیه: Bootstrap Key فقط در فرم یک‌بارمصرف، اطلاعات تصادفی فقط یک‌بار، rotate اجباری، دو Passkey ثبت می‌شوند. کلید/credential در browser storage نمی‌رود.
- WebAuthn روی hostname HTTPS نهایی قفل می‌شود. UI درخواست native `navigator.credentials` را انجام می‌دهد؛ تأیید نهایی challenge/origin/RP ID سمت سرور است.
- کاربر می‌گوید خودش Owner است؛ POC MTProto فقط با consent جداگانه پس از staging.
- Token در فرم password-type وارد و فوراً پس از درخواست پاک می‌شود؛ پاسخ فقط status و username دارد. خطا token، URL یا network details را نشان نمی‌دهد.
- `localStorage` و `sessionStorage` استفاده نمی‌شوند. APIهای mutating دارای CSRF/origin gate و statusها `no-store` هستند.

## وضعیت فعلی UI

- صفحهٔ login، bootstrap یک‌بارمصرف، credential rotation، دو مرحلهٔ Passkey، dashboard و مدیریت اتصال Bot API پیاده‌سازی شده‌اند.
- token فقط پس از full session + step-up پذیرفته می‌شود؛ قطع اتصال هم step-up می‌خواهد.
- در نبود secret/DB، APIها fail-closed و UI error را نشان می‌دهد؛ status واقعی فقط از backend خوانده می‌شود.
- dropdown مقصد و publish/MTProto UI هنوز برای استفاده عملیاتی پیاده نشده‌اند؛ هیچ dispatch/publish فعال نیست.
- WebAuthn actual device registration و recovery روی Vercel hostname هنوز end-to-end تایید نشده است.
