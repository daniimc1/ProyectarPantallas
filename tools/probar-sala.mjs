// Prueba de regresión del bloque 1 (Worker + sala Durable Object) contra `wrangler dev`.
//
// Requisitos: R2 local con los datos de tools/fixtures (manifest-prueba.json y media/*), y el servidor arrancado con
//   npx wrangler dev --var MANDO_PIN:1234 --var LATIDO_INESTABLE_MS:1500 --var LATIDO_BARRIDO_MS:200
// Uso: node tools/probar-sala.mjs            (URL=http://localhost:8787  PIN=1234)
//      node tools/probar-sala.mjs persistencia <grupo>   (tras reiniciar wrangler: comprueba lo guardado)
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { LIBRES_SALA, LIBRES_IP, trasFallo, segundosRestantes } from '../worker/src/bloqueo-pin.mjs';

const URL_BASE = process.env.URL || 'http://localhost:8787';
const WS_BASE = URL_BASE.replace(/^http/, 'ws');
const PIN = process.env.PIN || '1234';
const espera = (ms) => new Promise((r) => setTimeout(r, ms));

let fallos = 0;
let pasos = 0;
function ok(cond, texto, extra) {
  pasos++;
  if (cond) console.log(`  ✔ ${texto}`);
  else { fallos++; console.log(`  ✘ ${texto}`, extra !== undefined ? JSON.stringify(extra).slice(0, 300) : ''); }
}

class Cliente {
  // `ip` simula otro cliente: wrangler dev respeta CF-Connecting-IP (en producción la pone Cloudflare)
  constructor(grupo, rol, ip) {
    this.mensajes = [];
    this.esperas = [];
    this.rid = 0;
    this.ws = new WebSocket(`${WS_BASE}/ws?grupo=${grupo}&rol=${rol}`, ip ? { headers: { 'CF-Connecting-IP': ip } } : undefined);
    this.ws.addEventListener('message', (ev) => {
      const m = JSON.parse(ev.data);
      this.mensajes.push(m);
      this.esperas = this.esperas.filter((w) => (w.pred(m) ? (w.ok(m), false) : true));
    });
    this.abierto = new Promise((ok, ko) => {
      this.ws.addEventListener('open', ok, { once: true });
      this.ws.addEventListener('error', () => ko(new Error('WebSocket error')), { once: true });
    });
  }
  enviar(m) { this.ws.send(typeof m === 'string' ? m : JSON.stringify(m)); }
  // Espera un mensaje que cumpla `pred` (también entre los ya recibidos desde `desde`)
  esperar(pred, ms = 3000, desde = 0) {
    const previo = this.mensajes.slice(desde).find(pred);
    if (previo) return Promise.resolve(previo);
    return new Promise((ok, ko) => {
      const w = { pred, ok: (m) => { clearTimeout(t); ok(m); } };
      const t = setTimeout(() => { this.esperas = this.esperas.filter((x) => x !== w); ko(new Error('timeout')); }, ms);
      this.esperas.push(w);
    });
  }
  siguiente(pred, ms) { return this.esperar(pred, ms, this.mensajes.length); }
  async pedir(m, ms = 3000) {
    const rid = ++this.rid;
    const p = this.siguiente((x) => x.t === 'res' && x.rid === rid, ms);
    this.enviar({ ...m, rid });
    return p;
  }
  cerrar() { this.ws.close(1000); }
}

const tipo = (t) => (m) => m.t === t;
const nada = (c, pred, ms = 600) => c.siguiente(pred, ms).then(() => false, () => true);

async function mando(grupo) {
  const m = new Cliente(grupo, 'mando');
  await m.abierto;
  await m.esperar(tipo('bienvenida'));
  const r = await m.pedir({ t: 'auth', pin: PIN });
  if (!r.ok) throw new Error('auth');
  await m.esperar(tipo('medios'));
  return m;
}

async function tele(grupo, id) {
  const c = new Cliente(grupo, 'pantalla');
  await c.abierto;
  c.enviar({ t: 'hola', id, origen: 'url' });
  await c.esperar(tipo('estado'));
  return c;
}

