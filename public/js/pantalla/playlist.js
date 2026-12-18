// Reproductor de playlists de la tele.
//
// Sincronización: el servidor envía la playlist con `startAt` (hora del servidor, ms). La posición en la lista
// NO depende de eventos de vídeo ni de temporizadores encadenados, sino de una función pura del reloj:
//     transcurrido = ahoraServidor() - startAt   →   (ítem, ciclo, offset) = calcular(duraciones, transcurrido, bucle)
// Con el reloj de `Reloj` todas las teles de un grupo calculan lo mismo, y una tele que se conecta tarde o se
// recupera de un corte cae directamente en el ítem y el segundo que toca. Las imágenes duran `duracion` s; la
// duración de cada vídeo se mide leyendo los metadatos del propio archivo (caché local).
//
// Sin pantallazos negros: hay DOS capas (cada una con <video> + <img>). Mientras suena la activa, la siguiente
// se precarga (de la caché local) con su primer fotograma ya decodificado; al llegar la hora se pone encima y,
// cuando ya se ve, se libera la anterior (se revoca su ObjectURL). Si la siguiente no llegó a tiempo, la
// anterior sigue visible (último fotograma) hasta que esté lista.
//
// Este archivo no toca el DOM al cargarse: `calcular` y `claveDe` son puros y los usa el simulador tal cual.
const Playlist = (() => {
  const DERIVA_MAX_MS = 700;        // desvío vídeo ↔ reloj que se corrige con un seek
  const MIN_ENTRE_SEEKS_MS = 4000;  // no corregir más a menudo (cada seek puede dar un tirón)
  const SEGUNDO_PLANO_MS = 2000;    // revisión periódica de la posición (cambios de reloj, esperas, deriva)
  const LIBERAR_ANTERIOR_MS = 350;  // la capa vieja se libera cuando la nueva ya lleva este tiempo visible
  const PLAZO_CARGA_MS = 15000;
  const DURACION_FALLO_MS = 1000;   // vídeo ilegible: se salta casi al instante

  // ---------------------------------------------------------------- Lógica pura -----------------------------------
  // durs: duración (ms) de cada ítem · ms: tiempo desde startAt (negativo = aún no ha arrancado)
  // → { espera } (ms hasta el arranque) | { fin: true } | { indice, ciclo, offset, restante, fin: false }
  function calcular(durs, ms, bucle) {
    const total = durs.reduce((a, b) => a + b, 0);
    if (!durs.length || !(total > 0)) return { fin: true };
    if (ms < 0) return { espera: -ms };
    let t = ms;
    let ciclo = 0;
    if (bucle) {
      ciclo = Math.floor(t / total);
      t -= ciclo * total;
    } else if (t >= total) {
      return { fin: true };
    }
    let i = 0;
    while (i < durs.length - 1 && t >= durs[i]) { t -= durs[i]; i++; }
    return { indice: i, ciclo, offset: t, restante: durs[i] - t, fin: false };
  }

  // Identifica el contenido de una playlist (distingue lanzamientos de la misma lista editada entre medias)
  const claveDe = (snap) => `${snap.id}|${snap.bucle ? 1 : 0}|${snap.items.map((i) => `${i.tipo}:${i.archivo}:${i.duracion || 0}`).join(';')}`;

  // ---------------------------------------------------------------- Estado de ejecución ---------------------------
  let cfg = null;
  let capas = null;      // [{ el, video, img, obj, indice, gen, listo }]
  let sesion = null;
  let audioBloqueado = false;
  // 'url|tamaño' → ms (solo cuando el archivo viene de la caché local). Se recuerda entre arranques para que
  // la tele no tenga que medir todos los vídeos antes de poder mostrar el primero.
  const CLAVE_DURACIONES = 'plDuraciones';
  const memoDuraciones = new Map();
  try {
    const guardado = JSON.parse(localStorage.getItem(CLAVE_DURACIONES) || '[]');
    if (Array.isArray(guardado)) guardado.forEach(([k, v]) => { if (typeof k === 'string' && v > 0) memoDuraciones.set(k, v); });
  } catch { /* sin localStorage o contenido ilegible */ }
  function recordarDuracion(clave, ms) {
    memoDuraciones.set(clave, ms);
    try { localStorage.setItem(CLAVE_DURACIONES, JSON.stringify([...memoDuraciones].slice(-300))); } catch { /* ignorar */ }
  }

  const esperar = (ms) => new Promise((r) => setTimeout(r, ms));
  // item.archivo es la clave del manifiesto ("media/…"); su URL es también la clave de la caché local
  const urlDe = (item) => `/${item.archivo.split('/').map(encodeURIComponent).join('/')}`;

  // opciones: ahora() (ms del servidor) · listo() (¿reloj sincronizado?) · audio() → { volumen, mute }
  //   alMostrar() (primer ítem ya visible: la página pasa a «modo playlist») · alCambiar(info) (ítem nuevo)
  //   alTerminar({ id, startAt }) (sin bucle: se acabó) · alBloquearAudio() (autoplay con sonido bloqueado)
  function iniciar(opciones) {
    cfg = {
      ahora: () => Date.now(), listo: () => true, audio: () => ({ volumen: 1, mute: false }),
      alMostrar() {}, alCambiar() {}, alTerminar() {}, alBloquearAudio() {}, ...opciones
    };
    capas = Array.from(document.querySelectorAll('#playlist .capa-pl')).map((el) => ({
      el, video: el.querySelector('video'), img: el.querySelector('img'), obj: null, indice: -1, gen: 0, listo: null
    }));
    capas.forEach((c) => c.video.addEventListener('error', () => alErrorCapa(c)));
  }

  // Error de reproducción en la capa visible (tras haberse cargado bien): se recarga a los 3 s. El reloj sigue
  // mandando, así que aunque no se recupere, al llegar la hora del siguiente ítem la pantalla avanza sola.
  function alErrorCapa(capa) {
    const s = sesion;
    if (!s || !s.vivo || s.activa !== capa || !capa.video.getAttribute('src') || capa.reintento) return;
    console.warn('[playlist] error de reproducción, se reintenta en 3 s', capa.video.error && capa.video.error.code);
    capa.reintento = setTimeout(() => {
      capa.reintento = null;
      if (!s.vivo || s.activa !== capa || !capa.video.getAttribute('src')) return;
      capa.video.load();
      avanzar(s);
    }, 3000);
  }

  // --- Medios -----------------------------------------------------------------------------------------------------
  async function abrirFuente(item) {
    const u = urlDe(item);
    try {
      const blob = await Almacen.obtener(u);
      if (blob) return { src: URL.createObjectURL(blob), local: true, memo: `${u}|${blob.size}` };
    } catch (err) {
      console.warn('[playlist] caché ilegible, se usa la red:', err && err.message);
    }
    return { src: u, local: false, memo: null };
  }

  const revocar = (fuente) => { if (fuente && fuente.local) URL.revokeObjectURL(fuente.src); };

  // Resuelve cuando ocurre alguno de `ok`; rechaza con `mal` o por plazo
  function esperarEvento(el, ok, mal) {
    return new Promise((resolver, rechazar) => {
      const limpiar = () => {
        clearTimeout(plazo);
        ok.forEach((n) => el.removeEventListener(n, alOk));
        el.removeEventListener(mal, alMal);
      };
      const alOk = () => { limpiar(); resolver(); };
      const alMal = () => { limpiar(); rechazar(new Error('no se pudo cargar')); };
      const plazo = setTimeout(() => { limpiar(); rechazar(new Error('plazo de carga agotado')); }, PLAZO_CARGA_MS);
      ok.forEach((n) => el.addEventListener(n, alOk));
      el.addEventListener(mal, alMal);
    });
  }

  // Duración de un vídeo en ms leyendo solo sus metadatos (elemento aparte, sin tocar las capas)
  async function medirVideo(item) {
    const fuente = await abrirFuente(item);
    if (fuente.memo && memoDuraciones.has(fuente.memo)) { revocar(fuente); return memoDuraciones.get(fuente.memo); }
    const v = document.createElement('video');
    try {
      v.preload = 'metadata';
      v.muted = true;
      v.src = fuente.src;
      await esperarEvento(v, ['loadedmetadata'], 'error');
      if (!isFinite(v.duration) || v.duration <= 0) throw new Error('duración desconocida');
      const ms = Math.round(v.duration * 100) * 10; // a 10 ms: pequeñas diferencias entre navegadores no deben descuadrar a las teles
      if (fuente.memo) recordarDuracion(fuente.memo, ms);
      return ms;
    } catch (err) {
      console.warn('[playlist] no se pudo medir', item.archivo, err && err.message);
      return DURACION_FALLO_MS;
    } finally {
      v.removeAttribute('src');
      v.load();
      revocar(fuente);
    }
  }

  async function medirDuraciones(s) {
    const durs = [];
    for (const item of s.snap.items) {
      if (!s.vivo) return null;
      durs.push(item.tipo === 'imagen' ? Math.round(item.duracion * 1000) : await medirVideo(item));
    }
    return durs;
  }

  // --- Capas ------------------------------------------------------------------------------------------------------
  function liberarCapa(capa) {
    clearTimeout(capa.reintento);
    capa.reintento = null;
    capa.gen++;
    capa.indice = -1;
    capa.listo = null;
    capa.video.pause();
    capa.video.removeAttribute('src');
    capa.video.load();
    capa.img.removeAttribute('src');
    capa.video.classList.add('oculto');
    capa.img.classList.add('oculto');
    capa.el.classList.remove('activa', 'debajo');
    if (capa.obj) { URL.revokeObjectURL(capa.obj); capa.obj = null; }
  }

  // Carga el ítem en la capa (de la caché local; red solo si aún no está descargado) y espera al primer fotograma
  function prepararCapa(s, capa, indice) {
    const item = s.snap.items[indice];
    const gen = ++capa.gen;
    capa.indice = indice;
    capa.listo = (async () => {
      const fuente = await abrirFuente(item);
      if (gen !== capa.gen) { revocar(fuente); return false; }
      if (capa.obj) URL.revokeObjectURL(capa.obj);
      capa.obj = fuente.local ? fuente.src : null;
      try {
        if (item.tipo === 'video') {
          const v = capa.video;
          v.muted = true;
          v.loop = false;
          v.preload = 'auto';
          v.src = fuente.src;
          v.load();
          capa.img.removeAttribute('src');
          await esperarEvento(v, ['loadeddata', 'canplay'], 'error');
          if (gen !== capa.gen) return false;
          v.classList.remove('oculto');
          capa.img.classList.add('oculto');
        } else {
          const im = capa.img;
          im.src = fuente.src;
          capa.video.removeAttribute('src');
          capa.video.load();
          if (im.decode) await im.decode(); else await esperarEvento(im, ['load'], 'error');
          if (gen !== capa.gen) return false;
          im.classList.remove('oculto');
          capa.video.classList.add('oculto');
        }
        return true;
      } catch (err) {
        console.warn('[playlist] no se pudo preparar', item.archivo, err && err.message);
        return false;
      }
    })();
    return capa.listo;
  }

  function aplicarAudio() {
    if (!capas) return;
    const a = cfg.audio();
    capas.forEach((c) => {
      c.video.volume = Math.min(1, Math.max(0, a.volumen));
      c.video.muted = !!a.mute || audioBloqueado;
    });
  }

  function reproducir(v) {
    const p = v.play();
    if (p && p.catch) {
      p.catch(() => {
        if (v.muted) return; // ya en silencio: no es cosa del audio
        audioBloqueado = true;
        v.muted = true;
        cfg.alBloquearAudio();
        v.play().catch(() => {});
      });
    }
  }

  // --- Línea de tiempo --------------------------------------------------------------------------------------------
  function posicionAhora(s) {
    const ms = s.pausado ? s.posPausaMs : cfg.ahora() - s.startAt;
    return calcular(s.durs, ms, s.snap.bucle);
  }

  function siguienteIndice(s, i) {
    const n = s.snap.items.length;
    if (i + 1 < n) return i + 1;
    return s.snap.bucle ? 0 : null;
  }

  function terminar(s) {
    if (s.terminada) return;
    s.terminada = true;
    clearTimeout(s.timer);
    cfg.alTerminar({ id: s.snap.id, startAt: s.startAt });
  }

  function informar(s, pos) {
    s.ultimoInforme = `${s.startAt}|${pos.indice}|${pos.ciclo}`;
    const item = s.snap.items[pos.indice];
    cfg.alCambiar({ id: s.snap.id, startAt: s.startAt, indice: pos.indice, ciclo: pos.ciclo, total: s.snap.items.length, archivo: item.archivo, tipo: item.tipo });
  }

  function programarLimite(s, pos) {
    clearTimeout(s.timer);
    if (s.pausado) return;
    s.timer = setTimeout(() => avanzar(s), Math.max(0, pos.restante) + 2);
  }

  // Precarga el ítem siguiente en la capa libre (la que no se ve)
  function precargarSiguiente(s) {
    const n = siguienteIndice(s, s.indiceMostrado);
    if (n === null) return;
    const libre = capas.find((c) => c !== s.activa);
    if (libre.indice !== n) prepararCapa(s, libre, n);
  }

  // Pone en pantalla el ítem `indice` (cargándolo si no estaba precargado) y retoma la posición que marca el reloj
  async function presentar(s, indice) {
    if (s.presentando === indice) return;
    s.presentando = indice;
    const token = ++s.token;
    const libre = capas.find((c) => c !== s.activa);
    if (libre.indice !== indice || !libre.listo) prepararCapa(s, libre, indice);
    const ok = await libre.listo;
    if (!s.vivo || token !== s.token) return;
    s.presentando = null;

    // Mientras cargaba pasó tiempo: se recalcula dónde toca estar ahora
    const pos = posicionAhora(s);
    if (pos.espera !== undefined) return avanzar(s);
    if (pos.fin) return terminar(s);
    if (pos.indice !== indice) return presentar(s, pos.indice);

    const anterior = s.activa;
    if (ok) {
      aplicarAudio();
      if (s.snap.items[indice].tipo === 'video') {
        const v = libre.video;
        if (pos.offset > 150) v.currentTime = pos.offset / 1000;
        if (s.pausado) v.pause(); else reproducir(v);
      }
      if (!s.mostrado) { s.mostrado = true; cfg.alMostrar(); }
      libre.el.classList.remove('debajo');
      libre.el.classList.add('activa');
      if (anterior) { anterior.el.classList.remove('activa'); anterior.el.classList.add('debajo'); }
      s.activa = libre;
      // Cuando el nuevo ya se ve, se libera el viejo y se precarga el siguiente
      setTimeout(() => {
        if (!s.vivo || s.activa !== libre) return;
        if (anterior) liberarCapa(anterior);
        precargarSiguiente(s);
      }, LIBERAR_ANTERIOR_MS);
    }
    // Si no se pudo cargar (archivo roto) se deja lo anterior en pantalla hasta el siguiente ítem
    s.indiceMostrado = pos.indice;
    s.cicloMostrado = pos.ciclo;
    s.ultimoSeek = 0;
    informar(s, pos);
    programarLimite(s, pos);
  }

  // Revisión idempotente: se llama al llegar la hora del siguiente ítem, al cambiar el estado y cada pocos segundos
  function avanzar(s) {
    if (!s.vivo || !s.durs || s.terminada) return;
    clearTimeout(s.timer);
    const pos = posicionAhora(s);

    if (pos.espera !== undefined) { // aún no es la hora de arranque: se precarga el primer ítem y se espera
      const libre = capas.find((c) => c !== s.activa);
      if (libre.indice !== 0) prepararCapa(s, libre, 0);
      s.timer = setTimeout(() => avanzar(s), Math.min(pos.espera, SEGUNDO_PLANO_MS));
      return;
    }
    if (pos.fin) return terminar(s);

    if (s.activa && s.indiceMostrado === pos.indice && s.cicloMostrado === pos.ciclo) {
      // Mismo ítem: solo mantener el vídeo a la par con el reloj (y avisar si el lanzamiento es nuevo)
      if (s.ultimoInforme !== `${s.startAt}|${pos.indice}|${pos.ciclo}`) informar(s, pos);
      const item = s.snap.items[pos.indice];
      if (item.tipo === 'video' && s.activa.indice === pos.indice) {
        const v = s.activa.video;
        const objetivo = pos.offset / 1000;
        if (s.pausado) {
          if (!v.paused) v.pause();
          if (Math.abs(v.currentTime - objetivo) > 0.1) v.currentTime = objetivo;
        } else {
          const ahora = Date.now();
          if (Math.abs(v.currentTime - objetivo) * 1000 > DERIVA_MAX_MS && !v.seeking && v.readyState > 0 && ahora - s.ultimoSeek > MIN_ENTRE_SEEKS_MS && !(v.ended && objetivo >= v.duration)) {
            s.ultimoSeek = ahora;
            v.currentTime = Math.min(objetivo, Math.max(0, (v.duration || objetivo) - 0.05));
          }
          if (v.paused && !v.ended) reproducir(v);
        }
      }
      programarLimite(s, pos);
      return;
    }
    presentar(s, pos.indice);
  }

  async function arrancar(s) {
    // Sin reloj sincronizado el cálculo sería con la hora local de la tele (puede ir desviada): se espera un poco
    for (let i = 0; i < 30 && !cfg.listo() && s.vivo; i++) await esperar(100);
    s.durs = await medirDuraciones(s);
    if (!s.vivo || !s.durs) return;
    s.monitor = setInterval(() => avanzar(s), SEGUNDO_PLANO_MS);
    avanzar(s);
  }

  // --- API ----------------------------------------------------------------------------------------------------------
  // snap: { id, nombre, bucle, items, startAt } · e: estado de la pantalla { pausado, segundoPausado }
  function aplicar(snap, e = {}) {
    const clave = claveDe(snap);
    const pausado = !!e.pausado;
    const posPausaMs = Math.round((Number(e.segundoPausado) || 0) * 1000);
    let s = sesion;
    if (s && s.vivo && s.clave === clave) {
      const relanzada = s.startAt !== snap.startAt;
      s.startAt = snap.startAt;
      s.pausado = pausado;
      s.posPausaMs = posPausaMs;
      aplicarAudio();
      if (s.terminada) {
        if (!relanzada) return cfg.alTerminar({ id: snap.id, startAt: s.startAt }); // el servidor aún no se enteró: se repite
        s.terminada = false;
        s.monitor = s.monitor || setInterval(() => avanzar(s), SEGUNDO_PLANO_MS);
      }
      avanzar(s);
      return;
    }
    detener();
    audioBloqueado = false; // playlist nueva: se vuelve a intentar con sonido
    s = sesion = {
      vivo: true, snap, clave, startAt: snap.startAt, pausado, posPausaMs, durs: null, activa: null,
      indiceMostrado: -1, cicloMostrado: -1, presentando: null, token: 0, mostrado: false, terminada: false,
      timer: null, monitor: null, ultimoSeek: 0, ultimoInforme: null
    };
    aplicarAudio();
    arrancar(s);
  }

  function detener() {
    const s = sesion;
    if (!s) return;
    s.vivo = false;
    clearTimeout(s.timer);
    clearInterval(s.monitor);
    sesion = null;
    if (capas) capas.forEach(liberarCapa);
  }

  // Tras un toque en «activar audio» (el navegador exige un gesto del usuario)
  function activarAudio() {
    audioBloqueado = false;
    aplicarAudio();
    if (sesion && sesion.activa && !sesion.pausado) sesion.activa.video.play().catch(() => {});
  }

  return {
    iniciar, aplicar, detener, aplicarAudio, activarAudio, calcular, claveDe,
    get activa() { return !!(sesion && sesion.vivo); },
    get terminada() { return !!(sesion && sesion.terminada); }
  };
})();
