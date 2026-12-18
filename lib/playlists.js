// Playlists persistentes (data/playlists.json).
//
// Playlist: { id, nombre, bucle, items: [{ archivo, tipo: 'video'|'imagen', duracion }], creada, modificada }
//   - `duracion` (segundos) solo aplica a imágenes; los vídeos duran lo que dure el archivo (duracion = null).
//   - Toda mutación valida contra la biblioteca (rutas seguras, el archivo debe existir) y avisa con `alCambiar`
//     (el servidor lo usa para enviar `playlists:lista` a los mandos).
// Las funciones devuelven { ok, ... } | { ok: false, error } y nunca lanzan por datos de usuario.
const crypto = require('crypto');
const path = require('path');
const { crearAlmacen } = require('./almacen-json');

const MAX_PLAYLISTS = 100;
const MAX_ITEMS = 200;
const MAX_NOMBRE = 60;
const DURACION_POR_DEFECTO = 10; // s, imágenes
const DURACION_MIN = 1;
const DURACION_MAX = 3600;

function limpiarTexto(valor, max) {
  if (typeof valor !== 'string') return '';
  return valor.replace(/[\x00-\x1f\x7f]/g, '').replace(/\s+/g, ' ').trim().slice(0, max);
}

const clonar = (v) => JSON.parse(JSON.stringify(v));
const error = (mensaje) => ({ ok: false, error: mensaje });

