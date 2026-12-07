const authViews = ['login-view', 'bootstrap-view', 'rotate-view', 'enroll-view', 'verify-view'];
const authScreen = document.getElementById('auth-screen');
const adminScreen = document.getElementById('admin-screen');
const serverNotice = document.getElementById('server-notice');
const authNotice = document.getElementById('auth-notice');
const toast = document.getElementById('toast');
const connectionIndicator = document.getElementById('connection-indicator');
const connectionLabel = document.getElementById('connection-label');
const loginForm = document.getElementById('login-form');
const bootstrapForm = document.getElementById('bootstrap-form');
const rotateForm = document.getElementById('rotate-form');
const tokenForm = document.getElementById('token-form');
const botTokenInput = document.getElementById('bot-token');
let currentSession = { authenticated: false, stage: 'anonymous' };
let bootstrapAvailable = false;
let toastTimer = null;
let botStatusLoading = false;
// True while Telegram's live webhook registration filters out the events that make a
// group or channel a known chat (my_chat_member / channel_post).
let webhookDiscoveryBlocked = false;

const errorText = new Map([
  ['ADMIN_AUTH_UNAVAILABLE', 'سرویس احراز هویت در دسترس نیست. تنظیمات سرور را بررسی کنید.'],
  ['ADMIN_API_UNAVAILABLE', 'سرویس مدیریت در دسترس نیست. لطفاً کمی بعد دوباره تلاش کنید.'],
  ['ADMIN_AUTH_CONFIGURATION_INVALID', 'تنظیمات امن ورود هنوز کامل نشده است.'],
  ['DATABASE_CONFIGURATION_INVALID', 'اتصال امن پایگاه‌داده تنظیم نشده است.'],
  ['STORAGE_UNAVAILABLE', 'ذخیره‌سازی امن فعلاً پاسخ نمی‌دهد.'],
  ['AUTHENTICATION_FAILED', 'نام کاربری یا رمز معتبر نیست.'],
  ['AUTHENTICATION_REQUIRED', 'نشست معتبر نیست؛ دوباره وارد شوید.'],
  ['AUTH_RATE_LIMITED', 'تلاش‌های زیاد ثبت شد. چند دقیقه صبر کنید و دوباره تلاش کنید.'],
  ['BOOTSTRAP_DISABLED', 'راه‌اندازی اولیه روی سرور فعال نیست.'],
  ['BOOTSTRAP_KEY_INVALID', 'Bootstrap Key درست نیست.'],
  ['BOOTSTRAP_ALREADY_CLAIMED', 'مدیر اولیه قبلاً ساخته شده است؛ از فرم ورود استفاده کنید.'],
  ['USERNAME_INVALID', 'نام کاربری باید ۳ تا ۶۴ نویسه و شامل حروف انگلیسی، عدد، نقطه، خط تیره یا زیرخط باشد.'],
  ['USERNAME_UNAVAILABLE', 'این نام کاربری قبلاً استفاده شده است.'],
  ['PASSWORD_INVALID', 'رمز جدید باید دست‌کم ۱۶ بایت باشد و نویسهٔ کنترلی نداشته باشد.'],
  ['CREDENTIAL_ROTATION_REQUIRED', 'ابتدا نام کاربری و رمز موقت را تغییر دهید.'],
  ['CSRF_INVALID', 'درخواست از نشست معتبر مرورگر ارسال نشده است؛ صفحه را بازخوانی کنید.'],
  ['ORIGIN_FORBIDDEN', 'مبدأ این درخواست تأیید نشد. صفحه را از دامنهٔ اصلی پنل باز کنید.'],
  ['WEBAUTHN_ENROLLMENT_REQUIRED', 'ابتدا Passkeyهای حساب را ثبت کنید.'],
  ['WEBAUTHN_REGISTRATION_FAILED', 'ثبت Passkey تأیید نشد. از دستگاه یا کلید امنیتی دیگری استفاده کنید.'],
  ['WEBAUTHN_AUTHENTICATION_FAILED', 'تأیید Passkey ناموفق بود. دوباره تلاش کنید.'],
  ['WEBAUTHN_CHALLENGE_INVALID', 'درخواست Passkey منقضی یا قبلاً استفاده شده است. دوباره شروع کنید.'],
  ['WEBAUTHN_RESPONSE_INVALID', 'پاسخ Passkey معتبر نیست. دوباره تلاش کنید.'],
  ['STEP_UP_REQUIRED', 'برای این تغییر حساس، Passkey را دوباره تأیید کنید.'],
  ['AUTHORIZATION_REQUIRED', 'این عملیات فقط برای مدیر ارشد مجاز است.'],
  ['BOT_TOKEN_INVALID', 'قالب توکن BotFather درست نیست.'],
  ['BOT_TOKEN_REJECTED', 'تلگرام این توکن را نپذیرفت. مقدار را بررسی کنید.'],
  ['BOT_API_RATE_LIMITED', 'تلگرام موقتاً تعداد درخواست‌ها را محدود کرده است.'],
  ['BOT_API_UNAVAILABLE', 'به Telegram Bot API وصل نشدیم؛ توکن ذخیره نشد.'],
  ['REQUEST_TOO_LARGE', 'درخواست از اندازهٔ مجاز بزرگ‌تر است.'],
  ['JSON_REQUIRED', 'درخواست معتبر نیست؛ صفحه را بازخوانی کنید.'],
  ['INTERNAL_ERROR', 'خطای داخلی رخ داد. اطلاعات محرمانه در پاسخ نمایش داده نمی‌شود.'],
  ['UPSTREAM_TIMEOUT', 'پاسخ سرور بیش از حد طول کشید؛ کمی بعد دوباره تلاش کنید.'],
  ['PLATFORM_UNAVAILABLE', 'سرویس موقتاً در دسترس نیست؛ کمی بعد دوباره تلاش کنید.'],
  ['BOT_NOT_CONFIGURED', 'اتصال بات هنوز برقرار نیست؛ ابتدا توکن را ذخیره کنید.'],
  ['CHAT_NOT_KNOWN', 'این چت هنوز از سمت بات ثبت نشده است. بات را در گروه یا کانال به‌عنوان ادمین اضافه کنید (اگر از قبل داخل گروه است، یک‌بار حذف و دوباره اضافه کنید)؛ در گروه، بات همان لحظه شناسهٔ چت را داخل گروه می‌فرستد. سپس «بازخوانی» را بزنید و از فهرست «چت‌هایی که بات می‌شناسد» انتخاب کنید.'],
  ['CHAT_DISCOVERY_DISABLED', 'وب‌هوک تلگرام رویداد «عضویت بات در گروه» را دریافت نمی‌کند، پس بات هیچ گروهی را ثبت نمی‌کند. در کارت «دریافت پیام (Webhook)» روی «ثبت مجدد Webhook» بزنید، سپس بات را از گروه حذف و دوباره به‌عنوان ادمین اضافه کنید.'],
  ['CHAT_ID_INVALID', 'شناسهٔ چت معتبر نیست؛ شناسه‌ای را که بات داخل گروه فرستاده وارد کنید (شناسهٔ گروه و کانال با عدد منفی شروع می‌شود).'],
  ['BOT_ADMIN_REQUIRED', 'بات در این چت ادمین نیست؛ در گروه یا کانال، بات را به‌عنوان ادمین ارتقا دهید و دوباره ذخیره کنید.'],
  ['CHAT_VERIFICATION_FAILED', 'اطلاعات چت با چیزی که بات ثبت کرده یکی نیست؛ بات را در گروه حذف و دوباره به‌عنوان ادمین اضافه کنید و شناسهٔ جدید را وارد کنید.'],
  ['MODERATION_GROUP_REQUIRED', 'مقصد بازبینی باید گروه یا سوپرگروه باشد، نه کانال.'],
  ['CHANNEL_REQUIRED', 'مقصد انتشار باید کانال باشد، نه گروه.'],
  ['BOT_CANNOT_POST', 'بات در این کانال اجازهٔ ارسال پیام ندارد؛ در تنظیمات ادمین کانال، اجازهٔ «ارسال پیام» را به بات بدهید.'],
  ['INVALID_DESTINATION_SCOPE', 'محیط یا نقش انتخاب‌شده معتبر نیست.'],
  ['DESTINATION_STORAGE_UNAVAILABLE', 'ذخیرهٔ مقصد در دسترس نیست؛ کمی بعد تلاش کنید.'],
  ['TELEGRAM_CLIENT_UNAVAILABLE', 'کلاینت تلگرام در دسترس نیست؛ اتصال بات را بررسی کنید.'],
  ['INVALID_DESTINATION_SELECTION', 'این چت برای این نقش و محیط مجاز نیست.'],
  ['OWNER_LOGIN_UNAVAILABLE', 'ورود Owner در دسترس نیست؛ رمز رمزنگاری پنل تنظیم نشده است.'],
  ['OWNER_LOGIN_EXPIRED', 'کد QR منقضی شد؛ دوباره بسازید.'],
  ['OWNER_QR_RESTART', 'نشست ورود منقضی یا نامعتبر شد؛ دوباره «نمایش کد QR ورود» را بزنید.'],
  ['OWNER_PASSWORD_INVALID', 'رمز دو مرحله‌ای تلگرام نادرست بود. دوباره وارد کنید.'],
  ['OWNER_LOGIN_FAILED', 'ورود Owner ناموفق بود؛ تلگرام پاسخ معتبری نداد.'],
  ['OWNER_QR_FAILED', 'ساخت یا تأیید QR ناموفق بود؛ دوباره تلاش کنید.'],
  ['MTProto_NOT_CONFIGURED', 'MTProto پیکربندی نشده است؛ TELEGRAM_API_ID/HASH را در Vercel بررسی کنید.'],
  ['MTProto_API_CREDENTIALS_INVALID', 'تلگرام جفت api_id/api_hash را نپذیرفت؛ TELEGRAM_API_ID و TELEGRAM_API_HASH را در Vercel بررسی کنید.'],
  ['MTProto_API_ID_PUBLISHED', 'تلگرام این api_id عمومی را برای ورود مسدود کرده است (API_ID_PUBLISHED_FLOOD). تنها راه‌حل، جفت اختصاصی از my.telegram.org و تنظیم TELEGRAM_API_ID و TELEGRAM_API_HASH در Vercel است.'],
  ['MTProto_CLIENT_UNAVAILABLE', 'کلاینت MTProto روی سرور ساخته نشد؛ نسخهٔ Node یا بستهٔ telegram را بررسی کنید.'],
  ['MTProto_CONNECT_FAILED', 'اتصال به سرورهای تلگرام برقرار نشد؛ کمی بعد دوباره تلاش کنید.'],
  ['MTProto_RPC_FAILED', 'تلگرام به درخواست ورود پاسخ نامعتبر داد؛ دوباره کد QR بسازید.'],
  ['PUBLISH_PREFLIGHT_FAILED', 'پیش‌نیازهای انتشار تأیید نشد؛ پرونده در صف می‌ماند و دوباره تلاش می‌شود.'],
  ['PUBLISH_PEER_UNRESOLVED', 'کانال مقصد در نشست Owner شناسایی نشد؛ مقصد را بررسی کنید.'],
  ['INVALID_STORAGE_INPUT', 'مقدار واردشده معتبر نیست.'],
  ['WEBHOOK_NOT_CONFIGURED', 'Webhook در محیط سرور فعال نیست.'],
  ['WEBHOOK_UNAVAILABLE', 'Webhook موقتاً در دسترس نیست.'],
  ['WEBHOOK_SECRET_MISSING', 'رمز Webhook در محیط سرور تنظیم نشده است؛ فعال‌سازی ممکن نیست.'],
  ['WEBHOOK_REGISTRATION_FAILED', 'تلگرام Webhook را ثبت نکرد؛ کمی بعد دوباره تلاش کنید.'],
  ['SEND_AS_CHANNEL_REQUIRED', 'ارسال به‌عنوان کانال تأیید نشد؛ مقصد را بررسی کنید.'],
  ['PUBLISH_BLOCKED_DESTINATION', 'مقصد انتشار فعال نیست؛ وضعیت صف را بررسی کنید.'],
  ['PUBLISH_BLOCKED_OWNER_SESSION', 'نشست مالک وصل نیست؛ ابتدا با کد QR وارد شوید.'],
  ['OWNER_SESSION_NOT_CONNECTED', 'نشست مالک وصل نیست؛ ابتدا با کد QR وارد شوید.'],
  ['OWNER_FORWARD_UNAVAILABLE', 'فوروارد با اکانت مالک در دسترس نیست؛ تنظیمات MTProto را بررسی کنید.'],
  ['OWNER_DIALOGS_FAILED', 'فهرست چت‌های اکانت از تلگرام خوانده نشد؛ کمی بعد دوباره تلاش کنید.'],
  ['FORWARD_DESTINATION_INVALID', 'مقصد انتخاب‌شده معتبر نیست.'],
  ['FORWARD_DESTINATION_NOT_FOUND', 'این چت دیگر در فهرست چت‌های اکانت شما نیست؛ فهرست را دوباره بازخوانی کنید.'],
  ['FORWARD_DESTINATION_NOT_SENDABLE', 'اکانت شما در این چت اجازهٔ ارسال پیام ندارد.'],
  ['FORWARD_DESTINATION_IS_SOURCE', 'گروه بازبینی نمی‌تواند مقصد فوروارد باشد.'],
  ['FORWARD_REJECTED', 'تلگرام فوروارد را نپذیرفت؛ دسترسی اکانت در چت مقصد یا تنظیمات گروه بازبینی را بررسی کنید.'],
  ['FORWARD_PREFLIGHT_FAILED', 'پیش‌نیازهای فوروارد تأیید نشد؛ پرونده در صف می‌ماند و دوباره تلاش می‌شود.'],
  ['FORWARD_UNCERTAIN', 'نتیجهٔ فوروارد نامطمئن است؛ وضعیت را در تلگرام بررسی کنید.'],
  ['FORWARD_BLOCKED_OWNER_SESSION', 'نشست مالک برای فوروارد وصل نیست.'],
  ['FORWARD_BLOCKED_EXECUTOR', 'فوروارد با اکانت مالک در این مسیر در دسترس نیست؛ صف در زمان دیگری پردازش می‌شود.'],
  ['PUBLISH_BLOCKED_PUBLISHER', 'منتشر MTProto در دسترس نیست.'],
  ['PUBLISH_UNCERTAIN', 'نتیجهٔ انتشار نامطمئن است؛ وضعیت را در تلگرام بررسی کنید.'],
  ['ADMIN_SELF_REMOVAL_FORBIDDEN', 'نمی‌توانید دسترسی خودتان را حذف کنید.'],
  ['ADMIN_ALREADY_EXISTS', 'این مدیر قبلاً ثبت شده است.'],
  ['INVALID_SUBMISSION_DECISION', 'درخواست تصمیم نامعتبر است؛ صفحه را بازخوانی کنید.'],
  ['VERSION_CONFLICT', 'پرونده هم‌زمان تغییر کرده است؛ فهرست را بازخوانی کنید.'],
]);

