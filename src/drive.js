// Google Drive personal de cada usuario. Cada usuario conecta su propia cuenta de Google y recibe ahí una copia de los
// adjuntos que él mismo baja con la extensión. La app de Google (Client ID y Client Secret) es una sola, del servicio.
// Permiso drive.file: LicitAI solo ve y toca los archivos y carpetas que ella misma creó en ese Drive.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { google } from 'googleapis';
import { db, getSettings, eliminarLicitaciones, papeleraPorEliminar, marcarEliminacionPendiente } from './db.js';
import { conOrg, orgId } from './contexto.js';
import './auth.js';   // la tabla de usuarios debe existir antes del traspaso de más abajo

const SCOPES = ['https://www.googleapis.com/auth/drive.file', 'https://www.googleapis.com/auth/userinfo.email'];
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const RUTA = 'MercadoPublico/Licitaciones';
const MIME = {
  '.pdf': 'application/pdf', '.zip': 'application/zip', '.rar': 'application/vnd.rar',
  '.doc': 'application/msword', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.txt': 'text/plain',
};

// --- De la conexión única por empresa (versiones anteriores) a la del usuario que la hizo ---
// Pasa al usuario cuyo correo coincide con la cuenta de Google conectada o, si ninguno, al primer administrador.
// Lo ya subido (carpetas y archivos) queda anotado como suyo, para que eliminar una licitación lo siga quitando.
{
  const viejas = db.prepare("SELECT org_id, value FROM org_settings WHERE key = 'driveTokens' AND value <> ''").all();
  for (const { org_id: O, value: tokens } of viejas) {
    const aj = k => db.prepare('SELECT value FROM org_settings WHERE org_id = ? AND key = ?').get(O, k)?.value || '';
    const email = aj('driveEmail');
    const u = db.prepare('SELECT id FROM usuarios WHERE org_id = ? AND activo = 1 AND lower(email) = lower(?) LIMIT 1').get(O, email)
      || db.prepare("SELECT id FROM usuarios WHERE org_id = ? AND activo = 1 ORDER BY (rol = 'admin') DESC, id LIMIT 1").get(O);
    if (!u) continue;
    db.prepare('INSERT OR IGNORE INTO drive_usuarios (usuario_id, org_id, tokens, email, ruta) VALUES (?, ?, ?, ?, ?)').run(u.id, O, tokens, email, aj('driveRuta') || RUTA);
    db.prepare(`INSERT OR IGNORE INTO drive_archivos (org_id, usuario_id, licitacion_id, nombre, drive_id, url)
      SELECT org_id, ?, licitacion_id, nombre, drive_id, drive_url FROM documentos WHERE org_id = ? AND drive_url IS NOT NULL`).run(u.id, O);
    for (const l of db.prepare('SELECT id, drive_folder_url FROM licitaciones WHERE org_id = ? AND drive_folder_url IS NOT NULL').all(O)) {
      const carpeta = String(l.drive_folder_url).match(/\/folders\/([\w-]+)/)?.[1];
      if (carpeta) db.prepare('INSERT OR IGNORE INTO drive_carpetas (org_id, usuario_id, licitacion_id, carpeta_id, url) VALUES (?, ?, ?, ?, ?)').run(O, u.id, l.id, carpeta, l.drive_folder_url);
    }
    db.prepare('UPDATE documentos SET drive_id = NULL, drive_url = NULL WHERE org_id = ?').run(O);
    db.prepare('UPDATE licitaciones SET drive_folder_url = NULL WHERE org_id = ?').run(O);
    console.log(`[drive] org ${O}: la conexión de Google Drive de la empresa pasó al usuario ${u.id}`);
  }
  db.exec("DELETE FROM org_settings WHERE key IN ('driveTokens', 'driveEmail', 'driveRuta')");
  // Lo descargado antes de anotar quién lo bajó (una sola vez): si la empresa tiene un solo usuario, fue él
  if (!db.prepare("SELECT 1 FROM settings WHERE key = 'driveBajadoPor'").get()) db.exec(`INSERT INTO settings (key, value) VALUES ('driveBajadoPor', '1');
    UPDATE documentos SET bajado_por = (SELECT MIN(u.id) FROM usuarios u WHERE u.org_id = documentos.org_id AND u.activo = 1)
    WHERE bajado_por IS NULL AND local_path IS NOT NULL
      AND (SELECT COUNT(*) FROM usuarios u WHERE u.org_id = documentos.org_id AND u.activo = 1) = 1`);
}

