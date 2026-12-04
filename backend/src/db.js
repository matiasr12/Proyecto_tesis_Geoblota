'use strict';

// Todo lo que toca la base de datos (Azure SQL) esta aqui. En resumen:
// 1. Guarda las lecturas que mandan los equipos.
// 2. Calcula donde esta cada equipo: primero por los routers que ve, si no
//    por su IP y, si tampoco, con la ubicacion que dio Windows.
// 3. Si el equipo quedo fuera de su area abre una alerta (y avisa por
//    Telegram); cuando vuelve, la cierra.
// 4. Entrega al panel la lista de equipos con su ultima ubicacion.

const sql = require('mssql');
const { notificarAlertaAbierta } = require('./telegram');

// Debe coincidir con SIN_SENAL_MINUTOS del panel web (src/lib/daemon-api.ts).
const SIN_SENAL_MINUTOS = 30;

// Routers con senal mas debil que esto se ignoran (solo agregan error), salvo
// que la lectura no vea ninguno mas fuerte.
const SENAL_MINIMA_DBM = -80;

/**
 * Filas (bssid, dbm) del JSON de Bssids de una lectura. Acepta los dos
 * formatos guardados: ["aa:bb:..."] (lecturas antiguas y modo servicio, sin
 * senal) y [{"bssid":"aa:bb:...","dBm":-45}] (app actual).
 */
const ROUTERS_DE_LECTURA_SQL = (bssidsJson) => `
  SELECT
    LOWER(CASE WHEN j.type = 5 THEN JSON_VALUE(j.value, '$.bssid') ELSE j.value END) AS bssid,
    CASE WHEN j.type = 5 THEN TRY_CAST(JSON_VALUE(j.value, '$.dBm') AS FLOAT) END AS dbm
  FROM OPENJSON(CASE WHEN ISJSON(${bssidsJson}) = 1 THEN ${bssidsJson} END) j
`;

/**
 * SELECT con la ubicacion estimada por los routers conocidos que ve una
 * lectura (columna o variable con el JSON de Bssids): centroide ponderado por
 * senal. Cada router pesa 10^(dBm/20) (inverso de la distancia en el modelo
 * de propagacion en espacio libre): uno a -45 dBm pesa ~56 veces mas que uno a
 * -80, asi el punto se acerca al router que esta al lado del PC. Sin senal
 * (formato antiguo) pesan todos igual: centroide simple. Da NULL si no ve
 * ningun router registrado con coordenadas. En la red corporativa la
 * ubicacion de Windows cae en el punto de salida a internet, por eso un
 * router conocido manda.
 */
const UBICACION_POR_ROUTERS_SQL = (bssidsJson) => `
  SELECT
    SUM(r.peso * r.lat) / SUM(r.peso) AS latitud,
    SUM(r.peso * r.lon) / SUM(r.peso) AS longitud
  FROM (
    SELECT
      CAST(ba.Latitud AS FLOAT) AS lat,
      CAST(ba.Longitud AS FLOAT) AS lon,
      s.dbm,
      MAX(s.dbm) OVER () AS mejorDbm,
      -- FLOAT y no 10.0: POWER devuelve el tipo de la base y un decimal
      -- redondearia los pesos a 0.
      CASE WHEN s.dbm IS NULL THEN 1.0 ELSE POWER(CAST(10 AS FLOAT), s.dbm / 20.0) END AS peso
    FROM (${ROUTERS_DE_LECTURA_SQL(bssidsJson)}) s
    JOIN dbo.BssidsArea ba ON ba.Bssid = s.bssid
    WHERE ba.Latitud IS NOT NULL AND ba.Longitud IS NOT NULL
  ) r
  WHERE r.dbm IS NULL OR r.dbm >= ${SENAL_MINIMA_DBM} OR r.mejorDbm < ${SENAL_MINIMA_DBM}
`;

/** IPv4 en texto -> numero, para comparar con los rangos (NULL si no es IPv4). */
const IP_A_NUMERO_SQL = (ip) => `(
  TRY_CAST(PARSENAME(${ip}, 4) AS BIGINT) * 16777216 + TRY_CAST(PARSENAME(${ip}, 3) AS BIGINT) * 65536 +
  TRY_CAST(PARSENAME(${ip}, 2) AS BIGINT) * 256 + TRY_CAST(PARSENAME(${ip}, 1) AS BIGINT))`;

/**
 * SELECT con la ubicacion por IP: si la IP local del PC cae en un rango de
 * dbo.RangosIp (las subredes de la faena), la coordenada de ese rango. Si
 * hay rangos superpuestos gana el mas chico (el mas especifico). Es el
 * respaldo entre los routers y Windows: menos precisa que los routers, pero
 * dentro de la faena mejor que Windows, que ubica en la salida a internet.
 * Una IP fuera de todos los rangos (p. ej. la red del celular) no da nada.
 */
