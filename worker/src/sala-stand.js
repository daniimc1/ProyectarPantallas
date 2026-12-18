// SalaStand: un Durable Object por grupo/stand (`?grupo=stand-01`). Sustituye a Socket.io + lib/pantallas.js,
// lib/playlists.js y lib/config.js del servidor Node.
//
// WebSockets nativos con hibernación: la sala puede dormirse entre mensajes sin cortar las conexiones. Por eso todo
// lo que debe sobrevivir a la hibernación vive en el almacenamiento (fichas, playlists, respaldo) o en el
// "attachment" de cada socket (rol, id de la tele, latido, estado de caché, progreso de playlist).
//
// Protocolo: mensajes JSON { t: '<tipo>', ...datos, rid? }. Una petición con `rid` recibe { t: 'res', rid, ok, ... }.
//   Cualquiera → sala:  tiempo {rid} → { t:'tiempo', rid, srv }          (sincronización de reloj)
//                        '{"t":"ping"}' → '{"t":"pong"}'                  (auto-respuesta, no despierta la sala)
//   Tele → sala:   hola {id, origen, version} · latido {modo, archivo, posicion, rtt, offset, version}
//                  cache {estado, hechos, total, actual, error, manifiesto, bytes, backend}
//                  pl-progreso {startAt, indice, ciclo} · pl-fin {startAt} · video-fin {archivo}
//   Sala → tele:   bienvenida {grupo, srv, version} · ficha {id, nombre, grupo} · estado {...} · fallback {tipo, archivo}|null
//                  manifest {version} · identificar {id, nombre, grupo, ms}
//   Mando → sala:  auth {pin} · orden {tele, accion, ...} · renombrar {id, nombre} · olvidar {id}
//                  fallback {tipo, archivo} · pl-crear · pl-editar · pl-reordenar · pl-borrar
//   Sala → mando:  bienvenida {grupo, srv, requierePin} · auth-ok · auth-error · teles [...] · estados {...}
//                  playlists [...] · config {fallback} · medios {version, archivos}
//   PIN: tras 5 fallos seguidos de una IP en la sala (20 sumando salas), `res` y `auth-error` llevan `error` y
//   `retryAfter` (segundos) y no se acepta ni el PIN correcto hasta que pasen. Los mandos ya conectados siguen.
//   Destino `tele`: <id> | 'todas' | [<id>, ...]
import { DurableObject } from 'cloudflare:workers';
import { RE_GRUPO, leerManifiesto, filtrar } from './manifiesto.js';
import { pinValido, requierePin, limpiarTexto, ipDe, errorBloqueo, SALA_PIN } from './seguridad.js';
import { LIBRES_SALA, LIBRES_IP, segundosRestantes, trasFallo } from './bloqueo-pin.mjs';
import { crearPlaylist, editarPlaylist, reordenarPlaylist } from './playlists.js';

const MAX_MENSAJE = 16 * 1024;
const RAFAGA_MS = 100;               // agrupa los avisos a los mandos
const IDENTIFICAR_MS = 3000;
const ARRANQUE_MS = 1500;            // margen entre la orden y el arranque sincronizado
const STARTAT_MAX_FUTURO_MS = 60000;
const STARTAT_MAX_PASADO_MS = 24 * 3600 * 1000;
const MAX_NOMBRE = 40;
const RE_ID = /^[\w-]{1,40}$/;
const ESTADOS_CACHE = ['iniciando', 'descargando', 'sincronizada', 'error'];

// modo: 'reposo' | 'video' | 'playlist'.  espera: { tipo, archivo } | null (= logo).
// Posición del vídeo = (ahora - horaInicio) / 1000.  playlist: copia { id, nombre, bucle, items, startAt }.
const estadoPorDefecto = () => ({ modo: 'reposo', archivo: null, horaInicio: 0, pausado: false, segundoPausado: 0, volumen: 1, mute: false, espera: null, playlist: null, ajuste: 'cover', salto: 0 });
const clonar = (v) => JSON.parse(JSON.stringify(v));
const num = (v) => (Number.isFinite(v) ? v : null);
const texto = (v, max) => (typeof v === 'string' && v ? v.replace(/[\x00-\x1f\x7f]/g, '').slice(0, max) : null);

