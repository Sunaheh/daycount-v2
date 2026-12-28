/* Daycount service worker: offline shell + best-effort local notifications.
   The page pre-computes a notification schedule and stores it in IndexedDB
   (service workers cannot read localStorage). This worker fires anything due
   when it wakes: periodic background sync, background sync, a message from
   the page, or a push message if a push server is added later. */
const CACHE_VERSION = "daycount-v2-v13";
const APP_SHELL = [
  "./",
  "./index.html",
  "./manifest.webmanifest",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./icons/icon-maskable-512.png",
  "./icons/apple-touch-icon.png",
  "./icons/favicon-32.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_VERSION).then((cache) => cache.addAll(APP_SHELL))
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys.filter((k) => k !== CACHE_VERSION).map((k) => caches.delete(k))
      );
      await self.clients.claim();
      await checkDueNotifications();
    })()
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (request.mode === "navigate") {
    // Network-first for pages so updates land, cache fallback offline.
    event.respondWith(
      fetch(request)
        .then((response) => {
          const copy = response.clone();
          caches.open(CACHE_VERSION).then((cache) => cache.put("./index.html", copy));
          return response;
        })
        .catch(() => caches.match("./index.html"))
    );
    return;
  }

  // Cache-first for static assets, refreshing in the background.
  event.respondWith(
    caches.match(request).then((cached) => {
      const network = fetch(request)
        .then((response) => {
          if (response && response.ok) {
            const copy = response.clone();
            caches.open(CACHE_VERSION).then((cache) => cache.put(request, copy));
          }
          return response;
        })
        .catch(() => cached);
      return cached || network;
    })
  );
});

/* ---------- IndexedDB (shared with the page) ---------- */
function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open("daycount-db", 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains("kv")) {
        req.result.createObjectStore("kv");
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbGet(key) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("kv", "readonly");
    const req = tx.objectStore("kv").get(key);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbSet(key, value) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("kv", "readwrite");
    tx.objectStore("kv").put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

/* ---------- Notifications ---------- */
async function checkDueNotifications() {
  if (!self.registration || !self.registration.showNotification) return;
  if (typeof Notification !== "undefined" && Notification.permission !== "granted") return;

  let schedule = [];
  let notified = {};
  try {
    schedule = (await idbGet("notificationSchedule")) || [];
    notified = (await idbGet("notifiedKeys")) || {};
  } catch (e) {
    return;
  }

  const now = Date.now();
  const todayIso = new Date().toLocaleDateString("en-CA"); // YYYY-MM-DD local
  let changed = false;

  for (const item of schedule) {
    if (!item || notified[item.key]) continue;
    if (item.notifyAt > now) continue;
    if (item.occurrenceIso < todayIso) continue; // too late, don't nag about the past
    try {
      await self.registration.showNotification(item.title, {
        body: item.body,
        icon: "icons/icon-192.png",
        badge: "icons/favicon-32.png",
        tag: item.key,
        data: { url: "./?tab=alerts" },
      });
      notified[item.key] = new Date().toISOString();
      changed = true;
    } catch (e) {
      /* permission revoked or platform refused; leave unmarked */
    }
  }

  // Prune notified keys for occurrences that have passed.
  for (const key of Object.keys(notified)) {
    const occurrenceIso = key.split("_").slice(-2, -1)[0];
    if (/^\d{4}-\d{2}-\d{2}$/.test(occurrenceIso) && occurrenceIso < todayIso) {
      delete notified[key];
      changed = true;
    }
  }

  if (changed) {
    try { await idbSet("notifiedKeys", notified); } catch (e) {}
  }
}

self.addEventListener("message", (event) => {
  const data = event.data || {};
  if (data.type === "CHECK_NOTIFICATIONS") {
    event.waitUntil(checkDueNotifications());
  } else if (data.type === "SKIP_WAITING") {
    self.skipWaiting();
  }
});

self.addEventListener("periodicsync", (event) => {
  if (event.tag === "daycount-notifications") {
    event.waitUntil(checkDueNotifications());
  }
});

self.addEventListener("sync", (event) => {
  if (event.tag === "daycount-notifications") {
    event.waitUntil(checkDueNotifications());
  }
});

/* Ready for a future Web Push server: payload JSON {title, body, url}. */
self.addEventListener("push", (event) => {
  let payload = { title: "Daycount", body: "Something's coming up." };
  try {
    if (event.data) payload = { ...payload, ...event.data.json() };
  } catch (e) {}
  event.waitUntil(
    self.registration.showNotification(payload.title, {
      body: payload.body,
      icon: "icons/icon-192.png",
      badge: "icons/favicon-32.png",
      data: { url: payload.url || "./?tab=alerts" },
    })
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const target = (event.notification.data && event.notification.data.url) || "./?tab=alerts";
  event.waitUntil(
    (async () => {
      const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const client of clients) {
        if ("focus" in client) {
          try { await client.navigate(target); } catch (e) {}
          return client.focus();
        }
      }
      return self.clients.openWindow(target);
    })()
  );
});
