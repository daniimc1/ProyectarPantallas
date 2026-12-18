// Simulador de carga y regresión: N pantallas falsas + mandos contra un servidor en marcha.
//   node tools/simular-pantallas.js
// Variables: URL (http://localhost:3000), N (13), MANDO_PIN (el del servidor, si lo tiene),
//            LATIDO_INESTABLE_MS / LATIDO_BARRIDO_MS (los mismos que el servidor; para pruebas rápidas
//            arrancarlo con 1500 y 200). Con los valores por defecto del servidor la prueba tarda ~30 s más.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { io } = require('socket.io-client');

const URL = process.env.URL || 'http://localhost:3000';
const N = Math.max(8, Number(process.env.N || 13));
const PIN = process.env.MANDO_PIN || '';
const INESTABLE_MS = Number(process.env.LATIDO_INESTABLE_MS) || 20000;
const BARRIDO_MS = Number(process.env.LATIDO_BARRIDO_MS) || 5000;
const LATIDO_SIM_MS = Math.min(10000, Math.floor(INESTABLE_MS / 4));
const ESPERA_ESTADO = INESTABLE_MS + BARRIDO_MS * 2 + 1500;

const esperar = (ms) => new Promise((r) => setTimeout(r, ms));
const resultados = [];
let archivoPrueba = null; // archivo subido por el simulador a la biblioteca (se borra siempre al terminar)
const extrasPrueba = [];   // más imágenes de prueba (sección de playlists)
const borrarArchivoPrueba = async () => {
  const todos = [archivoPrueba, ...extrasPrueba].filter(Boolean);
  archivoPrueba = null;
  extrasPrueba.length = 0;
  for (const a of todos) {
    const ruta = a.split('/').map(encodeURIComponent).join('/');
    await fetch(`${URL}/api/media/fondos/${ruta}`, { method: 'DELETE', headers: PIN ? { 'x-mando-pin': PIN } : {} }).catch(() => {});
  }
};
function comprobar(nombre, ok, detalle = '') {
  resultados.push(ok);
  console.log(`${ok ? '  OK ' : 'FALLO'}  ${nombre}${detalle ? ` — ${detalle}` : ''}`);
}
async function hasta(cond, ms = 4000) {
  const fin = Date.now() + ms;
  while (Date.now() < fin) {
    if (cond()) return true;
    await esperar(25);
  }
  return cond();
}
const pedir = (socket, evento, datos) => new Promise((ok) => {
  const plazo = setTimeout(() => ok({ ok: false, error: 'sin respuesta' }), 2000);
  socket.emit(evento, datos, (r) => { clearTimeout(plazo); ok(r); });
});

// --- Identidad: se ejecuta el public/js/pantalla/identidad.js REAL en un navegador simulado ---------
const CODIGO_IDENTIDAD = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'pantalla', 'identidad.js'), 'utf8');
function navegadorSimulado({ search = '', fully = null, almacen = {}, sinStorage = false } = {}) {
  const storage = sinStorage
    ? { getItem() { throw new Error('bloqueado'); }, setItem() { throw new Error('bloqueado'); } }
    : { getItem: (k) => (k in almacen ? almacen[k] : null), setItem: (k, v) => { almacen[k] = String(v); } };
  const ventana = fully ? { fully } : {};
  const ctx = vm.createContext({ location: { search }, localStorage: storage, window: ventana, URLSearchParams, crypto: globalThis.crypto });
  return () => vm.runInContext(`${CODIGO_IDENTIDAD}\nIdentidad.resolver()`, ctx);
}

const EVENTOS_PERMITIDOS_TELE = new Set(['estado-pantalla', 'identificar', 'app:version', 'pantalla:ficha', 'config:fallback', 'manifiesto:version']);

function crearPantalla({ id, origen }) {
  const p = {
    id, origen, ultimo: null, recibidos: 0, identificaciones: [], fichas: [], extranos: new Set(),
    version: null, rtt: null, offset: null, latidos: 0, latiendo: true, temporizador: null,
    fallbacks: [], versiones: []
  };
  p.socket = io(URL, { auth: { rol: 'pantalla' }, reconnection: false });
  p.socket.onAny((ev) => { if (!EVENTOS_PERMITIDOS_TELE.has(ev)) p.extranos.add(ev); });
  p.socket.on('connect', () => {
    p.socket.emit('registrar-pantalla', id, { origen });
    clearInterval(p.temporizador);
    p.temporizador = setInterval(() => {
      if (!p.latiendo || !p.socket.connected) return;
      p.latidos++;
      p.socket.emit('pantalla:latido', { modo: p.ultimo && p.ultimo.modo, archivo: null, posicion: 0, rtt: p.rtt, offset: p.offset, version: p.version });
    }, LATIDO_SIM_MS);
  });
  p.socket.on('app:version', (v) => { p.version = v; });
  p.socket.on('estado-pantalla', (e) => { p.ultimo = e; p.recibidos++; });
  p.socket.on('pantalla:ficha', (f) => { p.fichas.push(f); });
  p.socket.on('identificar', (d) => { p.identificaciones.push(d); });
  p.socket.on('config:fallback', (c) => { p.fallbacks.push(c); });
  p.socket.on('manifiesto:version', (v) => { p.versiones.push(v); });
  p.informarCache = (datos) => p.socket.emit('pantalla:cache', datos);
  return p;
}
const cerrarPantalla = (p) => { clearInterval(p.temporizador); p.socket.close(); };

// Misma idea que public/js/pantalla/reloj.js: 5 muestras y se queda la de menor RTT
async function medirReloj(p) {
  let mejor = null;
  for (let k = 0; k < 5; k++) {
    const t0 = performance.now();
    const hora = await new Promise((ok) => {
      const plazo = setTimeout(() => ok(null), 2000);
      p.socket.emit('tiempo:ping', (h) => { clearTimeout(plazo); ok(h); });
    });
    if (hora === null) continue;
    const rtt = performance.now() - t0;
    const offset = hora + rtt / 2 - Date.now();
    if (!mejor || rtt < mejor.rtt) mejor = { rtt, offset };
  }
  if (mejor) { p.rtt = mejor.rtt; p.offset = mejor.offset; }
}

function crearMando(pin) {
  const m = { ok: false, authError: false, lista: null, listas: 0, estados: 0, ultimosEstados: null, config: null, playlists: null, listasPl: 0 };
  m.socket = io(URL, { auth: { rol: 'mando', pin }, reconnection: false });
  m.socket.on('mando:ok', () => { m.ok = true; });
  m.socket.on('config:estado', (c) => { m.config = c; });
  m.socket.on('playlists:lista', (l) => { m.playlists = l; m.listasPl++; });
  m.socket.on('mando:auth-error', () => { m.authError = true; });
  m.socket.on('pantallas:lista', (l) => { m.lista = l; m.listas++; });
  m.socket.on('estados', (e) => { m.estados++; m.ultimosEstados = e; });
  m.ficha = (id) => (m.lista || []).find((x) => x.id === id);
  m.conexion = (id) => (m.ficha(id) || {}).conexion;
  return m;
}

// --- Sincronización: se ejecuta el public/js/pantalla/sincronizacion.js REAL contra el servidor, con un
//     almacén en memoria en lugar de Cache API / IndexedDB (que solo existen en un navegador) ----------------
const CODIGO_SYNC = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'pantalla', 'sincronizacion.js'), 'utf8');
function crearSincronizador(prioridad) {
  const memoria = new Map(); // clave → { blob, meta }
  const registro = { descargas: [], enCurso: 0, maxSimultaneas: 0, estados: [], fallar: false };
  const AlmacenMemoria = {
    iniciar: async () => 'memoria',
    listar: async () => new Map([...memoria].map(([k, v]) => [k, v.meta])),
    guardar: async (k, blob, meta) => { memoria.set(k, { blob, meta }); },
    obtener: async (k) => (memoria.has(k) ? memoria.get(k).blob : null),
    borrar: async (k) => { memoria.delete(k); }
  };
  const fetchTele = async (ruta, opciones) => {
    const esMedio = !String(ruta).startsWith('/api/');
    if (esMedio) { registro.descargas.push(ruta); registro.enCurso++; registro.maxSimultaneas = Math.max(registro.maxSimultaneas, registro.enCurso); }
    try {
      if (esMedio && registro.fallar) return new Response('error simulado', { status: 500 });
      const resp = await fetch(`${URL}${ruta}`, opciones);
      if (esMedio && resp.ok) { const blob = await resp.blob(); return new Response(blob, { status: resp.status }); }
      return resp;
    } finally {
      if (esMedio) registro.enCurso--;
    }
  };
  const ctx = vm.createContext({
    Almacen: AlmacenMemoria, fetch: fetchTele, AbortController, setTimeout, clearTimeout, setInterval, clearInterval, Math, Promise, Error, console
  });
  vm.runInContext(`${CODIGO_SYNC}\nglobalThis.__Sync = Sync;`, ctx);
  const Sync = ctx.__Sync;
  Sync.iniciar({ prioridad });
  Sync.alCambiar((e) => registro.estados.push(e));
  return { Sync, memoria, registro };
}

