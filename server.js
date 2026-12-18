const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const multer = require('multer');

const media = require('./lib/media');
const reloj = require('./lib/reloj');
const { volcarTodo } = require('./lib/almacen-json');
const pantallasLib = require('./lib/pantallas');
const playlistsLib = require('./lib/playlists');
const configLib = require('./lib/config');

const MANDO_PIN = (process.env.MANDO_PIN || '').trim(); // vacío = sin PIN
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, 'data');

const app = express();
const server = http.createServer(app);
// Heartbeat de Socket.io más corto que el de por defecto (25 s / 20 s): detecta caídas de Wi-Fi antes
const io = new Server(server, { pingInterval: 10000, pingTimeout: 15000 });

// Los mandos reciben la lista completa de playlists cada vez que cambia (crear, editar, reordenar, borrar)
const playlists = playlistsLib.crear({
  dataDir: DATA_DIR,
  media,
  alCambiar: () => io.to('mandos').emit('playlists:lista', playlists.listar())
});
const pantallas = pantallasLib.crear(io, { dataDir: DATA_DIR, media, playlists });
const config = configLib.crear(io, { dataDir: DATA_DIR, media });

// Avisa a las teles de que la biblioteca cambió: ellas releen /api/manifiesto y sincronizan su caché
function avisarManifiesto() {
  io.to('pantallas').emit('manifiesto:version', media.manifiesto().version);
}

app.use(express.static(media.PUBLIC));

// ---------------------------------------------------------------------------
// Versión de la aplicación (hash de los archivos del cliente). Si cambia, las teles se recargan solas.
// ---------------------------------------------------------------------------
function calcularVersionApp() {
  const hash = crypto.createHash('sha1');
  const archivos = [];
  const visitar = (dir) => {
    fs.readdirSync(dir, { withFileTypes: true }).forEach((ent) => {
      const abs = path.join(dir, ent.name);
      if (ent.isDirectory()) visitar(abs);
      else archivos.push(abs);
    });
  };
  ['css', 'js'].forEach((d) => { try { visitar(path.join(media.PUBLIC, d)); } catch { /* sin carpeta */ } });
  ['pantalla.html', 'mando.html'].forEach((f) => archivos.push(path.join(media.PUBLIC, f)));
  archivos.sort().forEach((f) => {
    try { hash.update(`${path.relative(media.PUBLIC, f)}|${fs.statSync(f).size}|${fs.readFileSync(f)}`); } catch { /* ignorar */ }
  });
  return hash.digest('hex').slice(0, 12);
}
const APP_VERSION = calcularVersionApp();

// ---------------------------------------------------------------------------
// Seguridad básica del mando (PIN opcional por variable de entorno MANDO_PIN)
// ---------------------------------------------------------------------------
function pinValido(candidato) {
  if (!MANDO_PIN) return true;
  if (typeof candidato !== 'string') return false;
  const a = crypto.createHash('sha256').update(candidato.trim()).digest();
  const b = crypto.createHash('sha256').update(MANDO_PIN).digest();
  return crypto.timingSafeEqual(a, b);
}

// Las peticiones que modifican (subir/borrar) exigen el PIN en la cabecera x-mando-pin
app.use('/api', (req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD') return next();
  if (!pinValido(req.get('x-mando-pin'))) return res.status(401).json({ error: 'PIN requerido o incorrecto' });
  next();
});

// ---------------------------------------------------------------------------
// API de biblioteca y subida (conserva subcarpetas)
// ---------------------------------------------------------------------------
function limpiarSegmento(s) {
  return s.replace(/[:*?"<>|\x00-\x1f]/g, '_').trim();
}

function nombreLibre(carpeta, nombre) {
  const { name, ext } = path.parse(nombre);
  let candidato = nombre;
  let i = 1;
  while (fs.existsSync(path.join(carpeta, candidato))) {
    candidato = `${name} (${i++})${ext}`;
  }
  return candidato;
}

// El cliente envía primero el campo "rutas" (JSON) con la ruta relativa de cada archivo,
// en el mismo orden que los archivos.
function analizar(req, file) {
  if (file._info) return file._info;
  let rutas = [];
  try { rutas = JSON.parse(req.body.rutas || '[]'); } catch { rutas = []; }
  req._indice = req._indice || 0;
  const original = Buffer.from(file.originalname, 'latin1').toString('utf8');
  const rel = typeof rutas[req._indice] === 'string' ? rutas[req._indice] : original;
  req._indice++;

  const segmentos = rel.split(/[\\/]+/).map(limpiarSegmento).filter((s) => s && s !== '.' && s !== '..');
  const nombre = segmentos.pop() || '';
  const tipo = media.RE_VIDEO.test(nombre) ? 'videos' : media.RE_IMAGEN.test(nombre) ? 'fondos' : null;
  file._info = { tipo, nombre, segmentos };
  return file._info;
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const { tipo, segmentos } = analizar(req, file);
    const dir = path.join(media.CARPETAS[tipo], ...segmentos);
    fs.mkdir(dir, { recursive: true }, (err) => cb(err, dir));
  },
  filename: (req, file, cb) => {
    const { tipo, nombre, segmentos } = analizar(req, file);
    cb(null, nombreLibre(path.join(media.CARPETAS[tipo], ...segmentos), nombre));
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 8 * 1024 * 1024 * 1024 },
  fileFilter: (req, file, cb) => cb(null, analizar(req, file).tipo !== null)
});

