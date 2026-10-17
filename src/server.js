import path from 'node:path';
import express from 'express';
import Anthropic from '@anthropic-ai/sdk';
import { DOWNLOADS_DIR, db, getSettings, setSetting, getKeywords, listLicitaciones, setPresupuesto } from './db.js';
import { actualizarPresupuesto, configIA } from './presupuesto.js';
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

app.patch('/api/licitaciones/:id', wrap(async (req, res) => {
  const id = req.params.id;
  if ('favorita' in req.body) db.prepare('UPDATE licitaciones SET favorita = ? WHERE id = ?').run(req.body.favorita ? 1 : 0, id);
  if ('presupuesto' in req.body) {
    const p = req.body.presupuesto;
    if (p === null) {
      // Quitar la corrección manual y volver al cálculo automático
      db.prepare("UPDATE licitaciones SET presupuesto_fuente = NULL WHERE id = ? AND presupuesto_fuente = 'manual'").run(id);
      await actualizarPresupuesto(id);
    } else {
      const valor = Number(p.valor);
      if (!(valor > 0)) throw new Error('Monto inválido.');
      const prev = db.prepare('SELECT presupuesto_candidatos, presupuesto_nota FROM licitaciones WHERE id = ?').get(id);
      setPresupuesto(id, {
        resultado: {
          valor, moneda: p.moneda || 'CLP', fuente: 'manual', confianza: 'alta',
          documento: p.documento || null, cita: p.cita || 'Ingresado manualmente', impuestos: p.impuestos || null,
        },
        candidatos: prev?.presupuesto_candidatos ? JSON.parse(prev.presupuesto_candidatos) : [],
        nota: prev?.presupuesto_nota ?? null,
      }, { forzar: true });
    }
  }
  res.json({ ok: true });
}));

app.post('/api/licitaciones/:id/presupuesto', wrap(async (req, res) => {
  res.json(await actualizarPresupuesto(req.params.id));
}));

// Recalcular todos (en segundo plano: puede tardar con muchos PDF o con Claude)
const recalculo = { corriendo: false, hechos: 0, total: 0 };
app.get('/api/presupuestos', (req, res) => res.json(recalculo));
app.post('/api/presupuestos', wrap(async (req, res) => {
  if (recalculo.corriendo) throw new Error('Ya se están recalculando.');
  if (runState().corriendo) throw new Error('Espera a que termine el bot.');
  const ids = db.prepare('SELECT id FROM licitaciones').all().map(r => r.id);
  Object.assign(recalculo, { corriendo: true, hechos: 0, total: ids.length });
  res.json(recalculo);
  for (const id of ids) {
    await actualizarPresupuesto(id, console.log).catch(e => console.error(id, e.message));
    recalculo.hechos++;
  }
  recalculo.corriendo = false;
}));

app.post('/api/ia/probar', wrap(async (req, res) => {
  const ia = configIA();
  if (!ia) throw new Error('No hay API key configurada.');
  const client = new Anthropic({ apiKey: ia.apiKey, maxRetries: 0, timeout: 60_000 });
  try {
    await client.messages.create({
      model: ia.modelo, max_tokens: 200, output_config: { effort: 'low' },
      messages: [{ role: 'user', content: 'Responde solo: ok' }],
    });
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError) throw new Error('API key inválida.');
    if (e instanceof Anthropic.NotFoundError) throw new Error(`El modelo "${ia.modelo}" no existe o no está disponible para tu cuenta.`);
    if (e instanceof Anthropic.RateLimitError) throw new Error('Límite de uso alcanzado; intenta más tarde.');
    if (e instanceof Anthropic.APIError) throw new Error(`Error de la API (${e.status}): ${e.message}`);
    throw e;
  }
  res.json({ ok: true, modelo: ia.modelo });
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
    iaConfigurada: Boolean(configIA()),
    iaDesdeEntorno: !s.anthropicApiKey && Boolean(process.env.ANTHROPIC_API_KEY),
    iaModelo: s.iaModelo,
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
  if (b.anthropicApiKey) setSetting('anthropicApiKey', String(b.anthropicApiKey).trim());
  if (b.borrarAnthropicApiKey) setSetting('anthropicApiKey', '');
  if (b.iaModelo) setSetting('iaModelo', String(b.iaModelo).trim());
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
