// Registro, estado y presencia de las pantallas (data/pantallas.json).
//
// Salas Socket.io: `tv:<id>` (una pantalla), `pantallas` (todas las teles), `mandos` (mandos autorizados).
// Las teles solo reciben su propio estado/ficha; el panel va solo a `mandos`, agrupado en ráfagas de ~100 ms:
//   - `pantallas:lista`  registro + conexión (online | inestable | offline)
//   - `estados`          estado de reproducción de cada pantalla
//
// Conexión: online = hay socket y llegó un latido reciente; inestable = hay socket pero no llegan latidos
// (WebView colgado, Wi-Fi a medias); offline = sin socket.
const path = require('path');
const { crearAlmacen } = require('./almacen-json');

const RAFAGA_MS = 100;
const IDENTIFICAR_MS = 3000;
const UMBRAL_INESTABLE_MS = Number(process.env.LATIDO_INESTABLE_MS) || 20000;
const BARRIDO_MS = Number(process.env.LATIDO_BARRIDO_MS) || 5000;
const MAX_NOMBRE = 40;
const MAX_ZONA = 30;

// modo: 'reposo' | 'video' | 'playlist'.  espera: { tipo: 'imagen'|'video', archivo } o null (= logo).
// Posición del vídeo en reproducción = (ahora - horaInicio) / 1000
// playlist (modo 'playlist'): copia de la playlist lanzada { id, nombre, bucle, items, startAt }. La tele calcula
// qué ítem toca a partir de startAt (hora del servidor) y de la duración de cada ítem, así todas van a la par.
function estadoPorDefecto() {
  return { modo: 'reposo', archivo: null, horaInicio: 0, pausado: false, segundoPausado: 0, volumen: 1, mute: false, espera: null, playlist: null };
}

const ARRANQUE_MS = 1500;            // margen por defecto entre la orden y el arranque sincronizado de una playlist
const STARTAT_MAX_FUTURO_MS = 60000; // startAt aceptado: de 24 h atrás a 60 s adelante
const STARTAT_MAX_PASADO_MS = 24 * 3600 * 1000;