app.get('/api/media', (req, res) => {
  res.json(media.lista());
});

// Manifiesto con tamaño y fecha de cada archivo (la caché offline de las teles se sincroniza contra él)
app.get('/api/manifiesto', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(media.manifiesto());
});

// Configuración persistente (respaldo offline)
app.get('/api/config', (req, res) => {
  res.json(config.estado());
});

// Playlists: GET lista · POST crea · PUT edita · POST /:id/reordenar · DELETE borra (los que modifican exigen PIN)
function borrarPlaylist(id) {
  const r = playlists.borrar(id);
  if (r.ok) pantallas.limpiarPlaylist(id); // las pantallas que la reproducían vuelven a reposo
  return r;
}
function responderPlaylist(res, r, okStatus = 200) {
  if (r.ok) return res.status(okStatus).json(r);
  res.status(r.error === 'La playlist no existe' ? 404 : 400).json(r);
}
app.use('/api/playlists', express.json({ limit: '512kb' }));
app.get('/api/playlists', (req, res) => res.json(playlists.listar()));
app.post('/api/playlists', (req, res) => responderPlaylist(res, playlists.crear(req.body), 201));
app.put('/api/playlists/:id', (req, res) => responderPlaylist(res, playlists.editar(req.params.id, req.body)));
app.post('/api/playlists/:id/reordenar', (req, res) => responderPlaylist(res, playlists.reordenar(req.params.id, req.body)));
app.delete('/api/playlists/:id', (req, res) => responderPlaylist(res, borrarPlaylist(req.params.id)));

app.get('/api/logo', (req, res) => {
  res.json({ url: media.buscarLogo() });
});

app.post('/api/upload', (req, res) => {
  upload.array('archivos')(req, res, (err) => {
    if (err) return res.status(500).json({ error: err.message });
    const subidos = (req.files || []).map((f) => path.relative(media.CARPETAS[f._info.tipo], f.path).split(path.sep).join('/'));
    if (subidos.length) {
      media.invalidar();
      io.to('mandos').emit('media-actualizada');
      avisarManifiesto();
    }
    res.json({ subidos });
  });
});

