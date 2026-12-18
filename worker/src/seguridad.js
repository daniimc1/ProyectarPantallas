// PIN del mando (secreto MANDO_PIN; vacío = sin PIN). Comparación en tiempo constante sobre SHA-256.

const codificar = (s) => new TextEncoder().encode(s);

export function requierePin(env) {
  return !!String(env.MANDO_PIN || '').trim();
}

export async function pinValido(env, candidato) {
  const pin = String(env.MANDO_PIN || '').trim();
  if (!pin) return true;
  if (typeof candidato !== 'string') return false;
  const [a, b] = await Promise.all([
    crypto.subtle.digest('SHA-256', codificar(candidato.trim())),
    crypto.subtle.digest('SHA-256', codificar(pin))
  ]);
  return crypto.subtle.timingSafeEqual(a, b);
}

// IP del cliente según Cloudflare (en producción la pone Cloudflare y el cliente no puede falsearla)
export const ipDe = (request) => (request.headers.get('CF-Connecting-IP') || 'local').slice(0, 45);

export const errorBloqueo = (segundos) => `Demasiados intentos fallidos. Espera ${segundos} s.`;

// Instancias de SalaStand que no son stands (el «~» no vale en ?grupo=, así que no se puede conectar a ellas)
export const SALA_API = '~api';   // contador de la API HTTP
export const SALA_PIN = '~pin';   // contador por IP sumando todas las salas

// Texto de usuario → sin caracteres de control, espacios recortados y longitud acotada
export function limpiarTexto(valor, max) {
  if (typeof valor !== 'string') return '';
  return valor.replace(/[\x00-\x1f\x7f]/g, '').replace(/\s+/g, ' ').trim().slice(0, max);
}
