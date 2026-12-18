// Punto de entrada de la tele (Fire TV Stick + Fully Kiosk).
//
// URL: /pantalla.html?grupo=stand-01&id=tv01  (?grupo se recuerda en localStorage; ?id es opcional: si falta se usa
// fully.getDeviceId() o un id aleatorio persistente). Otros parámetros: ?rotar=90|270 · ?fallbackMs= · ?cache=idb|cache
//
// Se conecta por WebSocket a la sala de su stand (shared/ws-cliente.js), reproduce SIEMPRE desde la caché local
// (pantalla/almacen.js, rellenada por pantalla/sincronizacion.js con /api/manifest?grupo=) y, sin servidor, sigue con
// lo que estaba sonando o pasa al respaldo. El Service Worker (/sw.js) permite arrancar sin red.
const { id: miId, origen: origenId } = Identidad.resolver();
const miGrupo = Medios.grupo();
// Ficha: la sala la actualiza (renombrado en vivo); se recuerda para mostrar el nombre aunque se arranque sin red
const CLAVE_FICHA = 'pantallaFicha';
let ficha = { id: miId, nombre: miId, grupo: miGrupo };
try {
  const f = JSON.parse(localStorage.getItem(CLAVE_FICHA));
  if (f && f.id === miId && f.grupo === miGrupo && typeof f.nombre === 'string') ficha = f;
} catch { /* sin localStorage */ }

const badge = document.getElementById('badge-id');
const reposo = document.getElementById('pantalla-reposo');
const logo = document.getElementById('logo');
const logoTexto = document.getElementById('logo-texto');
const imagen = document.getElementById('imagen');
const pantallaId = document.getElementById('pantalla-id');
const idNombre = document.getElementById('id-nombre');
const idCodigo = document.getElementById('id-codigo');
const idZona = document.getElementById('id-zona');
const video = document.getElementById('reproductor');
const btnAudio = document.getElementById('btn-audio');
const capaPlaylist = document.getElementById('playlist');

// Segundos sin servidor antes de pasar al respaldo (?fallbackMs= para pruebas)
const FALLBACK_GRACIA_MS = Number(new URLSearchParams(location.search).get('fallbackMs')) || 5000;
const CLAVE_FALLBACK = 'fallbackCfg';
const LOGO_URL = '/img/logo-imc-sinfondo.webp';

const textoBadge = (sufijo = '') => `${ficha.nombre}${ficha.nombre === miId ? '' : ` · ${miId}`} · ${miGrupo}${sufijo}`;
badge.textContent = textoBadge();

// ?rotar=90|270 gira la escena completa (tele colocada en vertical)
const rotar = new URLSearchParams(location.search).get('rotar');
if (rotar === '90' || rotar === '270') document.body.classList.add(`rotar-${rotar}`);

// La etiqueta de esquina solo se ve 5 s al conectar, cambiar de nombre o identificar
let badgeTimer = null;
function mostrarBadge() {
  badge.classList.remove('apagada');
  clearTimeout(badgeTimer);
  badgeTimer = setTimeout(() => badge.classList.add('apagada'), 5000);
}
mostrarBadge();

// Logo corporativo (estático, lo precachea el Service Worker); si falla, texto "IMC"
function logoFallido() {
  logo.classList.add('oculto');
  logoTexto.classList.remove('oculto');
}
logo.addEventListener('load', () => {
  logoTexto.classList.add('oculto');
  logo.classList.remove('oculto');
});
logo.addEventListener('error', logoFallido);
logoTexto.classList.remove('oculto'); // mientras carga
logo.src = LOGO_URL;

// Encuadre: 'cover' llena la pantalla (por defecto) · 'contain' muestra el original completo. Se recuerda para
// respetarlo también al arrancar sin red (respaldo).
const CLAVE_AJUSTE = 'pantallaAjuste';
function ponerAjuste(ajuste) {
  document.body.classList.toggle('ajuste-contain', ajuste === 'contain');
  try { localStorage.setItem(CLAVE_AJUSTE, ajuste); } catch { /* sin localStorage */ }
}
try { ponerAjuste(localStorage.getItem(CLAVE_AJUSTE) === 'contain' ? 'contain' : 'cover'); } catch { /* sin localStorage */ }

