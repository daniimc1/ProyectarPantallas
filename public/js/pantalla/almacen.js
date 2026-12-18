// Almacén local de medios (caché offline de la tele).
//
// IMPORTANTE: la Cache API (`window.caches`) solo existe en "contextos seguros" (HTTPS o localhost). Las teles
// cargan la página por HTTP sobre una IP de la LAN (http://192.168.x.x:3000), donde `caches` es undefined.
// Por eso hay dos motores con la misma interfaz y se elige el primero disponible:
//   1. 'cache-api'  → Cache API (si el contexto es seguro)
//   2. 'indexeddb'  → IndexedDB con Blobs (funciona en HTTP sobre IP: es el que usan los Fire Stick)
// Se puede forzar uno con ?cache=idb  o  ?cache=cache  en la URL de la tele (para pruebas).
//
// Interfaz común: listar() → Map<clave, meta> · guardar(clave, blob, meta) · obtener(clave) → Blob|null · borrar(clave)
// La clave es la URL del archivo (p. ej. "/videos/promo.mp4"). meta = { key, ruta, tipo, size, mtime }.
// Un archivo solo se guarda cuando está COMPLETO (blob entero): nunca hay medios a medias en la caché.
const Almacen = (() => {
  const NOMBRE_DB = 'pantallas-medios';
  const NOMBRE_CACHE = 'pantallas-medios-v1';

  function motorCacheApi() {
    const abrir = () => self.caches.open(NOMBRE_CACHE);
    // La meta viaja en una cabecera (los nombres con tildes/ñ hay que codificarlos: solo admite ASCII)
    const codificar = (meta) => encodeURIComponent(JSON.stringify(meta));
    const decodificar = (txt) => JSON.parse(decodeURIComponent(txt));
    return {
      nombre: 'cache-api',
      probar: abrir,
      async listar() {
        const cache = await abrir();
        const mapa = new Map();
        for (const req of await cache.keys()) {
          const resp = await cache.match(req);
          try {
            const meta = decodificar(resp.headers.get('x-meta'));
            mapa.set(meta.key, meta);
          } catch {
            await cache.delete(req); // entrada sin meta legible: se descarta
          }
        }
        return mapa;
      },
      async guardar(clave, blob, meta) {
        const cache = await abrir();
        await cache.put(clave, new Response(blob, {
          headers: { 'Content-Type': blob.type || 'application/octet-stream', 'x-meta': codificar(meta) }
        }));
      },
      async obtener(clave) {
        const cache = await abrir();
        const resp = await cache.match(clave);
        return resp ? resp.blob() : null;
      },
      async borrar(clave) {
        const cache = await abrir();
        await cache.delete(clave);
      }
    };
  }

  function motorIndexedDB() {
    let promesaDb = null;
    const abrirDb = () => promesaDb || (promesaDb = new Promise((ok, ko) => {
      const rq = indexedDB.open(NOMBRE_DB, 1);
      rq.onupgradeneeded = () => {
        rq.result.createObjectStore('meta', { keyPath: 'key' }); // lista ligera (sin blobs)
        rq.result.createObjectStore('blobs');                    // clave → Blob
      };
      rq.onsuccess = () => ok(rq.result);
      rq.onerror = () => { promesaDb = null; ko(rq.error); };
    }));
    const pedir = (rq) => new Promise((ok, ko) => { rq.onsuccess = () => ok(rq.result); rq.onerror = () => ko(rq.error); });
    // Una transacción de escritura: meta y blob se confirman juntos o ninguno
    const escribir = async (fn) => {
      const db = await abrirDb();
      return new Promise((ok, ko) => {
        const t = db.transaction(['meta', 'blobs'], 'readwrite');
        fn(t.objectStore('meta'), t.objectStore('blobs'));
        t.oncomplete = () => ok();
        t.onerror = () => ko(t.error);
        t.onabort = () => ko(t.error || new Error('transacción abortada'));
      });
    };
    return {
      nombre: 'indexeddb',
      probar: abrirDb,
      async listar() {
        const db = await abrirDb();
        const metas = await pedir(db.transaction('meta').objectStore('meta').getAll());
        return new Map(metas.map((m) => [m.key, m]));
      },
      guardar: (clave, blob, meta) => escribir((metas, blobs) => { blobs.put(blob, clave); metas.put(meta); }),
      async obtener(clave) {
        const db = await abrirDb();
        const blob = await pedir(db.transaction('blobs').objectStore('blobs').get(clave));
        return blob || null;
      },
      borrar: (clave) => escribir((metas, blobs) => { metas.delete(clave); blobs.delete(clave); })
    };
  }

  let motor = null;
  let promesaInicio = null;

  // Elige y abre el motor. Devuelve su nombre, o null si no hay ninguno (entonces todo se sirve desde la red).
  function iniciar() {
    if (promesaInicio) return promesaInicio;
    promesaInicio = (async () => {
      let forzado = null;
      try { forzado = new URLSearchParams(location.search).get('cache'); } catch { /* ignorar */ }
      const candidatos = [];
      if (forzado !== 'idb' && self.caches) candidatos.push(motorCacheApi);
      if (forzado !== 'cache' && self.indexedDB) candidatos.push(motorIndexedDB);
      for (const crear of candidatos) {
        const m = crear();
        try {
          await m.probar();
          motor = m;
          break;
        } catch (err) {
          console.warn(`[almacen] ${m.nombre} no disponible:`, err && err.message);
        }
      }
      // Pide que el navegador no expulse la caché cuando falte espacio (solo existe en contextos seguros)
      try { if (motor && navigator.storage && navigator.storage.persist) navigator.storage.persist(); } catch { /* ignorar */ }
      return motor ? motor.nombre : null;
    })();
    return promesaInicio;
  }

  // Las operaciones esperan a que el motor esté listo; sin motor, listar() devuelve vacío y obtener() null.
  const conMotor = (fn, vacio) => async (...args) => (await iniciar(), motor ? fn(motor, ...args) : vacio());

  return {
    iniciar,
    get nombre() { return motor ? motor.nombre : null; },
    listar: conMotor((m) => m.listar(), () => new Map()),
    guardar: conMotor((m, clave, blob, meta) => m.guardar(clave, blob, meta), () => { throw new Error('Sin almacenamiento local'); }),
    obtener: conMotor((m, clave) => m.obtener(clave), () => null),
    borrar: conMotor((m, clave) => m.borrar(clave), () => undefined)
  };
})();