async function http() {
  console.log('HTTP');
  const salud = await fetch(`${URL_BASE}/api/salud`).then((r) => r.json());
  ok(salud.ok && Number.isFinite(salud.srv), '/api/salud responde');

  const m1 = await fetch(`${URL_BASE}/api/manifest?grupo=stand-01`).then((r) => r.json());
  const m2 = await fetch(`${URL_BASE}/api/manifest?grupo=stand-02`).then((r) => r.json());
  ok(m1.archivos.length === 2 && m2.archivos.length === 3, 'manifiesto filtrado por grupo (2 en stand-01, 3 en stand-02)', [m1.archivos.length, m2.archivos.length]);
  ok(m1.version !== m2.version, 'versión distinta por grupo');
  ok((await fetch(`${URL_BASE}/api/manifest?grupo=Stand 01!`)).status === 400, 'grupo no válido → 400');

  const r = await fetch(`${URL_BASE}/media/A1-e1.mp4`, { headers: { Range: 'bytes=0-99' } });
  const cuerpo = await r.arrayBuffer();
  ok(r.status === 206 && r.headers.get('content-range') === 'bytes 0-99/1000' && cuerpo.byteLength === 100, '/media con Range → 206 y Content-Range', [r.status, r.headers.get('content-range'), cuerpo.byteLength]);
  const suf = await fetch(`${URL_BASE}/media/A1-e1.mp4`, { headers: { Range: 'bytes=-10' } });
  ok(suf.status === 206 && suf.headers.get('content-range') === 'bytes 990-999/1000', 'Range de sufijo', suf.headers.get('content-range'));
  await suf.arrayBuffer();
  const entero = await fetch(`${URL_BASE}/media/A1-e1.mp4`);
  const etag = entero.headers.get('etag');
  ok(entero.status === 200 && entero.headers.get('accept-ranges') === 'bytes' && /immutable/.test(entero.headers.get('cache-control')) && !!etag, 'GET entero con ETag, Accept-Ranges e immutable');
  await entero.arrayBuffer();
  const cond = await fetch(`${URL_BASE}/media/A1-e1.mp4`, { headers: { 'If-None-Match': etag } });
  ok(cond.status === 304, 'If-None-Match → 304', cond.status);
  ok((await fetch(`${URL_BASE}/media/no-existe.mp4`)).status === 404, 'medio inexistente → 404');
  ok((await fetch(`${URL_BASE}/media/../manifest.json`)).status === 404, 'no se puede salir de media/');
  ok((await fetch(`${URL_BASE}/api/manifest/aviso`, { method: 'POST' })).status === 401, 'POST sin PIN → 401');
  ok((await fetch(`${URL_BASE}/ws?grupo=stand-01`)).status === 426, '/ws sin Upgrade → 426');
  const html = await fetch(`${URL_BASE}/mando.html`);
  ok(html.status === 200, 'los static assets siguen sirviendo public/');
  await html.text();
}

