'use strict';

// Averigua el nombre del equipo. Es el "carnet" con el que se identifica
// ante el backend, asi que si esta en un dominio se usa el nombre completo.

const os = require('os');
const { execFile } = require('child_process');

const EXEC_TIMEOUT_MS = 5000;

function execFileAsync(command, args) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: EXEC_TIMEOUT_MS, windowsHide: true }, (error, stdout) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(stdout);
    });
  });
}

// En Windows se le pregunta a PowerShell el nombre y si esta unido a un dominio.
async function getWindowsComputerName() {
  const stdout = await execFileAsync('powershell', [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    'Get-CimInstance -ClassName Win32_ComputerSystem | Select-Object Name,Domain,PartOfDomain | ConvertTo-Json -Compress',
  ]);

  const info = JSON.parse(stdout);
  if (info.PartOfDomain) {
    return {
      computerName: `${info.Name}.${info.Domain}`,
      domain: info.Domain,
      partOfDomain: true,
      source: 'ad',
    };
  }

  return {
    computerName: info.Name || os.hostname(),
    domain: null,
    partOfDomain: false,
    source: 'hostname-fallback',
  };
}

async function getMacComputerName() {
  let localName;
  try {
    localName = (await execFileAsync('scutil', ['--get', 'ComputerName'])).trim();
  } catch {
    localName = os.hostname();
  }

  try {
    const stdout = await execFileAsync('/usr/sbin/dsconfigad', ['-show']);
    const domainMatch = stdout.match(/Active Directory Domain\s*=\s*(\S+)/i);
    if (domainMatch) {
      return {
        computerName: `${localName}.${domainMatch[1]}`,
        domain: domainMatch[1],
        partOfDomain: true,
        source: 'ad',
      };
    }
  } catch {
    // dsconfigad no disponible o el equipo no esta unido a AD: se usa el fallback.
  }

  return {
    computerName: localName,
    domain: null,
    partOfDomain: false,
    source: 'hostname-fallback',
  };
}

/**
 * Resuelve el nombre del equipo desde Active Directory / Azure AD.
 * Si el equipo no esta unido a un dominio o la consulta falla, cae a os.hostname().
 * @returns {Promise<{computerName: string, domain: string|null, partOfDomain: boolean, source: 'ad'|'hostname-fallback'}>}
 */
// El nombre no cambia mientras la app corre (cambiarlo exige reiniciar):
// se consulta una vez y no se abre un PowerShell en cada lectura.
let nombreGuardado = null;

async function getComputerName() {
  if (nombreGuardado) return nombreGuardado;
  try {
    if (process.platform === 'win32') {
      nombreGuardado = await getWindowsComputerName();
      return nombreGuardado;
    }
    if (process.platform === 'darwin') {
      nombreGuardado = await getMacComputerName();
      return nombreGuardado;
    }
  } catch {
    // Cualquier fallo en la consulta cae al fallback de abajo.
  }

  return {
    computerName: os.hostname(),
    domain: null,
    partOfDomain: false,
    source: 'hostname-fallback',
  };
}

module.exports = { getComputerName };
