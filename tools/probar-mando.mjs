// Prueba del mando en un navegador real (Edge headless vía playwright-core): toques y gestos, barra de tiempo con
// vista previa, saltos en las teles, tamaños de pantalla y PWA. Abre además dos teles de prueba.
//
// Requisitos: `npm run dev` con MANDO_PIN en marcha, medios sembrados (`npm run sembrar`) con al menos una imagen y
// un vídeo de 30 s o más. Cambia respaldo y encuadre del grupo: usar un stand de pruebas.
// Uso: npm run probar-mando    (URL=http://localhost:8787  PIN=1234  GRUPO=stand-01  CAPTURAS=<carpeta>)
import { chromium } from 'playwright-core';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const BASE = process.env.URL || 'http://localhost:8787';
const PIN = process.env.PIN || '1234';
const G = process.env.GRUPO || 'stand-01';
const ID = 'tv-mando-test';
const S = process.env.CAPTURAS || join(tmpdir(), 'probar-mando');
mkdirSync(S, { recursive: true });
let n = 0, f = 0;
const ok = (c, t, x) => { n++; if (!c) f++; console.log(`${c ? 'ok ' : 'NO '} ${t}${!c && x !== undefined ? ' ' + JSON.stringify(x).slice(0, 400) : ''}`); };
const b = await chromium.launch({ channel: 'msedge' });
const tele = await (await b.newContext()).newPage();
await tele.goto(`${BASE}/pantalla.html?grupo=${G}&id=${ID}`);
const ctx = await b.newContext({ viewport: { width: 1180, height: 820 }, hasTouch: true });
const p = await ctx.newPage();
const errores = [];
p.on('pageerror', (e) => errores.push(e.message));
const cdp = await ctx.newCDPSession(p);
const tv = (expr) => tele.evaluate(expr);
const espera = (ms) => p.waitForTimeout(ms);
const enTele = (fn, arg) => tele.waitForFunction(fn, arg, { timeout: 6000 }).then(() => true, () => false);

await p.addInitScript(() => { window.__env = []; window.__ord = []; const orig = WebSocket.prototype.send; WebSocket.prototype.send = function (d) { if (d.includes('"orden"')) window.__ord.push(JSON.parse(d).accion); if (d.includes('"buscar"')) window.__env.push({ ...JSON.parse(d), cuando: performance.now() }); return orig.call(this, d); }; });
await p.goto(`${BASE}/mando.html?grupo=${G}`);
await p.fill('#campo-pin', '9999'); await p.click('#dlg-ajustes button[type=submit]');
await espera(800);
ok(await p.isVisible('#ajustes-error') && /incorrecto/.test(await p.textContent('#ajustes-error')), 'PIN erróneo: reabre ajustes con aviso');
await p.fill('#campo-pin', PIN); await p.click('#dlg-ajustes button[type=submit]');
await p.waitForSelector('.tarjeta');
ok((await p.textContent('#conexion')) === 'Conectado', 'conectado con PIN');
await p.click(`.tele[data-id="${ID}"]`);
ok((await p.textContent('#ahora-destino')).length > 0, 'destino: una tele');

await p.click('.tarjeta .lanzar');
ok(await enTele(() => estado && estado.modo === 'video'), 'toque lanza vídeo');
await p.click('#btn-pausa'); ok(await enTele(() => estado.pausado === true), 'pausar');
{ const t0 = Date.now(); const bien = await p.waitForFunction(() => document.querySelector('#btn-pausa span').textContent === 'Reanudar', null, { timeout: 5000 }).then(() => true, () => false); ok(bien, `botón pasa a Reanudar (${Date.now() - t0} ms)`); }
await p.click('#btn-pausa'); ok(await enTele(() => estado.pausado === false), 'reanudar');
await p.click('#btn-detener'); ok(await enTele(() => estado.modo === 'reposo'), 'detener');

