// API para la extensión de navegador de LicitAI. La extensión corre en el navegador del usuario: cuando él abre
// «Ver adjuntos» en Mercado Público, baja los archivos con su propia sesión y los envía aquí. No usa la sesión
// web de LicitAI sino una clave propia por usuario («Authorization: Bearer lai_…»), que se crea en Configuración,
// se muestra una sola vez y se guarda solo como huella (sha256). Va antes del control de acceso por sesión.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { db, carpetaAdjuntos, getLicitacion, upsertDocumento, setProceso, getOrganizacion, actualizarLicitacion } from './db.js';
import { conOrg } from './contexto.js';
import { actualizarPresupuesto } from './presupuesto.js';
import { APP_NOMBRE } from './marca.js';
import { driveStatus, respaldarEnDrive } from './drive.js';

db.exec(`CREATE TABLE IF NOT EXISTS extension_claves (
  usuario_id INTEGER PRIMARY KEY,
  huella     TEXT NOT NULL UNIQUE,
  creada     TEXT DEFAULT (datetime('now','localtime')),
  ultimo_uso TEXT
)`);

const huella = clave => crypto.createHash('sha256').update(String(clave)).digest('hex');
const safeName = s => String(s).replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 150);
const MAX_ARCHIVO = 60 * 1024 * 1024;

/** Crea (o reemplaza) la clave de la extensión de un usuario. Devuelve la clave: es la única vez que se ve. */
export function crearClaveExtension(usuarioId) {
  const clave = 'lai_' + crypto.randomBytes(24).toString('hex');
  db.prepare(`INSERT INTO extension_claves (usuario_id, huella) VALUES (?, ?)
    ON CONFLICT(usuario_id) DO UPDATE SET huella = excluded.huella, creada = datetime('now','localtime'), ultimo_uso = NULL`).run(usuarioId, huella(clave));
  return clave;
}
export const borrarClaveExtension = usuarioId => db.prepare('DELETE FROM extension_claves WHERE usuario_id = ?').run(usuarioId);
export const estadoClaveExtension = usuarioId => db.prepare('SELECT creada, ultimo_uso FROM extension_claves WHERE usuario_id = ?').get(usuarioId) || null;

function exigirClave(req, res, next) {
  const m = (req.headers.authorization || '').match(/^Bearer (lai_[0-9a-f]{48})$/);
  const u = m && db.prepare(`SELECT u.id, u.nombre, u.usuario, u.org_id, u.activo FROM extension_claves c JOIN usuarios u ON u.id = c.usuario_id WHERE c.huella = ?`).get(huella(m[1]));
  if (!u || !u.activo) return res.status(401).json({ error: 'Clave de la extensión inválida. Crea una nueva en LicitAI → Configuración → Extensión de navegador.' });
  const org = getOrganizacion(u.org_id);
  if (!org || ['suspendida', 'cancelada', 'vencida'].includes(org.plan_estado)) return res.status(403).json({ error: 'La suscripción de la empresa no está activa.' });
  db.prepare("UPDATE extension_claves SET ultimo_uso = datetime('now','localtime') WHERE usuario_id = ?").run(u.id);
  req.usuarioExt = u;
  req.empresaExt = org;
  conOrg(u.org_id, next);
}

