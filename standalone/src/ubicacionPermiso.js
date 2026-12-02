'use strict';

// Revisa si Windows le bloquea la ubicacion a la app. Sin ese permiso, netsh
// no entrega la lista de routers WiFi y Windows no da coordenadas, asi que
// el equipo queda sin ubicacion. La app solo avisa: el permiso lo activa la
// persona en Configuracion.

const { execFile } = require('child_process');

const CLAVE = 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\CapabilityAccessManager\\ConsentStore\\location';

// Los tres interruptores de Configuracion > Privacidad > Ubicacion:
// todo el equipo, las apps del usuario y las apps de escritorio.
const INTERRUPTORES = [`HKLM\\${CLAVE}`, `HKCU\\${CLAVE}`, `HKCU\\${CLAVE}\\NonPackaged`];

// Lee el valor (Allow/Deny) de una clave. Si no existe, null.
function leerValor(clave) {
  return new Promise((resolve) => {
    execFile('reg', ['query', clave, '/v', 'Value'], { timeout: 5000, windowsHide: true }, (error, stdout) => {
      const valor = !error && stdout.match(/REG_SZ\s+(\w+)/);
      resolve(valor ? valor[1] : null);
    });
  });
}

/** true si algun interruptor esta en "Deny". Fuera de Windows, false. */
async function ubicacionBloqueada() {
  if (process.platform !== 'win32') return false;
  const valores = await Promise.all(INTERRUPTORES.map(leerValor));
  return valores.some((valor) => valor === 'Deny');
}

module.exports = { ubicacionBloqueada };