// Texto de usuario → sin caracteres de control, espacios recortados y longitud acotada
function limpiarTexto(valor, max) {
  if (typeof valor !== 'string') return '';
  return valor.replace(/[\x00-\x1f\x7f]/g, '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function crear(io, { dataDir, media, playlists }) {
  const almacen = crearAlmacen(path.join(dataDir, 'pantallas.json'), {});
  const fichas = almacen.datos;   // id -> { estado, nombre, zona, creada, ultimaVez, ua, ip, origenId }
  const conectadas = {};          // id -> Set de socket.id
  const ultimoLatido = {};        // id -> ms del último latido (solo memoria)
  const salud = {};               // id -> último informe de la tele (solo memoria)
  const cacheTele = {};           // id -> último estado de caché informado por la tele (solo memoria)
  const progreso = {};            // id -> { startAt, indice, ciclo }: ítem de la playlist que está sonando (solo memoria)
  const conexionPrevia = {};      // id -> último valor de conexión comunicado a los mandos

  function nombrePorDefecto(id) {
    const m = /^tv0*(\d+)$/i.exec(id);
    if (m) return `TV ${m[1]}`;
    const usados = new Set(Object.values(fichas).map((f) => f && f.nombre));
    let n = Object.keys(fichas).length + 1;
    while (usados.has(`Pantalla ${n}`)) n++;
    return `Pantalla ${n}`;
  }

  // Normaliza lo cargado. Un vídeo "en curso" de antes de reiniciar el servidor no tiene sentido: se corta.
  Object.keys(fichas).forEach((id) => {
    const f = fichas[id] && typeof fichas[id] === 'object' ? fichas[id] : (fichas[id] = {});
    f.estado = { ...estadoPorDefecto(), ...f.estado };
    if (f.estado.modo === 'video') { f.estado.modo = 'reposo'; f.estado.archivo = null; f.estado.pausado = false; }
    // Una playlist en bucle se retoma tras reiniciar el servidor (el cálculo por startAt sigue valiendo); una sin bucle se corta
    const pl = f.estado.playlist;
    const plValida = !!pl && typeof pl === 'object' && Array.isArray(pl.items) && pl.items.length > 0 && Number.isFinite(pl.startAt);
    if (f.estado.modo === 'playlist' && !(plValida && pl.bucle)) { f.estado.modo = 'reposo'; f.estado.pausado = false; }
    if (f.estado.modo !== 'playlist') f.estado.playlist = null;
    f.nombre = limpiarTexto(f.nombre, MAX_NOMBRE) || nombrePorDefecto(id);
    f.zona = limpiarTexto(f.zona, MAX_ZONA) || null;
    f.creada = f.creada || Date.now();
    f.ultimaVez = f.ultimaVez || null;
    f.ua = f.ua || '';
    f.ip = f.ip || '';
    f.origenId = f.origenId || null;
  });

  // Alta automática la primera vez que una tele se conecta
  function asegurar(id, meta = {}) {
    if (!fichas[id]) {
      fichas[id] = {
        estado: estadoPorDefecto(),
        nombre: nombrePorDefecto(id),
        zona: null,
        creada: Date.now(),
        ultimaVez: null,
        ua: '',
        ip: '',
        origenId: null
      };
      console.log('Pantalla nueva registrada:', id, `(${fichas[id].nombre})`);
      almacen.guardar();
    }
    return fichas[id];
  }

  // --- Conexión ------------------------------------------------------------------------------
  function conexion(id) {
    const socks = conectadas[id];
    if (!socks || !socks.size) return 'offline';
    return Date.now() - (ultimoLatido[id] || 0) > UMBRAL_INESTABLE_MS ? 'inestable' : 'online';
  }

  // --- Emisión agrupada hacia los mandos -----------------------------------------------------
  let sucioEstados = false;
  let sucioLista = false;
  let reloj = null;

  function programar() {
    if (reloj) return;
    reloj = setTimeout(() => {
      reloj = null;
      if (sucioLista) io.to('mandos').emit('pantallas:lista', lista());
      if (sucioEstados) io.to('mandos').emit('estados', todosLosEstados());
      sucioLista = false;
      sucioEstados = false;
    }, RAFAGA_MS);
  }

  function refrescarConexion(id) {
    const c = conexion(id);
    if (conexionPrevia[id] !== c) {
      conexionPrevia[id] = c;
      sucioLista = true;
      programar();
    }
  }

  // Detecta pantallas que siguen con socket pero dejaron de dar señales de vida
  setInterval(() => Object.keys(fichas).forEach(refrescarConexion), BARRIDO_MS).unref();

  // --- Consultas -----------------------------------------------------------------------------
  function posicion(e) {
    if (e.modo !== 'video') return 0;
    return e.pausado ? e.segundoPausado : Math.max(0, (Date.now() - e.horaInicio) / 1000);
  }

  function estadoPublico(id) {
    const e = fichas[id].estado;
    return { ...e, posicion: posicion(e), ahora: Date.now() };
  }

  // Qué playlist e ítem está sonando en una pantalla (el ítem lo informa la propia tele)
  function resumenPlaylist(id) {
    const e = fichas[id].estado;
    if (e.modo !== 'playlist' || !e.playlist) return null;
    const pl = e.playlist;
    const prog = progreso[id] && progreso[id].startAt === pl.startAt ? progreso[id] : null;
    const item = prog ? pl.items[prog.indice] : null;
    return {
      id: pl.id, nombre: pl.nombre, bucle: pl.bucle, total: pl.items.length, startAt: pl.startAt,
      indice: prog ? prog.indice : null, ciclo: prog ? prog.ciclo : null,
      archivo: item ? item.archivo : null, tipo: item ? item.tipo : null
    };
  }

  function todosLosEstados() {
    const r = {};
    Object.keys(fichas).forEach((id) => {
      const e = fichas[id].estado;
      r[id] = { modo: e.modo, archivo: e.archivo, pausado: e.pausado, volumen: e.volumen, mute: e.mute, espera: e.espera, playlist: resumenPlaylist(id) };
    });
    return r;
  }

  function lista() {
    return Object.keys(fichas).map((id) => {
      const f = fichas[id];
      return {
        id, nombre: f.nombre, zona: f.zona, conexion: conexion(id), ultimaVez: f.ultimaVez, creada: f.creada, origenId: f.origenId,
        cache: cacheTele[id] || null // { estado, hechos, total, actual, error, manifiesto, bytes, backend } | null
      };
    });
  }

  // Destino de una orden: 'todas' | 'zona:<nombre>' | <id>.  Solo devuelve pantallas registradas.
  function objetivos(tele) {
    if (tele === 'todas') return Object.keys(fichas);
    if (typeof tele !== 'string' || !tele) return [];
    if (tele.startsWith('zona:')) {
      const zona = tele.slice(5);
      return Object.keys(fichas).filter((id) => fichas[id].zona === zona);
    }
    return fichas[tele] ? [tele] : [];
  }

  // --- Cambios de estado de reproducción -----------------------------------------------------
  function emitirEstado(id) {
    io.to(`tv:${id}`).emit('estado-pantalla', estadoPublico(id));
    sucioEstados = true;
    almacen.guardar();
    programar();
  }

  function aplicar(id, d) {
    const e = fichas[id].estado;
    const ahora = Date.now();

    switch (d.accion) {
      case 'reproducir': {
        const archivo = media.archivoValido('videos', d.archivo);
        if (!archivo) return;
        e.modo = 'video';
        e.archivo = archivo;
        quitarPlaylist(id);
        e.horaInicio = ahora;
        e.pausado = false;
        e.segundoPausado = 0;
        break;
      }
      case 'espera': { // imagen/GIF o vídeo (en bucle y sin sonido) como pantalla de espera activa
        const tipo = d.tipo === 'video' ? 'video' : 'imagen';
        const archivo = media.archivoValido(tipo === 'video' ? 'videos' : 'fondos', d.archivo);
        if (!archivo) return;
        e.espera = { tipo, archivo };
        e.modo = 'reposo';
        e.archivo = null;
        quitarPlaylist(id);
        break;
      }
      case 'reposo': // detiene el vídeo o la playlist; vuelve a la espera activa o al logo
        e.modo = 'reposo';
        e.archivo = null;
        quitarPlaylist(id);
        break;
      case 'quitar-fondo': // restaura el logo IMC
        e.espera = null;
        e.modo = 'reposo';
        e.archivo = null;
        quitarPlaylist(id);
        break;
      case 'playlist': // copia de la playlist con su hora de arranque (la fija `lanzarPlaylist`, igual para todas)
        e.modo = 'playlist';
        e.archivo = null;
        e.playlist = JSON.parse(JSON.stringify(d.copia));
        e.pausado = false;
        e.segundoPausado = 0;
        delete progreso[id];
        break;
      case 'pausar':
        if (e.modo === 'video' && !e.pausado) {
          e.segundoPausado = posicion(e);
          e.pausado = true;
        } else if (e.modo === 'playlist' && !e.pausado) {
          e.segundoPausado = Math.max(0, (ahora - e.playlist.startAt) / 1000);
          e.pausado = true;
        }
        break;
      case 'reanudar':
        if (e.modo === 'video' && e.pausado) {
          e.horaInicio = ahora - e.segundoPausado * 1000;
          e.pausado = false;
        } else if (e.modo === 'playlist' && e.pausado) {
          e.playlist.startAt = Math.round(ahora - e.segundoPausado * 1000); // retoma justo donde se paró
          e.pausado = false;
        }
        break;
      case 'saltar':
        if (e.modo === 'video') {
          const nueva = Math.max(0, posicion(e) + (Number(d.segundos) || 0));
          e.horaInicio = ahora - nueva * 1000;
          e.segundoPausado = nueva;
        }
        break;
      case 'volumen':
        e.volumen = Math.min(1, Math.max(0, Number(d.valor)));
        if (Number.isNaN(e.volumen)) e.volumen = 1;
        break;
      case 'mute':
        e.mute = typeof d.valor === 'boolean' ? d.valor : !e.mute;
        break;
      default:
        return;
    }
    emitirEstado(id);
  }

  function quitarPlaylist(id) {
    if (fichas[id].estado.playlist) fichas[id].estado.pausado = false;
    fichas[id].estado.playlist = null;
    delete progreso[id];
  }

  // Lanza una playlist a una pantalla, una zona o todas con la MISMA hora de arranque (startAt, ms del servidor).
  // Sin startAt (o fuera de rango) arranca en ARRANQUE_MS: margen para que las teles precarguen el primer ítem.
  function lanzarPlaylist(datos) {
    const pl = playlists && playlists.obtener(datos.playlist);
    if (!pl) return { ok: false, error: 'La playlist no existe' };
    if (!pl.items.length) return { ok: false, error: 'La playlist está vacía' };
    const falta = pl.items.find((i) => !media.archivoValido(i.tipo === 'video' ? 'videos' : 'fondos', i.archivo));
    if (falta) return { ok: false, error: `Falta el archivo «${falta.archivo}» en la biblioteca` };
    const ids = objetivos(datos.tele);
    if (!ids.length) return { ok: false, error: 'No hay pantallas en ese destino' };

    const ahora = Date.now();
    let startAt = Number(datos.startAt);
    if (!Number.isFinite(startAt) || startAt < ahora - STARTAT_MAX_PASADO_MS || startAt > ahora + STARTAT_MAX_FUTURO_MS) startAt = ahora + ARRANQUE_MS;
    const copia = { id: pl.id, nombre: pl.nombre, bucle: pl.bucle, items: pl.items, startAt: Math.round(startAt) };
    ids.forEach((id) => aplicar(id, { accion: 'playlist', copia }));
    return { ok: true, pantallas: ids.length, startAt: copia.startAt };
  }

  // Comando del mando (ya autorizado) hacia una o varias pantallas
  function lanzar(datos) {
    if (datos.accion === 'identificar') return identificar(datos.tele);
    if (datos.accion === 'playlist') return lanzarPlaylist(datos);
    const ids = objetivos(datos.tele);
    ids.forEach((id) => aplicar(id, datos));
    return { ok: true, pantallas: ids.length };
  }

  // --- Gestión: ficha, renombrar, zona, identificar, olvidar -------------------------------------
  function emitirFicha(id, destino) {
    const f = fichas[id];
    (destino || io.to(`tv:${id}`)).emit('pantalla:ficha', { id, nombre: f.nombre, zona: f.zona });
  }

  function cambiado(id) {
    emitirFicha(id);
    sucioLista = true;
    almacen.guardar();
    programar();
  }

  function renombrar(id, nombre) {
    if (!fichas[id]) return { ok: false, error: 'La pantalla no existe' };
    const limpio = limpiarTexto(nombre, MAX_NOMBRE);
    if (!limpio) return { ok: false, error: 'El nombre no puede estar vacío' };
    fichas[id].nombre = limpio;
    cambiado(id);
    return { ok: true, nombre: limpio };
  }

  function asignarZona(id, zona) {
    if (!fichas[id]) return { ok: false, error: 'La pantalla no existe' };
    const limpia = limpiarTexto(zona, MAX_ZONA);
    fichas[id].zona = limpia || null; // vacío = sin zona
    cambiado(id);
    return { ok: true, zona: fichas[id].zona };
  }

  // Cartel grande con nombre e ID durante 3 s. Cada tele recibe su propia ficha.
  function identificar(tele) {
    const ids = objetivos(tele);
    ids.forEach((id) => {
      const f = fichas[id];
      io.to(`tv:${id}`).emit('identificar', { tele: id, id, nombre: f.nombre, zona: f.zona, ms: IDENTIFICAR_MS });
    });
    return { ok: true, pantallas: ids.length };
  }

  // Elimina del registro una pantalla desconectada (si vuelve a conectarse, se registra de nuevo)
  function olvidar(id) {
    if (!fichas[id]) return { ok: false, error: 'La pantalla no existe' };
    if (conexion(id) !== 'offline') return { ok: false, error: 'La pantalla está conectada' };
    delete fichas[id];
    delete conectadas[id];
    delete ultimoLatido[id];
    delete salud[id];
    delete cacheTele[id];
    delete progreso[id];
    delete conexionPrevia[id];
    sucioLista = true;
    sucioEstados = true;
    almacen.guardar();
    programar();
    return { ok: true };
  }

  // --- Ciclo de vida de las conexiones de pantalla ---------------------------------------------
  function registrar(socket, id, meta = {}) {
    if (socket.data.tvId === id) {
      emitirFicha(id, socket);
      return socket.emit('estado-pantalla', estadoPublico(id));
    }
    if (socket.data.tvId) desconectar(socket); // el mismo socket cambia de id
    const f = asegurar(id);
    socket.data.tvId = id;
    socket.join(`tv:${id}`);
    socket.join('pantallas');
    (conectadas[id] = conectadas[id] || new Set()).add(socket.id);
    ultimoLatido[id] = Date.now();
    f.ultimaVez = Date.now();
    if (meta.ua) f.ua = meta.ua;
    if (meta.ip) f.ip = meta.ip;
    if (meta.origen) f.origenId = meta.origen;
    almacen.guardar();
    console.log('Pantalla conectada:', id, `(${f.nombre})`);
    emitirFicha(id, socket);
    socket.emit('estado-pantalla', estadoPublico(id)); // retoma donde se quedó
    sucioLista = true;
    sucioEstados = true; // por si es una pantalla nueva
    conexionPrevia[id] = conexion(id);
    programar();
  }

  // Latido de la tele (cada ~10 s): demuestra que el navegador sigue vivo, no solo la conexión
  function latido(socket, datos) {
    const id = socket.data.tvId;
    if (!id || !fichas[id]) return;
    ultimoLatido[id] = Date.now();
    if (datos && typeof datos === 'object') {
      const num = (v) => (Number.isFinite(v) ? v : null);
      salud[id] = {
        en: ultimoLatido[id],
        modo: typeof datos.modo === 'string' ? datos.modo.slice(0, 20) : null,
        archivo: typeof datos.archivo === 'string' ? datos.archivo.slice(0, 300) : null,
        posicion: num(datos.posicion),
        rtt: num(datos.rtt),
        offset: num(datos.offset),
        version: typeof datos.version === 'string' ? datos.version.slice(0, 20) : null
      };
    }
    refrescarConexion(id); // si estaba "inestable", vuelve a "online" al instante
  }

  // Estado de la caché local de la tele (sincronizada | descargando X/Y | error). Se refleja en `pantallas:lista`.
  const ESTADOS_CACHE = ['iniciando', 'descargando', 'sincronizada', 'error'];
  function informeCache(socket, d) {
    const id = socket.data.tvId;
    if (!id || !fichas[id] || !d || typeof d !== 'object') return;
    const entero = (v, max) => (Number.isFinite(v) ? Math.max(0, Math.min(max, Math.round(v))) : 0);
    const texto = (v, max) => (typeof v === 'string' && v ? v.replace(/[\x00-\x1f\x7f]/g, '').slice(0, max) : null);
    const nuevo = {
      estado: ESTADOS_CACHE.includes(d.estado) ? d.estado : 'error',
      hechos: entero(d.hechos, 1e6),
      total: entero(d.total, 1e6),
      actual: texto(d.actual, 200),
      error: texto(d.error, 200),
      manifiesto: texto(d.manifiesto, 20),
      bytes: entero(d.bytes, 1e13),
      backend: texto(d.backend, 20)
    };
    if (JSON.stringify(nuevo) === JSON.stringify(cacheTele[id])) return;
    cacheTele[id] = nuevo;
    sucioLista = true;
    programar();
  }

  function desconectar(socket) {
    const id = socket.data.tvId;
    if (!id) return;
    socket.data.tvId = null;
    if (conectadas[id]) conectadas[id].delete(socket.id);
    if (fichas[id] && !(conectadas[id] && conectadas[id].size)) {
      fichas[id].ultimaVez = Date.now();
      almacen.guardar();
      console.log('Pantalla desconectada:', id);
    }
    refrescarConexion(id);
  }

  // La tele informa de qué ítem de la playlist está sonando (al cambiar de ítem y al reconectar)
  function informePlaylist(socket, d) {
    const id = socket.data.tvId;
    const e = id && fichas[id] && fichas[id].estado;
    if (!e || e.modo !== 'playlist' || !e.playlist || !d || typeof d !== 'object') return;
    if (d.startAt !== e.playlist.startAt) return; // informe de un lanzamiento anterior
    if (!Number.isInteger(d.indice) || d.indice < 0 || d.indice >= e.playlist.items.length) return;
    const ciclo = Number.isInteger(d.ciclo) && d.ciclo >= 0 ? Math.min(d.ciclo, 1e9) : 0;
    const previo = progreso[id];
    if (previo && previo.startAt === d.startAt && previo.indice === d.indice && previo.ciclo === ciclo) return;
    progreso[id] = { startAt: d.startAt, indice: d.indice, ciclo };
    sucioEstados = true;
    programar();
  }

  // Una playlist sin bucle llegó al final en la tele: la pantalla vuelve a reposo (espera activa o logo)
  function playlistTerminada(socket, d) {
    const id = socket.data.tvId;
    const e = id && fichas[id] && fichas[id].estado;
    if (!e || e.modo !== 'playlist' || !e.playlist || !d || d.startAt !== e.playlist.startAt || e.playlist.bucle) return;
    e.modo = 'reposo';
    e.pausado = false;
    quitarPlaylist(id);
    emitirEstado(id);
  }

  // Se borró una playlist: las pantallas que la estaban reproduciendo vuelven a reposo
  function limpiarPlaylist(playlistId) {
    Object.keys(fichas).forEach((id) => {
      const e = fichas[id].estado;
      if (e.modo === 'playlist' && e.playlist && e.playlist.id === playlistId) {
        e.modo = 'reposo';
        e.pausado = false;
        quitarPlaylist(id);
        emitirEstado(id);
      }
    });
  }

  function videoTerminado(socket, archivo) {
    const id = socket.data.tvId;
    const e = id && fichas[id] && fichas[id].estado;
    if (e && e.modo === 'video' && e.archivo === archivo) {
      e.modo = 'reposo';
      e.archivo = null;
      emitirEstado(id);
    }
  }

  // Si se borra un archivo, las teles que lo usaban vuelven a reposo/logo
  function limpiarMedia(carpeta, rel) {
    Object.keys(fichas).forEach((id) => {
      const e = fichas[id].estado;
      let cambio = false;
      const tipoItem = carpeta === 'videos' ? 'video' : 'imagen';
      if (e.modo === 'playlist' && e.playlist && e.playlist.items.some((i) => i.tipo === tipoItem && i.archivo === rel)) {
        e.modo = 'reposo';
        e.pausado = false;
        quitarPlaylist(id);
        cambio = true;
      }
      if (carpeta === 'videos') {
        if (e.modo === 'video' && e.archivo === rel) { e.modo = 'reposo'; e.archivo = null; cambio = true; }
        if (e.espera && e.espera.tipo === 'video' && e.espera.archivo === rel) { e.espera = null; cambio = true; }
      } else if (e.espera && e.espera.tipo === 'imagen' && e.espera.archivo === rel) {
        e.espera = null;
        cambio = true;
      }
      if (cambio) emitirEstado(id);
    });
  }

  // Foto inicial para un mando que acaba de autenticarse
  function enviarPanel(socket) {
    socket.emit('pantallas:lista', lista());
    socket.emit('estados', todosLosEstados());
  }

  return {
    lanzar, registrar, latido, informeCache, desconectar, videoTerminado, limpiarMedia, enviarPanel,
    informePlaylist, playlistTerminada, limpiarPlaylist,
    renombrar, asignarZona, identificar, olvidar
  };
}

module.exports = { crear };