async function deslizar(sel, dx, dy) {
  const r = await p.locator(sel).first().boundingBox();
  const x = r.x + r.width * 0.3, y = r.y + r.height / 2;
  const t = (type, px, py) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x: px, y: py }] });
  await t('touchStart', x, y);
  for (let i = 1; i <= 8; i++) { await t('touchMove', x + dx * i / 8, y + dy * i / 8); await espera(16); }
  await t('touchEnd');
}
await p.click('.pestana[data-pestana=imagen]');
await p.waitForSelector('.tarjeta img');
await deslizar('.tarjeta .lanzar', 130, 5);
ok(await enTele(() => estado.espera && estado.espera.tipo === 'imagen'), 'deslizamiento táctil a la derecha lanza imagen');
await p.click('#btn-quitar-espera'); ok(await enTele(() => !estado.espera), 'quitar fondo de espera');
await deslizar('.tarjeta .lanzar', 3, -120); await espera(700);
ok(!(await tv(() => estado.espera)), 'deslizar en vertical (scroll) no lanza');
await deslizar('.tarjeta .lanzar', 30, 0); await espera(700);
ok(!(await tv(() => estado.espera)), 'deslizamiento corto no lanza');

await p.click('.tarjeta .btn-respaldo');
ok(await enTele(() => fallbackCfg && fallbackCfg.tipo === 'imagen'), 'respaldo fijado');
await espera(300);
ok((await p.getAttribute('.tarjeta .btn-respaldo', 'aria-pressed')) === 'true', 'tarjeta marcada como respaldo');
await p.click('.tarjeta .btn-respaldo'); ok(await enTele(() => !fallbackCfg), 'respaldo quitado');

await p.click('.pestana[data-pestana=video]');
await deslizar('#ahora', -140, 0);
ok(await enTele(() => estado.modo === 'video'), 'deslizar la barra lanza el siguiente vídeo');

// Playlist de prueba (se crea y se borra por el protocolo)
const clave = await p.getAttribute('.tarjeta', 'data-clave');
const pl = await p.evaluate(async ([archivo, grupo, pin]) => {
  const ws = new WebSocket(`${location.origin.replace(/^http/, 'ws')}/ws?grupo=${grupo}&rol=mando`);
  await new Promise((r) => ws.addEventListener('open', r));
  const pedir = (m) => new Promise((r) => { ws.addEventListener('message', (e) => { const d = JSON.parse(e.data); if (d.rid === m.rid) r(d); }); ws.send(JSON.stringify(m)); });
  await pedir({ t: 'auth', pin, rid: 1 });
  const res = await pedir({ t: 'pl-crear', rid: 2, nombre: 'Prueba mando', items: [{ archivo, tipo: 'video' }] });
  window.__ws = ws;
  return res.playlist;
}, [clave, G, PIN]);
await p.click('.pestana[data-pestana=playlist]');
await p.click(`.tarjeta[data-clave="${pl.id}"] .lanzar`);
ok(await enTele(() => estado.modo === 'playlist'), 'playlist lanzada');
await espera(1500);
ok((await p.textContent('#ahora-titulo')) === 'Prueba mando', 'barra muestra la playlist');
await p.click('#btn-identificar'); ok(await enTele(() => /stand/i.test(document.body.innerText)), 'identificar');

