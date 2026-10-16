import path from 'node:path';
import express from 'express';
import { DOWNLOADS_DIR, db, getSettings, setSetting, getKeywords, listLicitaciones } from './db.js';
import { driveStatus, getAuthUrl, handleOAuthCallback, disconnect } from './drive.js';
import { runState, startRun, stopRun, scheduleRuns } from './runner.js';

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '127.0.0.1';
const app = express();
app.use(express.json());
app.use(express.static(path.resolve('public')));
// Copia local de los adjuntos (respaldo si Drive no está conectado)
app.use('/adjuntos', express.static(DOWNLOADS_DIR));

const wrap = fn => (req, res) => Promise.resolve(fn(req, res)).catch(e => res.status(400).json({ error: e.message }));

// --- Licitaciones ---
app.get('/api/licitaciones', (req, res) => {
  const lics = listLicitaciones().map(l => ({
    ...l,
    documentos: l.documentos.map(d => ({
      ...d,
      local_url: d.local_path ? '/adjuntos/' + path.relative(DOWNLOADS_DIR, d.local_path).split(path.sep).map(encodeURIComponent).join('/') : null,
      local_path: undefined,
    })),
  }));
  res.json(lics);
});

app.patch('/api/licitaciones/:id', wrap((req, res) => {
  if ('favorita' in req.body) db.prepare('UPDATE licitaciones SET favorita = ? WHERE id = ?').run(req.body.favorita ? 1 : 0, req.params.id);
  res.json({ ok: true });
}));

app.delete('/api/licitaciones/:id', wrap((req, res) => {
  db.prepare('DELETE FROM documentos WHERE licitacion_id = ?').run(req.params.id);
  db.prepare('DELETE FROM licitaciones WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
}));

// --- Configuración ---
app.get('/api/config', (req, res) => {
  const s = getSettings();
  res.json({
    keywords: getKeywords(),
    maxPorKeyword: Number(s.maxPorKeyword),
    reprocesar: s.reprocesar === 'true',
    intervaloHoras: Number(s.intervaloHoras),
    driveClientId: s.driveClientId,
    driveClientSecretSet: Boolean(s.driveClientSecret),
    driveRuta: s.driveRuta,
    drive: driveStatus(),
    redirectUriSugerida: `http://localhost:${PORT}/oauth2callback`,
  });
});

app.put('/api/config', wrap((req, res) => {
  const b = req.body;
  if (Array.isArray(b.keywords)) {
    const kws = [...new Set(b.keywords.map(k => String(k).trim()).filter(Boolean))];
    setSetting('keywords', JSON.stringify(kws));
  }
  if (b.maxPorKeyword != null) setSetting('maxPorKeyword', Math.min(200, Math.max(1, Number(b.maxPorKeyword) || 20)));
  if (b.reprocesar != null) setSetting('reprocesar', Boolean(b.reprocesar));
  if (b.intervaloHoras != null) { setSetting('intervaloHoras', Math.max(0, Number(b.intervaloHoras) || 0)); scheduleRuns(); }
  if (b.driveRuta != null) setSetting('driveRuta', String(b.driveRuta).trim() || 'MercadoPublico/Licitaciones');
  if (b.driveClientId != null) setSetting('driveClientId', String(b.driveClientId).trim());
  if (b.driveClientSecret) setSetting('driveClientSecret', String(b.driveClientSecret).trim());
  res.json({ ok: true });
}));

// --- Google Drive OAuth ---
app.get('/api/drive/auth-url', wrap((req, res) => {
  setSetting('driveRedirectUri', `${req.protocol}://${req.get('host')}/oauth2callback`);
  res.json({ url: getAuthUrl() });
}));

app.get('/oauth2callback', async (req, res) => {
  try {
    if (req.query.error) throw new Error(String(req.query.error));
    await handleOAuthCallback(String(req.query.code));
    res.redirect('/#config?drive=ok');
  } catch (e) {
    res.redirect('/#config?drive_error=' + encodeURIComponent(e.message));
  }
});

app.post('/api/drive/disconnect', (req, res) => { disconnect(); res.json({ ok: true }); });

// --- Ejecución del bot ---
app.get('/api/run', (req, res) => res.json(runState()));
app.post('/api/run', wrap((req, res) => {
  startRun('manual').catch(() => {});
  res.json(runState());
}));
app.post('/api/run/stop', (req, res) => { stopRun(); res.json(runState()); });
app.get('/api/ejecuciones', (req, res) => {
  res.json(db.prepare('SELECT id, inicio, fin, estado, resumen FROM ejecuciones ORDER BY id DESC LIMIT 30').all()
    .map(e => ({ ...e, resumen: e.resumen ? JSON.parse(e.resumen) : null })));
});
app.get('/api/ejecuciones/:id/log', (req, res) => {
  res.type('text/plain').send(db.prepare('SELECT log FROM ejecuciones WHERE id = ?').get(req.params.id)?.log || '');
});

// Ejecuciones que quedaron a medias si el servidor se cayó
db.prepare("UPDATE ejecuciones SET estado = 'interrumpida' WHERE estado = 'corriendo'").run();
db.prepare("UPDATE licitaciones SET proceso = 'pendiente' WHERE proceso = 'procesando'").run();

scheduleRuns();
app.listen(PORT, HOST, () => console.log(`Postulador Mercado Público en http://localhost:${PORT}`));
