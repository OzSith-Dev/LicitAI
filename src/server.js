import path from 'node:path';
import { APP_NOMBRE, MULTIEMPRESA, paginaConMarca } from './marca.js';
import { execFile } from 'node:child_process';
import express from 'express';
import {
  DOWNLOADS_DIR, db, getSettings, setSetting, getKeywords, listLicitaciones, setPresupuesto, getLicitacion, actualizarLicitacion,
  listDiccionario, agregarFrase, eliminarFrase, normalizarFrase, idsLicitaciones, getDocumentoPorId, getDocumentoPorRuta,
  listPapelera, eliminarLicitaciones, restaurarLicitaciones, gestionarVencidas, listOrganizaciones,
  listBusquedas, eliminarBusqueda, sincronizarBusquedas, COLORES_BUSQUEDA, enviarAPapelera, listEjecuciones, logEjecucion,
} from './db.js';
import { conOrg, orgId } from './contexto.js';
import { actualizarPresupuesto } from './presupuesto.js';
import { configIA, probarIA, cuotaIA } from './ia.js';
import { driveStatus, getAuthUrl, handleOAuthCallback, disconnect, eliminarConDrive, purgarPapelera, respaldarEnDrive, setRutaDrive, enlacesDrive, olvidarDriveDeUsuario } from './drive.js';
import { abrirEnExplorador, precalentarExplorador } from './explorador.js';
import {
  hayUsuarios, crearUsuario, iniciarSesion, cambiarClave, usuarioDeSesion, ponerCookie, cerrarSesion, exigirSesion, soloAdmin,
  listUsuarios, actualizarUsuario, restablecerClave, eliminarUsuario, claveTemporal, contarUsuariosActivos, ROLES,
  soloPropietario, crearEmpresa, resumenEmpresas, actualizarEmpresa,
  registrarEmpresa, crearTokenCorreo, verificarCorreo, usuarioSinVerificar, usuarioParaRecuperar, restablecerConToken, DIAS_PRUEBA,
  tipoDeToken, datosBienvenida, rutValido, formatearRut,
} from './auth.js';
import {
  configCorreo, enviarCorreo, ultimosCorreos, correoVerificacion, correoRecuperacion, correoPrueba, correoInvitacion, correoBienvenida,
} from './correo.js';
import { revisarPruebas } from './suscripcion.js';
import { PLANES, ESTADOS_PLAN, getPlan, setPlan, setLimitesEmpresa, verificarLimite, usoPlan } from './planes.js';
import { horarioServidor, horarioBot, normalizarHorario, validarVentanaBot } from './horario.js';
import { consumoEmpresas, getCostos, setCostos, setPrecioEmpresa, listGastos, agregarGasto, eliminarGasto } from './consumo.js';
import { runState, startRun, stopRun, scheduleRuns, actualizarAhora, responderCaptcha, descansoAdjuntos } from './runner.js';
import { montarApiBot } from './bot-api.js';
import { montarApiExtension, crearClaveExtension, borrarClaveExtension, estadoClaveExtension } from './extension-api.js';
import { apiConfigurada, probarApi } from './chilecompra.js';
import { estadoCatalogo, sincronizarCatalogo, emparejarEmpresa, seguimientoDe, pendientesDeAdjuntos, aplicarFiltros, modalidadesDe, REGIONES, TAMANOS } from './catalogo.js';
import { estadoAvisos, enviarAvisos } from './avisos.js';
import { anexosFichaDe } from './ficha.js';

function wrapAuth(fn) {
  return (req, res) => { try { fn(req, res); } catch (e) { res.status(400).json({ error: e.message, codigo: e.codigo }); } };
}
function wrapAsync(fn) {
  return (req, res) => Promise.resolve().then(() => fn(req, res)).catch(e => res.status(400).json({ error: e.message, codigo: e.codigo }));
}

// Límite simple por IP para las acciones públicas (registro, reenvíos, recuperación)
const intentos = new Map();
function limitarIp(req, accion, max, minutos) {
  const clave = `${accion}:${req.ip}`;
  const ahora = Date.now();
  const lista = (intentos.get(clave) || []).filter(t => t > ahora - minutos * 60_000);
  if (lista.length >= max) throw new Error('Demasiados intentos. Espera unos minutos e inténtalo de nuevo.');
  lista.push(ahora);
  intentos.set(clave, lista);
}

// Turnstile (anti-bots de Cloudflare) en el registro público, si está configurado
async function validarTurnstile(token, ip) {
  const { turnstileSecret } = getSettings();
  if (!turnstileSecret) return;
  const r = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ secret: turnstileSecret, response: token || '', remoteip: ip }),
  }).then(x => x.json()).catch(() => ({ success: false }));
  if (!r.success) throw new Error('No pudimos verificar que eres una persona. Recarga la página e inténtalo de nuevo.');
}

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '127.0.0.1';
const app = express();
// Detrás de un proxy con HTTPS (Caddy, nginx): la IP real del usuario y https en las direcciones que arma la app
if (process.env.TRUST_PROXY) app.set('trust proxy', Number(process.env.TRUST_PROXY) || process.env.TRUST_PROXY);
montarApiExtension(app);   // extensión de navegador: clave propia por usuario, antes del control por sesión
montarApiBot(app);   // bot remoto (solo con BOT_TOKEN): antes del JSON general, que tiene un límite de tamaño más chico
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
  limitarIp(req, 'login', 20, 10);
  ponerCookie(res, iniciarSesion(req.body?.usuario, req.body?.clave, Boolean(req.body?.recordar)));
  res.json({ ok: true });
}));

