import fs from 'node:fs';
import path from 'node:path';
import { google } from 'googleapis';
import { getSettings, setSetting } from './db.js';
import { conOrg, orgIdOpcional } from './contexto.js';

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

/** Envía carpetas de Drive a la papelera de Drive (con todo su contenido). Devuelve { enviadas, errores }. */
export async function enviarCarpetasAPapelera(urls) {
  const drive = driveApi();
  const r = { enviadas: 0, errores: [] };
  if (!drive) return r;
  for (const url of urls) {
    const id = String(url).match(/\/folders\/([\w-]+)/)?.[1];
    if (!id) continue;
    try { await drive.files.update({ fileId: id, requestBody: { trashed: true } }); r.enviadas++; }
    catch (e) { r.errores.push(e.message); }
  }
  folderCache.clear();   // la caché podría apuntar a carpetas que ya están en la papelera
  return r;
}