// --- Ajustes de feria: encuadre, deslizamiento en ambos sentidos, barra de tiempo ---
const tele2 = await (await b.newContext()).newPage();
await tele2.goto(`${BASE}/pantalla.html?grupo=${G}&id=${ID}-b`);
const fit = (pg) => pg.evaluate(() => getComputedStyle(document.getElementById('reproductor')).objectFit);
ok((await fit(tele)) === 'cover', 'tele: cover por defecto');
const caja = await tv(() => { const r = document.querySelector('.video-pantalla').getBoundingClientRect(); document.querySelector('.video-pantalla').classList.remove('oculto'); const q = document.querySelector('.video-pantalla').getBoundingClientRect(); return [q.width, q.height, innerWidth, innerHeight]; });
ok(caja[0] === caja[2] && caja[1] === caja[3], 'el vídeo ocupa todo el viewport', caja);
await p.click('.tele[data-id="todas"]');
await p.click('[data-ajuste=contain]'); await espera(600);
ok((await fit(tele)) === 'contain' && (await fit(tele2)) === 'contain', 'Original llega a las teles');
ok((await p.getAttribute('[data-ajuste=contain]', 'aria-pressed')) === 'true', 'conmutador marca Original');
await p.click('[data-ajuste=cover]'); await espera(600);
ok((await fit(tele)) === 'cover', 'Llenar restaura cover');

await p.click('.pestana[data-pestana=video]');
const masLargo = await p.evaluate(async () => {
  const durar = (clave) => new Promise((r) => { const v = document.createElement('video'); v.preload = 'metadata'; v.onloadedmetadata = () => r({ clave, dur: v.duration }); v.onerror = () => r({ clave, dur: 0 }); v.src = Medios.url(clave); });
  return (await Promise.all([...document.querySelectorAll('.tarjeta')].map((t) => durar(t.dataset.clave)))).sort((a, b) => b.dur - a.dur)[0];
});
ok(masLargo.dur >= 30, `vídeo para la barra de ${masLargo.dur.toFixed(0)} s (mínimo 30)`, masLargo);
const largo = p.locator(`.tarjeta[data-clave="${masLargo.clave}"]`);
await largo.scrollIntoViewIfNeeded();
await largo.locator('.lanzar').click();
for (const t of [tele, tele2]) await t.waitForFunction(() => { const v = document.getElementById('reproductor'); return v.currentTime > 0.5 && !v.paused; }, null, { timeout: 60000 });
await p.waitForFunction(() => document.getElementById('barra-tiempo').getAttribute('aria-disabled') === 'false', null, { timeout: 15000 });
const bb = await p.locator('#barra-tiempo').boundingBox();
ok(bb.height >= 48, 'barra de tiempo >= 48 px', bb);
const max = Number(await p.getAttribute('#barra-tiempo', 'aria-valuemax'));
const pista = await p.locator('#barra-tiempo .progreso').boundingBox();
const y = bb.y + bb.height / 2;
const toque = (type, x) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });
const posiciones = async () => Promise.all([tele, tele2].map((t) => t.evaluate(() => document.getElementById('reproductor').currentTime)));
async function irA(frac, desde) {
  await toque('touchStart', pista.x + pista.width * (desde ?? frac));
  if (desde !== undefined) for (let i = 1; i <= 6; i++) { await toque('touchMove', pista.x + pista.width * (desde + (frac - desde) * i / 6)); await espera(20); }
  await toque('touchEnd');
  await espera(1500);
  const pos = await posiciones();
  const quiero = max * frac + 1.5;
  ok(pos.every((x) => Math.abs(x - quiero) < 2) && Math.abs(pos[0] - pos[1]) < 0.5, `${desde === undefined ? 'tocar' : 'arrastrar'} al ${frac * 100}%: teles en ${pos.map((x) => x.toFixed(2))} (objetivo ~${quiero.toFixed(1)}), desfase ${Math.abs(pos[0] - pos[1]).toFixed(2)} s`);
}
ok(await p.getAttribute('#previa', 'preload') === 'metadata', 'la vista previa solo precarga metadatos');
console.log('     previa antes de arrastrar: ' + await p.evaluate(() => { const v = document.getElementById('previa'); return `${v.buffered.length ? v.buffered.end(v.buffered.length - 1).toFixed(1) : 0} s en memoria de ${v.duration.toFixed(0)} s`; }));