const fila = usuarioId => db.prepare('SELECT * FROM drive_usuarios WHERE usuario_id = ? AND org_id = ?').get(usuarioId, orgId()) || null;
const conectado = usuarioId => Boolean(fila(usuarioId)?.tokens);

function oauthClient(usuarioId = null) {
  const s = getSettings();
  if (!s.driveClientId || !s.driveClientSecret) return null;
  const client = new google.auth.OAuth2(s.driveClientId, s.driveClientSecret, s.driveRedirectUri);
  const f = usuarioId && fila(usuarioId);
  if (f?.tokens) {
    client.setCredentials(JSON.parse(f.tokens));
    // Se guardan los tokens renovados para no perder el refresh_token
    client.on('tokens', tokens => {
      const prev = db.prepare('SELECT tokens FROM drive_usuarios WHERE usuario_id = ?').get(usuarioId)?.tokens;
      if (prev) db.prepare('UPDATE drive_usuarios SET tokens = ? WHERE usuario_id = ?').run(JSON.stringify({ ...JSON.parse(prev), ...tokens }), usuarioId);
    });
  }
  return client;
}

/** Estado del Drive de un usuario: { configurado (la app de Google del servicio), conectado, email, ruta }. */
export function driveStatus(usuarioId) {
  const s = getSettings(), f = fila(usuarioId);
  return { configurado: Boolean(s.driveClientId && s.driveClientSecret), conectado: Boolean(f?.tokens), email: f?.email || null, ruta: f?.ruta || RUTA };
}

/** Carpeta del Drive del usuario donde van sus licitaciones (se crea si no existe). */
export function setRutaDrive(usuarioId, ruta) {
  const r = String(ruta || '').split('/').map(p => p.trim()).filter(Boolean).join('/').slice(0, 200) || RUTA;
  db.prepare('INSERT INTO drive_usuarios (usuario_id, org_id, ruta) VALUES (?, ?, ?) ON CONFLICT(usuario_id) DO UPDATE SET ruta = excluded.ruta').run(usuarioId, orgId(), r);
  folderCache.clear();
}

// Cada autorización lleva un `state` firmado, atado al usuario que la pidió y con 30 minutos de vigencia: la respuesta
// de Google solo vale para esa misma sesión (nadie puede hacer que otro usuario conecte un Drive ajeno). Va firmado
// y no guardado en memoria para que un reinicio del servidor a mitad del trámite no lo invalide.
const firma = texto => crypto.createHmac('sha256', 'estado-drive:' + getSettings().driveClientSecret).update(texto).digest('hex');
export function getAuthUrl(usuarioId) {
  const client = oauthClient();
  if (!client) throw new Error('Google Drive aún no está habilitado en el servicio (falta el Client ID y el Client Secret).');
  const datos = `${usuarioId}.${Date.now() + 30 * 60 * 1000}`;
  return client.generateAuthUrl({ access_type: 'offline', prompt: 'consent', scope: SCOPES, state: `${datos}.${firma(datos)}` });
}