app.delete('/api/media/:tipo/*ruta', (req, res) => {
  const base = media.CARPETAS[req.params.tipo];
  if (!base) return res.status(400).json({ error: 'Tipo no válido' });
  const rel = [].concat(req.params.ruta).join('/');
  const abs = media.rutaSegura(base, rel);
  if (!abs || !fs.existsSync(abs) || !fs.statSync(abs).isFile()) return res.status(404).json({ error: 'No existe' });

  fs.unlinkSync(abs);
  media.limpiarCarpetasVacias(base, path.dirname(abs));
  media.invalidar();
  pantallas.limpiarMedia(req.params.tipo, rel);
  config.limpiarMedia(req.params.tipo, rel);
  playlists.limpiarMedia(req.params.tipo, rel); // lo quita de las playlists (y avisa a los mandos)
  io.to('mandos').emit('media-actualizada');
  avisarManifiesto();
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Socket.io
//   Cliente → servidor:  io({ auth: { rol: 'pantalla' } })  /  io({ auth: { rol: 'mando', pin } })
//   Un mando solo entra en la sala `mandos` (y puede mandar órdenes) si el PIN es correcto.
// ---------------------------------------------------------------------------
io.on('connection', (socket) => {
  const auth = socket.handshake.auth || {};
  socket.data.rol = auth.rol === 'pantalla' ? 'pantalla' : 'mando';
  socket.data.autorizado = false;

  socket.emit('app:version', APP_VERSION);
  reloj.registrar(socket);

  if (socket.data.rol === 'mando') {
    if (pinValido(auth.pin)) {
      socket.data.autorizado = true;
      socket.join('mandos');
      socket.emit('mando:ok');
      pantallas.enviarPanel(socket);
      config.enviarAMando(socket);
      socket.emit('playlists:lista', playlists.listar());
    } else {
      socket.emit('mando:auth-error', { requierePin: true });
    }
  }

  // Una tele se identifica al conectar / reconectar (el alta en el registro es automática)
  //   meta.origen: de dónde sacó su ID ('url' | 'fully' | 'local' | 'temporal')
  socket.on('registrar-pantalla', (id, meta) => {
    if (socket.data.rol !== 'pantalla') return;
    if (typeof id !== 'string' || !/^[\w-]{1,40}$/.test(id)) return;
    const origen = meta && typeof meta.origen === 'string' ? meta.origen.slice(0, 12) : null;
    pantallas.registrar(socket, id, {
      origen,
      ua: String(socket.handshake.headers['user-agent'] || '').slice(0, 200),
      ip: String(socket.handshake.address || '').replace(/^::ffff:/, '')
    });
    config.enviarATele(socket); // respaldo offline vigente
  });

  // Latido de la tele: demuestra que el navegador sigue vivo
  socket.on('pantalla:latido', (datos) => {
    if (socket.data.rol === 'pantalla') pantallas.latido(socket, datos);
  });

  // Estado de la caché local de la tele (sincronizada | descargando X/Y | error)
  socket.on('pantalla:cache', (datos) => {
    if (socket.data.rol === 'pantalla') pantallas.informeCache(socket, datos);
  });

  // Gestión desde el mando (todas con callback opcional { ok, error })
  const deMando = (fn) => (datos, ack) => {
    const responder = typeof ack === 'function' ? ack : () => {};
    if (!socket.data.autorizado) {
      if (socket.data.rol === 'mando') socket.emit('mando:auth-error', { requierePin: true });
      return responder({ ok: false, error: 'No autorizado' });
    }
    if (!datos || typeof datos !== 'object') return responder({ ok: false, error: 'Datos no válidos' });
    responder(fn(datos));
  };
  socket.on('pantalla:renombrar', deMando((d) => pantallas.renombrar(d.id, d.nombre)));
  socket.on('pantalla:zona', deMando((d) => pantallas.asignarZona(d.id, d.zona)));
  socket.on('pantalla:olvidar', deMando((d) => pantallas.olvidar(d.id)));
  socket.on('pantalla:identificar', deMando((d) => pantallas.identificar(d.tele)));
  // Respaldo offline: { tipo: 'video'|'imagen', archivo } ; archivo vacío = quitar el respaldo
  socket.on('fallback:fijar', deMando((d) => config.fijarFallback(d.tipo, d.archivo)));

  // Playlists (callback { ok, error, playlist? }): crear {nombre, bucle, items} · editar {id, nombre?, bucle?, items?}
  //   · reordenar {id, orden:[...]} | {id, desde, hasta} · borrar {id}
  socket.on('playlist:crear', deMando((d) => playlists.crear(d)));
  socket.on('playlist:editar', deMando((d) => playlists.editar(d.id, d)));
  socket.on('playlist:reordenar', deMando((d) => playlists.reordenar(d.id, d)));
  socket.on('playlist:borrar', deMando((d) => borrarPlaylist(d.id)));

  // Callback opcional: { ok, error?, pantallas? } (p. ej. una playlist vacía o con archivos que faltan)
  socket.on('lanzar-contenido', (datos, ack) => {
    const responder = typeof ack === 'function' ? ack : () => {};
    if (!socket.data.autorizado) {
      if (socket.data.rol === 'mando') socket.emit('mando:auth-error', { requierePin: true });
      return responder({ ok: false, error: 'No autorizado' });
    }
    if (!datos || typeof datos !== 'object') return responder({ ok: false, error: 'Datos no válidos' });
    responder(pantallas.lanzar(datos) || { ok: true });
  });

  // La tele informa del ítem de la playlist que está sonando, y de que una playlist sin bucle terminó
  socket.on('pantalla:playlist', (d) => {
    if (socket.data.rol === 'pantalla') pantallas.informePlaylist(socket, d);
  });
  socket.on('playlist:terminada', (d) => {
    if (socket.data.rol === 'pantalla') pantallas.playlistTerminada(socket, d);
  });

  // La tele avisa de que el vídeo terminó
  socket.on('video-terminado', (archivo) => {
    if (socket.data.rol === 'pantalla') pantallas.videoTerminado(socket, archivo);
  });

  socket.on('disconnect', () => pantallas.desconectar(socket));
});

// Guarda los JSON pendientes al apagar
['SIGINT', 'SIGTERM'].forEach((s) => process.on(s, () => { volcarTodo(); process.exit(0); }));
process.on('exit', volcarTodo);

const PUERTO = process.env.PORT || 3000;
server.listen(PUERTO, '0.0.0.0', () => {
  console.log(`Servidor activo en http://localhost:${PUERTO}  (versión ${APP_VERSION}, ${playlists.listar().length} playlists)`);
  console.log(MANDO_PIN ? 'Mando protegido con PIN (MANDO_PIN).' : 'Mando SIN PIN (define MANDO_PIN para protegerlo).');
});
