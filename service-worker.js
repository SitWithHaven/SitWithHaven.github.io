"use strict";

const CACHE_NAME = "sit-with-haven-v28";
const APP_FILES = ["./", "./index.html", "./styles.css", "./app.js", "./launch-config.js", "./cloud.js", "./supabase-config.js", "./vendor/supabase-js-2.120.0.umd.js", "./manifest.json", "./icon.svg"];

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_FILES)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(caches.keys().then((keys) => Promise.all(
    keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))
  )).then(() => self.clients.claim()));
});

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  const url = new URL(event.request.url);
  // The Supabase settings file must never be stale: try the network first, fall back to the cache offline.
  if (url.origin === self.location.origin && url.pathname.endsWith("/supabase-config.js")) {
    event.respondWith(fetch(event.request).then((response) => {
      const copy = response.clone();
      caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
      return response;
    }).catch(() => caches.match(event.request)));
    return;
  }
  event.respondWith(caches.match(event.request).then((cached) => cached || fetch(event.request)));
});
