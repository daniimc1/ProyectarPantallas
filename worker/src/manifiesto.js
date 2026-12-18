// Manifiesto de medios (manifest.json en la raíz de R2) y su filtrado por grupo/stand.
//
// manifest.json: { version, generado, archivos: [{ clave, url, nombre, ruta, tipo, size, etag, mtime, grupos, mini? }] }
// `mini` es la clave de la miniatura .webp (solo la usa el mando; las teles no la descargan).
// Un archivo va a un grupo si sus `grupos` incluyen "all" o ese grupo. La versión filtrada se recalcula por grupo:
// así un cambio en Stand-02 no despierta a las teles del Stand-01.

export const RE_GRUPO = /^[a-z0-9-]{1,40}$/;
export const CLAVE_MANIFIESTO = 'manifest.json';

const VACIO = { version: 'vacio', generado: null, archivos: [] };

export async function sha1Hex(texto) {
  const buf = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(texto));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Lee manifest.json de R2. Si no existe todavía (antes de la primera sincronización) o está dañado → vacío.
export async function leerManifiesto(bucket) {
  const obj = await bucket.get(CLAVE_MANIFIESTO);
  if (!obj) return VACIO;
  try {
    const m = await obj.json();
    return m && Array.isArray(m.archivos) ? m : VACIO;
  } catch {
    return VACIO;
  }
}

export async function filtrar(manifiesto, grupo) {
  const archivos = manifiesto.archivos.filter((a) => Array.isArray(a.grupos) && (a.grupos.includes('all') || a.grupos.includes(grupo)));
  const huella = archivos.map((a) => `${a.clave}|${a.size}|${a.etag}|${a.mini || ''}`).sort().join('\n');
  return { version: (await sha1Hex(`${grupo}\n${huella}`)).slice(0, 12), generado: manifiesto.generado, archivos };
}