const UBICACION_POR_IP_SQL = (ip) => `
  SELECT TOP 1 CAST(ri.Latitud AS FLOAT) AS latitud, CAST(ri.Longitud AS FLOAT) AS longitud
  FROM dbo.RangosIp ri
  WHERE ${IP_A_NUMERO_SQL(ip)} BETWEEN ${IP_A_NUMERO_SQL('ri.IpDesde')} AND ${IP_A_NUMERO_SQL('ri.IpHasta')}
  ORDER BY ${IP_A_NUMERO_SQL('ri.IpHasta')} - ${IP_A_NUMERO_SQL('ri.IpDesde')}
`;

/** Lista de BSSID (texto) de una lectura guardada, en cualquiera de los dos formatos. */
function bssidsDeLectura(bssidsJson) {
  const lista = bssidsJson ? JSON.parse(bssidsJson) : [];
  return lista.map((b) => (typeof b === 'string' ? b : b.bssid).toLowerCase());
}

function buildPoolConfig(config) {
  return {
    server: config.dbServer,
    database: config.dbName,
    user: config.dbUser,
    password: config.dbPassword,
    // La base serverless tarda 1-2 min en despertar de la auto-pausa; con el
    // default (15 s) la primera consulta despues de la pausa fallaba.
    connectionTimeout: 90000,
    // Ninguna consulta puede quedar esperando para siempre.
    requestTimeout: 30000,
    options: {
      encrypt: true,
      trustServerCertificate: false,
    },
  };
}

// Una sola conexion compartida (pool) para todo el backend, asi no se abre
// una nueva en cada request.
let poolPromise = null;

/** Olvida el pool cacheado (si sigue siendo el mismo) y lo cierra. */
function descartarPool(promesa) {
  if (poolPromise !== promesa) return;
  poolPromise = null;
  promesa.then((pool) => pool.close()).catch(() => {});
}

/**
 * La base usa auto-pausa (tier serverless). Reglas para no quedar pegado:
 * - si la conexion falla porque todavia esta "despertando", no se deja
 *   cacheado ese fallo: el proximo request reintenta;
 * - si el pool quedo desconectado o sin conexiones sanas, o emitio 'error',
 *   se descarta y se crea uno nuevo.
 */
async function getPool(config) {
  if (poolPromise) {
    const actual = poolPromise;
    const pool = await actual;
    if (pool.connected && pool.healthy) return pool;
    console.warn('[backend] pool de la base desconectado o sin conexiones sanas: se recrea');
    descartarPool(actual);
  }
  if (!poolPromise) {
    const pool = new sql.ConnectionPool(buildPoolConfig(config));
    const promesa = pool.connect().catch((err) => {
      if (poolPromise === promesa) poolPromise = null;
      throw err;
    });
    pool.on('error', (err) => {
      console.error('[backend] error del pool de la base, se recrea:', err.message);
      descartarPool(promesa);
    });
    poolPromise = promesa;
  }
  return poolPromise;
}

/** Diagnostico: tarda lo que tarde la base en responder un SELECT 1. */
async function pingDb(config) {
  const inicio = Date.now();
  const pool = await getPool(config);
  await pool.request().query('SELECT 1 AS ok');
  return Date.now() - inicio;
}

/**
 * Busca el Equipo por ComputerName; si no existe todavia, lo crea con
 * CodigoActivo = ComputerName como valor provisorio (el daemon no conoce el
 * codigo de activo real todavia, eso se completa despues a mano en la tabla
 * Equipos).
 */
async function getOrCreateEquipoId(transaction, computerName) {
  const select = new sql.Request(transaction);
  select.input('computerName', sql.NVarChar, computerName);
  const existing = await select.query('SELECT Id FROM dbo.Equipos WHERE ComputerName = @computerName');
  if (existing.recordset.length > 0) {
    return existing.recordset[0].Id;
  }

  const insert = new sql.Request(transaction);
  insert.input('computerName', sql.NVarChar, computerName);
  const created = await insert.query(`
    INSERT INTO dbo.Equipos (CodigoActivo, ComputerName)
    OUTPUT INSERTED.Id
    VALUES (@computerName, @computerName)
  `);
  return created.recordset[0].Id;
}

/**
 * Inserta un lote de registros dentro de una transaccion.
 * Los bssids se guardan como JSON en una columna nvarchar.
 */
