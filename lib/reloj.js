// Sincronización de reloj: las teles piden la hora del servidor (con su RTT) para calcular su desfase.
// Los Fire TV sin internet no tienen NTP, así que su Date.now() puede ir desviado.
function registrar(socket) {
  socket.on('tiempo:ping', (ack) => {
    if (typeof ack === 'function') ack(Date.now());
  });
}

module.exports = { registrar };
