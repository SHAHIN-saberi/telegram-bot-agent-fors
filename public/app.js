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

async function api(path, { method = 'GET', body, headers = {}, csrf = true } = {}) {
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
  let payload = {};
  try {
    payload = await response.json();
  } catch {
    payload = {};
  }
  if (!response.ok) {
    const code = typeof payload.error === 'string' ? payload.error : 'INTERNAL_ERROR';
    throw Object.assign(new Error(code), { code, status: response.status });
  }
  return payload;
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
  if (result.stage === 'authenticated') await refreshBotStatus();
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

(async function boot() {
  setConnectionState('offline', 'در حال بررسی امن');
  try {
    const session = await api('/api/auth/session');
    renderSession(session);
    await loadBootstrapStatus();
    if (session.stage === 'authenticated') await refreshBotStatus();
  } catch (error) {
    setConnectionState('error', 'سرور آماده نیست');
    showNotice(serverNotice, describeError(error), 'error');
    renderSession({ authenticated: false, stage: 'anonymous' });
    for (const button of document.querySelectorAll('#login-form button, #show-bootstrap')) button.disabled = true;
  }
})();