let ultimoSalto = 0;      // última orden «buscar» ya aplicada
let estado = null;        // último estado recibido
let estadoRecibidoEn = 0; // Date.now() local en que llegó
let claveVideo = null;    // vídeo cargado en el <video>: "v:clave" (contenido), "e:clave" (espera) o "f:clave" (respaldo)
let claveImagen = null;   // imagen cargada en el <img>
let audioBloqueado = false;
let idTimer = null;

// --- Saltos: una búsqueda cada vez ----------------------------------------------------------------
// Reasignar currentTime mientras el decodificador (Fire TV) aún busca lo satura y congela la imagen: se guarda solo
// el último segundo pedido y se aplica al terminar la búsqueda en curso.
let saltoPendiente = null;
let inicioSeek = 0;       // cuándo se pidió la última búsqueda
let timerSalto = null;    // vigilante: si el decodificador no dispara «seeked», no se espera para siempre
const SEEK_ATASCADO_MS = 1200;

function limpiarSalto() {
  saltoPendiente = null;
  clearTimeout(timerSalto);
  timerSalto = null;
}

function iniciarSeek(segundo) {
  saltoPendiente = null;
  inicioSeek = Date.now();
  video.currentTime = segundo;
}

function saltarA(segundo) {
  if (video.seeking) {
    const falta = SEEK_ATASCADO_MS - (Date.now() - inicioSeek);
    if (falta > 0) {
      saltoPendiente = segundo;
      if (!timerSalto) {
        timerSalto = setTimeout(() => {
          timerSalto = null;
          if (saltoPendiente === null) return;
          console.warn('[video] búsqueda atascada, se reintenta');
          iniciarSeek(saltoPendiente);
        }, falta);
      }
      return;
    }
    console.warn('[video] «seeked» no llegó: se fuerza la búsqueda');
  }
  limpiarSalto();
  iniciarSeek(segundo);
}

video.addEventListener('seeked', () => {
  clearTimeout(timerSalto);
  timerSalto = null;
  if (saltoPendiente === null) return;
  iniciarSeek(saltoPendiente);
});

// --- Fuentes de medios: caché local primero, red solo si aún no está descargado -------------------
// Los ObjectURL de la caché se revocan siempre al liberar el vídeo/imagen (memoria del WebView).
let objetoVideo = null;
let objetoImagen = null;
let secVideo = 0;   // invalida cargas asíncronas que ya no hacen falta
let secImagen = 0;

async function fuenteMedia(clave) {
  const u = Medios.url(clave);
  try {
    const blob = await Almacen.obtener(u);
    if (blob) return { src: URL.createObjectURL(blob), local: true };
  } catch (err) {
    console.warn('[cache] lectura fallida, se usa la red:', err && err.message);
  }
  return { src: u, local: false };
}

// Carga un vídeo en el <video> (de caché o de red). Devuelve false si mientras tanto cambió el pedido.
async function cargarVideo(clave, archivo) {
  claveVideo = clave;
  const mi = ++secVideo;
  const fuente = await fuenteMedia(archivo);
  if (mi !== secVideo) {
    if (fuente.local) URL.revokeObjectURL(fuente.src);
    return false;
  }
  const anterior = objetoVideo;
  objetoVideo = fuente.local ? fuente.src : null;
  limpiarSalto(); // era del vídeo anterior
  video.src = fuente.src;
  video.load();
  if (anterior) URL.revokeObjectURL(anterior);
  return true;
}

function detenerVideo() {
  secVideo++;
  limpiarSalto();
  video.pause();
  if (claveVideo !== null) {
    video.removeAttribute('src');
    video.load();
    claveVideo = null;
  }
  if (objetoVideo) {
    URL.revokeObjectURL(objetoVideo);
    objetoVideo = null;
  }
  video.loop = false;
}