// Ráfaga de saltos: la tele no debe reasignar currentTime mientras el decodificador aún busca
await tele.evaluate(() => {
  const v = document.getElementById('reproductor');
  const d = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime');
  window.__saltos = { todos: 0, encima: 0 };
  Object.defineProperty(v, 'currentTime', { configurable: true, get: () => d.get.call(v), set: (x) => { window.__saltos.todos++; if (v.seeking) window.__saltos.encima++; d.set.call(v, x); } });
});
await p.click('#btn-pausa'); await espera(800);
await p.evaluate((id) => { for (let i = 1; i <= 8; i++) window.__ws.send(JSON.stringify({ t: 'orden', tele: id, accion: 'buscar', segundo: 3 + i * 2.25 })); }, ID);
await espera(1500);
const rafaga = await tele.evaluate(() => ({ ...window.__saltos, t: document.getElementById('reproductor').currentTime, pendiente: saltoPendiente }));
ok(rafaga.encima === 0 && rafaga.todos >= 1 && rafaga.todos < 8 && rafaga.pendiente === null && Math.abs(rafaga.t - 21) < 0.005, `8 saltos seguidos: la tele aplica ${rafaga.todos}, ninguno encima de otro, y acaba en ${rafaga.t} s`, rafaga);
await tele.evaluate(() => { delete document.getElementById('reproductor').currentTime; });
await p.click('#btn-pausa'); await espera(800);

await irA(0.5);
await irA(0.2, 0.8);

// --- Barra estilo YouTube ---
const video = () => Promise.all([tele, tele2].map((t) => t.evaluate(() => { const v = document.getElementById('reproductor'); return { t: v.currentTime, p: v.paused }; })));
const limpiar = () => p.evaluate(() => { window.__ord = []; window.__env = []; });
const ordenes = () => p.evaluate(() => window.__ord.join(' '));

await limpiar();
await toque('touchStart', pista.x + pista.width * 0.4); await espera(900);
const a1 = await video(); await espera(900); const a2 = await video();
ok(a1.every((x) => x.p && Math.abs(x.t - max * 0.4) < 0.6), 'al agarrar, las teles se congelan en el fotograma del dedo', a1);
ok(a1.every((x, i) => x.t === a2[i].t && a2[i].p), 'dedo quieto: la imagen no avanza', [a1, a2]);
ok((await ordenes()) === 'pausar buscar', 'dedo quieto: no salen más órdenes', await ordenes());
ok((await p.textContent('#btn-pausa span')) === 'Pausa', 'el botón no parpadea a «Reanudar» durante el arrastre');
await toque('touchEnd'); await espera(1200);
const a3 = await video();
ok(a3.every((x) => !x.p && x.t > max * 0.4 + 0.5 && x.t < max * 0.4 + 2.5), 'al soltar continúa desde ese punto', a3);
ok((await ordenes()) === 'pausar buscar buscar reanudar', 'orden de mensajes: pausar, buscar, buscar, reanudar', await ordenes());

await limpiar();
await toque('touchStart', pista.x + pista.width * 0.3); await toque('touchEnd');
await toque('touchStart', pista.x + pista.width * 0.5); await toque('touchEnd'); await espera(1500);
const a4 = await video();
ok(a4.every((x) => !x.p && x.t > max * 0.5), 'dos toques seguidos: sigue reproduciendo', [a4, await ordenes()]);

await toque('touchStart', pista.x + pista.width * 0.6); await espera(400);
await cdp.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] }); await espera(1000);
ok((await video()).every((x) => !x.p), 'gesto cancelado: también reanuda', await video());

await p.click('#btn-pausa'); await espera(700); await limpiar();
await toque('touchStart', pista.x + pista.width * 0.2); await espera(300);
await toque('touchMove', pista.x + pista.width * 0.35); await espera(500);
await toque('touchEnd'); await espera(1000);
const a5 = await video();
ok(a5.every((x) => x.p && Math.abs(x.t - max * 0.35) < 0.6) && !(await ordenes()).includes('reanudar') && !(await ordenes()).includes('pausar'), 'estaba en pausa: se queda en pausa en el segundo nuevo', [a5, await ordenes()]);
await p.click('#btn-pausa'); await espera(1000);

