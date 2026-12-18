// Prueba de la tele en un navegador real (Edge headless vía playwright-core, sin descargar navegadores):
// Service Worker, caché offline, arranque SIN RED y reconexión (skill offline-kiosk-qa, invariantes 1, 7 y 8).
//
// Requisitos: `npm run dev` (o wrangler dev con MANDO_PIN) en marcha y medios sembrados (`npm run sembrar`).
// Uso: node tools/probar-tele.mjs        (URL=http://localhost:8787  PIN=1234  GRUPO=stand-01  VER=1 → con ventana)
import { chromium } from 'playwright-core';

const URL_BASE = process.env.URL || 'http://localhost:8787';
const PIN = process.env.PIN || '1234';
const GRUPO = process.env.GRUPO || 'stand-01';
const ID = `tv-pw-${Date.now().toString(36)}`;

let fallos = 0;
let pasos = 0;
function ok(cond, texto, extra) {
  pasos++;
  if (cond) console.log(`  ✔ ${texto}`);
  else { fallos++; console.log(`  ✘ ${texto}`, extra !== undefined ? JSON.stringify(extra).slice(0, 300) : ''); }
}

// Mando mínimo por WebSocket para preparar el escenario
async function mando() {
  const ws = new WebSocket(`${URL_BASE.replace(/^http/, 'ws')}/ws?grupo=${GRUPO}&rol=mando`);
  const ultimos = {};
  const esperas = new Map();
  let rid = 0;
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(ev.data);
    ultimos[m.t] = m;
    if (m.rid !== undefined && esperas.has(m.rid)) { esperas.get(m.rid)(m); esperas.delete(m.rid); }
  });
  await new Promise((r, k) => { ws.addEventListener('open', r); ws.addEventListener('error', k); });
  const pedir = (m) => new Promise((r) => { const id = ++rid; esperas.set(id, r); ws.send(JSON.stringify({ ...m, rid: id })); });
  if (!(await pedir({ t: 'auth', pin: PIN })).ok) throw new Error('PIN incorrecto');
  for (let i = 0; i < 50 && !ultimos.medios; i++) await new Promise((r) => setTimeout(r, 100));
  return { pedir, ultimos, cerrar: () => ws.close() };
}

const navegador = await chromium.launch({ channel: 'msedge', headless: !process.env.VER });
const contexto = await navegador.newContext({ viewport: { width: 1280, height: 720 } });
const pagina = await contexto.newPage();
const errores = [];
pagina.on('pageerror', (e) => errores.push(e.message));