function liberarImagen() {
  secImagen++;
  claveImagen = null;
  imagen.removeAttribute('src');
  if (objetoImagen) {
    URL.revokeObjectURL(objetoImagen);
    objetoImagen = null;
  }
}

async function ponerImagen(archivo) {
  if (claveImagen === archivo) { mostrar('imagen'); return; }
  claveImagen = archivo;
  const mi = ++secImagen;
  const fuente = await fuenteMedia(archivo);
  if (mi !== secImagen) {
    if (fuente.local) URL.revokeObjectURL(fuente.src);
    return;
  }
  const anterior = objetoImagen;
  objetoImagen = fuente.local ? fuente.src : null;
  imagen.src = fuente.src;
  if (anterior) URL.revokeObjectURL(anterior);
  mostrar('imagen');
}

btnAudio.addEventListener('click', () => {
  audioBloqueado = false;
  video.muted = !!(estado && estado.mute);
  btnAudio.classList.add('oculto');
  if (Playlist.activa) Playlist.activarAudio(); else video.play().catch(() => {});
});

function mostrar(modo) {
  reposo.classList.toggle('oculto', modo !== 'reposo');
  imagen.classList.toggle('oculto', modo !== 'imagen');
  video.classList.toggle('oculto', modo !== 'video');
  capaPlaylist.classList.toggle('oculto', modo !== 'playlist');
  if (modo !== 'video' && modo !== 'playlist') btnAudio.classList.add('oculto');
  if (modo !== 'imagen') liberarImagen();
}

function aplicarAudio(e) {
  video.volume = Math.min(1, Math.max(0, e.volumen));
  video.muted = e.mute || audioBloqueado;
}

function intentarPlay() {
  const p = video.play();
  if (p && p.catch) {
    p.catch(() => {
      // Autoplay con sonido bloqueado: arrancar en silencio y avisar
      audioBloqueado = true;
      video.muted = true;
      btnAudio.classList.remove('oculto');
      video.play().catch(() => {});
    });
  }
}

// Posición objetivo, compensando el tiempo transcurrido desde que llegó el estado
function posicionObjetivo(e, recibidoEn) {
  if (e.pausado) return e.posicion;
  // Con el reloj sincronizado se mide contra la hora del servidor (acotado por seguridad);
  // si aún no hay sincronización, se usa el tiempo local desde que llegó el estado.
  const transcurrido = Reloj.sincronizado && e.ahora
    ? Math.min(30000, Math.max(0, Reloj.ahoraServidor() - e.ahora))
    : Date.now() - recibidoEn;
  return e.posicion + transcurrido / 1000;
}

// Vídeo en bucle y sin sonido: espera activa ("e") o respaldo offline ("f")
function ponerVideoBucle(prefijo, archivo) {
  const clave = `${prefijo}:${archivo}`;
  mostrar('video');
  video.loop = true;
  video.muted = true; // siempre en silencio
  btnAudio.classList.add('oculto');
  if (claveVideo !== clave) {
    cargarVideo(clave, archivo).then((ok) => { if (ok) video.play().catch(() => {}); });
  } else if (video.paused) {
    video.play().catch(() => {});
  }
}

