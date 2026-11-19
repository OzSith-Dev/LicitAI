import fs from 'node:fs';
import path from 'node:path';
import { google } from 'googleapis';
import { db, getSettings, setSetting, eliminarLicitaciones, papeleraPorEliminar, marcarEliminacionPendiente } from './db.js';
import { conOrg, orgId, orgIdOpcional } from './contexto.js';

// drive.file: la app solo ve/crea los archivos y carpetas que ella misma crea.
const SCOPES = ['https://www.googleapis.com/auth/drive.file', 'https://www.googleapis.com/auth/userinfo.email'];
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const MIME = {
  '.pdf': 'application/pdf', '.zip': 'application/zip', '.rar': 'application/vnd.rar',
  '.doc': 'application/msword', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.txt': 'text/plain',
};

function oauthClient(s = getSettings()) {
  if (!s.driveClientId || !s.driveClientSecret) return null;
  const client = new google.auth.OAuth2(s.driveClientId, s.driveClientSecret, s.driveRedirectUri);
  if (s.driveTokens) client.setCredentials(JSON.parse(s.driveTokens));
  // Persistimos los tokens renovados para no perder el refresh_token (en la empresa dueña de la conexión).
  const org = orgIdOpcional();
  client.on('tokens', tokens => {
    if (!org) return;
    conOrg(org, () => {
      const prev = getSettings().driveTokens;
      const merged = { ...(prev ? JSON.parse(prev) : {}), ...tokens };
      setSetting('driveTokens', JSON.stringify(merged));
    });
  });
  return client;
}

export function driveStatus() {
  const s = getSettings();
  return {
    configurado: Boolean(s.driveClientId && s.driveClientSecret),
    conectado: Boolean(s.driveTokens),
    email: s.driveEmail || null,
    ruta: s.driveRuta,
    redirectUri: s.driveRedirectUri,
  };
}

export function getAuthUrl() {
  const client = oauthClient();
  if (!client) throw new Error('Configura primero Client ID y Client Secret de Google.');
  return client.generateAuthUrl({ access_type: 'offline', prompt: 'consent', scope: SCOPES });
}

export async function handleOAuthCallback(code) {
  const client = oauthClient();
  const { tokens } = await client.getToken(code);
  client.setCredentials(tokens);
  setSetting('driveTokens', JSON.stringify(tokens));
  try {
    const { data } = await google.oauth2({ version: 'v2', auth: client }).userinfo.get();
    setSetting('driveEmail', data.email || '');
  } catch { /* el email es solo informativo */ }
  folderCache.clear();
}

export function disconnect() {
  setSetting('driveTokens', '');
  setSetting('driveEmail', '');
  folderCache.clear();
}

function driveApi() {
  const s = getSettings();
  if (!s.driveTokens) return null;
  return google.drive({ version: 'v3', auth: oauthClient(s) });
}

export function driveEnabled() {
  return Boolean(getSettings().driveTokens);
}

