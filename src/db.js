import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { orgId, orgIdOpcional } from './contexto.js';

export const DATA_DIR = path.resolve(process.env.DATA_DIR || 'data');
export const DOWNLOADS_DIR = path.join(DATA_DIR, 'adjuntos');
fs.mkdirSync(DOWNLOADS_DIR, { recursive: true });

export const db = new DatabaseSync(path.join(DATA_DIR, 'app.db'));

/* ---------------------------------------------------------------------------------------------
   Esquema. LicitAI es multiempresa: cada cliente (organización) tiene sus licitaciones, documentos,
   búsquedas, ejecuciones y ajustes propios (columna org_id). El diccionario de frases de presupuesto
   y las credenciales de IA y de la app de Google son globales (del propietario del servicio).
   --------------------------------------------------------------------------------------------- */
db.exec(`
  PRAGMA journal_mode = WAL;

  CREATE TABLE IF NOT EXISTS organizaciones (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    nombre      TEXT NOT NULL,
    plan        TEXT DEFAULT 'pro',
    plan_estado TEXT DEFAULT 'prueba',   -- prueba | activa | vencida | cancelada | suspendida
    plan_vence  TEXT,
    rut         TEXT,
    email       TEXT,
    creada      TEXT DEFAULT (datetime('now','localtime'))
  );

  -- Ajustes globales (del servicio): credenciales de IA y de la app de Google, cuotas del proveedor
  CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT
  );
  -- Ajustes de cada empresa: palabras clave, pausas, Drive conectado, etc.
  CREATE TABLE IF NOT EXISTS org_settings (
    org_id INTEGER NOT NULL,
    key    TEXT NOT NULL,
    value  TEXT,
    PRIMARY KEY (org_id, key)
  );

  CREATE TABLE IF NOT EXISTS licitaciones (
    org_id            INTEGER NOT NULL DEFAULT 1,
    id                TEXT NOT NULL,
    nombre            TEXT,
    descripcion       TEXT,
    organismo         TEXT,
    monto             TEXT,
    estado            TEXT,
    tipo              TEXT,
    region            TEXT,
    fecha_publicacion TEXT,
    fecha_cierre      TEXT,
    dias_cierre       TEXT,
    responsable       TEXT,
    responsable_url   TEXT,
    url_ficha         TEXT,
    keywords          TEXT,
    detalle_json      TEXT,
    drive_folder_url  TEXT,
    proceso           TEXT DEFAULT 'pendiente',
    error             TEXT,
    favorita          INTEGER DEFAULT 0,
    created_at        TEXT DEFAULT (datetime('now','localtime')),
    updated_at        TEXT DEFAULT (datetime('now','localtime')),
    PRIMARY KEY (org_id, id)
  );

  CREATE TABLE IF NOT EXISTS documentos (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    org_id         INTEGER NOT NULL DEFAULT 1,
    licitacion_id  TEXT NOT NULL,
    nombre         TEXT NOT NULL,
    tipo           TEXT,
    descripcion    TEXT,
    tamano         TEXT,
    fecha_subida   TEXT,
    local_path     TEXT,
    drive_id       TEXT,
    drive_url      TEXT,
    error          TEXT,
    UNIQUE (org_id, licitacion_id, nombre)
  );

  -- Frases que indican el presupuesto en los documentos. Las aprende la IA o las agrega el usuario.
  -- Una frase eliminada queda "descartada" para que la IA no la vuelva a agregar. Compartidas por todas las empresas.
  CREATE TABLE IF NOT EXISTS diccionario_presupuesto (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    frase          TEXT NOT NULL UNIQUE,  -- normalizada: minúsculas, sin tildes, espacios simples
    texto          TEXT NOT NULL,         -- como se escribió
    origen         TEXT NOT NULL,         -- manual | claude | gemini
    licitacion_id  TEXT,
    cita           TEXT,
    usos           INTEGER DEFAULT 0,
    ultimo_uso     TEXT,
    descartada     INTEGER DEFAULT 0,
    created_at     TEXT DEFAULT (datetime('now','localtime'))
  );

  -- Historial de búsquedas por palabra clave (una pestaña por palabra). Se conserva aunque la palabra
  -- se quite de la configuración, hasta que el usuario la elimine.
  CREATE TABLE IF NOT EXISTS busquedas (
    org_id          INTEGER NOT NULL DEFAULT 1,
    keyword         TEXT NOT NULL,
    color           TEXT,
    creada          TEXT DEFAULT (datetime('now','localtime')),
    ultimo_proceso  TEXT,
    ultimo_total    INTEGER,
    PRIMARY KEY (org_id, keyword)
  );

  CREATE TABLE IF NOT EXISTS ejecuciones (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    org_id     INTEGER NOT NULL DEFAULT 1,
    inicio     TEXT DEFAULT (datetime('now','localtime')),
    fin        TEXT,
    estado     TEXT,
    resumen    TEXT,
    log        TEXT
  );

  -- Catálogo de Mercado Público alimentado por la API oficial (catalogo.js). Es común a todas las empresas:
  -- cada una ve en "licitaciones" solo las que calzan con sus palabras clave.
  CREATE TABLE IF NOT EXISTS mp_licitaciones (
    codigo             TEXT PRIMARY KEY,
    nombre             TEXT,
    descripcion        TEXT,
    estado_codigo      INTEGER,      -- 5 publicada, 6 cerrada, 7 desierta, 8 adjudicada, 18 revocada, 19 suspendida
    estado             TEXT,         -- nombre del estado tal como lo entrega la API
    organismo          TEXT,
    region             TEXT,
    tipo               TEXT,
    moneda             TEXT,
    monto_estimado     REAL,
    fecha_publicacion  TEXT,
    fecha_cierre       TEXT,
    fecha_adjudicacion TEXT,
    texto              TEXT,         -- nombre + descripción normalizados, para buscar palabras clave
    detalle_json       TEXT,         -- respuesta de la API, sin correos ni teléfonos
    adjudicacion_json  TEXT,         -- resumen del resultado: oferentes, acta y ganadores
    detalle_at         TEXT,         -- última vez que se pidió el detalle
    vista_at           TEXT,         -- última vez que apareció entre las publicadas
    creada             TEXT DEFAULT (datetime('now','localtime'))
  );
  -- Historial de seguimiento: cambios de estado y de fecha de cierre
  CREATE TABLE IF NOT EXISTS mp_eventos (
    id      INTEGER PRIMARY KEY AUTOINCREMENT,
    codigo  TEXT NOT NULL,
    fecha   TEXT DEFAULT (datetime('now','localtime')),
    tipo    TEXT NOT NULL,           -- estado | cierre
    antes   TEXT,
    despues TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_mp_eventos_codigo ON mp_eventos (codigo, id);

  -- Novedades por avisar a cada empresa por correo (avisos.js): licitación nueva, cambio de estado o de
  -- fecha de cierre, y cierre próximo de una favorita. "enviado" queda vacío hasta que sale el correo.
  CREATE TABLE IF NOT EXISTS avisos (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    org_id        INTEGER NOT NULL,
    licitacion_id TEXT NOT NULL,
    tipo          TEXT NOT NULL,     -- nueva | estado | cierre | por_cerrar
    detalle       TEXT NOT NULL DEFAULT '',
    creado        TEXT DEFAULT (datetime('now','localtime')),
    enviado       TEXT,
    UNIQUE (org_id, licitacion_id, tipo, detalle)
  );
`);

