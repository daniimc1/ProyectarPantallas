// Configuración persistente del sistema (data/config.json).
//
// Por ahora guarda el RESPALDO (fallback): el archivo que cada tele reproduce en bucle, desde su caché local,
// cuando pierde la conexión con el servidor y no tiene nada en marcha.
//   fallback: { tipo: 'video' | 'imagen', archivo: '<ruta relativa en la biblioteca>' } | null
//
// Eventos:
//   servidor → teles   `config:fallback` ({tipo, archivo} | null)   al registrarse y al cambiar
//   servidor → mandos  `config:estado`   ({ fallback })               al autenticarse y al cambiar
const path = require('path');
const { crearAlmacen } = require('./almacen-json');

const CARPETA_DE_TIPO = { video: 'videos', imagen: 'fondos' };

function crear(io, { dataDir, media }) {
  const almacen = crearAlmacen(path.join(dataDir, 'config.json'), { fallback: null });
  const datos = almacen.datos;

  // Solo se comprueba la forma de lo cargado (si el archivo falta ahora, p. ej. un disco sin montar, no se borra la
  // configuración: se limpia únicamente cuando alguien elimina ese archivo desde el mando).
  const f = datos.fallback;
  datos.fallback = f && CARPETA_DE_TIPO[f.tipo] && typeof f.archivo === 'string' && f.archivo ? { tipo: f.tipo, archivo: f.archivo } : null;

  const publico = () => ({ fallback: datos.fallback });

  function difundir() {
    io.to('pantallas').emit('config:fallback', datos.fallback);
    io.to('mandos').emit('config:estado', publico());
  }

  // Marca un archivo como respaldo. `archivo` vacío / null = quitar el respaldo.
  function fijarFallback(tipo, archivo) {
    if (archivo === null || archivo === undefined || archivo === '') {
      datos.fallback = null;
    } else {
      if (!CARPETA_DE_TIPO[tipo]) return { ok: false, error: 'Tipo no válido (video o imagen)' };
      if (typeof archivo !== 'string') return { ok: false, error: 'Archivo no válido' };
      media.invalidar(); // por si se copió algo a mano en las carpetas
      const existe = media.manifiesto().archivos.some((a) => a.tipo === tipo && a.ruta === archivo);
      if (!existe) return { ok: false, error: 'El archivo no existe en la biblioteca' };
      datos.fallback = { tipo, archivo };
    }
    almacen.guardar();
    difundir();
    return { ok: true, fallback: datos.fallback };
  }

  // Si se borra el archivo de respaldo, se quita el respaldo
  function limpiarMedia(carpeta, rel) {
    const fb = datos.fallback;
    if (fb && fb.archivo === rel && CARPETA_DE_TIPO[fb.tipo] === carpeta) {
      datos.fallback = null;
      almacen.guardar();
      difundir();
    }
  }

  return {
    fallback: () => datos.fallback,
    estado: publico,
    fijarFallback,
    limpiarMedia,
    enviarATele: (socket) => socket.emit('config:fallback', datos.fallback),
    enviarAMando: (socket) => socket.emit('config:estado', publico())
  };
}

module.exports = { crear };
