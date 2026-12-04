'use strict';

// Servidor HTTP del backend. Recibe los datos de los equipos y se los
// entrega al panel web. Abajo de todo esta la tabla de rutas (ROUTES).

const http = require('http');
const { isAuthorized, deviceTokenFor, getDeviceName } = require('./auth');
const {
  insertRecords, upsertEquipoRegistro, getDatosEquipo, crearSolicitudCambio,
  getEquiposConUltimaUbicacion, getAreas, getTurnos, pingDb,
} = require('./db');

const MAX_BODY_BYTES = 1024 * 1024; // 1 MB, de sobra para un lote de registros

// Revisa que una lectura venga con la forma esperada antes de guardarla.
// Si algo no cuadra, todo el lote se rechaza con 400.
function isValidRecord(record) {
  return (
    record &&
    typeof record.computerName === 'string' &&
    Array.isArray(record.bssids) &&
    // Texto (modo servicio, versiones anteriores) o { bssid, dBm } (app actual,
    // la senal se usa para el centroide ponderado).
    record.bssids.every((b) => typeof b === 'string' || (
      b && typeof b.bssid === 'string' && (b.dBm === null || typeof b.dBm === 'number')
    )) &&
    (record.ip === null || typeof record.ip === 'string') &&
    // Opcional: daemons ya desplegados que todavia no lo mandan siguen
    // funcionando igual.
    (record.connectionType === undefined || typeof record.connectionType === 'string') &&
    // Opcional: solo presente si el daemon tiene API key de geolocalizacion
    // configurada y encontro match para el WiFi visible.
    (record.latitud === undefined || record.latitud === null || typeof record.latitud === 'number') &&
    (record.longitud === undefined || record.longitud === null || typeof record.longitud === 'number') &&
    (record.precisionMetros === undefined || record.precisionMetros === null || typeof record.precisionMetros === 'number') &&
    typeof record.timestamp === 'string' &&
    !Number.isNaN(Date.parse(record.timestamp))
  );
}

// Lo mismo, pero para el formulario de registro del equipo.
function isValidRegistro(registro) {
  const fields = ['computerName', 'codigoActivo', 'rut', 'nombre', 'apellido', 'faena', 'area'];
  return (
    registro &&
    fields.every((field) => typeof registro[field] === 'string' && registro[field].length > 0) &&
    // Opcional: instaladores anteriores al desplegable de turnos no lo mandan.
    (registro.turno === undefined || (typeof registro.turno === 'string' && registro.turno.length > 0))
  );
}

// Junta el cuerpo del request y lo convierte a JSON. Si es muy grande o no
// es JSON, responde el error aca mismo y devuelve null.
function readBody(req, res) {
  return new Promise((resolve) => {
    let body = '';
    let tooLarge = false;

    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > MAX_BODY_BYTES) {
        tooLarge = true;
        req.destroy();
      }
    });

    req.on('end', () => {
      if (tooLarge) {
        res.writeHead(413).end();
        resolve(null);
        return;
      }
      try {
        resolve(JSON.parse(body));
      } catch {
        res.writeHead(400).end();
        resolve(null);
      }
    });
  });
}

// Cada equipo manda aqui sus lecturas cada 15 minutos (o las que tenia
// guardadas si estuvo sin internet).
async function handleDeviceRecords(req, res) {
  const payload = await readBody(req, res);
  if (payload === null) return;

  if (!Array.isArray(payload.records) || !payload.records.every(isValidRecord)) {
    res.writeHead(400).end();
    return;
  }
  // Un equipo solo puede mandar lecturas a su propio nombre.
  if (payload.records.some((record) => record.computerName !== req.equipo)) {
    res.writeHead(403).end();
    return;
  }

  try {
    await insertRecords(req.config, payload.records);
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true }));
  } catch (err) {
    console.error('[backend] error al guardar registros:', err.message);
    res.writeHead(500).end();
  }
}

