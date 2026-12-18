// Service Worker de pantallas-francia: arranque sin red de la tele (y del mando).
//
// - Precachea el "shell" (HTML, CSS, JS, logo) al instalarse.
// - Página y archivos estáticos: RED PRIMERO con plazo de 3 s y, si no hay red (o tarda), la copia guardada. Con red,
//   la tele siempre carga la versión actual y la copia se refresca sola; sin red (Fire TV reiniciado con el router
//   caído) arranca igual y reproduce desde su caché de medios.
// - /api/*, /media/* y /ws NO pasan por aquí: los medios los gestiona pantalla/almacen.js (Cache API o IndexedDB) y
//   la API debe ir siempre a la red.
//
// Solo funciona en contexto seguro (HTTPS en Cloudflare, o localhost). Si cambia la lista del shell, subir VERSION.
const VERSION = 'shell-v2';
const PLAZO_RED_MS = 3000;

// Lista espejo de los <script>/<link> de pantalla.html: si falta uno, la instalación falla (mejor que un shell roto)
const SHELL_TELE = [
  '/pantalla.html',
  '/css/pantalla.css',
  '/js/shared/ws-cliente.js',
  '/js/shared/reloj.js',
  '/js/shared/medios.js',
  '/js/pantalla/identidad.js',
  '/js/pantalla/almacen.js',
  '/js/pantalla/sincronizacion.js',
  '/js/pantalla/playlist.js',
  '/js/pantalla.js',
  '/img/logo-imc-sinfondo.webp'
];
// El mando comparte los módulos de js/shared/ con la tele; lo propio se guarda aparte sin bloquear la instalación
const SHELL_MANDO = ['/mando.html', '/css/mando.css', '/js/mando.js', '/manifest.webmanifest', '/img/icono-192.png', '/img/icono-512.png'];

const esShellDinamico = (url) => url.origin === self.location.origin
  && !url.pathname.startsWith('/api/') && !url.pathname.startsWith('/media/') && url.pathname !== '/ws'
  && url.pathname !== '/sw.js' && !url.pathname.startsWith('/cdn-cgi/');

self.addEventListener('install', (ev) => {
  ev.waitUntil((async () => {
    const cache = await caches.open(VERSION);
    await cache.addAll(SHELL_TELE.map((u) => new Request(u, { cache: 'reload' })));
    await Promise.all(SHELL_MANDO.map((u) => cache.add(new Request(u, { cache: 'reload' })).catch(() => {})));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (ev) => {
  ev.waitUntil((async () => {
    // Solo se borran cachés de shell viejas: la de medios ('pantallas-medios-v1') es de Almacen y no se toca
    const nombres = await caches.keys();
    await Promise.all(nombres.filter((n) => n.startsWith('shell-') && n !== VERSION).map((n) => caches.delete(n)));
    await self.clients.claim();
  })());
});

async function redPrimero(request) {
  const cache = await caches.open(VERSION);
  const clave = new URL(request.url);
  clave.search = ''; // /pantalla.html?grupo=…&id=… se guarda y se busca como /pantalla.html
  const claveReq = new Request(clave.href);

  const red = fetch(request).then(async (resp) => {
    if (resp.ok && resp.type === 'basic' && !resp.redirected) await cache.put(claveReq, resp.clone());
    return resp;
  });

  let plazo;
  const tiempoAgotado = new Promise((resolver) => { plazo = setTimeout(resolver, PLAZO_RED_MS, null); });
  try {
    const resp = await Promise.race([red, tiempoAgotado]);
    // Respuesta de error (caída o límite del servidor): mejor la copia guardada
    if (resp) return resp.ok ? resp : (await cache.match(claveReq)) || resp;
  } catch {
    /* sin red */
  } finally {
    clearTimeout(plazo);
  }
  const guardada = await cache.match(claveReq);
  if (guardada) {
    red.catch(() => {}); // la petición sigue en segundo plano y refrescará la copia si llega
    return guardada;
  }
  return red; // ni red a tiempo ni copia: esperar a la red (o su error)
}

self.addEventListener('fetch', (ev) => {
  const { request } = ev;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (!esShellDinamico(url)) return; // API, medios, WebSocket y orígenes externos: directo a la red
  ev.respondWith(redPrimero(request));
});