function messageFor(code) {
  return errorText.get(code) ?? 'درخواست انجام نشد. لطفاً دوباره تلاش کنید.';
}

function showNotice(element, message, kind = 'info') {
  element.className = `notice notice-${kind}`;
  element.textContent = message;
  element.hidden = false;
}

function hideNotice(element) {
  element.hidden = true;
  element.textContent = '';
}

function showToast(message, isError = false) {
  toast.textContent = message;
  toast.classList.toggle('is-error', isError);
  toast.hidden = false;
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => { toast.hidden = true; }, 4_200);
}

function setConnectionState(state, label) {
  connectionIndicator.classList.toggle('is-online', state === 'online');
  connectionIndicator.classList.toggle('is-error', state === 'error');
  connectionLabel.textContent = label;
}

function readCookie(name) {
  const prefix = `${name}=`;
  for (const part of document.cookie.split(';')) {
    const item = part.trim();
    if (item.startsWith(prefix)) return item.slice(prefix.length);
  }
  return null;
}

function getCsrfToken() {
  return readCookie('__Host-panel_csrf') ?? readCookie('panel_csrf');
}

async function readJson(response) {
  try {
    return await response.json();
  } catch {
    return {};
  }
}

/**
 * Every admin POST/DELETE needs a recent Passkey confirmation on the server. Handlers
 * ask for it up front; when the server still answers STEP_UP_REQUIRED (an old tab,
 * another tab, clock drift) the ceremony runs once and the request is retried.
 * Background polling passes autoStepUp: false because it has no user gesture.
 */
async function api(path, options = {}) {
  let result = await requestOnce(path, options);
  if (result.status === 403 && result.payload.error === 'STEP_UP_REQUIRED'
      && options.method !== 'GET' && options.autoStepUp !== false
      && options.stepUpRetried !== true && path.startsWith('/api/admin/')) {
    showToast('برای ادامه، Passkey را دوباره تأیید کنید.');
    await performStepUp();
    result = await requestOnce(path, { ...options, stepUpRetried: true });
  }
  if (!result.ok) {
    // A platform timeout or gateway page carries no JSON body; say so instead of
    // reporting every one of them as an internal error.
    const code = typeof result.payload.error === 'string' ? result.payload.error
      : result.status === 504 ? 'UPSTREAM_TIMEOUT'
        : (result.status === 502 || result.status === 503) ? 'PLATFORM_UNAVAILABLE'
          : 'INTERNAL_ERROR';
    throw Object.assign(new Error(code), { code, status: result.status });
  }
  return result.payload;
}

