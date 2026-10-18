import path from 'node:path';
import { execFile } from 'node:child_process';
import express from 'express';
import {
  DOWNLOADS_DIR, db, getSettings, setSetting, getKeywords, listLicitaciones, setPresupuesto, getLicitacion, actualizarLicitacion,
  listDiccionario, agregarFrase, eliminarFrase, normalizarFrase, idsLicitaciones, getDocumentoPorId, getDocumentoPorRuta,
  listPapelera, eliminarLicitaciones, restaurarLicitaciones, gestionarVencidas, listOrganizaciones,
  listBusquedas, eliminarBusqueda, sincronizarBusquedas, enviarAPapelera, listEjecuciones, logEjecucion,
} from './db.js';
import { conOrg, orgId } from './contexto.js';
import { actualizarPresupuesto } from './presupuesto.js';
import { configIA, probarIA, cuotaIA } from './ia.js';
import { driveStatus, getAuthUrl, handleOAuthCallback, disconnect, enviarCarpetasAPapelera } from './drive.js';
import { abrirEnExplorador, precalentarExplorador } from './explorador.js';
import {
  hayUsuarios, crearUsuario, iniciarSesion, cambiarClave, usuarioDeSesion, ponerCookie, cerrarSesion, exigirSesion, soloAdmin,
  listUsuarios, actualizarUsuario, restablecerClave, eliminarUsuario, claveTemporal, contarUsuariosActivos, ROLES,
  soloPropietario, crearEmpresa, resumenEmpresas, actualizarEmpresa,
} from './auth.js';
import { PLANES, ESTADOS_PLAN, getPlan, setPlan, verificarLimite, usoPlan } from './planes.js';
import { runState, startRun, stopRun, scheduleRuns } from './runner.js';

function wrapAuth(fn) {
  return (req, res) => { try { fn(req, res); } catch (e) { res.status(400).json({ error: e.message }); } };
}

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '127.0.0.1';
const app = express();
app.use(express.json());

// --- Acceso (login) ---
app.get('/api/auth/estado', (req, res) => res.json({ configurado: hayUsuarios(), usuario: usuarioDeSesion(req) }));
app.post('/api/auth/registro', wrapAuth((req, res) => {
  // Solo se permite crear el primer usuario (administrador) desde la pantalla de acceso
  if (hayUsuarios()) throw new Error('El acceso ya está configurado.');
  crearUsuario(req.body || {});
  ponerCookie(res, iniciarSesion(req.body.usuario, req.body.clave, true));
  res.json({ ok: true });
}));
app.post('/api/auth/login', wrapAuth((req, res) => {
  ponerCookie(res, iniciarSesion(req.body?.usuario, req.body?.clave, Boolean(req.body?.recordar)));
  res.json({ ok: true });
}));
app.use(exigirSesion);
app.get('/login', (req, res) => res.sendFile(path.resolve('public/login.html')));
app.post('/api/auth/logout', (req, res) => { cerrarSesion(req, res); res.json({ ok: true }); });
app.get('/api/auth/yo', (req, res) => res.json(req.usuario));
app.post('/api/auth/clave', wrapAuth((req, res) => {
  cambiarClave(req.usuario.id, req.body?.actual, req.body?.nueva);
  res.json({ ok: true });
}));

// --- Administración de usuarios (solo administradores) ---
app.get('/api/usuarios', soloAdmin, (req, res) => res.json({ usuarios: listUsuarios(), roles: ROLES, yo: req.usuario.id }));
app.post('/api/usuarios', soloAdmin, wrapAuth((req, res) => {
  verificarLimite('usuarios', contarUsuariosActivos() + 1);
  const b = req.body || {};
  // Sin contraseña indicada se genera una temporal, que el usuario debe cambiar al ingresar
  const clave = b.clave || claveTemporal();
  const id = crearUsuario({ usuario: b.usuario, nombre: b.nombre, email: b.email, rol: b.rol, clave, debeCambiar: true });
  res.json({ id, claveTemporal: clave });
}));
app.patch('/api/usuarios/:id', soloAdmin, wrapAuth((req, res) => {
  const id = Number(req.params.id);
  if (req.body?.activo) {
    const u = listUsuarios().find(x => x.id === id);
    if (u && !u.activo) verificarLimite('usuarios', contarUsuariosActivos() + 1);
  }
  actualizarUsuario(id, req.body || {}, req.usuario);
  res.json({ ok: true });
}));
app.post('/api/usuarios/:id/restablecer', soloAdmin, wrapAuth((req, res) => res.json({ claveTemporal: restablecerClave(Number(req.params.id)) })));
app.delete('/api/usuarios/:id', soloAdmin, wrapAuth((req, res) => { eliminarUsuario(Number(req.params.id), req.usuario); res.json({ ok: true }); }));

