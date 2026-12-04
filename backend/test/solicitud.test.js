'use strict';

// Registro una sola vez y solicitudes de cambio desde la app. Base simulada:
// no necesitan Azure ni mssql.

const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

const conCodigo = (code) => Object.assign(new Error(code), { code });
const solicitudes = [];
let yaRegistrado = false;
let pendiente = false;
const dbFalsa = {
  upsertEquipoRegistro: async () => {
    if (yaRegistrado) throw conCodigo('YA_REGISTRADO');
  },
  getDatosEquipo: async (config, computerName) =>
    computerName === 'PC-A' ? { nombre: 'Marco', apellido: 'Silva', area: 'Garita', solicitudPendiente: null } : null,
  crearSolicitudCambio: async (config, datos) => {
    if (pendiente) throw conCodigo('SOLICITUD_PENDIENTE');
    solicitudes.push(datos);
  },
};
require.cache[require.resolve(path.join(__dirname, '..', 'src', 'db.js'))] = { exports: dbFalsa };

const { createServer } = require('../src/server');
const { deviceTokenFor } = require('../src/auth');

const CONFIG = {
  jwtSecret: 'secreto-del-panel-solo-para-pruebas-0123456789',
  deviceSecret: 'secreto-de-equipos-solo-para-pruebas-0123456789',
};
const TOKEN_A = deviceTokenFor('PC-A', CONFIG.deviceSecret);

async function conServidor(fn) {
  const server = createServer(CONFIG);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function pedir(base, metodo, ruta, { token, cuerpo } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  return fetch(base + ruta, { method: metodo, headers, body: cuerpo ? JSON.stringify(cuerpo) : undefined });
}

const solicitud = (extra = {}) => ({
  correo: 'persona@empresa.cl', cambios: { area: 'Dormitorios' }, motivo: 'Cambio de turno', ...extra,
});

test('registro: un equipo ya registrado responde 409', () => conServidor(async (base) => {
  const registro = {
    computerName: 'PC-A', codigoActivo: 'ACT-1', rut: '1-9', nombre: 'N', apellido: 'A', faena: 'F', area: 'A',
  };
  assert.strictEqual((await pedir(base, 'POST', '/api/equipos/registro', { token: TOKEN_A, cuerpo: registro })).status, 200);
  yaRegistrado = true;
  try {
    assert.strictEqual((await pedir(base, 'POST', '/api/equipos/registro', { token: TOKEN_A, cuerpo: registro })).status, 409);
  } finally {
    yaRegistrado = false;
  }
}));

test('mis datos: solo con el token del equipo, y de ese equipo', () => conServidor(async (base) => {
  assert.strictEqual((await pedir(base, 'GET', '/api/equipos/mis-datos')).status, 401);
  assert.strictEqual((await pedir(base, 'GET', '/api/equipos/mis-datos', { token: CONFIG.jwtSecret })).status, 403);
  const res = await pedir(base, 'GET', '/api/equipos/mis-datos', { token: TOKEN_A });
  assert.strictEqual(res.status, 200);
  assert.strictEqual((await res.json()).nombre, 'Marco');
  const otro = deviceTokenFor('PC-NUEVO', CONFIG.deviceSecret);
  assert.strictEqual((await pedir(base, 'GET', '/api/equipos/mis-datos', { token: otro })).status, 404);
}));

test('solicitud: valida los datos y la guarda a nombre del equipo del token', () => conServidor(async (base) => {
  const enviar = (cuerpo) => pedir(base, 'POST', '/api/equipos/solicitud', { token: TOKEN_A, cuerpo });
  assert.strictEqual((await pedir(base, 'POST', '/api/equipos/solicitud', { cuerpo: solicitud() })).status, 401);
  assert.strictEqual((await enviar(solicitud({ correo: 'sin-arroba' }))).status, 400);
  assert.strictEqual((await enviar(solicitud({ motivo: '  ' }))).status, 400);
  assert.strictEqual((await enviar(solicitud({ cambios: {} }))).status, 400);
  assert.strictEqual((await enviar(solicitud({ cambios: { rut: '1-9' } }))).status, 400);
  assert.strictEqual((await enviar(solicitud({ cambios: { area: 'x'.repeat(101) } }))).status, 400);

  solicitudes.length = 0;
  assert.strictEqual((await enviar(solicitud({ computerName: 'PC-B', cambios: { area: ' Garita ' } }))).status, 201);
  assert.deepStrictEqual(solicitudes, [{
    computerName: 'PC-A', correo: 'persona@empresa.cl', cambios: { area: 'Garita' }, motivo: 'Cambio de turno',
  }]);
}));

test('solicitud: si ya hay una pendiente responde 409', () => conServidor(async (base) => {
  pendiente = true;
  try {
    const res = await pedir(base, 'POST', '/api/equipos/solicitud', { token: TOKEN_A, cuerpo: solicitud() });
    assert.strictEqual(res.status, 409);
  } finally {
    pendiente = false;
  }
}));