/* ---------- Migraciones ---------- */
const columnasDe = tabla => new Set(db.prepare(`PRAGMA table_info(${tabla})`).all().map(c => c.name));

// Columnas agregadas después de la primera versión
{
  const columnas = columnasDe('licitaciones');
  for (const [col, tipo] of [
    ['presupuesto_valor', 'REAL'], ['presupuesto_moneda', 'TEXT'], ['presupuesto_fuente', 'TEXT'],
    ['presupuesto_confianza', 'TEXT'], ['presupuesto_documento', 'TEXT'], ['presupuesto_cita', 'TEXT'],
    ['presupuesto_impuestos', 'TEXT'], ['presupuesto_nota', 'TEXT'], ['presupuesto_candidatos', 'TEXT'],
    // Papelera: fecha en que la licitación pasó a la papelera; "conservar" = restaurada por el usuario
    ['papelera_desde', 'TEXT'], ['conservar', 'INTEGER DEFAULT 0'],
    // Motivo de estar en la papelera: 'vencida' (automático) o 'manual' (el usuario la quitó del listado)
    ['papelera_motivo', 'TEXT'],
    // Seguimiento por la API: código numérico del estado, desde cuándo lo tiene y origen de la fila (api | bot)
    ['estado_codigo', 'INTEGER'], ['estado_desde', 'TEXT'], ['fuente', 'TEXT'],
    // Modalidad de compra: NULL o 'licitacion', o 'compra_agil'
    ['modalidad', 'TEXT'],
    // Último intento del bot de bajar sus adjuntos: el siguiente tramo parte por las que llevan más tiempo sin intentarse
    ['adjuntos_intento', 'TEXT'],
    // Cuántos adjuntos tiene publicados en Mercado Público (se sabe al abrir su ventana de adjuntos, o por la API en Compra Ágil)
    ['adjuntos_total', 'INTEGER'],
    // Por qué falló la última descarga automática con la extensión (NULL = no ha fallado): no se reintenta sola
    ['adjuntos_fallo', 'TEXT'],
  ]) {
    if (!columnas.has(col)) db.exec(`ALTER TABLE licitaciones ADD COLUMN ${col} ${tipo}`);
  }
  // Marcas puestas por error cuando la extensión no tenía clave: no eran fallas de la licitación
  db.exec("UPDATE licitaciones SET adjuntos_fallo = NULL WHERE adjuntos_fallo LIKE 'Conecta la extensión%'");
}

// Catálogo: columnas agregadas después de su primera versión
if (!columnasDe('mp_licitaciones').has('modalidad')) db.exec('ALTER TABLE mp_licitaciones ADD COLUMN modalidad TEXT');

/**
 * Paso a multiempresa: las tablas de la versión de una sola empresa se reconstruyen con org_id en la
 * clave (el id de una licitación de Mercado Público puede repetirse entre empresas) y todos los datos
 * existentes quedan en la empresa n.º 1. Se hace en una transacción.
 */