async function requestOnce(path, { method = 'GET', body, headers = {}, csrf = true } = {}) {
  const requestHeaders = { accept: 'application/json', ...headers };
  const options = {
    method,
    headers: requestHeaders,
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    referrerPolicy: 'no-referrer',
  };
  if (body !== undefined) {
    requestHeaders['content-type'] = 'application/json';
    options.body = JSON.stringify(body);
  }
  if (method !== 'GET' && csrf) {
    const token = getCsrfToken();
    if (token) requestHeaders['x-csrf-token'] = token;
  }

  let response;
  try {
    response = await fetch(path, options);
  } catch {
    throw Object.assign(new Error('NETWORK_UNAVAILABLE'), { code: 'NETWORK_UNAVAILABLE' });
  }
  return { ok: response.ok, status: response.status, payload: await readJson(response) };
}

function setAuthView(name) {
  for (const id of authViews) document.getElementById(id).hidden = id !== name;
  document.getElementById('credential-reveal').hidden = true;
}

function renderSession(session) {
  currentSession = session ?? { authenticated: false, stage: 'anonymous' };
  hideNotice(authNotice);
  if (currentSession.stage === 'authenticated') {
    authScreen.hidden = true;
    adminScreen.hidden = false;
    const username = currentSession.username ?? 'مدیر';
    document.getElementById('admin-name').textContent = username;
    document.getElementById('account-name').textContent = username;
    document.getElementById('avatar-letter').textContent = Array.from(username)[0] ?? 'م';
    setConnectionState('online', 'نشست تأییدشده');
    document.getElementById('stepup-status').textContent = stepUpIsFresh()
      ? 'Passkey اخیراً تأیید شده است.'
      : 'برای تغییر توکن، تأیید دوبارهٔ Passkey لازم است.';
    return;
  }

  adminScreen.hidden = true;
  authScreen.hidden = false;
  setConnectionState('offline', 'ورود مدیر');
  if (currentSession.stage === 'rotate_credentials') {
    setAuthView('rotate-view');
    return;
  }
  if (currentSession.stage === 'enroll_passkeys') {
    setAuthView('enroll-view');
    updateEnrollmentCopy();
    return;
  }
  if (currentSession.stage === 'verify_passkey') {
    setAuthView('verify-view');
    return;
  }
  setAuthView('login-view');
  document.getElementById('show-bootstrap').hidden = !bootstrapAvailable;
}

function stepUpIsFresh() {
  const expiresAt = Date.parse(currentSession?.stepUpExpiresAt ?? '');
  return Number.isFinite(expiresAt) && expiresAt > Date.now();
}

function updateEnrollmentCopy() {
  const remaining = Number.isInteger(currentSession.passkeysRemaining) ? currentSession.passkeysRemaining : 2;
  const isBackup = remaining === 1;
  document.getElementById('enroll-title').textContent = isBackup ? 'ثبت Passkey پشتیبان' : 'ثبت Passkey اصلی';
  document.getElementById('enroll-description').textContent = isBackup
    ? 'اکنون یک Passkey دوم و مستقل ثبت کنید؛ آن را روی دستگاه جدا یا Security Key نگه دارید تا برای بازیابی در دسترس باشد.'
    : 'برای ورود امن از اثر انگشت، تشخیص چهره یا کلید امنیتی خود استفاده کنید. مرورگر فقط credential عمومی را به سرور می‌فرستد.';
  document.getElementById('passkey-count-label').textContent = remaining > 0
    ? `پس از این مرحله ${remaining === 2 ? 'دو' : 'یک'} Passkey دیگر لازم است.`
    : 'تعداد Passkeyهای لازم ثبت شده است.';
  document.getElementById('register-passkey').textContent = isBackup ? 'ثبت Passkey پشتیبان' : 'ثبت Passkey اصلی';
}

async function refreshSession() {
  const result = await api('/api/auth/session');
  renderSession(result);
  if (result.stage === 'authenticated') {
    await refreshBotStatus();
    // Keep the operations sections in sync after every login/step-up.
    void refreshOperations();
  }
  return result;
}

async function loadBootstrapStatus() {
  try {
    const result = await api('/api/auth/bootstrap-status');
    bootstrapAvailable = result.available === true;
    if (currentSession.stage === 'anonymous') {
      document.getElementById('show-bootstrap').hidden = !bootstrapAvailable;
    }
  } catch (error) {
    bootstrapAvailable = false;
    if (error.code === 'ADMIN_AUTH_UNAVAILABLE' || error.code === 'ADMIN_AUTH_CONFIGURATION_INVALID'
        || error.code === 'DATABASE_CONFIGURATION_INVALID' || error.code === 'STORAGE_UNAVAILABLE') {
      showNotice(serverNotice, messageFor(error.code), 'error');
      setConnectionState('error', 'سرور آماده نیست');
    }
  }
}

function setBusy(formOrButton, busy, busyText) {
  if (formOrButton instanceof HTMLFormElement) {
    for (const button of formOrButton.querySelectorAll('button')) {
      if (!button.dataset.originalText) button.dataset.originalText = button.textContent;
      button.disabled = busy;
      button.textContent = busy ? (busyText ?? 'در حال انجام…') : button.dataset.originalText;
    }
    return;
  }
  formOrButton.disabled = busy;
  if (busyText) formOrButton.textContent = busyText;
}

function decodeBase64Url(value) {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes.buffer;
}

function encodeBase64Url(value) {
  const bytes = value instanceof ArrayBuffer ? new Uint8Array(value) : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset + 0x8000, bytes.length)));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function registrationOptionsForBrowser(options) {
  return {
    ...options,
    challenge: decodeBase64Url(options.challenge),
    user: { ...options.user, id: decodeBase64Url(options.user.id) },
    excludeCredentials: (options.excludeCredentials ?? []).map((credential) => ({
      ...credential,
      id: decodeBase64Url(credential.id),
    })),
  };
}

function authenticationOptionsForBrowser(options) {
  return {
    ...options,
    challenge: decodeBase64Url(options.challenge),
    allowCredentials: (options.allowCredentials ?? []).map((credential) => ({
      ...credential,
      id: decodeBase64Url(credential.id),
    })),
  };
}

function serializeCredential(credential, ceremony) {
  if (!credential) throw Object.assign(new Error('WEBAUTHN_CANCELLED'), { code: 'WEBAUTHN_CANCELLED' });
  const response = credential.response;
  const result = {
    id: credential.id,
    rawId: encodeBase64Url(credential.rawId),
    type: credential.type,
    authenticatorAttachment: credential.authenticatorAttachment,
    clientExtensionResults: credential.getClientExtensionResults?.() ?? {},
    response: {
      clientDataJSON: encodeBase64Url(response.clientDataJSON),
    },
  };
  if (ceremony === 'registration') {
    result.response.attestationObject = encodeBase64Url(response.attestationObject);
    result.response.transports = response.getTransports?.() ?? [];
  } else {
    result.response.authenticatorData = encodeBase64Url(response.authenticatorData);
    result.response.signature = encodeBase64Url(response.signature);
    result.response.userHandle = response.userHandle ? encodeBase64Url(response.userHandle) : null;
  }
  return result;
}

function webauthnUnavailable() {
  return !window.PublicKeyCredential || !navigator.credentials?.create || !navigator.credentials?.get;
}

function describeError(error) {
  if (error?.code === 'NETWORK_UNAVAILABLE') return 'ارتباط با سرور برقرار نشد. وضعیت اتصال را بررسی کنید.';
  const floodWait = typeof error?.code === 'string' ? /^FLOOD_WAIT_(\d+)$/.exec(error.code) : null;
  if (floodWait) {
    return `تلگرام درخواست‌ها را موقتاً محدود کرده است؛ ${Math.min(Number(floodWait[1]), 60)} ثانیه صبر کنید و دوباره تلاش کنید.`;
  }
  if (error?.code === 'WEBAUTHN_CANCELLED' || error?.name === 'NotAllowedError') return 'عملیات Passkey لغو شد یا در زمان مجاز تکمیل نشد.';
  if (error?.name === 'NotSupportedError') return 'این دستگاه یا مرورگر روش Passkey درخواستی را پشتیبانی نمی‌کند.';
  if (error?.name === 'InvalidStateError') return 'این Passkey قبلاً روی همین حساب ثبت شده است.';
  return messageFor(error?.code);
}

async function runRegistration() {
  if (webauthnUnavailable()) throw Object.assign(new Error('WEBAUTHN_UNAVAILABLE'), { code: 'WEBAUTHN_UNAVAILABLE' });
  const remaining = Number.isInteger(currentSession.passkeysRemaining) ? currentSession.passkeysRemaining : 2;
  const label = remaining === 1 ? 'Recovery passkey' : 'Primary passkey';
  const started = await api('/api/auth/passkeys/registration/options', {
    method: 'POST', body: { label },
  });
  const credential = await navigator.credentials.create({ publicKey: registrationOptionsForBrowser(started.options) });
  const response = serializeCredential(credential, 'registration');
  await api('/api/auth/passkeys/registration/verify', {
    method: 'POST', body: { response, label: started.label ?? label },
  });
  await refreshSession();
}