async function insertRecords(config, records) {
  const pool = await getPool(config);
  const transaction = new sql.Transaction(pool);
  await transaction.begin();
  const insertados = [];

  try {
    for (const record of records) {
      const equipoId = await getOrCreateEquipoId(transaction, record.computerName);

      const request = new sql.Request(transaction);
      request.input('equipoId', sql.Int, equipoId);
      request.input('bssids', sql.NVarChar, JSON.stringify(record.bssids));
      request.input('ip', sql.NVarChar, record.ip);
      request.input('connectionType', sql.NVarChar, record.connectionType || null);
      request.input('latitud', sql.Decimal(9, 6), record.latitud ?? null);
      request.input('longitud', sql.Decimal(9, 6), record.longitud ?? null);
      request.input('precisionMetros', sql.Decimal(10, 2), record.precisionMetros ?? null);
      request.input('recordTimestamp', sql.DateTime2, new Date(record.timestamp));
      // Si la app reintenta un envio que el servidor ya guardo (p. ej. la
      // respuesta tardo mas que su timeout), la misma lectura llega dos
      // veces: mismo equipo y misma hora de lectura. La segunda se ignora.
      const result = await request.query(`
        IF NOT EXISTS (
          SELECT 1 FROM dbo.DeviceRecords
          WHERE EquipoId = @equipoId AND RecordTimestamp = @recordTimestamp
        )
          INSERT INTO dbo.DeviceRecords
            (EquipoId, Bssids, Ip, ConnectionType, Latitud, Longitud, PrecisionMetros, RecordTimestamp, ReceivedAt)
          OUTPUT INSERTED.Id
          VALUES
            (@equipoId, @bssids, @ip, @connectionType, @latitud, @longitud, @precisionMetros, @recordTimestamp, SYSUTCDATETIME())
      `);
      if (!result.recordset || result.recordset.length === 0) continue; // duplicada
      insertados.push({
        equipoId,
        deviceRecordId: result.recordset[0].Id,
        bssids: JSON.stringify(record.bssids),
        ip: record.ip ?? null,
        latitud: record.latitud ?? null,
        longitud: record.longitud ?? null,
        fecha: new Date(record.timestamp),
      });
    }
    await transaction.commit();
  } catch (err) {
    await transaction.rollback();
    throw err;
  }

  // Fuera de la transaccion: si falla el historial de alertas (p. ej. falta
  // la tabla Alertas) los registros ya quedaron guardados igual.
  try {
    for (const insertado of insertados) {
      await actualizarAlerta(pool, insertado, config);
    }
  } catch (err) {
    console.error('[backend] error al actualizar el historial de alertas:', err.message);
  }
}

/**
 * Historial de geocerca en dbo.Alertas, evaluado con cada lectura que llega
 * (en orden, asi las lecturas encoladas sin internet tambien cuentan):
 * - fuera del poligono del area asignada y sin alerta abierta -> abre una;
 * - sigue fuera pero en otra area que al abrir la alerta -> cierra esa y
 *   abre una nueva (vuelve a avisar);
 * - dentro y con una alerta abierta -> la cierra.
 * Sin area, sin poligono o sin ubicacion no se puede decidir: no hace nada.
 * La ubicacion es la de los routers conocidos si la lectura ve alguno (ver
 * UBICACION_POR_ROUTERS_SQL); si no, la que mando el PC (Windows).
 * Las fechas son las de la lectura (RecordTimestamp), no las de llegada.
 * Al abrir una alerta avisa por Telegram sin esperar la respuesta, asi el PC
 * no tarda mas en recibir el OK.
 */
