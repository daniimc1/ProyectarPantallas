// Siembra el R2 emulado de `wrangler dev` con los medios de prueba de tools/fixtures/sharepoint-mock/ (una
// carpeta que imita la biblioteca de SharePoint) y escribe manifest.json con el mismo formato que generará la
// sincronización real (bloque 2). Sirve para probar descarga, caché offline y reproducción sin credenciales.
//
//   Generico/archivo         → grupos ["all"]
//   Generico/Stand-01/...    → grupos ["stand-01"]
//
// Uso: npm run sembrar          (si wrangler dev está en marcha, además avisa a las salas: URL, PIN)
// Carpetas extra (para todos los stands):  node tools/sembrar-r2.mjs public/videos
// Solo .mp4, .m4v (se publica como .mp4), .jpg, .jpeg, .png y .webp.
// De cada medio genera además una miniatura .webp para el mando (necesita ffmpeg en el PATH).
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, extname, basename, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';

const RAIZ = 'tools/fixtures/sharepoint-mock';
const URL_BASE = process.env.URL || 'http://localhost:8787';
const PIN = process.env.PIN || process.env.MANDO_PIN || '';
const TIPOS = { '.mp4': ['video', 'video/mp4'], '.m4v': ['video', 'video/mp4'], '.jpg': ['imagen', 'image/jpeg'], '.jpeg': ['imagen', 'image/jpeg'], '.png': ['imagen', 'image/png'], '.webp': ['imagen', 'image/webp'] };

function recorrer(dir, salida = []) {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, ent.name);
    if (ent.isDirectory()) recorrer(abs, salida);
    else if (TIPOS[extname(ent.name).toLowerCase()] && !ent.name.startsWith('~$') && !ent.name.startsWith('.')) salida.push(abs);
  }
  return salida;
}

// Grupo por subcarpeta Stand-XX (cualquier nivel); si no, "all"
function gruposDe(ruta) {
  const stand = ruta.split('/').slice(0, -1).map((s) => /^stand-(\d{1,3})$/i.exec(s)).find(Boolean);
  return stand ? [`stand-${stand[1].padStart(2, '0')}`] : ['all'];
}

const slug = (s) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);

function wrangler(args) {
  execFileSync(process.execPath, ['node_modules/wrangler/bin/wrangler.js', ...args], { stdio: ['ignore', 'ignore', 'inherit'] });
}

// Miniatura de 480 px de ancho. En vídeo se toma un fotograma representativo a partir del segundo 1
// (o desde el principio si el vídeo es más corto). Devuelve false si no se pudo (sin ffmpeg o archivo ilegible).
function miniatura(origen, destino, tipo) {
  const intentos = tipo === 'video' ? [['-ss', '1'], []] : [[]];
  const filtro = `${tipo === 'video' ? 'thumbnail=30,' : ''}scale='min(480,iw)':-2`;
  let fallo = 'sin fotogramas';
  for (const salto of intentos) {
    try {
      execFileSync('ffmpeg', ['-v', 'error', '-y', ...salto, '-i', origen, '-vf', filtro, '-frames:v', '1', '-c:v', 'libwebp', '-quality', '75', destino], { stdio: ['ignore', 'ignore', 'pipe'] });
      if (statSync(destino).size > 0) return true;
    } catch (err) {
      fallo = err.code === 'ENOENT' ? 'ffmpeg no está instalado o no está en el PATH' : String(err.stderr || err.message).trim().split('\n')[0];
    }
  }
  console.warn(`  sin miniatura: ${fallo}`);
  return false;
}

const tmp = mkdtempSync(join(tmpdir(), 'sembrar-'));
const archivos = [];
const entradas = [RAIZ, ...process.argv.slice(2)].flatMap((raiz) => recorrer(raiz).map((abs) => [raiz, abs]));
for (const [raiz, abs] of entradas) {
  const ruta = relative(raiz, abs).split(sep).join('/');
  const ext = extname(abs).toLowerCase();
  const [tipo, contentType] = TIPOS[ext];
  const datos = readFileSync(abs);
  const etag = createHash('sha1').update(datos).digest('hex').slice(0, 10);
  const clave = `media/mock-${slug(ruta.slice(0, -ext.length))}-${etag}${ext === '.m4v' ? '.mp4' : ext}`;
  console.log(`↑ ${ruta}  →  ${clave}  (${(datos.length / 1024).toFixed(0)} KB)`);
  wrangler(['r2', 'object', 'put', `pantallas-media/${clave}`, '--file', abs, '--content-type', contentType, '--local']);
  let mini;
  const webp = join(tmp, `mini-${archivos.length}.webp`);
  if (miniatura(abs, webp, tipo)) {
    mini = `media/mini-${slug(ruta.slice(0, -ext.length))}-${etag}.webp`;
    wrangler(['r2', 'object', 'put', `pantallas-media/${mini}`, '--file', webp, '--content-type', 'image/webp', '--local']);
  }
  archivos.push({
    mini,
    clave, url: `/${clave}`, nombre: basename(abs), ruta, tipo, size: datos.length, etag,
    mtime: Math.round(statSync(abs).mtimeMs), grupos: gruposDe(ruta)
  });
}

const huella = archivos.map((a) => `${a.clave}|${a.grupos.join(',')}|${a.mini || ''}`).sort().join('\n');
const manifiesto = { version: createHash('sha1').update(huella).digest('hex').slice(0, 12), generado: new Date().toISOString(), origen: 'mock', archivos };
try {
  const f = join(tmp, 'manifest.json');
  writeFileSync(f, JSON.stringify(manifiesto, null, 2));
  wrangler(['r2', 'object', 'put', 'pantallas-media/manifest.json', '--file', f, '--content-type', 'application/json', '--local']);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
console.log(`manifest.json: ${archivos.length} archivos, versión ${manifiesto.version}`);

// Si el servidor está en marcha, las salas releen el manifiesto y avisan a teles y mandos
try {
  const r = await fetch(`${URL_BASE}/api/manifest/aviso`, { method: 'POST', headers: { 'x-mando-pin': PIN } });
  console.log(r.ok ? `Salas avisadas: ${JSON.stringify((await r.json()).salas.map((s) => s.grupo))}` : `Aviso a las salas: HTTP ${r.status} (¿PIN?)`);
} catch {
  console.log('wrangler dev no está en marcha: las salas leerán el manifiesto al arrancar.');
}
