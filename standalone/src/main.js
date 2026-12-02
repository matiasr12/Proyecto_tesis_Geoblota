'use strict';

// App todo-en-uno (Electron): junta el daemon y el tray en un solo programa.
// Muestra el icono en la bandeja, abre el formulario de registro la primera
// vez y deja corriendo la recoleccion cada 15 minutos.

const { app, Tray, Menu, BrowserWindow, ipcMain, net, shell } = require('electron');
const fs = require('fs');
const path = require('path');
const { version } = require('../package.json');
const { loadConfig, guardarTokenEquipo } = require('./config');
const { PendingRecordsStore } = require('./storage/db');
const { createScheduler } = require('./scheduler');
const { registerEquipo, enrolarEquipo, fetchAreas, fetchTurnos } = require('./api/client');
const { markEquipoInfoSent } = require('./equipoRegistration');
const { getComputerName } = require('./collectors');
const { ubicacionBloqueada } = require('./ubicacionPermiso');

// Pantalla de Configuracion > Privacidad > Ubicacion de Windows.
const CONFIG_UBICACION_URL = 'ms-settings:privacy-location';
// Cada cuanto se revisa el permiso para actualizar el menu del icono.
const REVISION_UBICACION_MS = 60 * 1000;

const NOTICE_TEXT =
  'Este equipo esta siendo monitoreado para control de inventario de la empresa.';

const STATE_LABELS = {
  online: 'Conectado',
  offline: 'Sin conexion (datos en espera local)',
  error: 'Error al recolectar datos',
};

const ICON_ONLINE_PATH = path.join(__dirname, '..', 'assets', 'tray-icon.png');
const ICON_OFFLINE_PATH = path.join(__dirname, '..', 'assets', 'tray-icon-offline.png');

let tray = null;
let registerWindow = null;
let config = null;
let scheduler = null;
let daemonStatus = { state: null, lastSuccessAt: null, pendingCount: 0, lastError: null };
let sinUbicacion = false;

function abrirConfigUbicacion() {
  shell.openExternal(CONFIG_UBICACION_URL);
}

// Revisa el permiso y, si cambio, actualiza el menu.
async function revisarUbicacion() {
  const bloqueada = await ubicacionBloqueada();
  if (bloqueada !== sinUbicacion) {
    sinUbicacion = bloqueada;
    refreshMenu();
  }
  return bloqueada;
}

function equipoInfoPath() {
  return path.join(config.dataDir, 'equipo-info.json');
}

function readEquipoInfo() {
  try {
    return JSON.parse(fs.readFileSync(equipoInfoPath(), 'utf8'));
  } catch {
    return null;
  }
}

function formatTimestamp(iso) {
  if (!iso) return 'Aun sin envios exitosos';
  return new Date(iso).toLocaleString();
}

// Arma el menu que aparece al hacer clic en el icono: estado, ultimo envio,
// pendientes y la opcion de editar el registro.
function buildMenuTemplate() {
  const connectionLabel = daemonStatus.state
    ? STATE_LABELS[daemonStatus.state] || `Estado desconocido (${daemonStatus.state})`
    : 'Iniciando...';

  const items = [
    { label: `Estado: ${connectionLabel}`, enabled: false },
    { label: `Ultimo envio exitoso: ${formatTimestamp(daemonStatus.lastSuccessAt)}`, enabled: false },
  ];

  if (daemonStatus.pendingCount > 0) {
    items.push({ label: `Registros pendientes de envio: ${daemonStatus.pendingCount}`, enabled: false });
  }

  if (sinUbicacion) {
    items.push({ label: 'Ubicacion de Windows desactivada: clic para activarla', click: abrirConfigUbicacion });
  }

  items.push(
    { label: `Version: ${version}`, enabled: false },
    { type: 'separator' },
    { label: 'Registrar/editar equipo...', click: openRegisterWindow },
    { type: 'separator' },
    { label: NOTICE_TEXT, enabled: false }
  );

  return items;
}

function refreshMenu() {
  if (!tray) return;
  tray.setContextMenu(Menu.buildFromTemplate(buildMenuTemplate()));
  tray.setImage(daemonStatus.state === 'offline' ? ICON_OFFLINE_PATH : ICON_ONLINE_PATH);
}

/**
 * Ventana para completar Faena/Area/Rut/Nombre/Apellido/Codigo de activo.
 * Se abre sola la primera vez (no hay equipo-info.json todavia) y queda
 * disponible en el menu para corregir los datos despues.
 */