async function runAuthentication(purpose = 'login') {
  if (webauthnUnavailable()) throw Object.assign(new Error('WEBAUTHN_UNAVAILABLE'), { code: 'WEBAUTHN_UNAVAILABLE' });
  const suffix = purpose === 'step_up' ? 'step-up' : 'authentication';
  const started = await api(`/api/auth/passkeys/${suffix}/options`, { method: 'POST', body: {} });
  const credential = await navigator.credentials.get({ publicKey: authenticationOptionsForBrowser(started.options) });
  const response = serializeCredential(credential, 'authentication');
  await api(`/api/auth/passkeys/${suffix}/verify`, { method: 'POST', body: { response } });
  await refreshSession();
}

loginForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  hideNotice(authNotice);
  hideNotice(serverNotice);
  const username = document.getElementById('login-username').value;
  const passwordInput = document.getElementById('login-password');
  const password = passwordInput.value;
  passwordInput.value = '';
  setBusy(loginForm, true, 'در حال بررسی…');
  try {
    await api('/api/auth/login', { method: 'POST', body: { username, password }, csrf: false });
    await refreshSession();
  } catch (error) {
    showNotice(authNotice, describeError(error), 'error');
  } finally {
    setBusy(loginForm, false);
  }
});

document.getElementById('show-bootstrap').addEventListener('click', () => {
  hideNotice(authNotice);
  setAuthView('bootstrap-view');
  document.getElementById('bootstrap-key').focus();
});

document.getElementById('back-to-login').addEventListener('click', () => {
  hideNotice(authNotice);
  setAuthView('login-view');
});

bootstrapForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  hideNotice(authNotice);
  const keyInput = document.getElementById('bootstrap-key');
  const bootstrapKey = keyInput.value;
  keyInput.value = '';
  setBusy(bootstrapForm, true, 'در حال ساخت…');
  try {
    const result = await api('/api/auth/bootstrap', {
      method: 'POST',
      headers: { 'x-panel-bootstrap-key': bootstrapKey },
      body: {},
      csrf: false,
    });
    const creds = result.initialCredentials;
    document.getElementById('reveal-username').textContent = creds.username;
    document.getElementById('reveal-password').textContent = creds.password;
    document.getElementById('credential-reveal').hidden = false;
    renderSession({ authenticated: true, stage: result.stage, username: creds.username, mustRotateCredentials: true });
    document.getElementById('credential-reveal').hidden = false;
    document.getElementById('new-username').value = creds.username;
    bootstrapAvailable = false;
    showNotice(authNotice, 'مدیر اولیه ساخته شد. ابتدا اطلاعات را در password manager ذخیره و سپس رمز را عوض کنید.', 'info');
  } catch (error) {
    showNotice(authNotice, describeError(error), 'error');
  } finally {
    setBusy(bootstrapForm, false);
    keyInput.value = '';
  }
});

rotateForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  hideNotice(authNotice);
  const username = document.getElementById('new-username').value;
  const passwordInput = document.getElementById('new-password');
  const confirmInput = document.getElementById('confirm-password');
  const password = passwordInput.value;
  const confirmation = confirmInput.value;
  passwordInput.value = '';
  confirmInput.value = '';
  if (password !== confirmation) {
    showNotice(authNotice, 'تکرار رمز با رمز جدید یکسان نیست.', 'error');
    return;
  }
  setBusy(rotateForm, true, 'در حال تغییر…');
  try {
    await api('/api/auth/credentials', { method: 'POST', body: { username, password } });
    document.getElementById('credential-reveal').hidden = true;
    document.getElementById('reveal-username').textContent = '';
    document.getElementById('reveal-password').textContent = '';
    showToast('اطلاعات ورود تغییر کرد؛ اکنون دو Passkey ثبت کنید.');
    await refreshSession();
  } catch (error) {
    showNotice(authNotice, describeError(error), 'error');
  } finally {
    setBusy(rotateForm, false);
  }
});

document.getElementById('register-passkey').addEventListener('click', async (event) => {
  hideNotice(authNotice);
  const button = event.currentTarget;
  setBusy(button, true, 'در انتظار تأیید دستگاه…');
  try {
    await runRegistration();
    if (currentSession.stage === 'authenticated') showToast('دو Passkey ثبت شد؛ پنل آمادهٔ استفاده است.');
    else showToast('Passkey اصلی ثبت شد؛ یک Passkey پشتیبان جداگانه هم ثبت کنید.');
  } catch (error) {
    showNotice(authNotice, error?.code === 'WEBAUTHN_UNAVAILABLE'
      ? 'برای ثبت Passkey از مرورگر مدرن روی HTTPS استفاده کنید.'
      : describeError(error), 'error');
  } finally {
    setBusy(button, false);
    updateEnrollmentCopy();
  }
});

document.getElementById('verify-passkey').addEventListener('click', async (event) => {
  hideNotice(authNotice);
  const button = event.currentTarget;
  setBusy(button, true, 'در انتظار Passkey…');
  try {
    await runAuthentication('login');
    showToast('ورود با Passkey تأیید شد.');
  } catch (error) {
    showNotice(authNotice, error?.code === 'WEBAUTHN_UNAVAILABLE'
      ? 'برای ورود با Passkey از مرورگر مدرن روی HTTPS استفاده کنید.'
      : describeError(error), 'error');
  } finally {
    setBusy(button, false, 'تأیید با Passkey');
  }
});

async function performStepUp() {
  await runAuthentication('step_up');
  if (!stepUpIsFresh()) throw Object.assign(new Error('STEP_UP_REQUIRED'), { code: 'STEP_UP_REQUIRED' });
}

function renderKnownChatsWarning() {
  document.getElementById('known-chats-warning').hidden = !webhookDiscoveryBlocked;
}

async function refreshWebhookStatus() {
  if (currentSession.stage !== 'authenticated') return;
  try {
    const result = await api('/api/admin/webhook');
    const hook = result.webhook ?? {};
    const label = document.getElementById('webhook-status');
    const enable = document.getElementById('enable-webhook');
    const reregister = document.getElementById('reregister-webhook');
    const disable = document.getElementById('disable-webhook');
    const flagOn = hook.enabled === true;
    const missing = Array.isArray(hook.missingDiscoveryUpdates) ? hook.missingDiscoveryUpdates : [];
    // A registration made before the discovery update types existed is alive but blind:
    // Telegram drops the event that would have told the bot it was added to a group.
    webhookDiscoveryBlocked = hook.registered === true && missing.length > 0;
    label.classList.remove('is-warning');
    if (hook.registered === true && flagOn) {
      label.textContent = hook.pendingUpdateCount > 0
        ? `فعال (${hook.pendingUpdateCount} پیام در صف)`
        : 'فعال';
      enable.hidden = true;
      disable.hidden = false;
    } else if (hook.registered === true) {
      label.textContent = 'ثبت شده؛ پرچم محیطی خاموش است';
      label.classList.add('is-warning');
      enable.hidden = true;
      disable.hidden = false;
    } else if (hook.liveState === 'unavailable' || hook.liveState === 'bot_missing') {
      label.textContent = hook.liveState === 'bot_missing' ? 'بات تنظیم نشده' : 'بررسی تلگرام ناموفق';
      label.classList.add('is-warning');
      enable.hidden = false;
      disable.hidden = true;
    } else if (flagOn) {
      label.textContent = 'ثبت نشده در تلگرام';
      label.classList.add('is-warning');
      enable.hidden = false;
      disable.hidden = true;
    } else {
      label.textContent = hook.secretConfigured === false ? 'غیرفعال (رمز محیطی موجود نیست)' : 'غیرفعال';
      enable.hidden = false;
      disable.hidden = true;
    }
    if (webhookDiscoveryBlocked) {
      label.textContent = 'فعال؛ اما رویداد «عضویت بات در گروه» دریافت نمی‌شود';
      label.classList.add('is-warning');
    }
    reregister.hidden = !webhookDiscoveryBlocked;
    renderKnownChatsWarning();
    if (typeof hook.lastError === 'string' && hook.lastError.length > 0) {
      label.textContent += ` · آخرین خطای تلگرام: ${hook.lastError.slice(0, 120)}`;
      label.classList.add('is-warning');
    }
  } catch {
    document.getElementById('webhook-status').textContent = '—';
  }
}

// Re-registering is the only way to change what an existing Telegram registration
// delivers: setWebhook replaces the stored update list, and Telegram never replays a
// membership event that was filtered out. So the bot must be added to the group again
// afterwards.
async function reregisterWebhook(button) {
  setBusy(button, true, 'در حال ثبت مجدد…');
  try {
    await ensureFreshStepUp();
    await api('/api/admin/webhook/enable', { method: 'POST', body: {} });
    showToast('وب‌هوک دوباره ثبت شد. حالا بات را از گروه حذف و دوباره به‌عنوان ادمین اضافه کنید و سپس «بازخوانی» را بزنید.');
  } catch (error) {
    showToast(describeError(error), true);
  } finally {
    setBusy(button, false, 'ثبت مجدد Webhook');
    await refreshWebhookStatus().catch(() => {});
    await refreshKnownChats().catch(() => {});
  }
}

document.getElementById('reregister-webhook').addEventListener('click', (event) => {
  void reregisterWebhook(event.currentTarget);
});
document.getElementById('reregister-webhook-known-chats').addEventListener('click', (event) => {
  void reregisterWebhook(event.currentTarget);
});

