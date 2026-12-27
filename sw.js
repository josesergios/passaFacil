/* ==========================================================================
   PassaFácil — Service Worker (PWA Android & Cache Estático)
   ========================================================================== */

const CACHE_NAME = 'passafacil-static-v10';

const STATIC_ASSETS = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './utils.js',
  './manifest.json',
  './icons/icon.svg',
  './icons/icon-96.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
];

// Instalação: pré-carrega os arquivos estáticos do App Shell
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(STATIC_ASSETS))
      .then(() => self.skipWaiting())
  );
});

// Ativação: limpa caches antigos ao atualizar versão
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key !== CACHE_NAME)
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

// Interceptação de requisições
self.addEventListener('fetch', (event) => {
  const { request } = event;

  // Ignora métodos não-GET (POST, PUT, DELETE etc.)
  if (request.method !== 'GET') return;

  const url = new URL(request.url);

  // Nunca intercepta chamadas de API do Firebase / Google Auth / Firestore
  const bypassHosts = [
    'firestore.googleapis.com',
    'identitytoolkit.googleapis.com',
    'securetoken.googleapis.com',
    'www.googleapis.com',
    'firebaseinstallations.googleapis.com',
  ];
  if (bypassHosts.some((host) => url.hostname.includes(host))) {
    return;
  }

  // Navegação (ex.: abrir ./ ou ./?code=842190): Network-First com fallback offline
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((response) => {
          const clone = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put('./index.html', clone));
          return response;
        })
        .catch(() => caches.match('./index.html'))
    );
    return;
  }

  // Arquivos estáticos da mesma origem: Cache-First com atualização em segundo plano
  if (url.origin === self.location.origin) {
    event.respondWith(
      caches.match(request).then((cached) => {
        const networkFetch = fetch(request)
          .then((response) => {
            if (response && response.status === 200) {
              const clone = response.clone();
              caches.open(CACHE_NAME).then((cache) => cache.put(request, clone));
            }
            return response;
          })
          .catch(() => cached);

        return cached || networkFetch;
      })
    );
  }
});
