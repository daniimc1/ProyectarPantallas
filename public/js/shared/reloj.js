// Reloj sincronizado con la sala (sin NTP: los Fire TV pueden llevar la hora desviada).
// Toma varias muestras { t:'tiempo' } → { srv }, se queda con la de menor RTT y repite cada minuto.
// Script clásico: expone el global `Reloj`. Lo usan la tele y el mando.
const Reloj = (() => {
  const MUESTRAS = 5;
  let offset = 0;        // ms: hora del servidor - hora local
  let rtt = null;        // ms de la mejor muestra
  let sincronizado = false;
  let temporizador = null;
  let enCurso = false;

  async function unaMuestra(cliente) {
    if (!cliente.conectado) return null;
    const t0 = performance.now();
    try {
      const r = await cliente.pedir({ t: 'tiempo' }, 2000);
      const ida = performance.now() - t0;
      return Number.isFinite(r.srv) ? { rtt: ida, offset: r.srv + ida / 2 - Date.now() } : null;
    } catch {
      return null;
    }
  }

  async function sincronizar(cliente) {
    if (enCurso) return sincronizado;
    enCurso = true;
    try {
      let mejor = null;
      for (let i = 0; i < MUESTRAS; i++) {
        const m = await unaMuestra(cliente);
        if (m && (!mejor || m.rtt < mejor.rtt)) mejor = m;
        await new Promise((r) => setTimeout(r, 150));
      }
      if (mejor) {
        offset = mejor.offset;
        rtt = mejor.rtt;
        sincronizado = true;
      }
      return sincronizado;
    } finally {
      enCurso = false;
    }
  }

  // Sincroniza ya y luego cada minuto mientras haya conexión (llamar en cada conexión)
  function iniciar(cliente) {
    sincronizar(cliente);
    clearInterval(temporizador);
    temporizador = setInterval(() => { if (cliente.conectado) sincronizar(cliente); }, 60000);
  }

  return {
    iniciar,
    sincronizar,
    ahoraServidor: () => Date.now() + offset,
    aLocal: (tServidor) => tServidor - offset,
    get sincronizado() { return sincronizado; },
    get offset() { return offset; },
    get rtt() { return rtt; }
  };
})();
