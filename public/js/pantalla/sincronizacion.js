// Sincronización de la caché local con /api/manifest?grupo=<stand>&catalogo=todo (skill offline-kiosk-qa).
// Se guarda TODO el catálogo, no solo lo del stand. El último manifiesto bueno queda en localStorage: sin red se usa
// para saber si la copia está completa (nunca para borrar).
//
//  - La clave local es la `url` del archivo ("/" + clave del manifiesto). La clave incluye el etag de SharePoint:
//    un archivo modificado es OTRO archivo, así que basta con comparar claves (y tamaño, por seguridad).
//  - Borra de la caché lo que ya no está en el manifiesto, pero SOLO cuando lo nuevo se ha bajado bien (o si no
//    queda espacio), nunca ante un manifiesto vacío y nunca lo que esté en uso.
//  - Descarga lo nuevo de UNO en UNO, con una pausa entre archivos y jitter al arrancar, para que las 13+ teles de
//    un stand no saturen el router. Primero el archivo de respaldo y luego de menor a mayor.
//  - Publica su estado: 'iniciando' | 'descargando' | 'sincronizada' | 'error' (hechos/total = archivos en caché
//    de los que hay en el manifiesto). Un archivo solo se guarda si llega COMPLETO (tamaño exacto).
const Sync = (() => {
  const PAUSA_MS = 400;            // pausa (+ jitter) entre descargas
  const SONDEO_MS = 300000;        // relee el manifiesto aunque no llegue el aviso por la sala
  const CLAVE_MANIFIESTO = 'manifiestoBueno';
  const REINTENTO_MIN_MS = 15000;
  const REINTENTO_MAX_MS = 300000;
  const BYTES_POR_MS_MIN = 150;    // ~150 KB/s: velocidad mínima asumida para el plazo de una descarga

  const estado = { estado: 'iniciando', hechos: 0, total: 0, actual: null, error: null, manifiesto: null, bytes: 0, backend: null, videos: 0, videosTotal: 0 };
  const escuchas = [];
  let grupo = 'general';
  let conectado = () => true;
  let prioridad = () => null;
  let enUso = () => new Set();
  let corriendo = false;
  let repetir = false;
  let temporizador = null;
  let temporizadorReintento = null;
  let reintentoMs = REINTENTO_MIN_MS;
  let ultimoManifiesto = null;

  const esperar = (ms) => new Promise((r) => setTimeout(r, ms));

  function publicar(cambios) {
    Object.assign(estado, cambios);
    const copia = { ...estado };
    escuchas.forEach((f) => { try { f(copia); } catch { /* un oyente roto no debe parar la sincronización */ } });
  }

  async function descargar(a) {
    const ctl = new AbortController();
    const plazo = setTimeout(() => ctl.abort(), 60000 + a.size / BYTES_POR_MS_MIN);
    try {
      const resp = await fetch(a.url, { cache: 'no-store', signal: ctl.signal });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const blob = await resp.blob();
      if (blob.size !== a.size) throw new Error(`descarga incompleta (${blob.size}/${a.size} bytes)`);
      await Almacen.guardar(a.url, blob, { key: a.url, clave: a.clave, ruta: a.ruta, nombre: a.nombre, tipo: a.tipo, size: a.size, etag: a.etag });
    } finally {
      clearTimeout(plazo);
    }
  }

  function fallar(mensaje) {
    publicar({ estado: 'error', error: mensaje, actual: null });
    clearTimeout(temporizadorReintento);
    temporizadorReintento = setTimeout(() => solicitar(), reintentoMs);
    reintentoMs = Math.min(reintentoMs * 2, REINTENTO_MAX_MS);
  }

  // Cuántos archivos del manifiesto están completos en la caché
  function recuento(manifiesto, locales) {
    const alDia = (a) => { const l = locales.get(a.url); return !!l && l.size === a.size; };
    const listos = manifiesto.archivos.filter(alDia);
    return {
      alDia, total: manifiesto.archivos.length, hechos: listos.length,
      bytes: listos.reduce((s, a) => s + a.size, 0),
      videos: listos.filter((a) => a.tipo === 'video').length,
      videosTotal: manifiesto.archivos.filter((a) => a.tipo === 'video').length
    };
  }

  // Sin red: informa de la copia local según el último manifiesto bueno (sin borrar nada)
  async function informarCopiaLocal(motivo) {
    try {
      const guardado = JSON.parse(localStorage.getItem(CLAVE_MANIFIESTO));
      if (!guardado || !guardado.archivos.length) return fallar(motivo);
      const { alDia, ...r } = recuento(guardado, await Almacen.listar());
      if (r.hechos < r.total) { publicar(r); return fallar(motivo); }
      publicar({ ...r, manifiesto: guardado.version, estado: 'sincronizada', actual: null, error: null });
      clearTimeout(temporizadorReintento);
      temporizadorReintento = setTimeout(() => solicitar(), reintentoMs);
      reintentoMs = Math.min(reintentoMs * 2, REINTENTO_MAX_MS);
    } catch {
      fallar(motivo);
    }
  }

  async function unaPasada() {
    const backend = await Almacen.iniciar();
    if (!backend) {
      publicar({ estado: 'error', error: 'Sin almacenamiento local (ni Cache API ni IndexedDB)', backend: null });
      return; // sin reintentos: no va a cambiar
    }
    estado.backend = backend; // viaja con la próxima publicación

    let manifiesto;
    try {
      const resp = await fetch(`/api/manifest?grupo=${encodeURIComponent(grupo)}&catalogo=todo`, { cache: 'no-store' });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      manifiesto = await resp.json();
      if (!manifiesto || !Array.isArray(manifiesto.archivos)) throw new Error('manifiesto no válido');
    } catch (err) {
      return informarCopiaLocal(`No se pudo leer el manifiesto: ${err.message}`);
    }
    ultimoManifiesto = manifiesto;

    let locales;
    try {
      locales = await Almacen.listar();
    } catch (err) {
      return fallar(`Caché ilegible: ${err.message}`);
    }

    // Un manifiesto vacío con copias locales es sospechoso (bucket sin manifest.json o dañado): no se toca nada
    if (!manifiesto.archivos.length && locales.size) return fallar('Manifiesto vacío: se conserva la copia local');
    try { localStorage.setItem(CLAVE_MANIFIESTO, JSON.stringify(manifiesto)); } catch { /* sin localStorage */ }

    // 1) Borrado de lo que sobra (se llama solo tras bajar todo lo nuevo, o si no queda espacio)
    const enManifiesto = new Map(manifiesto.archivos.map((a) => [a.url, a]));
    const limpiar = async () => {
      const usados = enUso();
      for (const clave of [...locales.keys()]) {
        if (enManifiesto.has(clave) || usados.has(clave)) continue;
        try { await Almacen.borrar(clave); locales.delete(clave); } catch (err) { console.warn('[sync] no se pudo borrar', clave, err); }
      }
    };

    // 2) Qué falta. Primero el archivo de respaldo y luego los pequeños (la tele es útil antes).
    let { alDia, total, hechos, bytes, videos, videosTotal } = recuento(manifiesto, locales);
    const urlPrioritaria = prioridad();
    const pendientes = manifiesto.archivos.filter((a) => !alDia(a))
      .sort((a, b) => (b.url === urlPrioritaria) - (a.url === urlPrioritaria) || a.size - b.size);
    publicar({
      manifiesto: manifiesto.version, total, hechos, bytes, videos, videosTotal, actual: null, error: null,
      estado: pendientes.length ? 'descargando' : 'sincronizada'
    });
    if (!pendientes.length) { reintentoMs = REINTENTO_MIN_MS; await limpiar(); return; }

    // 3) Descarga secuencial
    const errores = [];
    for (const a of pendientes) {
      if (repetir) break; // llegó otro aviso (manifiesto cambiado): se vuelve a leer antes de seguir
      publicar({ actual: a.nombre || a.ruta });
      try {
        await descargar(a);
        hechos++;
        bytes += a.size;
        if (a.tipo === 'video') videos++;
        publicar({ hechos, bytes, videos });
      } catch (err) {
        const sinEspacio = err && (err.name === 'QuotaExceededError' || /quota/i.test(String(err.message)));
        errores.push(`${a.nombre || a.ruta}: ${sinEspacio ? 'sin espacio en el dispositivo' : (err && err.message) || 'error'}`);
        if (sinEspacio) { await limpiar(); break; } // se libera lo viejo y se reintenta más tarde
      }
      await esperar(PAUSA_MS + Math.random() * PAUSA_MS);
    }

    if (errores.length) {
      fallar(errores[0] + (errores.length > 1 ? ` (+${errores.length - 1} más)` : ''));
    } else if (!repetir) {
      await limpiar();
      reintentoMs = REINTENTO_MIN_MS;
      publicar({ estado: 'sincronizada', actual: null, error: null });
    }
  }

  async function ciclo() {
    if (corriendo) { repetir = true; return; }
    corriendo = true;
    try {
      do {
        repetir = false;
        try { await unaPasada(); } catch (err) { fallar(`Error inesperado: ${(err && err.message) || err}`); }
      } while (repetir);
    } finally {
      corriendo = false;
    }
  }

  // Pide una sincronización. `jitterMaxMs` reparte en el tiempo a las teles que reciben el mismo aviso a la vez.
  function solicitar(jitterMaxMs = 0) {
    clearTimeout(temporizador);
    clearTimeout(temporizadorReintento);
    temporizador = setTimeout(() => { temporizador = null; ciclo(); }, Math.random() * jitterMaxMs);
  }

  // opciones: grupo · conectado() · prioridad() → url a bajar primero · enUso() → Set de urls que no se deben borrar
  function iniciar(opciones = {}) {
    if (opciones.grupo) grupo = opciones.grupo;
    if (opciones.conectado) conectado = opciones.conectado;
    if (opciones.prioridad) prioridad = opciones.prioridad;
    if (opciones.enUso) enUso = opciones.enUso;
    setInterval(() => { if (conectado()) solicitar(); }, SONDEO_MS);
  }

  return {
    iniciar,
    solicitar,
    alCambiar: (fn) => { escuchas.push(fn); },
    get estado() { return { ...estado }; },
    get manifiesto() { return ultimoManifiesto; }
  };
})();