function aplicarEstado(e) {
  const recibidoEn = Date.now();
  estado = e;
  estadoRecibidoEn = recibidoEn;
  salirDeFallback();
  ponerAjuste(e.ajuste === 'contain' ? 'contain' : 'cover');
  const haySalto = !!e.salto && e.salto !== ultimoSalto;
  ultimoSalto = e.salto || 0;

  // Playlist: el reproductor calcula solo qué ítem toca (startAt + reloj sincronizado). No se toca lo que hay en
  // pantalla hasta que el primer ítem está listo y es su hora (alMostrar), así no hay un instante en negro.
  if (e.modo === 'playlist' && e.playlist) {
    Playlist.aplicar(e.playlist, e);
    return;
  }
  Playlist.detener();

  // Vídeo de contenido
  if (e.modo === 'video' && e.archivo) {
    const clave = `v:${e.archivo}`;
    mostrar('video');
    video.loop = false;
    if (claveVideo !== clave) {
      // Orden «reproducir» nueva: se vuelve a intentar con sonido (intentarPlay lo silenciará de nuevo si hace falta)
      audioBloqueado = false;
      btnAudio.classList.add('oculto');
    }
    aplicarAudio(e);

    if (claveVideo !== clave) {
      cargarVideo(clave, e.archivo).then((ok) => {
        if (!ok) return;
        const mi = secVideo;
        video.addEventListener('loadedmetadata', () => {
          if (mi !== secVideo || !estado || claveVideo !== `v:${estado.archivo}`) return;
          const objetivo = posicionObjetivo(estado, estadoRecibidoEn);
          if (objetivo > 0.5 && objetivo < video.duration) video.currentTime = objetivo;
          if (estado.pausado) video.pause(); else intentarPlay();
        }, { once: true });
      });
    } else {
      // Mismo vídeo: sincronizar pausa y posición
      const objetivo = posicionObjetivo(e, recibidoEn);
      const destino = saltoPendiente === null ? video.currentTime : saltoPendiente; // dónde va a quedar
      if ((haySalto || Math.abs(destino - objetivo) > 0.7) && video.readyState > 0) {
        saltarA(Math.min(objetivo, video.duration || objetivo));
      }
      if (e.pausado) video.pause(); else if (video.paused) intentarPlay();
    }
    return;
  }

  // Espera activa: vídeo en bucle, imagen o logo
  if (e.espera && e.espera.tipo === 'video') {
    ponerVideoBucle('e', e.espera.archivo);
  } else {
    detenerVideo();
    if (e.espera && e.espera.tipo === 'imagen') ponerImagen(e.espera.archivo);
    else mostrar('reposo');
  }
  recargarSiToca(); // reposo / espera: buen momento para aplicar una actualización pendiente
}

// ---------------------------------------------------------------------------------------------------
// Respaldo offline (fallback): si no hay servidor y la tele no tiene nada en marcha (ni vídeo ni playlist),
// reproduce en bucle el archivo de respaldo desde su caché local en vez de quedarse con el logo.
// ---------------------------------------------------------------------------------------------------
let fallbackCfg = null;          // { tipo: 'video'|'imagen', archivo: <clave> } | null
try { fallbackCfg = JSON.parse(localStorage.getItem(CLAVE_FALLBACK)); } catch { fallbackCfg = null; }
let fallbackActivo = false;
let desconectadoDesde = Date.now();   // sin servidor desde el arranque hasta que conecte
let temporizadorFallback = null;

const urlDeFallback = (cfg) => (cfg ? Medios.url(cfg.archivo) : null);

function actualizarBadge() {
  const sufijo = sala.conectado ? '' : (fallbackActivo ? ' (sin conexión · respaldo)' : ' (sin conexión)');
  badge.textContent = textoBadge(sufijo);
  mostrarBadge();
}

// ¿Hay algo en marcha que no se deba pisar? Solo el contenido lanzado desde el mando (vídeo o playlist, que
// siguen desde la caché local). La espera activa NO cuenta: sin servidor, el respaldo la sustituye.
const hayReproduccion = () => !!(estado && ((estado.modo === 'video' && estado.archivo) || (estado.modo === 'playlist' && estado.playlist)));

function evaluarFallback() {
  clearTimeout(temporizadorFallback);
  if (sala.conectado || fallbackActivo || !fallbackCfg || hayReproduccion()) return;
  const falta = FALLBACK_GRACIA_MS - (Date.now() - desconectadoDesde);
  if (falta > 0) {
    temporizadorFallback = setTimeout(evaluarFallback, falta);
    return;
  }
  activarFallback();
}

async function activarFallback() {
  const cfg = fallbackCfg;
  // Sin el archivo en la caché local no hay nada que reproducir (y sin servidor tampoco hay red)
  const blob = await Almacen.obtener(urlDeFallback(cfg)).catch(() => null);
  if (!blob) { console.warn('[fallback] el archivo de respaldo no está en la caché local'); return; }
  if (sala.conectado || fallbackActivo || fallbackCfg !== cfg || hayReproduccion()) return; // cambió algo mientras tanto
  fallbackActivo = true;
  actualizarBadge();
  if (cfg.tipo === 'video') {
    ponerVideoBucle('f', cfg.archivo);
  } else {
    detenerVideo();
    ponerImagen(cfg.archivo);
  }
}

