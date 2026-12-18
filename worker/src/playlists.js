// Validación de playlists (funciones puras; la sala las guarda en su almacenamiento).
//
// Playlist: { id, nombre, bucle, items: [{ archivo, tipo: 'video'|'imagen', duracion }], creada, modificada }
//   - `archivo` es la `clave` del manifiesto (p. ej. "media/01ABC-3f2e.mp4").
//   - `duracion` (s) solo en imágenes; los vídeos duran lo que dure el archivo (null).
// `existe(archivo, tipo)` dice si el archivo está en el manifiesto del grupo.
// Todas devuelven { ok: true, ... } | { ok: false, error } y nunca lanzan por datos de usuario.
import { limpiarTexto } from './seguridad.js';

export const LIMITES = {
  MAX_PLAYLISTS: 100, MAX_ITEMS: 200, MAX_NOMBRE: 60,
  DURACION_POR_DEFECTO: 10, DURACION_MIN: 1, DURACION_MAX: 3600
};

const error = (mensaje) => ({ ok: false, error: mensaje });
const RE_VIDEO = /\.mp4$/i;
const RE_IMAGEN = /\.(jpe?g|png|webp)$/i;

function sanearItem(bruto, existe) {
  if (!bruto || typeof bruto !== 'object') return { error: 'Ítem no válido' };
  const archivo = typeof bruto.archivo === 'string' ? bruto.archivo.slice(0, 300) : '';
  if (!archivo) return { error: 'Falta el archivo' };
  const tipo = bruto.tipo === 'video' || bruto.tipo === 'imagen'
    ? bruto.tipo
    : (bruto.tipo == null ? (RE_VIDEO.test(archivo) ? 'video' : RE_IMAGEN.test(archivo) ? 'imagen' : null) : null);
  if (!tipo) return { error: `Tipo de ítem no válido («${String(bruto.tipo).slice(0, 20)}»)` };
  if (!existe(archivo, tipo)) return { error: `El archivo «${archivo.slice(0, 80)}» no está en la biblioteca del stand` };
  let duracion = null;
  if (tipo === 'imagen') {
    const n = bruto.duracion == null ? LIMITES.DURACION_POR_DEFECTO : Number(bruto.duracion);
    if (!Number.isFinite(n)) return { error: 'Duración no válida' };
    duracion = Math.min(LIMITES.DURACION_MAX, Math.max(LIMITES.DURACION_MIN, Math.round(n * 10) / 10));
  }
  return { item: { archivo, tipo, duracion } };
}

function sanearItems(brutos, existe) {
  if (!Array.isArray(brutos)) return error('La lista de ítems no es válida');
  if (brutos.length > LIMITES.MAX_ITEMS) return error(`Una playlist admite como máximo ${LIMITES.MAX_ITEMS} ítems`);
  const items = [];
  for (const b of brutos) {
    const r = sanearItem(b, existe);
    if (r.error) return error(r.error);
    items.push(r.item);
  }
  return { ok: true, items };
}

function nuevoId(usados) {
  let id;
  do {
    const b = crypto.getRandomValues(new Uint8Array(4));
    id = `pl-${[...b].map((x) => x.toString(16).padStart(2, '0')).join('')}`;
  } while (usados.has(id));
  return id;
}

// datos: { nombre, bucle?, items? } · todas: Map id → playlist
export function crearPlaylist(datos, todas, existe) {
  if (todas.size >= LIMITES.MAX_PLAYLISTS) return error(`Máximo ${LIMITES.MAX_PLAYLISTS} playlists`);
  const nombre = limpiarTexto(datos.nombre, LIMITES.MAX_NOMBRE);
  if (!nombre) return error('El nombre no puede estar vacío');
  const r = sanearItems(datos.items === undefined ? [] : datos.items, existe);
  if (!r.ok) return r;
  const ahora = Date.now();
  const p = { id: nuevoId(todas), nombre, bucle: datos.bucle === undefined ? true : !!datos.bucle, items: r.items, creada: ahora, modificada: ahora };
  return { ok: true, playlist: p };
}

// datos: cualquiera de { nombre, bucle, items }. Devuelve una copia modificada (no toca `p`).
export function editarPlaylist(p, datos, existe) {
  const cambios = {};
  if (datos.nombre !== undefined) {
    cambios.nombre = limpiarTexto(datos.nombre, LIMITES.MAX_NOMBRE);
    if (!cambios.nombre) return error('El nombre no puede estar vacío');
  }
  if (datos.bucle !== undefined) cambios.bucle = !!datos.bucle;
  if (datos.items !== undefined) {
    const r = sanearItems(datos.items, existe);
    if (!r.ok) return r;
    cambios.items = r.items;
  }
  return { ok: true, playlist: { ...p, ...cambios, modificada: Date.now() } };
}

// { orden: [índices] } (permutación completa) o { desde, hasta } (mueve un ítem)
export function reordenarPlaylist(p, datos) {
  const n = p.items.length;
  let items;
  if (Array.isArray(datos.orden)) {
    const o = datos.orden;
    const valido = o.length === n && o.every((i) => Number.isInteger(i) && i >= 0 && i < n) && new Set(o).size === n;
    if (!valido) return error('El orden debe ser una permutación de todos los ítems');
    items = o.map((i) => p.items[i]);
  } else {
    const { desde, hasta } = datos;
    if (![desde, hasta].every((x) => Number.isInteger(x) && x >= 0 && x < n)) return error('Posición no válida');
    items = [...p.items];
    items.splice(hasta, 0, items.splice(desde, 1)[0]);
  }
  return { ok: true, playlist: { ...p, items, modificada: Date.now() } };
}
