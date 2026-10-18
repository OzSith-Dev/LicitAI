// API para el bot remoto (bot-remoto.js). Solo existe si la web tiene BOT_TOKEN; el bot se identifica con
// "Authorization: Bearer <BOT_TOKEN>". No usa sesiones de usuario: va antes del control de acceso.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { db } from './db.js';
import { armarFoto, aplicarCambios, rutaAdjunto } from './sincro.js';
import { BOT_REMOTO, tomarTrabajo, avanceRemoto, finRemoto, orgDeRemota } from './runner.js';

const hash = s => crypto.createHash('sha256').update(String(s)).digest();

function exigirToken(req, res, next) {
  const m = (req.headers.authorization || '').match(/^Bearer (.+)$/);
  if (!m || !crypto.timingSafeEqual(hash(m[1]), hash(process.env.BOT_TOKEN))) return res.status(401).json({ error: 'Token del bot inválido.' });
  next();
}

// Empresa de una ejecución: la que está en curso o, si la web ya la dio por interrumpida (se reinició
// o el bot tardó en responder), la registrada en la base, para no perder lo que el bot alcanzó a hacer.
function orgDeEjecucion(id) {
  return orgDeRemota(id) ?? db.prepare("SELECT org_id FROM ejecuciones WHERE id = ? AND estado IN ('corriendo', 'interrumpida')").get(id)?.org_id ?? null;
}

export function montarApiBot(app) {
  if (!BOT_REMOTO) return;
  const r = express.Router();
  r.use(exigirToken);
  const json = express.json({ limit: '200mb' });
  const err = (res, e) => { console.error('[bot remoto]', e.message); res.status(400).json({ error: e.message }); };

  // Siguiente ejecución en la cola, con la foto de los datos de su empresa (204 si no hay nada)
  r.post('/tomar', (req, res) => {
    try {
      const t = tomarTrabajo();
      if (!t) return res.status(204).end();
      res.json({ ...t, foto: armarFoto(t.org) });
    } catch (e) { err(res, e); }
  });

  // Avance: líneas nuevas del log y progreso. Responde si el usuario pidió detener.
  r.post('/avance', json, (req, res) => res.json(avanceRemoto(Number(req.body?.ejecucionId), req.body || {})));

  // Un adjunto que el bot ya tiene en la web (para calcular presupuestos o subirlo a Drive)
  r.get('/archivo', (req, res) => {
    const org = Number(req.query.org);
    const abs = org && rutaAdjunto(org, req.query.ruta);
    if (!abs || !fs.existsSync(abs)) return res.status(404).end();
    res.sendFile(abs);
  });

  // Un adjunto descargado por el bot: se guarda en la carpeta de la empresa (se escribe aparte y luego se renombra)
  r.put('/archivo', (req, res) => {
    const org = orgDeEjecucion(Number(req.query.ejecucionId));
    const abs = org && rutaAdjunto(org, req.query.ruta);
    if (!abs) return res.status(400).json({ error: 'Ruta o ejecución inválida.' });
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    const tmp = `${abs}.subiendo-${process.pid}`;
    const out = fs.createWriteStream(tmp);
    req.pipe(out);
    out.on('finish', () => { fs.renameSync(tmp, abs); res.json({ ok: true }); });
    out.on('error', e => { fs.rmSync(tmp, { force: true }); err(res, e); });
    req.on('aborted', () => { out.destroy(); fs.rmSync(tmp, { force: true }); });
  });

  // Fin: cambios en los datos, últimas líneas del log y resumen (o error)
  r.post('/resultado', json, (req, res) => {
    try {
      const b = req.body || {};
      const id = Number(b.ejecucionId);
      const org = orgDeEjecucion(id);
      if (!org) return res.status(404).json({ error: 'Ejecución desconocida.' });
      if (b.cambios) aplicarCambios(org, b.cambios);
      if (!finRemoto(id, b)) {
        // Ya no estaba en curso en esta web (se reinició o la dio por interrumpida): se guarda el log completo del bot
        db.prepare("UPDATE ejecuciones SET fin = COALESCE(fin, datetime('now','localtime')), resumen = ?, log = ? WHERE id = ? AND org_id = ?")
          .run(JSON.stringify(b.resumen || { error: b.error }), b.logCompleto || (b.lineas || []).join('\n'), id, org);
      }
      res.json({ ok: true });
    } catch (e) { err(res, e); }
  });

  app.use('/api/bot', r);
}