// Al volver el servidor (o aplicarse cualquier estado) se abandona el respaldo; aplicarEstado pinta lo que toque
function salirDeFallback() {
  clearTimeout(temporizadorFallback);
  if (!fallbackActivo) return;
  fallbackActivo = false;
  actualizarBadge();
}

// Error de reproducción (códec no soportado, archivo corrupto, decodificador de Android caído): la tele nunca debe
// quedarse congelada en negro.
let timerReintento = null;
video.addEventListener('error', () => {
  if (!claveVideo || !video.getAttribute('src')) return; // error espurio al vaciar el <video>
  const clave = claveVideo;
  console.warn('[video] error de reproducción en', clave, video.error && video.error.code);
  if (clave.startsWith('v:')) {
    // Vídeo de contenido: se da por terminado
    if (!(estado && estado.modo === 'video')) return;
    if (sala.conectado) {
      sala.enviar({ t: 'video-fin', archivo: estado.archivo });
    } else {
      aplicarEstado({ ...estado, modo: 'reposo', archivo: null });
      evaluarFallback();
    }
  } else {
    // Espera activa o respaldo en bucle: se recarga el archivo (nuevo ObjectURL) a los 3 s
    clearTimeout(timerReintento);
    timerReintento = setTimeout(() => {
      timerReintento = null;
      if (claveVideo !== clave) return; // mientras tanto cambió lo que suena
      claveVideo = null;
      ponerVideoBucle(clave.charAt(0), clave.slice(2));
    }, 3000);
  }
});

video.addEventListener('ended', () => {
  if (!(estado && estado.modo === 'video')) return;
  if (sala.conectado) {
    sala.enviar({ t: 'video-fin', archivo: estado.archivo });
  } else {
    // Sin servidor nadie nos dirá que terminó: se cierra en local y se evalúa el respaldo
    aplicarEstado({ ...estado, modo: 'reposo', archivo: null });
    evaluarFallback();
  }
});

// ---------------------------------------------------------------------------------------------------
// Conexión con la sala del stand
// ---------------------------------------------------------------------------------------------------
const sala = WsCliente.crear({ grupo: miGrupo, rol: 'pantalla' });

// --- Playlists: el reproductor vive en pantalla/playlist.js; aquí solo se conecta con la página y la sala ---
let infoPlaylist = null; // último ítem informado (se repite al reconectar)
Playlist.iniciar({
  ahora: () => Reloj.ahoraServidor(),
  listo: () => Reloj.sincronizado,
  audio: () => ({ volumen: estado ? estado.volumen : 1, mute: !!(estado && estado.mute) }),
  alMostrar() { detenerVideo(); mostrar('playlist'); },
  alCambiar(info) {
    infoPlaylist = info;
    sala.enviar({ t: 'pl-progreso', ...info });
    recargarSiToca(); // fin de ítem: hueco aceptable para actualizar
  },
  alTerminar({ startAt }) {
    if (sala.conectado) {
      sala.enviar({ t: 'pl-fin', startAt }); // la sala responde con el estado de reposo
    } else if (estado) {
      // Sin servidor nadie nos dirá que terminó: se cierra en local y se evalúa el respaldo
      aplicarEstado({ ...estado, modo: 'reposo', archivo: null, playlist: null, pausado: false });
      evaluarFallback();
    }
  },
  alBloquearAudio() { audioBloqueado = true; btnAudio.classList.remove('oculto'); }
});

// --- Estado de la caché hacia la sala (y de ahí al mando) --------------------------------------------
function informarCache() {
  sala.enviar({ t: 'cache', ...Sync.estado });
}