function crear({ dataDir, media, alCambiar = () => {} }) {
  const almacen = crearAlmacen(path.join(dataDir, 'playlists.json'), { playlists: {} });
  if (!almacen.datos.playlists || typeof almacen.datos.playlists !== 'object') almacen.datos.playlists = {};
  const todas = almacen.datos.playlists; // id -> playlist

  // Un ítem "en bruto" (de usuario o del disco) → ítem saneado, o { error }
  function sanearItem(bruto, comprobarArchivo) {
    if (!bruto || typeof bruto !== 'object') return { error: 'Ítem no válido' };
    const archivo = typeof bruto.archivo === 'string' ? bruto.archivo : '';
    // Si no se indica el tipo se deduce de la extensión
    const tipo = bruto.tipo === 'video' || bruto.tipo === 'imagen'
      ? bruto.tipo
      : (bruto.tipo === undefined || bruto.tipo === null ? (media.RE_VIDEO.test(archivo) ? 'video' : (media.RE_IMAGEN.test(archivo) ? 'imagen' : null)) : null);
    if (!tipo) return { error: `Tipo de ítem no válido («${String(bruto.tipo).slice(0, 20)}»)` };
    if (comprobarArchivo && !media.archivoValido(tipo === 'video' ? 'videos' : 'fondos', archivo)) {
      return { error: `El archivo «${archivo.slice(0, 80)}» no existe en la biblioteca` };
    }
    if (!archivo) return { error: 'Falta el archivo' };
    let duracion = null;
    if (tipo === 'imagen') {
      const n = bruto.duracion === undefined || bruto.duracion === null ? DURACION_POR_DEFECTO : Number(bruto.duracion);
      if (!Number.isFinite(n)) return { error: 'Duración no válida' };
      duracion = Math.min(DURACION_MAX, Math.max(DURACION_MIN, Math.round(n * 10) / 10));
    }
    return { item: { archivo, tipo, duracion } };
  }

  function sanearItems(brutos) {
    if (!Array.isArray(brutos)) return error('La lista de ítems no es válida');
    if (brutos.length > MAX_ITEMS) return error(`Una playlist admite como máximo ${MAX_ITEMS} ítems`);
    const items = [];
    for (const b of brutos) {
      const r = sanearItem(b, true);
      if (r.error) return error(r.error);
      items.push(r.item);
    }
    return { ok: true, items };
  }

  // Lo cargado del disco: se sanea sin exigir que los archivos existan (puede que aún no estén subidos)
  Object.keys(todas).forEach((id) => {
    const p = todas[id];
    if (!p || typeof p !== 'object' || !/^[\w-]{1,40}$/.test(id)) { delete todas[id]; return; }
    p.id = id;
    p.nombre = limpiarTexto(p.nombre, MAX_NOMBRE) || 'Playlist';
    p.bucle = p.bucle !== false;
    p.items = (Array.isArray(p.items) ? p.items : []).map((i) => sanearItem(i, false).item).filter(Boolean).slice(0, MAX_ITEMS);
    p.creada = p.creada || Date.now();
    p.modificada = p.modificada || p.creada;
  });

  function cambiado() {
    almacen.guardar();
    alCambiar();
  }

  const listar = () => Object.values(todas).sort((a, b) => a.creada - b.creada || a.id.localeCompare(b.id));
  const obtener = (id) => (typeof id === 'string' && Object.prototype.hasOwnProperty.call(todas, id) ? todas[id] : null);
  const noExiste = () => error('La playlist no existe');

  function nuevoId() {
    let id;
    do { id = `pl-${crypto.randomBytes(4).toString('hex')}`; } while (todas[id]);
    return id;
  }

  // datos: { nombre, bucle?, items? }
  function crearPlaylist(datos) {
    if (!datos || typeof datos !== 'object') return error('Datos no válidos');
    if (Object.keys(todas).length >= MAX_PLAYLISTS) return error(`Máximo ${MAX_PLAYLISTS} playlists`);
    const nombre = limpiarTexto(datos.nombre, MAX_NOMBRE);
    if (!nombre) return error('El nombre no puede estar vacío');
    const r = sanearItems(datos.items === undefined ? [] : datos.items);
    if (!r.ok) return r;
    const ahora = Date.now();
    const p = { id: nuevoId(), nombre, bucle: datos.bucle === undefined ? true : !!datos.bucle, items: r.items, creada: ahora, modificada: ahora };
    todas[p.id] = p;
    cambiado();
    return { ok: true, playlist: clonar(p) };
  }

  // datos: cualquiera de { nombre, bucle, items } (lo que no se envía no cambia)
  function editar(id, datos) {
    const p = obtener(id);
    if (!p) return noExiste();
    if (!datos || typeof datos !== 'object') return error('Datos no válidos');
    const cambios = {};
    if (datos.nombre !== undefined) {
      cambios.nombre = limpiarTexto(datos.nombre, MAX_NOMBRE);
      if (!cambios.nombre) return error('El nombre no puede estar vacío');
    }
    if (datos.bucle !== undefined) cambios.bucle = !!datos.bucle;
    if (datos.items !== undefined) {
      const r = sanearItems(datos.items);
      if (!r.ok) return r;
      cambios.items = r.items;
    }
    Object.assign(p, cambios, { modificada: Date.now() });
    cambiado();
    return { ok: true, playlist: clonar(p) };
  }

  // Dos formas: { orden: [índices] } (permutación completa) o { desde, hasta } (mueve un ítem de sitio)
  function reordenar(id, datos) {
    const p = obtener(id);
    if (!p) return noExiste();
    if (!datos || typeof datos !== 'object') return error('Datos no válidos');
    const n = p.items.length;
    let items;
    if (Array.isArray(datos.orden)) {
      const orden = datos.orden;
      const valido = orden.length === n && orden.every((i) => Number.isInteger(i) && i >= 0 && i < n) && new Set(orden).size === n;
      if (!valido) return error('El orden debe ser una permutación de todos los ítems');
      items = orden.map((i) => p.items[i]);
    } else {
      const { desde, hasta } = datos;
      if (!Number.isInteger(desde) || !Number.isInteger(hasta) || desde < 0 || hasta < 0 || desde >= n || hasta >= n) {
        return error('Posición no válida');
      }
      items = [...p.items];
      items.splice(hasta, 0, items.splice(desde, 1)[0]);
    }
    p.items = items;
    p.modificada = Date.now();
    cambiado();
    return { ok: true, playlist: clonar(p) };
  }

  function borrar(id) {
    if (!obtener(id)) return noExiste();
    delete todas[id];
    cambiado();
    return { ok: true };
  }

  // Si se borra un archivo de la biblioteca, se quita de todas las playlists. Devuelve cuántos ítems se quitaron.
  function limpiarMedia(carpeta, rel) {
    const tipo = carpeta === 'videos' ? 'video' : 'imagen';
    let quitados = 0;
    Object.values(todas).forEach((p) => {
      const antes = p.items.length;
      p.items = p.items.filter((i) => !(i.tipo === tipo && i.archivo === rel));
      if (p.items.length !== antes) { quitados += antes - p.items.length; p.modificada = Date.now(); }
    });
    if (quitados) cambiado();
    return quitados;
  }

  return {
    listar, obtener, crear: crearPlaylist, editar, reordenar, borrar, limpiarMedia,
    LIMITES: { MAX_ITEMS, MAX_NOMBRE, DURACION_MIN, DURACION_MAX, DURACION_POR_DEFECTO }
  };
}

module.exports = { crear };