function openRegisterWindow() {
  if (registerWindow) {
    registerWindow.focus();
    return;
  }

  registerWindow = new BrowserWindow({
    width: 470,
    height: 730,
    resizable: false,
    autoHideMenuBar: true,
    // Se muestra recien cuando ya esta pintada, en vez de un recuadro en
    // blanco mientras carga.
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'registerPreload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  registerWindow.once('ready-to-show', () => registerWindow.show());
  registerWindow.loadFile(path.join(__dirname, 'register.html'));
  registerWindow.on('closed', () => {
    registerWindow = null;
  });
}

// Los ipcMain.handle son las "puertas" por donde el formulario (register.html)
// le pide cosas a esta parte de la app: cargar, listar y guardar.
ipcMain.handle('cargar-equipo-info', () => readEquipoInfo());
ipcMain.handle('ubicacion-bloqueada', () => revisarUbicacion());
ipcMain.handle('abrir-ubicacion', () => abrirConfigUbicacion());

/**
 * Primera vez: el equipo pide su token propio al backend, sin que la persona
 * escriba nada. Sin conexion falla y se reintenta despues (el scheduler lo
 * llama antes de cada envio).
 */
async function asegurarToken() {
  if (config.deviceToken) return;
  const { computerName } = await getComputerName();
  const token = await enrolarEquipo({ computerName }, config);
  guardarTokenEquipo(config.dataDir, token);
  config.deviceToken = token;
}

// Sin conexion devuelve [] y el formulario muestra el aviso.
ipcMain.handle('listar-areas', async () => {
  try {
    await asegurarToken();
    return await fetchAreas(config);
  } catch {
    return [];
  }
});

ipcMain.handle('listar-turnos', async () => {
  try {
    await asegurarToken();
    return await fetchTurnos(config);
  } catch {
    return [];
  }
});

ipcMain.handle('guardar-equipo-info', async (event, datos) => {
  fs.mkdirSync(config.dataDir, { recursive: true });
  fs.writeFileSync(equipoInfoPath(), JSON.stringify({ ...datos, sent: false }, null, 2), 'utf8');

  // Intenta mandarlo ya mismo en vez de esperar al proximo ciclo de 15 min.
  // Si falla (sin internet, backend caido), no pasa nada: el scheduler
  // reintenta solo en el siguiente tick porque el archivo sigue sin marcarse
  // como enviado.
  try {
    await asegurarToken();
    const { computerName } = await getComputerName();
    await registerEquipo({ ...datos, computerName }, config);
    markEquipoInfoSent(config.dataDir, datos);
  } catch {
    // reintenta el scheduler
  }
  // Manda de inmediato lo que quedo en cola mientras no habia token.
  if (scheduler) scheduler.enviarAhora();

  return true;
});

// Una sola instancia: si se abre otra (inicio automatico + clic del usuario),
// las dos mandarian la misma cola y duplicarian lecturas. La segunda se
// cierra; la primera, si ya hay que registrar, muestra la ventana.
const esInstanciaPrincipal = app.requestSingleInstanceLock();
if (!esInstanciaPrincipal) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (registerWindow && !registerWindow.isDestroyed()) registerWindow.focus();
  });
}

app.whenReady().then(() => {
  if (!esInstanciaPrincipal) return;
  if (process.platform === 'darwin' && app.dock) {
    app.dock.hide();
  }

  // Que la app se abra sola cada vez que se inicia sesion en el equipo.
  app.setLoginItemSettings({ openAtLogin: true });

  config = loadConfig();
  const store = new PendingRecordsStore({ dataDir: config.dataDir, encryptionKey: config.dbEncryptionKey });

  tray = new Tray(ICON_ONLINE_PATH);
  tray.setToolTip('Seguimiento de ubicacion - control de inventario');
  refreshMenu();
  revisarUbicacion();
  setInterval(revisarUbicacion, REVISION_UBICACION_MS);

  scheduler = createScheduler({
    config,
    store,
    // true si el equipo tiene alguna red activa (no garantiza internet: eso
    // lo detecta el envio que falla).
    hayRed: () => net.isOnline(),
    asegurarToken,
    onStatus: (status) => {
      daemonStatus = { ...daemonStatus, ...status };
      refreshMenu();
    },
  });
  // La primera recoleccion lanza varios PowerShell/netsh a la vez, que
  // compiten con la ventana de registro y la hacen tardar en aparecer. Si hay
  // que mostrarla, la recoleccion arranca recien cuando ya esta en pantalla.
  if (!readEquipoInfo()) {
    openRegisterWindow();
    registerWindow.once('ready-to-show', () => scheduler.start());
  } else {
    scheduler.start();
  }
});

app.on('window-all-closed', (event) => {
  // La app vive en el tray: la ventana de registro se abre y cierra
  // puntualmente, pero cerrarla no debe cerrar la app (comportamiento por
  // defecto de Electron que hay que anular).
  event.preventDefault();
});