// Guarda (o actualiza) quien es el responsable del equipo y en que area va.
async function handleEquipoRegistro(req, res) {
  const payload = await readBody(req, res);
  if (payload === null) return;

  if (!isValidRegistro(payload)) {
    res.writeHead(400).end();
    return;
  }
  // Un equipo solo puede registrarse a si mismo.
  if (payload.computerName !== req.equipo) {
    res.writeHead(403).end();
    return;
  }

  try {
    await upsertEquipoRegistro(req.config, payload);
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true }));
  } catch (err) {
    // Ya registrado: los cambios los hace el admin en el panel.
    if (err.code === 'YA_REGISTRADO') {
      res.writeHead(409).end();
      return;
    }
    console.error('[backend] error al registrar equipo:', err.message);
    res.writeHead(500).end();
  }
}

// Datos actuales del equipo, para la ventana de solicitud de cambio de la app.
async function handleMisDatos(req, res) {
  try {
    const datos = await getDatosEquipo(req.config, req.equipo);
    if (!datos) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(datos));
  } catch (err) {
    console.error('[backend] error al leer datos del equipo:', err.message);
    res.writeHead(500).end();
  }
}

const CORREO_VALIDO = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const CAMPOS_CAMBIO = ['area', 'turno', 'nombre', 'apellido'];
const textoValido = (valor, max) => typeof valor === 'string' && valor.trim().length > 0 && valor.length <= max;

function isValidSolicitud(s) {
  if (!s || !textoValido(s.correo, 256) || !CORREO_VALIDO.test(s.correo)) return false;
  if (!textoValido(s.motivo, 500)) return false;
  if (!s.cambios || typeof s.cambios !== 'object' || Array.isArray(s.cambios)) return false;
  const campos = Object.keys(s.cambios);
  return campos.length > 0 && campos.every((c) => CAMPOS_CAMBIO.includes(c) && textoValido(s.cambios[c], 100));
}

// Solicitud de cambio de datos que manda el usuario desde la app. Queda en
// la seccion Solicitudes del panel para que el admin la revise.
async function handleSolicitud(req, res) {
  const payload = await readBody(req, res);
  if (payload === null) return;

  if (!isValidSolicitud(payload)) {
    res.writeHead(400).end();
    return;
  }

  try {
    await crearSolicitudCambio(req.config, {
      computerName: req.equipo,
      correo: payload.correo.trim(),
      cambios: Object.fromEntries(Object.entries(payload.cambios).map(([c, v]) => [c, v.trim()])),
      motivo: payload.motivo.trim(),
    });
    res.writeHead(201, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true }));
  } catch (err) {
    if (err.code === 'SOLICITUD_PENDIENTE') {
      res.writeHead(409).end();
      return;
    }
    if (err.code === 'SIN_REGISTRO') {
      res.writeHead(404).end();
      return;
    }
    console.error('[backend] error al guardar solicitud:', err.message);
    res.writeHead(500).end();
  }
}

// Lo usa el panel para pintar el mapa: cada equipo con su ultima ubicacion.
async function handleListEquipos(req, res) {
  const inicio = Date.now();
  try {
    const equipos = await getEquiposConUltimaUbicacion(req.config);
    console.log(`[backend] GET /api/equipos: ${equipos.length} equipos en ${Date.now() - inicio} ms`);
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ equipos }));
  } catch (err) {
    console.error(`[backend] error al listar equipos tras ${Date.now() - inicio} ms:`, err.message);
    res.writeHead(500).end();
  }
}

// Listas para los desplegables del formulario de registro.
async function handleListAreas(req, res) {
  try {
    const areas = await getAreas(req.config);
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ areas }));
  } catch (err) {
    console.error('[backend] error al listar areas:', err.message);
    res.writeHead(500).end();
  }
}

async function handleListTurnos(req, res) {
  try {
    const turnos = await getTurnos(req.config);
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ turnos }));
  } catch (err) {
    console.error('[backend] error al listar turnos:', err.message);
    res.writeHead(500).end();
  }
}

// La app la consulta cada minuto para saber si el backend esta vivo (p. ej.
// si se detuvo el App Service). No toca la base de datos: no la despierta ni
// gasta cuota del plan serverless.
function handleSalud(req, res) {
  res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true }));
}