// --- Registro público de empresas, verificación de correo y recuperación de contraseña ---
app.get('/api/auth/publico', (req, res) => {
  const s = getSettings();
  res.json({ registroAbierto: MULTIEMPRESA && s.registroAbierto === 'true', turnstileSiteKey: s.turnstileSiteKey || null, diasPrueba: DIAS_PRUEBA });
});
app.post('/api/auth/registro-empresa', wrapAsync(async (req, res) => {
  if (!MULTIEMPRESA || getSettings().registroAbierto !== 'true') throw new Error('El registro de nuevas empresas no está disponible por ahora.');
  limitarIp(req, 'registro', 5, 60);
  const b = req.body || {};
  await validarTurnstile(b.turnstile, req.ip);
  const r = registrarEmpresa(b);
  const enlace = `${configCorreo().appUrl}/api/auth/verificar?token=${crearTokenCorreo(r.usuarioId, 'verificar', 48)}`;
  let correoEnviado = true;
  try { await enviarCorreo({ para: r.email, ...correoVerificacion({ nombre: r.nombre, empresa: r.empresa, enlace }) }); }
  catch (e) { correoEnviado = false; console.error('[registro] correo de verificación:', e.message); }
  res.json({ ok: true, email: r.email, correoEnviado });
}));
app.get('/api/auth/verificar', (req, res) => {
  try {
    const id = verificarCorreo(req.query.token);
    res.redirect('/login?verificado=1');
    const d = datosBienvenida(id);   // la bienvenida sale después de responder: no demora la redirección
    if (d?.email) {
      const vence = d.plan_vence ? new Date(`${d.plan_vence.slice(0, 10)}T00:00:00`).toLocaleDateString('es-CL', { day: 'numeric', month: 'long' }) : null;
      enviarCorreo({ para: d.email, ...correoBienvenida({ nombre: d.nombre, empresa: d.empresa, vence, enlace: configCorreo().appUrl }) })
        .catch(e => console.error('[bienvenida]', e.message));
    }
  } catch (e) {
    res.redirect('/login?verificado=0&motivo=' + encodeURIComponent(e.message));
  }
});
app.post('/api/auth/reenviar', wrapAsync(async (req, res) => {
  limitarIp(req, 'reenviar', 5, 30);
  const u = usuarioSinVerificar(req.body?.email);
  if (u) {
    const org = listOrganizaciones().find(o => o.id === u.org_id);
    const enlace = `${configCorreo().appUrl}/api/auth/verificar?token=${crearTokenCorreo(u.id, 'verificar', 48)}`;
    await enviarCorreo({ para: String(req.body.email).trim(), ...correoVerificacion({ nombre: u.nombre, empresa: org?.nombre || '', enlace }) }).catch(e => console.error(e.message));
  }
  res.json({ ok: true });   // misma respuesta exista o no la cuenta
}));
app.post('/api/auth/olvide', wrapAsync(async (req, res) => {
  limitarIp(req, 'olvide', 5, 30);
  const u = usuarioParaRecuperar(req.body?.usuario);
  if (u) {
    const enlace = `${configCorreo().appUrl}/login?restablecer=${crearTokenCorreo(u.id, 'recuperar', 1)}`;
    await enviarCorreo({ para: u.email, ...correoRecuperacion({ nombre: u.nombre, enlace }) }).catch(e => console.error(e.message));
  }
  res.json({ ok: true });   // misma respuesta exista o no la cuenta
}));
// Tipo de enlace (recuperar contraseña o aceptar invitación), para el título de la pantalla de nueva contraseña
app.get('/api/auth/enlace', (req, res) => res.json({ tipo: tipoDeToken(req.query.token) }));
app.post('/api/auth/restablecer', wrapAuth((req, res) => {
  limitarIp(req, 'restablecer', 10, 30);
  restablecerConToken(req.body?.token, req.body?.clave);
  res.json({ ok: true });
}));
app.use(exigirSesion);
app.get('/login', (req, res) => res.type('html').send(paginaConMarca('login.html')));
// Páginas legales públicas (las exige Google para la pantalla de consentimiento de Drive)
for (const p of ['privacidad', 'terminos']) app.get('/' + p, (req, res) => res.type('html').send(paginaConMarca(p + '.html')));
app.post('/api/auth/logout', (req, res) => { cerrarSesion(req, res); res.json({ ok: true }); });
app.get('/api/auth/yo', (req, res) => res.json({ ...req.usuario, multiempresa: MULTIEMPRESA }));
// Empresas clientes: solo en la instalación multiempresa (SaaS)
app.use('/api/empresas', (req, res, next) => MULTIEMPRESA ? next() : res.status(404).json({ error: 'No disponible en esta instalación.' }));
app.post('/api/auth/clave', wrapAuth((req, res) => {
  cambiarClave(req.usuario.id, req.body?.actual, req.body?.nueva);
  res.json({ ok: true });
}));