export async function handleOAuthCallback(code, state, usuarioId) {
  const [u, vence, f] = String(state || '').split('.');
  const esperada = Buffer.from(firma(`${u}.${vence}`)), recibida = Buffer.from(String(f || ''));
  const valida = esperada.length === recibida.length && crypto.timingSafeEqual(esperada, recibida);
  if (!valida || Number(vence) < Date.now() || Number(u) !== usuarioId) throw new Error('La autorización venció o no corresponde a tu sesión. Presiona «Conectar con Google» otra vez.');
  const client = oauthClient();
  const { tokens } = await client.getToken(code);
  client.setCredentials(tokens);
  let email = '';
  try { email = (await google.oauth2({ version: 'v2', auth: client }).userinfo.get()).data.email || ''; } catch { /* el correo es solo informativo */ }
  const O = orgId(), prev = fila(usuarioId);
  // Otra cuenta de Google: lo anotado apuntaba al Drive anterior; se olvida para volver a respaldar en el nuevo
  if (prev?.email && email && prev.email.toLowerCase() !== email.toLowerCase()) olvidarCopias(usuarioId);
  db.prepare(`INSERT INTO drive_usuarios (usuario_id, org_id, tokens, email, ruta) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(usuario_id) DO UPDATE SET tokens = excluded.tokens, email = excluded.email, conectado = datetime('now','localtime')`)
    .run(usuarioId, O, JSON.stringify(tokens), email, prev?.ruta || RUTA);
  folderCache.clear();
}

const olvidarCopias = usuarioId => {
  db.prepare('DELETE FROM drive_carpetas WHERE usuario_id = ?').run(usuarioId);
  db.prepare('DELETE FROM drive_archivos WHERE usuario_id = ?').run(usuarioId);
};

/** Desconecta el Drive del usuario. Lo que ya está en su Drive se queda ahí y sigue anotado (por si vuelve a conectar). */
export function disconnect(usuarioId) {
  db.prepare("UPDATE drive_usuarios SET tokens = '', email = '' WHERE usuario_id = ? AND org_id = ?").run(usuarioId, orgId());
  folderCache.clear();
}

/** Al eliminar un usuario: se olvida su conexión. Sus archivos quedan en su Drive personal, que es suyo. */
export function olvidarDriveDeUsuario(usuarioId) {
  db.prepare('DELETE FROM drive_usuarios WHERE usuario_id = ?').run(usuarioId);
  olvidarCopias(usuarioId);
}

function driveApi(usuarioId) {
  if (!conectado(usuarioId)) return null;
  const auth = oauthClient(usuarioId);
  return auth && google.drive({ version: 'v3', auth });
}

/** Enlaces del Drive de un usuario para el listado: { carpetas: Map(licitación → url), archivos: Map('licitación|nombre' → url) }. */
export function enlacesDrive(usuarioId) {
  const O = orgId();
  return {
    carpetas: new Map(db.prepare('SELECT licitacion_id, url FROM drive_carpetas WHERE org_id = ? AND usuario_id = ?').all(O, usuarioId).map(c => [c.licitacion_id, c.url])),
    archivos: new Map(db.prepare('SELECT licitacion_id, nombre, url FROM drive_archivos WHERE org_id = ? AND usuario_id = ?').all(O, usuarioId).map(a => [`${a.licitacion_id}|${a.nombre}`, a.url])),
  };
}

