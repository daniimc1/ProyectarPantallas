// Mando de línea de comandos para probar las teles mientras no esté el mando táctil (o para scripts).
//
//   node tools/orden.mjs <grupo> estado                         → teles, conexión, caché y biblioteca del stand
//   node tools/orden.mjs <grupo> reproducir <nombre|clave> [tele]
//   node tools/orden.mjs <grupo> espera <nombre|clave> [tele]   → imagen o vídeo de espera
//   node tools/orden.mjs <grupo> respaldo <nombre|clave>|quitar
//   node tools/orden.mjs <grupo> playlist <nombre> <archivo1,archivo2,…> [bucle|sinbucle] [tele]
//   node tools/orden.mjs <grupo> reposo|quitar-fondo|pausar|reanudar|identificar|mute [tele]
//   node tools/orden.mjs <grupo> saltar <segundos> [tele] · volumen <0-1> [tele]
// `tele` = id o "todas" (por defecto). URL=http://localhost:8787  PIN=1234
const URL_BASE = process.env.URL || 'http://localhost:8787';
const PIN = process.env.PIN || '';
const [grupo, accion, ...args] = process.argv.slice(2);
if (!grupo || !accion) {
  console.log('Uso: node tools/orden.mjs <grupo> <accion> [args…]   (ver cabecera del archivo)');
  process.exit(1);
}

const ws = new WebSocket(`${URL_BASE.replace(/^http/, 'ws')}/ws?grupo=${grupo}&rol=mando`);
const recibidos = {};
let rid = 0;
const esperas = new Map();
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data);
  recibidos[m.t] = m;
  if (m.rid !== undefined && esperas.has(m.rid)) { esperas.get(m.rid)(m); esperas.delete(m.rid); }
});
const pedir = (m) => new Promise((ok, ko) => {
  const id = ++rid;
  esperas.set(id, ok);
  ws.send(JSON.stringify({ ...m, rid: id }));
  setTimeout(() => ko(new Error('sin respuesta')), 5000);
});
const esperarTipo = async (t) => { for (let i = 0; i < 50 && !recibidos[t]; i++) await new Promise((r) => setTimeout(r, 100)); return recibidos[t]; };

await new Promise((ok, ko) => { ws.addEventListener('open', ok); ws.addEventListener('error', ko); });
const auth = await pedir({ t: 'auth', pin: PIN });
if (!auth.ok) { console.error('PIN incorrecto (variable PIN)'); process.exit(1); }
const medios = (await esperarTipo('medios')).archivos;

function buscar(texto) {
  const a = medios.find((x) => x.clave === texto) || medios.find((x) => x.nombre === texto) || medios.find((x) => x.nombre.includes(texto));
  if (!a) { console.error(`No está en la biblioteca de ${grupo}: ${texto}\nDisponibles: ${medios.map((x) => x.nombre).join(', ')}`); process.exit(1); }
  return a;
}

let r;
const tele = (i) => args[i] || 'todas';
switch (accion) {
  case 'estado': {
    await esperarTipo('estados');
    const teles = (await esperarTipo('teles')).teles;
    console.log(`Stand ${grupo} · ${teles.length} teles`);
    for (const t of teles) {
      const c = t.cache;
      const e = recibidos.estados.estados[t.id] || {};
      console.log(`  ${t.id.padEnd(16)} ${t.nombre.padEnd(14)} ${t.conexion.padEnd(9)} caché: ${c ? `${c.estado} ${c.hechos}/${c.total} (${c.backend})${c.error ? ` ⚠ ${c.error}` : ''}` : '—'}  modo: ${e.modo}${e.archivo ? ` ${e.archivo}` : ''}${e.pausado ? ' (pausa)' : ''}`);
    }
    console.log('Biblioteca:');
    medios.forEach((m) => console.log(`  ${m.tipo.padEnd(6)} ${m.nombre.padEnd(28)} ${m.clave}`));
    console.log('Respaldo:', JSON.stringify((await esperarTipo('config')).fallback));
    break;
  }
  case 'reproducir':
    r = await pedir({ t: 'orden', tele: tele(1), accion, archivo: buscar(args[0]).clave });
    break;
  case 'espera': {
    const a = buscar(args[0]);
    r = await pedir({ t: 'orden', tele: tele(1), accion, tipo: a.tipo, archivo: a.clave });
    break;
  }
  case 'respaldo': {
    if (args[0] === 'quitar') r = await pedir({ t: 'fallback', archivo: null });
    else { const a = buscar(args[0]); r = await pedir({ t: 'fallback', tipo: a.tipo, archivo: a.clave }); }
    break;
  }
  case 'playlist': {
    const items = args[1].split(',').map((n) => { const a = buscar(n.trim()); return { archivo: a.clave, tipo: a.tipo, duracion: a.tipo === 'imagen' ? 5 : null }; });
    const pl = await pedir({ t: 'pl-crear', nombre: args[0], bucle: args[2] !== 'sinbucle', items });
    if (!pl.ok) { r = pl; break; }
    r = await pedir({ t: 'orden', tele: tele(3), accion: 'playlist', playlist: pl.playlist.id });
    break;
  }
  case 'saltar':
    r = await pedir({ t: 'orden', tele: tele(1), accion, segundos: Number(args[0]) });
    break;
  case 'volumen':
    r = await pedir({ t: 'orden', tele: tele(1), accion, valor: Number(args[0]) });
    break;
  default:
    r = await pedir({ t: 'orden', tele: tele(0), accion });
}
if (r) console.log(r.ok ? `✔ ${JSON.stringify({ ...r, t: undefined, rid: undefined })}` : `✘ ${r.error}`);
ws.close();
process.exit(r && !r.ok ? 1 : 0);
