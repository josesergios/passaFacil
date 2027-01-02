/* ==========================================================================
   PassaFácil — Service Worker (PWA Android & Cache Estático)
   ========================================================================== */

const CACHE_NAME = 'passafacil-static-v19';

const STATIC_ASSETS = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './utils.js',
  './chunks.js',
  './qrcode.min.js',
  './manifest.json',
  './icons/icon.svg',
  './icons/icon-96.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
];

// Instalação: pré-carrega os arquivos estáticos do App Shell ignorando cache HTTP antigo
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) =>
        Promise.all(
          STATIC_ASSETS.map((asset) =>
            cache.add(new Request(asset, { cache: 'reload' }))
          )
        )
      )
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
    'apis.google.com',
    'accounts.google.com',
  ];
  if (bypassHosts.some((host) => url.hostname.includes(host))) {
    return;
  }

  // Navegação (ex.: abrir ./ ou ./?code=842190): Network-First com revalidação contra HTTP cache
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request, { cache: 'no-cache' })
        .then((response) => {
          const clone = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put('./index.html', clone));
          return response;
        })
        .catch(() => caches.match('./index.html'))
    );
    return;
  }

  // Mesma origem: ícones usam Cache-First; JS/CSS/JSON usam Network-First com cache: 'no-cache'
  if (url.origin === self.location.origin) {
    const isImage = /\.(png|svg|ico|webp)$/i.test(url.pathname);
    if (isImage) {
      event.respondWith(
        caches.match(request).then((cached) => cached || fetch(request))
      );
      return;
    }

    event.respondWith(
      fetch(request, { cache: 'no-cache' })
        .then((response) => {
          if (response && response.status === 200) {
            const clone = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, clone));
          }
          return response;
        })
        .catch(() => caches.match(request))
    );
  }
});