export class SalaStand extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.grupo = null;
    this.fichas = new Map();     // id → { estado, nombre, creada, ultimaVez, origenId, ua }
    this.playlists = new Map();  // id → playlist
    this.fallback = null;        // { tipo, archivo } | null
    this.intentos = new Map();   // ip → { fallos, hasta }: PIN fallidos (persisten: clave pin:<ip>)
    this.medios = null;          // manifiesto filtrado del grupo + porClave
    this.conexionPrevia = new Map();
    this.sucio = { teles: false, estados: false };
    this.temporizador = null;
    this.umbralInestable = Number(env.LATIDO_INESTABLE_MS) || 20000;
    this.barridoMs = Number(env.LATIDO_BARRIDO_MS) || 5000;

    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"t":"ping"}', '{"t":"pong"}'));
    ctx.blockConcurrencyWhile(async () => {
      for (const [clave, valor] of await ctx.storage.list()) {
        if (clave === 'grupo') this.grupo = valor;
        else if (clave === 'fallback') this.fallback = valor;
        else if (clave.startsWith('tv:')) this.fichas.set(clave.slice(3), { ...valor, estado: { ...estadoPorDefecto(), ...valor.estado } });
        else if (clave.startsWith('pl:')) this.playlists.set(clave.slice(3), valor);
        else if (clave.startsWith('pin:')) this.intentos.set(clave.slice(4), valor);
      }
    });
  }

  // ---------------------------------------------------------------------------------------------
  // HTTP: /ws (upgrade) y /aviso-manifiesto (lo llama el Worker tras una sincronización)
  // ---------------------------------------------------------------------------------------------
  async fetch(request) {
    const url = new URL(request.url);
    const grupo = url.searchParams.get('grupo') || '';
    if (!RE_GRUPO.test(grupo)) return new Response('grupo no válido', { status: 400 });
    await this.fijarGrupo(grupo);

    if (url.pathname === '/aviso-manifiesto') {
      await this.actualizarMedios();
      return Response.json({ ok: true, version: this.medios.version });
    }

    if (url.pathname === '/ws') {
      if (request.headers.get('Upgrade') !== 'websocket') return new Response('Se esperaba WebSocket', { status: 426 });
      const rol = url.searchParams.get('rol') === 'pantalla' ? 'pantalla' : 'mando';
      const { 0: cliente, 1: servidor } = new WebSocketPair();
      this.ctx.acceptWebSocket(servidor, [rol]);
      const autorizado = rol === 'mando' && !requierePin(this.env);
      servidor.serializeAttachment({ rol, ip: ipDe(request), id: null, aut: autorizado, latido: 0, cache: null, prog: null, salud: null });
      this.enviar(servidor, {
        t: 'bienvenida', grupo, srv: Date.now(), version: this.versionApp(),
        requierePin: rol === 'mando' ? requierePin(this.env) : undefined
      });
      if (autorizado) await this.abrirPanel(servidor);
      return new Response(null, { status: 101, webSocket: cliente });
    }
    return new Response('No encontrado', { status: 404 });
  }

  // Versión desplegada del Worker (y de los assets): si cambia, las teles se recargan en un hueco.
  // APP_VERSION (var) tiene prioridad, útil en local para forzar una recarga.
  versionApp() {
    const meta = this.env.CF_VERSION_METADATA;
    return String(this.env.APP_VERSION || (meta && meta.id) || 'dev').slice(0, 40);
  }

  async fijarGrupo(grupo) {
    if (this.grupo === grupo) return;
    this.grupo = grupo;
    await this.ctx.storage.put('grupo', grupo);
    // Marca la sala como existente para que la sincronización sepa a qué salas avisar
    try { await this.env.MEDIA_BUCKET.put(`salas/${grupo}`, String(Date.now())); } catch (err) { console.warn('[sala] marca R2', err); }
  }

  // ---------------------------------------------------------------------------------------------
  // Mensajes
  // ---------------------------------------------------------------------------------------------
  async webSocketMessage(ws, mensaje) {
    if (typeof mensaje !== 'string' || mensaje.length > MAX_MENSAJE) return;
    let d;
    try { d = JSON.parse(mensaje); } catch { return; }
    if (!d || typeof d !== 'object' || typeof d.t !== 'string') return;
    const a = ws.deserializeAttachment() || {};

    if (d.t === 'tiempo') return this.enviar(ws, { t: 'tiempo', rid: d.rid, srv: Date.now() });

    try {
      if (a.rol === 'pantalla') await this.mensajeTele(ws, a, d);
      else await this.mensajeMando(ws, a, d);
    } catch (err) {
      console.error('[sala] error procesando', d.t, err);
      if (d.rid !== undefined) this.enviar(ws, { t: 'res', rid: d.rid, ok: false, error: 'Error interno' });
    }
  }

  async webSocketClose(ws, code) {
    this.cerrado(ws);
    try { ws.close(code === 1005 || code === 1006 ? 1000 : code, 'adiós'); } catch { /* ya cerrado */ }
  }

  async webSocketError(ws) {
    this.cerrado(ws);
  }

  cerrado(ws) {
    const a = ws.deserializeAttachment() || {};
    if (a.rol !== 'pantalla' || !a.id) return;
    const f = this.fichas.get(a.id);
    if (f && !this.socketsTele(a.id, ws).length) {
      f.ultimaVez = Date.now();
      this.guardarFicha(a.id);
    }
    this.refrescarConexion(a.id, ws);
  }

  // --- Tele ----------------------------------------------------------------------------------------
  async mensajeTele(ws, a, d) {
    if (d.t === 'hola') return this.registrar(ws, a, d);
    const id = a.id;
    const f = id && this.fichas.get(id);
    if (!f) return; // sin `hola` previo no se acepta nada más
    const e = f.estado;

    switch (d.t) {
      case 'latido':
        a.latido = Date.now();
        a.salud = {
          modo: texto(d.modo, 20), archivo: texto(d.archivo, 300), posicion: num(d.posicion),
          rtt: num(d.rtt), offset: num(d.offset), version: texto(d.version, 20)
        };
        ws.serializeAttachment(a);
        this.refrescarConexion(id);
        break;

      case 'cache': {
        const entero = (v, max) => (Number.isFinite(v) ? Math.max(0, Math.min(max, Math.round(v))) : 0);
        const nuevo = {
          estado: ESTADOS_CACHE.includes(d.estado) ? d.estado : 'error',
          hechos: entero(d.hechos, 1e6), total: entero(d.total, 1e6),
          actual: texto(d.actual, 200), error: texto(d.error, 200),
          manifiesto: texto(d.manifiesto, 20), bytes: entero(d.bytes, 1e13), backend: texto(d.backend, 20)
        };
        if (JSON.stringify(nuevo) === JSON.stringify(a.cache)) return;
        a.cache = nuevo;
        ws.serializeAttachment(a);
        this.marcar('teles');
        break;
      }

      case 'pl-progreso': {
        if (e.modo !== 'playlist' || !e.playlist || d.startAt !== e.playlist.startAt) return;
        if (!Number.isInteger(d.indice) || d.indice < 0 || d.indice >= e.playlist.items.length) return;
        const ciclo = Number.isInteger(d.ciclo) && d.ciclo >= 0 ? Math.min(d.ciclo, 1e9) : 0;
        const p = a.prog;
        if (p && p.startAt === d.startAt && p.indice === d.indice && p.ciclo === ciclo) return;
        a.prog = { startAt: d.startAt, indice: d.indice, ciclo };
        ws.serializeAttachment(a);
        this.marcar('estados');
        break;
      }

      case 'pl-fin': // playlist sin bucle terminada → reposo
        if (e.modo !== 'playlist' || !e.playlist || e.playlist.bucle || d.startAt !== e.playlist.startAt) return;
        e.modo = 'reposo';
        this.quitarPlaylist(e);
        this.emitirEstado(id);
        break;

      case 'video-fin':
        if (e.modo === 'video' && e.archivo === d.archivo) {
          e.modo = 'reposo';
          e.archivo = null;
          this.emitirEstado(id);
        }
        break;
    }
  }

  async registrar(ws, a, d) {
    const id = d.id;
    if (typeof id !== 'string' || !RE_ID.test(id)) return;
    if (a.id && a.id !== id) this.cerrado(ws); // el mismo socket cambia de id
    let f = this.fichas.get(id);
    if (!f) {
      f = { estado: estadoPorDefecto(), nombre: this.nombrePorDefecto(id), creada: Date.now(), ultimaVez: null, origenId: null };
      this.fichas.set(id, f);
      console.log(`[sala ${this.grupo}] pantalla nueva: ${id} (${f.nombre})`);
    }
    f.ultimaVez = Date.now();
    f.origenId = texto(d.origen, 12) || f.origenId;
    this.guardarFicha(id);

    Object.assign(a, { id, latido: Date.now(), cache: a.id === id ? a.cache : null, prog: a.id === id ? a.prog : null });
    ws.serializeAttachment(a);

    await this.cargarMedios();
    this.enviar(ws, { t: 'ficha', id, nombre: f.nombre, grupo: this.grupo });
    this.enviar(ws, { t: 'fallback', fallback: this.fallback });
    this.enviar(ws, { t: 'manifest', version: this.medios.version });
    this.enviar(ws, { t: 'estado', estado: this.estadoPublico(f.estado) }); // retoma donde se quedó
    this.conexionPrevia.set(id, this.conexion(id));
    this.marcar('teles');
    this.marcar('estados');
    this.programarBarrido();
  }

  nombrePorDefecto(id) {
    const m = /^tv0*(\d+)$/i.exec(id);
    if (m) return `TV ${m[1]}`;
    const usados = new Set([...this.fichas.values()].map((f) => f.nombre));
    let n = this.fichas.size + 1;
    while (usados.has(`Pantalla ${n}`)) n++;
    return `Pantalla ${n}`;
  }

  // --- Mando ---------------------------------------------------------------------------------------
  async mensajeMando(ws, a, d) {
    const responder = (r) => { if (d.rid !== undefined) this.enviar(ws, { t: 'res', rid: d.rid, ...r }); };

    if (d.t === 'auth') {
      const r = await this.comprobarPin(a.ip || 'local', d.pin);
      if (r.ok) {
        a = ws.deserializeAttachment() || a; // pudo cambiar durante la espera
        if (!a.aut) { a.aut = true; ws.serializeAttachment(a); }
        responder({ ok: true });
        await this.abrirPanel(ws);
      } else {
        const fallo = r.retryAfter ? { error: errorBloqueo(r.retryAfter), retryAfter: r.retryAfter } : { error: 'PIN incorrecto' };
        responder({ ok: false, ...fallo });
        this.enviar(ws, { t: 'auth-error', requierePin: true, ...fallo });
      }
      return;
    }
    if (!a.aut) {
      this.enviar(ws, { t: 'auth-error', requierePin: true });
      return responder({ ok: false, error: 'No autorizado' });
    }

    await this.cargarMedios();
    switch (d.t) {
      case 'orden': return responder(this.lanzar(d));
      case 'renombrar': return responder(this.renombrar(d.id, d.nombre));
      case 'olvidar': return responder(this.olvidar(d.id));
      case 'fallback': return responder(await this.fijarFallback(d.tipo, d.archivo));
      case 'pl-crear': return responder(await this.guardarPlaylistNueva(d));
      case 'pl-editar': return responder(await this.cambiarPlaylist(d.id, (p) => editarPlaylist(p, d, this.existe)));
      case 'pl-reordenar': return responder(await this.cambiarPlaylist(d.id, (p) => reordenarPlaylist(p, d)));
      case 'pl-borrar': return responder(await this.borrarPlaylist(d.id));
      default: return responder({ ok: false, error: `Mensaje desconocido: ${String(d.t).slice(0, 30)}` });
    }
  }

  // ---------------------------------------------------------------------------------------------
  // PIN: protección contra fuerza bruta. comprobarPin e intentoIp también se llaman por RPC.
  // ---------------------------------------------------------------------------------------------
  // Contador de esta instancia. Sin `await`: comprobar y apuntar son atómicos aunque lleguen ráfagas
  intentoIp(ip, acierto, libres) {
    const bloqueo = segundosRestantes(this.intentos.get(ip), Date.now());
    if (bloqueo) return { ok: false, retryAfter: bloqueo }; // ni se cuenta ni se alarga
    if (acierto) {
      this.olvidarFallos(ip);
      return { ok: true };
    }
    const registro = trasFallo(this.intentos.get(ip), libres, Date.now());
    this.intentos.set(ip, registro);
    this.ctx.storage.put(`pin:${ip}`, registro);
    return { ok: false, retryAfter: segundosRestantes(registro, Date.now()) };
  }

  olvidarFallos(ip) {
    if (this.intentos.delete(ip)) this.ctx.storage.delete(`pin:${ip}`);
  }

  // → { ok, retryAfter? }. Cuenta en esta sala y en el total de la IP
  async comprobarPin(ip, candidato) {
    if (!requierePin(this.env)) return { ok: true };
    if (typeof candidato !== 'string' || !candidato.trim()) return { ok: false, retryAfter: 0 }; // no es un intento
    const acierto = await pinValido(this.env, candidato);
    const bloqueo = segundosRestantes(this.intentos.get(ip), Date.now());
    if (bloqueo) return { ok: false, retryAfter: bloqueo };
    const sala = acierto ? null : this.intentoIp(ip, false, LIBRES_SALA);
    const total = await this.env.SALA_STAND.get(this.env.SALA_STAND.idFromName(SALA_PIN)).intentoIp(ip, acierto, LIBRES_IP);
    if (acierto && total.ok) {
      this.olvidarFallos(ip);
      return { ok: true };
    }
    return { ok: false, retryAfter: Math.max((sala && sala.retryAfter) || 0, total.retryAfter || 0) };
  }

  async abrirPanel(ws) {
    await this.cargarMedios();
    this.enviar(ws, { t: 'auth-ok' });
    this.enviar(ws, { t: 'teles', teles: this.listaTeles() });
    this.enviar(ws, { t: 'estados', estados: this.todosLosEstados() });
    this.enviar(ws, { t: 'playlists', playlists: this.listaPlaylists() });
    this.enviar(ws, { t: 'config', fallback: this.fallback });
    this.enviar(ws, this.mensajeMedios());
    this.programarBarrido();
  }

  // ---------------------------------------------------------------------------------------------
  // Órdenes de reproducción
  // ---------------------------------------------------------------------------------------------
  objetivos(tele) {
    if (tele === 'todas') return [...this.fichas.keys()];
    if (Array.isArray(tele)) return [...new Set(tele.filter((id) => typeof id === 'string' && this.fichas.has(id)))];
    return typeof tele === 'string' && this.fichas.has(tele) ? [tele] : [];
  }

  lanzar(d) {
    if (d.accion === 'identificar') return this.identificar(d.tele);
    if (d.accion === 'playlist') return this.lanzarPlaylist(d);
    const ids = this.objetivos(d.tele);
    if (!ids.length) return { ok: false, error: 'No hay pantallas en ese destino' };
    // Valida una vez (el archivo es el mismo para todas)
    if (d.accion === 'reproducir' && !this.existe(d.archivo, 'video')) return { ok: false, error: 'El vídeo no está en la biblioteca del stand' };
    if (d.accion === 'espera' && !this.existe(d.archivo, d.tipo === 'video' ? 'video' : 'imagen')) return { ok: false, error: 'El archivo no está en la biblioteca del stand' };
    if (d.accion === 'buscar' && !(Number.isFinite(d.segundo) && d.segundo >= 0)) return { ok: false, error: 'Segundo no válido' };
    const ahora = Date.now();
    let aplicadas = 0;
    ids.forEach((id) => { if (this.aplicar(id, d, ahora)) aplicadas++; });
    if (!aplicadas && !['pausar', 'reanudar', 'saltar', 'buscar'].includes(d.accion)) return { ok: false, error: 'Acción no válida' };
    return { ok: true, pantallas: ids.length, srv: ahora };
  }

  // Aplica una orden a una tele. Devuelve true si cambió algo.
  aplicar(id, d, ahora) {
    const e = this.fichas.get(id).estado;
    switch (d.accion) {
      case 'reproducir':
        Object.assign(e, { modo: 'video', archivo: d.archivo, horaInicio: ahora, pausado: false, segundoPausado: 0 });
        this.quitarPlaylist(e);
        break;
      case 'espera': // imagen o vídeo (en bucle y sin sonido) como pantalla de espera activa
        e.espera = { tipo: d.tipo === 'video' ? 'video' : 'imagen', archivo: d.archivo };
        Object.assign(e, { modo: 'reposo', archivo: null });
        this.quitarPlaylist(e);
        break;
      case 'reposo':
        Object.assign(e, { modo: 'reposo', archivo: null });
        this.quitarPlaylist(e);
        break;
      case 'quitar-fondo':
        Object.assign(e, { modo: 'reposo', archivo: null, espera: null });
        this.quitarPlaylist(e);
        break;
      case 'playlist':
        Object.assign(e, { modo: 'playlist', archivo: null, playlist: clonar(d.copia), pausado: false, segundoPausado: 0 });
        this.olvidarProgreso(id);
        break;
      case 'pausar':
        if (e.pausado) return false;
        if (e.modo === 'video') e.segundoPausado = this.posicion(e, ahora);
        else if (e.modo === 'playlist') e.segundoPausado = Math.max(0, (ahora - e.playlist.startAt) / 1000);
        else return false;
        e.pausado = true;
        break;
      case 'reanudar':
        if (!e.pausado) return false;
        if (e.modo === 'video') e.horaInicio = ahora - e.segundoPausado * 1000;
        else if (e.modo === 'playlist') e.playlist.startAt = Math.round(ahora - e.segundoPausado * 1000);
        else return false;
        e.pausado = false;
        break;
      case 'saltar': {
        if (e.modo !== 'video') return false;
        const nueva = Math.max(0, this.posicion(e, ahora) + (Number(d.segundos) || 0));
        e.horaInicio = ahora - nueva * 1000;
        e.segundoPausado = nueva;
        break;
      }
      case 'buscar': { // salto absoluto: la misma horaInicio para todo el destino
        if (e.modo !== 'video') return false;
        const segundo = Math.min(d.segundo, 86400);
        e.horaInicio = ahora - segundo * 1000;
        e.segundoPausado = segundo;
        e.salto = ahora; // la tele salta aunque la diferencia sea pequeña
        break;
      }
      case 'ajuste': // encuadre: llenar la pantalla (cover) o ver el original completo (contain)
        if (d.ajuste !== 'cover' && d.ajuste !== 'contain') return false;
        e.ajuste = d.ajuste;
        break;
      case 'volumen': {
        const v = Number(d.valor);
        e.volumen = Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 1;
        break;
      }
      case 'mute':
        e.mute = typeof d.valor === 'boolean' ? d.valor : !e.mute;
        break;
      default:
        return false;
    }
    this.emitirEstado(id);
    return true;
  }

  // Misma hora de arranque (startAt, ms del servidor) para todo el destino
  lanzarPlaylist(d) {
    const pl = typeof d.playlist === 'string' ? this.playlists.get(d.playlist) : null;
    if (!pl) return { ok: false, error: 'La playlist no existe' };
    if (!pl.items.length) return { ok: false, error: 'La playlist está vacía' };
    const falta = pl.items.find((i) => !this.existe(i.archivo, i.tipo));
    if (falta) return { ok: false, error: `Falta «${this.nombreDe(falta.archivo)}» en la biblioteca del stand` };
    const ids = this.objetivos(d.tele);
    if (!ids.length) return { ok: false, error: 'No hay pantallas en ese destino' };

    const ahora = Date.now();
    let startAt = Number(d.startAt);
    if (!Number.isFinite(startAt) || startAt < ahora - STARTAT_MAX_PASADO_MS || startAt > ahora + STARTAT_MAX_FUTURO_MS) startAt = ahora + ARRANQUE_MS;
    const copia = { id: pl.id, nombre: pl.nombre, bucle: pl.bucle, items: pl.items, startAt: Math.round(startAt) };
    ids.forEach((id) => this.aplicar(id, { accion: 'playlist', copia }, ahora));
    return { ok: true, pantallas: ids.length, startAt: copia.startAt };
  }

  quitarPlaylist(e) {
    if (e.playlist) e.pausado = false;
    e.playlist = null;
  }

  identificar(tele) {
    const ids = this.objetivos(tele);
    ids.forEach((id) => {
      const f = this.fichas.get(id);
      this.socketsTele(id).forEach((ws) => this.enviar(ws, { t: 'identificar', id, nombre: f.nombre, grupo: this.grupo, ms: IDENTIFICAR_MS }));
    });
    return { ok: true, pantallas: ids.length };
  }

  // ---------------------------------------------------------------------------------------------
  // Gestión: renombrar, olvidar, respaldo, playlists
  // ---------------------------------------------------------------------------------------------
  renombrar(id, nombre) {
    const f = this.fichas.get(id);
    if (!f) return { ok: false, error: 'La pantalla no existe' };
    const limpio = limpiarTexto(nombre, MAX_NOMBRE);
    if (!limpio) return { ok: false, error: 'El nombre no puede estar vacío' };
    f.nombre = limpio;
    this.guardarFicha(id);
    this.socketsTele(id).forEach((ws) => this.enviar(ws, { t: 'ficha', id, nombre: limpio, grupo: this.grupo }));
    this.marcar('teles');
    return { ok: true, nombre: limpio };
  }

  olvidar(id) {
    if (!this.fichas.has(id)) return { ok: false, error: 'La pantalla no existe' };
    if (this.conexion(id) !== 'offline') return { ok: false, error: 'La pantalla está conectada' };
    this.fichas.delete(id);
    this.conexionPrevia.delete(id);
    this.ctx.storage.delete(`tv:${id}`);
    this.marcar('teles');
    this.marcar('estados');
    return { ok: true };
  }

  async fijarFallback(tipo, archivo) {
    if (archivo === null || archivo === undefined || archivo === '') {
      this.fallback = null;
    } else {
      if (tipo !== 'video' && tipo !== 'imagen') return { ok: false, error: 'Tipo no válido (video o imagen)' };
      if (!this.existe(archivo, tipo)) return { ok: false, error: 'El archivo no está en la biblioteca del stand' };
      this.fallback = { tipo, archivo };
    }
    await this.ctx.storage.put('fallback', this.fallback);
    this.difundirFallback();
    return { ok: true, fallback: this.fallback };
  }

  difundirFallback() {
    this.difundir('pantalla', { t: 'fallback', fallback: this.fallback });
    this.difundir('mando', { t: 'config', fallback: this.fallback });
  }

  async guardarPlaylistNueva(d) {
    const r = crearPlaylist(d, this.playlists, this.existe);
    if (!r.ok) return r;
    this.playlists.set(r.playlist.id, r.playlist);
    await this.ctx.storage.put(`pl:${r.playlist.id}`, r.playlist);
    this.difundirPlaylists();
    return r;
  }

  async cambiarPlaylist(id, fn) {
    const p = typeof id === 'string' ? this.playlists.get(id) : null;
    if (!p) return { ok: false, error: 'La playlist no existe' };
    const r = fn(p);
    if (!r.ok) return r;
    this.playlists.set(id, r.playlist);
    await this.ctx.storage.put(`pl:${id}`, r.playlist);
    this.difundirPlaylists();
    return r;
  }

  async borrarPlaylist(id) {
    if (typeof id !== 'string' || !this.playlists.has(id)) return { ok: false, error: 'La playlist no existe' };
    this.playlists.delete(id);
    await this.ctx.storage.delete(`pl:${id}`);
    // Las teles que la reproducían vuelven a reposo
    for (const [tid, f] of this.fichas) {
      const e = f.estado;
      if (e.modo === 'playlist' && e.playlist && e.playlist.id === id) {
        e.modo = 'reposo';
        this.quitarPlaylist(e);
        this.emitirEstado(tid);
      }
    }
    this.difundirPlaylists();
    return { ok: true };
  }

  listaPlaylists() {
    return [...this.playlists.values()].sort((a, b) => a.creada - b.creada || a.id.localeCompare(b.id));
  }

  difundirPlaylists() {
    this.difundir('mando', { t: 'playlists', playlists: this.listaPlaylists() });
  }

  // ---------------------------------------------------------------------------------------------
  // Medios (manifiesto del grupo)
  // ---------------------------------------------------------------------------------------------
  existe = (archivo, tipo) => {
    const a = typeof archivo === 'string' && this.medios ? this.medios.porClave.get(archivo) : null;
    return !!a && a.tipo === tipo;
  };

  nombreDe(clave) {
    const a = this.medios && this.medios.porClave.get(clave);
    return a ? a.nombre : clave;
  }

  async cargarMedios(forzar = false) {
    if (this.medios && !forzar) return this.medios;
    const f = await filtrar(await leerManifiesto(this.env.MEDIA_BUCKET), this.grupo);
    this.medios = { ...f, porClave: new Map(f.archivos.map((a) => [a.clave, a])) };
    return this.medios;
  }

  mensajeMedios() {
    const archivos = this.medios.archivos.map(({ clave, url, nombre, ruta, tipo, size, mtime, mini }) => ({ clave, url, nombre, ruta, tipo, size, mtime, mini }));
    return { t: 'medios', version: this.medios.version, archivos };
  }

  // Tras una sincronización: recarga el manifiesto, limpia lo que desapareció y avisa a teles y mandos
  async actualizarMedios() {
    const previo = this.medios ? this.medios.version : null;
    await this.cargarMedios(true);
    if (previo === this.medios.version) return;
    await this.limpiarMediosDesaparecidos();
    this.difundir('pantalla', { t: 'manifest', version: this.medios.version });
    this.difundir('mando', this.mensajeMedios());
  }

  async limpiarMediosDesaparecidos() {
    const vale = (archivo, tipo) => this.existe(archivo, tipo);
    // Estados de las teles
    for (const [id, f] of this.fichas) {
      const e = f.estado;
      let cambio = false;
      if (e.modo === 'playlist' && e.playlist && e.playlist.items.some((i) => !vale(i.archivo, i.tipo))) {
        e.modo = 'reposo';
        this.quitarPlaylist(e);
        cambio = true;
      }
      if (e.modo === 'video' && !vale(e.archivo, 'video')) { e.modo = 'reposo'; e.archivo = null; cambio = true; }
      if (e.espera && !vale(e.espera.archivo, e.espera.tipo)) { e.espera = null; cambio = true; }
      if (cambio) this.emitirEstado(id);
    }
    // Playlists: se quitan los ítems que ya no existen
    let algunaPl = false;
    for (const [id, p] of this.playlists) {
      const items = p.items.filter((i) => vale(i.archivo, i.tipo));
      if (items.length !== p.items.length) {
        const nueva = { ...p, items, modificada: Date.now() };
        this.playlists.set(id, nueva);
        await this.ctx.storage.put(`pl:${id}`, nueva);
        algunaPl = true;
      }
    }
    if (algunaPl) this.difundirPlaylists();
    // Respaldo
    if (this.fallback && !vale(this.fallback.archivo, this.fallback.tipo)) {
      this.fallback = null;
      await this.ctx.storage.put('fallback', null);
      this.difundirFallback();
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Estado, conexión y emisión
  // ---------------------------------------------------------------------------------------------
  posicion(e, ahora = Date.now()) {
    if (e.modo !== 'video') return 0;
    return e.pausado ? e.segundoPausado : Math.max(0, (ahora - e.horaInicio) / 1000);
  }

  estadoPublico(e) {
    const ahora = Date.now();
    return { ...e, posicion: this.posicion(e, ahora), ahora };
  }

  emitirEstado(id) {
    const f = this.fichas.get(id);
    const msg = { t: 'estado', estado: this.estadoPublico(f.estado) };
    this.socketsTele(id).forEach((ws) => this.enviar(ws, msg));
    this.olvidarProgresoSiCambio(id, f.estado);
    this.guardarFicha(id);
    this.marcar('estados');
  }

  // El progreso informado solo vale para el startAt vigente
  olvidarProgresoSiCambio(id, e) {
    const startAt = e.modo === 'playlist' && e.playlist ? e.playlist.startAt : null;
    this.socketsTele(id).forEach((ws) => {
      const a = ws.deserializeAttachment();
      if (a.prog && a.prog.startAt !== startAt) { a.prog = null; ws.serializeAttachment(a); }
    });
  }

  olvidarProgreso(id) {
    this.socketsTele(id).forEach((ws) => {
      const a = ws.deserializeAttachment();
      if (a.prog) { a.prog = null; ws.serializeAttachment(a); }
    });
  }

  guardarFicha(id) {
    const f = this.fichas.get(id);
    if (f) this.ctx.storage.put(`tv:${id}`, f); // las escrituras se agrupan y confirman solas
  }

  // Sockets abiertos de una tele (una tele puede tener dos durante una reconexión)
  socketsTele(id, excluir = null) {
    return this.ctx.getWebSockets('pantalla').filter((ws) => {
      if (ws === excluir || ws.readyState !== WebSocket.OPEN) return false;
      const a = ws.deserializeAttachment();
      return a && a.id === id;
    });
  }

  socketsMando() {
    return this.ctx.getWebSockets('mando').filter((ws) => {
      if (ws.readyState !== WebSocket.OPEN) return false;
      const a = ws.deserializeAttachment();
      return a && a.aut;
    });
  }

  // online = socket + latido reciente · inestable = socket sin latido · offline = sin socket
  conexion(id, excluir = null) {
    const socks = this.socketsTele(id, excluir);
    if (!socks.length) return 'offline';
    const latido = Math.max(...socks.map((ws) => ws.deserializeAttachment().latido || 0));
    return Date.now() - latido > this.umbralInestable ? 'inestable' : 'online';
  }

  refrescarConexion(id, excluir = null) {
    const c = this.conexion(id, excluir);
    if (this.conexionPrevia.get(id) !== c) {
      this.conexionPrevia.set(id, c);
      this.marcar('teles');
    }
  }

  // Datos por tele que viven en los sockets: caché, progreso de playlist y salud
  datosSocket(id) {
    let mejor = null;
    for (const ws of this.socketsTele(id)) {
      const a = ws.deserializeAttachment();
      if (!mejor || (a.latido || 0) > (mejor.latido || 0)) mejor = a;
    }
    return mejor;
  }

  listaTeles() {
    return [...this.fichas].map(([id, f]) => {
      const s = this.datosSocket(id);
      return {
        id, nombre: f.nombre, grupo: this.grupo, conexion: this.conexion(id), ultimaVez: f.ultimaVez, creada: f.creada,
        origenId: f.origenId, cache: (s && s.cache) || null, salud: (s && s.salud) || null
      };
    });
  }

  resumenPlaylist(id, e) {
    if (e.modo !== 'playlist' || !e.playlist) return null;
    const pl = e.playlist;
    const s = this.datosSocket(id);
    const prog = s && s.prog && s.prog.startAt === pl.startAt ? s.prog : null;
    const item = prog ? pl.items[prog.indice] : null;
    return {
      id: pl.id, nombre: pl.nombre, bucle: pl.bucle, total: pl.items.length, startAt: pl.startAt,
      indice: prog ? prog.indice : null, ciclo: prog ? prog.ciclo : null,
      archivo: item ? item.archivo : null, tipo: item ? item.tipo : null
    };
  }

  todosLosEstados() {
    const r = {};
    for (const [id, f] of this.fichas) {
      const e = f.estado;
      r[id] = {
        modo: e.modo, archivo: e.archivo, pausado: e.pausado, volumen: e.volumen, mute: e.mute, espera: e.espera,
        horaInicio: e.horaInicio, segundoPausado: e.segundoPausado, ajuste: e.ajuste, playlist: this.resumenPlaylist(id, e)
      };
    }
    return r;
  }

  // Avisos agrupados a los mandos (~100 ms)
  marcar(que) {
    this.sucio[que] = true;
    if (this.temporizador) return;
    this.temporizador = setTimeout(() => {
      this.temporizador = null;
      if (this.sucio.teles) this.difundir('mando', { t: 'teles', teles: this.listaTeles() });
      if (this.sucio.estados) this.difundir('mando', { t: 'estados', estados: this.todosLosEstados() });
      this.sucio = { teles: false, estados: false };
    }, RAFAGA_MS);
  }

  // Barrido de latidos con una alarma, solo mientras haya algún mando mirando y alguna tele conectada
  // (así la sala puede hibernar cuando nadie mira el panel)
  async programarBarrido() {
    if (!this.socketsMando().length || !this.ctx.getWebSockets('pantalla').length) return;
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + this.barridoMs);
  }

  async alarm() {
    for (const id of this.fichas.keys()) this.refrescarConexion(id);
    await this.programarBarrido();
  }

  difundir(rol, msg) {
    const txt = JSON.stringify(msg);
    const destinos = rol === 'mando' ? this.socketsMando() : this.ctx.getWebSockets(rol);
    destinos.forEach((ws) => { try { ws.send(txt); } catch { /* socket cerrándose */ } });
  }

  enviar(ws, msg) {
    try { ws.send(JSON.stringify(msg)); } catch { /* socket cerrándose */ }
  }
}