const muestrear = (ms) => p.evaluate((ms) => new Promise((fin) => { const v = []; const t0 = performance.now(); const f = () => { v.push(new DOMMatrix(getComputedStyle(document.getElementById('tirador')).transform).m41); if (performance.now() - t0 < ms) requestAnimationFrame(f); else fin(v); }; requestAnimationFrame(f); }), ms);
const fluido = await muestrear(600);
ok(new Set(fluido).size > 25, `avance fluido por fotograma (${new Set(fluido).size} posiciones distintas en 0,6 s)`);
ok(await p.evaluate(() => !document.getElementById('progreso').style.width && !document.getElementById('tirador').style.left), 'sin tocar width ni left');

await p.evaluate(() => { window.__env = []; });
await toque('touchStart', pista.x + pista.width * 0.2);
for (let i = 1; i <= 40; i++) { await toque('touchMove', pista.x + pista.width * (0.2 + 0.4 * i / 40)); await espera(35); }
const burbuja = await p.evaluate(() => ({ visible: !document.getElementById('burbuja').hidden, texto: document.getElementById('burbuja-tiempo').textContent, fina: !document.getElementById('burbuja-fina').hidden, r: document.getElementById('burbuja').getBoundingClientRect().toJSON(), w: innerWidth }));
ok(burbuja.visible && /^\d\d:\d\d$/.test(burbuja.texto) && !burbuja.fina && burbuja.r.left >= 0 && burbuja.r.right <= burbuja.w, `burbuja con el tiempo ${burbuja.texto}`, burbuja);
const quieto = await muestrear(700);
ok(new Set(quieto.map(Math.round)).size === 1, 'con el dedo puesto la barra no tiembla', [...new Set(quieto)].slice(0, 6));
await p.screenshot({ path: `${S}/mando-arrastre.png` });
const interm = await p.evaluate(() => window.__env);
const huecos = interm.slice(1).map((m, i) => m.cuando - interm[i].cuando);
ok(interm.length >= 4 && huecos.every((h) => h >= 115), `órdenes intermedias: ${interm.length}, hueco mínimo ${Math.round(Math.min(...huecos))} ms`, huecos);
const saltos = interm.slice(1).map((m, i) => Math.abs(m.segundo - interm[i].segundo));
ok(interm.some((m) => !Number.isInteger(m.segundo * 10)) && saltos.every((s) => s > 0.15), 'segundos con centésimas y saltos > 0,15 s', interm.map((m) => m.segundo));
const enDedo = interm.at(-1).segundo;
const teleT = await posiciones();
ok(teleT.every((x) => Math.abs(x - enDedo) < 0.005), `la tele queda en el decimal exacto: ${teleT} = ${enDedo}`);
const pv = await p.evaluate(async () => { const v = document.getElementById('previa'); await new Promise((r) => setTimeout(r, 500)); const r = v.getBoundingClientRect(); const bu = document.getElementById('burbuja').getBoundingClientRect(); const barra = document.getElementById('barra-tiempo').getBoundingClientRect(); return { t: v.currentTime, listo: v.readyState, muted: v.muted, visible: !!v.offsetParent || r.width > 0, w: r.width, h: r.height, encima: r.bottom <= bu.top && bu.bottom <= barra.top, l: r.left, r: r.right, iw: innerWidth }; });
ok(pv.listo >= 2 && Math.abs(pv.t - enDedo) < 0.02, `vista previa en el fotograma del dedo (${pv.t.toFixed(2)} s de ${enDedo})`, pv);
ok(pv.muted && Math.abs(pv.w - 158) < 3 && Math.abs(pv.h - 88) < 3 && pv.encima && pv.l >= 0 && pv.r <= pv.iw, 'vista previa 16:9, muda, sobre la burbuja y dentro de la pantalla', pv);
await p.evaluate(() => { window.__fotogramas = 0; const v = document.getElementById('previa'); const f = () => { window.__fotogramas++; v.requestVideoFrameCallback(f); }; v.requestVideoFrameCallback(f); });
const t0 = Date.now();
for (let i = 1; i <= 90; i++) { await toque('touchMove', pista.x + pista.width * (0.6 - 0.3 * i / 90)); await espera(12); }
console.log('     previa: ' + (await p.evaluate(() => window.__fotogramas)) + ' fotogramas en ' + (Date.now() - t0) + ' ms de arrastre');
for (let i = 1; i <= 10; i++) await toque('touchMove', pista.x + pista.width * (0.3 + 0.3 * i / 10));
await espera(500);
await p.evaluate(() => { window.__env = window.__env.slice(-1); });
const antesSoltar = (await p.evaluate(() => window.__env.length));
await toque('touchEnd');
const tras = await muestrear(1200);
const retroceso = Math.max(0, ...tras.slice(1).map((x, i) => tras[i] - x));
ok(retroceso < 2, `sin rebote al soltar (mayor retroceso ${retroceso.toFixed(1)} px)`);
const todas = await p.evaluate(() => window.__env);
ok(todas.length === antesSoltar + 1 && Math.abs(todas.at(-1).segundo - max * 0.6) < 0.5, 'orden final exacta al soltar', todas.at(-1));