// --- Administración de usuarios (solo administradores) ---
const correoActivo = () => configCorreo().proveedor !== 'registro';
app.get('/api/usuarios', soloAdmin, (req, res) => res.json({ usuarios: listUsuarios(), roles: ROLES, yo: req.usuario.id, correoActivo: correoActivo() }));

/** Envía a un usuario de la empresa el enlace para crear su contraseña (invitación, 72 h). */
async function invitarUsuario(id, actor) {
  const u = listUsuarios().find(x => x.id === id);
  const org = listOrganizaciones().find(o => o.id === orgId());
  const enlace = `${configCorreo().appUrl}/login?restablecer=${crearTokenCorreo(id, 'invitar', 72)}`;
  await enviarCorreo({ para: u.email, ...correoInvitacion({ nombre: u.nombre, empresa: org?.nombre || '', invita: actor.nombre, usuario: u.usuario, enlace }) });
}
app.post('/api/usuarios', soloAdmin, wrapAsync(async (req, res) => {
  verificarLimite('usuarios', contarUsuariosActivos() + 1);
  const b = req.body || {};
  // Con correo y envío configurado: se invita por correo y el usuario crea su propia contraseña.
  // Si no, se genera una contraseña temporal que el usuario debe cambiar al ingresar.
  const invitar = Boolean(b.email) && correoActivo() && b.invitar !== false;
  const clave = invitar ? claveTemporal() + claveTemporal() : (b.clave || claveTemporal());
  const id = Number(crearUsuario({ usuario: b.usuario, nombre: b.nombre, email: b.email, rol: b.rol, clave, debeCambiar: !invitar }));
  if (invitar) {
    try { await invitarUsuario(id, req.usuario); return res.json({ id, invitado: b.email }); }
    catch (e) { console.error('[invitación]', e.message); }
    // No salió el correo: queda con contraseña temporal para entregarla a mano
    return res.json({ id, claveTemporal: restablecerClave(id), avisoCorreo: 'No se pudo enviar la invitación por correo.' });
  }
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
app.post('/api/usuarios/:id/restablecer', soloAdmin, wrapAsync(async (req, res) => {
  const id = Number(req.params.id);
  const u = listUsuarios().find(x => x.id === id);
  if (!u) throw new Error('Usuario no encontrado.');
  // Por correo: se le envía un enlace para crear una nueva (la actual sigue sirviendo hasta que la cambie)
  if (req.body?.porCorreo && u.email && correoActivo()) {
    const enlace = `${configCorreo().appUrl}/login?restablecer=${crearTokenCorreo(id, 'recuperar', 24)}`;
    await enviarCorreo({ para: u.email, ...correoRecuperacion({ nombre: u.nombre, enlace }) });
    return res.json({ enviado: u.email });
  }
  res.json({ claveTemporal: restablecerClave(id) });
}));
app.post('/api/usuarios/:id/invitar', soloAdmin, wrapAsync(async (req, res) => {
  const id = Number(req.params.id);
  const u = listUsuarios().find(x => x.id === id);
  if (!u?.email) throw new Error('El usuario no tiene correo.');
  if (!correoActivo()) throw new Error('El envío de correos no está configurado.');
  await invitarUsuario(id, req.usuario);
  res.json({ enviado: u.email });
}));
app.delete('/api/usuarios/:id', soloAdmin, wrapAuth((req, res) => { eliminarUsuario(Number(req.params.id), req.usuario); olvidarDriveDeUsuario(Number(req.params.id)); res.json({ ok: true }); }));

// --- Datos de la propia empresa (los usa la facturación) ---
app.get('/api/empresa', (req, res) => {
  const o = listOrganizaciones().find(x => x.id === orgId());
  res.json({ id: o.id, nombre: o.nombre, rut: o.rut, email: o.email });
});
app.patch('/api/empresa', soloAdmin, wrapAuth((req, res) => {
  const b = req.body || {};
  if (b.nombre !== undefined && String(b.nombre).trim().length < 2) throw new Error('Indica el nombre de la empresa.');
  if (b.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(b.email).trim())) throw new Error('El correo no es válido.');
  if (b.rut && !rutValido(b.rut)) throw new Error('El RUT no es válido (revisa el dígito verificador).');
  actualizarEmpresa(orgId(), { nombre: b.nombre, rut: b.rut ? formatearRut(b.rut) : (b.rut === undefined ? undefined : null),
    email: b.email === undefined ? undefined : (String(b.email).trim().toLowerCase() || null) });
  res.json({ ok: true });
}));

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
  if (b.precioMensual !== undefined) setPrecioEmpresa(id, b.precioMensual);
  if (b.limites) setLimitesEmpresa(id, b.limites);
  if (b.plan !== undefined || b.estado !== undefined || b.vence !== undefined) setPlan(id, { plan: b.plan, estado: b.estado, vence: b.vence });
  res.json({ ok: true });
}));

