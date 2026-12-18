# Cartelería digital interactiva: costes de funcionamiento

Precios consultados el 16 de diciembre de 2026, en dólares y sin impuestos. Las cifras de consumo son **estimaciones calculadas a partir del código**, no mediciones de una instalación en producción.

## Resumen

| Pantallas | A. Solo Cloudflare | A. Con plan de pago recomendado | B. Con SharePoint, cliente que ya tiene Microsoft 365 | B. Cliente sin Microsoft 365 (1–2 usuarios) |
|---|---|---|---|---|
| 13 | **$0/mes** | $5/mes | $0–5/mes | $7–19/mes |
| 30 | **$0/mes** | $5/mes | $0–5/mes | $7–19/mes |
| 50 | **$0/mes** | $5,15/mes | $5,15/mes | $12–19/mes |

Recomendación: presupuestar el plan de pago de Cloudflare (**$5/mes**). En el plan gratuito, superar un límite diario hace que el servicio falle hasta el día siguiente. Con SharePoint y unas 45 salas o más, el plan de pago es obligatorio.

## 1. Infraestructura mensual

### Cómo funciona
- La web y el servidor están en Cloudflare (Workers). El proyecto no usa Cloudflare Pages: usa Workers con archivos estáticos, que Cloudflare recomienda hoy para proyectos nuevos.
- Los vídeos se guardan en Cloudflare R2.
- Cada pantalla descarga los vídeos una vez y los reproduce desde su memoria. Después solo intercambia mensajes pequeños.

### Peso del contenido actual

| Archivo | MB |
|---|---|
| Radio_Zeta_CryBabies_Revolution.mp4 | 34,3 |
| BABY_PAWS W4 + TAG_JUNGLE.mp4 | 30,2 |
| PALZ3D_Dumplings.mp4 | 24,3 |
| CB REAL_LOVE.mp4 | 19,5 |
| BABY_PAWS W4 CAPYBARA+KOALA.mp4 | 13,1 |
| BABY_PAWS FANTASY.mp4 | 13,1 |
| NXT_KPOP_IDOL.mp4 | 12,8 |
| CB LOVING_CARE.mp4 | 12,7 |
| CB_REVOLUCION.m4v | 12,1 |
| gemini_generated_video.mp4 | 4,3 |
| promo.mp4 | 3,1 |
| 2 imágenes de fondo | 6,2 |
| **Total (13 archivos)** | **185,8** |

Caben unas 50 bibliotecas como esta en los 10 GB gratuitos.

### Frecuencia de peticiones por pantalla (12 h/día)

| Qué hace | Cada | Al día |
|---|---|---|
| Comprobar si hay contenido nuevo | 60 s | 720 peticiones |
| Señal de vida | 10 s | 4.320 mensajes |
| Mantener la conexión | 10 s | 4.320 mensajes |
| Sincronizar la hora (5 muestras) | 60 s | 3.600 mensajes |
| Informar del vídeo actual (supuesto: uno cada 15 s) | 15 s | 2.880 mensajes |

Cloudflare cobra 20 mensajes entrantes como 1 petición. Además, mientras una tableta de control está abierta, cada sala hace una revisión cada 5 s (8.640 al día).

### Opción A: 100 % Cloudflare

Supuestos: 30 días al mes, 12 h/día, una tableta abierta todo el día.

| Concepto | 13 pantallas | 30 pantallas | 50 pantallas | Gratis hasta |
|---|---|---|---|---|
| Almacenamiento | 0,19 GB | 0,19 GB | 0,19 GB | 10 GB |
| Descarga completa de la biblioteca (todas las pantallas) | 2,4 GB | 5,6 GB | 9,3 GB | Sin coste de salida |
| Descargas al mes, renovando todo cada semana | 10 GB | 24 GB | 40 GB | Sin coste de salida |
| Peticiones web al día | 9.400 | 21.600 | 36.000 | 100.000/día |
| Peticiones de salas al día | 18.500 | 31.300 | 46.400 | 100.000/día |
| Lecturas R2 al mes | 281.000 | 648.000 | 1.080.000 | 10 millones |
| Escrituras R2 al mes | < 1.000 | < 1.000 | < 1.000 | 1 millón |
| **Coste, plan gratuito** | **$0** | **$0** | **$0** | |
| **Coste, plan de pago** | **$5** | **$5** | **$5,15** | |

**Hasta dónde llega el plan gratuito:** unas 120 pantallas con una sola tableta abierta.

**Condiciones que pueden cambiar el resultado:**
- **Varias tabletas abiertas a la vez.** Con 13 salas y una tableta abierta en cada una durante 12 h se llega a unas 122.000 peticiones al día, por encima del límite gratuito.
- **Tiempo de actividad del servidor.** El cálculo supone que las salas «duermen» entre mensajes. Si no lo hicieran, 13 salas superarían el límite gratuito, y en el plan de pago el sobrecoste sería de unos $25/mes (30 salas: $63; 50 salas: $100). Hay que comprobarlo en el panel de Cloudflare durante un ensayo de un día.
- **Muchas salas.** Con unas 50 salas, las lecturas internas de la base de datos pueden acercarse al límite gratuito (5 millones al día).
- **Precio de R2.** El almacenamiento sube de $0,015 a $0,0185 por GB al mes: el 1 de enero de 2027 para suscripciones nuevas y el 15 de marzo de 2027 para las anteriores. No afecta mientras se esté por debajo de 10 GB.
- Activar R2 suele requerir un método de pago en la cuenta, aunque el coste sea $0 (confirmar al darlo de alta).
- Dominio propio (opcional): unos $10–15 al año.