export function montarApiExtension(app) {
  const r = express.Router();
  // La extensión llama desde su propio origen (chrome-extension://…): se le permite el acceso con su clave
  r.use((req, res, next) => {
    const origen = req.headers.origin || '';
    if (/^(chrome|moz|ms-browser)-extension:\/\//.test(origen)) {
      res.set({ 'Access-Control-Allow-Origin': origen, 'Access-Control-Allow-Headers': 'authorization, content-type', 'Access-Control-Allow-Methods': 'GET, PUT, POST, OPTIONS', Vary: 'Origin' });
    }
    if (req.method === 'OPTIONS') return res.status(204).end();
    next();
  });
  r.use(exigirClave);
  const err = (res, e, codigo = 400) => res.status(codigo).json({ error: e.message || String(e) });

  // Prueba de conexión: a quién pertenece la clave
  r.get('/yo', (req, res) => res.json({ app: APP_NOMBRE, usuario: req.usuarioExt.nombre || req.usuarioExt.usuario, empresa: req.empresaExt.nombre }));

  // ¿Está la licitación en el listado de la empresa? ¿Qué archivos ya tiene?
  r.get('/licitaciones/:id', (req, res) => {
    const l = getLicitacion(req.params.id);
    if (!l) return res.json({ enListado: false, documentos: [] });
    res.json({ enListado: true, nombre: l.nombre, enPapelera: Boolean(l.papelera_desde),
      documentos: l.documentos.filter(d => d.local_path && fs.existsSync(d.local_path)).map(d => d.nombre) });
  });

  // La extensión vio la lista de adjuntos: cuántos archivos tiene publicados la licitación
  r.post('/licitaciones/:id/total/:n', (req, res) => {
    const n = Number(req.params.n);
    if (!getLicitacion(req.params.id) || !Number.isInteger(n) || n < 0 || n > 500) return res.json({ ok: false });
    actualizarLicitacion(req.params.id, { adjuntos_total: n });
    res.json({ ok: true });
  });

  // Un adjunto: el contenido va en el cuerpo y sus datos (nombre, tipo, etc.) en la dirección
  r.put('/licitaciones/:id/adjuntos', express.raw({ type: () => true, limit: MAX_ARCHIVO }), (req, res) => {
    try {
      const l = getLicitacion(req.params.id);
      if (!l) return err(res, new Error('Esta licitación no está en tu listado de LicitAI. Agrégala con una palabra clave y vuelve a intentarlo.'), 404);
      const nombre = safeName(req.query.nombre || '');
      if (!nombre) throw new Error('Falta el nombre del archivo.');
      if (!Buffer.isBuffer(req.body) || !req.body.length) throw new Error('El archivo llegó vacío.');
      const dir = path.join(carpetaAdjuntos(), safeName(l.id));
      fs.mkdirSync(dir, { recursive: true });
      const archivo = path.join(dir, nombre);
      const tmp = `${archivo}.subiendo-${process.pid}`;
      fs.writeFileSync(tmp, req.body);
      fs.renameSync(tmp, archivo);
      const q = k => (req.query[k] ? String(req.query[k]).slice(0, 300) : null);
      upsertDocumento({ licitacion_id: l.id, nombre: String(req.query.nombre).slice(0, 300), tipo: q('tipo'), descripcion: q('descripcion'), tamano: q('tamano'), fecha_subida: q('fecha'), local_path: archivo, error: null });
      // Quién lo bajó: el archivo se traspasa al Google Drive personal de ese usuario (si lo tiene conectado)
      db.prepare('UPDATE documentos SET bajado_por = ? WHERE org_id = ? AND licitacion_id = ? AND nombre = ?').run(req.usuarioExt.id, req.usuarioExt.org_id, l.id, String(req.query.nombre).slice(0, 300));
      res.json({ ok: true, bytes: req.body.length });
    } catch (e) { err(res, e); }
  });

  // Terminó de enviar: la licitación queda con sus documentos listos, se recalcula el presupuesto con ellos y se
  // traspasan al Google Drive del usuario (si lo tiene conectado)
  r.post('/licitaciones/:id/listo', async (req, res) => {
    try {
      const l = getLicitacion(req.params.id);
      if (!l) return err(res, new Error('Esta licitación no está en tu listado de LicitAI.'), 404);
      const conArchivo = l.documentos.filter(d => d.local_path && fs.existsSync(d.local_path)).length;
      if (conArchivo && l.proceso !== 'no_aplica') setProceso(l.id, 'completo', null);
      if (conArchivo) actualizarLicitacion(l.id, { adjuntos_fallo: null });   // si faltó alguno, la página lo vuelve a anotar
      let presupuesto = null;
      // En Compra Ágil el presupuesto es el monto disponible que informa la API: los documentos no lo cambian
      if (l.modalidad !== 'compra_agil') try { const p = await actualizarPresupuesto(l.id); presupuesto = p?.resultado ? { valor: p.resultado.valor, moneda: p.resultado.moneda, fuente: p.resultado.fuente } : null; } catch { /* el presupuesto se puede recalcular después */ }
      // Traspaso al Google Drive personal de quien los bajó, sin hacer esperar a la extensión; si falla, se reintenta cada hora
      const respaldo = driveStatus(req.usuarioExt.id).conectado;
      if (respaldo) respaldarEnDrive({ usuarioId: req.usuarioExt.id, licId: l.id }).catch(e => console.error(`[drive] traspaso de ${l.id}: ${e.message}`));
      res.json({ ok: true, documentos: conArchivo, presupuesto, respaldoDrive: respaldo });
    } catch (e) { err(res, e); }
  });

  app.use('/api/extension', r);
}