// Marca de una copia por cliente: los archivos de marca/ (o MARCA_DIR) reemplazan a los de public/
// con la misma ruta (img/logo-*.png, marca.css). En el maestro la carpeta no existe.
app.get(['/', '/index.html'], (req, res) => res.set('Cache-Control', 'no-cache').type('html').send(paginaConMarca('index.html')));
app.use(express.static(path.resolve(process.env.MARCA_DIR || 'marca')));
app.use(express.static(path.resolve('public')));
// Copia local de los adjuntos: solo los documentos de la empresa del usuario
app.get('/adjuntos/*ruta', (req, res) => {
  const rel = [].concat(req.params.ruta).join('/');
  const ruta = path.resolve(DOWNLOADS_DIR, rel);
  if (!ruta.startsWith(path.resolve(DOWNLOADS_DIR) + path.sep) || !getDocumentoPorRuta(ruta)) return res.status(404).end();
  res.sendFile(ruta);
});

// Errores síncronos y asíncronos de las rutas llegan al usuario como JSON { error }
const wrap = fn => (req, res) => Promise.resolve().then(() => fn(req, res)).catch(e => res.status(400).json({ error: e.message }));

// Consumo y ganancia por empresa
app.get('/api/empresas/consumo', soloPropietario, wrap((req, res) => res.json(consumoEmpresas(req.query.periodo))));
app.put('/api/empresas/costos', soloPropietario, wrap((req, res) => { setCostos(req.body); res.json({ costos: getCostos() }); }));
app.get('/api/empresas/:id/gastos', soloPropietario, wrap((req, res) => res.json({ gastos: listGastos(Number(req.params.id), req.query.periodo) })));
app.post('/api/empresas/:id/gastos', soloPropietario, wrap((req, res) => { agregarGasto(Number(req.params.id), req.body || {}); res.json({ ok: true }); }));
app.delete('/api/empresas/gastos/:id', soloPropietario, wrap((req, res) => { eliminarGasto(Number(req.params.id)); res.json({ ok: true }); }));

