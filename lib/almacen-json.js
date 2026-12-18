// Persistencia JSON simple y segura: escritura atómica (tmp → rename) y guardado agrupado.
const fs = require('fs');
const path = require('path');

const almacenes = new Set();

function clonar(v) {
  return typeof v === 'function' ? v() : JSON.parse(JSON.stringify(v));
}

function crearAlmacen(archivo, porDefecto, { retardo = 300 } = {}) {
  fs.mkdirSync(path.dirname(archivo), { recursive: true });

  let datos;
  try {
    datos = JSON.parse(fs.readFileSync(archivo, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') {
      // JSON corrupto: se aparta una copia y se arranca limpio
      try { fs.renameSync(archivo, `${archivo}.corrupto-${Date.now()}`); } catch { /* ignorar */ }
      console.warn(`[almacen] ${path.basename(archivo)} ilegible, se ha apartado una copia`);
    }
    datos = clonar(porDefecto);
  }

  let temporizador = null;
  let sucio = false;

  function volcar() {
    clearTimeout(temporizador);
    temporizador = null;
    if (!sucio) return;
    sucio = false;
    const tmp = `${archivo}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(datos, null, 2));
      try {
        fs.renameSync(tmp, archivo);
      } catch {
        // Windows puede rechazar el rename si un antivirus tiene el archivo abierto
        fs.copyFileSync(tmp, archivo);
        fs.rmSync(tmp, { force: true });
      }
    } catch (err) {
      sucio = true;
      console.error(`[almacen] No se pudo guardar ${path.basename(archivo)}:`, err.message);
    }
  }

  const almacen = {
    datos,
    // Programa un guardado (se agrupan los cambios seguidos)
    guardar() {
      sucio = true;
      if (!temporizador) temporizador = setTimeout(volcar, retardo);
    },
    guardarYa() {
      sucio = true;
      volcar();
    }
  };
  almacenes.add(almacen);

  // Crea el archivo la primera vez
  if (!fs.existsSync(archivo)) almacen.guardarYa();
  return almacen;
}

function volcarTodo() {
  almacenes.forEach((a) => a.guardarYa());
}

module.exports = { crearAlmacen, volcarTodo };
