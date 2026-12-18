// Worker de pantallas-francia: API, medios desde R2 y WebSocket de las salas por stand.
// El HTML/CSS/JS de public/ lo sirven los static assets (wrangler.jsonc → assets); aquí solo llega
// /api/*, /media/* y /ws (run_worker_first).
//
//   GET  /ws?grupo=stand-01&rol=pantalla|mando   → WebSocket de la sala del stand (Durable Object SalaStand)
//   GET  /api/manifest?grupo=stand-01            → manifiesto filtrado del grupo (no-store)
//   POST /api/manifest/aviso                     → las salas releen el manifiesto (PIN; lo usa también la sync)
//   GET  /media/<clave>                          → archivo desde R2, con Range (206) y ETag
//   GET  /api/salud                              → { ok, srv }
//   PIN fallido repetido en /api/*               → 429 { ok:false, error, retryAfter } + Retry-After
import { SalaStand } from './sala-stand.js';
import { RE_GRUPO, leerManifiesto, filtrar } from './manifiesto.js';
import { requierePin, ipDe, errorBloqueo, SALA_API } from './seguridad.js';

export { SalaStand };

const json = (datos, status = 200, extra = {}) => Response.json(datos, { status, headers: { 'Cache-Control': 'no-store', ...extra } });

function salaDe(env, grupo) {
  return env.SALA_STAND.get(env.SALA_STAND.idFromName(grupo));
}

// Pide a cada sala conocida (marcas salas/<grupo> en R2) que relea el manifiesto
export async function avisarSalas(env) {
  const grupos = [];
  let cursor;
  do {
    const r = await env.MEDIA_BUCKET.list({ prefix: 'salas/', cursor });
    r.objects.forEach((o) => grupos.push(o.key.slice('salas/'.length)));
    cursor = r.truncated ? r.cursor : undefined;
  } while (cursor);
  const resultados = await Promise.allSettled(grupos.filter((g) => RE_GRUPO.test(g)).map(async (g) => {
    const resp = await salaDe(env, g).fetch(`https://sala/aviso-manifiesto?grupo=${g}`, { method: 'POST' });
    return { grupo: g, ...(await resp.json()) };
  }));
  return resultados.map((r) => (r.status === 'fulfilled' ? r.value : { ok: false, error: String(r.reason) }));
}

async function servirMedio(request, env, clave) {
  if (!/^media\/[^/]{1,300}$/.test(clave)) return new Response('No encontrado', { status: 404 });
  let obj;
  try {
    obj = await env.MEDIA_BUCKET.get(clave, { range: request.headers, onlyIf: request.headers });
  } catch {
    return new Response('Rango no válido', { status: 416 });
  }
  if (obj === null) return new Response('No encontrado', { status: 404 });

  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  headers.set('ETag', obj.httpEtag);
  headers.set('Accept-Ranges', 'bytes');
  headers.set('Cache-Control', 'public, max-age=31536000, immutable'); // la clave incluye el etag de SharePoint

  // Precondición (If-None-Match / If-Match) sin cuerpo
  if (!('body' in obj)) return new Response(null, { status: request.headers.has('If-None-Match') ? 304 : 412, headers });

  const cuerpo = request.method === 'HEAD' ? null : obj.body;
  if (obj.range && request.headers.has('Range')) {
    const total = obj.size;
    const inicio = 'suffix' in obj.range ? total - obj.range.suffix : (obj.range.offset || 0);
    const largo = 'suffix' in obj.range ? obj.range.suffix : (obj.range.length ?? total - inicio);
    headers.set('Content-Range', `bytes ${inicio}-${inicio + largo - 1}/${total}`);
    headers.set('Content-Length', String(largo));
    return new Response(cuerpo, { status: 206, headers });
  }
  headers.set('Content-Length', String(obj.size));
  return new Response(cuerpo, { status: 200, headers });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const { pathname } = url;

    if (pathname === '/ws') {
      const grupo = (url.searchParams.get('grupo') || '').toLowerCase();
      if (!RE_GRUPO.test(grupo)) return new Response('grupo no válido', { status: 400 });
      if (request.headers.get('Upgrade') !== 'websocket') return new Response('Se esperaba WebSocket', { status: 426 });
      const destino = new URL(request.url);
      destino.searchParams.set('grupo', grupo);
      return salaDe(env, grupo).fetch(new Request(destino, request));
    }

    if (pathname.startsWith('/media/')) {
      if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 405 });
      return servirMedio(request, env, decodeURIComponent(pathname.slice(1)));
    }

    if (pathname.startsWith('/api/')) {
      // Lo que modifica exige el PIN del mando en la cabecera x-mando-pin (con bloqueo tras varios fallos)
      if (request.method !== 'GET' && request.method !== 'HEAD' && requierePin(env)) {
        const r = await salaDe(env, SALA_API).comprobarPin(ipDe(request), request.headers.get('x-mando-pin'));
        if (r.retryAfter) return json({ ok: false, error: errorBloqueo(r.retryAfter), retryAfter: r.retryAfter }, 429, { 'Retry-After': String(r.retryAfter) });
        if (!r.ok) return json({ ok: false, error: 'PIN requerido o incorrecto' }, 401);
      }

      if (pathname === '/api/salud') return json({ ok: true, srv: Date.now() });

      if (pathname === '/api/manifest' && request.method === 'GET') {
        const grupo = (url.searchParams.get('grupo') || '').toLowerCase();
        if (!RE_GRUPO.test(grupo)) return json({ ok: false, error: 'grupo no válido' }, 400);
        const manifiesto = await leerManifiesto(env.MEDIA_BUCKET);
        const filtrado = await filtrar(manifiesto, grupo);
        // ?catalogo=todo (teles): se guardan TODOS los medios. La versión sigue siendo la del grupo.
        if (url.searchParams.get('catalogo') === 'todo') filtrado.archivos = manifiesto.archivos;
        return json(filtrado);
      }

      if (pathname === '/api/manifest/aviso' && request.method === 'POST') {
        return json({ ok: true, salas: await avisarSalas(env) });
      }

      return json({ ok: false, error: 'No encontrado' }, 404);
    }

    // Cualquier otra ruta la sirven los assets (no debería llegar aquí por run_worker_first)
    return env.ASSETS.fetch(request);
  },

  // Cron (*/5 * * * *): sincronización SharePoint → R2 (bloque 2: worker/src/sync-r2.js)
  async scheduled(controller, env, ctx) {
    console.log(`[cron] ${controller.cron}: sincronización pendiente de implementar (bloque 2)`);
  }
};