sala.alConectar(() => {
  clearTimeout(temporizadorFallback);
  badge.classList.remove('desconectado');
  // Al conectar o reconectar tras un corte, la sala responde con ficha, respaldo, manifiesto y estado actual
  sala.enviar({ t: 'hola', id: miId, origen: origenId, version: versionApp });
  Reloj.iniciar(sala);
  informarCache();
  if (infoPlaylist) sala.enviar({ t: 'pl-progreso', ...infoPlaylist }); // la sala ignora lo que ya no corresponda
  Sync.solicitar(5000); // jitter: no todas las teles a la vez
  actualizarBadge();
});

sala.alDesconectar(() => {
  desconectadoDesde = Date.now();
  badge.classList.add('desconectado');
  actualizarBadge();
  evaluarFallback();
});

// Ficha de la tele (nombre): llega al registrarse y cada vez que se renombra
sala.on('ficha', (f) => {
  ficha = { id: miId, nombre: f.nombre || miId, grupo: f.grupo || miGrupo };
  try { localStorage.setItem(CLAVE_FICHA, JSON.stringify(ficha)); } catch { /* sin localStorage */ }
  actualizarBadge();
});

// Cada estado de la sala se guarda: si el stick se reinicia sin red, la tele retoma su bucle
const CLAVE_ESTADO = 'estadoPantalla';
sala.on('estado', (m) => {
  try { localStorage.setItem(CLAVE_ESTADO, JSON.stringify({ id: miId, grupo: miGrupo, estado: m.estado })); } catch { /* sin localStorage */ }
  aplicarEstado(m.estado);
});

function restaurarEstado() {
  let g = null;
  try { g = JSON.parse(localStorage.getItem(CLAVE_ESTADO)); } catch { return; }
  if (!g || g.id !== miId || g.grupo !== miGrupo || !g.estado) return;
  const e = { ...g.estado, pausado: false, posicion: 0, ahora: null, salto: 0 };
  // Un stick sin red puede arrancar con la hora atrasada: el bucle no debe quedarse esperando a que «llegue»
  if (e.playlist) e.playlist = { ...e.playlist, startAt: Math.min(e.playlist.startAt, Date.now()) };
  aplicarEstado(e);
}

// Archivo de respaldo vigente: se guarda en local para usarlo aunque se arranque sin servidor
sala.on('fallback', (m) => {
  const cfg = m.fallback;
  fallbackCfg = cfg && cfg.tipo && cfg.archivo ? { tipo: cfg.tipo, archivo: cfg.archivo } : null;
  try { localStorage.setItem(CLAVE_FALLBACK, JSON.stringify(fallbackCfg)); } catch { /* sin localStorage */ }
  Sync.solicitar(2000); // el respaldo cambió: que su archivo sea el primero en bajarse si falta
});

// La biblioteca del stand cambió (sincronización con SharePoint): sincronizar la caché con jitter de hasta 20 s
sala.on('manifest', (m) => {
  if (m.version !== Sync.estado.manifiesto) Sync.solicitar(20000);
});

// Cartel grande con nombre, ID y stand (3 s por defecto)
sala.on('identificar', (d) => {
  idNombre.textContent = d.nombre || ficha.nombre;
  idCodigo.textContent = `ID: ${miId}`;
  idZona.textContent = `Stand: ${d.grupo || miGrupo}`;
  pantallaId.classList.remove('oculto');
  mostrarBadge();
  mostrarIndicador(10000); // «Identificar» en la tablet enseña también si la copia offline está completa
  clearTimeout(idTimer);
  idTimer = setTimeout(() => pantallaId.classList.add('oculto'), d.ms || 3000);
});

// Latido cada 10 s: demuestra a la sala que el navegador sigue vivo (no solo la conexión)
setInterval(() => {
  if (!sala.conectado) return;
  sala.enviar({
    t: 'latido',
    modo: estado ? estado.modo : null,
    archivo: estado && estado.modo === 'playlist' && infoPlaylist ? infoPlaylist.archivo : (estado ? estado.archivo : null),
    posicion: video.classList.contains('oculto') ? null : video.currentTime,
    rtt: Reloj.rtt,
    offset: Reloj.offset,
    version: versionApp
  });
}, 10000);