async function main() {
  console.log(`Simulador → ${URL} · ${N} pantallas · PIN ${PIN ? 'sí' : 'no'} · inestable a los ${INESTABLE_MS} ms\n`);
  const idsParaLimpiar = new Set();

  // =============================================================== Identidad (código real del cliente)
  console.log('— Identidad de la tele —');
  const a = navegadorSimulado({ search: '?id=TV01' })();
  comprobar('?id= tiene prioridad (y se normaliza a minúsculas)', a.id === 'tv01' && a.origen === 'url', JSON.stringify(a));
  const b = navegadorSimulado({ search: '?id=tv05', fully: { getDeviceId: () => 'ABC-123' } })();
  comprobar('?id= gana incluso si existe window.fully', b.id === 'tv05' && b.origen === 'url');
  const c = navegadorSimulado({ fully: { getDeviceId: () => 'AB:CD-12 34' } })();
  comprobar('Sin ?id=, usa fully.getDeviceId() saneado', c.origen === 'fully' && /^fully-[\w-]+$/.test(c.id), c.id);
  const almacenLocal = {};
  const d1 = navegadorSimulado({ almacen: almacenLocal })();
  const d2 = navegadorSimulado({ almacen: almacenLocal })();
  comprobar('Sin ?id= ni Fully: genera un ID y lo guarda en localStorage', d1.origen === 'local' && /^p-[0-9a-f]{12}$/.test(d1.id), d1.id);
  comprobar('El ID de localStorage persiste entre recargas', d1.id === d2.id && almacenLocal.pantallaId === d1.id);
  const e1 = navegadorSimulado({ sinStorage: true })();
  comprobar('Sin localStorage no se rompe (origen «temporal»)', e1.origen === 'temporal' && !!e1.id);
  const f1 = navegadorSimulado({ fully: { getDeviceId() { throw new Error('JS interface off'); } } })();
  comprobar('Si fully.getDeviceId() falla, cae a localStorage', f1.origen === 'local');
  const todosIds = new Set();

  // Mezcla de orígenes de ID, como en la feria: unas con ?id=, otras con Fully, otras con localStorage
  const identidades = Array.from({ length: N }, (_, i) => {
    if (i < 4) return navegadorSimulado({ search: `?id=sim${String(i + 1).padStart(2, '0')}` })();
    if (i < 7) return navegadorSimulado({ fully: { getDeviceId: () => `sim-hw-${i}-${Date.now().toString(36)}` } })();
    return navegadorSimulado({ almacen: {} })();
  });
  identidades.forEach((x) => todosIds.add(x.id));
  comprobar(`${N} identidades distintas (sin colisiones entre teles sin ?id=)`, todosIds.size === N);
  identidades.forEach((x) => idsParaLimpiar.add(x.id));

  // =============================================================== Estado inicial
  console.log('\n— Registro y conexión —');
  const lib = await fetch(`${URL}/api/media`).then((r) => r.json());
  const manifiesto = await fetch(`${URL}/api/manifiesto`).then((r) => r.json());
  comprobar('GET /api/media y /api/manifiesto', Array.isArray(lib.videos) && Array.isArray(manifiesto.archivos),
    `${lib.videos.length} vídeos, ${lib.imagenes.length} imágenes`);

  // Mando autorizado: observa el registro desde antes de que se conecten las teles
  const mando = crearMando(PIN);
  comprobar('Mando autorizado entra (mando:ok)', await hasta(() => mando.ok, 2000));
  await hasta(() => mando.lista, 2000);
  const previas = new Set(mando.lista.map((x) => x.id));
  comprobar('El mando recibe el registro (pantallas:lista)', Array.isArray(mando.lista), `${mando.lista.length} ya registradas`);

  const teles = identidades.map((x) => crearPantalla(x));
  comprobar(`${N} pantallas conectadas reciben ficha y estado`, await hasta(() => teles.every((t) => t.ultimo && t.fichas.length), 6000),
    `${teles.filter((t) => t.ultimo).length}/${N}`);
  comprobar('Alta automática: todas aparecen en el registro, online', await hasta(() => teles.every((t) => mando.conexion(t.id) === 'online'), 4000));
  comprobar('Cada pantalla nueva recibe un nombre por defecto', teles.every((t) => mando.ficha(t.id) && mando.ficha(t.id).nombre.length > 0),
    teles.slice(0, 3).map((t) => mando.ficha(t.id).nombre).join(', '));
  comprobar('Los nombres por defecto no se repiten', new Set(teles.map((t) => mando.ficha(t.id).nombre)).size === N);
  comprobar('El registro guarda el origen del ID (url/fully/local)',
    teles.every((t, i) => mando.ficha(t.id).origenId === identidades[i].origen));
  comprobar('Todas reciben app:version', teles.every((t) => t.version && t.version === teles[0].version), teles[0].version);

  await Promise.all(teles.map(medirReloj));
  const midieron = teles.filter((t) => t.rtt !== null);
  const peorOffset = Math.max(...midieron.map((t) => Math.abs(t.offset)));
  comprobar('Sincronización de reloj (tiempo:ping) en todas', midieron.length === N,
    `RTT máx ${Math.max(...midieron.map((t) => t.rtt)).toFixed(1)} ms · desfase máx ${peorOffset.toFixed(1)} ms`);

  // =============================================================== Seguridad
  if (PIN) {
    console.log('\n— Seguridad (PIN) —');
    const malo = crearMando('pin-incorrecto');
    await hasta(() => malo.authError, 2000);
    comprobar('Mando con PIN incorrecto recibe mando:auth-error', malo.authError && !malo.ok);
    const objetivo = teles[0];
    const nombreAntes = mando.ficha(objetivo.id).nombre;
    const r1 = await pedir(malo.socket, 'pantalla:renombrar', { id: objetivo.id, nombre: 'Hackeada' });
    const r2 = await pedir(malo.socket, 'pantalla:zona', { id: objetivo.id, zona: 'Hack' });
    const r3 = await pedir(malo.socket, 'pantalla:olvidar', { id: objetivo.id });
    malo.socket.emit('pantalla:identificar', { tele: 'todas' });
    const antes = teles.map((t) => t.recibidos);
    malo.socket.emit('lanzar-contenido', { tele: 'todas', accion: 'volumen', valor: 0.1 });
    await esperar(500);
    comprobar('Renombrar/zona/olvidar sin PIN → rechazados', !r1.ok && !r2.ok && !r3.ok, `${r1.error}`);
    comprobar('Sin PIN no cambia nada ni llegan órdenes a las teles',
      mando.ficha(objetivo.id).nombre === nombreAntes && teles.every((t, i) => t.recibidos === antes[i]) && teles.every((t) => t.identificaciones.length === 0));
    // Una tele (rol pantalla) tampoco puede gestionar
    const r4 = await pedir(objetivo.socket, 'pantalla:renombrar', { id: objetivo.id, nombre: 'Auto' });
    comprobar('Una pantalla no puede renombrarse a sí misma ni a otras', !r4.ok);
    const sinPin = await fetch(`${URL}/api/upload`, { method: 'POST' });
    const borrarSinPin = await fetch(`${URL}/api/media/videos/x.mp4`, { method: 'DELETE' });
    comprobar('POST /api/upload y DELETE /api/media sin PIN → 401', sinPin.status === 401 && borrarSinPin.status === 401);
    malo.socket.close();
  }

  // =============================================================== Renombrado en vivo
  console.log('\n— Renombrado, zonas e identificar —');
  const t0 = teles[0];
  const fichasAntes = t0.fichas.length;
  const rn = await pedir(mando.socket, 'pantalla:renombrar', { id: t0.id, nombre: '  Entrada   principal  ' });
  comprobar('Renombrar devuelve ok y normaliza espacios', rn.ok && rn.nombre === 'Entrada principal', JSON.stringify(rn));
  comprobar('El mando ve el nuevo nombre', await hasta(() => mando.ficha(t0.id).nombre === 'Entrada principal', 2000));
  comprobar('La tele recibe su nueva ficha en vivo (pantalla:ficha)',
    await hasta(() => t0.fichas.length > fichasAntes && t0.fichas.at(-1).nombre === 'Entrada principal', 2000));
  comprobar('Las demás teles no reciben esa ficha', teles.slice(1).every((t) => t.fichas.every((f) => f.id === t.id && f.nombre !== 'Entrada principal')));
  const vacio = await pedir(mando.socket, 'pantalla:renombrar', { id: t0.id, nombre: '   ' });
  comprobar('Un nombre vacío se rechaza', !vacio.ok && mando.ficha(t0.id).nombre === 'Entrada principal', vacio.error);
  const largo = await pedir(mando.socket, 'pantalla:renombrar', { id: teles[1].id, nombre: 'x'.repeat(200) });
  comprobar('Un nombre demasiado largo se recorta a 40', largo.ok && largo.nombre.length === 40
    && await hasta(() => mando.ficha(teles[1].id).nombre.length === 40, 2000));
  const raro = await pedir(mando.socket, 'pantalla:renombrar', { id: teles[1].id, nombre: 'Sala\u0000\u0007 <B>' });
  comprobar('Se eliminan caracteres de control', raro.ok && raro.nombre === 'Sala <B>', JSON.stringify(raro.nombre));
  const noExiste = await pedir(mando.socket, 'pantalla:renombrar', { id: 'no-existe', nombre: 'X' });
  comprobar('Renombrar una pantalla inexistente da error', !noExiste.ok);

  // =============================================================== Zonas
  const zonaNorte = teles.slice(0, 4);
  const zonaSur = teles.slice(4, 7);
  for (const t of zonaNorte) await pedir(mando.socket, 'pantalla:zona', { id: t.id, zona: 'Norte' });
  for (const t of zonaSur) await pedir(mando.socket, 'pantalla:zona', { id: t.id, zona: 'Sur' });
  comprobar('Asignar zona: el mando ve 4 en «Norte» y 3 en «Sur»',
    await hasta(() => zonaNorte.every((t) => mando.ficha(t.id).zona === 'Norte') && zonaSur.every((t) => mando.ficha(t.id).zona === 'Sur'), 2000));
  comprobar('La tele recibe su zona en la ficha', await hasta(() => zonaNorte[0].fichas.at(-1).zona === 'Norte', 2000));

  const antesZona = teles.map((t) => t.recibidos);
  mando.socket.emit('lanzar-contenido', { tele: 'zona:Norte', accion: 'volumen', valor: 0.3 });
  await esperar(500);
  const norteOk = zonaNorte.every((t) => t.recibidos === antesZona[teles.indexOf(t)] + 1 && t.ultimo.volumen === 0.3);
  const restoIntacto = teles.filter((t) => !zonaNorte.includes(t)).every((t) => t.recibidos === antesZona[teles.indexOf(t)]);
  comprobar('Una orden a «zona:Norte» llega solo a sus 4 pantallas', norteOk && restoIntacto);

  // Identificar: una, zona, todas (y compatibilidad con la acción antigua)
  mando.socket.emit('pantalla:identificar', { tele: t0.id });
  await esperar(400);
  const idd = t0.identificaciones[0] || {};
  comprobar('Identificar una pantalla: solo ella recibe el cartel', t0.identificaciones.length === 1 && teles.slice(1).every((t) => t.identificaciones.length === 0));
  comprobar('El cartel lleva nombre, ID, zona y dura 3 s',
    idd.nombre === 'Entrada principal' && idd.id === t0.id && idd.zona === 'Norte' && idd.ms === 3000, JSON.stringify(idd));
  mando.socket.emit('pantalla:identificar', { tele: 'zona:Sur' });
  await esperar(400);
  comprobar('Identificar una zona: llega solo a las de esa zona',
    zonaSur.every((t) => t.identificaciones.length === 1 && t.identificaciones[0].zona === 'Sur') && teles.slice(7).every((t) => t.identificaciones.length === 0));
  mando.socket.emit('lanzar-contenido', { tele: 'todas', accion: 'identificar' });
  await esperar(400);
  comprobar('Identificar TODAS (acción antigua compatible) llega a las N', teles.every((t) => t.identificaciones.length >= 1));
  comprobar('Cada tele recibe su propio nombre en el cartel',
    teles.every((t) => t.identificaciones.at(-1).nombre === mando.ficha(t.id).nombre));

  // Quitar zona
  await pedir(mando.socket, 'pantalla:zona', { id: zonaSur[0].id, zona: '   ' });
  comprobar('Zona vacía = sin zona', await hasta(() => mando.ficha(zonaSur[0].id).zona === null, 2000));
  await pedir(mando.socket, 'pantalla:zona', { id: zonaSur[0].id, zona: 'Sur' });

  // =============================================================== Órdenes, agrupación y aislamiento
  console.log('\n— Órdenes y emisión agrupada —');
  if (lib.videos.length) {
    mando.socket.emit('lanzar-contenido', { tele: 'todas', accion: 'reproducir', archivo: lib.videos[0] });
    comprobar(`Orden «reproducir» a TODAS llega a las ${N}`,
      await hasta(() => teles.every((t) => t.ultimo && t.ultimo.modo === 'video' && t.ultimo.archivo === lib.videos[0]), 3000), lib.videos[0]);
  } else {
    console.log('  --   (no hay vídeos en public/videos: se omite la prueba de reproducción)');
  }
  const estadosAntes = mando.estados;
  const recibidosAntes = teles.map((t) => t.recibidos);
  for (let k = 0; k < 40; k++) mando.socket.emit('lanzar-contenido', { tele: 'todas', accion: 'volumen', valor: (k % 10) / 10 });
  await esperar(700);
  const rafagas = mando.estados - estadosAntes;
  comprobar('Emisión agrupada hacia el mando (40 cambios → pocas ráfagas)', rafagas >= 1 && rafagas <= 6, `${rafagas} mensajes «estados»`);
  comprobar('Cada tele recibe los 40 cambios de su propio estado', teles.every((t, i) => t.recibidos - recibidosAntes[i] === 40));
  comprobar('Las teles no reciben el panel (estados/lista) ni mensajes ajenos',
    teles.every((t) => t.extranos.size === 0), [...new Set(teles.flatMap((t) => [...t.extranos]))].join(',') || 'ninguno');

  // =============================================================== Heartbeat y estados de conexión
  console.log('\n— Heartbeat: online / inestable / offline —');
  const hb = teles[N - 1];
  comprobar('Con latidos regulares siguen online (sin falsos «inestable»)', teles.every((t) => mando.conexion(t.id) === 'online') && teles.every((t) => t.latidos >= 0));
  hb.latiendo = false; // el navegador "se cuelga": sigue el socket pero no hay latidos
  const t1 = Date.now();
  const inestable = await hasta(() => mando.conexion(hb.id) === 'inestable', ESPERA_ESTADO);
  comprobar('Sin latidos pero con socket → «inestable»', inestable, `${((Date.now() - t1) / 1000).toFixed(1)} s`);
  comprobar('Las demás siguen online', teles.slice(0, N - 1).every((t) => mando.conexion(t.id) === 'online'));
  hb.latiendo = true;
  const t2 = Date.now();
  comprobar('Al volver los latidos, vuelve a «online»', await hasta(() => mando.conexion(hb.id) === 'online', LATIDO_SIM_MS + 2000), `${((Date.now() - t2) / 1000).toFixed(1)} s`);

  // Caída real de una tele
  const caida = teles[N - 2];
  caida.socket.close();
  comprobar('Una pantalla que se desconecta pasa a «offline»', await hasta(() => mando.conexion(caida.id) === 'offline', 3000));
  const ficha = mando.ficha(caida.id);
  comprobar('Se conserva su registro (nombre, zona) y su «última vez»', !!ficha.nombre && typeof ficha.ultimaVez === 'number');

  // Reconexión limpia: vuelve con el mismo ID, recupera estado y ficha
  const vuelta = crearPantalla(identidades[N - 2]);
  comprobar('Reconexión limpia: vuelve «online» y recupera su estado y ficha',
    await hasta(() => mando.conexion(caida.id) === 'online' && vuelta.ultimo && vuelta.fichas.length, 3000));
  comprobar('Reconectada recupera su volumen guardado', vuelta.ultimo && vuelta.ultimo.volumen === 0.9, `vol ${vuelta.ultimo && vuelta.ultimo.volumen}`);
  teles[N - 2] = vuelta;

  // Reconexión con el socket viejo aún "vivo" (Wi-Fi caído que el servidor aún no ha detectado)
  const gemela = crearPantalla(identidades[N - 2]);
  await hasta(() => gemela.ultimo, 2000);
  vuelta.socket.close(); // el servidor tarda en notar el corte; aquí llega al revés: primero el nuevo, luego cae el viejo
  await esperar(500);
  comprobar('Si cae el socket viejo pero ya hay uno nuevo, sigue «online»', mando.conexion(identidades[N - 2].id) === 'online');
  cerrarPantalla(vuelta);
  teles[N - 2] = gemela;

  // =============================================================== Caché offline y respaldo
  console.log('\n— Estado de caché de las teles —');
  const cabeceraPin = PIN ? { 'x-mando-pin': PIN } : {};
  const configAntes = await fetch(`${URL}/api/config`).then((r) => r.json());
  const fallbackOriginal = configAntes.fallback;
  comprobar('GET /api/config devuelve { fallback }', 'fallback' in configAntes, JSON.stringify(configAntes));
  comprobar('El mando recibe la config al autenticarse (config:estado)', await hasta(() => mando.config, 2000)
    && JSON.stringify(mando.config.fallback) === JSON.stringify(fallbackOriginal));
  comprobar('Una tele que aún no informó aparece con cache = null', teles.every((t) => mando.ficha(t.id).cache === null));

  const listasAntes = mando.listas;
  teles.forEach((t, i) => t.informarCache({ estado: 'descargando', hechos: i % 5, total: 12, actual: 'a/b.mp4', manifiesto: 'abc123', bytes: 1000 * i, backend: 'indexeddb' }));
  comprobar('El mando ve «descargando X/Y» de cada tele en pantallas:lista',
    await hasta(() => teles.every((t, i) => { const c = mando.ficha(t.id).cache; return c && c.estado === 'descargando' && c.hechos === i % 5 && c.total === 12 && c.actual === 'a/b.mp4'; }), 3000));
  await esperar(300);
  comprobar(`Los ${N} informes se agrupan en pocas ráfagas de pantallas:lista`, mando.listas - listasAntes <= 6, `${mando.listas - listasAntes} mensajes`);

  teles[0].informarCache({ estado: 'sincronizada', hechos: 12, total: 12, manifiesto: 'abc123', bytes: 5e6, backend: 'cache-api' });
  teles[1].informarCache({ estado: 'error', hechos: 3, total: 12, error: 'x'.repeat(500), backend: 'indexeddb' });
  comprobar('Estado «sincronizada» reflejado en el mando', await hasta(() => { const c = mando.ficha(teles[0].id).cache; return c && c.estado === 'sincronizada' && c.hechos === 12 && c.backend === 'cache-api'; }, 2000));
  comprobar('Estado «error» reflejado y con el texto acotado a 200', await hasta(() => { const c = mando.ficha(teles[1].id).cache; return c && c.estado === 'error' && c.error.length === 200; }, 2000));
  teles[2].informarCache({ estado: 'hackeado', hechos: -5, total: 'mucho', actual: 'x\u0000y' });
  comprobar('Un informe corrupto se sanea (estado → error, números ≥ 0, sin control)', await hasta(() => {
    const c = mando.ficha(teles[2].id).cache;
    return c && c.estado === 'error' && c.hechos === 0 && c.total === 0 && c.actual === 'xy';
  }, 2000));
  const cacheTele3 = JSON.stringify(mando.ficha(teles[3].id).cache);
  mando.socket.emit('pantalla:cache', { estado: 'sincronizada', hechos: 1, total: 1 }); // un mando no puede informar
  await esperar(400);
  comprobar('Un informe de caché enviado por un mando se ignora', JSON.stringify(mando.ficha(teles[3].id).cache) === cacheTele3
    && mando.lista.every((x) => !x.cache || x.cache.total !== 1));

  // ------------------------------------------------------------- Respaldo (fallback)
  console.log('\n— Respaldo offline (fallback) —');
  const NOMBRE_PRUEBA = `__sim_respaldo_${Date.now().toString(36)}.png`;
  const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
  const form = new FormData();
  form.append('rutas', JSON.stringify([NOMBRE_PRUEBA]));
  form.append('archivos', new Blob([PNG], { type: 'image/png' }), NOMBRE_PRUEBA);
  const versionesAntes = teles.map((t) => t.versiones.length);
  const subida = await fetch(`${URL}/api/upload`, { method: 'POST', headers: cabeceraPin, body: form }).then((r) => r.json());
  archivoPrueba = (subida.subidos || [])[0] || null;
  const man1 = await fetch(`${URL}/api/manifiesto`).then((r) => r.json());
  comprobar('Subir un archivo lo añade al manifiesto', !!archivoPrueba && man1.archivos.some((a) => a.ruta === archivoPrueba && a.tipo === 'imagen' && a.size === PNG.length), archivoPrueba);
  comprobar('Todas las teles reciben «manifiesto:version» con la versión nueva',
    await hasta(() => teles.every((t, i) => t.versiones.length === versionesAntes[i] + 1 && t.versiones.at(-1) === man1.version), 3000), man1.version);

  const fijar = (datos, socket = mando.socket) => pedir(socket, 'fallback:fijar', datos);
  const rFalso = await fijar({ tipo: 'imagen', archivo: 'no-existe-nunca.png' });
  const rTipo = await fijar({ tipo: 'audio', archivo: archivoPrueba });
  const rRuta = await fijar({ tipo: 'imagen', archivo: '../../server.js' });
  comprobar('Respaldo con archivo inexistente / tipo inválido / ruta fuera de la biblioteca → rechazado', !rFalso.ok && !rTipo.ok && !rRuta.ok,
    `${rFalso.error} | ${rTipo.error} | ${rRuta.error}`);
  comprobar('Una pantalla no puede cambiar el respaldo', !(await fijar({ tipo: 'imagen', archivo: archivoPrueba }, teles[0].socket)).ok);
  if (PIN) {
    const malo = crearMando('pin-incorrecto');
    await hasta(() => malo.authError, 2000);
    comprobar('Un mando sin PIN no puede cambiar el respaldo', !(await fijar({ tipo: 'imagen', archivo: archivoPrueba }, malo.socket)).ok);
    malo.socket.close();
  }
  comprobar('Los intentos rechazados no cambian la config', JSON.stringify((await fetch(`${URL}/api/config`).then((r) => r.json())).fallback) === JSON.stringify(fallbackOriginal));

  const fbAntes = teles.map((t) => t.fallbacks.length);
  const rOk = await fijar({ tipo: 'imagen', archivo: archivoPrueba });
  comprobar('Marcar un archivo como respaldo devuelve ok', rOk.ok && rOk.fallback.archivo === archivoPrueba, JSON.stringify(rOk.fallback));
  comprobar('Las N teles reciben «config:fallback» con el archivo',
    await hasta(() => teles.every((t, i) => t.fallbacks.length === fbAntes[i] + 1 && t.fallbacks.at(-1).archivo === archivoPrueba && t.fallbacks.at(-1).tipo === 'imagen'), 3000));
  comprobar('El mando recibe «config:estado» actualizado', await hasta(() => mando.config.fallback && mando.config.fallback.archivo === archivoPrueba, 2000));
  comprobar('Queda guardado en la config persistente (GET /api/config)',
    (await fetch(`${URL}/api/config`).then((r) => r.json())).fallback.archivo === archivoPrueba);

  if (lib.videos.length) {
    const rVideo = await fijar({ tipo: 'video', archivo: lib.videos[0] });
    comprobar('Cambiar el respaldo a un vídeo: las teles reciben el nuevo archivo',
      rVideo.ok && await hasta(() => teles.every((t) => t.fallbacks.at(-1).tipo === 'video' && t.fallbacks.at(-1).archivo === lib.videos[0]), 3000), lib.videos[0]);
    const rVideoMal = await fijar({ tipo: 'imagen', archivo: lib.videos[0] });
    comprobar('Un vídeo no se puede marcar como «imagen» (el tipo debe coincidir)', !rVideoMal.ok, rVideoMal.error);
  }
  const rQuitar = await fijar({ archivo: null });
  comprobar('Quitar el respaldo (archivo null) avisa a las teles con null',
    rQuitar.ok && await hasta(() => teles.every((t) => t.fallbacks.at(-1) === null), 3000) && mando.config.fallback === null);

  await fijar({ tipo: 'imagen', archivo: archivoPrueba });
  const nueva = crearPantalla({ id: `sim-fb-${Date.now().toString(36)}`, origen: 'url' });
  idsParaLimpiar.add(nueva.id);
  comprobar('Una tele que se conecta recibe el respaldo vigente al registrarse',
    await hasta(() => nueva.fallbacks.length === 1 && nueva.fallbacks[0] && nueva.fallbacks[0].archivo === archivoPrueba, 3000));
  cerrarPantalla(nueva);
  await hasta(() => mando.conexion(nueva.id) === 'offline', 3000);
  await pedir(mando.socket, 'pantalla:olvidar', { id: nueva.id });

  // Borrar el archivo que es respaldo → el respaldo se quita solo
  const fbAntesBorrar = teles.map((t) => t.fallbacks.length);
  const verAntesBorrar = teles.map((t) => t.versiones.length);
  const [carpeta] = ['fondos'];
  const rBorrar = await fetch(`${URL}/api/media/${carpeta}/${archivoPrueba.split('/').map(encodeURIComponent).join('/')}`, { method: 'DELETE', headers: cabeceraPin });
  comprobar('Borrar el archivo de respaldo de la biblioteca', rBorrar.ok);
  comprobar('Al borrarlo, el respaldo se quita (config y teles reciben null)',
    await hasta(() => mando.config.fallback === null && teles.every((t, i) => t.fallbacks.length === fbAntesBorrar[i] + 1 && t.fallbacks.at(-1) === null), 3000)
    && (await fetch(`${URL}/api/config`).then((r) => r.json())).fallback === null);
  comprobar('Al borrar, las teles reciben otro «manifiesto:version»', await hasta(() => teles.every((t, i) => t.versiones.length === verAntesBorrar[i] + 1), 3000));
  const man2 = await fetch(`${URL}/api/manifiesto`).then((r) => r.json());
  comprobar('El manifiesto ya no incluye el archivo borrado', !man2.archivos.some((a) => a.ruta === archivoPrueba) && man2.version !== man1.version);
  archivoPrueba = null;
  if (fallbackOriginal) await fijar(fallbackOriginal); // restaura la config que había antes del test

  // ------------------------------------------------------------- Lógica de sincronización (código real del cliente)
  console.log('\n— Sincronización de la caché (sincronizacion.js real, almacén en memoria) —');
  const manBase = await fetch(`${URL}/api/manifiesto`).then((r) => r.json());
  if (manBase.archivos.length >= 2) {
    const masGrande = [...manBase.archivos].sort((a, b) => b.size - a.size)[0];
    const sim = crearSincronizador(() => masGrande.url);
    const { Sync, memoria, registro } = sim;
    memoria.set('/videos/__ya-no-existe.mp4', { blob: new Blob(['x']), meta: { key: '/videos/__ya-no-existe.mp4', size: 1, mtime: 1 } });
    const hastaSincronizada = (desde, ms = 20000) => hasta(() => registro.estados.slice(desde).some((e) => e.estado === 'sincronizada'), ms);

    Sync.solicitar(0);
    comprobar('Primera sincronización termina en «sincronizada»', await hastaSincronizada(0));
    const urls = manBase.archivos.map((a) => a.url).sort();
    comprobar(`La caché contiene exactamente los ${urls.length} archivos del manifiesto (borró el obsoleto)`,
      JSON.stringify([...memoria.keys()].sort()) === JSON.stringify(urls));
    comprobar('Los archivos guardados tienen el tamaño del manifiesto',
      manBase.archivos.every((a) => memoria.get(a.url).blob.size === a.size && memoria.get(a.url).meta.mtime === a.mtime));
    comprobar('Se descarga de uno en uno (nunca dos a la vez)', registro.maxSimultaneas === 1, `máx ${registro.maxSimultaneas}`);
    comprobar('El archivo de respaldo se descarga el primero (aunque sea el más grande)', registro.descargas[0] === masGrande.url, registro.descargas[0]);
    const progreso = registro.estados.filter((e) => e.estado === 'descargando');
    comprobar('Informa «descargando X/Y» con X creciente hasta Y',
      progreso.length >= 1 && progreso.every((e) => e.total === urls.length) && registro.estados.at(-1).hechos === urls.length && registro.estados.at(-1).error === null,
      `${progreso.length} informes · último ${registro.estados.at(-1).hechos}/${registro.estados.at(-1).total}`);
    comprobar('El estado lleva la versión del manifiesto sincronizado', Sync.estado.manifiesto === manBase.version);

    // Sin cambios: otra pasada no descarga nada
    let desde = registro.estados.length;
    const descargasAntes = registro.descargas.length;
    Sync.solicitar(0);
    await hastaSincronizada(desde);
    comprobar('Con la caché al día no se vuelve a descargar nada', registro.descargas.length === descargasAntes);

    // Archivo modificado en el servidor (cambia mtime) → se vuelve a bajar solo ese
    const victima = manBase.archivos[0];
    memoria.get(victima.url).meta.mtime -= 1;
    desde = registro.estados.length;
    Sync.solicitar(0);
    await hastaSincronizada(desde);
    comprobar('Un archivo modificado (mtime distinto) se vuelve a descargar, solo ese',
      registro.descargas.length === descargasAntes + 1 && registro.descargas.at(-1) === victima.url && memoria.get(victima.url).meta.mtime === victima.mtime);

    // Archivo nuevo en el servidor
    const form2 = new FormData();
    const nombre2 = `__sim_sync_${Date.now().toString(36)}.png`;
    form2.append('rutas', JSON.stringify([nombre2]));
    form2.append('archivos', new Blob([PNG], { type: 'image/png' }), nombre2);
    const sub2 = await fetch(`${URL}/api/upload`, { method: 'POST', headers: cabeceraPin, body: form2 }).then((r) => r.json());
    archivoPrueba = sub2.subidos[0];
    const urlNueva = `/fondos/${archivoPrueba.split('/').map(encodeURIComponent).join('/')}`;
    desde = registro.estados.length;
    Sync.solicitar(0);
    await hastaSincronizada(desde);
    comprobar('Un archivo nuevo en el servidor se descarga a la caché', memoria.has(urlNueva) && memoria.get(urlNueva).blob.size === PNG.length);
    comprobar('Durante esa pasada se informó «descargando N-1/N»',
      registro.estados.slice(desde).some((e) => e.estado === 'descargando' && e.hechos === urls.length && e.total === urls.length + 1));

    // Error de descarga → estado «error» y recuperación
    memoria.delete(urlNueva);
    registro.fallar = true;
    desde = registro.estados.length;
    Sync.solicitar(0);
    comprobar('Si falla la descarga, el estado pasa a «error» con el motivo',
      await hasta(() => registro.estados.slice(desde).some((e) => e.estado === 'error' && /HTTP 500/.test(e.error)), 8000));
    registro.fallar = false;
    desde = registro.estados.length;
    Sync.solicitar(0);
    comprobar('Al volver la red se recupera sola («sincronizada» otra vez)', await hastaSincronizada(desde) && memoria.has(urlNueva));

    // Borrado en el servidor → se elimina de la caché
    await fetch(`${URL}/api/media/fondos/${archivoPrueba.split('/').map(encodeURIComponent).join('/')}`, { method: 'DELETE', headers: cabeceraPin });
    archivoPrueba = null;
    desde = registro.estados.length;
    Sync.solicitar(0);
    await hastaSincronizada(desde);
    comprobar('Un archivo borrado del servidor se elimina de la caché local', !memoria.has(urlNueva) && memoria.size === urls.length);
  } else {
    console.log('  --   (hacen falta al menos 2 archivos en la biblioteca: se omiten las pruebas de sincronización)');
  }

  // =============================================================== Playlists
  console.log('\n— Playlists: estructura, validación y persistencia —');
  const CODIGO_PL = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'pantalla', 'playlist.js'), 'utf8');
  const ctxPl = vm.createContext({ setTimeout, clearTimeout, setInterval, clearInterval, Date, Math, Promise, Error, console });
  vm.runInContext(`${CODIGO_PL}\nglobalThis.__Pl = Playlist;`, ctxPl);
  const PL = ctxPl.__Pl;
  const cabJson = { 'Content-Type': 'application/json', ...cabeceraPin };
  const api = (metodo, ruta, cuerpo) => fetch(`${URL}${ruta}`, { method: metodo, headers: cabJson, body: cuerpo === undefined ? undefined : JSON.stringify(cuerpo) });
  const DIR_DATOS = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, '..', 'data');
  const playlistsCreadas = new Set();

  const sufijo = Date.now().toString(36);
  const subirPng = async (nombre) => {
    const f = new FormData();
    f.append('rutas', JSON.stringify([nombre]));
    f.append('archivos', new Blob([PNG], { type: 'image/png' }), nombre);
    const r = await fetch(`${URL}/api/upload`, { method: 'POST', headers: cabeceraPin, body: f }).then((x) => x.json());
    extrasPrueba.push(r.subidos[0]);
    return r.subidos[0];
  };
  const imgA = await subirPng(`__sim_pl_a_${sufijo}.png`);
  const imgB = await subirPng(`__sim_pl_b_${sufijo}.png`);
  const imgC = await subirPng(`__sim_pl_c_${sufijo}.png`);
  const itemImg = (archivo, duracion) => ({ archivo, tipo: 'imagen', duracion });

  // Lógica pura del reproductor (código real de la tele)
  {
    const d = [3000, 2000, 5000];
    const c0 = PL.calcular(d, 0, true);
    const c1 = PL.calcular(d, 3500, true);
    const c2 = PL.calcular(d, 10000, true);
    const c3 = PL.calcular(d, 10000, false);
    const c4 = PL.calcular(d, 9999, false);
    const c5 = PL.calcular(d, -500, true);
    const c6 = PL.calcular(d, 20000 + 4200, true);
    comprobar('calcular(): al arrancar toca el ítem 0', c0.indice === 0 && c0.offset === 0 && c0.ciclo === 0 && c0.restante === 3000);
    comprobar('calcular(): a los 3,5 s toca el ítem 1 con 0,5 s dentro', c1.indice === 1 && c1.offset === 500 && c1.restante === 1500);
    comprobar('calcular(): con bucle da la vuelta (ciclo 1, ítem 0)', c2.indice === 0 && c2.ciclo === 1 && c2.offset === 0);
    comprobar('calcular(): sin bucle, al acabar devuelve fin', c3.fin === true && c4.indice === 2 && c4.restante === 1);
    comprobar('calcular(): antes de startAt devuelve los ms de espera', c5.espera === 500);
    comprobar('calcular(): una tele que entra tarde cae en el ítem y ciclo exactos', c6.ciclo === 2 && c6.indice === 1 && c6.offset === 1200, JSON.stringify(c6));
    comprobar('calcular(): lista vacía → fin', PL.calcular([], 100, true).fin === true);
    comprobar('claveDe(): cambia si cambia la lista o una duración', PL.claveDe({ id: 'x', bucle: true, items: [itemImg('a', 5)] }) !== PL.claveDe({ id: 'x', bucle: true, items: [itemImg('a', 6)] })
      && PL.claveDe({ id: 'x', bucle: true, items: [itemImg('a', 5)] }) === PL.claveDe({ id: 'x', bucle: true, items: [itemImg('a', 5)] }));
  }

  comprobar('El mando recibe «playlists:lista» al autenticarse', await hasta(() => Array.isArray(mando.playlists), 2000));
  const previasPl = new Set(mando.playlists.map((p) => p.id));
  const listasPlAntes = mando.listasPl;
  const rCrear = await pedir(mando.socket, 'playlist:crear', {
    nombre: '  Sim   lista  ', bucle: true,
    items: [itemImg(imgA, 2), itemImg(imgB, 3)].concat(lib.videos.length ? [{ archivo: lib.videos[0], tipo: 'video', duracion: 99 }] : [])
  });
  const plA = rCrear.playlist;
  if (plA) playlistsCreadas.add(plA.id);
  comprobar('Crear playlist: ok, id «pl-…», nombre normalizado, bucle', rCrear.ok && /^pl-[0-9a-f]{8}$/.test(plA.id) && plA.nombre === 'Sim lista' && plA.bucle === true, JSON.stringify(rCrear).slice(0, 120));
  comprobar('Los vídeos no llevan duración (duran lo que dura el archivo); las imágenes sí',
    plA.items[0].duracion === 2 && plA.items[1].duracion === 3 && (!lib.videos.length || (plA.items[2].tipo === 'video' && plA.items[2].duracion === null)));
  comprobar('El mando recibe «playlists:lista» con la nueva playlist',
    await hasta(() => mando.playlists.some((p) => p.id === plA.id && p.items.length === plA.items.length), 2000) && mando.listasPl > listasPlAntes);
  comprobar('Las teles no reciben playlists:lista (solo los mandos)', teles.every((t) => t.extranos.size === 0), [...new Set(teles.flatMap((t) => [...t.extranos]))].join(',') || 'ninguno');

  const malas = {
    'nombre vacío': { nombre: '   ', items: [] },
    'archivo inexistente': { nombre: 'x', items: [itemImg('no-existe-nunca.png', 5)] },
    'tipo inválido': { nombre: 'x', items: [{ archivo: imgA, tipo: 'audio' }] },
    'ruta fuera de la biblioteca': { nombre: 'x', items: [itemImg('../../server.js', 5)] },
    'tipo que no coincide con el archivo': { nombre: 'x', items: [{ archivo: imgA, tipo: 'video' }] },
    'duración no numérica': { nombre: 'x', items: [itemImg(imgA, 'abc')] },
    'items no es una lista': { nombre: 'x', items: 'hola' },
    'demasiados ítems': { nombre: 'x', items: Array.from({ length: 201 }, () => itemImg(imgA, 1)) }
  };
  const rechazos = [];
  for (const [motivo, datos] of Object.entries(malas)) rechazos.push([motivo, await pedir(mando.socket, 'playlist:crear', datos)]);
  comprobar('Se rechazan: nombre vacío, archivo inexistente, tipo inválido, ruta fuera, tipo cruzado, duración inválida, ítems inválidos o >200',
    rechazos.every(([, r]) => r.ok === false && r.error), rechazos.filter(([, r]) => r.ok).map(([m]) => m).join(', ') || 'todas rechazadas');
  const rClamp = await pedir(mando.socket, 'playlist:crear', { nombre: 'clamp', items: [itemImg(imgA, 0), itemImg(imgA, 99999), { archivo: imgB, tipo: 'imagen' }] });
  if (rClamp.ok) playlistsCreadas.add(rClamp.playlist.id);
  comprobar('Duración de imagen acotada a 1–3600 s (y 10 s si no se indica)',
    rClamp.ok && rClamp.playlist.items.map((i) => i.duracion).join() === '1,3600,10', rClamp.ok ? rClamp.playlist.items.map((i) => i.duracion).join() : rClamp.error);
  const rSinTipo = await pedir(mando.socket, 'playlist:crear', { nombre: 'sin tipo', items: [{ archivo: imgA }] });
  if (rSinTipo.ok) playlistsCreadas.add(rSinTipo.playlist.id);
  comprobar('Si no se indica el tipo se deduce de la extensión', rSinTipo.ok && rSinTipo.playlist.items[0].tipo === 'imagen');
  const rVacia = await pedir(mando.socket, 'playlist:crear', { nombre: 'Vacía', bucle: false });
  if (rVacia.ok) playlistsCreadas.add(rVacia.playlist.id);
  comprobar('Una playlist puede crearse vacía (sin bucle si se pide)', rVacia.ok && rVacia.playlist.items.length === 0 && rVacia.playlist.bucle === false);

  // Persistencia en data/playlists.json
  await esperar(700);
  let enDisco = null;
  try { enDisco = JSON.parse(fs.readFileSync(path.join(DIR_DATOS, 'playlists.json'), 'utf8')).playlists; } catch (e) { enDisco = null; }
  comprobar('Persistencia: data/playlists.json contiene la playlist con sus ítems y bucle',
    !!enDisco && !!enDisco[plA.id] && enDisco[plA.id].nombre === 'Sim lista' && enDisco[plA.id].items.length === plA.items.length && enDisco[plA.id].bucle === true, DIR_DATOS);

  // Editar
  const rEd = await pedir(mando.socket, 'playlist:editar', { id: plA.id, nombre: 'Sim editada', bucle: false });
  comprobar('Editar nombre y bucle sin tocar los ítems', rEd.ok && rEd.playlist.nombre === 'Sim editada' && rEd.playlist.bucle === false && rEd.playlist.items.length === plA.items.length);
  const rEd2 = await pedir(mando.socket, 'playlist:editar', { id: plA.id, bucle: true, items: [itemImg(imgA, 2), itemImg(imgB, 3)] });
  comprobar('Editar la lista de ítems la sustituye', rEd2.ok && rEd2.playlist.items.length === 2 && rEd2.playlist.bucle === true);
  const rEdMal = await pedir(mando.socket, 'playlist:editar', { id: plA.id, nombre: '' });
  const rEdNo = await pedir(mando.socket, 'playlist:editar', { id: 'pl-nonexist', nombre: 'x' });
  comprobar('Editar con nombre vacío o una playlist inexistente da error', !rEdMal.ok && !rEdNo.ok && /no existe/.test(rEdNo.error));
  comprobar('Una edición con error no cambia nada', await hasta(() => { const p = mando.playlists.find((x) => x.id === plA.id); return p && p.nombre === 'Sim editada'; }, 2000));

  // Reordenar
  const rOrd = await pedir(mando.socket, 'playlist:reordenar', { id: plA.id, orden: [1, 0] });
  comprobar('Reordenar con una permutación', rOrd.ok && rOrd.playlist.items[0].archivo === imgB && rOrd.playlist.items[1].archivo === imgA);
  const rMov = await pedir(mando.socket, 'playlist:reordenar', { id: plA.id, desde: 1, hasta: 0 });
  comprobar('Reordenar moviendo un ítem de sitio (desde → hasta)', rMov.ok && rMov.playlist.items[0].archivo === imgA && rMov.playlist.items[1].archivo === imgB);
  const malOrden = [
    await pedir(mando.socket, 'playlist:reordenar', { id: plA.id, orden: [0, 0] }),
    await pedir(mando.socket, 'playlist:reordenar', { id: plA.id, orden: [0] }),
    await pedir(mando.socket, 'playlist:reordenar', { id: plA.id, desde: 0, hasta: 7 }),
    await pedir(mando.socket, 'playlist:reordenar', { id: 'pl-nonexist', orden: [] })
  ];
  comprobar('Órdenes de reordenación no válidas se rechazan', malOrden.every((r) => !r.ok));
  comprobar('El mando ve el orden actualizado', await hasta(() => { const p = mando.playlists.find((x) => x.id === plA.id); return p && p.items[0].archivo === imgA; }, 2000));

  // Endpoints HTTP
  console.log('\n— Playlists: endpoints HTTP —');
  if (PIN) {
    const sinPinHttp = await fetch(`${URL}/api/playlists`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ nombre: 'x' }) });
    const sinPinDel = await fetch(`${URL}/api/playlists/${plA.id}`, { method: 'DELETE' });
    comprobar('POST/DELETE /api/playlists sin PIN → 401', sinPinHttp.status === 401 && sinPinDel.status === 401);
  }
  const lh = await fetch(`${URL}/api/playlists`).then((r) => r.json());
  comprobar('GET /api/playlists lista las playlists', Array.isArray(lh) && lh.some((p) => p.id === plA.id));
  const hc = await api('POST', '/api/playlists', { nombre: 'Por HTTP', bucle: false, items: [itemImg(imgA, 4)] });
  const hcj = await hc.json();
  if (hcj.ok) playlistsCreadas.add(hcj.playlist.id);
  comprobar('POST /api/playlists crea (201)', hc.status === 201 && hcj.playlist.nombre === 'Por HTTP');
  comprobar('…y los mandos reciben playlists:lista', await hasta(() => mando.playlists.some((p) => p.id === hcj.playlist.id), 2000));
  const hp = await api('PUT', `/api/playlists/${hcj.playlist.id}`, { nombre: 'Por HTTP 2', items: [itemImg(imgA, 4), itemImg(imgB, 6)] });
  const hpj = await hp.json();
  comprobar('PUT /api/playlists/:id edita', hp.status === 200 && hpj.playlist.nombre === 'Por HTTP 2' && hpj.playlist.items.length === 2);
  const hr = await api('POST', `/api/playlists/${hcj.playlist.id}/reordenar`, { desde: 0, hasta: 1 });
  const hrj = await hr.json();
  comprobar('POST /api/playlists/:id/reordenar reordena', hr.status === 200 && hrj.playlist.items[0].archivo === imgB);
  const hmal = await api('POST', '/api/playlists', { nombre: '', items: [] });
  const hno = await api('PUT', '/api/playlists/pl-noexiste', { nombre: 'x' });
  comprobar('Datos no válidos → 400 · playlist inexistente → 404', hmal.status === 400 && hno.status === 404);
  const hd = await api('DELETE', `/api/playlists/${hcj.playlist.id}`);
  const hd2 = await api('DELETE', `/api/playlists/${hcj.playlist.id}`);
  playlistsCreadas.delete(hcj.playlist.id);
  comprobar('DELETE /api/playlists/:id borra (y otra vez → 404)', hd.status === 200 && hd2.status === 404
    && await hasta(() => !mando.playlists.some((p) => p.id === hcj.playlist.id), 2000));
  const bruto = await fetch(`${URL}/api/playlists/__proto__`, { method: 'DELETE', headers: cabeceraPin });
  comprobar('Un id raro («__proto__») no rompe nada (404)', bruto.status === 404);

  if (PIN) {
    const malo = crearMando('pin-incorrecto');
    await hasta(() => malo.authError, 2000);
    const r = await pedir(malo.socket, 'playlist:crear', { nombre: 'Hack', items: [] });
    comprobar('Un mando con PIN incorrecto no puede crear playlists por socket', !r.ok);
    malo.socket.close();
  }
  const rTele = await pedir(teles[0].socket, 'playlist:crear', { nombre: 'Hack tele', items: [] });
  const rTele2 = await pedir(teles[0].socket, 'playlist:borrar', { id: plA.id });
  comprobar('Una pantalla no puede crear ni borrar playlists', !rTele.ok && !rTele2.ok && mando.playlists.some((p) => p.id === plA.id));

  // ------------------------------------------------------------- Reproducción sincronizada
  console.log('\n— Playlists: reproducción sincronizada —');
  const plVivo = mando.playlists.find((p) => p.id === plA.id); // versión actual (tras editar y reordenar)
  const norte = zonaNorte;
  const noNorte = teles.filter((t) => !norte.includes(t));
  const recibidosPl = teles.map((t) => t.recibidos);
  const startAt = Date.now() + 1200;
  const rL = await pedir(mando.socket, 'lanzar-contenido', { tele: 'zona:Norte', accion: 'playlist', playlist: plA.id, startAt });
  comprobar('Lanzar a «zona:Norte» responde ok con 4 pantallas y la hora de arranque', rL.ok && rL.pantallas === 4 && rL.startAt === startAt, JSON.stringify(rL));
  comprobar('Las 4 teles de la zona reciben modo «playlist» con la misma startAt y la lista completa',
    await hasta(() => norte.every((t) => t.ultimo.modo === 'playlist' && t.ultimo.playlist && t.ultimo.playlist.startAt === startAt), 2000)
    && norte.every((t) => JSON.stringify(t.ultimo.playlist.items) === JSON.stringify(plVivo.items) && t.ultimo.playlist.id === plA.id && t.ultimo.playlist.bucle === true));
  comprobar('Las demás teles no reciben nada', noNorte.every((t) => t.recibidos === recibidosPl[teles.indexOf(t)]));

  // Todas las teles calculan el mismo ítem en el mismo instante usando su reloj sincronizado con el servidor
  await Promise.all(teles.map(medirReloj));
  const durs = plVivo.items.map((i) => (i.duracion || 0) * 1000);
  comprobar('La playlist de prueba solo tiene imágenes (duraciones conocidas)', durs.length === 2 && durs.every((x) => x > 0));
  {
    await esperar(Math.max(0, startAt + 700 - Date.now())); // mitad del ítem 0: lejos de cualquier frontera
    const muestras = norte.map((t) => PL.calcular(durs, Date.now() + t.offset - startAt, true));
    comprobar('Las 4 teles calculan el mismo ítem, ciclo y offset (±50 ms) a la vez',
      muestras.every((m) => m.indice === muestras[0].indice && m.ciclo === muestras[0].ciclo && Math.abs(m.offset - muestras[0].offset) < 50),
      muestras.map((m) => `${m.indice}@${Math.round(m.offset)}`).join(' '));
    comprobar('A los 0,7 s de arrancar toca el ítem 0 (de la lista editada y reordenada)', muestras[0].indice === 0 && muestras[0].offset > 500 && muestras[0].offset < 1200);
  }

  // Una tele que se reconecta retoma la misma playlist y hora de arranque
  const reco = norte[1];
  cerrarPantalla(reco);
  await hasta(() => mando.conexion(reco.id) === 'offline', 3000);
  const reco2 = crearPantalla(identidades[teles.indexOf(reco)]);
  comprobar('Reconexión: la tele recibe la misma playlist y startAt (se coloca sola en el ítem que toca)',
    await hasta(() => reco2.ultimo && reco2.ultimo.modo === 'playlist' && reco2.ultimo.playlist.startAt === startAt, 3000));
  teles[teles.indexOf(reco)] = reco2;
  norte[1] = reco2;

  // Informe del ítem que suena
  const informar = (t, d) => t.socket.emit('pantalla:playlist', d);
  informar(norte[0], { startAt, indice: 1, ciclo: 0 });
  comprobar('El mando ve qué playlist e ítem suena en esa pantalla (estados[id].playlist)',
    await hasta(() => { const p = mando.ultimosEstados[norte[0].id].playlist; return p && p.id === plA.id && p.indice === 1 && p.archivo === imgB && p.tipo === 'imagen' && p.total === 2 && p.nombre === 'Sim editada'; }, 2000),
    JSON.stringify(mando.ultimosEstados[norte[0].id].playlist));
  comprobar('Una pantalla que aún no informó aparece con indice null', mando.ultimosEstados[norte[2].id].playlist && mando.ultimosEstados[norte[2].id].playlist.indice === null);
  informar(norte[0], { startAt: startAt - 1, indice: 0, ciclo: 0 });   // lanzamiento anterior
  informar(norte[0], { startAt, indice: 99, ciclo: 0 });               // fuera de rango
  informar(norte[0], { startAt, indice: 'x', ciclo: 0 });
  mando.socket.emit('pantalla:playlist', { startAt, indice: 0, ciclo: 0 }); // un mando no puede informar
  await esperar(400);
  comprobar('Informes obsoletos, fuera de rango o enviados por un mando se ignoran', mando.ultimosEstados[norte[0].id].playlist.indice === 1);
  informar(norte[0], { startAt, indice: 0, ciclo: 3 });
  comprobar('El informe incluye el ciclo (vueltas del bucle)', await hasta(() => mando.ultimosEstados[norte[0].id].playlist.ciclo === 3 && mando.ultimosEstados[norte[0].id].playlist.indice === 0, 2000));

  // Pausa y reanudación
  mando.socket.emit('lanzar-contenido', { tele: 'zona:Norte', accion: 'pausar' });
  comprobar('Pausar: las 4 pasan a pausado con la posición congelada',
    await hasta(() => norte.every((t) => t.ultimo.pausado === true && t.ultimo.segundoPausado > 0), 2000),
    norte.map((t) => `${t.ultimo.modo}/${t.ultimo.pausado}/${t.ultimo.segundoPausado}`).join(' '));
  const segPausa = norte[0].ultimo.segundoPausado;
  mando.socket.emit('lanzar-contenido', { tele: 'zona:Norte', accion: 'reanudar' });
  await hasta(() => norte.every((t) => t.ultimo.pausado === false), 2000);
  const nuevoInicio = norte[0].ultimo.playlist.startAt;
  comprobar('Reanudar: nueva startAt (igual en las 4) que conserva la posición donde se paró',
    norte.every((t) => t.ultimo.playlist.startAt === nuevoInicio) && Math.abs((Date.now() - nuevoInicio) / 1000 - segPausa) < 1.5, `pausa ${segPausa.toFixed(2)} s`);

  // startAt: valores fuera de rango o inválidos → arranque por defecto
  const t7 = teles[7];
  const fallosStart = [];
  for (const [motivo, valor] of [['futuro lejano', Date.now() + 3600e3], ['pasado remoto', Date.now() - 3 * 86400e3], ['texto', 'ya'], ['ausente', undefined]]) {
    const r = await pedir(mando.socket, 'lanzar-contenido', { tele: t7.id, accion: 'playlist', playlist: plA.id, startAt: valor });
    const dif = r.startAt - Date.now();
    if (!(r.ok && dif > 700 && dif < 2500)) fallosStart.push(`${motivo}: ${JSON.stringify(r)}`);
  }
  comprobar('startAt inválido o fuera de rango → arranca en ~1,5 s', fallosStart.length === 0, fallosStart.join(' | '));
  const rPasado = await pedir(mando.socket, 'lanzar-contenido', { tele: t7.id, accion: 'playlist', playlist: plA.id, startAt: Date.now() - 5000 });
  comprobar('Un startAt pasado (hasta 24 h) se respeta: la tele entra directamente en medio', rPasado.ok && Date.now() - rPasado.startAt >= 5000);

  // Errores al lanzar
  const eNoExiste = await pedir(mando.socket, 'lanzar-contenido', { tele: 'todas', accion: 'playlist', playlist: 'pl-noexiste' });
  const eVacia = await pedir(mando.socket, 'lanzar-contenido', { tele: 'todas', accion: 'playlist', playlist: rVacia.playlist.id });
  const eDestino = await pedir(mando.socket, 'lanzar-contenido', { tele: 'zona:Nadie', accion: 'playlist', playlist: plA.id });
  comprobar('Lanzar una playlist inexistente, vacía o a un destino sin pantallas devuelve error',
    !eNoExiste.ok && !eVacia.ok && !eDestino.ok, `${eNoExiste.error} | ${eVacia.error} | ${eDestino.error}`);
  if (PIN) {
    const malo = crearMando('pin-incorrecto');
    await hasta(() => malo.authError, 2000);
    const antes = teles.map((t) => t.recibidos);
    const r = await pedir(malo.socket, 'lanzar-contenido', { tele: 'todas', accion: 'playlist', playlist: plA.id });
    await esperar(300);
    comprobar('Un mando sin PIN no puede lanzar playlists', !r.ok && teles.every((t, i) => t.recibidos === antes[i]));
    malo.socket.close();
  }

  // Fin de playlist sin bucle
  const rFin = await pedir(mando.socket, 'playlist:crear', { nombre: 'Corta sin bucle', bucle: false, items: [itemImg(imgA, 1)] });
  playlistsCreadas.add(rFin.playlist.id);
  const sFin = Date.now() + 300;
  await pedir(mando.socket, 'lanzar-contenido', { tele: t7.id, accion: 'playlist', playlist: rFin.playlist.id, startAt: sFin });
  await hasta(() => t7.ultimo.playlist && t7.ultimo.playlist.startAt === sFin, 2000);
  t7.socket.emit('playlist:terminada', { startAt: sFin - 1 }); // de un lanzamiento anterior
  await esperar(300);
  comprobar('«playlist:terminada» de otro lanzamiento se ignora', t7.ultimo.modo === 'playlist');
  mando.socket.emit('playlist:terminada', { startAt: sFin });
  await esperar(300);
  comprobar('«playlist:terminada» enviado por un mando se ignora', t7.ultimo.modo === 'playlist');
  t7.socket.emit('playlist:terminada', { startAt: sFin });
  comprobar('Una playlist sin bucle que termina devuelve la pantalla a reposo',
    await hasta(() => t7.ultimo.modo === 'reposo' && t7.ultimo.playlist === null, 2000)
    && await hasta(() => mando.ultimosEstados[t7.id].modo === 'reposo' && mando.ultimosEstados[t7.id].playlist === null, 2000));
  await pedir(mando.socket, 'lanzar-contenido', { tele: t7.id, accion: 'playlist', playlist: plA.id });
  await hasta(() => t7.ultimo.modo === 'playlist', 2000);
  const sBucle = t7.ultimo.playlist.startAt;
  t7.socket.emit('playlist:terminada', { startAt: sBucle });
  await esperar(300);
  comprobar('Una playlist con bucle no se da por terminada nunca', t7.ultimo.modo === 'playlist');

  // Otra orden de reproducción sustituye a la playlist
  await pedir(mando.socket, 'lanzar-contenido', { tele: t7.id, accion: 'reposo' });
  comprobar('«Reposo» detiene la playlist (modo reposo, sin playlist)', await hasta(() => t7.ultimo.modo === 'reposo' && t7.ultimo.playlist === null, 2000));
  await pedir(mando.socket, 'lanzar-contenido', { tele: t7.id, accion: 'playlist', playlist: plA.id });
  await hasta(() => t7.ultimo.modo === 'playlist', 2000);
  await pedir(mando.socket, 'lanzar-contenido', { tele: t7.id, accion: 'espera', tipo: 'imagen', archivo: imgC });
  comprobar('Fijar una espera activa también detiene la playlist', await hasta(() => t7.ultimo.modo === 'reposo' && t7.ultimo.playlist === null && t7.ultimo.espera && t7.ultimo.espera.archivo === imgC, 2000));
  await pedir(mando.socket, 'lanzar-contenido', { tele: t7.id, accion: 'quitar-fondo' });
  if (lib.videos.length) {
    await pedir(mando.socket, 'lanzar-contenido', { tele: t7.id, accion: 'playlist', playlist: plA.id });
    await hasta(() => t7.ultimo.modo === 'playlist', 2000);
    mando.socket.emit('lanzar-contenido', { tele: t7.id, accion: 'reproducir', archivo: lib.videos[0] });
    comprobar('Reproducir un vídeo suelto sustituye a la playlist', await hasta(() => t7.ultimo.modo === 'video' && t7.ultimo.playlist === null, 2000));
  }

  // Archivo borrado de la biblioteca → se quita de las playlists y se detienen las pantallas que lo usaban
  const rC = await pedir(mando.socket, 'playlist:crear', { nombre: 'Con C', bucle: true, items: [itemImg(imgC, 5), itemImg(imgA, 5)] });
  playlistsCreadas.add(rC.playlist.id);
  await pedir(mando.socket, 'lanzar-contenido', { tele: t7.id, accion: 'playlist', playlist: rC.playlist.id });
  await hasta(() => t7.ultimo.modo === 'playlist', 2000);
  const delC = await fetch(`${URL}/api/media/fondos/${imgC.split('/').map(encodeURIComponent).join('/')}`, { method: 'DELETE', headers: cabeceraPin });
  extrasPrueba.splice(extrasPrueba.indexOf(imgC), 1);
  comprobar('Borrar un archivo de la biblioteca lo quita de las playlists que lo usan (y avisa a los mandos)',
    delC.ok && await hasta(() => { const p = mando.playlists.find((x) => x.id === rC.playlist.id); return p && p.items.length === 1 && p.items[0].archivo === imgA; }, 2000));
  comprobar('…y las pantallas que reproducían esa playlist vuelven a reposo', await hasta(() => t7.ultimo.modo === 'reposo' && t7.ultimo.playlist === null, 2000));
  const listaFinal = await fetch(`${URL}/api/playlists`).then((r) => r.json());
  comprobar('Las demás playlists no se tocan', listaFinal.find((p) => p.id === plA.id).items.length === 2);

  // Borrar una playlist en reproducción
  await pedir(mando.socket, 'lanzar-contenido', { tele: 'zona:Norte', accion: 'playlist', playlist: plA.id });
  await hasta(() => norte.every((t) => t.ultimo.modo === 'playlist'), 2000);
  const rDel = await pedir(mando.socket, 'playlist:borrar', { id: plA.id });
  playlistsCreadas.delete(plA.id);
  comprobar('Borrar una playlist en reproducción: ok y desaparece de la lista de los mandos',
    rDel.ok && await hasta(() => !mando.playlists.some((p) => p.id === plA.id), 2000));
  comprobar('…y las 4 pantallas que la reproducían vuelven a reposo', await hasta(() => norte.every((t) => t.ultimo.modo === 'reposo' && t.ultimo.playlist === null), 2000));
  await esperar(700);
  const enDisco2 = JSON.parse(fs.readFileSync(path.join(DIR_DATOS, 'playlists.json'), 'utf8')).playlists;
  comprobar('Persistencia tras borrar', !enDisco2[plA.id]);
  comprobar('Las teles siguen sin recibir mensajes ajenos', teles.every((t) => t.extranos.size === 0), [...new Set(teles.flatMap((t) => [...t.extranos]))].join(',') || 'ninguno');
  comprobar('Las playlists previas al test no se han tocado', [...previasPl].every((id) => mando.playlists.some((p) => p.id === id)));
  for (const id of playlistsCreadas) await pedir(mando.socket, 'playlist:borrar', { id });
  playlistsCreadas.clear();

  // =============================================================== Olvidar
  console.log('\n— Olvidar pantallas —');
  const rOnline = await pedir(mando.socket, 'pantalla:olvidar', { id: teles[0].id });
  comprobar('No se puede olvidar una pantalla conectada', !rOnline.ok && !!mando.ficha(teles[0].id), rOnline.error);

  // Limpieza: se cierran todas y se olvidan (también prueba «olvidar» con offline)
  teles.forEach(cerrarPantalla);
  await hasta(() => teles.every((t) => mando.conexion(t.id) === 'offline'), 4000);
  let olvidadas = 0;
  for (const t of teles) {
    const r = await pedir(mando.socket, 'pantalla:olvidar', { id: t.id });
    if (r.ok) olvidadas++;
  }
  comprobar(`Las ${N} pantallas offline se pueden olvidar`, olvidadas === N, `${olvidadas}/${N}`);
  comprobar('Desaparecen del registro que ve el mando', await hasta(() => teles.every((t) => !mando.ficha(t.id)), 2000));
  comprobar('Las pantallas previas al test no se han tocado', [...previas].every((id) => !!mando.ficha(id)));
  mando.socket.close();

  await borrarArchivoPrueba();
  const fallos = resultados.filter((r) => !r).length;
  console.log(`\n${resultados.length - fallos}/${resultados.length} comprobaciones correctas`);
  process.exit(fallos ? 1 : 0);
}

main().catch(async (err) => {
  console.error('Error en el simulador:', err);
  await borrarArchivoPrueba();
  process.exit(2);
});
