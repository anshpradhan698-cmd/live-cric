/* Shared frontend helpers: API client with CSRF, formatters, safe DOM helpers. */
(function () {
  'use strict';

  var state = { csrfToken: null, session: null };

  function ApiError(status, message, code, payload) {
    this.name = 'ApiError';
    this.status = status;
    this.message = message || 'Request failed';
    this.code = code || 'error';
    this.payload = payload || null;
  }
  ApiError.prototype = Object.create(Error.prototype);

  function extractError(data, status) {
    if (data && typeof data === 'object') {
      if (typeof data.error === 'string') return data.error;
      if (data.error && typeof data.error === 'object') return data.error.message || data.error.code || null;
      if (typeof data.message === 'string') return data.message;
    }
    if (status === 401) return 'Authentication required.';
    if (status === 403) return 'Not allowed.';
    if (status === 404) return 'Not found.';
    if (status === 429) return 'Too many requests. Please wait and try again.';
    if (status >= 500) return 'Server error. Please try again.';
    return null;
  }

  async function api(path, options) {
    options = options || {};
    var method = (options.method || 'GET').toUpperCase();
    var headers = Object.assign({}, options.headers || {});
    var fetchOpts = { method: method, credentials: 'same-origin', headers: headers };

    if (options.body !== undefined && options.body !== null) {
      if (options.raw) {
        fetchOpts.body = options.body;
      } else if (typeof FormData !== 'undefined' && options.body instanceof FormData) {
        fetchOpts.body = options.body;
      } else {
        headers['Content-Type'] = 'application/json';
        fetchOpts.body = JSON.stringify(options.body);
      }
    }
    if (method !== 'GET' && method !== 'HEAD' && options.csrf !== false && state.csrfToken) {
      headers['x-csrf-token'] = state.csrfToken;
    }

    var res;
    try {
      res = await fetch(path, fetchOpts);
    } catch (err) {
      throw new ApiError(0, 'Network error. Check your connection and try again.', 'network');
    }

    var text = await res.text();
    var data = null;
    if (text) {
      try { data = JSON.parse(text); } catch (err) { data = null; }
    }
    if (!res.ok) {
      var message = extractError(data, res.status) || ('Request failed (' + res.status + ')');
      var code = (data && data.error && data.error.code) || (data && data.code) || 'error';
      throw new ApiError(res.status, message, code, data);
    }
    return data;
  }

  async function loadSession() {
    var session = await api('/api/auth/session');
    state.session = session;
    state.csrfToken = session.csrfToken || null;
    return session;
  }

  function clearSession() {
    state.session = null;
    state.csrfToken = null;
  }

  /* ---------- Formatting ---------- */
  function esc(value) {
    if (value === null || value === undefined) return '';
    return String(value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatMoney(minor, currency) {
    var amount = (Number(minor) || 0) / 100;
    try {
      return new Intl.NumberFormat('en-IN', {
        style: 'currency', currency: currency || 'INR', maximumFractionDigits: 2,
      }).format(amount);
    } catch (err) {
      return (currency || 'INR') + ' ' + amount.toFixed(2);
    }
  }

  function formatNumber(n) {
    return (Number(n) || 0).toLocaleString('en-IN');
  }

  function pad(n) { return n < 10 ? '0' + n : '' + n; }

  function formatDateTime(ms) {
    if (!ms) return '—';
    var d = new Date(Number(ms));
    if (isNaN(d.getTime())) return '—';
    return d.toLocaleString('en-IN', {
      day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true,
    });
  }

  function formatDateInput(ms) {
    if (!ms) return '';
    var d = new Date(Number(ms));
    if (isNaN(d.getTime())) return '';
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + 'T' +
      pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  function timeAgo(ms) {
    if (!ms) return '—';
    var diff = Math.max(0, Date.now() - Number(ms));
    var s = Math.floor(diff / 1000);
    if (s < 60) return s + 's ago';
    var m = Math.floor(s / 60);
    if (m < 60) return m + 'm ago';
    var h = Math.floor(m / 60);
    if (h < 24) return h + 'h ago';
    return Math.floor(h / 24) + 'd ago';
  }

  function formatDuration(seconds) {
    var total = Math.max(0, Math.floor(Number(seconds) || 0));
    var h = Math.floor(total / 3600);
    var m = Math.floor((total % 3600) / 60);
    var s = total % 60;
    if (h > 0) return h + 'h ' + m + 'm';
    if (m > 0) return m + 'm ' + s + 's';
    return s + 's';
  }

  function formatClock(ms) {
    var total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
    var m = Math.floor(total / 60);
    var s = total % 60;
    return pad(m) + ':' + pad(s);
  }

  function formatBytes(bytes) {
    var n = Number(bytes) || 0;
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    if (n < 1024 * 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + ' MB';
    return (n / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
  }

  function titleCase(value) {
    if (!value) return '';
    var s = String(value).replace(/_/g, ' ');
    return s.charAt(0).toUpperCase() + s.slice(1);
  }

  /* ---------- DOM helpers ---------- */
  function qs(selector, root) { return (root || document).querySelector(selector); }
  function qsa(selector, root) { return Array.prototype.slice.call((root || document).querySelectorAll(selector)); }

  function toast(message, kind, timeout) {
    var host = qs('#toast-host');
    if (!host) {
      host = document.createElement('div');
      host.id = 'toast-host';
      host.className = 'toast-host';
      host.setAttribute('role', 'status');
      host.setAttribute('aria-live', 'polite');
      document.body.appendChild(host);
    }
    var item = document.createElement('div');
    item.className = 'toast-item' + (kind ? ' ' + kind : '');
    item.textContent = message;
    host.appendChild(item);
    window.setTimeout(function () {
      if (item.parentNode) item.parentNode.removeChild(item);
    }, timeout || 4200);
  }

  async function copyText(text, label) {
    var ok = false;
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        ok = true;
      }
    } catch (err) { ok = false; }
    if (!ok) {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', 'readonly');
      ta.className = 'offscreen';
      document.body.appendChild(ta);
      ta.select();
      try { ok = document.execCommand('copy'); } catch (err) { ok = false; }
      document.body.removeChild(ta);
    }
    toast(ok ? (label || 'Copied') + ' copied to clipboard' : 'Copy failed — select and copy manually', ok ? 'ok' : 'warn');
    return ok;
  }

  function setText(selector, text, root) {
    var node = qs(selector, root);
    if (node) node.textContent = text;
    return node;
  }

  function show(node, visible) {
    if (!node) return;
    if (visible) node.removeAttribute('hidden');
    else node.setAttribute('hidden', 'hidden');
  }

  function setFormError(node, message) {
    if (!node) return;
    if (message) {
      node.textContent = message;
      node.removeAttribute('hidden');
    } else {
      node.textContent = '';
      node.setAttribute('hidden', 'hidden');
    }
  }

  function setBusy(button, busy, busyLabel) {
    if (!button) return;
    if (busy) {
      button.dataset.label = button.textContent;
      button.disabled = true;
      button.textContent = busyLabel || 'Working…';
    } else {
      button.disabled = false;
      if (button.dataset.label) button.textContent = button.dataset.label;
    }
  }

  function debounce(fn, wait) {
    var timer = null;
    return function () {
      var args = arguments;
      var ctx = this;
      window.clearTimeout(timer);
      timer = window.setTimeout(function () { fn.apply(ctx, args); }, wait);
    };
  }

  function statusBadge(status) {
    var map = {
      live: 'badge-live', paused: 'badge-paused', scheduled: 'badge-scheduled', draft: 'badge-draft',
      ended: 'badge-ended', archived: 'badge-archived', unavailable: 'badge-unavailable',
      paid: 'badge-paid', created: 'badge-pending', failed: 'badge-failed', refunded: 'badge-refunded',
      granted: 'badge-granted', revoked: 'badge-revoked',
    };
    return '<span class="badge ' + (map[status] || '') + '">' + esc(status || 'unknown') + '</span>';
  }

  window.App = {
    api: api,
    ApiError: ApiError,
    state: state,
    loadSession: loadSession,
    clearSession: clearSession,
    esc: esc,
    qs: qs,
    qsa: qsa,
    toast: toast,
    copyText: copyText,
    setText: setText,
    show: show,
    setFormError: setFormError,
    setBusy: setBusy,
    debounce: debounce,
    statusBadge: statusBadge,
    fmt: {
      money: formatMoney,
      number: formatNumber,
      dateTime: formatDateTime,
      dateInput: formatDateInput,
      timeAgo: timeAgo,
      duration: formatDuration,
      clock: formatClock,
      bytes: formatBytes,
      titleCase: titleCase,
    },
  };
})();