const folderCache = new Map();
const q = str => str.replace(/\\/g, '\\\\').replace(/'/g, "\\'");

async function ensureFolder(drive, usuarioId, name, parentId) {
  const key = `${usuarioId}:${parentId || 'root'}/${name}`;   // cada usuario tiene su propio Drive
  if (folderCache.has(key)) return folderCache.get(key);
  const { data } = await drive.files.list({
    q: `name = '${q(name)}' and mimeType = '${FOLDER_MIME}' and '${parentId || 'root'}' in parents and trashed = false`,
    fields: 'files(id, webViewLink)', spaces: 'drive',
  });
  let folder = data.files[0];
  if (!folder) {
    ({ data: folder } = await drive.files.create({
      requestBody: { name, mimeType: FOLDER_MIME, parents: parentId ? [parentId] : undefined },
      fields: 'id, webViewLink',
    }));
  }
  folderCache.set(key, folder);
  return folder;
}

/** Crea (si no existe) RutaDelUsuario/<subcarpeta> en su Drive y devuelve { id, webViewLink }. */
async function carpetaDeLicitacion(drive, usuarioId, subcarpeta) {
  let parent = null;
  for (const part of (fila(usuarioId)?.ruta || RUTA).split('/').filter(Boolean)) parent = await ensureFolder(drive, usuarioId, part, parent?.id);
  return ensureFolder(drive, usuarioId, subcarpeta, parent?.id);
}

/** Sube un archivo a la carpeta; si ya existe uno con el mismo nombre lo reutiliza. */
async function uploadFile(drive, localPath, folderId) {
  const name = path.basename(localPath);
  const { data: existing } = await drive.files.list({
    q: `name = '${q(name)}' and '${folderId}' in parents and trashed = false`,
    fields: 'files(id, webViewLink)',
  });
  if (existing.files[0]) return existing.files[0];
  const { data } = await drive.files.create({
    requestBody: { name, parents: [folderId] },
    media: { mimeType: MIME[path.extname(name).toLowerCase()] || 'application/octet-stream', body: fs.createReadStream(localPath) },
    fields: 'id, webViewLink',
  });
  return data;
}

// Una operación de Drive a la vez por empresa: así un respaldo y una eliminación no se cruzan (no queda una carpeta
// recién creada para una licitación que se acaba de borrar, ni dos carpetas con el mismo nombre).
const turnos = new Map();
function enTurno(fn) {
  const org = orgId();
  const sigue = (turnos.get(org) || Promise.resolve()).then(() => conOrg(org, fn));
  const cola = sigue.catch(() => {});
  turnos.set(org, cola);
  cola.then(() => { if (turnos.get(org) === cola) turnos.delete(org); });
  return sigue;
}

const nombreCarpeta = l => `${l.id} - ${l.nombre || ''}`.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 120);

/**
 * Traspaso al Drive personal: cada adjunto que un usuario bajó con la extensión (`documentos.bajado_por`) y que aún
 * no está en su Drive se sube a la carpeta de su licitación, y se anota el enlace. Sin argumentos, todos los usuarios
 * conectados de la empresa en curso; con `usuarioId` y/o `licId`, solo eso. Las licitaciones de la papelera no se
 * suben. Lo que falle queda sin anotar y se reintenta en la próxima pasada (al iniciar, cada hora y al conectar).
 * Devuelve { subidos, fallidos, licitaciones }.
 */
export function respaldarEnDrive({ usuarioId = null, licId = null } = {}) {
  return enTurno(async () => {
    const r = { subidos: 0, fallidos: 0, licitaciones: 0 };
    const O = orgId();
    const docs = db.prepare(`SELECT d.licitacion_id, d.nombre, d.local_path, d.bajado_por AS usuario, l.nombre AS lic_nombre
      FROM documentos d
      JOIN licitaciones l ON l.org_id = d.org_id AND l.id = d.licitacion_id
      JOIN drive_usuarios du ON du.usuario_id = d.bajado_por AND du.org_id = d.org_id AND du.tokens <> ''
      JOIN usuarios u ON u.id = du.usuario_id AND u.activo = 1
      WHERE d.org_id = ? AND d.local_path IS NOT NULL AND l.papelera_desde IS NULL
        AND (? IS NULL OR d.bajado_por = ?) AND (? IS NULL OR l.id = ?)
        AND NOT EXISTS (SELECT 1 FROM drive_archivos a WHERE a.org_id = d.org_id AND a.usuario_id = d.bajado_por AND a.licitacion_id = d.licitacion_id AND a.nombre = d.nombre)
      ORDER BY d.bajado_por, d.licitacion_id, d.id`).all(O, usuarioId, usuarioId, licId, licId).filter(d => fs.existsSync(d.local_path));
    const anotar = db.prepare('INSERT OR REPLACE INTO drive_archivos (org_id, usuario_id, licitacion_id, nombre, drive_id, url) VALUES (?, ?, ?, ?, ?, ?)');
    const anotarCarpeta = db.prepare('INSERT OR REPLACE INTO drive_carpetas (org_id, usuario_id, licitacion_id, carpeta_id, url) VALUES (?, ?, ?, ?, ?)');
    let seguidos = 0;
    for (const [, lista] of Map.groupBy(docs, d => `${d.usuario}|${d.licitacion_id}`)) {
      const { usuario, licitacion_id: id, lic_nombre } = lista[0];
      try {
        const drive = driveApi(usuario);
        if (!drive) continue;
        const carpeta = await carpetaDeLicitacion(drive, usuario, nombreCarpeta({ id, nombre: lic_nombre }));
        anotarCarpeta.run(O, usuario, id, carpeta.id, carpeta.webViewLink);
        for (const d of lista) {
          const f = await uploadFile(drive, d.local_path, carpeta.id);
          anotar.run(O, usuario, id, d.nombre, f.id, f.webViewLink);
          r.subidos++; seguidos = 0;
        }
        r.licitaciones++;
      } catch (e) {
        r.fallidos++;
        console.error(`[drive] traspaso de ${id} al Drive del usuario ${usuario}: ${e.message}`);
        if (++seguidos >= 3) break;   // Drive no está respondiendo: se deja para la próxima pasada
      }
    }
    return r;
  });
}