document.getElementById('enable-webhook').addEventListener('click', async (event) => {
  const button = event.currentTarget;
  setBusy(button, true, 'در حال فعال‌سازی…');
  try {
    await ensureFreshStepUp();
    await api('/api/admin/webhook/enable', { method: 'POST', body: {} });
    showToast('Webhook فعال شد؛ پیام‌های جدید از این لحظه دریافت می‌شوند.');
  } catch (error) {
    showToast(describeError(error), true);
  } finally {
    setBusy(button, false, 'فعال‌سازی Webhook');
    await refreshWebhookStatus().catch(() => {});
  }
});

document.getElementById('disable-webhook').addEventListener('click', async (event) => {
  if (!window.confirm('Webhook غیرفعال شود؟ دریافت پیام جدید از بات متوقف می‌شود.')) return;
  const button = event.currentTarget;
  setBusy(button, true, 'در حال غیرفعال‌سازی…');
  try {
    await ensureFreshStepUp();
    await api('/api/admin/webhook/disable', { method: 'POST', body: {} });
    showToast('Webhook غیرفعال شد.');
  } catch (error) {
    showToast(describeError(error), true);
  } finally {
    setBusy(button, false, 'غیرفعال‌سازی Webhook');
    await refreshWebhookStatus().catch(() => {});
  }
});

document.getElementById('drain-queue').addEventListener('click', async (event) => {
  const button = event.currentTarget;
  setBusy(button, true, 'در حال تخلیه…');
  try {
    await ensureFreshStepUp();
    const result = await api('/api/admin/drain', { method: 'POST', body: {} });
    const claimed = Number(result.claimed ?? result.processed ?? 0);
    showToast(claimed > 0
      ? `صف تخلیه شد: ${claimed} مورد (${Number(result.completed ?? 0)} تکمیل، ${Number(result.deferred ?? 0)} تعویق، ${Number(result.failed ?? 0)} ناموفق، ${Number(result.uncertain ?? 0)} نامطمئن).`
      : 'صف خالی بود؛ چیزی برای تخلیه نبود.');
  } catch (error) {
    showToast(describeError(error), true);
  } finally {
    setBusy(button, false, 'تخلیهٔ صف');
    await refreshSubmissions().catch(() => {});
  }
});

async function refreshBotStatus() {
  if (botStatusLoading || currentSession.stage !== 'authenticated') return;
  botStatusLoading = true;
  try {
    const result = await api('/api/admin/bot-token');
    const status = document.getElementById('bot-status');
    status.className = `status-pill ${result.configured ? 'status-live' : 'status-neutral'}`;
    status.querySelector('span:last-child').textContent = result.configured ? 'متصل و تأییدشده' : 'تنظیم نشده';
    document.getElementById('bot-username').textContent = result.configured && result.username
      ? `@${result.username}`
      : 'تنظیم نشده';
    document.getElementById('disconnect-token').hidden = !result.configured;
    await refreshWebhookStatus().catch(() => {});
  } catch (error) {
    const status = document.getElementById('bot-status');
    status.className = 'status-pill status-error';
    status.querySelector('span:last-child').textContent = 'وضعیت قابل‌خواندن نیست';
    if (error.code === 'AUTHENTICATION_REQUIRED') {
      await refreshSession();
      return;
    }
  } finally {
    botStatusLoading = false;
  }
}

async function ensureFreshStepUp() {
  if (stepUpIsFresh()) return;
  showToast('برای ادامه، Passkey را دوباره تأیید کنید.');
  await performStepUp();
}

tokenForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  hideNotice(authNotice);
  let token = botTokenInput.value;
  if (!token) return;
  const button = document.getElementById('save-token');
  setBusy(button, true, 'در حال بررسی…');
  try {
    await ensureFreshStepUp();
    token = botTokenInput.value;
    botTokenInput.value = '';
    if (!token) return;
    await api('/api/admin/bot-token', { method: 'POST', body: { token } });
    token = '';
    await refreshBotStatus();
    showToast('اتصال بات بررسی و در Vault ذخیره شد.');
  } catch (error) {
    botTokenInput.value = '';
    token = '';
    showToast(describeError(error), true);
  } finally {
    token = '';
    botTokenInput.value = '';
    setBusy(button, false, 'بررسی و ذخیره');
  }
});

document.getElementById('disconnect-token').addEventListener('click', async (event) => {
  if (!window.confirm('اتصال بات قطع شود؟ توکن ذخیره‌شده از Vault حذف خواهد شد.')) return;
  hideNotice(authNotice);
  const button = event.currentTarget;
  setBusy(button, true, 'در حال قطع…');
  try {
    await ensureFreshStepUp();
    await api('/api/admin/bot-token/disconnect', { method: 'POST', body: {} });
    await refreshBotStatus();
    showToast('اتصال بات قطع شد.');
  } catch (error) {
    showToast(describeError(error), true);
  } finally {
    setBusy(button, false, 'قطع اتصال بات');
  }
});

document.getElementById('refresh-status').addEventListener('click', async () => {
  await refreshBotStatus();
  showToast('وضعیت اتصال به‌روزرسانی شد.');
});

document.getElementById('logout-button').addEventListener('click', async (event) => {
  const button = event.currentTarget;
  setBusy(button, true, 'در حال خروج…');
  try {
    await api('/api/auth/logout', { method: 'POST', body: {} });
    renderSession({ authenticated: false, stage: 'anonymous' });
    showToast('از پنل خارج شدید.');
  } catch (error) {
    showToast(describeError(error), true);
  } finally {
    setBusy(button, false, 'خروج امن');
  }
});

/* ---------- operations: destinations, queue, admins, owner session ---------- */

const STATE_LABELS = {
  pending_review: 'در انتظار بازبینی',
  approved: 'تأییدشده',
  rejected: 'ردشده',
  publishing: 'در حال انتشار',
  published: 'منتشرشده',
  publish_uncertain: 'انتشار نامطمئن',
};
const PURPOSE_LABELS = { moderation: 'بازبینی', publish: 'انتشار' };
const CHAT_TYPE_LABELS = { group: 'گروه', supergroup: 'سوپرگروه', channel: 'کانال' };
const OWNER_DIALOG_TYPE_LABELS = {
  self: 'پیام‌های ذخیره‌شده',
  private: 'چت خصوصی',
  group: 'گروه',
  supergroup: 'سوپرگروه',
  channel: 'کانال',
};
const BOT_STATUS_LABELS = {
  creator: 'سازنده',
  administrator: 'ادمین',
  member: 'عضو',
  restricted: 'محدود',
  left: 'خارج‌شده',
  kicked: 'اخراج‌شده',
};
// The environment the runtime reads for each purpose: the review group from staging,
// the publish channel from production (falling back to staging).
const DESTINATION_ENVIRONMENT = { moderation: 'staging', publish: 'production' };

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function listFailure(list, error) {
  list.replaceChildren(el('li', 'data-empty', describeError(error)));
}

async function refreshDestinations() {
  const list = document.getElementById('destinations-list');
  try {
    const result = await api('/api/admin/destinations');
    const destinations = Array.isArray(result.destinations) ? result.destinations : [];
    if (destinations.length === 0) {
      list.replaceChildren(el('li', 'data-empty', 'مقصدی ثبت نشده است.'));
      return;
    }
    list.replaceChildren(...destinations.map((destination) => {
      const row = el('li');
      const main = el('div', 'data-main');
      main.append(
        el('strong', null, `${destination.environment} · ${PURPOSE_LABELS[destination.purpose] ?? destination.purpose}`),
        el('span', 'data-meta', `${destination.chatType ?? 'chat'} · ${destination.active ? 'فعال' : 'غیرفعال'}`),
      );
      const chatId = el('span', 'data-ltr', destination.chatId);
      row.append(main, chatId);
      return row;
    }));
  } catch (error) {
    listFailure(list, error);
  }
}

/**
 * The groups and channels the bot has registered. The destination form only accepts
 * one of these, so the id is picked here instead of being typed from memory.
 */
async function refreshKnownChats() {
  const list = document.getElementById('known-chats-list');
  try {
    const result = await api('/api/admin/known-chats');
    const chats = Array.isArray(result.knownChats) ? result.knownChats : [];
    if (chats.length === 0) {
      list.replaceChildren(el('li', 'data-empty', webhookDiscoveryBlocked
        ? 'وب‌هوک رویداد «عضویت بات در گروه» را دریافت نمی‌کند، پس هیچ گروهی ثبت نمی‌شود. اول «ثبت مجدد Webhook» را بزنید، بعد بات را از گروه حذف و دوباره به‌عنوان ادمین اضافه کنید.'
        : 'بات هنوز هیچ گروه یا کانالی را ثبت نکرده است. بات را در گروه بازبینی به‌عنوان ادمین اضافه کنید (اگر از قبل داخل گروه است، یک‌بار حذف و دوباره اضافه کنید) و بعد «بازخوانی» را بزنید.'));
      return;
    }
    list.replaceChildren(...chats.map((chat) => {
      const row = el('li');
      const main = el('div', 'data-main');
      const status = BOT_STATUS_LABELS[chat.botStatus] ?? chat.botStatus ?? 'نامشخص';
      main.append(
        el('strong', null, chat.title || chat.username || 'بدون عنوان'),
        el('span', 'data-meta', `${CHAT_TYPE_LABELS[chat.chatType] ?? chat.chatType ?? 'چت'} · وضعیت بات: ${status}`),
      );
      const actions = el('div', 'data-actions');
      const pick = el('button', 'button button-outline button-compact', 'انتخاب');
      pick.type = 'button';
      pick.addEventListener('click', () => {
        const input = document.getElementById('destination-chat-id');
        input.value = chat.chatId;
        input.focus();
      });
      actions.append(el('span', 'data-ltr', chat.chatId), pick);
      row.append(main, actions);
      return row;
    }));
  } catch (error) {
    listFailure(list, error);
  }
}

