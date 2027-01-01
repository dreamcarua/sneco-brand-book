// v2.78.35 (Богдан): спільний Google Sign-In helper для всіх snEco dashboards.
// Адаптовано з abrisart auth-google.js.
//
// API:
//   window.SnecoAuth.signInWithGoogle(block, container, onSuccess, onError)
//     - block: 'customer-dashboard' | 'finance-dashboard' | 'dashboard' | 'inventory-dashboard'
//              | 'production-dashboard' | 'procurement-dashboard' | 'hr' | 'prices' | 'admin'
//     - container: HTMLElement куди render GIS кнопку
//     - onSuccess({token, email, exp, name, picture, isAdmin})
//     - onError(message)
//
// Flow:
//   1) Завантажуємо https://accounts.google.com/gsi/client (one-time)
//   2) GET /api/auth/config → дізнаємось GOOGLE_CLIENT_ID
//   3) google.accounts.id.initialize({ client_id, callback })
//   4) renderButton + One-Tap prompt
//   5) на колбек — POST /api/auth/google { id_token, block } → JWT (30 діб)
(function(){
  const WORKER = 'https://sneco-auth.vg-ab6.workers.dev';
  let _gisReady = null;
  let _config = null;

  function loadGIS() {
    if (_gisReady) return _gisReady;
    _gisReady = new Promise((resolve, reject) => {
      if (window.google && window.google.accounts && window.google.accounts.id) return resolve();
      const s = document.createElement('script');
      s.src = 'https://accounts.google.com/gsi/client';
      s.async = true; s.defer = true;
      s.onload = () => resolve();
      s.onerror = () => reject(new Error('Failed to load Google Identity Services'));
      document.head.appendChild(s);
    });
    return _gisReady;
  }

  async function getConfig() {
    if (_config) return _config;
    const r = await fetch(WORKER + '/api/auth/config', { method: 'POST', headers: {'Content-Type':'application/json'}, body: '{}' });
    if (!r.ok) throw new Error('config_unreachable');
    _config = await r.json();
    if (!_config.google_client_id) throw new Error('GOOGLE_CLIENT_ID не налаштований у Worker');
    return _config;
  }

  async function signInWithGoogle(block, container, onSuccess, onError) {
    try {
      await loadGIS();
      const cfg = await getConfig();
      window.google.accounts.id.initialize({
        client_id: cfg.google_client_id,
        callback: async (response) => {
          if (!response.credential) { onError && onError('Google не повернув токен'); return; }
          try {
            const r = await fetch(WORKER + '/api/auth/google', {
              method: 'POST',
              headers: {'Content-Type':'application/json'},
              body: JSON.stringify({ id_token: response.credential, block }),
            });
            const j = await r.json();
            if (!r.ok) {
              if (j.error === 'not_in_whitelist') {
                onError && onError('Пошти ' + (j.email || '') + ' немає у списку доступу. Напишіть на vg@sneco.ua');
              } else {
                onError && onError('Помилка авторизації: ' + (j.error || r.status));
              }
              return;
            }
            onSuccess && onSuccess(j);
          } catch (e) {
            onError && onError('Помилка мережі: ' + e.message);
          }
        },
        auto_select: false,
        cancel_on_tap_outside: false,
      });
      window.google.accounts.id.renderButton(container, {
        type: 'standard',
        theme: 'outline',
        size: 'large',
        text: 'continue_with',
        shape: 'pill',
        logo_alignment: 'left',
        width: 320,
        locale: 'uk',
      });
      // One-Tap prompt (мовчки — якщо вже залогінений у Google)
      window.google.accounts.id.prompt();
    } catch (e) {
      onError && onError(e.message);
    }
  }

  // ── Сесія закінчилась або відкликана (01.01.2027) ──────────────────────
  // Обробники 401 у самих сторінках шукають #dashauth-overlay, а він лишається в DOM і після
  // входу (лише ховається), тому вони не спрацьовували ніколи: людина бачила порожню сторінку.
  // Тут один обробник на всі дашборди. 401 сам по собі ще не кінець сесії: частина адрес так
  // відповідає на «немає прав», тому спершу питаємо /api/session/verify.
  const _fetch = window.fetch;
  const _checked = {};

  function tokenOf(opts) {
    const h = (opts && opts.headers) || {};
    const a = (typeof h.get === 'function' ? h.get('Authorization') : (h.Authorization || h.authorization)) || '';
    return a.indexOf('Bearer ') === 0 ? a.slice(7) : '';
  }
  function blockOf(token) {
    try { return JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).block || ''; }
    catch (e) { return ''; }
  }
  function forget(token) {
    try {
      Object.keys(localStorage).forEach(k => {
        if (k.indexOf('snEco-jwt') === 0 && (localStorage.getItem(k) || '').indexOf(token) >= 0) localStorage.removeItem(k);
      });
    } catch (e) {}
  }
  // Повертає людину до входу. Токен прибираємо ДО перезавантаження, інакше сторінка зациклиться.
  function backToSignIn(token) {
    const block = blockOf(token);
    forget(token);
    if (block && window.snEco && window.snEco.handle401) window.snEco.handle401(block);
    else location.reload();
  }
  async function checkSession(token) {
    if (_checked[token]) return;
    _checked[token] = true;
    try {
      const r = await _fetch(WORKER + '/api/session/verify', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({ token }) });
      const j = await r.json();
      if (r.ok && j.ok === false) return backToSignIn(token);
    } catch (e) { /* немає мережі: сесію не чіпаємо */ }
    delete _checked[token];
  }
  window.fetch = async function (input, opts) {
    const r = await _fetch.apply(this, arguments);
    if (r.status === 401 && typeof input === 'string' && input.indexOf(WORKER) === 0) {
      const token = tokenOf(opts);
      if (token) checkSession(token);
    }
    return r;
  };

  // 403: вхід дійсний, але цій пошті дані не віддають. Пояснюємо і даємо увійти іншою поштою.
  function showDenied(box, token) {
    box.innerHTML = '<div style="font-size:15px;font-weight:600">Для цієї пошти немає доступу до даних</div>' +
      '<div style="margin-top:6px;font-size:13px">Напишіть на vg@sneco.ua або <a href="#" id="sn-other-mail">увійдіть іншою поштою</a></div>';
    box.querySelector('#sn-other-mail').onclick = e => { e.preventDefault(); forget(token); location.reload(); };
  }

  window.SnecoAuth = { signInWithGoogle, backToSignIn, showDenied, WORKER };
})();