async function actualizarAlerta(pool, { equipoId, deviceRecordId, bssids, ip, latitud, longitud, fecha }, config) {
  const request = pool.request();
  request.input('equipoId', sql.Int, equipoId);
  request.input('deviceRecordId', sql.Int, deviceRecordId);
  request.input('bssids', sql.NVarChar, bssids ?? null);
  request.input('ip', sql.NVarChar, ip ?? null);
  request.input('latitud', sql.Decimal(9, 6), latitud);
  request.input('longitud', sql.Decimal(9, 6), longitud);
  request.input('fecha', sql.DateTime2, fecha);
  const result = await request.query(`
    DECLARE @areaId INT, @dentro BIT, @latRouters FLOAT, @lonRouters FLOAT, @abierta BIT = 0;
    DECLARE @latIp FLOAT, @lonIp FLOAT;

    SELECT @latRouters = r.latitud, @lonRouters = r.longitud
    FROM (${UBICACION_POR_ROUTERS_SQL('@bssids')}) r;

    SELECT @latIp = i.latitud, @lonIp = i.longitud
    FROM (${UBICACION_POR_IP_SQL('@ip')}) i;

    -- Routers, si no IP de la faena, si no Windows.
    DECLARE @lat FLOAT = COALESCE(@latRouters, @latIp, @latitud);
    DECLARE @lon FLOAT = COALESCE(@lonRouters, @lonIp, @longitud);

    -- geography::Point recibe (latitud, longitud, SRID) en ese orden.
    SELECT
      @areaId = a.Id,
      @dentro = CASE
        WHEN a.Poligono IS NULL OR @lat IS NULL OR @lon IS NULL THEN NULL
        ELSE a.Poligono.STContains(geography::Point(@lat, @lon, 4326))
      END
    FROM dbo.Equipos e
    JOIN dbo.Personal p ON p.Id = e.PersonalId
    JOIN dbo.Areas a ON a.Id = p.AreaId
    WHERE e.Id = @equipoId;

    -- Area detectada = la del poligono donde cae el punto (NULL si ninguna).
    DECLARE @areaDetId INT, @areaDetPrev INT, @alertaRecordId INT;
    IF @lat IS NOT NULL AND @lon IS NOT NULL
      SELECT TOP 1 @areaDetId = ad.Id
      FROM dbo.Areas ad
      WHERE ad.Poligono IS NOT NULL
        AND ad.Poligono.STContains(geography::Point(@lat, @lon, 4326)) = 1
      ORDER BY ad.Id;

    -- Sigue fuera pero cambio de area (p. ej. de Casa de vidrio a
    -- Dormitorios): se cierra la alerta abierta para abrir una nueva y avisar
    -- de nuevo. El area anterior se calcula igual, con la lectura que abrio
    -- la alerta.
    IF @dentro = 0
    BEGIN
      SELECT TOP 1 @alertaRecordId = DeviceRecordId
      FROM dbo.Alertas
      WHERE EquipoId = @equipoId AND Estado <> 'cerrada'
      ORDER BY FechaInicio DESC;

      IF @alertaRecordId IS NOT NULL
      BEGIN
        DECLARE @pBssids NVARCHAR(MAX), @pIp NVARCHAR(45), @pLat FLOAT, @pLon FLOAT;
        DECLARE @pLatR FLOAT, @pLonR FLOAT, @pLatI FLOAT, @pLonI FLOAT;
        SELECT @pBssids = Bssids, @pIp = Ip, @pLat = Latitud, @pLon = Longitud
        FROM dbo.DeviceRecords WHERE Id = @alertaRecordId;
        SELECT @pLatR = r.latitud, @pLonR = r.longitud
        FROM (${UBICACION_POR_ROUTERS_SQL('@pBssids')}) r;
        SELECT @pLatI = i.latitud, @pLonI = i.longitud
        FROM (${UBICACION_POR_IP_SQL('@pIp')}) i;
        SET @pLat = COALESCE(@pLatR, @pLatI, @pLat);
        SET @pLon = COALESCE(@pLonR, @pLonI, @pLon);
        IF @pLat IS NOT NULL AND @pLon IS NOT NULL
          SELECT TOP 1 @areaDetPrev = ad.Id
          FROM dbo.Areas ad
          WHERE ad.Poligono IS NOT NULL
            AND ad.Poligono.STContains(geography::Point(@pLat, @pLon, 4326)) = 1
          ORDER BY ad.Id;

        IF ISNULL(@areaDetId, -1) <> ISNULL(@areaDetPrev, -1)
          UPDATE dbo.Alertas
          SET Estado = 'cerrada', FechaCierre = @fecha
          WHERE EquipoId = @equipoId AND Estado <> 'cerrada';
      END
    END

    IF @dentro = 0 AND NOT EXISTS (
      SELECT 1 FROM dbo.Alertas WHERE EquipoId = @equipoId AND Estado <> 'cerrada'
    )
    BEGIN
      INSERT INTO dbo.Alertas (EquipoId, AreaId, DeviceRecordId, Estado, FechaInicio)
      VALUES (@equipoId, @areaId, @deviceRecordId, 'abierta', @fecha);
      SET @abierta = 1;
    END
    ELSE IF @dentro = 1
      UPDATE dbo.Alertas
      SET Estado = 'cerrada', FechaCierre = @fecha
      WHERE EquipoId = @equipoId AND Estado <> 'cerrada';

    -- Solo al abrir: datos para el aviso. Area detectada = la del poligono
    -- donde cae el punto estimado (NULL si no cae en ninguna area).
    IF @abierta = 1
      SELECT
        e.ComputerName AS computerName,
        p.Nombre AS nombre,
        p.Apellido AS apellido,
        a.Nombre AS areaAsignada,
        (SELECT Nombre FROM dbo.Areas WHERE Id = @areaDetId) AS areaDetectada
      FROM dbo.Equipos e
      LEFT JOIN dbo.Personal p ON p.Id = e.PersonalId
      LEFT JOIN dbo.Areas a ON a.Id = @areaId
      WHERE e.Id = @equipoId;
  `);

  const abierta = result.recordset && result.recordset[0];
  if (abierta) {
    notificarAlertaAbierta({ equipoId, fechaInicio: fecha, ...abierta }, config).catch((err) => {
      console.error('[telegram] error inesperado:', err.name);
    });
  }
}

// Las funciones que siguen trabajan juntas para el registro del equipo:
// faena -> area -> persona -> equipo. Si ya existe, se reusa; si no, se crea.
async function getOrCreateFaenaId(transaction, nombre) {
  const select = new sql.Request(transaction);
  select.input('nombre', sql.NVarChar, nombre);
  const existing = await select.query('SELECT Id FROM dbo.Faenas WHERE Nombre = @nombre');
  if (existing.recordset.length > 0) return existing.recordset[0].Id;

  const insert = new sql.Request(transaction);
  insert.input('nombre', sql.NVarChar, nombre);
  const created = await insert.query('INSERT INTO dbo.Faenas (Nombre) OUTPUT INSERTED.Id VALUES (@nombre)');
  return created.recordset[0].Id;
}

/**
 * El formulario deja elegir faena y area por separado, asi que el area se
 * busca por nombre en cualquier faena (si no, se crearia un duplicado sin
 * poligono). Solo si no existe en ninguna se crea dentro de la faena elegida.
 * Si hubiera dos areas con el mismo nombre, prefiere la de esa faena.
 */