// --- Plan / suscripción de la empresa ---
app.get('/api/plan', (req, res) => res.json({ plan: getPlan(), planes: PLANES, estados: ESTADOS_PLAN, uso: usoPlan(contarUsuariosActivos()) }));

// --- Panel del propietario: empresas clientes ---
app.get('/api/empresas', soloPropietario, (req, res) => res.json({ empresas: resumenEmpresas(), planes: PLANES, estados: ESTADOS_PLAN }));
app.post('/api/empresas', soloPropietario, wrapAuth((req, res) => {
  const b = req.body || {};
  const r = crearEmpresa({ nombre: b.nombre, rut: b.rut, email: b.email, plan: b.plan, estado: b.estado, vence: b.vence,
    admin: { usuario: b.adminUsuario, nombre: b.adminNombre, email: b.adminEmail } });
  res.json(r);
}));
app.patch('/api/empresas/:id', soloPropietario, wrapAuth((req, res) => {
  const id = Number(req.params.id);
  const b = req.body || {};
  if (id === req.usuario.org_id && ['suspendida', 'cancelada'].includes(b.estado)) throw new Error('No puedes suspender la empresa del propietario.');
  actualizarEmpresa(id, b);
  if (b.plan !== undefined || b.estado !== undefined || b.vence !== undefined) setPlan(id, { plan: b.plan, estado: b.estado, vence: b.vence });
  res.json({ ok: true });
}));

app.use(express.static(path.resolve('public')));
// Copia local de los adjuntos: solo los documentos de la empresa del usuario
app.get('/adjuntos/*ruta', (req, res) => {
  const rel = [].concat(req.params.ruta).join('/');
  const ruta = path.resolve(DOWNLOADS_DIR, rel);
  if (!ruta.startsWith(path.resolve(DOWNLOADS_DIR) + path.sep) || !getDocumentoPorRuta(ruta)) return res.status(404).end();
  res.sendFile(ruta);
});

const wrap = fn => (req, res) => Promise.resolve(fn(req, res)).catch(e => res.status(400).json({ error: e.message }));

