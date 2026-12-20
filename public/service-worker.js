const BUILD_ID = "development";
const BUILD_ASSETS = [];
const CORE_ASSETS = [
  "/avatar.svg",
  "/agent.svg",
  "/emoji-data.json",
  "/icons/funishments.svg",
  "/icons/funishments-180.png",
  "/icons/funishments-192.png",
  "/icons/funishments-512.png",
  "/manifest.webmanifest",
  "/offline.css",
  "/offline.html",
  "/scheme.css",
];
const STATIC_PREFIX = "funishments-static-";
const PAGE_PREFIX = "funishments-pages-";
const STATIC_CACHE = `${STATIC_PREFIX}${BUILD_ID}`;
const PAGE_CACHE = `${PAGE_PREFIX}${BUILD_ID}`;
const RUNTIME_CACHE = "funishments-runtime-v1";
const AUTHENTICATED_HEADER = "x-funishments-offline";

function isAuthenticationBoundary(pathname) {
  return (
    pathname === "/signin" ||
    pathname === "/redirect" ||
    pathname.startsWith("/auth/") ||
    pathname.startsWith("/__test__/signin/")
  );
}

async function clearPrivateCaches() {
  const names = await caches.keys();
  await Promise.all(
    names
      .filter((name) => name.startsWith(PAGE_PREFIX) || name === RUNTIME_CACHE)
      .map((name) => caches.delete(name)),
  );
}

async function trimVersionedCaches() {
  const names = await caches.keys();
  const previousBuild = names
    .filter((name) => name.startsWith(STATIC_PREFIX) && name !== STATIC_CACHE)
    .at(-1)
    ?.slice(STATIC_PREFIX.length);
  const retainedBuilds = new Set([BUILD_ID, previousBuild].filter(Boolean));
  await Promise.all(
    names
      .filter((name) => {
        if (name.startsWith(STATIC_PREFIX)) {
          return !retainedBuilds.has(name.slice(STATIC_PREFIX.length));
        }
        if (name.startsWith(PAGE_PREFIX)) {
          return !retainedBuilds.has(name.slice(PAGE_PREFIX.length));
        }
        return false;
      })
      .map((name) => caches.delete(name)),
  );
  const staticCache = await caches.open(STATIC_CACHE);
  const requests = await staticCache.keys();
  await Promise.all(
    requests
      .filter((request) => new URL(request.url).pathname.startsWith("/chat/"))
      .map((request) => staticCache.delete(request)),
  );
}

async function cachedPage(request) {
  const current = await caches.open(PAGE_CACHE);
  const currentMatch = await current.match(request);
  if (currentMatch) return currentMatch;

  const names = await caches.keys();
  for (const name of names.filter((candidate) => candidate.startsWith(PAGE_PREFIX)).reverse()) {
    const response = await caches.match(request, { cacheName: name });
    if (response) return response;
  }
  return null;
}

async function offlinePage(response) {
  const headers = new Headers(response.headers);
  headers.delete("content-encoding");
  headers.delete("content-length");
  const html = (await response.text()).replace('data-offline="false"', 'data-offline="true"');
  return new Response(html, {
    headers,
    status: response.status,
    statusText: response.statusText,
  });
}

async function navigationResponse(request) {
  const url = new URL(request.url);
  const authenticationBoundary = isAuthenticationBoundary(url.pathname);
  if (authenticationBoundary) await clearPrivateCaches();
  try {
    const response = await fetch(request);
    const responsePath = new URL(response.url).pathname;
    if (isAuthenticationBoundary(responsePath)) {
      await clearPrivateCaches();
    } else if (
      !authenticationBoundary &&
      response.ok &&
      response.headers.get(AUTHENTICATED_HEADER) === "authenticated"
    ) {
      const cache = await caches.open(PAGE_CACHE);
      await cache.put(request, response.clone());
    }
    return response;
  } catch (error) {
    const exact = await cachedPage(request);
    if (exact) return offlinePage(exact);
    const home = await cachedPage(new Request(new URL("/", url)));
    if (home) return offlinePage(home);
    const offline = await caches.match("/offline.html");
    if (offline) return offline;
    throw error;
  }
}

async function cachedAsset(request) {
  const url = new URL(request.url);
  const externalImage = request.destination === "image" && url.origin !== self.location.origin;
  if (BUILD_ID !== "development" || externalImage) {
    const cached = await caches.match(request);
    if (cached) return cached;
  }

  try {
    const response = await fetch(request);
    const cacheable = response.ok || response.type === "opaque";
    if (!cacheable && externalImage) {
      return (await caches.match("/avatar.svg")) ?? response;
    }
    if (!cacheable) return response;
    const cache = await caches.open(externalImage ? RUNTIME_CACHE : STATIC_CACHE);
    await cache.put(request, response.clone());
    return response;
  } catch (error) {
    const cached = await caches.match(request);
    if (cached) return cached;
    if (!externalImage) throw error;
    const fallback = await caches.match("/avatar.svg");
    if (!fallback) throw error;
    return fallback;
  }
}

self.oninstall = (event) => {
  event.waitUntil(
    caches
      .open(STATIC_CACHE)
      .then((cache) => cache.addAll([...new Set([...CORE_ASSETS, ...BUILD_ASSETS])]))
      .then(() => self.skipWaiting()),
  );
};

self.onactivate = (event) => {
  event.waitUntil(trimVersionedCaches().then(() => self.clients.claim()));
};

self.onmessage = (event) => {
  if (event.data?.type === "PURGE_PRIVATE_CACHES") event.waitUntil(clearPrivateCaches());
};

self.onfetch = (event) => {
  const { request } = event;
  const url = new URL(request.url);

  if (request.method === "POST" && url.origin === self.location.origin && url.pathname === "/signout") {
    event.respondWith(
      fetch(request).then(async (response) => {
        if (response.ok || response.type === "opaqueredirect") await clearPrivateCaches();
        return response;
      }),
    );
    return;
  }
  if (request.method !== "GET") return;
  if (
    url.origin === self.location.origin &&
    (url.pathname.startsWith("/chat/") ||
      url.pathname === "/items/recurrence-preview" ||
      url.pathname === "/mcp" ||
      url.pathname.startsWith("/mcp/") ||
      url.pathname === "/healthz" ||
      request.headers.get("x-funishments-refresh") === "1")
  ) {
    return;
  }
  if (request.mode === "navigate") {
    event.respondWith(navigationResponse(request));
    return;
  }
  if (url.origin === self.location.origin || request.destination === "image") {
    event.respondWith(cachedAsset(request));
  }
};