async function getOrCreateAreaId(transaction, nombre, faenaId) {
  const select = new sql.Request(transaction);
  select.input('nombre', sql.NVarChar, nombre);
  select.input('faenaId', sql.Int, faenaId);
  const existing = await select.query(`
    SELECT TOP 1 Id FROM dbo.Areas
    WHERE Nombre = @nombre
    ORDER BY CASE WHEN FaenaId = @faenaId THEN 0 ELSE 1 END, Id
  `);
  if (existing.recordset.length > 0) return existing.recordset[0].Id;

  const insert = new sql.Request(transaction);
  insert.input('nombre', sql.NVarChar, nombre);
  insert.input('faenaId', sql.Int, faenaId);
  const created = await insert.query(
    'INSERT INTO dbo.Areas (Nombre, FaenaId) OUTPUT INSERTED.Id VALUES (@nombre, @faenaId)'
  );
  return created.recordset[0].Id;
}

/**
 * turno es el nombre de un registro de dbo.Turnos. Si viene undefined
 * (instaladores anteriores al desplegable de turnos) no se toca el TurnoId
 * que ya tenga la persona.
 */
async function upsertPersonal(transaction, { rut, nombre, apellido, areaId, faenaId, turno }) {
  const select = new sql.Request(transaction);
  select.input('rut', sql.NVarChar, rut);
  const existing = await select.query('SELECT Id FROM dbo.Personal WHERE Rut = @rut');

  if (existing.recordset.length > 0) {
    const personalId = existing.recordset[0].Id;
    const update = new sql.Request(transaction);
    update.input('id', sql.Int, personalId);
    update.input('nombre', sql.NVarChar, nombre);
    update.input('apellido', sql.NVarChar, apellido);
    update.input('areaId', sql.Int, areaId);
    update.input('faenaId', sql.Int, faenaId);
    update.input('turno', sql.NVarChar, turno ?? null);
    update.input('actualizarTurno', sql.Bit, turno !== undefined);
    await update.query(`
      UPDATE dbo.Personal SET Nombre = @nombre, Apellido = @apellido, AreaId = @areaId, FaenaId = @faenaId,
        TurnoId = CASE WHEN @actualizarTurno = 1
          THEN (SELECT Id FROM dbo.Turnos WHERE Nombre = @turno)
          ELSE TurnoId END
      WHERE Id = @id
    `);
    return personalId;
  }

  const insert = new sql.Request(transaction);
  insert.input('rut', sql.NVarChar, rut);
  insert.input('nombre', sql.NVarChar, nombre);
  insert.input('apellido', sql.NVarChar, apellido);
  insert.input('areaId', sql.Int, areaId);
  insert.input('faenaId', sql.Int, faenaId);
  insert.input('turno', sql.NVarChar, turno ?? null);
  const created = await insert.query(`
    INSERT INTO dbo.Personal (Rut, Nombre, Apellido, AreaId, FaenaId, TurnoId)
    OUTPUT INSERTED.Id
    VALUES (@rut, @nombre, @apellido, @areaId, @faenaId, (SELECT Id FROM dbo.Turnos WHERE Nombre = @turno))
  `);
  return created.recordset[0].Id;
}

async function upsertEquipo(transaction, { computerName, codigoActivo, personalId }) {
  const select = new sql.Request(transaction);
  select.input('computerName', sql.NVarChar, computerName);
  const existing = await select.query('SELECT Id FROM dbo.Equipos WHERE ComputerName = @computerName');

  if (existing.recordset.length > 0) {
    const equipoId = existing.recordset[0].Id;
    const update = new sql.Request(transaction);
    update.input('id', sql.Int, equipoId);
    update.input('codigoActivo', sql.NVarChar, codigoActivo);
    update.input('personalId', sql.Int, personalId);
    await update.query('UPDATE dbo.Equipos SET CodigoActivo = @codigoActivo, PersonalId = @personalId WHERE Id = @id');
    return equipoId;
  }

  const insert = new sql.Request(transaction);
  insert.input('computerName', sql.NVarChar, computerName);
  insert.input('codigoActivo', sql.NVarChar, codigoActivo);
  insert.input('personalId', sql.Int, personalId);
  const created = await insert.query(`
    INSERT INTO dbo.Equipos (ComputerName, CodigoActivo, PersonalId)
    OUTPUT INSERTED.Id
    VALUES (@computerName, @codigoActivo, @personalId)
  `);
  return created.recordset[0].Id;
}

/**
 * Registro que manda el daemon una sola vez (no en cada tick): vincula el
 * equipo con la persona responsable, su area y su faena. Es upsert en cada
 * nivel (por nombre de faena/area, por rut de la persona, por ComputerName
 * del equipo) para que reintentar el mismo registro sea seguro.
 */