async function salas() {
  const G = `prueba-${Date.now().toString(36)}`;
  console.log(`Sala ${G}`);

  // --- Autenticación del mando ---
  const intruso = new Cliente(G, 'mando');
  await intruso.abierto;
  const b = await intruso.esperar(tipo('bienvenida'));
  ok(b.requierePin === true && b.grupo === G, 'bienvenida del mando indica que hace falta PIN');
  const r0 = await intruso.pedir({ t: 'orden', tele: 'todas', accion: 'reposo' });
  ok(!r0.ok && r0.error === 'No autorizado', 'orden sin autenticar rechazada');
  const r1 = await intruso.pedir({ t: 'auth', pin: '0000' });
  ok(!r1.ok, 'PIN incorrecto rechazado');
  intruso.cerrar();

  const t1 = await tele(G, 'tv01');
  const t2 = await tele(G, 'tv02');
  const otra = await tele('stand-02', `tv-otra-${Date.now().toString(36)}`);
  const m = await mando(G);
  const fichaT1 = await t1.esperar(tipo('ficha'));
  ok(fichaT1.nombre === 'TV 1' && fichaT1.grupo === G, 'alta automática con nombre por defecto', fichaT1);
  ok((await t1.esperar(tipo('manifest'))).version, 'la tele recibe la versión del manifiesto al conectar');
  const medios = await m.esperar(tipo('medios'));
  ok(medios.archivos.length === 2, 'el mando recibe la biblioteca del stand (2 archivos)', medios.archivos.length);
  const teles = await m.esperar((x) => x.t === 'teles' && x.teles.length === 2);
  ok(teles.teles.every((t) => t.conexion === 'online'), 'las dos teles aparecen online');

  // --- Reloj y ping ---
  const antes = Date.now();
  const rel = await (async () => { const p = t1.siguiente(tipo('tiempo')); t1.enviar({ t: 'tiempo', rid: 7 }); return p; })();
  ok(rel.rid === 7 && Math.abs(rel.srv - antes) < 5000, 'tiempo devuelve la hora del servidor con su rid');
  const pong = t1.siguiente(tipo('pong'));
  t1.enviar('{"t":"ping"}');
  ok(!!(await pong.catch(() => null)), 'ping → pong (auto-respuesta, sin despertar la sala)');

  // --- Órdenes ---
  const e1 = t1.siguiente((x) => x.t === 'estado' && x.estado.modo === 'video');
  const e2 = t2.siguiente((x) => x.t === 'estado' && x.estado.modo === 'video');
  const rr = await m.pedir({ t: 'orden', tele: 'todas', accion: 'reproducir', archivo: 'media/A1-e1.mp4' });
  ok(rr.ok && rr.pantallas === 2, 'reproducir en todas → ok (2 pantallas)', rr);
  const [s1, s2] = await Promise.all([e1, e2]);
  ok(s1.estado.archivo === 'media/A1-e1.mp4' && s1.estado.horaInicio === s2.estado.horaInicio, 'las dos teles reciben el mismo vídeo con la misma hora de inicio');
  ok(await nada(otra, tipo('estado')), 'la tele del otro stand no recibe nada');
  const ajena = await m.pedir({ t: 'orden', tele: 'todas', accion: 'reproducir', archivo: 'media/C3-e3.mp4' });
  ok(!ajena.ok, 'no se puede lanzar un vídeo que es solo de otro stand', ajena);
  const rp = await m.pedir({ t: 'orden', tele: 'tv01', accion: 'pausar' });
  const ep = await t1.esperar((x) => x.t === 'estado' && x.estado.pausado);
  ok(rp.ok && ep.estado.pausado && ep.estado.segundoPausado >= 0, 'pausar una tele');
  await m.pedir({ t: 'orden', tele: 'tv01', accion: 'saltar', segundos: 5 });
  const es = await t1.esperar((x) => x.t === 'estado' && x.estado.segundoPausado >= 5);
  ok(es.estado.pausado, 'saltar +5 s estando en pausa');
  await m.pedir({ t: 'orden', tele: 'tv01', accion: 'reanudar' });
  ok(!!(await t1.esperar((x) => x.t === 'estado' && !x.estado.pausado && x.estado.posicion >= 5, 2000, t1.mensajes.length - 1).catch(() => null)), 'reanudar conserva la posición');
  await m.pedir({ t: 'orden', tele: ['tv01', 'tv02'], accion: 'volumen', valor: 0.4 });
  ok((await t2.esperar((x) => x.t === 'estado' && x.estado.volumen === 0.4)).estado.volumen === 0.4, 'destino como lista de ids (volumen 40 %)');

  // --- Buscar y encuadre ---
  const b1 = t1.siguiente((x) => x.t === 'estado' && x.estado.salto > 0);
  const b2 = t2.siguiente((x) => x.t === 'estado' && x.estado.salto > 0);
  const rb = await m.pedir({ t: 'orden', tele: 'todas', accion: 'buscar', segundo: 42 });
  const [k1, k2] = await Promise.all([b1, b2]);
  ok(rb.ok && k1.estado.horaInicio === k2.estado.horaInicio && Math.abs(k1.estado.posicion - 42) < 0.5, 'buscar segundo 42: las dos teles con la misma hora de inicio', [rb, k1.estado]);
  ok(!(await m.pedir({ t: 'orden', tele: 'todas', accion: 'buscar', segundo: -1 })).ok, 'buscar rechaza un segundo no válido');
  ok(k1.estado.ajuste === 'cover', 'el encuadre por defecto es llenar (cover)');
  const aj = t2.siguiente((x) => x.t === 'estado' && x.estado.ajuste === 'contain');
  ok((await m.pedir({ t: 'orden', tele: 'tv02', accion: 'ajuste', ajuste: 'contain' })).ok && !!(await aj), 'encuadre original en una tele');
  ok(!(await m.pedir({ t: 'orden', tele: 'tv02', accion: 'ajuste', ajuste: 'fill' })).ok, 'encuadre rechaza un valor desconocido');

  // --- Playlists ---
  const pc = await m.pedir({ t: 'pl-crear', nombre: 'Bucle stand', bucle: false, items: [{ archivo: 'media/A1-e1.mp4' }, { archivo: 'media/B2-e2.png', duracion: 4 }] });
  ok(pc.ok && pc.playlist.items[0].tipo === 'video' && pc.playlist.items[1].duracion === 4, 'crear playlist (tipo deducido de la extensión)', pc);
  ok(!!(await m.esperar((x) => x.t === 'playlists' && x.playlists.some((p) => p.id === pc.playlist.id))), 'los mandos reciben la lista de playlists');
  const mala = await m.pedir({ t: 'pl-crear', nombre: 'Mala', items: [{ archivo: 'media/C3-e3.mp4' }] });
  ok(!mala.ok, 'una playlist con archivos de otro stand se rechaza');
  const reo = await m.pedir({ t: 'pl-reordenar', id: pc.playlist.id, desde: 1, hasta: 0 });
  ok(reo.ok && reo.playlist.items[0].tipo === 'imagen', 'reordenar playlist');
  const pl1 = t1.siguiente((x) => x.t === 'estado' && x.estado.modo === 'playlist');
  const pl2 = t2.siguiente((x) => x.t === 'estado' && x.estado.modo === 'playlist');
  const lp = await m.pedir({ t: 'orden', tele: 'todas', accion: 'playlist', playlist: pc.playlist.id });
  const [q1, q2] = await Promise.all([pl1, pl2]);
  ok(lp.ok && q1.estado.playlist.startAt === lp.startAt && q2.estado.playlist.startAt === lp.startAt, 'playlist lanzada con el MISMO startAt en todas', [lp.startAt, q1.estado.playlist.startAt, q2.estado.playlist.startAt]);
  ok(lp.startAt - Date.now() > 500, 'startAt con margen de arranque (+1,5 s)');
  t1.enviar({ t: 'pl-progreso', startAt: lp.startAt, indice: 1, ciclo: 0 });
  const est = await m.esperar((x) => x.t === 'estados' && x.estados.tv01 && x.estados.tv01.playlist && x.estados.tv01.playlist.indice === 1);
  ok(est.estados.tv01.playlist.archivo === 'media/A1-e1.mp4', 'el mando ve el ítem que suena en cada tele');
  t1.enviar({ t: 'pl-progreso', startAt: 123, indice: 0, ciclo: 0 });
  ok(await nada(m, (x) => x.t === 'estados' && x.estados.tv01.playlist && x.estados.tv01.playlist.indice === 0), 'progreso de un startAt viejo ignorado');
  t2.enviar({ t: 'pl-fin', startAt: lp.startAt });
  ok((await t2.esperar((x) => x.t === 'estado' && x.estado.modo === 'reposo', 2000, t2.mensajes.length - 1)).estado.playlist === null, 'playlist sin bucle terminada → reposo');

  // --- Respaldo, identificar, renombrar, caché ---
  const fb = await m.pedir({ t: 'fallback', tipo: 'imagen', archivo: 'media/B2-e2.png' });
  ok(fb.ok && (await t1.esperar((x) => x.t === 'fallback' && x.fallback && x.fallback.archivo === 'media/B2-e2.png')), 'respaldo fijado y difundido a las teles');
  const idf = t2.siguiente(tipo('identificar'));
  await m.pedir({ t: 'orden', tele: 'tv02', accion: 'identificar' });
  ok((await idf).nombre === 'TV 2', 'identificar llega solo a su tele');
  const rn = await m.pedir({ t: 'renombrar', id: 'tv01', nombre: '  Recepción\u0007  ' });
  ok(rn.ok && rn.nombre === 'Recepción' && (await t1.esperar((x) => x.t === 'ficha' && x.nombre === 'Recepción')), 'renombrar limpia el texto y avisa a la tele');
  t1.enviar({ t: 'cache', estado: 'descargando', hechos: 1, total: 2, actual: 'promo.mp4', bytes: 1000, backend: 'cache-api' });
  const tc = await m.esperar((x) => x.t === 'teles' && x.teles.some((t) => t.id === 'tv01' && t.cache && t.cache.estado === 'descargando'));
  ok(tc.teles.find((t) => t.id === 'tv01').cache.hechos === 1, 'estado de caché de la tele visible en el mando');

  // --- Mensajes basura no rompen la sala ---
  t1.enviar('no es json');
  t1.enviar(JSON.stringify({ t: 'latido', relleno: 'x'.repeat(20000) }));
  t1.enviar({ t: 'desconocido' });
  const vivo = await m.pedir({ t: 'orden', tele: 'tv01', accion: 'mute' });
  ok(vivo.ok, 'mensajes inválidos ignorados sin cerrar la sala');

  // --- Conexión: latidos, inestable, offline, olvidar ---
  const latir = setInterval(() => t1.enviar({ t: 'latido', modo: 'reposo' }), 400);
  // tv02 no late desde su `hola`: pasado el umbral (1,5 s) + barrido, el ÚLTIMO aviso debe marcarla inestable
  await espera(2500);
  const ultimo = [...m.mensajes].reverse().find(tipo('teles'));
  const conex = (id) => ultimo && (ultimo.teles.find((t) => t.id === id) || {}).conexion;
  ok(conex('tv02') === 'inestable' && conex('tv01') === 'online', 'tele sin latidos → inestable; la que late sigue online', [conex('tv01'), conex('tv02')]);
  const noBorra = await m.pedir({ t: 'olvidar', id: 'tv02' });
  ok(!noBorra.ok, 'no se puede olvidar una tele conectada');
  t2.cerrar();
  ok(!!(await m.esperar((x) => x.t === 'teles' && x.teles.some((t) => t.id === 'tv02' && t.conexion === 'offline'), 3000, m.mensajes.length).catch(() => null)), 'tele cerrada → offline');
  const olv = await m.pedir({ t: 'olvidar', id: 'tv02' });
  ok(olv.ok, 'olvidar una tele offline');
  clearInterval(latir);

  // --- Cambio de manifiesto: desaparece la imagen → sale del respaldo y de la playlist ---
  const versionAntes = (await t1.esperar(tipo('manifest'))).version;
  const r2put = (archivo) => execFileSync(process.execPath,
    ['node_modules/wrangler/bin/wrangler.js', 'r2', 'object', 'put', 'pantallas-media/manifest.json', '--file', archivo, '--content-type', 'application/json', '--local'],
    { stdio: 'ignore' });
  r2put('tools/fixtures/manifest-prueba-sin-imagen.json');
  try {
    const nuevoManif = t1.siguiente((x) => x.t === 'manifest' && x.version !== versionAntes, 5000);
    const fbNulo = m.siguiente((x) => x.t === 'config' && x.fallback === null, 5000);
    const plSinImg = m.siguiente((x) => x.t === 'playlists' && x.playlists.find((p) => p.id === pc.playlist.id).items.length === 1, 5000);
    const aviso = await fetch(`${URL_BASE}/api/manifest/aviso`, { method: 'POST', headers: { 'x-mando-pin': PIN } }).then((r) => r.json());
    ok(aviso.ok && aviso.salas.some((s) => s.grupo === G), 'POST /api/manifest/aviso llega a la sala', aviso);
    ok(!!(await nuevoManif.catch(() => null)), 'la tele recibe la nueva versión del manifiesto');
    ok(!!(await fbNulo.catch(() => null)), 'el respaldo borrado de la biblioteca se quita solo');
    ok(!!(await plSinImg.catch(() => null)), 'el archivo borrado sale de la playlist');
  } finally {
    r2put('tools/fixtures/manifest-prueba.json');
  }

  [t1, otra, m].forEach((c) => c.cerrar());
  return G;
}