/* ---------- Owner-account forward destination ---------- */

let ownerForwardDestination = null;
let ownerDialogsSnapshot = null;

function ownerDialogName(dialog) {
  if (dialog.chatType === 'self') return 'پیام‌های ذخیره‌شده';
  return dialog.title || dialog.username || 'بدون عنوان';
}

async function refreshOwnerForwardDestination() {
  const title = document.getElementById('owner-forward-title');
  const clear = document.getElementById('owner-forward-clear');
  try {
    const result = await api('/api/admin/owner-forward-destination');
    ownerForwardDestination = result.destination ?? null;
  } catch (error) {
    ownerForwardDestination = null;
    title.textContent = 'قابل‌خواندن نیست';
    clear.hidden = true;
    return;
  }
  const destination = ownerForwardDestination;
  clear.hidden = !destination;
  title.textContent = destination
    ? `${ownerDialogName(destination)} · ${OWNER_DIALOG_TYPE_LABELS[destination.chatType] ?? destination.chatType}`
    : 'انتخاب نشده (ارسال طبق تنظیم قبلی)';
}

function renderOwnerDialogs(result) {
  const list = document.getElementById('owner-dialogs-list');
  const hint = document.getElementById('owner-dialogs-hint');
  const dialogs = Array.isArray(result.dialogs) ? result.dialogs : [];
  const source = result.source ?? {};
  list.hidden = false;
  hint.className = 'fine-print';
  if (source.configured && source.available === false) {
    hint.className = 'fine-print is-warning';
    hint.textContent = `اکانت شما به گروه بازبینی (${source.title || source.chatId}) دسترسی ندارد؛ تا وقتی عضو آن نباشید هیچ پیامی فوروارد نمی‌شود.`;
  } else if (!source.configured) {
    hint.className = 'fine-print is-warning';
    hint.textContent = 'گروه بازبینی هنوز در «مقاصد ارسال» ثبت نشده است؛ ابتدا آن را با نقش moderation ذخیره کنید.';
  } else {
    hint.textContent = `مبدأ فوروارد: گروه بازبینی «${source.title || source.chatId}». مقصد را از فهرست زیر انتخاب کنید.`;
  }
  if (dialogs.length === 0) {
    list.replaceChildren(el('li', 'data-empty', 'هیچ چتی برای فوروارد پیدا نشد.'));
    return;
  }
  const selectedKey = ownerForwardDestination?.peerKey ?? null;
  list.replaceChildren(...dialogs.map((dialog) => {
    const row = el('li');
    const main = el('div', 'data-main');
    const meta = [
      OWNER_DIALOG_TYPE_LABELS[dialog.chatType] ?? dialog.chatType,
      dialog.username ? `@${dialog.username}` : null,
      dialog.canSend === false ? 'امکان ارسال ندارد' : null,
    ].filter(Boolean).join(' · ');
    main.append(el('strong', null, ownerDialogName(dialog)), el('span', 'data-meta', meta));
    const actions = el('div', 'data-actions');
    const pick = el('button', 'button button-primary button-compact',
      dialog.peerKey === selectedKey ? 'انتخاب‌شده' : 'انتخاب');
    pick.type = 'button';
    pick.disabled = dialog.canSend === false;
    pick.addEventListener('click', () => { void chooseOwnerForwardDestination(dialog, pick); });
    actions.append(pick);
    row.append(main, actions);
    return row;
  }));
}

async function loadOwnerDialogs() {
  const list = document.getElementById('owner-dialogs-list');
  const button = document.getElementById('owner-dialogs-load');
  setBusy(button, true, 'در حال خواندن…');
  try {
    let result;
    try {
      // The server answers 403 STEP_UP_REQUIRED on purpose: the chat titles of the
      // Owner's personal account are not panel data, so a fresh Passkey is required.
      result = await api('/api/admin/owner-dialogs', { autoStepUp: false });
    } catch (error) {
      if (error.code !== 'STEP_UP_REQUIRED') throw error;
      showToast('برای دیدن چت‌های اکانت، Passkey را دوباره تأیید کنید.');
      await performStepUp();
      result = await api('/api/admin/owner-dialogs', { autoStepUp: false });
    }
    ownerDialogsSnapshot = result;
    renderOwnerDialogs(result);
  } catch (error) {
    ownerDialogsSnapshot = null;
    list.hidden = false;
    listFailure(list, error);
  } finally {
    setBusy(button, false, 'نمایش چت‌های اکانت');
  }
}

async function chooseOwnerForwardDestination(dialog, button) {
  setBusy(button, true, 'در حال ثبت…');
  try {
    await ensureFreshStepUp();
    await api('/api/admin/owner-forward-destination', {
      method: 'POST',
      body: { peerKey: dialog.peerKey },
    });
    showToast('مقصد فوروارد ثبت شد.');
    await refreshOwnerForwardDestination();
    if (ownerDialogsSnapshot) renderOwnerDialogs(ownerDialogsSnapshot);
  } catch (error) {
    showToast(describeError(error), true);
  } finally {
    setBusy(button, false, 'انتخاب');
  }
}

document.getElementById('owner-dialogs-load').addEventListener('click', () => {
  void loadOwnerDialogs();
});

document.getElementById('owner-forward-clear').addEventListener('click', async (event) => {
  if (!window.confirm('مقصد فوروارد حذف شود؟ پیام‌های تأییدشده دوباره طبق تنظیم قبلی منتشر می‌شوند.')) return;
  const button = event.currentTarget;
  setBusy(button, true, 'در حال حذف…');
  try {
    await ensureFreshStepUp();
    await api('/api/admin/owner-forward-destination/clear', { method: 'POST', body: {} });
    showToast('مقصد فوروارد حذف شد.');
  } catch (error) {
    showToast(describeError(error), true);
  } finally {
    setBusy(button, false, 'حذف مقصد فوروارد');
  }
  await refreshOwnerForwardDestination();
  if (ownerDialogsSnapshot) renderOwnerDialogs(ownerDialogsSnapshot);
});

async function refreshSubmissions() {
  const list = document.getElementById('submissions-list');
  const filter = document.getElementById('submission-filter').value;
  try {
    const query = filter && filter !== 'all' ? `?state=${encodeURIComponent(filter)}&limit=50` : '?limit=50';
    const result = await api(`/api/admin/submissions${query}`);
    const submissions = Array.isArray(result.submissions) ? result.submissions : [];
    if (submissions.length === 0) {
      list.replaceChildren(el('li', 'data-empty', filter && filter !== 'all'
        ? 'پرونده‌ای در این وضعیت نیست.'
        : 'هنوز پیامی دریافت نشده است؛ پس از فعال‌سازی Webhook و ارسال پیام توسط کاربران، همین‌جا نمایش داده می‌شود.'));
      return;
    }
    list.replaceChildren(...submissions.map((submission) => {
      const row = el('li');
      const main = el('div', 'data-main');
      const title = el('strong', null, `پرونده #${submission.publicCaseNumber ?? '—'}`);
      const sender = submission.sourceUserId ? ` · فرستنده: ${submission.sourceUserId}` : '';
      main.append(title, el('span', 'data-meta',
        `${STATE_LABELS[submission.state] ?? submission.state} · ${submission.contentKind ?? '—'} · ${new Date(submission.createdAt).toLocaleString('fa-IR')}${sender}`));
      const actions = el('div', 'data-actions');
      const chip = el('span', `state-chip is-${submission.state}`, STATE_LABELS[submission.state] ?? submission.state);
      actions.append(chip);
      if (submission.state === 'pending_review') {
        const approve = el('button', 'button button-primary button-compact', 'تأیید');
        approve.type = 'button';
        approve.addEventListener('click', () => decideOnSubmission(submission, 'approve'));
        const reject = el('button', 'button button-outline button-danger button-compact', 'رد');
        reject.type = 'button';
        reject.addEventListener('click', () => decideOnSubmission(submission, 'reject'));
        actions.append(approve, reject);
      }
      row.append(main, actions);
      return row;
    }));
  } catch (error) {
    listFailure(list, error);
  }
}