try {
  const m = await mando();
  const medios = m.ultimos.medios.archivos;
  const imagen = medios.find((a) => a.tipo === 'imagen');
  ok(!!imagen, `biblioteca de ${GRUPO} con al menos una imagen (${medios.length} archivos)`);

  console.log('Primer arranque (con red)');
  await pagina.goto(`${URL_BASE}/pantalla.html?grupo=${GRUPO}&id=${ID}&fallbackMs=2000`);
  await pagina.waitForFunction(() => !!navigator.serviceWorker.controller, null, { timeout: 15000 });
  ok(true, 'Service Worker instalado y controlando la página');
  const shell = await pagina.evaluate(async () => {
    const c = await caches.open('shell-v2');
    return (await c.keys()).map((r) => new URL(r.url).pathname);
  });
  ok(shell.includes('/pantalla.html') && shell.includes('/js/pantalla.js') && shell.length >= 11, `shell precacheado (${shell.length} archivos)`, shell);

  // `sala`, `estado`, `fallbackActivo`… son const/let globales de scripts clásicos: accesibles por nombre, no por window.
  await pagina.waitForFunction(() => typeof sala !== 'undefined' && sala.conectado, null, { timeout: 10000 });
  ok(true, 'conectada a la sala');
  await pagina.waitForFunction(() => Sync.estado.estado === 'sincronizada', null, { timeout: 30000 });
  const sync = await pagina.evaluate(() => Sync.estado);
  const catalogo = (await (await fetch(`${URL_BASE}/api/manifest?grupo=${GRUPO}&catalogo=todo`)).json()).archivos;
  ok(catalogo.length >= medios.length && sync.hechos === catalogo.length && sync.total === catalogo.length, `catálogo completo en caché ${sync.hechos}/${sync.total} (${sync.backend})`, sync);
  await pagina.waitForFunction(() => document.getElementById('indicador-cache').textContent.includes('OK offline'), null, { timeout: 5000 });
  ok(true, `indicador: «${await pagina.textContent('#indicador-cache')}»`);

  // Escenario: respaldo = imagen, la tele en reposo
  const rFb = await m.pedir({ t: 'fallback', tipo: 'imagen', archivo: imagen.clave });
  const rRep = await m.pedir({ t: 'orden', tele: ID, accion: 'reposo' });
  ok(rFb.ok && rRep.ok, `respaldo fijado (${imagen.nombre}) y tele en reposo`);
  await pagina.waitForFunction((clave) => fallbackCfg && fallbackCfg.archivo === clave, imagen.clave, { timeout: 5000 });

  // Reproducción desde caché (invariante 1)
  const video = medios.find((a) => a.tipo === 'video');
  if (video) {
    await m.pedir({ t: 'orden', tele: ID, accion: 'reproducir', archivo: video.clave });
    await pagina.waitForFunction(() => { const v = document.getElementById('reproductor'); return v.currentTime > 0.5; }, null, { timeout: 10000 });
    const src = await pagina.evaluate(() => document.getElementById('reproductor').currentSrc);
    ok(src.startsWith('blob:'), 'el vídeo se reproduce desde la caché local (blob:)', src);
    await m.pedir({ t: 'orden', tele: ID, accion: 'reposo' });
    await pagina.waitForFunction(() => estado && estado.modo === 'reposo', null, { timeout: 5000 });
    const revocado = await pagina.evaluate(async (u) => { try { await fetch(u); return false; } catch { return true; } }, src);
    ok(revocado, 'al parar, el ObjectURL del vídeo queda revocado (invariante 2)');
  }

  console.log('Arranque SIN red (Fire TV reiniciado con el router caído)');
  await contexto.setOffline(true);
  const t0 = Date.now();
  await pagina.reload({ waitUntil: 'load' });
  ok(await pagina.evaluate(() => document.title === 'Pantalla TV' && typeof Sync === 'object' && typeof WsCliente === 'object'), `la página y sus scripts cargan desde el Service Worker (${Date.now() - t0} ms)`);
  ok(await pagina.evaluate(() => !sala.conectado), 'sin conexión con la sala (como debe ser)');
  // La imagen se pinta de forma asíncrona (lectura de la caché) justo después de activarse el respaldo
  await pagina.waitForFunction(() => {
    const img = document.getElementById('imagen');
    return fallbackActivo === true && !img.classList.contains('oculto') && img.complete && img.naturalWidth > 0;
  }, null, { timeout: 15000 }).catch(() => {});
  const fb = await pagina.evaluate(() => {
    const img = document.getElementById('imagen');
    return { activo: fallbackActivo, visible: !img.classList.contains('oculto'), src: img.currentSrc, ancho: img.naturalWidth, badge: document.getElementById('badge-id').textContent };
  });
  ok(fb.activo && fb.visible && fb.src.startsWith('blob:') && fb.ancho > 0, `respaldo en pantalla desde la caché (${fb.ancho}px) · «${fb.badge}»`, fb);
  ok(fb.badge.startsWith('Pantalla') || fb.badge.startsWith('TV'), 'sin red se sigue mostrando el nombre de la tele, no solo su id', fb.badge);
  const local = await pagina.evaluate(async () => (await Almacen.listar()).size);
  ok(local === catalogo.length, `la caché local sigue entera sin red (${local} archivos)`);

  console.log('Vuelve la red');
  await contexto.setOffline(false);
  await pagina.waitForFunction(() => sala.conectado && !fallbackActivo, null, { timeout: 40000 }).catch(() => {});
  const vuelta = await pagina.evaluate(() => ({ conectado: sala.conectado, respaldo: fallbackActivo, modo: estado && estado.modo }));
  ok(vuelta.conectado && !vuelta.respaldo && vuelta.modo === 'reposo', 'se reconecta sola, sale del respaldo y aplica el estado de la sala', vuelta);

  console.log('Reinicio SIN red con un bucle lanzado');
  const items = medios.filter((a) => a.tipo === 'video').slice(0, 2).map((a) => ({ archivo: a.clave, tipo: 'video' }));
  const pl = await m.pedir({ t: 'pl-crear', nombre: 'Prueba offline', bucle: true, items });
  await m.pedir({ t: 'orden', tele: ID, accion: 'playlist', playlist: pl.playlist.id });
  const enBucle = () => pagina.waitForFunction(() => {
    const v = document.querySelector('.capa-pl.activa video');
    return !!v && v.currentSrc.startsWith('blob:') && !v.paused && v.currentTime > 0.3;
  }, null, { timeout: 20000 }).then(() => true, () => false);
  ok(await enBucle(), 'bucle en marcha desde la caché');
  await contexto.setOffline(true);
  await pagina.reload({ waitUntil: 'load' });
  ok(await enBucle(), 'tras recargar sin red, el bucle vuelve solo');
  ok(await pagina.evaluate(() => !sala.conectado && !fallbackActivo), 'sin conexión y sin pasar al respaldo');
  await pagina.waitForFunction(() => document.getElementById('indicador-cache').textContent.includes('OK offline'), null, { timeout: 8000 }).catch(() => {});
  ok((await pagina.textContent('#indicador-cache')).includes('OK offline'), 'sin red el indicador confirma la copia completa');
  await contexto.setOffline(false);
  await m.pedir({ t: 'pl-borrar', id: pl.playlist.id });
  await m.pedir({ t: 'fallback', archivo: null });

  ok(errores.length === 0, 'sin errores de JavaScript en la página', errores);
  // Limpieza: la tele de prueba sale del registro del stand (solo se puede olvidar desconectada)
  await pagina.close();
  await new Promise((r) => setTimeout(r, 500));
  await Promise.race([m.pedir({ t: 'olvidar', id: ID }), new Promise((r) => setTimeout(r, 2000))]);
  m.cerrar();
} catch (err) {
  fallos++;
  console.error('Error:', err.message);
} finally {
  await navegador.close();
}

console.log(`\n${pasos - fallos}/${pasos} comprobaciones correctas${fallos ? `, ${fallos} fallos` : ''}`);
process.exit(fallos ? 1 : 0);
