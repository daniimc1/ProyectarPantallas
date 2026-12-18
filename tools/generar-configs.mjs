// Limpia fully-settings.json (sin funciones PLUS ni Device Administrator) y genera configs/stand-01..13.json.
// Uso: node tools/generar-configs.mjs https://direccion-del-servidor
// Sin dirección se conserva la que ya tenga fully-settings.json (o un marcador si aún no tiene ninguna).
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';

const RAIZ = new URL('../', import.meta.url);
const PLANTILLA = new URL('fully-settings.json', RAIZ);
const ajustes = JSON.parse(readFileSync(PLANTILLA, 'utf8'));

const actual = ajustes.startURL.includes('/pantalla.html') ? new URL(ajustes.startURL).origin : null;
const base = (process.argv[2] || actual || 'https://CAMBIAR-DIRECCION-SERVIDOR').replace(/\/+$/, '');

const APAGADOS = [
  // Device Administrator / apagado de pantalla
  'forceDeviceAdmin', 'forceSleepIfUnplugged', 'sleepOnPowerDisconnect', 'sleepOnPowerConnect', 'lockSafeMode',
  'screenOffInDarkness', 'screenOffOnPowerConnect', 'mdmDisableADB', 'mdmDisableAppsFromUnknownSources',
  'mdmDisableSafeModeBoot',
  // Funciones PLUS
  'remoteAdmin', 'remoteAdminLan', 'remoteAdminCamshot', 'remoteAdminScreenshot', 'kioskMode',
  'disableHomeButton', 'disableOtherApps', 'disableContextMenu', 'screenOnOnMotion', 'screenOnOnMovement',
  'stopScreensaverOnMotion', 'stopScreensaverOnMovement',
  // Avisos y barras
  'showMenuHint', 'enableVersionInfo', 'showProgressBar', 'showActionBar', 'showAddressBar', 'showStatusBar',
  'showNavigationBar',
];
for (const clave of APAGADOS) ajustes[clave] = false;
for (const clave of ['keepScreenOn', 'autoplayVideos', 'autoplayAudio']) ajustes[clave] = true;
// Vídeo en el WebView de Fire OS. Valores leídos de fully.apk:
// graphicsAccelerationMode 2 = Hardware (predeterminado de Fully; con él el vídeo se vio en blanco), 1 = Software,
// 0 = None (no forzar modo). webviewMixedContent 0 = permitir siempre. cacheMode -1 = predeterminado.
ajustes.graphicsAccelerationMode = '0';
ajustes.webviewMixedContent = '0';
ajustes.cacheMode = '-1';
for (const clave of [
  'deleteWebstorageOnReload', 'deleteCacheOnReload', 'deleteCookiesOnReload', 'deleteHistoryOnReload', 'clearCacheEach',
]) ajustes[clave] = false;
// Ni el corte de red, ni su vuelta, ni encender la pantalla deben recargar: cortaría el vídeo o dejaría la tele
// en la página de error. La tele ya se reconecta sola por WebSocket.
for (const clave of ['reloadOnInternet', 'reloadOnWifiOn', 'reloadOnScreenOn', 'reloadOnScreensaverStop']) {
  ajustes[clave] = false;
}
ajustes.reloadEachSeconds = '0';
ajustes.errorUrlOnDisconnection = '0';
// Solo actúa si la carga de la página FALLA (p. ej. el stick arranca antes que el servidor): reintenta a los 15 s.
ajustes.reloadPageFailure = '15';
// Arranque al encender: la clave es launchOnBoot (en fully.apk 1.61.4 no está marcada como PLUS).
// Fire OS exige además el permiso "mostrar sobre otras apps" (lo concede tools/configurar-firetv.ps1).
ajustes.launchOnBoot = true;
// Sin esto Fully no recarga la página hasta tener internet y el stick no arrancaría offline
ajustes.waitInternetOnReload = false;
ajustes.timeToScreensaverV2 = '0';
ajustes.timeToScreenOffV2 = '0';
ajustes.remoteAdminPasswordEnc = '';

const guardar = (ruta, n) => {
  ajustes.startURL = `${base}/pantalla.html?grupo=stand-${n}&id=tv${n}`;
  writeFileSync(ruta, `${JSON.stringify(ajustes, null, 2)}\n`);
};

mkdirSync(new URL('configs/', RAIZ), { recursive: true });
for (let i = 1; i <= 13; i++) {
  const n = String(i).padStart(2, '0');
  guardar(new URL(`configs/stand-${n}.json`, RAIZ), n);
}
guardar(PLANTILLA, '01');
console.log(`fully-settings.json limpio y 13 archivos en configs/ con ${base}`);