async function upsertEquipoRegistro(config, { computerName, codigoActivo, rut, nombre, apellido, faena, area, turno }) {
  const pool = await getPool(config);
  const transaction = new sql.Transaction(pool);
  await transaction.begin();

  try {
    // Los datos se registran una sola vez, al instalar. Despues solo el
    // admin los cambia desde el panel (o el usuario lo pide con una solicitud).
    const previo = new sql.Request(transaction);
    previo.input('computerName', sql.NVarChar, computerName);
    const registrado = await previo.query(
      'SELECT 1 FROM dbo.Equipos WHERE ComputerName = @computerName AND PersonalId IS NOT NULL'
    );
    if (registrado.recordset.length > 0) {
      const error = new Error('El equipo ya esta registrado');
      error.code = 'YA_REGISTRADO';
      throw error;
    }

    const faenaId = await getOrCreateFaenaId(transaction, faena);
    const areaId = await getOrCreateAreaId(transaction, area, faenaId);
    const personalId = await upsertPersonal(transaction, { rut, nombre, apellido, areaId, faenaId, turno });
    await upsertEquipo(transaction, { computerName, codigoActivo, personalId });
    await transaction.commit();
  } catch (err) {
    await transaction.rollback();
    throw err;
  }
}

// Las solicitudes que manda la app empiezan con este texto: asi se sabe de
// que equipo es cada una sin agregar columnas a la tabla del panel.
const prefijoSolicitud = (computerName) => `[App] Equipo ${computerName} ·`;

/**
 * Datos actuales del equipo y su responsable (los que ve el usuario en la
 * ventana de solicitud) y la fecha de su solicitud pendiente, si tiene una.
 * null si el equipo no existe.
 */
async function getDatosEquipo(config, computerName) {
  const pool = await getPool(config);
  const result = await pool.request()
    .input('computerName', sql.NVarChar, computerName)
    .input('prefijo', sql.NVarChar, prefijoSolicitud(computerName))
    .query(`
      SELECT
        e.CodigoActivo AS codigoActivo, p.Rut AS rut, p.Nombre AS nombre, p.Apellido AS apellido,
        p.Correo AS correo, a.Nombre AS area, f.Nombre AS faena, t.Nombre AS turno,
        (SELECT TOP 1 s.CreadoEn FROM dbo.DataSubjectRequests s
         WHERE LEFT(s.Detalle, LEN(@prefijo)) = @prefijo AND s.Estado IN ('pendiente', 'en_proceso')
         ORDER BY s.CreadoEn DESC) AS solicitudPendiente
      FROM dbo.Equipos e
      LEFT JOIN dbo.Personal p ON p.Id = e.PersonalId
      LEFT JOIN dbo.Areas a ON a.Id = p.AreaId
      LEFT JOIN dbo.Faenas f ON f.Id = p.FaenaId
      LEFT JOIN dbo.Turnos t ON t.Id = p.TurnoId
      WHERE e.ComputerName = @computerName
    `);
  return result.recordset[0] || null;
}

const NOMBRES_CAMBIO = { area: 'Área', turno: 'Turno', nombre: 'Nombre', apellido: 'Apellido' };

/**
 * Solicitud de cambio de datos desde la app: queda en la misma tabla que las
 * solicitudes del panel (tipo rectificacion), a nombre de la persona del
 * equipo. Un equipo no puede tener dos pendientes a la vez.
 */
async function crearSolicitudCambio(config, { computerName, correo, cambios, motivo }) {
  const actual = await getDatosEquipo(config, computerName);
  if (!actual || !actual.nombre) {
    const error = new Error('El equipo no esta registrado');
    error.code = 'SIN_REGISTRO';
    throw error;
  }
  if (actual.solicitudPendiente) {
    const error = new Error('El equipo ya tiene una solicitud pendiente');
    error.code = 'SOLICITUD_PENDIENTE';
    throw error;
  }

  const lineas = Object.entries(cambios).map(
    ([campo, valor]) => `${NOMBRES_CAMBIO[campo]}: ${actual[campo] || '(sin dato)'} → ${valor}`
  );
  const detalle = `${prefijoSolicitud(computerName)} ${lineas.join(' · ')} · Motivo: ${motivo}`;

  const pool = await getPool(config);
  await pool.request()
    .input('nombre', sql.NVarChar, `${actual.nombre} ${actual.apellido || ''}`.trim())
    .input('correo', sql.NVarChar, correo)
    .input('detalle', sql.NVarChar, detalle)
    .query(`
      INSERT INTO dbo.DataSubjectRequests (SolicitanteNombre, SolicitanteEmail, TipoSolicitud, Detalle)
      VALUES (@nombre, @correo, 'rectificacion', @detalle)
    `);
}

/**
 * Un renglon por Equipo, con su persona/area/faena (si ya se registro) y su
 * ultima ubicacion conocida (si ya mando algun DeviceRecords). Pensado para
 * alimentar tanto el mapa como una tabla de inventario en el panel web.
 */
