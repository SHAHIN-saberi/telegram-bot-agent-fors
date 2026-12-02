# زمان‌بند drain هر دقیقه (Supabase pg_cron + pg_net)

## چرا

پلن Vercel Hobby فقط یک cron در روز را می‌پذیرد (`vercel.json`: `0 3 * * *`). وب‌هوک تلگرام push است، اما jobهای `publish` و `delete` در outbox منتظر cron یا دکمهٔ «drain» پنل می‌مانند. با این زمان‌بند، `POST /api/cron/drain` هر دقیقه از داخل دیتابیس صدا زده می‌شود.

## پیش‌نیاز

1. در داشبورد Supabase پروژهٔ `telegram-bot-poc`، از **Database → Extensions** هر دو افزونهٔ `pg_cron` و `pg_net` را فعال کنید. بدون آن‌ها migration با `MIGRATION_EXTENSION_REQUIRED` متوقف می‌شود و چیزی تغییر نمی‌کند.
2. شاخه‌ای که migration چهارم (`db/migrations/202612020001_drain_cron.sql`) را دارد checkout باشد.

## ۱. اعمال migration

```bash
MIGRATION_APPROVAL=telegram-bot-poc \
MIGRATION_DATABASE_URL='<project-owner database URL>' \
npm run db:migrate -- --apply
```

`PANEL_DATABASE_RUNTIME_PASSWORD` لازم نیست؛ role قبلاً ساخته شده است. خروجی مرحلهٔ آخر باید `Drain cron migration applied.` باشد. این migration فقط سه تابع می‌سازد و هیچ job یا secretی ایجاد نمی‌کند.

## ۲. ذخیرهٔ توکن و ساخت job

در **SQL Editor** Supabase (با نقش `postgres`) دو دستور زیر را اجرا کنید:

```sql
select app_private.set_drain_cron_secret('<CRON_SECRET>');
select app_private.schedule_drain_cron('https://telegram-bot-panel-nine.vercel.app/api/cron/drain');
```

- مقدار `<CRON_SECRET>` باید دقیقاً همان متغیر `CRON_SECRET` در Vercel production باشد (حداقل ۱۶ کاراکتر). آن را در فایل، commit، log یا گفتگو نگذارید.
- توکن در Vault با نام `telegram_drain_cron_secret` ذخیره می‌شود؛ متن job در `cron.job` فقط URL را دارد و توکن را در لحظهٔ اجرا از Vault می‌خواند.
- `schedule_drain_cron` شناسهٔ job را برمی‌گرداند. اجرای دوبارهٔ آن همان job را به‌روزرسانی می‌کند و job تکراری نمی‌سازد.
- برای چرخش توکن فقط `set_drain_cron_secret` را دوباره اجرا کنید؛ نیازی به زمان‌بندی مجدد نیست.

## ۳. بررسی

```sql
select jobid, jobname, schedule, active
from cron.job
where jobname = 'telegram-outbox-drain';

select id, status_code, error_msg, timed_out, created
from net.http_response
order by id desc
limit 5;
```

پاسخ موفق `status_code = 200` است. `pg_net` پاسخ‌ها را فقط برای مدت محدودی (پیش‌فرض `net.ttl`) نگه می‌دارد.

## ۴. غیرفعال‌سازی

```sql
select cron.unschedule('telegram-outbox-drain');
```

## نکات

- cron روزانهٔ Vercel سر جایش می‌ماند. claim با `FOR UPDATE SKIP LOCKED` و lease سی‌ثانیه‌ای انجام می‌شود؛ در صورت طولانی شدن یک job بیش از lease، احتمال تلاش مجدد هم‌زمان را بررسی کنید.
- خود job در چند میلی‌ثانیه تمام می‌شود و فقط درخواست را در صف `pg_net` می‌گذارد. timeout درخواست ۵۵ ثانیه است و handler خودش بعد از ۴۵ ثانیه متوقف می‌شود.
- `status_code = 401` یعنی توکن Vault با `CRON_SECRET` در Vercel یکی نیست.
- هیچ نقش برنامه‌ای (`telegram_panel_runtime`، `anon`، `authenticated`، `service_role`) اجازهٔ خواندن توکن یا ساخت job را ندارد؛ job با نقش `postgres` اجرا می‌شود.
- این زمان‌بند جایگزین وب‌هوک نیست و فقط بر صف outbox اثر می‌گذارد.