const folderCache = new Map();
const q = str => str.replace(/\\/g, '\\\\').replace(/'/g, "\\'");

async function ensureFolder(drive, name, parentId) {
  const key = `${orgIdOpcional()}:${parentId || 'root'}/${name}`;   // cada empresa tiene su propio Drive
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

/** Crea (si no existe) RutaConfigurada/<subcarpeta> y devuelve { id, webViewLink }. */
export async function ensureLicitacionFolder(subcarpeta) {
  const drive = driveApi();
  if (!drive) return null;
  const parts = getSettings().driveRuta.split('/').map(p => p.trim()).filter(Boolean);
  let parent = null;
  for (const part of parts) parent = await ensureFolder(drive, part, parent?.id);
  return ensureFolder(drive, subcarpeta, parent?.id);
}

/** Sube un archivo a la carpeta; si ya existe uno con el mismo nombre lo reutiliza. */
export async function uploadFile(localPath, folderId) {
  const drive = driveApi();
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
 * Respaldo en el Google Drive de la empresa en curso: sube los adjuntos guardados en LicitAI que aún no están allá
 * (los que baja la extensión, o los de antes de conectar Drive) a la carpeta de su licitación y anota el enlace.
 * Con `licId`, solo esa licitación. Las de la papelera no se respaldan. Lo que falle queda sin enlace y se reintenta
 * en la próxima pasada (cada hora). Devuelve { subidos, fallidos, licitaciones }.
 */
export function respaldarEnDrive(licId = null) {
  const r = { subidos: 0, fallidos: 0, licitaciones: 0 };
  if (!driveEnabled()) return Promise.resolve(r);
  return enTurno(async () => {
    if (!driveEnabled()) return r;
    const O = orgId();
    const docs = db.prepare(`SELECT d.id, d.licitacion_id, d.nombre, d.local_path, l.nombre AS lic_nombre
      FROM documentos d JOIN licitaciones l ON l.org_id = d.org_id AND l.id = d.licitacion_id
      WHERE d.org_id = ? AND d.local_path IS NOT NULL AND d.drive_url IS NULL AND l.papelera_desde IS NULL
        AND (? IS NULL OR l.id = ?) ORDER BY d.licitacion_id, d.id`).all(O, licId, licId).filter(d => fs.existsSync(d.local_path));
    const anotar = db.prepare('UPDATE documentos SET drive_id = ?, drive_url = ? WHERE org_id = ? AND id = ?');
    const carpetaDe = db.prepare('UPDATE licitaciones SET drive_folder_url = ? WHERE org_id = ? AND id = ?');
    let seguidos = 0;
    for (const [id, lista] of Map.groupBy(docs, d => d.licitacion_id)) {
      try {
        const carpeta = await ensureLicitacionFolder(nombreCarpeta({ id, nombre: lista[0].lic_nombre }));
        carpetaDe.run(carpeta.webViewLink, O, id);
        for (const d of lista) {
          const f = await uploadFile(d.local_path, carpeta.id);
          anotar.run(f.id, f.webViewLink, O, d.id);
          r.subidos++; seguidos = 0;
        }
        r.licitaciones++;
      } catch (e) {
        r.fallidos++;
        console.error(`[drive] respaldo de ${id}: ${e.message}`);
        if (++seguidos >= 3) break;   // Drive no está respondiendo: se deja para la próxima pasada
      }
    }
    return r;
  });
}

/**
 * Elimina licitaciones de LicitAI junto con su carpeta de Google Drive, para no dejar archivos huérfanos. La carpeta
 * va a la papelera de Drive (Google la borra a los 30 días). Primero Drive y después LicitAI: si Drive falla con una
 * carpeta, esa licitación no se borra; queda en la papelera con la eliminación pendiente y `purgarPapelera` reintenta.
 * Devuelve { eliminadas, carpetasDrive, pendientes, sinDrive } (sinDrive: tenían carpeta pero Drive está desconectado).
 */
export function eliminarConDrive(ids) {
  return enTurno(() => eliminarConDriveAhora(ids));
}
async function eliminarConDriveAhora(ids) {
  const drive = driveApi();
  const r = { eliminadas: 0, carpetasDrive: 0, pendientes: 0, sinDrive: 0 };
  const listas = [], fallidas = [];
  const st = db.prepare('SELECT drive_folder_url FROM licitaciones WHERE org_id = ? AND id = ?');
  for (const id of ids) {
    const carpeta = String(st.get(orgId(), id)?.drive_folder_url || '').match(/\/folders\/([\w-]+)/)?.[1];
    if (!carpeta) { listas.push(id); continue; }
    if (!drive) { r.sinDrive++; listas.push(id); continue; }
    try {
      await drive.files.update({ fileId: carpeta, requestBody: { trashed: true } });
      r.carpetasDrive++; listas.push(id);
    } catch (e) {
      if (Number(e.code ?? e.status) === 404) listas.push(id);   // la carpeta ya no existe en Drive
      else { fallidas.push(id); console.error(`[drive] no se pudo eliminar la carpeta de ${id}: ${e.message}`); }
    }
  }
  if (r.carpetasDrive) folderCache.clear();   // la caché podría apuntar a carpetas que ya están en la papelera
  marcarEliminacionPendiente(fallidas);
  r.pendientes = fallidas.length;
  r.eliminadas = eliminarLicitaciones(listas);
  return r;
}

/** Vacía de la papelera de la empresa en curso lo que cumplió su plazo (y reintenta lo pendiente), con Drive. */
export async function purgarPapelera() {
  const ids = papeleraPorEliminar();
  return ids.length ? eliminarConDrive(ids) : { eliminadas: 0, carpetasDrive: 0, pendientes: 0, sinDrive: 0 };
}
