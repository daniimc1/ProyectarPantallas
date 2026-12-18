# Notas internas (no enviar al cliente)

Estado del proyecto a 16/12/2026 según el código.

## Bloquea la venta
1. **La sincronización con SharePoint no está hecha.** `scheduled()` en `worker/src/index.js` solo escribe un aviso; no existen `sharepoint.js` ni `sync-r2.js`. La opción B es un desarrollo pendiente.
2. **No hay forma de subir contenido a producción.** `tools/sembrar-r2.mjs` escribe siempre en el R2 local (`--local`) y el Worker no tiene subida de archivos.
3. **No consta que esté desplegado.** `fully-settings.json` y `configs/` apuntan a `http://192.168.137.1:8787` (portátil). `SP_MOCK` sigue en `"1"`.

## Despliegue: qué hace cada script
- `npm run deploy`: solo `wrangler deploy`. Crear el bucket y los secretos (`MANDO_PIN`, `ENTRA_CLIENT_SECRET`) es manual.
- `npm run sembrar`: medios de prueba, solo en local.
- `tools/generar-configs.mjs <url>`: genera 13 configuraciones de Fully. El 13 está fijo en el código (hay que cambiarlo para 30 o 50).
- `tools/configurar-firetv.ps1`: ajusta los Sticks por ADB. URL, arranque y licencia PLUS se ponen a mano en cada uno.

## Revisar antes de prometer
- **Una sala por pantalla.** Las configuraciones ponen cada tele en su propio `grupo`, y el mando controla un solo grupo a la vez. Así no se pueden lanzar órdenes a las 13 juntas ni sincronizarlas. Si el cliente lo quiere, las teles deben compartir grupo (además reduce las revisiones cada 5 s).
- **Acceso.** `/api/manifest` y `/media/*` son públicos. Sin `MANDO_PIN`, cualquiera con la dirección controla las pantallas.
- **Internet en la feria.** La versión Cloudflare necesita internet para arrancar el control; `CLAUDE.md` aún describe el sistema anterior, 100 % offline. No vender «funciona sin internet».
- **Plan gratuito de Workers:** 10 ms de CPU por ejecución del Cron; puede quedarse corto para la sincronización.
- **Ensayo de un día** con las 13 teles para medir peticiones y tiempo de actividad reales.

## Fuera del cálculo
Desarrollo pendiente, instalación, soporte y hardware. El precio de venta debe cubrirlos: la comparación con Yodeck/OptiSigns solo es justa si se suman.