/**
 * Diagnostico de la base: SELECT 1 y cuanto tardo. Publica y sin datos. Ojo:
 * despierta la base serverless, asi que no conviene consultarla cada minuto
 * (Health check de Azure): la mantendria siempre encendida.
 */
async function handleHealth(req, res) {
  try {
    const dbMs = await pingDb(req.config);
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true, dbMs }));
  } catch (err) {
    console.error('[backend] health: la base no responde:', err.message);
    res.writeHead(503, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: false }));
  }
}

const COMPUTER_NAME_VALIDO = /^[^\u0000-\u001f\u007f]{1,64}$/;

/**
 * Enrolamiento: la app manda su ComputerName la primera vez que se conecta y
 * recibe su token propio, sin codigo ni intervencion de nadie. El instalador
 * no lleva ningun secreto; el token solo permite escribir a ese nombre.
 */
async function handleEnrolar(req, res) {
  if (!req.config.deviceSecret) {
    res.writeHead(503).end();
    return;
  }
  const payload = await readBody(req, res);
  if (payload === null) return;

  if (!payload || typeof payload.computerName !== 'string' || !COMPUTER_NAME_VALIDO.test(payload.computerName)) {
    res.writeHead(400).end();
    return;
  }
  const token = deviceTokenFor(payload.computerName, req.config.deviceSecret);
  res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ token }));
}

/**
 * Tipos de permiso por ruta:
 * - public: sin credencial (no devuelve datos).
 * - admin: credencial del panel (JWT_SECRET); lee toda la flota.
 * - device: token propio del equipo; el handler solo acepta su ComputerName.
 * - catalog: listas del formulario (areas, turnos): panel o equipo enrolado.
 */
const ROUTES = {
  POST: {
    '/api/equipos/enrolar': { handler: handleEnrolar, permiso: 'public' },
    '/api/device-records': { handler: handleDeviceRecords, permiso: 'device' },
    '/api/equipos/registro': { handler: handleEquipoRegistro, permiso: 'device' },
    '/api/equipos/solicitud': { handler: handleSolicitud, permiso: 'device' },
  },
  GET: {
    '/api/salud': { handler: handleSalud, permiso: 'public' },
    '/api/health': { handler: handleHealth, permiso: 'public' },
    '/api/equipos': { handler: handleListEquipos, permiso: 'admin' },
    '/api/areas': { handler: handleListAreas, permiso: 'catalog' },
    '/api/turnos': { handler: handleListTurnos, permiso: 'catalog' },
    '/api/equipos/mis-datos': { handler: handleMisDatos, permiso: 'device' },
  },
};

/** Devuelve el status de rechazo, o null si el request puede seguir. */
// Orden de revision: publica pasa; si trae la llave del panel, pasa (menos
// en rutas de equipo); si no, se prueba como token de equipo.
function autorizar(req, permiso, config) {
  if (permiso === 'public') return null;
  if (isAuthorized(req, config.jwtSecret)) return permiso === 'device' ? 403 : null;
  if (permiso === 'admin') return 401;

  if (config.deviceSecret) {
    const equipo = getDeviceName(req, config.deviceSecret);
    if (equipo) {
      req.equipo = equipo;
      return null;
    }
  } else if (permiso === 'device') {
    return 503;
  }
  return 401;
}

function createServer(config) {
  return http.createServer((req, res) => {
    // CORS: el panel web que consume esta API corre en otro origen (localhost
    // en desarrollo, o el dominio donde se despliegue despues).
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');

    if (req.method === 'OPTIONS') {
      res.writeHead(204).end();
      return;
    }

    // Busca la ruta, revisa el permiso y recien ahi llama al handler.
    const route = ROUTES[req.method] && ROUTES[req.method][req.url];
    if (!route) {
      res.writeHead(404).end();
      return;
    }

    const rechazo = autorizar(req, route.permiso, config);
    if (rechazo) {
      res.writeHead(rechazo).end();
      return;
    }

    req.config = config;
    route.handler(req, res);
  });
}

module.exports = { createServer };