// --- Licitaciones ---
app.get('/api/licitaciones', (req, res) => {
  gestionarVencidas();
  const lista = listLicitaciones();
  const seguimiento = seguimientoDe(lista.map(l => l.id));   // cambios de estado y resultado, según la API
  const anexos = anexosFichaDe(lista.map(l => l.id));         // mínimo de documentos, según la ficha pública
  // Con la API: cuáles esperan su tramo del bot (el resto de las pendientes no tendrá adjuntos, p. ej. sin ★)
  // (en modo 'contar' el bot no descarga: para el listado es lo mismo que 'ninguna', los adjuntos van por la extensión)
  const enCola = apiConfigurada() && getSettings().adjuntosSolo !== 'contar' ? new Set(pendientesDeAdjuntos().map(p => p.id)) : null;
  const modoAdj = ['todas', 'favoritas'].includes(getSettings().adjuntosSolo) ? getSettings().adjuntosSolo : 'ninguna';
  const soloFavoritas = modoAdj === 'favoritas';
  const drive = enlacesDrive(req.usuario.id);   // lo que está en el Drive personal de quien mira
  const lics = lista.map(l => ({
    ...l,
    drive_folder_url: drive.carpetas.get(l.id) || null,
    seguimiento: seguimiento[l.id] || null,
    anexos_ficha: anexos[l.id] ?? null,
    adjuntos_cola: enCola ? enCola.has(l.id) : null,
    adjuntos_solo_favoritas: soloFavoritas,
    adjuntos_con_extension: modoAdj === 'ninguna',
    documentos: l.documentos.map(d => ({
      ...d,
      drive_url: drive.archivos.get(`${l.id}|${d.nombre}`) || null,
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
    ruta: driveStatus(req.usuario.id).ruta.split('/').join('\\'),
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

// Correo del servicio: prueba de envío y últimos correos (propietario)
app.post('/api/correo/prueba', soloPropietario, wrap(async (req, res) => {
  const para = String(req.body?.para || req.usuario.email || '').trim();
  if (!para) throw new Error('Indica a qué correo enviar la prueba.');
  const r = await enviarCorreo({ para, ...correoPrueba() });
  res.json({ ok: true, proveedor: r.proveedor, para });
}));
app.get('/api/correo/ultimos', soloPropietario, (req, res) => res.json(ultimosCorreos()));

app.post('/api/ia/probar', soloPropietario, wrap(async (req, res) => {
  const ia = configIA();
  if (!ia) throw new Error('No hay API key configurada para el proveedor elegido.');
  await probarIA(ia);
  res.json({ ok: true, proveedor: ia.nombre, modelo: ia.modelo });
}));

// La descarga automática con la extensión falló para esta licitación: se anota para no reintentarla sola
// (queda el botón «Descargar adjuntos»). Se borra cuando una descarga termina bien (extension-api.js).
app.post('/api/licitaciones/:id/adjuntos-fallo', wrap((req, res) => {
  const motivo = String(req.body?.motivo || 'No se pudo descargar').replace(/\s+/g, ' ').trim().slice(0, 200);
  // Queda en el registro toda descarga con la extensión que no resultó (también los rechazos, que no se anotan)
  console.log(`[adjuntos] ${req.params.id}: ${req.body?.auto ? 'descarga automática' : 'descarga'} sin éxito (usuario ${req.usuario.id}): ${motivo}`);
  res.json({ ok: req.body?.anotar === false || /^Conecta la extensión/.test(motivo) ? true : Boolean(actualizarLicitacion(req.params.id, { adjuntos_fallo: motivo })) });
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
    coloresBusqueda: COLORES_BUSQUEDA,   // para pintar cada palabra con el color que tendrá su pestaña
    maxPorKeyword: Number(s.maxPorKeyword),
    reprocesar: s.reprocesar === 'true',
    autoBorrarVencidas: s.autoBorrarVencidas === 'true',
    esperaMin: Number(s.esperaMin),
    esperaMax: Number(s.esperaMax),
    sigiloso: s.sigiloso !== 'false',
    intervaloMin: Number(s.intervaloMin) || 0,
    adjuntosPorTramo: Number(s.adjuntosPorTramo) || 8,
    adjuntosSolo: ['todas', 'favoritas', 'contar'].includes(s.adjuntosSolo) ? s.adjuntosSolo : 'ninguna',
    navegador: s.navegador === 'completo' ? 'completo' : 'reducido',
    perfilNavegador: s.perfilNavegador === 'true',
    // Filtros de la búsqueda: palabras que descartan, regiones y tamaños (vacío = sin filtro)
    excluir: listaAjuste(s.excluir), regiones: listaAjuste(s.regiones),
    regionesDisponibles: REGIONES, tamanosDisponibles: TAMANOS,
    modalidades: modalidadesDe(s),   // ambas | licitacion | compra_agil
    tipos: listaAjuste(s.tipos).filter(t => TAMANOS.some(([k]) => k === t)),
    ...(req.usuario.rol === 'admin' ? { avisos: estadoAvisos() } : {}),
    // Con la API de Mercado Público el bot no busca: solo baja adjuntos por tramos
    api: { activa: apiConfigurada(), ultimaSync: s.apiUltimaSync || null, pendientes: apiConfigurada() ? pendientesDeAdjuntos().length : 0 },
    horarioServidor: horarioServidor(),
    horarioBot: horarioBot(),
    driveClientId: s.driveClientId,
    driveClientSecretSet: Boolean(s.driveClientSecret),
    // Google Drive es personal: cada usuario ve y conecta el suyo
    driveRuta: driveStatus(req.usuario.id).ruta,
    drive: driveStatus(req.usuario.id),
    redirectUriSugerida: `${req.protocol}://${req.get('host')}/oauth2callback`,
    // La IA va incluida en el servicio: solo el propietario ve y cambia sus credenciales
    iaProveedor: s.iaProveedor,
    iaActiva: configIA()?.nombre || null,
    claude: { configurada: Boolean(s.anthropicApiKey || process.env.ANTHROPIC_API_KEY), desdeEntorno: !s.anthropicApiKey && Boolean(process.env.ANTHROPIC_API_KEY), modelo: s.iaModelo },
    gemini: { configurada: Boolean(s.geminiApiKey || process.env.GEMINI_API_KEY), desdeEntorno: !s.geminiApiKey && Boolean(process.env.GEMINI_API_KEY), modelo: s.geminiModelo },
    ...(req.usuario.es_propietario ? {
      correo: { proveedor: s.correoProveedor || 'registro', activo: configCorreo().proveedor, cfAccountId: s.cfAccountId || '', cfApiTokenSet: Boolean(s.cfApiToken),
        msTenantId: s.msTenantId || '', msClientId: s.msClientId || '', msClientSecretSet: Boolean(s.msClientSecret),
        remitente: s.correoRemitente || '', appUrl: s.appUrl || '' },
      registro: { abierto: s.registroAbierto === 'true', turnstileSiteKey: s.turnstileSiteKey || '', turnstileSecretSet: Boolean(s.turnstileSecret) },
    } : {}),
  });
});

const listaAjuste = json => { try { const l = JSON.parse(json); return Array.isArray(l) ? l.map(String) : []; } catch { return []; } };

// Ajustes de la empresa que solo cambia un administrador; los del servicio (IA y app de Google), solo el propietario.
// El resto, como las búsquedas, lo puede cambiar cualquier usuario.
const CONFIG_ADMIN = ['autoBorrarVencidas', 'intervaloMin', 'adjuntosPorTramo', 'adjuntosSolo', 'navegador', 'perfilNavegador', 'horarioBot', 'avisosCorreo', 'avisosHora'];
const CONFIG_PROPIETARIO = ['driveClientId', 'driveClientSecret', 'iaProveedor', 'anthropicApiKey', 'borrarAnthropicApiKey', 'iaModelo',
  'geminiApiKey', 'borrarGeminiApiKey', 'geminiModelo',
  'correoProveedor', 'cfAccountId', 'cfApiToken', 'msTenantId', 'msClientId', 'msClientSecret', 'correoRemitente', 'appUrl', 'turnstileSiteKey', 'turnstileSecret', 'registroAbierto', 'horarioServidor',
  'chilecompraTicket', 'borrarChilecompraTicket', 'apiIntervaloMin', 'apiDetallesPorTramo'];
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
  // Filtros: palabras que descartan, regiones y tamaños
  const limpia = (l, validos) => [...new Set(l.map(x => String(x).trim()).filter(x => x && (!validos || validos.includes(x))))].slice(0, 60);
  if (Array.isArray(b.excluir)) setSetting('excluir', JSON.stringify(limpia(b.excluir)));
  if (Array.isArray(b.regiones)) setSetting('regiones', JSON.stringify(limpia(b.regiones, REGIONES.map(r => r[0]))));
  if (Array.isArray(b.tipos)) setSetting('tipos', JSON.stringify(limpia(b.tipos, TAMANOS.map(t => t[0]))));
  if (['ambas', 'licitacion', 'compra_agil'].includes(b.modalidades)) setSetting('modalidades', b.modalidades);
  if (apiConfigurada() && ([b.keywords, b.excluir, b.regiones, b.tipos].some(Array.isArray) || b.modalidades != null)) {
    aplicarFiltros();      // lo que dejó de calzar sale del listado; lo que vuelve a calzar, regresa
    emparejarEmpresa();    // las que ya están en el catálogo aparecen de inmediato
  }
  if (['no', 'diario', 'cada'].includes(b.avisosCorreo)) setSetting('avisosCorreo', b.avisosCorreo);
  if (/^([01]\d|2[0-3]):[0-5]\d$/.test(b.avisosHora || '')) setSetting('avisosHora', b.avisosHora);
  if (b.maxPorKeyword != null) setSetting('maxPorKeyword', Math.min(200, Math.max(1, Number(b.maxPorKeyword) || 20)));
  if (b.reprocesar != null) setSetting('reprocesar', Boolean(b.reprocesar));
  if (b.sigiloso != null) setSetting('sigiloso', Boolean(b.sigiloso));
  if (b.esperaMin != null || b.esperaMax != null) {
    const s = getSettings();
    const min = Math.min(300, Math.max(0, Number(b.esperaMin ?? s.esperaMin) || 0));
    const max = Math.min(600, Math.max(min, Number(b.esperaMax ?? s.esperaMax) || 0));
    setSetting('esperaMin', min);
    setSetting('esperaMax', max);
  }
  // Tramos del bot de la empresa: cada cuántos minutos trabaja (0 = solo manual) y cuántas licitaciones por tramo
  if (b.intervaloMin != null) { const m = Math.round(Number(b.intervaloMin) || 0); setSetting('intervaloMin', m <= 0 ? 0 : Math.min(1440, Math.max(10, m))); }
  if (b.adjuntosPorTramo != null) setSetting('adjuntosPorTramo', Math.min(30, Math.max(1, Math.round(Number(b.adjuntosPorTramo) || 8))));
  if (['ninguna', 'contar', 'todas', 'favoritas'].includes(b.adjuntosSolo)) setSetting('adjuntosSolo', b.adjuntosSolo);
  if (b.navegador === 'reducido' || b.navegador === 'completo') setSetting('navegador', b.navegador);
  if (b.perfilNavegador != null) setSetting('perfilNavegador', Boolean(b.perfilNavegador));
  // API de Mercado Público (servicio)
  if (b.chilecompraTicket) setSetting('chilecompraTicket', String(b.chilecompraTicket).trim());
  if (b.borrarChilecompraTicket) setSetting('chilecompraTicket', '');
  if (b.apiIntervaloMin != null) { const m = Math.round(Number(b.apiIntervaloMin) || 0); setSetting('apiIntervaloMin', m <= 0 ? 0 : Math.min(720, Math.max(10, m))); }
  if (b.apiDetallesPorTramo != null) setSetting('apiDetallesPorTramo', Math.min(1000, Math.max(20, Math.round(Number(b.apiDetallesPorTramo) || 300))));
  if (b.horarioServidor != null) setSetting('horarioServidor', JSON.stringify(normalizarHorario(b.horarioServidor)));
  if (b.horarioBot != null) setSetting('horarioBot', JSON.stringify(validarVentanaBot(b.horarioBot)));
  if (b.driveRuta != null) setRutaDrive(req.usuario.id, b.driveRuta);
  if (b.driveClientId != null) setSetting('driveClientId', String(b.driveClientId).trim());
  if (b.driveClientSecret) setSetting('driveClientSecret', String(b.driveClientSecret).trim());
  if (b.iaProveedor === 'claude' || b.iaProveedor === 'gemini') setSetting('iaProveedor', b.iaProveedor);
  if (b.anthropicApiKey) setSetting('anthropicApiKey', String(b.anthropicApiKey).trim());
  if (b.borrarAnthropicApiKey) setSetting('anthropicApiKey', '');
  if (b.iaModelo) setSetting('iaModelo', String(b.iaModelo).trim());
  if (b.geminiApiKey) setSetting('geminiApiKey', String(b.geminiApiKey).trim());
  if (b.borrarGeminiApiKey) setSetting('geminiApiKey', '');
  if (b.geminiModelo) setSetting('geminiModelo', String(b.geminiModelo).trim());
  // Correo y registro público (servicio)
  if (['cloudflare', 'microsoft', 'registro'].includes(b.correoProveedor)) setSetting('correoProveedor', b.correoProveedor);
  if (b.msTenantId != null) setSetting('msTenantId', String(b.msTenantId).trim());
  if (b.msClientId != null) setSetting('msClientId', String(b.msClientId).trim());
  if (b.msClientSecret) setSetting('msClientSecret', String(b.msClientSecret).trim());
  if (b.cfAccountId != null) setSetting('cfAccountId', String(b.cfAccountId).trim());
  if (b.cfApiToken) setSetting('cfApiToken', String(b.cfApiToken).trim());
  if (b.correoRemitente != null) setSetting('correoRemitente', String(b.correoRemitente).trim());
  if (b.appUrl != null) setSetting('appUrl', String(b.appUrl).trim().replace(/\/+$/, ''));
  if (b.turnstileSiteKey != null) setSetting('turnstileSiteKey', String(b.turnstileSiteKey).trim());
  if (b.turnstileSecret) setSetting('turnstileSecret', String(b.turnstileSecret).trim());
  if (b.registroAbierto != null) setSetting('registroAbierto', Boolean(b.registroAbierto));
  res.json({ ok: true });
}));

// --- API de Mercado Público: catálogo, seguimiento de estados y tramos de sincronización (propietario) ---
app.get('/api/catalogo', soloPropietario, (req, res) => res.json(estadoCatalogo()));
app.post('/api/catalogo/sincronizar', soloPropietario, wrap((req, res) => {
  if (!apiConfigurada()) throw new Error('Primero guarda el ticket de la API de Mercado Público.');
  if (estadoCatalogo().corriendo) throw new Error('Ya hay una sincronización en curso.');
  sincronizarCatalogo().catch(e => console.error('[API] Sincronización:', e.message));
  res.json(estadoCatalogo());
}));
app.post('/api/catalogo/probar', soloPropietario, wrap(async (req, res) => res.json(await probarApi())));

// --- Extensión de navegador: clave personal del usuario (se muestra una sola vez) ---
app.get('/api/mi-extension', (req, res) => res.json({ clave: estadoClaveExtension(req.usuario.id) }));
app.post('/api/mi-extension', (req, res) => res.json({ nueva: crearClaveExtension(req.usuario.id), clave: estadoClaveExtension(req.usuario.id) }));
app.delete('/api/mi-extension', (req, res) => { borrarClaveExtension(req.usuario.id); res.json({ ok: true }); });

// --- Avisos por correo: enviar ahora las novedades pendientes (administrador) ---
app.post('/api/avisos/enviar', soloAdmin, wrap(async (req, res) => res.json(await enviarAvisos())));

// --- Papelera (licitaciones vencidas) ---
// --- Búsquedas (pestañas por palabra clave) ---
app.get('/api/busquedas', (req, res) => res.json(listBusquedas()));
app.delete('/api/busquedas/:kw', soloAdmin, wrap(async (req, res) => {
  if (runState().corriendo) throw new Error('Espera a que termine el bot para eliminar una búsqueda.');
  const { quitadas, borrar } = eliminarBusqueda(req.params.kw);
  const r = await eliminarConDrive(borrar);   // con sus carpetas de Google Drive
  res.json({ quitadas, ...r, erroresDrive: r.pendientes });
}));

app.get('/api/papelera', (req, res) => { gestionarVencidas(); res.json(listPapelera()); });
const idsDe = body => (Array.isArray(body?.ids) ? body.ids : []).map(String);
app.post('/api/papelera/restaurar', (req, res) => res.json({ restauradas: restaurarLicitaciones(idsDe(req.body)) }));
app.post('/api/papelera/eliminar', soloAdmin, wrap(async (req, res) => {
  // Solo se eliminan las que están en la papelera; sus carpetas de Google Drive se van con ellas
  const enPapelera = new Set(listPapelera().map(l => l.id));
  const ids = req.body?.todas ? [...enPapelera] : idsDe(req.body).filter(id => enPapelera.has(id));
  res.json(await eliminarConDrive(ids));
}));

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
// Cada usuario conecta su Drive personal (no hace falta ser administrador)
app.get('/api/drive/auth-url', wrap((req, res) => {
  setSetting('driveRedirectUri', `${req.protocol}://${req.get('host')}/oauth2callback`);
  res.json({ url: getAuthUrl(req.usuario.id) });
}));

app.get('/oauth2callback', async (req, res) => {
  try {
    if (req.query.error) throw new Error(String(req.query.error));
    await handleOAuthCallback(String(req.query.code), req.query.state, req.usuario.id);
    console.log(`[drive] el usuario ${req.usuario.id} conectó su Google Drive`);
    // Lo que este usuario ya había descargado pasa a su Drive
    respaldarEnDrive({ usuarioId: req.usuario.id }).catch(e => console.error('[drive]', e.message));
    res.redirect('/#config?drive=ok');
  } catch (e) {
    console.error(`[drive] conexión del usuario ${req.usuario?.id} rechazada: ${e.message}`);
    res.redirect('/#config?drive_error=' + encodeURIComponent(e.message));
  }
});

app.post('/api/drive/disconnect', (req, res) => { disconnect(req.usuario.id); res.json({ ok: true }); });

// --- Ejecución del bot ---
app.get('/api/run', (req, res) => res.json(runState()));
app.post('/api/run', wrap((req, res) => {
  // Con la API de Mercado Público, el botón actualiza el listado y solo usa el bot si hay adjuntos por bajar
  if (apiConfigurada()) return res.json(actualizarAhora());
  startRun('manual').catch(() => {});
  res.json(runState());
}));
app.post('/api/run/stop', (req, res) => { stopRun(); res.json(runState()); });
// Descarga asistida de los adjuntos de una licitación: el bot abre "Descargar seleccionados" y el usuario
// escribe el texto de la imagen que pide Mercado Público
app.post('/api/licitaciones/:id/adjuntos', wrap((req, res) => {
  const l = getLicitacion(req.params.id);
  if (!l) throw new Error('Licitación no encontrada.');
  if (l.modalidad === 'compra_agil') throw new Error('Los documentos de una Compra Ágil se ven en Mercado Público.');
  // Con los adjuntos a cargo de la extensión, el bot no los baja: este camino queda solo para quien lo activó
  if (!['todas', 'favoritas'].includes(getSettings().adjuntosSolo)) throw new Error('Los adjuntos se bajan con la extensión de LicitAI. Instálala y conéctala en este navegador: Configuración → Extensión de navegador.');
  const descanso = descansoAdjuntos();
  if (descanso > 0) throw new Error(`Mercado Público rechazó al bot hace poco. Vuelve a intentarlo en unos ${descanso} minuto(s): insistir antes baja más su puntuación.`);
  startRun('con texto de imagen', { asistida: l.id }).catch(() => {});
  res.json(runState());
}));
app.post('/api/run/captcha', wrap((req, res) => {
  responderCaptcha(req.body?.otra ? '\u0000otra' : String(req.body?.texto || '').trim());
  res.json(runState());
}));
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
// Al iniciar y cada hora, por empresa: las vencidas pasan a la papelera y la papelera elimina lo que cumplió su
// plazo, en LicitAI y en Google Drive (aunque nadie abra la app; el servidor no está encendido de noche).
// Después se traspasa al Drive de cada usuario lo que falte.
const vencidasTodas = async () => {
  for (const o of listOrganizaciones()) {
    try {
      const r = await conOrg(o.id, () => { gestionarVencidas(); return purgarPapelera(); });
      if (r.eliminadas || r.pendientes) console.log(`[papelera] org ${o.id}: ${r.eliminadas} eliminada(s), ${r.carpetasDrive} carpeta(s) de Drive, ${r.pendientes} pendiente(s) por Drive`);
    } catch (e) { console.error('[papelera]', e.message); }
    // Traspaso al Drive personal de cada usuario de lo que bajó y aún no está allá (después de la papelera)
    try {
      const r = await conOrg(o.id, () => respaldarEnDrive());
      if (r.subidos || r.fallidos) console.log(`[drive] org ${o.id}: ${r.subidos} archivo(s) traspasado(s) a Drive de ${r.licitaciones} licitación(es), ${r.fallidos} con falla`);
    } catch (e) { console.error('[drive]', e.message); }
  }
};
vencidasTodas();
setInterval(vencidasTodas, 60 * 60 * 1000);
// Pruebas gratis: aviso 3 días antes y paso a "vencida" al terminar (cada hora)
const pruebas = () => revisarPruebas().catch(e => console.error('[pruebas]', e.message));
pruebas();
setInterval(pruebas, 60 * 60 * 1000);

app.listen(PORT, HOST, () => console.log(`${APP_NOMBRE} en http://localhost:${PORT}`));
if (process.env.WSL_DISTRO_NAME) precalentarExplorador();   // el primer clic en "carpeta" ya no espera a PowerShell
