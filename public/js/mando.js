// Mando táctil del stand. Protocolo en worker/src/sala-stand.js.
// URL: /mando.html?grupo=stand-01  (el stand se recuerda; la app instalada arranca sin parámetros).
// La biblioteca, las teles, los estados y las playlists llegan por WebSocket. No sube archivos.
(() => {
  const PLAZO_ORDEN_MS = 3000;
  const DESLIZAR_PX = 60;
  const CLAVE_PIN = 'mandoPin';

  const grupo = Medios.grupo();
  const $ = (id) => document.getElementById(id);

  let teles = [];
  let estados = {};
  let medios = [];
  let playlists = [];
  let respaldo = null;       // { tipo, archivo } | null
  let destino = 'todas';     // 'todas' | <id>
  let pestana = 'video';     // 'video' | 'imagen' | 'playlist'
  let autorizado = false;
  let pinRechazado = null;   // PIN que la sala ya dio por malo: no se reenvía solo al reconectar
  let pendiente = null;      // { clave } de la última orden sin confirmar
  const duraciones = new Map(); // clave → segundos (se sondean al necesitarlas)

  const leer = (k) => { try { return localStorage.getItem(k) || ''; } catch { return ''; } };
  const guardar = (k, v) => { try { localStorage.setItem(k, v); } catch { /* sin localStorage */ } };

  /* ---------- Utilidades de interfaz ---------- */
  function el(etiqueta, clase, texto) {
    const n = document.createElement(etiqueta);
    if (clase) n.className = clase;
    if (texto !== undefined) n.textContent = texto;
    return n;
  }

  function icono(nombre) {
    const SVG = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(SVG, 'svg');
    svg.setAttribute('class', 'ico');
    svg.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS(SVG, 'use');
    use.setAttribute('href', `#i-${nombre}`);
    svg.appendChild(use);
    return svg;
  }

  let tAviso = null;
  function aviso(texto, mal = false) {
    const a = $('aviso');
    a.textContent = texto;
    a.classList.toggle('mal', mal);
    a.hidden = false;
    clearTimeout(tAviso);
    tAviso = setTimeout(() => { a.hidden = true; }, mal ? 3800 : 1800);
  }

  const medio = (clave) => medios.find((m) => m.clave === clave);
  const titulo = (clave) => {
    const m = medio(clave);
    return (m ? m.nombre : String(clave).split('/').pop()).replace(/\.[^.]+$/, '');
  };
  const reloj = (s) => [Math.floor(s / 60), Math.floor(s % 60)].map((n) => String(n).padStart(2, '0')).join(':');

  /* ---------- Conexión ---------- */
  const sala = WsCliente.crear({ grupo, rol: 'mando' });

  function pintarConexion() {
    const p = $('conexion');
    const [estado, texto] = !sala.conectado ? ['caida', 'Sin conexión'] : autorizado ? ['ok', 'Conectado'] : ['', 'Falta el PIN'];
    p.dataset.estado = estado;
    p.textContent = texto;
  }

  sala.alConectar(() => { Reloj.iniciar(sala); pintarConexion(); });
  sala.alDesconectar(() => { autorizado = false; pendiente = null; pintarTodo(); });

  sala.on('bienvenida', (m) => {
    if (!m.requierePin) return;
    const pin = leer(CLAVE_PIN);
    if (pin && pin !== pinRechazado) sala.pedir({ t: 'auth', pin }).catch(() => {});
    else abrirAjustes('Este stand está protegido. Escribe el PIN del mando.');
  });
  sala.on('auth-ok', () => {
    autorizado = true;
    pinRechazado = null;
    if ($('dlg-ajustes').open && !$('ajustes-error').hidden) $('dlg-ajustes').close();
    pintarTodo();
  });
  sala.on('auth-error', (m) => {
    autorizado = false;
    pintarTodo();
    if (m.error && !m.retryAfter) pinRechazado = leer(CLAVE_PIN);
    abrirAjustes(m.retryAfter ? m.error : leer(CLAVE_PIN) ? 'PIN incorrecto.' : 'Escribe el PIN del mando.');
  });

  sala.on('teles', (m) => {
    teles = m.teles;
    if (destino !== 'todas' && !teles.some((t) => t.id === destino)) destino = 'todas';
    pintarTeles();
    pintarEstado();
  });
  sala.on('estados', (m) => { estados = m.estados; pintarEstado(); });
  sala.on('medios', (m) => { medios = m.archivos; pintarGaleria(); pintarEstado(); pintarRespaldo(); });
  sala.on('playlists', (m) => { playlists = m.playlists; if (pestana === 'playlist') pintarGaleria(); pintarEstado(); });
  sala.on('config', (m) => { respaldo = m.fallback; pintarEstado(); pintarRespaldo(); });

  /* ---------- Destino ---------- */
  const telesDestino = () => (destino === 'todas' ? teles : teles.filter((t) => t.id === destino));
  const nombreDestino = () => (destino === 'todas' ? 'Todo el stand' : (telesDestino()[0] || {}).nombre || destino);

  function infoCache(t) {
    if (t.conexion === 'offline') return { clase: '', icono: 'sin-red', texto: 'Sin conexión' };
    const c = t.cache;
    const inestable = t.conexion === 'inestable';
    if (c && c.estado === 'error') return { clase: 'mal', icono: 'alerta', texto: c.error || 'Error de caché' };
    if (inestable) return { clase: 'aviso-estado', icono: 'alerta', texto: 'Señal inestable' };
    if (!c) return { clase: '', icono: 'descarga', texto: 'Esperando datos' };
    if (c.estado === 'sincronizada') return { clase: 'ok', icono: 'check', texto: `Lista ${c.hechos}/${c.total}` };
    return { clase: 'bajando', icono: 'descarga', texto: `Descargando ${c.hechos}/${c.total}`, avance: c.total ? c.hechos / c.total : 0 };
  }

  function chip(id, nombre, puntoClase, info, iconoNombre) {
    const b = el('button', 'tele');
    b.type = 'button';
    b.dataset.id = id;
    b.setAttribute('aria-pressed', String(destino === id));
    const n = el('span', 'tele-nombre');
    n.append(iconoNombre ? icono(iconoNombre) : el('span', `punto ${puntoClase}`), el('span', '', nombre));
    const i = el('span', `tele-info ${info.clase}`);
    i.append(icono(info.icono), el('span', '', info.texto));
    b.append(n, i);
    if (info.avance !== undefined) {
      const barra = el('span', 'tele-barra');
      const relleno = el('i');
      relleno.style.width = `${Math.round(info.avance * 100)}%`;
      barra.appendChild(relleno);
      b.appendChild(barra);
    }
    return b;
  }

  function pintarTeles() {
    const conectadas = teles.filter((t) => t.conexion !== 'offline').length;
    const enfocado = document.activeElement && document.activeElement.closest('.tele');
    const idEnfocado = enfocado && enfocado.dataset.id;
    const todas = chip('todas', 'Todo el stand', '', {
      clase: teles.length && conectadas === teles.length ? 'ok' : '',
      icono: 'pantalla',
      texto: teles.length ? `${conectadas} de ${teles.length} conectadas` : 'Sin pantallas todavía'
    }, 'stand');
    $('teles').replaceChildren(todas, ...teles.map((t) => chip(t.id, t.nombre, t.conexion, infoCache(t))));
    if (idEnfocado) [...$('teles').children].find((c) => c.dataset.id === idEnfocado)?.focus({ preventScroll: true });
  }

  $('teles').addEventListener('click', (ev) => {
    const b = ev.target.closest('.tele');
    if (!b) return;
    destino = b.dataset.id;
    pintarTeles();
    pintarEstado();
  });

  /* ---------- Órdenes ---------- */
  function listo() {
    if (!sala.conectado) return aviso('Sin conexión con el stand', true), false;
    if (!autorizado) return abrirAjustes('Escribe el PIN del mando.'), false;
    return true;
  }

  // Envía una petición y avisa del resultado. `clave` marca la tarjeta como "enviando" hasta la confirmación.
  async function pedir(mensaje, exito, clave) {
    if (!listo()) return false;
    const marca = clave ? { clave } : null;
    if (marca) { pendiente = marca; pintarEstado(); }
    let r;
    try {
      r = await sala.pedir(mensaje, PLAZO_ORDEN_MS);
    } catch {
      r = { ok: false, error: 'La sala no ha respondido. Inténtalo otra vez.' };
    }
    if (marca && pendiente === marca) { pendiente = null; pintarEstado(); } // la última orden gana
    if (!r.ok) aviso(r.error || 'No se pudo completar', true);
    else if (exito) aviso(exito);
    return r.ok;
  }

  function orden(datos, exito, clave) {
    if (!teles.length) return aviso('No hay pantallas registradas en este stand', true);
    if (navigator.vibrate) navigator.vibrate(12);
    return pedir({ t: 'orden', tele: destino, ...datos }, exito, clave);
  }

  function lanzar(clave) {
    const pl = playlists.find((p) => p.id === clave);
    if (pl) return orden({ accion: 'playlist', playlist: pl.id }, `${pl.nombre} · ${nombreDestino()}`, clave);
    const m = medio(clave);
    if (!m) return;
    const datos = m.tipo === 'video' ? { accion: 'reproducir', archivo: clave } : { accion: 'espera', tipo: 'imagen', archivo: clave };
    return orden(datos, `${titulo(clave)} · ${nombreDestino()}`, clave);
  }

  const sondeando = new Set();
  function pedirDuracion(clave) {
    if (duraciones.has(clave) || sondeando.has(clave)) return;
    sondeando.add(clave);
    const v = document.createElement('video');
    v.preload = 'metadata';
    v.muted = true;
    const fin = () => { v.removeAttribute('src'); v.load(); };
    v.onloadedmetadata = () => { if (Number.isFinite(v.duration)) duraciones.set(clave, v.duration); fin(); pintarProgreso(); };
    v.onerror = () => sondeando.delete(clave);
    v.src = Medios.url(clave);
  }

  /* ---------- Galería ---------- */
  // Siempre imágenes estáticas: la miniatura .webp generada al preparar los medios. Sin ella, una imagen usa el
  // original y un vídeo se queda con el icono (nunca se descarga el vídeo para pintar la galería).
  function vista(m, iconoVacio) {
    const v = el('span', 'vista');
    v.appendChild(icono(iconoVacio));
    const clave = m && (m.mini || (m.tipo === 'imagen' ? m.clave : null));
    if (!clave) return v;
    const img = el('img');
    img.alt = '';
    img.loading = 'lazy';
    img.decoding = 'async';
    img.draggable = false;
    img.src = Medios.url(clave);
    img.onerror = () => img.remove();
    v.appendChild(img);
    return v;
  }

  function tarjeta({ clave, nombre, detalle, previa, iconoVacio, tipo }) {
    const t = el('article', 'tarjeta');
    t.dataset.clave = clave;
    const b = el('button', 'lanzar');
    b.type = 'button';
    const v = vista(previa, iconoVacio);
    const pista = el('span', 'pista');
    pista.append(icono('play'), el('span', '', 'Desliza para lanzar'));
    v.append(el('span', 'etiqueta'), pista);
    const pie = el('span', 'pie-tarjeta');
    const texto = el('span', 'titulo', nombre);
    if (detalle) texto.appendChild(el('small', '', detalle));
    pie.appendChild(texto);
    b.append(v, pie);
    t.appendChild(b);
    if (tipo) {
      t.classList.add('con-respaldo');
      const r = el('button', 'btn-respaldo');
      r.type = 'button';
      r.dataset.tipo = tipo;
      r.appendChild(icono('escudo'));
      t.appendChild(r);
    }
    return t;
  }

  function pintarGaleria() {
    const tarjetas = pestana === 'playlist'
      ? playlists.map((p) => tarjeta({
        clave: p.id,
        nombre: p.nombre,
        detalle: `${p.items.length} ${p.items.length === 1 ? 'elemento' : 'elementos'}${p.bucle ? ' · en bucle' : ''}`,
        previa: p.items[0] && medio(p.items[0].archivo),
        iconoVacio: 'lista'
      }))
      : medios
        .filter((m) => m.tipo === pestana)
        .sort((a, b) => a.nombre.localeCompare(b.nombre, 'es', { numeric: true }))
        .map((m) => tarjeta({ clave: m.clave, nombre: titulo(m.clave), previa: m, iconoVacio: m.tipo, tipo: m.tipo }));
    $('galeria').replaceChildren(...tarjetas);
    pintarVacio(tarjetas.length);
    pintarEstado();
  }

  function pintarVacio(n) {
    const v = $('vacio');
    v.hidden = n > 0;
    if (n > 0) return;
    const que = { video: 'vídeos', imagen: 'imágenes', playlist: 'playlists' }[pestana];
    v.textContent = !sala.conectado ? 'Conectando con el stand…'
      : !autorizado ? 'Escribe el PIN del mando en Ajustes para ver la biblioteca.'
        : `Todavía no hay ${que} en este stand.`;
  }

  document.querySelector('.pestanas').addEventListener('click', (ev) => {
    const b = ev.target.closest('.pestana');
    if (!b) return;
    pestana = b.dataset.pestana;
    document.querySelectorAll('.pestana').forEach((p) => p.setAttribute('aria-pressed', String(p === b)));
    $('galeria').parentElement.scrollTop = 0;
    pintarGaleria();
  });

  /* ---------- Toque y deslizamiento ---------- */
  // Deslizamiento lateral en ambos sentidos; el vertical lo sigue haciendo el navegador (touch-action: pan-y).
  // `alMover` recibe el desplazamiento y si ya basta para soltar; `alSoltar` solo se llama si basta.
  function deslizable(zona, buscar, { alMover, alFinal, alSoltar }) {
    let g = null;
    zona.addEventListener('pointerdown', (ev) => {
      const obj = ev.button === 0 && ev.isPrimary && buscar(ev.target);
      g = obj ? { obj, id: ev.pointerId, x: ev.clientX, y: ev.clientY, dx: 0, lateral: false, armado: false } : null;
    });
    zona.addEventListener('pointermove', (ev) => {
      if (!g || ev.pointerId !== g.id) return;
      const dx = ev.clientX - g.x;
      const dy = ev.clientY - g.y;
      if (!g.lateral) {
        if (Math.abs(dy) > 12 && Math.abs(dy) > Math.abs(dx)) { g = null; return; } // es scroll
        if (Math.abs(dx) < 8 || Math.abs(dx) < Math.abs(dy) * 1.2) return;
        g.lateral = true;
        try { g.obj.setPointerCapture(ev.pointerId); } catch { /* puntero ya liberado */ }
      }
      g.dx = dx;
      const armado = Math.abs(dx) >= DESLIZAR_PX;
      if (armado && !g.armado && navigator.vibrate) navigator.vibrate(10);
      g.armado = armado;
      alMover(g.obj, dx, armado);
    });
    const terminar = (ev) => {
      if (!g || ev.pointerId !== g.id) return;
      const { obj, dx, lateral } = g;
      g = null;
      if (!lateral) return;
      alFinal(obj);
      if (ev.type === 'pointerup' && Math.abs(dx) >= DESLIZAR_PX) alSoltar(obj, dx);
    };
    zona.addEventListener('pointerup', terminar);
    zona.addEventListener('pointercancel', terminar);
  }

  const limitar = (dx) => Math.max(-110, Math.min(110, dx));
  let ignorarClic = false;
  const galeria = $('galeria');
  galeria.addEventListener('pointerdown', () => { ignorarClic = false; });
  deslizable(galeria, (t) => t.closest('.lanzar'), {
    alMover(b, dx, armado) {
      ignorarClic = true; // un deslizamiento no es además un toque
      b.classList.add('arrastrando');
      b.style.transform = `translateX(${limitar(dx)}px)`;
      b.parentElement.classList.add('arrastrada');
      b.parentElement.classList.toggle('armada', armado);
      b.querySelector('.pista span').textContent = armado ? 'Suelta para lanzar' : 'Desliza para lanzar';
    },
    alFinal(b) {
      b.classList.remove('arrastrando');
      b.style.transform = '';
      b.parentElement.classList.remove('arrastrada', 'armada');
    },
    alSoltar: (b) => lanzar(b.parentElement.dataset.clave)
  });

  galeria.addEventListener('click', (ev) => {
    const r = ev.target.closest('.btn-respaldo');
    if (r) return fijarRespaldo(r.dataset.tipo, r.parentElement.dataset.clave);
    const b = ev.target.closest('.lanzar');
    if (!b) return;
    if (ignorarClic && ev.detail !== 0) { ignorarClic = false; return; }
    lanzar(b.parentElement.dataset.clave);
  });

  /* ---------- Respaldo ---------- */
  function fijarRespaldo(tipo, clave) {
    const quitar = !clave || (respaldo && respaldo.archivo === clave);
    return pedir(
      { t: 'fallback', tipo, archivo: quitar ? null : clave },
      quitar ? 'Respaldo quitado' : `Respaldo del stand: ${titulo(clave)}`
    );
  }

  function pintarRespaldo() {
    $('respaldo-nombre').textContent = respaldo ? titulo(respaldo.archivo) : 'ninguno';
    $('btn-quitar-respaldo').hidden = !respaldo;
  }
  $('btn-quitar-respaldo').addEventListener('click', () => fijarRespaldo(null, null));

  /* ---------- Qué hay en pantalla ---------- */
  // Clave de lo que emite una tele: id de playlist, vídeo, o imagen/vídeo de espera. null = logo.
  function emitiendo(e) {
    if (!e) return null;
    if (e.modo === 'playlist') return e.playlist ? e.playlist.id : null;
    if (e.modo === 'video') return e.archivo;
    return e.espera ? e.espera.archivo : null;
  }

  function resumenDestino() {
    const lista = telesDestino().map((t) => estados[t.id]).filter(Boolean);
    const activas = lista.filter((e) => e.modo === 'video' || e.modo === 'playlist');
    return {
      lista,
      activas,
      pausado: activas.length > 0 && activas.every((e) => e.pausado),
      claves: new Set(lista.map(emitiendo))
    };
  }

  function pintarEstado() {
    const resumen = resumenDestino();
    const { lista, activas, claves } = resumen;
    const pausado = resumen.pausado && !reanudandose();
    const total = telesDestino().length;

    // Tarjetas: en pantalla, enviando y respaldo
    for (const t of galeria.children) {
      const clave = t.dataset.clave;
      const n = lista.filter((e) => emitiendo(e) === clave).length;
      t.classList.toggle('en-pantalla', n > 0);
      t.classList.toggle('enviando', !!pendiente && pendiente.clave === clave);
      const etiqueta = t.querySelector('.etiqueta');
      const texto = pendiente && pendiente.clave === clave ? 'Enviando' : !n ? '' : total > 1 ? `En pantalla ${n}/${total}` : 'En pantalla';
      if (etiqueta.textContent !== texto) etiqueta.textContent = texto;
      const b = t.querySelector('.lanzar');
      b.setAttribute('aria-current', String(n > 0));
      const r = t.querySelector('.btn-respaldo');
      if (r) {
        const activo = !!respaldo && respaldo.archivo === clave;
        r.setAttribute('aria-pressed', String(activo));
        r.setAttribute('aria-label', activo ? 'Quitar como respaldo sin conexión' : 'Usar como respaldo sin conexión');
      }
    }

    // Barra del reproductor
    $('ahora-destino').textContent = nombreDestino();
    const operativo = sala.conectado && autorizado && teles.length > 0;
    const unico = claves.size === 1 ? [...claves][0] : undefined;
    $('ahora-titulo').textContent = !lista.length ? 'Nada en reproducción'
      : claves.size > 1 ? 'Cada pantalla emite algo distinto'
        : unico === null ? 'Logo en espera'
          : (playlists.find((p) => p.id === unico) || {}).nombre || (lista[0].playlist || {}).nombre || titulo(unico);

    const btn = $('btn-pausa');
    btn.querySelector('use').setAttribute('href', pausado ? '#i-play' : '#i-pausa');
    btn.querySelector('span').textContent = pausado ? 'Reanudar' : 'Pausa';
    btn.disabled = !operativo || !activas.length;
    btn.classList.toggle('activo', pausado);
    $('btn-anterior').disabled = $('btn-siguiente').disabled = !operativo || !medios.length;
    $('btn-detener').disabled = !operativo;
    document.querySelectorAll('.encuadre button').forEach((b) => {
      b.disabled = !operativo;
      b.setAttribute('aria-pressed', String(lista.length > 0 && lista.every((x) => (x.ajuste || 'cover') === b.dataset.ajuste)));
    });
    $('btn-identificar').disabled = !operativo;
    $('btn-quitar-espera').hidden = !operativo || !lista.some((e) => e.espera);
    pintarProgreso();
    pintarConexion();
    pintarVacio(galeria.children.length);
  }

  /* ---------- Barra de reproducción ---------- */
  // Mientras suena un vídeo, la posición se calcula en cada fotograma a partir de la marca sincronizada (horaInicio,
  // hora de la sala). Con el dedo puesto manda el dedo; al soltar, un bloqueo corto evita el rebote mientras la sala
  // confirma y las teles saltan.
  const CADA_MS = 250;            // mínimo entre órdenes «buscar» al arrastrar: el Fire TV decodifica cada fotograma
  const CAMBIO_MIN_S = 0.15;       // movimientos menores no se envían (la orden de soltar sale siempre)
  const BLOQUEO_MS = 400;
  const PRECISION_DESDE_PX = 24;   // subir el dedo más de esto reduce la sensibilidad…
  const PRECISION_HASTA_PX = 144;  // …hasta 0,25× a esta altura
  const barraTiempo = $('barra-tiempo');
  const carril = barraTiempo.querySelector('.progreso');
  let anchoCarril = 0;
  let pista = null;    // vídeo que se está pintando: { e, dur }
  let arrastre = null; // dedo sobre la barra
  let bloqueo = null;  // { archivo, segundo, marca, hasta, avanza, reproduciendo }
  let porReanudar = null; // { ids, archivo }: teles que el arrastre dejó en pausa sin poder reanudarlas
  let cuadro = 0;      // requestAnimationFrame pendiente

  // Vista previa local del arrastre: el mismo vídeo. Con la barra activa solo se piden los metadatos (datos móviles);
  // los fragmentos de cada fotograma llegan al arrastrar
  const flotante = $('flotante');
  const previa = $('previa');
  let clavePrevia = null;

  function cargarPrevia(clave) {
    if (clave === clavePrevia) return;
    clavePrevia = clave;
    if (clave) previa.src = Medios.url(clave);
    else { previa.removeAttribute('src'); previa.load(); }
  }

  // Un salto cada vez: reasignar currentTime mientras aún busca cancela el anterior y no llega a pintar ninguno
  function moverPrevia() {
    if (!arrastre || previa.seeking || !previa.readyState) return;
    const s = Math.min(arrastre.segundo, arrastre.dur - 0.05);
    if (Math.abs(previa.currentTime - s) > 0.01) previa.currentTime = s;
  }

  const acotar = (v, max) => Math.max(0, Math.min(max, v));
  const poner = (nodo, texto) => { if (nodo.textContent !== texto) nodo.textContent = texto; };

  // Vídeo que se puede recorrer: todas las teles del destino que emiten vídeo emiten el mismo
  function videoBuscable() {
    const { activas } = resumenDestino();
    const e = activas[0];
    if (!e || !activas.every((x) => x.modo === 'video' && x.archivo === e.archivo)) return null;
    const dur = duraciones.get(e.archivo);
    if (!dur) { pedirDuracion(e.archivo); return null; }
    return { e, dur };
  }

  // Teles de `ids` que siguen emitiendo ese vídeo
  const conEseVideo = (ids, archivo) => ids.filter((id) => estados[id] && estados[id].modo === 'video' && estados[id].archivo === archivo);
  const bloqueado = () => !!bloqueo && performance.now() < bloqueo.hasta;
  // La pausa que pone el propio arrastre no es una pausa del usuario: la interfaz sigue mostrando «reproduciendo»
  const reanudandose = () => (arrastre ? arrastre.reproduciendo.length > 0 : bloqueado() && bloqueo.avanza);

  function posicion({ e, dur }) {
    if (arrastre && arrastre.archivo === e.archivo) return arrastre.segundo;
    if (bloqueado() && bloqueo.archivo === e.archivo) {
      return acotar(bloqueo.segundo + (bloqueo.avanza ? (performance.now() - bloqueo.marca) / 1000 : 0), dur);
    }
    return acotar(e.pausado ? e.segundoPausado : (Reloj.ahoraServidor() - e.horaInicio) / 1000, dur);
  }

  function dibujar(fraccion) {
    $('progreso').style.transform = `scaleX(${fraccion})`;
    $('tirador').style.transform = `translateX(${fraccion * anchoCarril}px)`;
  }

  const enPausa = () => !reanudandose() && (bloqueado() ? !bloqueo.avanza : !arrastre && pista.e.pausado);

  function pintarCuadro() {
    const pos = posicion(pista);
    moverPrevia();
    const detalle = `${reloj(pos)} / ${reloj(pista.dur)}`;
    dibujar(pos / pista.dur);
    poner($('ahora-detalle'), enPausa() ? `${detalle} · En pausa` : detalle);
    const entero = String(Math.floor(pos));
    if (barraTiempo.getAttribute('aria-valuenow') !== entero) {
      barraTiempo.setAttribute('aria-valuenow', entero);
      barraTiempo.setAttribute('aria-valuetext', detalle);
    }
    return pos;
  }

  function animar() {
    cuadro = 0;
    if (!pista) return;
    const fijado = bloqueado(); // antes de pintar: el fotograma en que caduca el bloqueo aún pide otro
    const pos = pintarCuadro();
    if (arrastre || fijado || (!pista.e.pausado && pos < pista.dur)) cuadro = requestAnimationFrame(animar);
  }

  // Se llama con cada novedad de la sala. Con el dedo puesto no se toca la barra.
  function pintarProgreso() {
    if (arrastre) return;
    pista = videoBuscable();
    cargarPrevia(pista ? pista.e.archivo : null);
    barraTiempo.setAttribute('aria-disabled', String(!(pista && sala.conectado && autorizado)));
    cancelAnimationFrame(cuadro);
    if (pista) {
      barraTiempo.setAttribute('aria-valuemax', String(Math.round(pista.dur)));
      animar();
      return;
    }
    const { lista, activas, claves } = resumenDestino();
    const e = claves.size === 1 ? activas[0] : null;
    let detalle = '';
    let avance = 0;
    if (e && e.modo === 'playlist' && e.playlist) {
      const p = e.playlist;
      if (p.indice === null) detalle = `Playlist de ${p.total}`;
      else {
        detalle = `${p.indice + 1} de ${p.total} · ${titulo(p.archivo)}`;
        avance = (p.indice + 1) / p.total;
      }
    } else if (!activas.length && lista.length && claves.size === 1 && [...claves][0] !== null) {
      detalle = 'Fondo de espera';
    }
    if (activas.length && activas.every((x) => x.pausado)) detalle += `${detalle ? ' · ' : ''}En pausa`;
    poner($('ahora-detalle'), detalle);
    dibujar(avance);
  }

  new ResizeObserver(([r]) => { anchoCarril = r.contentRect.width; pintarProgreso(); }).observe(carril);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) pintarProgreso(); });

  // Orden definitiva. Si el vídeo estaba en marcha antes de agarrar la barra, `reanudar` sale justo detrás.
  function buscarSegundo(segundo, { ids, archivo, dur, avanza, reproduciendo }) {
    const s = Number(acotar(segundo, dur - 0.3).toFixed(2));
    const marca = performance.now();
    const mio = bloqueo = { archivo, segundo: s, marca, hasta: marca + BLOQUEO_MS, avanza, reproduciendo };
    const envios = [pedir({ t: 'orden', tele: ids, accion: 'buscar', segundo: s })];
    if (reproduciendo.length) envios.push(pedir({ t: 'orden', tele: reproduciendo, accion: 'reanudar' }));
    pintarEstado();
    Promise.all(envios).then((oks) => {
      if (bloqueo !== mio) return; // ya hay un salto más nuevo
      if (oks.includes(false)) bloqueo = null;
      else mio.hasta = Math.max(mio.hasta, performance.now() + 250); // margen para que lleguen los estados
      pintarEstado();
    });
  }

  // Órdenes intermedias durante el arrastre, sin esperar respuesta: solo si el segundo cambia lo bastante y como mucho
  // una cada CADA_MS. Con el dedo quieto no sale nada y la tele mantiene el fotograma.
  const segundoDeArrastre = (d) => Number(acotar(d.segundo, d.dur - 0.3).toFixed(2));
  const sinCambio = (d, s) => Math.abs(s - d.enviado) <= CAMBIO_MIN_S;

  function enviarIntermedio() {
    const d = arrastre;
    if (!d || d.temporizador || sinCambio(d, segundoDeArrastre(d))) return;
    d.temporizador = setTimeout(() => {
      d.temporizador = 0;
      if (arrastre !== d) return;
      const s = segundoDeArrastre(d);
      if (sinCambio(d, s)) return;
      d.enviado = s;
      d.enviadoEn = performance.now();
      sala.enviar({ t: 'orden', tele: d.ids, accion: 'buscar', segundo: s });
    }, Math.max(0, d.enviadoEn + CADA_MS - performance.now()));
  }

  function moverDedo(ev) {
    const d = arrastre;
    const r = carril.getBoundingClientRect();
    const subida = d.y - ev.clientY;
    const factor = 1 - 0.75 * acotar((subida - PRECISION_DESDE_PX) / (PRECISION_HASTA_PX - PRECISION_DESDE_PX), 1);
    // Sin precisión fina, la barra va justo bajo el dedo; después, se mueve en relativo para no dar saltos
    if (factor < 1) d.relativo = true;
    d.segundo = acotar(d.relativo ? d.segundo + ((ev.clientX - d.x) / r.width) * d.dur * factor : ((ev.clientX - r.left) / r.width) * d.dur, d.dur);
    d.x = ev.clientX;
    $('burbuja-fina').hidden = factor === 1;
    pintarCuadro();
    poner($('burbuja-tiempo'), reloj(d.segundo));
    const ancho = flotante.offsetWidth;
    const centro = r.left + (d.segundo / d.dur) * r.width;
    const x = Math.max(4, Math.min(innerWidth - ancho - 4, centro - ancho / 2));
    // Encima de la barra y, con precisión fina, subiendo con el dedo para que no la tape
    const base = Math.min(barraTiempo.getBoundingClientRect().top, ev.clientY - 24);
    flotante.style.transform = `translate(${x}px, ${Math.max(4, base - 10 - flotante.offsetHeight)}px)`;
  }

  barraTiempo.addEventListener('pointerdown', (ev) => {
    if (arrastre || ev.button !== 0 || barraTiempo.getAttribute('aria-disabled') !== 'false') return;
    const v = videoBuscable();
    if (!v) return;
    ev.preventDefault();
    barraTiempo.setPointerCapture(ev.pointerId);
    pista = v;
    const { archivo } = v.e;
    const ids = conEseVideo(telesDestino().map((t) => t.id), archivo);
    // Recién soltada la barra, los estados aún pueden decir «en pausa»: vale lo que se acaba de ordenar
    const reproduciendo = bloqueado() && bloqueo.archivo === archivo && bloqueo.avanza
      ? bloqueo.reproduciendo
      : ids.filter((id) => !estados[id].pausado);
    arrastre = {
      id: ev.pointerId, ids, reproduciendo, avanza: reproduciendo.length > 0, archivo, dur: v.dur,
      x: ev.clientX, y: ev.clientY, segundo: posicion(v), relativo: false, enviado: null, enviadoEn: 0, temporizador: 0
    };
    porReanudar = null;
    barraTiempo.classList.add('arrastrando');
    cargarPrevia(archivo);
    flotante.hidden = false;
    anchoCarril = carril.clientWidth;
    moverDedo(ev);
    // Las teles se congelan en el fotograma bajo el dedo
    if (reproduciendo.length) sala.enviar({ t: 'orden', tele: reproduciendo, accion: 'pausar' });
    arrastre.enviado = segundoDeArrastre(arrastre);
    arrastre.enviadoEn = performance.now();
    sala.enviar({ t: 'orden', tele: ids, accion: 'buscar', segundo: arrastre.enviado });
    if (navigator.vibrate) navigator.vibrate(8);
    cancelAnimationFrame(cuadro);
    animar();
  });
  barraTiempo.addEventListener('pointermove', (ev) => {
    if (!arrastre || ev.pointerId !== arrastre.id) return;
    moverDedo(ev);
    enviarIntermedio();
  });
  function soltarBarra(ev) {
    if (!arrastre || ev.pointerId !== arrastre.id) return;
    if (ev.type === 'pointerup') moverDedo(ev);
    const d = arrastre;
    arrastre = null;
    clearTimeout(d.temporizador);
    barraTiempo.classList.remove('arrastrando');
    flotante.hidden = true;
    // Solo a las teles que sigan con ese vídeo (otro mando pudo cambiarlo mientras se arrastraba)
    const ids = conEseVideo(d.ids, d.archivo);
    const reproduciendo = conEseVideo(d.reproduciendo, d.archivo);
    if (!sala.conectado) {
      if (reproduciendo.length) porReanudar = { ids: reproduciendo, archivo: d.archivo };
      aviso('Sin conexión con el stand', true);
      pintarEstado();
    } else if (ids.length) buscarSegundo(d.segundo, { ...d, ids, reproduciendo });
    else pintarEstado();
  }
  // Si el corte pilló un arrastre, las teles se reanudan al volver
  sala.on('estados', () => {
    if (!porReanudar) return;
    const ids = conEseVideo(porReanudar.ids, porReanudar.archivo).filter((id) => estados[id].pausado);
    porReanudar = null;
    if (ids.length) pedir({ t: 'orden', tele: ids, accion: 'reanudar' });
  });
  // Móvil bloqueado o cambio de app con el dedo puesto: se suelta la barra para no dejar las teles congeladas
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && arrastre) soltarBarra({ type: 'pointercancel', pointerId: arrastre.id });
  });
  barraTiempo.addEventListener('pointerup', soltarBarra);
  barraTiempo.addEventListener('pointercancel', soltarBarra); // lo ya enviado se confirma donde quedó
  barraTiempo.addEventListener('keydown', (ev) => {
    const paso = { ArrowLeft: -5, ArrowRight: 5 }[ev.key];
    const v = paso && barraTiempo.getAttribute('aria-disabled') === 'false' && videoBuscable();
    if (!v) return;
    ev.preventDefault();
    const ids = conEseVideo(telesDestino().map((t) => t.id), v.e.archivo);
    buscarSegundo(posicion(v) + paso, { ids, archivo: v.e.archivo, dur: v.dur, avanza: !v.e.pausado, reproduciendo: [] });
  });

  function pintarTodo() {
    pintarTeles();
    pintarEstado();
  }

  /* ---------- Controles ---------- */
  // Anterior / siguiente dentro de la pestaña de vídeos o imágenes, partiendo de lo que se emite
  function saltarEnBiblioteca(paso) {
    const actual = [...resumenDestino().claves].map(medio).find(Boolean);
    const tipo = actual ? actual.tipo : pestana === 'imagen' ? 'imagen' : 'video';
    const lista = medios.filter((m) => m.tipo === tipo).sort((a, b) => a.nombre.localeCompare(b.nombre, 'es', { numeric: true }));
    if (!lista.length) return;
    const i = actual ? lista.findIndex((m) => m.clave === actual.clave) : -1;
    const j = i < 0 ? (paso > 0 ? 0 : lista.length - 1) : (i + paso + lista.length) % lista.length;
    lanzar(lista[j].clave);
  }

  $('btn-anterior').addEventListener('click', () => saltarEnBiblioteca(-1));
  $('btn-siguiente').addEventListener('click', () => saltarEnBiblioteca(1));
  $('btn-pausa').addEventListener('click', () => orden({ accion: resumenDestino().pausado ? 'reanudar' : 'pausar' }));
  $('btn-detener').addEventListener('click', () => orden({ accion: 'reposo' }, `Detenido · ${nombreDestino()}`));
  $('btn-identificar').addEventListener('click', () => orden({ accion: 'identificar' }, `Identificando: ${nombreDestino()}`));
  $('btn-quitar-espera').addEventListener('click', () => orden({ accion: 'quitar-fondo' }, `Logo restaurado · ${nombreDestino()}`));

  // Encuadre de las teles del destino
  document.querySelector('.encuadre').addEventListener('click', (ev) => {
    const b = ev.target.closest('button');
    if (!b) return;
    const ajuste = b.dataset.ajuste;
    orden({ accion: 'ajuste', ajuste }, `${ajuste === 'cover' ? 'Llenar pantalla' : 'Original completo'} · ${nombreDestino()}`);
  });

  // Deslizar sobre el título de la barra: ← siguiente · → anterior
  deslizable($('ahora'), () => ($('btn-siguiente').disabled ? null : $('ahora')), {
    alMover(z, dx, armado) {
      z.classList.add('arrastrando');
      z.classList.toggle('armada', armado);
      z.style.transform = `translateX(${limitar(dx)}px)`;
      $('ahora-destino').textContent = dx < 0 ? 'Siguiente' : 'Anterior';
    },
    alFinal(z) {
      z.classList.remove('arrastrando', 'armada');
      z.style.transform = '';
      $('ahora-destino').textContent = nombreDestino();
    },
    alSoltar: (z, dx) => saltarEnBiblioteca(dx < 0 ? 1 : -1)
  });

  // El gesto «atrás» del móvil (desde el borde) no debe sacar del mando: queda una entrada de historial delante,
  // que se repone en el siguiente toque (el navegador exige un gesto del usuario para que cuente).
  window.addEventListener('pointerup', () => {
    if (!(history.state && history.state.mando)) history.pushState({ mando: true }, '');
  });

  /* ---------- Ajustes (stand y PIN) ---------- */
  function abrirAjustes(error) {
    const d = $('dlg-ajustes');
    $('ajustes-error').textContent = error || '';
    $('ajustes-error').hidden = !error;
    if (d.open) return;
    $('campo-stand').value = grupo;
    $('campo-pin').value = leer(CLAVE_PIN);
    pintarRespaldo();
    d.showModal();
  }
  $('btn-ajustes').addEventListener('click', () => abrirAjustes());
  $('btn-cancelar').addEventListener('click', () => $('dlg-ajustes').close());
  $('form-ajustes').addEventListener('submit', () => {
    const pin = $('campo-pin').value.trim();
    guardar(CLAVE_PIN, pin);
    const nuevo = $('campo-stand').value.toLowerCase().trim().replace(/[^a-z0-9-]/g, '');
    if (nuevo && nuevo !== grupo) location.search = `?grupo=${encodeURIComponent(nuevo)}`;
    else if (!autorizado && sala.conectado && pin) sala.pedir({ t: 'auth', pin }).catch(() => aviso('La sala no ha respondido', true));
  });

  /* ---------- Arranque ---------- */
  $('nombre-stand').textContent = grupo;
  pintarTodo();
  pintarGaleria();

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch((err) => console.warn('[sw] no se pudo registrar:', err && err.message));
  }
})();