async function getEquiposConUltimaUbicacion(config) {
  const pool = await getPool(config);
  const result = await pool.request().query(`
    SELECT
      e.Id AS equipoId,
      e.CodigoActivo AS codigoActivo,
      e.ComputerName AS computerName,
      p.Rut AS rut,
      p.Nombre AS personalNombre,
      p.Apellido AS personalApellido,
      a.Nombre AS area,
      f.Nombre AS faena,
      t.Nombre AS turno,
      -- Datos del turno como texto/minutos para no depender de la zona
      -- horaria con que el driver convierte DATE y TIME a Date de JS.
      CONVERT(CHAR(10), t.FechaInicioCiclo, 23) AS turnoFechaInicioCiclo,
      DATEDIFF(MINUTE, CAST('00:00' AS TIME), t.HoraInicio) AS turnoInicioMin,
      DATEDIFF(MINUTE, CAST('00:00' AS TIME), t.HoraFin) AS turnoFinMin,
      t.DiasTrabajo AS turnoDiasTrabajo,
      t.DiasDescanso AS turnoDiasDescanso,
      dr.Bssids AS bssids,
      dr.Ip AS ip,
      dr.ConnectionType AS connectionType,
      -- Ubicacion efectiva: la de los routers conocidos si la lectura ve
      -- alguno; si no, la del rango de IP de la faena; si no, la que mando
      -- el PC (Windows).
      COALESCE(rt.latitud, ri.latitud, dr.Latitud) AS latitud,
      COALESCE(rt.longitud, ri.longitud, dr.Longitud) AS longitud,
      CASE
        WHEN rt.latitud IS NOT NULL THEN 'routers'
        WHEN ri.latitud IS NOT NULL THEN 'ip'
        WHEN dr.Latitud IS NOT NULL THEN 'windows'
      END AS fuenteUbicacion,
      dr.PrecisionMetros AS precisionMetros,
      dr.RecordTimestamp AS recordTimestamp,
      dr.ReceivedAt AS receivedAt,
      -- Geocerca: 1 dentro, 0 fuera, NULL si no hay con que comparar (sin
      -- poligono en el area asignada o sin ubicacion en la ultima lectura).
      -- geography::Point recibe (latitud, longitud, SRID) en ese orden.
      CASE
        WHEN a.Poligono IS NULL OR COALESCE(rt.latitud, ri.latitud, dr.Latitud) IS NULL THEN NULL
        ELSE a.Poligono.STContains(geography::Point(
          COALESCE(rt.latitud, ri.latitud, dr.Latitud), COALESCE(rt.longitud, ri.longitud, dr.Longitud), 4326))
      END AS dentroDelArea
    FROM dbo.Equipos e
    OUTER APPLY (
      SELECT TOP 1
        dr2.Bssids, dr2.Ip, dr2.ConnectionType, dr2.Latitud, dr2.Longitud, dr2.PrecisionMetros,
        dr2.RecordTimestamp, dr2.ReceivedAt
      FROM dbo.DeviceRecords dr2
      WHERE dr2.EquipoId = e.Id
      ORDER BY dr2.ReceivedAt DESC
    ) dr
    OUTER APPLY (${UBICACION_POR_ROUTERS_SQL('dr.Bssids')}) rt
    OUTER APPLY (${UBICACION_POR_IP_SQL('dr.Ip')}) ri
    LEFT JOIN dbo.Personal p ON p.Id = e.PersonalId
    LEFT JOIN dbo.Areas a ON a.Id = p.AreaId
    LEFT JOIN dbo.Faenas f ON f.Id = p.FaenaId
    LEFT JOIN dbo.Turnos t ON t.Id = p.TurnoId
  `);

  // Con la consulta lista, se completa cada fila en JS: en que area dicen
  // estar sus routers, si hay alerta y si la persona esta en turno.
  const bssidToArea = await getBssidAreaMap(config);

  const ahora = new Date();

  return result.recordset.map(
    ({
      dentroDelArea,
      turnoFechaInicioCiclo,
      turnoInicioMin,
      turnoFinMin,
      turnoDiasTrabajo,
      turnoDiasDescanso,
      ...row
    }) => {
    const bssids = bssidsDeLectura(row.bssids);
    const match = bssids.map((b) => bssidToArea.get(b)).find(Boolean) || null;
    const areaDetectada = match ? match.area : null;

    // Mismo umbral que el panel usa para "sin señal": sin lectura en los
    // ultimos SIN_SENAL_MINUTOS no se evalua la geocerca (el panel ya lo
    // muestra aparte como sin señal).
    const minutosDesdeLectura = row.receivedAt ? (Date.now() - row.receivedAt.getTime()) / 60000 : NaN;
    const lecturaReciente = minutosDesdeLectura <= SIN_SENAL_MINUTOS;

    return {
      ...row,
      bssids,
      areaDetectada,
      // Geocerca real: alerta solo si hay lectura reciente y el punto cae
      // fuera del poligono del area asignada. Sin area, sin poligono o sin
      // lat/long (dentroDelArea NULL) no se puede decidir: sin alerta.
      alerta: lecturaReciente && dentroDelArea === false,
      // true/false si el custodio esta en turno ahora; null si no tiene turno
      // asignado. El panel lo usa para distinguir "fuera de turno" de "sin
      // señal".
      enTurno: row.turno
        ? estaEnTurno(
            {
              fechaInicioCiclo: turnoFechaInicioCiclo,
              inicioMin: turnoInicioMin,
              finMin: turnoFinMin,
              diasTrabajo: turnoDiasTrabajo,
              diasDescanso: turnoDiasDescanso,
            },
            ahora
          )
        : null,
    };
  });
}

