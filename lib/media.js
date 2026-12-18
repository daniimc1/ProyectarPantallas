// Biblioteca multimedia: rutas seguras, listado/manifiesto en caché y logo por defecto.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PUBLIC = path.join(__dirname, '..', 'public');
const CARPETAS = {
  videos: path.join(PUBLIC, 'videos'),
  fondos: path.join(PUBLIC, 'fondos')
};
const carpetaImg = path.join(PUBLIC, 'img');
[CARPETAS.videos, CARPETAS.fondos, carpetaImg].forEach((c) => fs.mkdirSync(c, { recursive: true }));

const RE_VIDEO = /\.(mp4|webm|mov|m4v|mkv|avi)$/i;
const RE_IMAGEN = /\.(png|jpe?g|webp|gif|svg)$/i;

const TTL = 10000; // el escaneo se reutiliza como máximo 10 s (o hasta invalidar())
let cache = null;
let cacheEn = 0;

const ordenar = (a, b) => a.localeCompare(b, 'es', { numeric: true });
const urlDe = (carpeta, rel) => `/${carpeta}/${rel.split('/').map(encodeURIComponent).join('/')}`;

// Devuelve la ruta absoluta de `rel` dentro de `base`, o null si se sale de ella
function rutaSegura(base, rel) {
  if (typeof rel !== 'string' || !rel) return null;
  const abs = path.resolve(base, ...rel.split('/'));
  return abs.startsWith(base + path.sep) ? abs : null;
}

function recorrer(carpeta, regex, tipo, sub, salida) {
  let entradas = [];
  try { entradas = fs.readdirSync(path.join(CARPETAS[carpeta], sub), { withFileTypes: true }); } catch { return; }
  for (const ent of entradas) {
    const rel = sub ? `${sub}/${ent.name}` : ent.name;
    if (ent.isDirectory()) {
      recorrer(carpeta, regex, tipo, rel, salida);
    } else if (regex.test(ent.name)) {
      try {
        const st = fs.statSync(path.join(CARPETAS[carpeta], rel));
        salida.push({ tipo, ruta: rel, url: urlDe(carpeta, rel), size: st.size, mtime: Math.round(st.mtimeMs) });
      } catch { /* desapareció durante el escaneo */ }
    }
  }
}

function escanear() {
  const archivos = [];
  recorrer('videos', RE_VIDEO, 'video', '', archivos);
  recorrer('fondos', RE_IMAGEN, 'imagen', '', archivos);
  archivos.sort((a, b) => ordenar(a.ruta, b.ruta));

  const hash = crypto.createHash('sha1');
  archivos.forEach((a) => hash.update(`${a.tipo}|${a.ruta}|${a.size}|${a.mtime}\n`));
  return {
    lista: {
      videos: archivos.filter((a) => a.tipo === 'video').map((a) => a.ruta),
      imagenes: archivos.filter((a) => a.tipo === 'imagen').map((a) => a.ruta)
    },
    manifiesto: { version: hash.digest('hex').slice(0, 12), archivos }
  };
}

function datos() {
  if (!cache || Date.now() - cacheEn > TTL) {
    cache = escanear();
    cacheEn = Date.now();
  }
  return cache;
}

const invalidar = () => { cache = null; };

// Logo por defecto: logo-imc-sinfondo / logo-imc o, si no, la primera imagen de public/img
function buscarLogo() {
  const imgs = fs.readdirSync(carpetaImg).filter((f) => RE_IMAGEN.test(f)).sort(ordenar);
  const preferido = imgs.find((f) => /^logo-imc-sinfondo\.\w+$/i.test(f))
    || imgs.find((f) => /^logo-imc\.\w+$/i.test(f))
    || imgs[0];
  return preferido ? `/img/${encodeURIComponent(preferido)}` : null;
}

// `carpeta` es 'videos' o 'fondos'
function archivoValido(carpeta, rel) {
  const abs = CARPETAS[carpeta] && rutaSegura(CARPETAS[carpeta], rel);
  return abs && fs.existsSync(abs) ? rel : null;
}

function limpiarCarpetasVacias(base, dir) {
  while (dir.startsWith(base + path.sep)) {
    try { fs.rmdirSync(dir); } catch { return; } // falla si no está vacía
    dir = path.dirname(dir);
  }
}

module.exports = {
  PUBLIC,
  CARPETAS,
  RE_VIDEO,
  RE_IMAGEN,
  rutaSegura,
  lista: () => datos().lista,
  manifiesto: () => datos().manifiesto,
  invalidar,
  buscarLogo,
  archivoValido,
  limpiarCarpetasVacias
};
