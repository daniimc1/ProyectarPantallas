// Reglas del bloqueo del PIN por fuerza bruta: funciones puras (las usan la sala y tools/probar-sala.mjs).
// Registro por IP: { fallos (consecutivos), hasta (ms; 0 = sin bloqueo) }.

export const LIBRES_SALA = 5;   // fallos consecutivos de una IP en una sala antes de bloquear
export const LIBRES_IP = 20;    // tope de la IP sumando todas las salas (las salas se crean con solo nombrarlas)
export const ESPERAS_MS = [30000, 120000, 600000]; // 30 s, 2 min y 10 min (este último se repite)

export const segundosRestantes = (registro, ahora) => (registro && registro.hasta > ahora ? Math.ceil((registro.hasta - ahora) / 1000) : 0);

export function trasFallo(registro, libres, ahora) {
  const fallos = (registro ? registro.fallos : 0) + 1;
  const hasta = fallos >= libres ? ahora + ESPERAS_MS[Math.min(fallos - libres, ESPERAS_MS.length - 1)] : 0;
  return { fallos, hasta };
}