function reconstruir(tabla, crearSql) {
  const viejas = [...columnasDe(tabla)];
  db.exec(`ALTER TABLE ${tabla} RENAME TO ${tabla}_v1`);
  db.exec(crearSql);
  const nuevas = columnasDe(tabla);
  const cols = viejas.filter(c => nuevas.has(c));
  db.exec(`INSERT INTO ${tabla} (org_id, ${cols.join(', ')}) SELECT 1, ${cols.join(', ')} FROM ${tabla}_v1`);
  db.exec(`DROP TABLE ${tabla}_v1`);
}
if (!columnasDe('licitaciones').has('org_id')) {
  db.exec('PRAGMA foreign_keys = OFF');
  db.exec('BEGIN');
  try {
    // Licitaciones: misma definición actual (con las columnas agregadas) + org_id en la clave primaria
    const cols = db.prepare('PRAGMA table_info(licitaciones)').all();
    const defs = cols.map(c => `${c.name} ${c.type}${c.name === 'id' ? ' NOT NULL' : ''}${c.dflt_value != null ? ` DEFAULT (${c.dflt_value})` : ''}`);
    reconstruir('licitaciones', `CREATE TABLE licitaciones (org_id INTEGER NOT NULL DEFAULT 1, ${defs.join(', ')}, PRIMARY KEY (org_id, id))`);
    reconstruir('documentos', `CREATE TABLE documentos (
      id INTEGER PRIMARY KEY AUTOINCREMENT, org_id INTEGER NOT NULL DEFAULT 1, licitacion_id TEXT NOT NULL, nombre TEXT NOT NULL,
      tipo TEXT, descripcion TEXT, tamano TEXT, fecha_subida TEXT, local_path TEXT, drive_id TEXT, drive_url TEXT, error TEXT,
      UNIQUE (org_id, licitacion_id, nombre))`);
    if (!columnasDe('busquedas').has('org_id')) {
      reconstruir('busquedas', `CREATE TABLE busquedas (org_id INTEGER NOT NULL DEFAULT 1, keyword TEXT NOT NULL, color TEXT,
        creada TEXT DEFAULT (datetime('now','localtime')), ultimo_proceso TEXT, ultimo_total INTEGER, PRIMARY KEY (org_id, keyword))`);
    }
    if (!columnasDe('ejecuciones').has('org_id')) db.exec('ALTER TABLE ejecuciones ADD COLUMN org_id INTEGER NOT NULL DEFAULT 1');
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
}
db.exec('CREATE INDEX IF NOT EXISTS idx_documentos_lic ON documentos (org_id, licitacion_id)');

// Google Drive personal de cada usuario: su conexión y lo que LicitAI subió a su Drive (carpetas y archivos).
// `documentos.bajado_por` dice qué usuario bajó el archivo con la extensión: va al Drive de ese usuario.
if (!columnasDe('documentos').has('bajado_por')) db.exec('ALTER TABLE documentos ADD COLUMN bajado_por INTEGER');
db.exec(`
  CREATE TABLE IF NOT EXISTS drive_usuarios (
    usuario_id INTEGER PRIMARY KEY, org_id INTEGER NOT NULL, tokens TEXT, email TEXT, ruta TEXT,
    conectado TEXT DEFAULT (datetime('now','localtime'))
  );
  CREATE TABLE IF NOT EXISTS drive_carpetas (
    org_id INTEGER NOT NULL, usuario_id INTEGER NOT NULL, licitacion_id TEXT NOT NULL, carpeta_id TEXT NOT NULL, url TEXT,
    PRIMARY KEY (org_id, usuario_id, licitacion_id)
  );
  CREATE TABLE IF NOT EXISTS drive_archivos (
    org_id INTEGER NOT NULL, usuario_id INTEGER NOT NULL, licitacion_id TEXT NOT NULL, nombre TEXT NOT NULL, drive_id TEXT, url TEXT,
    PRIMARY KEY (org_id, usuario_id, licitacion_id, nombre)
  );
  CREATE INDEX IF NOT EXISTS idx_drive_carpetas_lic ON drive_carpetas (org_id, licitacion_id);
`);

// Rutas de adjuntos guardadas cuando la carpeta de datos estaba en otro lugar (p. ej. al mudar la app a un
// servidor o a Docker): se corrigen a la carpeta actual conservando lo que va después de ".../adjuntos/"
{
  const fuera = db.prepare("SELECT id, local_path FROM documentos WHERE local_path IS NOT NULL AND local_path NOT LIKE ? || '%'")
    .all(DOWNLOADS_DIR + path.sep);
  const corregir = db.prepare('UPDATE documentos SET local_path = ? WHERE id = ?');
  for (const d of fuera) {
    const partes = d.local_path.split(/[\\/]/);
    const i = partes.lastIndexOf('adjuntos');
    if (i >= 0) corregir.run(path.join(DOWNLOADS_DIR, ...partes.slice(i + 1)), d.id);
  }
  if (fuera.length) console.log(`Rutas de ${fuera.length} adjunto(s) actualizadas a ${DOWNLOADS_DIR}`);
}
db.exec('CREATE INDEX IF NOT EXISTS idx_ejecuciones_org ON ejecuciones (org_id, id)');

/* ---------- Ajustes: globales (del servicio) y por empresa ---------- */
const DEFAULTS = {
  keywords: '[]',
  maxPorKeyword: '20',
  reprocesar: 'false',
  autoBorrarVencidas: 'false',
  esperaMin: '1',
  esperaMax: '5',
  sigiloso: 'true',
  intervaloHoras: '0',
  intervaloMin: '0',          // tramo del bot de adjuntos de la empresa (0 = solo manual)
  adjuntosPorTramo: '8',      // licitaciones cuyos adjuntos baja el bot en cada tramo
  navegador: 'reducido',      // reducido | completo: qué navegador usa el bot para los adjuntos
  perfilNavegador: 'false',   // el bot conserva sus cookies entre visitas (perfil persistente)
  adjuntosSolo: 'ninguna',    // ninguna | contar | todas | favoritas: qué hace el bot con los adjuntos ('contar' = solo anota cuántos hay). Por defecto ninguna:
                              // los adjuntos se bajan con la extensión de navegador, desde el equipo del usuario
  excluir: '[]',              // palabras o frases que descartan una licitación
  regiones: '[]',             // claves de región (vacío = todo el país)
  tipos: '[]',                // tamaños de licitación: L1, LE, LP, LQ, LR, otros (vacío = todos)
  modalidades: '',            // ambas | licitacion | compra_agil: qué se busca (vacío = ambas)
  avisosCorreo: 'diario',     // no | diario | cada: avisos de novedades por correo
  avisosHora: '09:00',        // hora del resumen diario
  apiIntervaloMin: '30',      // cada cuánto se sincroniza con la API de Mercado Público (servicio)
  apiDetallesPorTramo: '300', // detalles de licitaciones nuevas que se piden por sincronización
  chilecompraTicket: '',
  driveClientId: '',
  driveClientSecret: '',
  driveRedirectUri: '',
  iaProveedor: 'claude',
  anthropicApiKey: '',
  iaModelo: 'claude-opus-5-5',
  geminiApiKey: '',
  geminiModelo: 'gemini-3.8-flash',
};
// Lo que pertenece a cada empresa; el resto es global
export const AJUSTES_EMPRESA = new Set(['keywords', 'maxPorKeyword', 'reprocesar', 'autoBorrarVencidas', 'esperaMin', 'esperaMax',
  'sigiloso', 'intervaloHoras', 'intervaloMin', 'adjuntosPorTramo', 'adjuntosSolo', 'ultimaAuto', 'navegador', 'perfilNavegador', 'adjuntosRechazo',
  'excluir', 'regiones', 'tipos', 'compraAgil', 'modalidades', 'avisosCorreo', 'avisosHora', 'avisosUltimo', 'horarioBot']);

// Primera empresa: la instalación existente (sus ajustes de empresa pasan desde la tabla global)
if (!db.prepare('SELECT 1 FROM organizaciones LIMIT 1').get()) {
  const g = Object.fromEntries(db.prepare('SELECT key, value FROM settings').all().map(r => [r.key, r.value]));
  db.prepare("INSERT INTO organizaciones (id, nombre, plan, plan_estado) VALUES (1, ?, ?, ?)")
    .run(process.env.EMPRESA_NOMBRE || 'Mi empresa', g.plan || 'empresa', g.planEstado || 'activa');
  for (const k of AJUSTES_EMPRESA) {
    if (g[k] != null) db.prepare('INSERT OR IGNORE INTO org_settings (org_id, key, value) VALUES (1, ?, ?)').run(k, g[k]);
  }
  db.prepare(`DELETE FROM settings WHERE key IN (${[...AJUSTES_EMPRESA, 'plan', 'planEstado', 'planVence'].map(() => '?').join(', ')})`)
    .run(...AJUSTES_EMPRESA, 'plan', 'planEstado', 'planVence');
}

// El intervalo en horas de versiones anteriores pasa a minutos (tramos)
db.exec(`INSERT OR IGNORE INTO org_settings (org_id, key, value)
  SELECT org_id, 'intervaloMin', CAST(CAST(value AS REAL) * 60 AS INTEGER) FROM org_settings WHERE key = 'intervaloHoras' AND CAST(value AS REAL) > 0`);

/** Ajustes efectivos: valores por defecto + globales + los de la empresa en curso (si hay). */
export function getSettings() {
  const s = { ...DEFAULTS };
  for (const r of db.prepare('SELECT key, value FROM settings').all()) s[r.key] = r.value;
  const org = orgIdOpcional();
  if (org) for (const r of db.prepare('SELECT key, value FROM org_settings WHERE org_id = ?').all(org)) s[r.key] = r.value;
  return s;
}

export function setSetting(key, value) {
  const v = value == null ? '' : String(value);
  if (AJUSTES_EMPRESA.has(key)) {
    db.prepare('INSERT INTO org_settings (org_id, key, value) VALUES (?, ?, ?) ON CONFLICT(org_id, key) DO UPDATE SET value = excluded.value')
      .run(orgId(), key, v);
  } else {
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, v);
  }
}

