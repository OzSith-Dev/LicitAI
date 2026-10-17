import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

export const DATA_DIR = path.resolve(process.env.DATA_DIR || 'data');
export const DOWNLOADS_DIR = path.join(DATA_DIR, 'adjuntos');
fs.mkdirSync(DOWNLOADS_DIR, { recursive: true });

export const db = new DatabaseSync(path.join(DATA_DIR, 'app.db'));
db.exec(`
  PRAGMA journal_mode = WAL;

  CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT
  );

  CREATE TABLE IF NOT EXISTS licitaciones (
    id                TEXT PRIMARY KEY,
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
    updated_at        TEXT DEFAULT (datetime('now','localtime'))
  );

  CREATE TABLE IF NOT EXISTS documentos (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    licitacion_id  TEXT NOT NULL REFERENCES licitaciones(id) ON DELETE CASCADE,
    nombre         TEXT NOT NULL,
    tipo           TEXT,
    descripcion    TEXT,
    tamano         TEXT,
    fecha_subida   TEXT,
    local_path     TEXT,
    drive_id       TEXT,
    drive_url      TEXT,
    error          TEXT,
    UNIQUE (licitacion_id, nombre)
  );

  CREATE TABLE IF NOT EXISTS ejecuciones (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    inicio     TEXT DEFAULT (datetime('now','localtime')),
    fin        TEXT,
    estado     TEXT,
    resumen    TEXT,
    log        TEXT
  );
`);

// Migraciones simples: columnas agregadas después de la primera versión
const columnas = new Set(db.prepare('PRAGMA table_info(licitaciones)').all().map(c => c.name));
for (const [col, tipo] of [
  ['presupuesto_valor', 'REAL'], ['presupuesto_moneda', 'TEXT'], ['presupuesto_fuente', 'TEXT'],
  ['presupuesto_confianza', 'TEXT'], ['presupuesto_documento', 'TEXT'], ['presupuesto_cita', 'TEXT'],
  ['presupuesto_impuestos', 'TEXT'], ['presupuesto_nota', 'TEXT'], ['presupuesto_candidatos', 'TEXT'],
]) {
  if (!columnas.has(col)) db.exec(`ALTER TABLE licitaciones ADD COLUMN ${col} ${tipo}`);
}

const DEFAULTS = {
  keywords: '[]',
  maxPorKeyword: '20',
  reprocesar: 'false',
  intervaloHoras: '0',
  driveClientId: '',
  driveClientSecret: '',
  driveRedirectUri: '',
  driveTokens: '',
  driveRuta: 'MercadoPublico/Licitaciones',
  driveEmail: '',
  iaProveedor: 'claude',
  anthropicApiKey: '',
  iaModelo: 'claude-opus-5-5',
  geminiApiKey: '',
  geminiModelo: 'gemini-3.8-flash',
};

export function getSettings() {
  const rows = db.prepare('SELECT key, value FROM settings').all();
  const s = { ...DEFAULTS };
  for (const r of rows) s[r.key] = r.value;
  return s;
}

export function setSetting(key, value) {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, value == null ? '' : String(value));
}

export function getKeywords() {
  try { return JSON.parse(getSettings().keywords).filter(Boolean); } catch { return []; }
}

export function upsertLicitacion(l) {
  const prev = db.prepare('SELECT keywords FROM licitaciones WHERE id = ?').get(l.id);
  const kws = new Set(prev?.keywords ? prev.keywords.split('|') : []);
  if (l.keyword) kws.add(l.keyword);
  db.prepare(`
    INSERT INTO licitaciones (id, nombre, descripcion, organismo, monto, estado, fecha_publicacion, fecha_cierre, dias_cierre, url_ficha, keywords)
    VALUES (@id, @nombre, @descripcion, @organismo, @monto, @estado, @fecha_publicacion, @fecha_cierre, @dias_cierre, @url_ficha, @keywords)
    ON CONFLICT(id) DO UPDATE SET
      nombre = excluded.nombre, descripcion = excluded.descripcion, organismo = excluded.organismo,
      monto = excluded.monto, estado = excluded.estado, fecha_publicacion = excluded.fecha_publicacion,
      fecha_cierre = COALESCE(licitaciones.fecha_cierre, excluded.fecha_cierre),
      dias_cierre = excluded.dias_cierre, url_ficha = excluded.url_ficha, keywords = excluded.keywords,
      updated_at = datetime('now','localtime')
  `).run({
    id: l.id, nombre: l.nombre, descripcion: l.descripcion, organismo: l.organismo, monto: l.monto,
    estado: l.estado, fecha_publicacion: l.fecha_publicacion, fecha_cierre: l.fecha_cierre,
    dias_cierre: l.dias_cierre, url_ficha: l.url_ficha, keywords: [...kws].join('|'),
  });
}

