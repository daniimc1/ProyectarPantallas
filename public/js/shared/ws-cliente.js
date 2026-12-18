// Cliente WebSocket de la sala del stand (tele y mando). Script clásico: expone el global `WsCliente`.
//
//   const c = WsCliente.crear({ grupo: 'stand-01', rol: 'pantalla' });
//   c.on('estado', (m) => …)          // mensajes { t: 'estado', … } de la sala
//   c.alConectar(() => …) · c.alDesconectar(() => …)
//   c.enviar({ t: 'latido', … })      // false si no hay conexión (no se encola: las teles reenvían su estado al volver)
//   await c.pedir({ t: 'orden', … })  // respuesta con el mismo `rid` (rechaza por plazo o desconexión)
//
// Fiabilidad (skill offline-kiosk-qa):
//   - Reconexión con backoff exponencial y jitter: 1 s → 30 s. Al volver la red del navegador, reintenta ya.
//   - Ping de aplicación cada 10 s ('{"t":"ping"}' → '{"t":"pong"}', la sala responde sin despertarse).
//   - Socket zombi: si en 25 s no llega NINGÚN mensaje (ni pong), se cierra y se reabre.
const WsCliente = (() => {
  const PING_MS = 10000;
  const ZOMBI_MS = 25000;
  const ESPERA_MIN_MS = 1000;
  const ESPERA_MAX_MS = 30000;
  const PLAZO_PETICION_MS = 8000;

  function crear({ grupo, rol, ruta = '/ws' }) {
    const oyentes = new Map();      // t → [fn]
    const alAbrir = [];
    const alCerrar = [];
    const pendientes = new Map();   // rid → { ok, ko, plazo }
    let ws = null;
    let conectado = false;
    let intentos = 0;
    let rid = 0;
    let ultimoMensaje = 0;
    let tPing = null;
    let tReconexion = null;
    let parado = false;

    const url = () => {
      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      return `${proto}//${location.host}${ruta}?grupo=${encodeURIComponent(grupo)}&rol=${encodeURIComponent(rol)}`;
    };

    const llamar = (lista, ...args) => lista.forEach((fn) => { try { fn(...args); } catch (err) { console.error('[ws] oyente', err); } });

    function abrir() {
      clearTimeout(tReconexion);
      if (parado) return;
      let s;
      try { s = new WebSocket(url()); } catch (err) { console.warn('[ws] no se pudo abrir', err); return programar(); }
      ws = s;
      s.onopen = () => {
        if (ws !== s) return;
        conectado = true;
        intentos = 0;
        ultimoMensaje = Date.now();
        clearInterval(tPing);
        tPing = setInterval(vigilar, PING_MS);
        llamar(alAbrir);
      };
      s.onmessage = (ev) => {
        if (ws !== s) return;
        ultimoMensaje = Date.now();
        let m;
        try { m = JSON.parse(ev.data); } catch { return; }
        if (!m || typeof m.t !== 'string') return;
        if (m.rid !== undefined && pendientes.has(m.rid)) {
          const p = pendientes.get(m.rid);
          pendientes.delete(m.rid);
          clearTimeout(p.plazo);
          p.ok(m);
        }
        const lista = oyentes.get(m.t);
        if (lista) llamar(lista, m);
      };
      s.onclose = () => cerrado(s);
      s.onerror = () => { /* llega también onclose */ };
    }

    function cerrado(s) {
      if (ws !== s) return;
      ws = null;
      clearInterval(tPing);
      const estaba = conectado;
      conectado = false;
      for (const [id, p] of pendientes) { clearTimeout(p.plazo); p.ko(new Error('desconectado')); pendientes.delete(id); }
      if (estaba) llamar(alCerrar);
      programar();
    }

    function programar() {
      if (parado) return;
      clearTimeout(tReconexion);
      const base = Math.min(ESPERA_MAX_MS, ESPERA_MIN_MS * 2 ** intentos);
      intentos = Math.min(intentos + 1, 10);
      tReconexion = setTimeout(abrir, base / 2 + Math.random() * base / 2); // jitter: no todas las teles a la vez
    }

    // Ping periódico y detección de socket zombi (Wi-Fi caído sin evento de cierre)
    function vigilar() {
      if (!ws || !conectado) return;
      if (Date.now() - ultimoMensaje > ZOMBI_MS) {
        console.warn('[ws] sin respuesta de la sala: se reabre la conexión');
        const s = ws;
        try { s.close(4000, 'zombi'); } catch { /* ignorar */ }
        cerrado(s); // no esperar al cierre TCP, que puede tardar minutos
        return;
      }
      try { ws.send('{"t":"ping"}'); } catch { /* se cerrará */ }
    }

    function enviar(m) {
      if (!ws || !conectado) return false;
      try { ws.send(JSON.stringify(m)); return true; } catch { return false; }
    }

    function pedir(m, plazoMs = PLAZO_PETICION_MS) {
      return new Promise((ok, ko) => {
        const id = ++rid;
        if (!enviar({ ...m, rid: id })) return ko(new Error('sin conexión'));
        const plazo = setTimeout(() => { pendientes.delete(id); ko(new Error('sin respuesta')); }, plazoMs);
        pendientes.set(id, { ok, ko, plazo });
      });
    }

    // La red del dispositivo vuelve: reintentar sin esperar al backoff
    window.addEventListener('online', () => { if (!conectado) { intentos = 0; abrir(); } });

    abrir();

    return {
      on(t, fn) { if (!oyentes.has(t)) oyentes.set(t, []); oyentes.get(t).push(fn); },
      alConectar(fn) { alAbrir.push(fn); if (conectado) fn(); },
      alDesconectar(fn) { alCerrar.push(fn); },
      enviar,
      pedir,
      cerrar() { parado = true; clearTimeout(tReconexion); clearInterval(tPing); if (ws) ws.close(1000); },
      get conectado() { return conectado; },
      grupo,
      rol
    };
  }

  return { crear };
})();