// IP inventada y distinta en cada pasada (los contadores persisten); la de la persistencia sale del nombre del grupo
const azar = () => Math.floor(Math.random() * 250) + 1;
const ipNueva = () => `10.${azar()}.${azar()}.${azar()}`;
const ipGuardada = (G) => { const h = parseInt(G.slice(-4), 36); return `10.254.${(h >> 8) & 255}.${h & 255}`; };

async function probarPin(grupo, ip, pin) {
  const c = new Cliente(grupo, 'mando', ip);
  await c.abierto;
  const r = await c.pedir({ t: 'auth', pin });
  c.cerrar();
  return r;
}
async function fallar(veces, grupo, ip) {
  const res = [];
  for (let i = 0; i < veces; i++) res.push(await probarPin(grupo, ip, '0000'));
  return res;
}
const libre = (r) => !r.ok && r.retryAfter === undefined;
const bloqueada = (r, max = 30) => !r.ok && r.retryAfter > max - 5 && r.retryAfter <= max && r.error.includes(`${r.retryAfter} s`);

async function bloqueoPin(G) {
  console.log('Bloqueo del PIN por fuerza bruta');

  // Escalado (reglas puras: sin esperar minutos de verdad)
  let registro;
  const esperas = [];
  for (let i = 0; i < 8; i++) { registro = trasFallo(registro, LIBRES_SALA, 1000); esperas.push(segundosRestantes(registro, 1000)); }
  ok(esperas.join() === '0,0,0,0,30,120,600,600', 'escalado: 4 fallos libres y después 30 s, 2 min y 10 min', esperas);
  ok(segundosRestantes(registro, registro.hasta) === 0, 'el bloqueo caduca solo');

  const S = `${G}-pin`;
  const ipA = ipNueva();
  const dentro = new Cliente(S, 'mando', ipA);
  await dentro.abierto;
  ok((await dentro.pedir({ t: 'auth', pin: PIN })).ok, 'mando autenticado antes de los fallos');

  const primeros = await fallar(LIBRES_SALA - 1, S, ipA);
  ok(primeros.every((r) => libre(r) && r.error === 'PIN incorrecto'), '4 fallos: solo «PIN incorrecto»', primeros);
  const quinto = (await fallar(1, S, ipA))[0];
  ok(bloqueada(quinto), '5.º fallo: bloqueo de 30 s con retryAfter', quinto);

  const c = new Cliente(S, 'mando', ipA);
  await c.abierto;
  const aviso = c.siguiente(tipo('auth-error'));
  const bueno = await c.pedir({ t: 'auth', pin: PIN });
  ok(bloqueada(bueno) && (await aviso).retryAfter > 0, 'durante el bloqueo tampoco entra el PIN correcto', bueno);
  ok(!(await c.pedir({ t: 'fallback', archivo: null })).ok, 'el socket bloqueado sigue sin autorización');
  c.cerrar();
  ok((await dentro.pedir({ t: 'fallback', archivo: null })).ok, 'el mando ya conectado sigue mandando durante el bloqueo');
  ok((await probarPin(S, ipNueva(), PIN)).ok, 'otra IP no está bloqueada');
  dentro.cerrar();

  const ipB = ipNueva();
  await fallar(LIBRES_SALA - 1, S, ipB);
  const acierto = await probarPin(S, ipB, PIN);
  const despues = await fallar(LIBRES_SALA - 1, S, ipB);
  ok(acierto.ok && despues.every(libre), 'el PIN correcto reinicia el contador de la IP', despues);

  const ipC = ipNueva();
  const sockets = Array.from({ length: 30 }, () => new Cliente(S, 'mando', ipC));
  await Promise.all(sockets.map((s) => s.abierto));
  const rafaga = await Promise.all(sockets.map((s) => s.pedir({ t: 'auth', pin: '0000' }, 8000)));
  sockets.forEach((s) => s.cerrar());
  ok(rafaga.filter(libre).length === LIBRES_SALA - 1, '30 intentos a la vez: solo 4 sin bloqueo', rafaga.filter(libre).length);

  // Repartir los intentos entre salas inventadas no da intentos ilimitados
  const ipD = ipNueva();
  const porSalas = [];
  for (let s = 0; s < LIBRES_IP / 4; s++) porSalas.push(...await fallar(4, `${S}-${s}`, ipD));
  ok(porSalas.slice(0, -1).every(libre) && bloqueada(porSalas.at(-1)), `cambiando de sala: la IP se bloquea al fallo ${LIBRES_IP}`, porSalas.at(-1));
  ok(bloqueada(await probarPin(`${S}-nueva`, ipD, PIN)), 'ni en una sala sin estrenar entra durante el bloqueo');

  // API HTTP
  const ipE = ipNueva();
  const post = async (pin, ip = ipE) => {
    const r = await fetch(`${URL_BASE}/api/manifest/aviso`, { method: 'POST', headers: { 'CF-Connecting-IP': ip, ...(pin ? { 'x-mando-pin': pin } : {}) } });
    return { status: r.status, cabecera: r.headers.get('retry-after'), ...(await r.json()) };
  };
  const sinPin = [];
  for (let i = 0; i < 6; i++) sinPin.push((await post(null)).status);
  ok(sinPin.every((s) => s === 401), 'API: las peticiones sin PIN no cuentan como intento', sinPin);
  const malos = [];
  for (let i = 0; i < LIBRES_SALA; i++) malos.push(await post('0000'));
  const ultimo = malos.at(-1);
  ok(malos.slice(0, -1).every((r) => r.status === 401) && ultimo.status === 429 && bloqueada(ultimo) && ultimo.cabecera === String(ultimo.retryAfter), 'API: el 5.º PIN malo → 429 con retryAfter y Retry-After', ultimo);
  const conPin = await post(PIN);
  ok(conPin.status === 429 && conPin.retryAfter > 0, 'API: bloqueada también con el PIN correcto', conPin);
  ok((await post(PIN, ipNueva())).status === 200, 'API: otra IP sigue funcionando');
  ok((await fetch(`${URL_BASE}/api/salud`, { headers: { 'CF-Connecting-IP': ipE } })).status === 200, 'API: las consultas no se bloquean');

  // Queda bloqueada en la sala principal para comprobarlo tras reiniciar (modo persistencia)
  await fallar(LIBRES_SALA, G, ipGuardada(G));
}

