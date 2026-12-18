// Identidad de la tele. Prioridad: ?id= en la URL → fully.getDeviceId() (Fully Kiosk) → UUID en localStorage.
const Identidad = (() => {
  const CLAVE = 'pantallaId';
  const limpiar = (s) => String(s || '').toLowerCase().replace(/[^\w-]/g, '').slice(0, 40);

  function aleatorio() {
    const bytes = new Uint8Array(6);
    if (typeof crypto !== 'undefined' && crypto.getRandomValues) crypto.getRandomValues(bytes);
    else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    return `p-${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
  }

  // Devuelve { id, origen }: origen = 'url' | 'fully' | 'local' | 'temporal' (sin localStorage: cambiará al recargar)
  function resolver() {
    try {
      const deUrl = limpiar(new URLSearchParams(location.search).get('id'));
      if (deUrl) return { id: deUrl, origen: 'url' };
    } catch { /* sin URL utilizable */ }

    try {
      if (typeof window !== 'undefined' && window.fully && typeof window.fully.getDeviceId === 'function') {
        const deFully = limpiar(window.fully.getDeviceId());
        if (deFully) return { id: `fully-${deFully}`.slice(0, 40), origen: 'fully' };
      }
    } catch { /* interfaz JavaScript de Fully desactivada */ }

    try {
      let guardado = limpiar(localStorage.getItem(CLAVE));
      if (!guardado) {
        guardado = aleatorio();
        localStorage.setItem(CLAVE, guardado);
      }
      return { id: guardado, origen: 'local' };
    } catch {
      return { id: aleatorio(), origen: 'temporal' };
    }
  }

  return { resolver };
})();