export function updateFicha(id, f) {
  db.prepare(`
    UPDATE licitaciones SET
      responsable = @responsable, responsable_url = @responsable_url, fecha_cierre = @fecha_cierre,
      dias_cierre = @dias_cierre, estado = COALESCE(@estado, estado), tipo = @tipo, region = @region,
      detalle_json = @detalle_json, updated_at = datetime('now','localtime')
    WHERE id = @id
  `).run({
    id, responsable: f.responsable, responsable_url: f.responsable_url, fecha_cierre: f.fecha_cierre,
    dias_cierre: f.dias_cierre, estado: f.estado ?? null, tipo: f.tipo, region: f.region,
    detalle_json: JSON.stringify(f.detalle || {}),
  });
}

export function setProceso(id, proceso, error = null, driveFolderUrl) {
  db.prepare(`UPDATE licitaciones SET proceso = ?, error = ?, drive_folder_url = COALESCE(?, drive_folder_url),
              updated_at = datetime('now','localtime') WHERE id = ?`)
    .run(proceso, error, driveFolderUrl ?? null, id);
}

export function upsertDocumento(d) {
  db.prepare(`
    INSERT INTO documentos (licitacion_id, nombre, tipo, descripcion, tamano, fecha_subida, local_path, drive_id, drive_url, error)
    VALUES (@licitacion_id, @nombre, @tipo, @descripcion, @tamano, @fecha_subida, @local_path, @drive_id, @drive_url, @error)
    ON CONFLICT(licitacion_id, nombre) DO UPDATE SET
      tipo = excluded.tipo, descripcion = excluded.descripcion, tamano = excluded.tamano,
      fecha_subida = excluded.fecha_subida,
      local_path = COALESCE(excluded.local_path, documentos.local_path),
      drive_id = COALESCE(excluded.drive_id, documentos.drive_id),
      drive_url = COALESCE(excluded.drive_url, documentos.drive_url),
      error = excluded.error
  `).run({
    licitacion_id: d.licitacion_id, nombre: d.nombre, tipo: d.tipo ?? null, descripcion: d.descripcion ?? null,
    tamano: d.tamano ?? null, fecha_subida: d.fecha_subida ?? null, local_path: d.local_path ?? null,
    drive_id: d.drive_id ?? null, drive_url: d.drive_url ?? null, error: d.error ?? null,
  });
}

export function getDocumento(licitacionId, nombre) {
  return db.prepare('SELECT * FROM documentos WHERE licitacion_id = ? AND nombre = ?').get(licitacionId, nombre);
}

/** Guarda el resultado del cálculo. Un valor ingresado a mano no se sobrescribe. */
export function setPresupuesto(id, { resultado, candidatos, nota }, { forzar = false } = {}) {
  const actual = db.prepare('SELECT presupuesto_fuente FROM licitaciones WHERE id = ?').get(id);
  const r = resultado || {};
  if (actual?.presupuesto_fuente === 'manual' && !forzar) {
    db.prepare('UPDATE licitaciones SET presupuesto_candidatos = ?, presupuesto_nota = ? WHERE id = ?')
      .run(JSON.stringify(candidatos || []), nota, id);
    return;
  }
  db.prepare(`
    UPDATE licitaciones SET presupuesto_valor = ?, presupuesto_moneda = ?, presupuesto_fuente = ?,
      presupuesto_confianza = ?, presupuesto_documento = ?, presupuesto_cita = ?, presupuesto_impuestos = ?,
      presupuesto_nota = ?, presupuesto_candidatos = ?
    WHERE id = ?
  `).run(r.valor ?? null, r.moneda ?? null, r.fuente ?? null, r.confianza ?? null, r.documento ?? null,
    r.cita ?? null, r.impuestos ?? null, nota ?? null, JSON.stringify(candidatos || []), id);
}

export function getLicitacion(id) {
  const l = db.prepare('SELECT * FROM licitaciones WHERE id = ?').get(id);
  if (!l) return null;
  return {
    ...l,
    detalle: l.detalle_json ? JSON.parse(l.detalle_json) : {},
    documentos: db.prepare('SELECT * FROM documentos WHERE licitacion_id = ? ORDER BY id').all(id),
  };
}

export function listLicitaciones() {
  const lics = db.prepare('SELECT * FROM licitaciones ORDER BY fecha_publicacion DESC, created_at DESC').all();
  const docs = db.prepare('SELECT * FROM documentos ORDER BY id').all();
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