// ---------------------------------------------------------------------------------------------------
// Actualizaciones: si la versión desplegada cambia, la tele se recarga SOLO en un hueco (reposo, espera o cambio de
// ítem de playlist), nunca a mitad de un vídeo.
// ---------------------------------------------------------------------------------------------------
let versionApp = null;
let recargaPendiente = false;
sala.on('bienvenida', (m) => {
  if (versionApp !== null && m.version && m.version !== versionApp) {
    console.log(`[app] versión nueva ${m.version} (tenía ${versionApp}): se recargará en un hueco`);
    recargaPendiente = true;
    recargarSiToca();
  }
  versionApp = versionApp || m.version || null;
});

function recargarSiToca() {
  if (!recargaPendiente || !sala.conectado) return; // sin red, recargar podría dejar la tele sin página
  if (estado && estado.modo === 'video' && estado.archivo) return;
  location.reload();
}

// ---------------------------------------------------------------------------------------------------
// Arranque: caché, sincronización, respaldo y Service Worker
// ---------------------------------------------------------------------------------------------------
// --- Indicador de copia offline ----------------------------------------------------------------------
// Visible mientras descarga o falla; al completarse, 30 s. Fijo con ?debug=1.
const indicador = document.getElementById('indicador-cache');
const DEBUG = new URLSearchParams(location.search).has('debug');
let indicadorTimer = null;
let resumenAnterior = '';

function mostrarIndicador(ms) {
  if (!indicador.textContent) return;
  indicador.classList.remove('oculto');
  clearTimeout(indicadorTimer);
  if (!DEBUG && ms) indicadorTimer = setTimeout(() => indicador.classList.add('oculto'), ms);
}

async function pintarIndicador() {
  const s = Sync.estado;
  if (!s.total) return;
  // «OK offline» exige además la página guardada: sin ella el stick no arrancaría sin red
  const pagina = !!(self.caches && await caches.match('/pantalla.html').catch(() => null));
  const completo = s.estado === 'sincronizada' && s.hechos === s.total;
  const cuenta = `${s.videos} / ${s.videosTotal} vídeos cacheados`;
  const texto = completo ? `${cuenta} · ${pagina ? 'OK offline' : 'SIN arranque offline'}`
    : `${cuenta} · ${s.estado === 'error' ? 'ERROR, se reintentará' : 'descargando…'}`;
  indicador.textContent = texto;
  indicador.classList.toggle('ok', completo && pagina);
  if (texto === resumenAnterior) return;
  resumenAnterior = texto;
  mostrarIndicador(completo && pagina ? 30000 : 0);
}

// Archivos que no se deben borrar de la caché aunque salgan del manifiesto (están sonando o son el respaldo)
function enUso() {
  const s = new Set();
  const poner = (clave) => { if (clave) s.add(Medios.url(clave)); };
  if (estado) {
    poner(estado.archivo);
    if (estado.espera) poner(estado.espera.archivo);
    if (estado.playlist) estado.playlist.items.forEach((i) => poner(i.archivo));
  }
  if (fallbackCfg) poner(fallbackCfg.archivo);
  return s;
}

Almacen.iniciar();
Sync.iniciar({ grupo: miGrupo, conectado: () => sala.conectado, prioridad: () => urlDeFallback(fallbackCfg), enUso });
Sync.alCambiar(informarCache);
Sync.alCambiar(pintarIndicador);
restaurarEstado();  // lo último que mandó la sala, sin esperar a la red
Sync.solicitar();   // también sin red: informa de la copia local
evaluarFallback(); // si la sala no responde al arrancar, pasa al respaldo tras la gracia

// Service Worker: guarda la página y los scripts para que la tele arranque aunque se reinicie sin red.
// Solo existe en contexto seguro (HTTPS en Cloudflare, o localhost); en http://IP-de-la-LAN no hay SW.
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.ready.then(pintarIndicador);
  navigator.serviceWorker.register('/sw.js').catch((err) => console.warn('[sw] no se pudo registrar:', err && err.message));
}