const tocar2 = (type, x, yy) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y: yy }] });
await tocar2('touchStart', pista.x + pista.width * 0.3, y);
for (let i = 1; i <= 6; i++) await tocar2('touchMove', pista.x + pista.width * 0.3, y - 170 * i / 6);
for (let i = 1; i <= 6; i++) await tocar2('touchMove', pista.x + pista.width * 0.3 + 100 * i / 6, y - 170);
ok(await p.isVisible('#burbuja-fina'), 'aviso «Precisión fina»');
const fr = await p.locator('#flotante').boundingBox();
ok(fr.y >= 0 && fr.y + fr.height <= y - 170, 'con precisión fina la tarjeta sube por encima del dedo', [fr, y - 170]);
await p.evaluate(() => { window.__env = []; });
await tocar2('touchEnd'); await espera(300);
const fino = (await p.evaluate(() => window.__env)).at(-1).segundo;
const esperado = max * 0.3 + (100 / pista.width) * max * 0.25;
ok(Math.abs(fino - esperado) < 0.5, `a 0,25x: 100 px mueven ${(fino - max * 0.3).toFixed(2)} s (sin precisión serían ${(100 / pista.width * max).toFixed(2)} s)`, [fino, esperado]);
ok(await p.isHidden('#burbuja'), 'la burbuja se oculta al soltar');
await espera(800);
await p.click('#btn-pausa'); await espera(600);
await toque('touchStart', pista.x + pista.width * 0.6); await toque('touchEnd'); await espera(1200);
const enPausa = await posiciones();
ok(enPausa.every((x) => Math.abs(x - max * 0.6) < 1) && await tv(() => document.getElementById('reproductor').paused), 'buscar en pausa: salta y sigue en pausa', enPausa);
await p.click('#btn-pausa'); await p.click('#btn-detener'); await espera(500);

await p.click('.pestana[data-pestana=imagen]'); await p.waitForSelector('.tarjeta img');
await deslizar('.tarjeta .lanzar', -110, 4);
ok(await enTele(() => estado.espera && estado.espera.tipo === 'imagen'), 'deslizar a la izquierda también lanza');
await p.click('#btn-quitar-espera'); await enTele(() => !estado.espera);
const antes = p.url();
await p.goBack().catch(() => {}); await espera(600);
ok(p.url() === antes && await p.isVisible('#teles'), 'el gesto atrás no saca del mando');
await tele2.close(); await espera(500);
await p.evaluate((id) => window.__ws.send(JSON.stringify({ t: 'olvidar', id, rid: 9 })), `${ID}-b`);
await p.click(`.tele[data-id="${ID}"]`);

