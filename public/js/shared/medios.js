// Utilidades de medios compartidas por la tele y el mando. Script clásico: expone el global `Medios`.
// Los archivos se identifican por la `clave` del manifiesto (p. ej. "media/mock-generico-demo-a-8a1f5cf54b.mp4");
// su URL es "/" + clave. Esa URL es también la clave de la caché local (Almacen).
const Medios = (() => {
  const url = (clave) => `/${String(clave).split('/').map(encodeURIComponent).join('/')}`;

  // Grupo/stand de este dispositivo: ?grupo= (se recuerda) → localStorage → 'general'
  function grupo() {
    const limpiar = (s) => String(s || '').toLowerCase().trim().replace(/[^a-z0-9-]/g, '').slice(0, 40);
    let g = '';
    try { g = limpiar(new URLSearchParams(location.search).get('grupo')); } catch { /* ignorar */ }
    try {
      if (g) localStorage.setItem('grupo', g);
      else g = limpiar(localStorage.getItem('grupo'));
    } catch { /* sin localStorage */ }
    return g || 'general';
  }

  return { url, grupo };
})();
