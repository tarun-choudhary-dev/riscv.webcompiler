// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Tarun Choudhary
/* Cross-origin isolation fallback via Service Worker.
   Note: a Cloudflare Transform Rule sending Cross-Origin-Opener-Policy: same-origin
   and Cross-Origin-Embedder-Policy: require-corp on the ten app paths is the better
   long-term fix; this Service Worker is the repo-only fallback when the origin
   cannot send response headers. */

if (typeof window === 'undefined') {
  self.addEventListener('install', () => {
    self.skipWaiting();
  });

  self.addEventListener('activate', (event) => {
    event.waitUntil(self.clients.claim());
  });

  self.addEventListener('fetch', (event) => {
    const request = event.request;
    if (request.cache === 'only-if-cached' && request.mode !== 'same-origin') {
      return;
    }

    let url;
    try {
      url = new URL(request.url);
    } catch {
      return;
    }
    if (url.origin !== self.location.origin) {
      return;
    }

    event.respondWith(
      fetch(request).then((response) => {
        if (!response || response.status === 0) {
          return response;
        }
        const headers = new Headers(response.headers);
        headers.set('Cross-Origin-Opener-Policy', 'same-origin');
        headers.set('Cross-Origin-Embedder-Policy', 'require-corp');
        headers.set('Cross-Origin-Resource-Policy', 'cross-origin');
        const nullBody = response.status === 204 || response.status === 304;
        return new Response(nullBody ? null : response.body, {
          status: response.status,
          statusText: response.statusText,
          headers,
        });
      })
    );
  });
} else {
  (() => {
    const RELOAD_KEY = 'wc-coi-reload';

    const readReloadAt = () => {
      try {
        return Number(sessionStorage.getItem(RELOAD_KEY) || 0);
      } catch {
        return 0;
      }
    };

    const markReloaded = () => {
      try {
        sessionStorage.setItem(RELOAD_KEY, String(Date.now()));
        return sessionStorage.getItem(RELOAD_KEY) !== null;
      } catch {
        return false;
      }
    };

    const clearReloaded = () => {
      try {
        sessionStorage.removeItem(RELOAD_KEY);
      } catch {
        /* storage unavailable */
      }
    };

    if (window.crossOriginIsolated) {
      clearReloaded();
      return;
    }

    if (!window.isSecureContext || !('serviceWorker' in navigator)) {
      return;
    }

    // If a Service Worker already controls this page yet isolation is still false,
    // reloading will not change the headers; degrade safely without looping.
    if (navigator.serviceWorker.controller) {
      return;
    }

    // Loop guard: allow at most one automatic reload within 15 seconds.
    const lastReload = readReloadAt();
    if (lastReload && Date.now() - lastReload < 15000) {
      return;
    }

    const scriptSrc = document.currentScript && document.currentScript.src
      ? document.currentScript.src
      : new URL('../coi-sw.js', window.location.href).href;

    // Hide the document while waiting for the first-visit Service Worker activation
    // so the one-time reload happens without flashing unisolated content.
    const hideStyle = document.createElement('style');
    hideStyle.id = 'wc-coi-hide';
    hideStyle.textContent = 'html{visibility:hidden!important}';
    (document.head || document.documentElement).appendChild(hideStyle);

    let settled = false;
    let fallbackTimer = null;

    const reveal = () => {
      if (settled) return;
      settled = true;
      if (fallbackTimer) clearTimeout(fallbackTimer);
      hideStyle.remove();
    };

    const reloadOnce = () => {
      if (settled) return;
      settled = true;
      if (fallbackTimer) clearTimeout(fallbackTimer);
      if (!markReloaded()) {
        hideStyle.remove();
        return;
      }
      window.location.reload();
    };

    fallbackTimer = setTimeout(reveal, 2500);

    navigator.serviceWorker.addEventListener('controllerchange', reloadOnce, { once: true });

    navigator.serviceWorker.register(scriptSrc).then((registration) => {
      if (navigator.serviceWorker.controller) {
        reloadOnce();
        return;
      }
      if (registration.active && !registration.installing && !registration.waiting) {
        reloadOnce();
        return;
      }
      const pending = registration.installing || registration.waiting;
      if (pending) {
        pending.addEventListener('statechange', () => {
          if (pending.state === 'activated' && navigator.serviceWorker.controller) {
            reloadOnce();
          } else if (pending.state === 'redundant') {
            reveal();
          }
        });
      }
    }).catch(() => {
      reveal();
    });
  })();
}