const toque2 = (x, yy) => cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y: yy }] });
for (const [w, h] of [[360, 800], [768, 1024], [1024, 768], [1180, 820], [1366, 1024], [844, 390], [320, 640]]) {
  await p.setViewportSize({ width: w, height: h });
  await p.click('.pestana[data-pestana=video]'); await espera(500);
  const m = await p.evaluate(() => {
    const chicos = [...document.querySelectorAll('.app button')].filter((e) => e.offsetParent).map((e) => e.getBoundingClientRect()).filter((r) => r.width < 47.5 || r.height < 47.5).map((r) => [r.width, r.height]);
    const bar = document.getElementById('reproductor').getBoundingClientRect();
    const det = document.getElementById('btn-detener').getBoundingClientRect();
    const v = document.querySelector('.vista').getBoundingClientRect();
    return { sx: document.documentElement.scrollWidth - innerWidth, chicos, barra: det.bottom <= innerHeight + 1 && bar.right <= innerWidth + 1, ratio: v.width / v.height, galeria: document.querySelector('.desplazable').clientHeight };
  });
  ok(m.sx <= 0 && !m.chicos.length && m.barra && Math.abs(m.ratio - 16 / 9) < 0.03 && m.galeria > 90, `${w}x${h}: sin scroll lateral, >=48px, barra visible, 16:9 (galería ${m.galeria}px)`, m);
  await p.screenshot({ path: `${S}/mando-${w}x${h}.png` });
  await largo.locator('.lanzar').click(); await espera(1500);
  await p.waitForFunction(() => document.getElementById('barra-tiempo').getAttribute('aria-disabled') === 'false', null, { timeout: 30000 });
  const q = await p.locator('#barra-tiempo .progreso').boundingBox();
  for (const frac of [0.02, 0.98]) {
    await toque2(q.x + q.width * frac, q.y + q.height / 2); await espera(700);
    const c = await p.locator('#flotante').boundingBox();
    ok(c.x >= 0 && c.y >= 0 && c.x + c.width <= w && c.y + c.height <= q.y, `${w}x${h} al ${frac * 100}%: vista previa entera en pantalla`, c);
    if (frac > 0.5) await p.screenshot({ path: `${S}/previa-${w}x${h}.png` });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  }
}
const sw = await p.evaluate(async () => { await navigator.serviceWorker.ready; const c = await caches.open('shell-v1'); return (await c.keys()).map((r) => new URL(r.url).pathname); });
ok(['/mando.html', '/css/mando.css', '/js/mando.js', '/manifest.webmanifest', '/img/icono-192.png'].every((u) => sw.includes(u)), 'shell del mando en caché', sw);
const inst = await cdp.send('Page.getInstallabilityErrors');
ok(inst.installabilityErrors.filter((e) => e.errorId !== 'in-incognito').length === 0, 'instalable como PWA', inst.installabilityErrors);
const emojis = await p.evaluate(async () => (await Promise.all(['/mando.html', '/js/mando.js', '/css/mando.css'].map((u) => fetch(u).then((r) => r.text())))).join('').match(/\p{Extended_Pictographic}/gu));
ok(!emojis, 'sin emojis', emojis);
ok(!errores.length, 'sin errores JS', errores);

await p.evaluate((id) => window.__ws.send(JSON.stringify({ t: 'pl-borrar', id, rid: 3 })), pl.id);
await tele.close(); await espera(700);
await p.evaluate((id) => window.__ws.send(JSON.stringify({ t: 'olvidar', id, rid: 4 })), ID);
await espera(700);
await b.close();
console.log(`${n - f}/${n}`); process.exit(f ? 1 : 0);