async function decideOnSubmission(submission, decision) {
  const label = decision === 'approve' ? 'تأیید' : 'رد';
  if (!window.confirm(`پرونده #${submission.publicCaseNumber ?? ''} ${label} شود؟`)) return;
  try {
    await ensureFreshStepUp();
    await api('/api/admin/submission-decision', {
      method: 'POST',
      body: {
        submissionId: submission.id,
        decision,
        expectedVersion: submission.version,
      },
    });
    showToast(decision === 'approve'
      ? 'پرونده تأیید و در صف انتشار قرار گرفت.'
      : 'پرونده رد شد.');
    await refreshSubmissions();
  } catch (error) {
    showToast(describeError(error), true);
    if (error.code === 'VERSION_CONFLICT') await refreshSubmissions();
  }
}

async function refreshTelegramAdmins() {
  const list = document.getElementById('telegram-admins-list');
  try {
    const result = await api('/api/admin/telegram-admins');
    const admins = Array.isArray(result.admins) ? result.admins : [];
    if (admins.length === 0) {
      list.replaceChildren(el('li', 'data-empty', 'هنوز مدیر تلگرامی ثبت نشده است.'));
      return;
    }
    list.replaceChildren(...admins.map((admin) => {
      const row = el('li');
      const main = el('div', 'data-main');
      // The repository returns { userId, label, active, updatedAt }.
      main.append(
        el('strong', null, admin.label || `کاربر ${admin.userId}`),
        el('span', 'data-meta', `شناسه: ${admin.userId} · ${admin.active ? 'فعال' : 'غیرفعال'}`),
      );
      const remove = el('button', 'button button-outline button-danger button-compact', 'حذف');
      remove.type = 'button';
      remove.addEventListener('click', async () => {
        if (!window.confirm(`مدیر ${admin.userId} حذف شود؟`)) return;
        try {
          await ensureFreshStepUp();
          await api(`/api/admin/telegram-admins/${admin.userId}`, { method: 'DELETE' });
          showToast('مدیر حذف شد.');
          await refreshTelegramAdmins();
        } catch (error) {
          showToast(describeError(error), true);
        }
      });
      row.append(main, remove);
      return row;
    }));
  } catch (error) {
    listFailure(list, error);
  }
}

let ownerLoginPhase = 'idle';

function setOwnerLoginPhase(phase) {
  ownerLoginPhase = phase;
  document.getElementById('owner-qr').hidden = phase !== 'qr';
  document.getElementById('owner-password-form').hidden = phase !== 'password';
  document.getElementById('owner-login-form').hidden = phase === 'qr' || phase === 'password' || phase === 'unconfigured';
  document.getElementById('owner-cancel-login').hidden = phase !== 'qr' && phase !== 'password';
  // The cloud password never stays in the page once the step is over.
  if (phase !== 'password') document.getElementById('owner-password-input').value = '';
}

/**
 * Telegram accepted the scan but will not hand over the authorization until the
 * account's cloud password is checked (two-step verification). Polling stops here:
 * the login is finished by one password submission on the same auth session.
 */
function askOwnerPassword(hint) {
  stopOwnerQrPoll();
  setOwnerLoginPhase('password');
  document.getElementById('owner-password-hint').textContent = hint
    ? `تلگرام اسکن را پذیرفت و برای این حساب رمز دو مرحله‌ای می‌خواهد. راهنمای رمز شما: «${hint}»`
    : 'تلگرام اسکن را پذیرفت و برای این حساب رمز دو مرحله‌ای می‌خواهد. رمز دو مرحله‌ای تلگرام را وارد کنید؛ این رمز ذخیره نمی‌شود و فقط برای همین یک درخواست به کار می‌رود.';
  document.getElementById('owner-control-hint').textContent = '';
  document.getElementById('owner-password-input').focus();
}

async function refreshOwnerSession() {
  const pill = document.getElementById('owner-session-status');
  try {
    const result = await api('/api/admin/owner-session');
    const session = result.ownerSession ?? {};
    const connected = session.connected === true;
    pill.className = `status-pill ${connected ? 'status-live' : 'status-neutral'}`;
    pill.querySelector('span:last-child').textContent = connected ? 'متصل' : 'قطع است';
    document.getElementById('owner-user-id').textContent = session.ownerUserId ?? '—';
    document.getElementById('owner-connected-at').textContent = session.connectedAt
      ? new Date(session.connectedAt).toLocaleString('fa-IR') : '—';
    document.getElementById('owner-disconnect').hidden = !connected;
    const hint = document.getElementById('owner-control-hint');
    if (connected) {
      stopOwnerQrPoll();
      hint.textContent = '';
      setOwnerLoginPhase('idle');
    } else if (session.loginConfigured === false) {
      hint.textContent = 'MTProto پیکربندی نشده است؛ TELEGRAM_API_ID/HASH معتبر در Vercel تنظیم کنید.';
      setOwnerLoginPhase('unconfigured');
    } else if (!ownerQrPollTimer && ownerLoginPhase !== 'password') {
      hint.textContent = 'برای ورود، کد QR را بسازید و با تلفن اصلی اسکن کنید.';
      setOwnerLoginPhase('idle');
    }
  } catch (error) {
    pill.className = 'status-pill status-error';
    pill.querySelector('span:last-child').textContent = 'قابل‌خواندن نیست';
    document.getElementById('owner-control-hint').textContent = describeError(error);
  }
}

document.getElementById('destination-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = document.getElementById('save-destination');
  setBusy(button, true, 'در حال بررسی…');
  try {
    await ensureFreshStepUp();
    await api('/api/admin/destinations', {
      method: 'POST',
      body: {
        environment: document.getElementById('destination-environment').value,
        purpose: document.getElementById('destination-purpose').value,
        chatId: document.getElementById('destination-chat-id').value.trim(),
      },
    });
    document.getElementById('destination-chat-id').value = '';
    showToast('مقصد بررسی و ذخیره شد.');
    await refreshDestinations();
  } catch (error) {
    showToast(describeError(error), true);
  } finally {
    setBusy(button, false, 'بررسی و ذخیرهٔ مقصد');
  }
});

document.getElementById('telegram-admin-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = document.getElementById('save-telegram-admin');
  setBusy(button, true, 'در حال ذخیره…');
  try {
    await ensureFreshStepUp();
    await api('/api/admin/telegram-admins', {
      method: 'POST',
      body: {
        telegramUserId: document.getElementById('admin-telegram-user-id').value.trim(),
        displayName: document.getElementById('admin-display-name').value.trim() || undefined,
      },
    });
    document.getElementById('admin-telegram-user-id').value = '';
    document.getElementById('admin-display-name').value = '';
    showToast('مدیر تلگرام ثبت شد.');
    await refreshTelegramAdmins();
  } catch (error) {
    showToast(describeError(error), true);
  } finally {
    setBusy(button, false, 'افزودن مدیر');
  }
});

let ownerQrPollTimer = null;
let ownerQrPollInFlight = false;
let ownerQrPollFailures = 0;
let ownerQrPollEpoch = 0;
// Telegram's login token lives about 30 s and every poll opens a fresh connection;
// 10 s keeps the QR scannable while cutting the load 4x (GramJS itself waits 30 s
// between exports). A failed check is retried instead of ending the login.
const OWNER_QR_POLL_MS = 10_000;
const OWNER_QR_MAX_FAILURES = 3;
const OWNER_QR_HINT = 'با تلفن اصلیِ تلگرام، این کد را با دوربین اسکن کنید تا نشست ساخته شود. کد هر چند ثانیه تازه می‌شود؛ صفحه را باز نگه دارید.';

function clearOwnerQrPollTimer() {
  if (ownerQrPollTimer) {
    clearTimeout(ownerQrPollTimer);
    ownerQrPollTimer = null;
  }
}

// Ends the polling for good. The epoch makes an answer that is still in flight
// harmless: it can no longer schedule the next poll or touch the panel.
function stopOwnerQrPoll() {
  ownerQrPollEpoch += 1;
  clearOwnerQrPollTimer();
  ownerQrPollInFlight = false;
  ownerQrPollFailures = 0;
}

function scheduleOwnerQrPoll(delayMs = OWNER_QR_POLL_MS) {
  clearOwnerQrPollTimer();
  ownerQrPollTimer = setTimeout(() => { void pollOwnerQr(); }, delayMs);
}

function setOwnerQrHint(text) {
  document.getElementById('owner-qr-hint').textContent = text || OWNER_QR_HINT;
}

function describeOwnerQrFailure(error) {
  const code = typeof error?.code === 'string' ? error.code : 'UNKNOWN';
  return `${describeError(error)} (${code})`;
}