export function getKeywords() {
  try { return JSON.parse(getSettings().keywords).filter(Boolean); } catch { return []; }
}

/* ---------- Empresas ---------- */
export const listOrganizaciones = () => db.prepare('SELECT * FROM organizaciones ORDER BY id').all();
export const getOrganizacion = (id = orgId()) => db.prepare('SELECT * FROM organizaciones WHERE id = ?').get(id);

/** Carpeta local de adjuntos de la empresa (la n.º 1 conserva la ubicación de la versión anterior). */
export function carpetaAdjuntos(id = orgId()) {
  const dir = id === 1 ? DOWNLOADS_DIR : path.join(DOWNLOADS_DIR, `org-${id}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/* ---------- Licitaciones ---------- */
export function upsertLicitacion(l) {
  const O = orgId();
  const prev = db.prepare('SELECT keywords FROM licitaciones WHERE org_id = ? AND id = ?').get(O, l.id);
  const kws = new Set(prev?.keywords ? prev.keywords.split('|') : []);
  if (l.keyword) kws.add(l.keyword);
  db.prepare(`
    INSERT INTO licitaciones (org_id, id, nombre, descripcion, organismo, monto, estado, fecha_publicacion, fecha_cierre, dias_cierre, url_ficha, keywords)
    VALUES (@org_id, @id, @nombre, @descripcion, @organismo, @monto, @estado, @fecha_publicacion, @fecha_cierre, @dias_cierre, @url_ficha, @keywords)
    ON CONFLICT(org_id, id) DO UPDATE SET
      nombre = excluded.nombre, descripcion = excluded.descripcion, organismo = excluded.organismo,
      monto = excluded.monto, estado = excluded.estado, fecha_publicacion = excluded.fecha_publicacion,
      fecha_cierre = COALESCE(licitaciones.fecha_cierre, excluded.fecha_cierre),
      dias_cierre = excluded.dias_cierre, url_ficha = excluded.url_ficha, keywords = excluded.keywords,
      updated_at = datetime('now','localtime')
  `).run({
    org_id: O, id: l.id, nombre: l.nombre, descripcion: l.descripcion, organismo: l.organismo, monto: l.monto,
    estado: l.estado, fecha_publicacion: l.fecha_publicacion, fecha_cierre: l.fecha_cierre,
    dias_cierre: l.dias_cierre, url_ficha: l.url_ficha, keywords: [...kws].join('|'),
  });
}

export function updateFicha(id, f) {
  db.prepare(`
    UPDATE licitaciones SET
      responsable = @responsable, responsable_url = @responsable_url, fecha_cierre = COALESCE(@fecha_cierre, fecha_cierre),
      dias_cierre = @dias_cierre, estado = COALESCE(@estado, estado), tipo = @tipo, region = @region,
      detalle_json = @detalle_json, updated_at = datetime('now','localtime')
    WHERE org_id = @org_id AND id = @id
  `).run({
    org_id: orgId(), id, responsable: f.responsable, responsable_url: f.responsable_url, fecha_cierre: f.fecha_cierre,
    dias_cierre: f.dias_cierre, estado: f.estado ?? null, tipo: f.tipo, region: f.region,
    detalle_json: JSON.stringify(f.detalle || {}),
  });
}

export function setProceso(id, proceso, error = null, driveFolderUrl) {
  db.prepare(`UPDATE licitaciones SET proceso = ?, error = ?, drive_folder_url = COALESCE(?, drive_folder_url),
              updated_at = datetime('now','localtime') WHERE org_id = ? AND id = ?`)
    .run(proceso, error, driveFolderUrl ?? null, orgId(), id);
}

/** Actualiza campos simples de una licitación de la empresa en curso. */
export function actualizarLicitacion(id, campos) {
  const claves = Object.keys(campos);
  if (!claves.length) return 0;
  return Number(db.prepare(`UPDATE licitaciones SET ${claves.map(k => `${k} = ?`).join(', ')} WHERE org_id = ? AND id = ?`)
    .run(...claves.map(k => campos[k]), orgId(), id).changes);
}

export function upsertDocumento(d) {
  db.prepare(`
    INSERT INTO documentos (org_id, licitacion_id, nombre, tipo, descripcion, tamano, fecha_subida, local_path, drive_id, drive_url, error)
    VALUES (@org_id, @licitacion_id, @nombre, @tipo, @descripcion, @tamano, @fecha_subida, @local_path, @drive_id, @drive_url, @error)
    ON CONFLICT(org_id, licitacion_id, nombre) DO UPDATE SET
      tipo = excluded.tipo, descripcion = excluded.descripcion, tamano = excluded.tamano,
      fecha_subida = excluded.fecha_subida,
      local_path = COALESCE(excluded.local_path, documentos.local_path),
      drive_id = COALESCE(excluded.drive_id, documentos.drive_id),
      drive_url = COALESCE(excluded.drive_url, documentos.drive_url),
      error = excluded.error
  `).run({
    org_id: orgId(), licitacion_id: d.licitacion_id, nombre: d.nombre, tipo: d.tipo ?? null, descripcion: d.descripcion ?? null,
    tamano: d.tamano ?? null, fecha_subida: d.fecha_subida ?? null, local_path: d.local_path ?? null,
    drive_id: d.drive_id ?? null, drive_url: d.drive_url ?? null, error: d.error ?? null,
  });
}

export function getDocumento(licitacionId, nombre) {
  return db.prepare('SELECT * FROM documentos WHERE org_id = ? AND licitacion_id = ? AND nombre = ?').get(orgId(), licitacionId, nombre);
}

/** Documento por su id, solo si es de la empresa en curso. */
export const getDocumentoPorId = id => db.prepare('SELECT * FROM documentos WHERE org_id = ? AND id = ?').get(orgId(), id);

/** Documento por su ruta local, solo si es de la empresa en curso (para servir adjuntos). */
export const getDocumentoPorRuta = ruta => db.prepare('SELECT * FROM documentos WHERE org_id = ? AND local_path = ?').get(orgId(), ruta);

/** Guarda el resultado del cálculo. Un valor ingresado a mano no se sobrescribe. */
export function setPresupuesto(id, { resultado, candidatos, nota }, { forzar = false } = {}) {
  const O = orgId();
  const actual = db.prepare('SELECT presupuesto_fuente FROM licitaciones WHERE org_id = ? AND id = ?').get(O, id);
  const r = resultado || {};
  if (actual?.presupuesto_fuente === 'manual' && !forzar) {
    db.prepare('UPDATE licitaciones SET presupuesto_candidatos = ?, presupuesto_nota = ? WHERE org_id = ? AND id = ?')
      .run(JSON.stringify(candidatos || []), nota, O, id);
    return;
  }
  db.prepare(`
    UPDATE licitaciones SET presupuesto_valor = ?, presupuesto_moneda = ?, presupuesto_fuente = ?,
      presupuesto_confianza = ?, presupuesto_documento = ?, presupuesto_cita = ?, presupuesto_impuestos = ?,
      presupuesto_nota = ?, presupuesto_candidatos = ?
    WHERE org_id = ? AND id = ?
  `).run(r.valor ?? null, r.moneda ?? null, r.fuente ?? null, r.confianza ?? null, r.documento ?? null,
    r.cita ?? null, r.impuestos ?? null, nota ?? null, JSON.stringify(candidatos || []), O, id);
}

export function getLicitacion(id) {
  const O = orgId();
  const l = db.prepare('SELECT * FROM licitaciones WHERE org_id = ? AND id = ?').get(O, id);
  if (!l) return null;
  return {
    ...l,
    detalle: l.detalle_json ? JSON.parse(l.detalle_json) : {},
    documentos: db.prepare('SELECT * FROM documentos WHERE org_id = ? AND licitacion_id = ? ORDER BY id').all(O, id),
  };
}

/** Ids de licitaciones de la empresa en curso que cumplen una condición SQL fija (sin datos del usuario). */
export const idsLicitaciones = (condicion = '1', ...params) =>
  db.prepare(`SELECT id FROM licitaciones WHERE org_id = ? AND (${condicion})`).all(orgId(), ...params).map(r => r.id);

export function listLicitaciones() {
  const O = orgId();
  const lics = db.prepare('SELECT * FROM licitaciones WHERE org_id = ? AND papelera_desde IS NULL ORDER BY fecha_publicacion DESC, created_at DESC').all(O);
  const docs = db.prepare('SELECT * FROM documentos WHERE org_id = ? ORDER BY id').all(O);
  const byLic = new Map();
  for (const d of docs) {
    if (!byLic.has(d.licitacion_id)) byLic.set(d.licitacion_id, []);
    byLic.get(d.licitacion_id).push(d);
  }
  return lics.map(l => ({
    ...l,
    keywords: l.keywords ? l.keywords.split('|') : [],
    detalle: l.detalle_json ? JSON.parse(l.detalle_json) : {},
    detalle_json: undefined,
    presupuesto_candidatos: l.presupuesto_candidatos ? JSON.parse(l.presupuesto_candidatos) : [],
    documentos: byLic.get(l.id) || [],
  }));
}

/* ---------- Diccionario de frases de presupuesto (global) ---------- */

export const normalizarFrase = s => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '')
  .toLowerCase().replace(/[«»"“”'‘’]/g, '').replace(/\s+/g, ' ').replace(/^[\s.,:;-]+|[\s.,:;-]+$/g, '');

export function listDiccionario() {
  return db.prepare('SELECT * FROM diccionario_presupuesto WHERE descartada = 0 ORDER BY created_at DESC, id DESC').all();
}

/**
 * Agrega una frase. Devuelve 'agregada', 'existente' o 'descartada' (la IA no reactiva frases que el
 * usuario eliminó; el usuario sí puede volver a agregarlas a mano).
 */
export function agregarFrase({ texto, origen = 'manual', licitacion_id = null, cita = null }) {
  const frase = normalizarFrase(texto);
  if (!frase) throw new Error('La frase está vacía.');
  const previa = db.prepare('SELECT id, descartada FROM diccionario_presupuesto WHERE frase = ?').get(frase);
  if (previa && !previa.descartada) return { estado: 'existente', id: previa.id };
  if (previa && origen !== 'manual') return { estado: 'descartada', id: previa.id };
  if (previa) {
    db.prepare(`UPDATE diccionario_presupuesto SET descartada = 0, texto = ?, origen = ?, licitacion_id = ?, cita = ?,
      created_at = datetime('now','localtime') WHERE id = ?`).run(String(texto).trim(), origen, licitacion_id, cita, previa.id);
    return { estado: 'agregada', id: previa.id };
  }
  const { lastInsertRowid } = db.prepare('INSERT INTO diccionario_presupuesto (frase, texto, origen, licitacion_id, cita) VALUES (?, ?, ?, ?, ?)')
    .run(frase, String(texto).trim().replace(/\s+/g, ' '), origen, licitacion_id, cita);
  return { estado: 'agregada', id: Number(lastInsertRowid) };
}

export function eliminarFrase(id) {
  db.prepare('UPDATE diccionario_presupuesto SET descartada = 1 WHERE id = ?').run(id);
}

export function registrarUsoFrase(id) {
  db.prepare("UPDATE diccionario_presupuesto SET usos = usos + 1, ultimo_uso = datetime('now','localtime') WHERE id = ?").run(id);
}

/* ---------- Papelera ---------- */

// Vencida = ya pasó la fecha de cierre (si solo hay fecha, vence al final de ese día)
const VENCIDA = `fecha_cierre IS NOT NULL AND
  (CASE WHEN length(fecha_cierre) = 10 THEN fecha_cierre || 'T23:59:59' ELSE fecha_cierre END)
  < strftime('%Y-%m-%dT%H:%M:%S', 'now', 'localtime')`;

export function listPapelera() {
  return db.prepare(`
    SELECT l.id, l.nombre, l.organismo, l.fecha_cierre, l.favorita, l.papelera_desde, COALESCE(l.papelera_motivo, 'vencida') AS papelera_motivo,
      l.presupuesto_valor, l.presupuesto_moneda, (SELECT COUNT(*) FROM drive_carpetas c WHERE c.org_id = l.org_id AND c.licitacion_id = l.id) AS carpetas_drive,
      CAST(julianday(l.papelera_desde, '+' || ? || ' days') - julianday('now', 'localtime') + 0.999 AS INTEGER) AS dias_restantes,
      (SELECT COUNT(*) FROM documentos d WHERE d.org_id = l.org_id AND d.licitacion_id = l.id) AS documentos
    FROM licitaciones l WHERE l.org_id = ? AND papelera_desde IS NOT NULL ORDER BY l.papelera_desde DESC, l.fecha_cierre DESC
  `).all(PAPELERA_DIAS, orgId());
}

/** Borra licitaciones con sus documentos y la copia de los adjuntos en el servidor. Google Drive lo quita `eliminarConDrive` (drive.js). */
export function eliminarLicitaciones(ids) {
  const O = orgId();
  const base = carpetaAdjuntos(O);
  let n = 0;
  for (const id of ids) {
    const dirs = new Set(db.prepare('SELECT local_path FROM documentos WHERE org_id = ? AND licitacion_id = ? AND local_path IS NOT NULL').all(O, id)
      .map(d => path.dirname(d.local_path)));
    for (const dir of dirs) {
      // Solo carpetas dentro de la carpeta de adjuntos de esta empresa
      if (path.relative(base, dir).startsWith('..') || path.resolve(dir) === path.resolve(base) || /^org-\d+$/.test(path.basename(dir))) continue;
      fs.rmSync(dir, { recursive: true, force: true });
    }
    db.prepare('DELETE FROM documentos WHERE org_id = ? AND licitacion_id = ?').run(O, id);
    n += Number(db.prepare('DELETE FROM licitaciones WHERE org_id = ? AND id = ?').run(O, id).changes);
  }
  return n;
}

/** El usuario quita una licitación del listado: pasa a la papelera (no se borra). */
export function enviarAPapelera(id) {
  return Number(db.prepare(`UPDATE licitaciones SET papelera_desde = datetime('now','localtime'), papelera_motivo = 'manual'
    WHERE org_id = ? AND id = ? AND papelera_desde IS NULL`).run(orgId(), id).changes);
}

/** ¿Está en la papelera? (el bot omite estas licitaciones al buscar) */
export function estaEnPapelera(id) {
  return Boolean(db.prepare('SELECT 1 FROM licitaciones WHERE org_id = ? AND id = ? AND papelera_desde IS NOT NULL').get(orgId(), id));
}

/** Restaura desde la papelera; quedan marcadas para no volver a moverse solas. */
export function restaurarLicitaciones(ids) {
  const st = db.prepare('UPDATE licitaciones SET papelera_desde = NULL, papelera_motivo = NULL, conservar = 1 WHERE org_id = ? AND id = ?');
  const O = orgId();
  return ids.reduce((n, id) => n + Number(st.run(O, id).changes), 0);
}

/**
 * Mueve las vencidas de la empresa en curso a la papelera. Las favoritas no se mueven: quedan en el listado para
 * seguir su resultado (cerrada, adjudicada, desierta). El borrado lo hace `purgarPapelera` (drive.js), que también
 * quita las carpetas de Google Drive. Devuelve { movidas }.
 */
export function gestionarVencidas() {
  const movidas = Number(db.prepare(`UPDATE licitaciones SET papelera_desde = datetime('now','localtime'), papelera_motivo = 'vencida'
    WHERE org_id = ? AND papelera_desde IS NULL AND conservar = 0 AND favorita = 0 AND ${VENCIDA}`).run(orgId()).changes);
  return { movidas };
}

/** Días que una licitación espera en la papelera antes de eliminarse sola (de LicitAI y de Google Drive). */
export const PAPELERA_DIAS = 30;

/**
 * Licitaciones de la papelera que ya toca eliminar: las que cumplieron el plazo (las ★ no se eliminan solas) y las
 * que quedaron con la eliminación pendiente porque Google Drive falló en el intento anterior.
 */
export function papeleraPorEliminar() {
  return db.prepare(`SELECT id FROM licitaciones WHERE org_id = ? AND papelera_desde IS NOT NULL
    AND (papelera_motivo = 'eliminar' OR (favorita = 0 AND papelera_desde <= datetime('now', 'localtime', '-${PAPELERA_DIAS} days')))`).all(orgId()).map(r => r.id);
}

/** Deja licitaciones en la papelera con la eliminación pendiente (se reintenta sola), sin palabras clave. */
export function marcarEliminacionPendiente(ids) {
  const st = db.prepare(`UPDATE licitaciones SET papelera_desde = COALESCE(papelera_desde, datetime('now','localtime')), papelera_motivo = 'eliminar'
    WHERE org_id = ? AND id = ?`);
  for (const id of ids) st.run(orgId(), id);
}

/* ---------- Búsquedas (pestañas por palabra clave) ---------- */
export const COLORES_BUSQUEDA = ['#e5484d', '#3b82f6', '#22a06b', '#8b5cf6', '#f59e0b', '#0ea5a4', '#ec4899', '#64748b', '#f97316', '#6366f1'];
const conKeyword = "('|' || COALESCE(keywords, '') || '|') LIKE '%|' || ? || '|%'";

/** Crea las búsquedas que falten: las palabras configuradas y las que ya tienen licitaciones. */
export function sincronizarBusquedas() {
  const O = orgId();
  const existentes = new Set(db.prepare('SELECT keyword FROM busquedas WHERE org_id = ?').all(O).map(r => r.keyword));
  const enLics = db.prepare('SELECT keywords FROM licitaciones WHERE org_id = ? AND keywords IS NOT NULL').all(O)
    .flatMap(r => r.keywords.split('|')).filter(Boolean);
  const nuevas = [...new Set([...getKeywords(), ...enLics])].filter(k => !existentes.has(k));
  let n = existentes.size;
  for (const kw of nuevas) {
    const ultimo = db.prepare(`SELECT MAX(updated_at) AS u, COUNT(*) AS c FROM licitaciones WHERE org_id = ? AND ${conKeyword}`).get(O, kw);
    db.prepare('INSERT INTO busquedas (org_id, keyword, color, ultimo_proceso, ultimo_total) VALUES (?, ?, ?, ?, ?)')
      .run(O, kw, COLORES_BUSQUEDA[n++ % COLORES_BUSQUEDA.length], ultimo.u || null, ultimo.u ? ultimo.c : null);
  }
}

/** Registra que el bot procesó la palabra ahora, con la cantidad de licitaciones encontradas. */
export function registrarProcesoBusqueda(keyword, total) {
  sincronizarBusquedas();
  db.prepare("UPDATE busquedas SET ultimo_proceso = datetime('now','localtime'), ultimo_total = ? WHERE org_id = ? AND keyword = ?")
    .run(total, orgId(), keyword);
}

export function listBusquedas() {
  sincronizarBusquedas();
  const O = orgId();
  const activas = new Set(getKeywords());
  return db.prepare('SELECT * FROM busquedas WHERE org_id = ? ORDER BY creada, rowid').all(O).map(b => {
    const lics = db.prepare(`SELECT keywords, favorita, (SELECT COUNT(*) FROM drive_carpetas c WHERE c.org_id = l.org_id AND c.licitacion_id = l.id) AS carpetas_drive FROM licitaciones l WHERE org_id = ? AND ${conKeyword}`).all(O, b.keyword);
    const solo = lics.filter(l => l.keywords.split('|').filter(Boolean).length === 1);
    return { ...b, activa: activas.has(b.keyword), total: lics.length, exclusivas: solo.length,
      favoritasExclusivas: solo.filter(l => l.favorita).length, carpetasDrive: solo.filter(l => l.carpetas_drive).length };
  });
}

/**
 * Elimina la búsqueda: quita la palabra de la configuración y de cada licitación. Devuelve { quitadas, borrar }:
 * `borrar` son las licitaciones que solo pertenecían a esta búsqueda; quien llama las elimina con
 * `eliminarConDrive` (drive.js), que también quita sus carpetas de Google Drive.
 */
export function eliminarBusqueda(keyword) {
  const O = orgId();
  const lics = db.prepare(`SELECT id, keywords FROM licitaciones WHERE org_id = ? AND ${conKeyword}`).all(O, keyword);
  const borrar = [];
  let quitadas = 0;
  for (const l of lics) {
    const resto = l.keywords.split('|').filter(k => k && k !== keyword);
    db.prepare('UPDATE licitaciones SET keywords = ? WHERE org_id = ? AND id = ?').run(resto.join('|'), O, l.id);
    if (resto.length) quitadas++; else borrar.push(l.id);
  }
  setSetting('keywords', JSON.stringify(getKeywords().filter(k => k !== keyword)));
  db.prepare('DELETE FROM busquedas WHERE org_id = ? AND keyword = ?').run(O, keyword);
  return { quitadas, borrar };
}

/* ---------- Ejecuciones del bot ---------- */
export const crearEjecucion = () => Number(db.prepare("INSERT INTO ejecuciones (org_id, estado) VALUES (?, 'corriendo')").run(orgId()).lastInsertRowid);
export function cerrarEjecucion(id, estado, resumen, log) {
  db.prepare("UPDATE ejecuciones SET fin = datetime('now','localtime'), estado = ?, resumen = ?, log = ? WHERE id = ? AND org_id = ?")
    .run(estado, JSON.stringify(resumen), log, id, orgId());
}
export const listEjecuciones = () => db.prepare('SELECT id, inicio, fin, estado, resumen FROM ejecuciones WHERE org_id = ? ORDER BY id DESC').all(orgId());
export const logEjecucion = id => db.prepare('SELECT log FROM ejecuciones WHERE org_id = ? AND id = ?').get(orgId(), id)?.log || '';