/**
 * Elimina licitaciones de LicitAI junto con sus carpetas en el Drive de cada usuario que las tenga, para no dejar
 * archivos huérfanos. La carpeta va a la papelera de ese Drive (Google la borra a los 30 días). Primero Drive y después
 * LicitAI: si Drive falla con una carpeta, esa licitación no se borra; queda en la papelera con la eliminación pendiente
 * y `purgarPapelera` reintenta. Devuelve { eliminadas, carpetasDrive, pendientes, sinDrive } (sinDrive: licitaciones
 * con una carpeta en el Drive de alguien que ya lo desconectó; esa carpeta no se puede quitar).
 */
export function eliminarConDrive(ids) {
  return enTurno(async () => {
    const O = orgId();
    const r = { eliminadas: 0, carpetasDrive: 0, pendientes: 0, sinDrive: 0 };
    const listas = [], fallidas = [];
    const carpetasDe = db.prepare('SELECT usuario_id, carpeta_id FROM drive_carpetas WHERE org_id = ? AND licitacion_id = ?');
    const quitar = db.prepare('DELETE FROM drive_carpetas WHERE org_id = ? AND usuario_id = ? AND licitacion_id = ?');
    const apis = new Map();
    for (const id of ids) {
      let fallo = false, sinDrive = false;
      for (const c of carpetasDe.all(O, id)) {
        if (!apis.has(c.usuario_id)) apis.set(c.usuario_id, driveApi(c.usuario_id));
        const drive = apis.get(c.usuario_id);
        if (!drive) { sinDrive = true; continue; }
        try {
          await drive.files.update({ fileId: c.carpeta_id, requestBody: { trashed: true } });
          r.carpetasDrive++; quitar.run(O, c.usuario_id, id);
        } catch (e) {
          if (Number(e.code ?? e.status) === 404) quitar.run(O, c.usuario_id, id);   // la carpeta ya no existe en ese Drive
          else { fallo = true; console.error(`[drive] no se pudo eliminar la carpeta de ${id} (usuario ${c.usuario_id}): ${e.message}`); }
        }
      }
      if (fallo) { fallidas.push(id); continue; }
      if (sinDrive) r.sinDrive++;
      listas.push(id);
    }
    if (r.carpetasDrive) folderCache.clear();   // la caché podría apuntar a carpetas que ya están en la papelera
    marcarEliminacionPendiente(fallidas);
    r.pendientes = fallidas.length;
    for (const id of listas) {
      db.prepare('DELETE FROM drive_carpetas WHERE org_id = ? AND licitacion_id = ?').run(O, id);
      db.prepare('DELETE FROM drive_archivos WHERE org_id = ? AND licitacion_id = ?').run(O, id);
    }
    r.eliminadas = eliminarLicitaciones(listas);
    return r;
  });
}

/** Vacía de la papelera de la empresa en curso lo que cumplió su plazo (y reintenta lo pendiente), con Drive. */
export async function purgarPapelera() {
  const ids = papeleraPorEliminar();
  return ids.length ? eliminarConDrive(ids) : { eliminadas: 0, carpetasDrive: 0, pendientes: 0, sinDrive: 0 };
}