### Opción B: Cloudflare + SharePoint

SharePoint **no sustituye** a Cloudflare. Se añade como carpeta donde el cliente deja los vídeos; Cloudflare los copia cada 5 minutos. Las pantallas nunca consultan SharePoint.

**Licencias**
- Cliente con Microsoft 365: sin coste adicional.
- Cliente sin Microsoft 365: Business Basic, $7 por usuario al mes. Solo lo necesitan quienes suben contenido, no las pantallas.
- Microsoft ya no vende SharePoint Plan 1 a clientes nuevos, y no lo renovará desde enero de 2027.
- El registro de la aplicación en Entra ID y las llamadas utilizadas no tienen cargo.

**Llamadas a Microsoft Graph** (8.640 sincronizaciones al mes)

| Método | 13 salas | 30 salas | 50 salas |
|---|---|---|---|
| Listar cada carpeta | 121.000/mes | 268.000/mes | 441.000/mes |
| Consultar solo cambios («delta», recomendado) | ~8.700/mes | ~8.700/mes | ~8.700/mes |

A esto se suma 1 llamada por cada archivo nuevo o modificado. El consumo queda muy por debajo del límite de Microsoft (1,2 millones de unidades al día para organizaciones de hasta 1.000 licencias).

**Puntos críticos de mantenimiento**
1. La clave de acceso de la aplicación caduca (normalmente como máximo a los 24 meses). Si no se renueva, deja de llegar contenido nuevo.
2. Un administrador del cliente debe conceder el permiso al sitio (`Sites.Selected`).
3. Cambiar el nombre de las carpetas o de la columna de grupos rompe la asignación a salas.
4. Los vídeos deben ser MP4 (H.264).
5. Listando carpeta por carpeta, con unas 45 salas o más se supera el límite de 50 llamadas por ejecución del plan gratuito.
6. Si caduca la licencia Microsoft 365, se pierde el acceso a la biblioteca. Las pantallas siguen con lo ya descargado.

## 2. Software en los dispositivos (Fully Kiosk)

**Configuración actual: versión gratuita.** Reproduce automáticamente y mantiene la pantalla encendida. No incluye modo kiosco, arranque al encender ni administración remota: tras un corte de luz, alguien debe abrir la aplicación en cada equipo.

| Coste | 13 | 30 | 50 |
|---|---|---|---|
| Gratuita | $0 | $0 | $0 |
| PLUS, pago único (8,90 € / $10,99 por equipo) | $143 (116 €) | $330 (267 €) | $550 (445 €) |
| Fully Cloud, opcional (1,18 € por equipo y mes, pago anual) | 184 €/año | 425 €/año | 708 €/año |

- Hay descuento por volumen desde 10 equipos; el importe se pide al fabricante.
- Antes de comprar, probar el arranque automático en un Fire TV Stick: su sistema puede limitarlo.
- Fire TV Stick, televisores y red Wi-Fi no están incluidos.

## 3. Ventajas para el cliente

1. **No paga una cuota por pantalla.** La infraestructura cuesta $0–5 al mes con 13 o con 50 pantallas. Como referencia, a precio de lista, Yodeck Basic ($8 por pantalla) sería $104–400 al mes y OptiSigns Standard ($9 en pago anual), $117–450. Esas cuotas incluyen producto y soporte, que aquí se contratan aparte.
2. **Los vídeos no se cortan si falla internet.** Una vez descargados, cada pantalla reproduce desde su propia memoria. Sin conexión no se pueden enviar órdenes nuevas.
3. **Respuesta inmediata.** La tableta envía la orden y las pantallas reaccionan al momento, sin esperar a que cada una pregunte.
4. **Descargar más no cuesta más.** Cloudflare no cobra por el tráfico de salida de los vídeos.
5. **SharePoint es opcional.** Sirve para que el equipo suba contenido como siempre, pero la reproducción no depende de él y no obliga a comprar licencias para las pantallas.

## Fuentes
- [Cloudflare R2](https://developers.cloudflare.com/r2/pricing/) · [Durable Objects](https://developers.cloudflare.com/durable-objects/platform/pricing/) · [Workers](https://developers.cloudflare.com/workers/platform/pricing/) · [Límites de Workers](https://developers.cloudflare.com/workers/platform/limits/)
- [Precios de Microsoft 365](https://www.microsoft.com/en-us/licensing/news/2026-m365-packaging-pricing-updates) · [Anuncio sobre SharePoint Plan 1](https://learn.microsoft.com/en-us/partner-center/announcements/2026-january)
- [Fully Kiosk](https://www.fully-kiosk.com/) · [Yodeck](https://www.yodeck.com/docs/user-manual/2026-yodeck-pricing-update/) · [OptiSigns (fuente de terceros)](https://www.risevision.com/blog/optisigns-pricing)