const ZONA_HORARIA_FAENA = 'America/Santiago';

/**
 * Fecha (dias desde 1970-01-01) y minuto del dia de `fecha` en la hora local
 * de Chile. Los turnos estan definidos en hora local, no en la UTC del
 * servidor de Azure.
 */
function fechaLocalChile(fecha) {
  const partes = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: ZONA_HORARIA_FAENA,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(fecha)
      .map(({ type, value }) => [type, Number(value)])
  );
  return {
    dia: Date.UTC(partes.year, partes.month - 1, partes.day) / 86400000,
    minuto: partes.hour * 60 + partes.minute,
  };
}

/**
 * Si un turno (ej. 7x7 de 08:00 a 20:00) esta en horario en el instante
 * `fecha`. El ciclo dura diasTrabajo + diasDescanso dias contados desde
 * fechaInicioCiclo (primer dia de trabajo). Un turno nocturno (fin < inicio,
 * ej. 20:00 a 08:00) que empezo un dia de trabajo sigue en horario hasta la
 * mañana siguiente aunque ese dia ya sea de descanso.
 */
function estaEnTurno({ fechaInicioCiclo, inicioMin, finMin, diasTrabajo, diasDescanso }, fecha) {
  const { dia, minuto } = fechaLocalChile(fecha);
  const diaInicioCiclo = Date.parse(`${fechaInicioCiclo}T00:00:00Z`) / 86400000;
  const ciclo = diasTrabajo + diasDescanso;
  const esDiaDeTrabajo = (d) => (((d - diaInicioCiclo) % ciclo) + ciclo) % ciclo < diasTrabajo;

  if (inicioMin < finMin) {
    return esDiaDeTrabajo(dia) && minuto >= inicioMin && minuto < finMin;
  }
  if (minuto >= inicioMin) return esDiaDeTrabajo(dia);
  if (minuto < finMin) return esDiaDeTrabajo(dia - 1);
  return false;
}

/**
 * Mapa BSSID (minuscula) -> { area, latitud, longitud } de la fila de
 * BssidsArea que matchea ese BSSID. area usa STContains (poligono real del
 * Area contra la coordenada del router) cuando ambos datos ya se cargaron;
 * mientras no haya coordenadas reales, cae al mismo Area asignada a mano en
 * BssidsArea. latitud/longitud son siempre las del router (BssidsArea), no
 * las del poligono. No depende de PostGIS: geography es nativo de SQL Server.
 */
async function getBssidAreaMap(config) {
  const pool = await getPool(config);
  const result = await pool.request().query(`
    SELECT
      ba.Bssid AS bssid,
      COALESCE(porPoligono.Nombre, aAsignada.Nombre) AS area,
      ba.Latitud AS latitud,
      ba.Longitud AS longitud
    FROM dbo.BssidsArea ba
    JOIN dbo.Areas aAsignada ON aAsignada.Id = ba.AreaId
    OUTER APPLY (
      SELECT TOP 1 a2.Nombre
      FROM dbo.Areas a2
      WHERE a2.Poligono IS NOT NULL
        AND ba.Latitud IS NOT NULL
        AND ba.Longitud IS NOT NULL
        -- geography::Point espera (latitud, longitud, SRID) en ese orden.
        AND a2.Poligono.STContains(geography::Point(ba.Latitud, ba.Longitud, 4326)) = 1
    ) porPoligono
  `);

  return new Map(
    result.recordset.map((row) => [
      row.bssid.toLowerCase(),
      { area: row.area, latitud: row.latitud, longitud: row.longitud },
    ])
  );
}

/**
 * Areas existentes con el nombre de su faena, para precargar las opciones
 * del formulario de registro del daemon. Se consulta cada vez que se abre
 * el formulario, asi un area recien creada aparece de inmediato.
 */
async function getAreas(config) {
  const pool = await getPool(config);
  const result = await pool.request().query(`
    SELECT f.Nombre AS faena, a.Nombre AS area
    FROM dbo.Areas a
    JOIN dbo.Faenas f ON f.Id = a.FaenaId
    ORDER BY f.Nombre, a.Nombre
  `);
  return result.recordset;
}

/**
 * Turnos existentes (nombre y horario), para el desplegable del formulario
 * de registro del daemon. Se consulta cada vez que se abre el formulario.
 */
async function getTurnos(config) {
  const pool = await getPool(config);
  const result = await pool.request().query(`
    SELECT
      Nombre AS nombre,
      CONVERT(VARCHAR(5), HoraInicio, 108) AS horaInicio,
      CONVERT(VARCHAR(5), HoraFin, 108) AS horaFin
    FROM dbo.Turnos
    ORDER BY Nombre
  `);
  return result.recordset;
}

module.exports = {
  insertRecords, upsertEquipoRegistro, getDatosEquipo, crearSolicitudCambio,
  getEquiposConUltimaUbicacion, getAreas, getTurnos, pingDb,
};