async function persistencia(G) {
  console.log(`Persistencia de ${G} tras reiniciar wrangler`);
  const m = await mando(G);
  const teles = await m.esperar(tipo('teles'));
  const tv1 = teles.teles.find((t) => t.id === 'tv01');
  ok(tv1 && tv1.nombre === 'Recepción', 'el nombre de la tele sobrevive al reinicio', teles.teles);
  ok(!teles.teles.some((t) => t.id === 'tv02'), 'la tele olvidada sigue olvidada');
  const pls = await m.esperar(tipo('playlists'));
  ok(pls.playlists.length === 1 && pls.playlists[0].nombre === 'Bucle stand', 'la playlist sobrevive al reinicio');
  const est = await m.esperar(tipo('estados'));
  ok(est.estados.tv01 && est.estados.tv01.volumen === 0.4, 'el estado (volumen) sobrevive al reinicio');
  m.cerrar();
  // Con el contador guardado, un solo fallo más ya sale bloqueado (o sigue dentro del bloqueo anterior)
  const r = (await fallar(1, G, ipGuardada(G)))[0];
  ok(!r.ok && r.retryAfter > 0, 'el contador de PIN fallidos sobrevive al reinicio', r);
}

// La prueba usa su propio manifiesto (tools/fixtures/manifest-prueba.json) y al terminar deja el que hubiera
// (p. ej. el de `npm run sembrar`), para no estropear las pruebas manuales en la tele.
const wrangler = (args) => execFileSync(process.execPath, ['node_modules/wrangler/bin/wrangler.js', ...args], { stdio: 'ignore' });
const tmp = mkdtempSync(join(tmpdir(), 'probar-sala-'));
const copia = join(tmp, 'manifest.json');
let habiaManifiesto = false;
try { wrangler(['r2', 'object', 'get', 'pantallas-media/manifest.json', '--file', copia, '--local']); habiaManifiesto = existsSync(copia); } catch { /* no había */ }
const avisar = () => fetch(`${URL_BASE}/api/manifest/aviso`, { method: 'POST', headers: { 'x-mando-pin': PIN } }).catch(() => {});