async function pollOwnerQr() {
  // One export at a time: two overlapping polls on one auth session make Telegram
  // reject the key (AUTH_KEY_DUPLICATED) and kill the login.
  if (ownerQrPollInFlight) return;
  const epoch = ownerQrPollEpoch;
  const stale = () => epoch !== ownerQrPollEpoch;
  ownerQrPollInFlight = true;
  try {
    const result = await api('/api/admin/owner-session/qr/poll', {
      method: 'POST', body: {}, autoStepUp: false,
    });
    if (stale()) return;
    const login = result.login ?? {};
    ownerQrPollFailures = 0;
    if (login.status === 'password_required') {
      // The scan was accepted; the account has two-step verification.
      askOwnerPassword(typeof login.hint === 'string' ? login.hint : null);
      return;
    }
    if (login.status === 'connected') {
      stopOwnerQrPoll();
      showToast(`نشست Owner وصل شد (شناسه ${login.ownerUserId}).`);
      document.getElementById('owner-control-hint').textContent = '';
      await refreshOwnerSession();
      return;
    }
    if (login.status === 'waiting') {
      if (login.qrDataUrl) document.getElementById('owner-qr-image').src = login.qrDataUrl;
      setOwnerQrHint('');
      scheduleOwnerQrPoll();
      return;
    }
    stopOwnerQrPoll();
    setOwnerLoginPhase('idle');
    showToast('پاسخ نامعتبر از سرور دریافت شد.', true);
    await refreshOwnerSession().catch(() => {});
  } catch (error) {
    if (stale()) return;
    const code = typeof error?.code === 'string' ? error.code : 'UNKNOWN';
    const flood = /^FLOOD_WAIT_(\d+)$/.exec(code);
    if (flood) {
      // Telegram asked for a pause; the QR and the login state stay alive.
      const waitMs = Math.min(Number(flood[1]), 60) * 1000;
      setOwnerQrHint(`تلگرام درخواست‌ها را موقتاً محدود کرده است؛ ${Math.round(waitMs / 1000)} ثانیه صبر کنید…`);
      scheduleOwnerQrPoll(waitMs);
      return;
    }
    // These end the login for good: the Passkey window is over, the sealed state
    // is gone, or Telegram says this auth session can no longer continue.
    if (code === 'STEP_UP_REQUIRED' || code === 'OWNER_LOGIN_EXPIRED' || code === 'OWNER_QR_RESTART') {
      stopOwnerQrPoll();
      setOwnerLoginPhase('idle');
      showToast(code === 'STEP_UP_REQUIRED'
        ? 'مهلت تأیید Passkey تمام شد؛ دوباره «نمایش کد QR ورود» را بزنید.'
        : describeOwnerQrFailure(error), true);
      await refreshOwnerSession().catch(() => {});
      return;
    }
    // Anything else is treated as transient: the phone may be scanning right now,
    // so one failed check only costs another poll. The code stays on screen.
    ownerQrPollFailures += 1;
    if (ownerQrPollFailures < OWNER_QR_MAX_FAILURES) {
      setOwnerQrHint(`بررسی وضعیت کد QR موقتاً خطا داد: ${describeOwnerQrFailure(error)} — تلاش ${ownerQrPollFailures} از ${OWNER_QR_MAX_FAILURES - 1}؛ اگر کد منقضی شد، صبر کنید تا کد تازه بیاید.`);
      scheduleOwnerQrPoll();
      return;
    }
    stopOwnerQrPoll();
    setOwnerLoginPhase('idle');
    showToast(describeOwnerQrFailure(error), true);
    await refreshOwnerSession().catch(() => {});
  } finally {
    if (!stale()) ownerQrPollInFlight = false;
  }
}

document.getElementById('owner-login-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = document.getElementById('owner-start-login');
  setBusy(button, true, 'در حال ساخت کد…');
  try {
    await ensureFreshStepUp();
    const result = await api('/api/admin/owner-session/qr/start', { method: 'POST', body: {} });
    const login = result.login ?? {};
    if (login.status === 'connected') {
      showToast(`نشست Owner وصل شد (شناسه ${login.ownerUserId}).`);
      await refreshOwnerSession();
      return;
    }
    document.getElementById('owner-qr-image').src = login.qrDataUrl;
    setOwnerLoginPhase('qr');
    document.getElementById('owner-control-hint').textContent = '';
    stopOwnerQrPoll();
    setOwnerQrHint('');
    scheduleOwnerQrPoll();
    showToast('کد QR ساخته شد؛ با تلفن اصلی اسکن کنید.');
  } catch (error) {
    showToast(describeError(error), true);
  } finally {
    setBusy(button, false, 'نمایش کد QR ورود');
  }
});

document.getElementById('owner-cancel-login').addEventListener('click', async () => {
  stopOwnerQrPoll();
  setOwnerLoginPhase('idle');
  try {
    await api('/api/admin/owner-session/cancel', { method: 'POST', body: {} });
    showToast('ورود Owner لغو شد.');
  } catch (error) {
    showToast(describeError(error), true);
  }
  await refreshOwnerSession();
});

document.getElementById('owner-password-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const input = document.getElementById('owner-password-input');
  const password = input.value;
  if (!password) return;
  const button = document.getElementById('owner-password-submit');
  setBusy(button, true, 'در حال بررسی…');
  try {
    await ensureFreshStepUp();
    const result = await api('/api/admin/owner-session/qr/password', {
      method: 'POST', body: { password },
    });
    const login = result.login ?? {};
    setOwnerLoginPhase('idle');
    document.getElementById('owner-control-hint').textContent = '';
    showToast(`نشست Owner وصل شد (شناسه ${login.ownerUserId}).`);
    await refreshOwnerSession();
  } catch (error) {
    const code = typeof error?.code === 'string' ? error.code : 'UNKNOWN';
    if (code === 'OWNER_LOGIN_EXPIRED' || code === 'OWNER_QR_RESTART') {
      // The pending login is gone; only a new QR can continue.
      setOwnerLoginPhase('idle');
      document.getElementById('owner-control-hint').textContent = describeError(error);
      showToast(describeError(error), true);
      return;
    }
    // A wrong password or a flood wait keeps the form: the owner can try again.
    showToast(describeError(error), true);
    input.focus();
  } finally {
    // The password never stays in the page, not even after a failed attempt.
    input.value = '';
    setBusy(button, false, 'تأیید و تکمیل ورود');
  }
});

document.getElementById('owner-disconnect').addEventListener('click', async (event) => {
  if (!window.confirm('نشست Owner قطع و در تلگرام ابطال شود؟ انتشار تا ورود دوباره غیرفعال می‌شود.')) return;
  stopOwnerQrPoll();
  const button = event.currentTarget;
  setBusy(button, true, 'در حال قطع…');
  try {
    await ensureFreshStepUp();
    const result = await api('/api/admin/owner-session/disconnect', { method: 'POST', body: {} });
    showToast(result.revoked ? 'نشست قطع و ابطال شد.' : 'نشست قطع شد (ابطال سمت تلگرام انجام نشد).');
  } catch (error) {
    showToast(describeError(error), true);
  } finally {
    setBusy(button, false, 'قطع و ابطال نشست');
  }
  await refreshOwnerSession();
});

document.getElementById('refresh-destinations').addEventListener('click', () => {
  void refreshWebhookStatus();
  void refreshDestinations();
  void refreshKnownChats();
});
document.getElementById('refresh-submissions').addEventListener('click', refreshSubmissions);
document.getElementById('refresh-admins').addEventListener('click', refreshTelegramAdmins);
document.getElementById('submission-filter').addEventListener('change', refreshSubmissions);

// A binding saved under the environment the runtime never reads would be stored and
// silently ignored, so the form keeps purpose and environment consistent: the review
// group is read from staging only (a production binding is refused here), while a
// publish channel may be production (read first) or staging (fallback).
const destinationPurpose = document.getElementById('destination-purpose');
const destinationEnvironment = document.getElementById('destination-environment');

function applyDestinationEnvironmentDefault() {
  const expected = DESTINATION_ENVIRONMENT[destinationPurpose.value];
  if (expected) destinationEnvironment.value = expected;
}

destinationPurpose.addEventListener('change', applyDestinationEnvironmentDefault);
destinationEnvironment.addEventListener('change', () => {
  if (destinationPurpose.value !== 'moderation' || destinationEnvironment.value === 'staging') return;
  destinationEnvironment.value = 'staging';
  showToast('گروه بازبینی با محیط staging خوانده می‌شود؛ محیط به staging برگشت.');
});
applyDestinationEnvironmentDefault();

async function refreshOperations() {
  await Promise.all([
    refreshDestinations().catch(() => {}),
    refreshKnownChats().catch(() => {}),
    refreshSubmissions().catch(() => {}),
    refreshTelegramAdmins().catch(() => {}),
    refreshOwnerSession().catch(() => {}),
    refreshOwnerForwardDestination().catch(() => {}),
  ]);
}

(async function boot() {
  setConnectionState('offline', 'در حال بررسی امن');
  try {
    const session = await api('/api/auth/session');
    renderSession(session);
    await loadBootstrapStatus();
    if (session.stage === 'authenticated') {
      await refreshBotStatus();
      await refreshOperations();
    }
  } catch (error) {
    setConnectionState('error', 'سرور آماده نیست');
    showNotice(serverNotice, describeError(error), 'error');
    renderSession({ authenticated: false, stage: 'anonymous' });
    for (const button of document.querySelectorAll('#login-form button, #show-bootstrap')) button.disabled = true;
  }
})();