// --- Licitaciones ---
app.get('/api/licitaciones', (req, res) => {
  gestionarVencidas();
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

// Abre en el Explorador de Windows la carpeta del documento, con el archivo seleccionado.
// Prefiere la copia sincronizada por Google Drive para escritorio; si no está, la carpeta local.
app.post('/api/documentos/:id/carpeta', wrap(async (req, res) => {
  const d = getDocumentoPorId(req.params.id);
  if (!d) throw new Error('Documento no encontrado.');
  let local = '';
  if (d.local_path) {
    const ruta = path.resolve(d.local_path);
    if (!ruta.startsWith(path.resolve(DOWNLOADS_DIR) + path.sep)) throw new Error('Ruta fuera de la carpeta de descargas.');
    local = await new Promise(ok => execFile('wslpath', ['-w', ruta], (e, out) => ok(e ? '' : out.trim())));
  }
  const origen = await abrirEnExplorador({
    ruta: (getSettings().driveRuta || '').split('/').map(p => p.trim()).filter(Boolean).join('\\'),
    id: d.licitacion_id,
    archivo: d.local_path ? path.basename(d.local_path) : d.nombre,
    local,
  });
  if (origen === 'error') throw new Error('No se pudo abrir el Explorador de Windows. Intenta de nuevo.');
  if (origen === 'ninguno') throw new Error('No se encontró la carpeta del documento ni en Drive ni en este equipo.');
  res.json({ ok: true, origen });
}));

app.patch('/api/licitaciones/:id', wrap(async (req, res) => {
  const id = req.params.id;
  if (!getLicitacion(id)) throw new Error('Licitación no encontrada.');
  if ('favorita' in req.body) actualizarLicitacion(id, { favorita: req.body.favorita ? 1 : 0 });
  if ('presupuesto' in req.body) {
    const p = req.body.presupuesto;
    if (p === null) {
      // Quitar la corrección manual y volver al cálculo automático
      if (getLicitacion(id).presupuesto_fuente === 'manual') actualizarLicitacion(id, { presupuesto_fuente: null });
      await actualizarPresupuesto(id);
    } else {
      const valor = Number(p.valor);
      if (!(valor > 0)) throw new Error('Monto inválido.');
      const prev = getLicitacion(id);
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
// Con { soloPendientes: true } solo revisa las que esperan la revisión con IA (y con { keyword } solo las de esa pestaña)
const recalculos = new Map();   // por empresa
const recalculoDe = () => {
  if (!recalculos.has(orgId())) recalculos.set(orgId(), { corriendo: false, hechos: 0, total: 0, soloPendientes: false, keyword: null });
  return recalculos.get(orgId());
};
app.get('/api/presupuestos', (req, res) => res.json(recalculoDe()));
app.post('/api/presupuestos', wrap(async (req, res) => {
  const recalculo = recalculoDe();
  if (recalculo.corriendo) throw new Error('Ya se están recalculando.');
  if (runState().corriendo) throw new Error('Espera a que termine el bot.');
  const soloPendientes = Boolean(req.body?.soloPendientes);
  if (soloPendientes && !configIA()) throw new Error('No hay IA configurada. Agrega una API key en Configuración.');
  // keyword (opcional): solo las de esa búsqueda (pestaña); las de la papelera no se revisan
  const keyword = soloPendientes && req.body?.keyword ? String(req.body.keyword) : null;
  const ids = soloPendientes
    ? idsLicitaciones(`presupuesto_confianza = 'pendiente' AND papelera_desde IS NULL${keyword ? " AND ('|' || COALESCE(keywords, '') || '|') LIKE '%|' || ? || '|%'" : ''}`,
      ...(keyword ? [keyword] : []))
    : idsLicitaciones();
  Object.assign(recalculo, { corriendo: true, hechos: 0, total: ids.length, soloPendientes, keyword });
  res.json(recalculo);
  for (const id of ids) {
    await actualizarPresupuesto(id, console.log).catch(e => console.error(id, e.message));
    recalculo.hechos++;
  }
  recalculo.corriendo = false;
}));

app.get('/api/ia/cuota', (req, res) => res.json(cuotaIA()));

app.post('/api/ia/probar', soloPropietario, wrap(async (req, res) => {
  const ia = configIA();
  if (!ia) throw new Error('No hay API key configurada para el proveedor elegido.');
  await probarIA(ia);
  res.json({ ok: true, proveedor: ia.nombre, modelo: ia.modelo });
}));

// Quitar del listado = enviar a la papelera (desde ahí se restaura o se elimina definitivamente)
app.post('/api/licitaciones/:id/papelera', wrap((req, res) => {
  if (!enviarAPapelera(req.params.id)) throw new Error('La licitación no existe o ya está en la papelera.');
  res.json({ ok: true });
}));

// --- Configuración ---
app.get('/api/config', (req, res) => {
  const s = getSettings();
  res.json({
    keywords: getKeywords(),
    maxPorKeyword: Number(s.maxPorKeyword),
    reprocesar: s.reprocesar === 'true',
    autoBorrarVencidas: s.autoBorrarVencidas === 'true',
    esperaMin: Number(s.esperaMin),
    esperaMax: Number(s.esperaMax),
    sigiloso: s.sigiloso !== 'false',
    intervaloHoras: Number(s.intervaloHoras),
    driveClientId: s.driveClientId,
    driveClientSecretSet: Boolean(s.driveClientSecret),
    driveRuta: s.driveRuta,
    drive: driveStatus(),
    redirectUriSugerida: `http://localhost:${PORT}/oauth2callback`,
    // La IA va incluida en el servicio: solo el propietario ve y cambia sus credenciales
    iaProveedor: s.iaProveedor,
    iaActiva: configIA()?.nombre || null,
    claude: { configurada: Boolean(s.anthropicApiKey || process.env.ANTHROPIC_API_KEY), desdeEntorno: !s.anthropicApiKey && Boolean(process.env.ANTHROPIC_API_KEY), modelo: s.iaModelo },
    gemini: { configurada: Boolean(s.geminiApiKey || process.env.GEMINI_API_KEY), desdeEntorno: !s.geminiApiKey && Boolean(process.env.GEMINI_API_KEY), modelo: s.geminiModelo },
  });
});

// Ajustes de la empresa que solo cambia un administrador; los del servicio (IA y app de Google), solo el propietario.
// El resto, como las búsquedas, lo puede cambiar cualquier usuario.
const CONFIG_ADMIN = ['autoBorrarVencidas', 'driveRuta', 'intervaloHoras'];
const CONFIG_PROPIETARIO = ['driveClientId', 'driveClientSecret', 'iaProveedor', 'anthropicApiKey', 'borrarAnthropicApiKey', 'iaModelo',
  'geminiApiKey', 'borrarGeminiApiKey', 'geminiModelo'];
app.put('/api/config', wrap((req, res) => {
  const b = req.body;
  if (!req.usuario.es_propietario && CONFIG_PROPIETARIO.some(k => b[k] !== undefined)) {
    return res.status(403).json({ error: 'Solo el propietario del servicio puede cambiar esta configuración.' });
  }
  if (req.usuario.rol !== 'admin' && CONFIG_ADMIN.some(k => b[k] !== undefined)) {
    return res.status(403).json({ error: 'Solo un administrador puede cambiar esta configuración.' });
  }
  if (Array.isArray(b.keywords)) {
    const kws = [...new Set(b.keywords.map(k => String(k).trim()).filter(Boolean))];
    if (kws.length > getKeywords().length) verificarLimite('palabras', kws.length);
    setSetting('keywords', JSON.stringify(kws));
    sincronizarBusquedas();
  }
  if (b.maxPorKeyword != null) setSetting('maxPorKeyword', Math.min(200, Math.max(1, Number(b.maxPorKeyword) || 20)));
  if (b.reprocesar != null) setSetting('reprocesar', Boolean(b.reprocesar));
  if (b.autoBorrarVencidas != null) { setSetting('autoBorrarVencidas', Boolean(b.autoBorrarVencidas)); gestionarVencidas(); }
  if (b.sigiloso != null) setSetting('sigiloso', Boolean(b.sigiloso));
  if (b.esperaMin != null || b.esperaMax != null) {
    const s = getSettings();
    const min = Math.min(300, Math.max(0, Number(b.esperaMin ?? s.esperaMin) || 0));
    const max = Math.min(600, Math.max(min, Number(b.esperaMax ?? s.esperaMax) || 0));
    setSetting('esperaMin', min);
    setSetting('esperaMax', max);
  }
  if (b.intervaloHoras != null) { setSetting('intervaloHoras', Math.max(0, Number(b.intervaloHoras) || 0)); scheduleRuns(); }
  if (b.driveRuta != null) setSetting('driveRuta', String(b.driveRuta).trim() || 'MercadoPublico/Licitaciones');
  if (b.driveClientId != null) setSetting('driveClientId', String(b.driveClientId).trim());
  if (b.driveClientSecret) setSetting('driveClientSecret', String(b.driveClientSecret).trim());
  if (b.iaProveedor === 'claude' || b.iaProveedor === 'gemini') setSetting('iaProveedor', b.iaProveedor);
  if (b.anthropicApiKey) setSetting('anthropicApiKey', String(b.anthropicApiKey).trim());
  if (b.borrarAnthropicApiKey) setSetting('anthropicApiKey', '');
  if (b.iaModelo) setSetting('iaModelo', String(b.iaModelo).trim());
  if (b.geminiApiKey) setSetting('geminiApiKey', String(b.geminiApiKey).trim());
  if (b.borrarGeminiApiKey) setSetting('geminiApiKey', '');
  if (b.geminiModelo) setSetting('geminiModelo', String(b.geminiModelo).trim());
  res.json({ ok: true });
}));

// --- Papelera (licitaciones vencidas) ---
// --- Búsquedas (pestañas por palabra clave) ---
app.get('/api/busquedas', (req, res) => res.json(listBusquedas()));
app.delete('/api/busquedas/:kw', soloAdmin, wrap(async (req, res) => {
  if (runState().corriendo) throw new Error('Espera a que termine el bot para eliminar una búsqueda.');
  const { carpetasDrive, ...r } = eliminarBusqueda(req.params.kw);
  const drive = await enviarCarpetasAPapelera(carpetasDrive);
  res.json({ ...r, carpetasDrive: drive.enviadas, erroresDrive: drive.errores.length });
}));

app.get('/api/papelera', (req, res) => { gestionarVencidas(); res.json(listPapelera()); });
const idsDe = body => (Array.isArray(body?.ids) ? body.ids : []).map(String);
app.post('/api/papelera/restaurar', (req, res) => res.json({ restauradas: restaurarLicitaciones(idsDe(req.body)) }));
app.post('/api/papelera/eliminar', soloAdmin, (req, res) => {
  // Solo se eliminan las que están en la papelera
  const enPapelera = new Set(listPapelera().map(l => l.id));
  const ids = req.body?.todas ? [...enPapelera] : idsDe(req.body).filter(id => enPapelera.has(id));
  res.json({ eliminadas: eliminarLicitaciones(ids) });
});

// --- Diccionario de frases de presupuesto ---
app.get('/api/diccionario', (req, res) => res.json(listDiccionario()));
app.post('/api/diccionario', soloPropietario, wrap(async (req, res) => {
  const texto = String(req.body.texto ?? '').trim();
  const frase = normalizarFrase(texto);
  if (frase.length < 4) throw new Error('Escribe una frase de al menos 4 letras.');
  if (/\d/.test(frase)) throw new Error('La frase no debe incluir números ni montos.');
  const r = agregarFrase({ texto, origen: 'manual' });
  if (r.estado === 'existente') throw new Error('Esa frase ya está en el diccionario.');
  res.json(r);
}));
app.delete('/api/diccionario/:id', soloPropietario, (req, res) => { eliminarFrase(Number(req.params.id)); res.json({ ok: true }); });

// --- Google Drive OAuth ---
app.get('/api/drive/auth-url', soloAdmin, wrap((req, res) => {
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

app.post('/api/drive/disconnect', soloAdmin, (req, res) => { disconnect(); res.json({ ok: true }); });

// --- Ejecución del bot ---
app.get('/api/run', (req, res) => res.json(runState()));
app.post('/api/run', wrap((req, res) => {
  startRun('manual').catch(() => {});
  res.json(runState());
}));
app.post('/api/run/stop', (req, res) => { stopRun(); res.json(runState()); });
app.get('/api/ejecuciones', (req, res) => {
  res.json(listEjecuciones().map(e => ({ ...e, resumen: e.resumen ? JSON.parse(e.resumen) : null })));
});
app.get('/api/ejecuciones/:id/log', (req, res) => {
  res.type('text/plain').send(logEjecucion(req.params.id));
});

// Ejecuciones que quedaron a medias si el servidor se cayó
db.prepare("UPDATE ejecuciones SET estado = 'interrumpida' WHERE estado = 'corriendo'").run();
db.prepare("UPDATE licitaciones SET proceso = 'pendiente' WHERE proceso = 'procesando'").run();

scheduleRuns();
// Revisa las vencidas de cada empresa al iniciar y cada hora (para que el auto-borrado funcione aunque nadie abra la app)
const vencidasTodas = () => { for (const o of listOrganizaciones()) conOrg(o.id, () => gestionarVencidas()); };
vencidasTodas();
setInterval(vencidasTodas, 60 * 60 * 1000);

app.listen(PORT, HOST, () => console.log(`Postulador Mercado Público en http://localhost:${PORT}`));
if (process.env.WSL_DISTRO_NAME) precalentarExplorador();   // el primer clic en "carpeta" ya no espera a PowerShell