try {
  if (process.argv[2] === 'persistencia') {
    await persistencia(process.argv[3]);
  } else {
    wrangler(['r2', 'object', 'put', 'pantallas-media/manifest.json', '--file', 'tools/fixtures/manifest-prueba.json', '--content-type', 'application/json', '--local']);
    for (const k of ['A1-e1.mp4', 'B2-e2.png', 'C3-e3.mp4']) {
      wrangler(['r2', 'object', 'put', `pantallas-media/media/${k}`, '--file', 'tools/fixtures/media-a.bin', '--local']);
    }
    await avisar();
    await http();
    const G = await salas();
    await bloqueoPin(G);
    console.log(`\nGrupo de prueba: ${G}  (para comprobar la persistencia: node tools/probar-sala.mjs persistencia ${G})`);
  }
} catch (err) {
  fallos++;
  console.error('Error:', err);
} finally {
  if (habiaManifiesto && process.argv[2] !== 'persistencia') {
    wrangler(['r2', 'object', 'put', 'pantallas-media/manifest.json', '--file', copia, '--content-type', 'application/json', '--local']);
    await avisar();
  }
  rmSync(tmp, { recursive: true, force: true });
}
console.log(`\n${pasos - fallos}/${pasos} comprobaciones correctas${fallos ? `, ${fallos} fallos` : ''}`);
process.exit(fallos ? 1 : 0);
