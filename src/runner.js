import { db, getSettings, setSetting, gestionarVencidas, listOrganizaciones, crearEjecucion, cerrarEjecucion } from './db.js';
import { conOrg, orgId } from './contexto.js';
import { runBot } from './scraper.js';
import { getPlan, verificarConsumo } from './planes.js';
import { horarioBot, horarioServidor, dentroDeHorario } from './horario.js';
import { apiConfigurada } from './chilecompra.js';
import { sincronizarCatalogo, estadoCatalogo, emparejarEmpresa, pendientesDeAdjuntos, diagnosticoCruce } from './catalogo.js';
import { revisarAvisos } from './avisos.js';

// Estado de la ejecución de cada empresa, consultado por la app web. El bot atiende a una empresa a la
// vez (un solo navegador en el servidor): las demás esperan en la cola.
//
// Bot remoto: con BOT_TOKEN definido, la web no abre el navegador; las ejecuciones quedan en la cola hasta
// que el bot remoto (bot-remoto.js, p. ej. en un servidor en Chile) las toma por la API /api/bot.
export const BOT_REMOTO = Boolean(process.env.BOT_TOKEN);
const SIN_LATIDO_MS = 10 * 60 * 1000;   // si el bot remoto no reporta en este tiempo, la ejecución se da por interrumpida

const estados = new Map();
const cola = [];
let ocupado = false;
let ultimoContactoBot = 0;
let reloj = null;
const MARGEN_APAGADO_MIN = 15;   // las automáticas no parten justo antes del apagado
// El horario de cada empresa queda fijo al arrancar: un cambio rige desde el siguiente reinicio
const horarios = new Map();
function horarioVigente(org) {
  if (!horarios.has(org)) horarios.set(org, conOrg(org, horarioBot));
  return horarios.get(org);
}

function estadoDe(org) {
  if (!estados.has(org)) estados.set(org, { corriendo: false, enCola: false, detener: false, log: [], inicio: null, resumen: null, progreso: null, trabajo: null, captcha: null, captchaRespuesta: null });
  return estados.get(org);
}
const hora = () => new Date().toLocaleTimeString('es-CL');
const botConectado = () => Date.now() - ultimoContactoBot < 60_000;

/** Estado de la empresa en curso. */
export function runState() {
  const s = estadoDe(orgId());
  const posicion = s.enCola ? cola.indexOf(orgId()) + 1 : 0;
  return { corriendo: s.corriendo || s.enCola, enCola: s.enCola, posicionCola: posicion, inicio: s.inicio,
    resumen: s.resumen, progreso: s.progreso, log: s.log.slice(-300),
    // Descarga asistida: licitación en curso y, cuando toca, la imagen cuyo texto debe escribir el usuario
    asistida: s.corriendo || s.enCola ? s.trabajo?.asistida || null : null,
    captcha: s.captcha ? { n: s.captcha.n, imagen: s.captcha.imagen, mensaje: s.captcha.mensaje, enviado: s.captchaRespuesta?.n === s.captcha.n } : null,
    bot: BOT_REMOTO ? (botConectado() ? 'remoto' : 'remoto-desconectado') : 'local',
    // Con la API: si en este momento se está revisando Mercado Público (lo nuevo aparece solo al terminar)
    sincronizando: apiConfigurada() ? (({ corriendo, fase, hechos, total }) => (corriendo ? { fase, hechos, total } : null))(estadoCatalogo()) : null };
}

/**
 * "Actualizar ahora" cuando se trabaja con la API de Mercado Público: (1) cruza de inmediato las palabras
 * clave de la empresa con el catálogo, (2) pide una revisión de Mercado Público si la última no es reciente
 * y (3) lanza el bot solo si hay adjuntos por bajar. Deja en el registro en vivo qué hizo y por qué.
 */
export function actualizarAhora() {
  const org = orgId();
  const s = estadoDe(org);
  if (s.corriendo || s.enCola) throw new Error('Ya hay una ejecución en curso o en espera.');
  const lineas = [];
  const nota = t => lineas.push(`[${hora()}] ${t}`);
  const nuevas = emparejarEmpresa();
  const n = db.prepare(`SELECT SUM(COALESCE(modalidad, 'licitacion') = 'licitacion') AS lic, SUM(modalidad = 'compra_agil') AS ag FROM licitaciones
    WHERE org_id = ? AND papelera_desde IS NULL AND COALESCE(estado_codigo, 5) = 5 AND (fecha_cierre IS NULL OR fecha_cierre > ?)`).get(org, ahoraIso());
  // Cada vez se vuelve a comparar TODO lo publicado con las palabras clave: lo que se borró del listado (por
  // ejemplo al eliminar una búsqueda) y sigue vigente, vuelve a aparecer
  const d = diagnosticoCruce();
  nota(`Búsqueda con tus palabras clave en todo lo publicado en Mercado Público: ${nuevas ? `se agregaron ${nuevas} a tu listado. ` : 'no había nada que agregar. '}`
    + `En tu listado hay ${n.lic || 0} licitación(es) y ${n.ag || 0} Compra(s) Ágil(es) vigentes.`);
  const fueraLic = d.calzan.licitacion - d.pasan.licitacion, fueraAg = d.calzan.compra_agil - d.pasan.compra_agil;
  if (fueraLic || fueraAg) {
    nota(`⚠ Tus filtros dejan fuera ${fueraLic} licitación(es) y ${fueraAg} Compra(s) Ágil(es) que sí calzan con tus palabras. Filtros activos → ${d.filtros.join(' · ')}. Se cambian en Buscador → Filtros.`);
  }
  if (d.topado) nota(`De cada palabra se muestran las ${d.max} más recientes de cada modalidad (Máx. licitaciones por palabra).`);
  if (d.sinDetalle > 50) nota(`Aún se está completando el catálogo: faltan ${d.sinDetalle} licitaciones por revisar; irán apareciendo solas.`);
  const cat = estadoCatalogo();
  const minutos = cat.ultimaSync ? Math.round((Date.now() - new Date(cat.ultimaSync).getTime()) / 60_000) : null;
  if (cat.corriendo) nota(`Mercado Público se está revisando en este momento (${cat.fase || 'en curso'}). Lo nuevo aparece solo en Licitaciones al terminar.`);
  else if (minutos === null || minutos >= 5) {
    sincronizarCatalogo().catch(e => console.error('[API] Sincronización:', e.message));
    nota(`Revisando Mercado Público para traer lo publicado${minutos === null ? '' : ` en los últimos ${minutos} minutos`}. Toma unos minutos; lo nuevo aparece solo en Licitaciones.`);
  } else nota(`Mercado Público se revisó hace ${minutos || 'menos de 1'} minuto(s); no hace falta repetirlo todavía.`);
  const pendientes = pendientesDeAdjuntos().length;
  const descanso = descansoAdjuntos();
  if (pendientes && descanso > 0) {
    nota(`Hay ${pendientes} licitación(es) con adjuntos por bajar, pero Mercado Público rechazó al bot hace poco: se retoma solo en unos ${descanso} minuto(s). Insistir antes baja más la puntuación.`);
    Object.assign(s, { log: lineas, resumen: null, progreso: null, inicio: null });
  } else if (pendientes) {
    startRun('manual').catch(() => {});
    s.log.unshift(...lineas, getSettings().adjuntosSolo === 'contar'
      ? `[${hora()}] El bot contará los documentos de ${pendientes} licitación(es), por tramos y sin descargarlos.`
      : `[${hora()}] El bot bajará los adjuntos de ${pendientes} licitación(es) pendiente(s), por tramos.`);
  } else {
    nota(getSettings().adjuntosSolo === 'contar'
      ? 'El bot ya anotó la cantidad de documentos de todas tus licitaciones. Los adjuntos se bajan con la extensión de navegador («Descargar adjuntos»).'
      : !['todas', 'favoritas'].includes(getSettings().adjuntosSolo)
      ? 'Los adjuntos se bajan con la extensión de navegador («Descargar adjuntos» en cada licitación); el bot no visita Mercado Público.'
      : getSettings().adjuntosSolo === 'favoritas'
      ? 'El bot no tiene adjuntos que bajar: está configurado para bajar solo los de las licitaciones que marques con ★.'
      : 'El bot no tiene adjuntos pendientes que bajar.');
    Object.assign(s, { log: lineas, resumen: null, progreso: null, inicio: null });
  }
  return runState();
}

export function stopRun() {
  const org = orgId();
  const s = estadoDe(org);
  if (s.enCola) {
    cola.splice(cola.indexOf(org), 1);
    Object.assign(s, { enCola: false });
    s.log.push(`[${hora()}] Ejecución cancelada antes de empezar.`);
    s.esperando?.resolve(null);
    delete s.esperando;
  } else if (s.corriendo) s.detener = true;
}

/** Pone en la cola una ejecución para la empresa en curso. Devuelve una promesa que termina con el resumen. */
export function startRun(origen = 'manual', trabajo = null) {
  const org = orgId();
  const s = estadoDe(org);
  // Validaciones síncronas: el error llega directo a quien pidió la ejecución
  if (s.corriendo || s.enCola) throw new Error('Ya hay una ejecución en curso o en espera.');
  const plan = getPlan();
  if (!['prueba', 'activa'].includes(plan.estado)) throw new Error('La suscripción no está activa; el bot no puede ejecutarse.');
  verificarConsumo();
  // Con la API de Mercado Público el bot ya no busca: recibe las licitaciones que calzan con las palabras
  // clave y solo baja sus adjuntos. El modo viaja en los ajustes para que también lo sepa el bot remoto.
  setSetting('fuenteDatos', apiConfigurada() ? 'api' : 'bot');
  if (apiConfigurada()) emparejarEmpresa();
  Object.assign(s, { enCola: true, detener: false, log: [], inicio: null, resumen: null, progreso: null, trabajo, captcha: null, captchaRespuesta: null });
  if (ocupado) s.log.push(`[${hora()}] En cola: el bot está atendiendo otra búsqueda; empezará en cuanto termine.`);
  else if (BOT_REMOTO && !botConectado()) s.log.push(`[${hora()}] En cola: el bot remoto no está conectado; empezará en cuanto se conecte.`);
  return new Promise((resolve, reject) => {
    cola.push(org);
    s.esperando = { origen, resolve, reject };
    siguiente();
  });
}

function siguiente() {
  if (BOT_REMOTO || ocupado || cola.length === 0) return;   // en modo remoto la toma el bot (tomarTrabajo)
  const org = cola.shift();
  const s = estadoDe(org);
  const { origen, resolve, reject } = s.esperando;
  delete s.esperando;
  ocupado = true;
  conOrg(org, () => ejecutar(org, origen)).then(resolve, reject).finally(() => { ocupado = false; siguiente(); });
}

/* ---------- Partes comunes de una ejecución (local o remota) ---------- */

function iniciar(org, origen) {
  const s = estadoDe(org);
  Object.assign(s, { corriendo: true, enCola: false, inicio: new Date().toISOString() });
  s.ejecucionId = crearEjecucion();
  s.anotar = msg => {
    const line = `[${hora()}] ${msg}`;
    s.log.push(line);
    console.log(`[org ${org}] ${line}`);
  };
  s.anotar(`Inicio de ejecución (${origen})`);
  return s;
}

function finalizar(s, resumen) {
  const log = s.anotar;
  log(`Fin: ${resumen.encontradas} encontradas · ${resumen.fichas} fichas leídas · ${resumen.procesadas} con adjuntos descargados`
    + ` · ${resumen.pendientes} con adjuntos pendientes · ${resumen.documentos} documentos · ${resumen.conPresupuesto} con presupuesto · ${resumen.errores} errores`);
  if (resumen.contadas) log(`${resumen.contadas} licitación(es) con su cantidad de documentos anotada (sin descargar).`);
  if (resumen.enCola === undefined && resumen.encontradas > resumen.fichas + resumen.errores) log(`(${resumen.encontradas - resumen.fichas - resumen.errores} ya estaban completas de ejecuciones anteriores)`);
  const v = gestionarVencidas();
  if (v.movidas) log(`🗑 ${v.movidas} licitación(es) vencida(s) pasaron a la papelera`);
  // Tras un rechazo de la verificación conviene dejar pasar un rato: insistir de inmediato la mantiene baja
  if (resumen.bloqueado) setSetting('adjuntosRechazo', ahoraIso());
  if (resumen.bloqueado) log('Aviso: Mercado Público bloqueó la página de adjuntos (verificación anti-bots). Las fichas sí se leyeron; los adjuntos quedan pendientes para una próxima ejecución.');
  terminar(s, s.detener ? 'detenida' : 'ok', resumen);
}

function terminar(s, estado, resumen) {
  Object.assign(s, { captcha: null, captchaRespuesta: null });
  s.resumen = resumen;
  cerrarEjecucion(s.ejecucionId, estado, resumen, s.log.join('\n'));
  s.corriendo = false;
}

async function ejecutar(org, origen) {
  const s = iniciar(org, origen);
  try {
    // progreso: en qué licitación va del total encontrado (p. ej. 19 de 60)
    const resumen = await runBot({ log: s.anotar, shouldStop: () => s.detener, progreso: (actual, total, id) => { s.progreso = { actual, total, id }; },
      ...(s.trabajo?.asistida ? { asistida: s.trabajo.asistida, pedirTexto: (imagen, mensaje) => pedirTextoLocal(s, imagen, mensaje) } : {}) });
    finalizar(s, resumen);
    return resumen;
  } catch (e) {
    s.anotar(`Error fatal: ${e.message}`);
    terminar(s, 'error', { error: e.message });
    throw e;
  }
}

/* ---------- Descarga asistida: el texto de la imagen lo escribe el usuario ---------- */

const ESPERA_TEXTO_MS = 4 * 60 * 1000;   // cuánto se espera a que el usuario escriba el texto antes de abandonar

/** Bot en esta misma máquina: publica la imagen en el estado y espera la respuesta del usuario. */
function pedirTextoLocal(s, imagen, mensaje) {
  const n = s.captchaN = (s.captchaN || 0) + 1;
  s.captcha = { n, imagen, mensaje };
  return new Promise(ok => {
    const inicio = Date.now();
    const t = setInterval(() => {
      const r = s.captchaRespuesta;
      if (r?.n === n || s.detener || Date.now() - inicio > ESPERA_TEXTO_MS) {
        clearInterval(t);
        s.captcha = null;
        ok(r?.n === n ? r.texto : null);
      }
    }, 400);
  });
}

const DESCANSO_MIN = 20;   // minutos sin visitar los adjuntos después de un rechazo (medido: a los 30 ya había vuelto a 0,8)
/** Minutos que faltan para volver a intentar los adjuntos de la empresa en curso tras un rechazo (0 = ya se puede). */
export function descansoAdjuntos() {
  const t = getSettings().adjuntosRechazo;
  return t ? Math.max(0, Math.ceil(DESCANSO_MIN - (Date.now() - new Date(t).getTime()) / 60_000)) : 0;
}

/** El usuario escribió el texto de la imagen (o pidió otra imagen). */
export function responderCaptcha(texto) {
  const s = estadoDe(orgId());
  if (!s.captcha) throw new Error('No hay ninguna imagen esperando texto. Puede que haya vencido: vuelve a pulsar «Descargar adjuntos».');
  s.captchaRespuesta = { n: s.captcha.n, texto: String(texto ?? '') };
}

/* ---------- Bot remoto (lo usa la API /api/bot de server.js) ---------- */

const remotaPorId = ejecucionId => [...estados.entries()].find(([, s]) => s.corriendo && s.remota && s.ejecucionId === ejecucionId);

/** El bot remoto pide trabajo: devuelve { org, ejecucionId } o null si no hay nada en la cola. */
export function tomarTrabajo() {
  ultimoContactoBot = Date.now();
  if (!BOT_REMOTO || ocupado || cola.length === 0) return null;
  const org = cola.shift();
  const s = estadoDe(org);
  const { origen, resolve, reject } = s.esperando;
  delete s.esperando;
  ocupado = true;
  conOrg(org, () => iniciar(org, origen));
  Object.assign(s, { remota: true, latido: Date.now(), resolver: resolve, rechazar: reject });
  s.anotar('Ejecución tomada por el bot remoto');
  return { org, ejecucionId: s.ejecucionId, trabajo: s.trabajo || null };
}

/** Avance que reporta el bot remoto (líneas nuevas del log y progreso). Devuelve si el usuario pidió detener. */
export function avanceRemoto(ejecucionId, { lineas = [], progreso, captcha } = {}) {
  ultimoContactoBot = Date.now();
  const r = remotaPorId(ejecucionId);
  if (!r) return { detener: true, desconocida: true };
  const [org, s] = r;
  for (const l of lineas) { s.log.push(String(l)); console.log(`[org ${org}] ${l}`); }
  if (progreso) s.progreso = progreso;
  s.latido = Date.now();
  // Descarga asistida: el bot avisa qué imagen espera texto (o null cuando ya no espera) y recibe la respuesta
  if (captcha !== undefined) s.captcha = captcha && captcha.n ? { n: Number(captcha.n), imagen: String(captcha.imagen || ''), mensaje: String(captcha.mensaje || '') } : null;
  return { detener: s.detener, captchaRespuesta: s.captchaRespuesta };
}

/** Fin de una ejecución remota, después de aplicar sus cambios. */
export function finRemoto(ejecucionId, { lineas = [], resumen, error } = {}) {
  ultimoContactoBot = Date.now();
  const r = remotaPorId(ejecucionId);
  if (!r) return false;
  const [org, s] = r;
  for (const l of lineas) s.log.push(String(l));
  conOrg(org, () => {
    if (error) { s.anotar(`Error fatal: ${error}`); terminar(s, 'error', { error }); }
    else finalizar(s, resumen);
  });
  const { resolver, rechazar } = s;
  Object.assign(s, { remota: false, resolver: null, rechazar: null });
  if (error) rechazar?.(new Error(error)); else resolver?.(resumen);
  ocupado = false;
  return true;
}

/** Empresa dueña de una ejecución remota en curso (para validar lo que envía el bot). */
export const orgDeRemota = ejecucionId => remotaPorId(ejecucionId)?.[0] ?? null;

// Si el bot remoto se cae a mitad de camino, la empresa no queda bloqueada para siempre
if (BOT_REMOTO) {
  setInterval(() => {
    for (const [org, s] of estados) {
      if (!s.corriendo || !s.remota || Date.now() - s.latido < SIN_LATIDO_MS) continue;
      conOrg(org, () => { s.anotar('El bot remoto dejó de responder; la ejecución se da por interrumpida.'); terminar(s, 'interrumpida', { error: 'Bot remoto sin respuesta' }); });
      s.rechazar?.(new Error('Bot remoto sin respuesta'));
      Object.assign(s, { remota: false, resolver: null, rechazar: null });
      ocupado = false;
    }
  }, 60_000).unref();
}

/* ---------- Tramos automáticos ---------- */

const ahoraIso = () => new Date().toLocaleString('sv-SE').replace(' ', 'T');
/** ¿Pasaron al menos `minutos` desde `iso`? (sin registro previo, sí) */
const cumplido = (iso, minutos) => !iso || Date.now() - new Date(iso).getTime() >= minutos * 60_000;

/**
 * Se revisa una vez por minuto. Los tramos se cuentan desde la última vez registrada en la base, así que
 * sobreviven a los reinicios: al encender el servidor se retoma lo que quedó atrasado durante el apagado.
 *   - Servicio (propietario): sincronización con la API de Mercado Público cada `apiIntervaloMin`.
 *   - Cada empresa (su administrador): el bot baja adjuntos cada `intervaloMin`, dentro de su ventana horaria.
 */
function revisarTramos() {
  const ahora = new Date();
  try {
    const min = Number(getSettings().apiIntervaloMin) || 0;
    if (apiConfigurada() && min > 0 && !estadoCatalogo().corriendo && dentroDeHorario(horarioServidor(), ahora, 5)
      && cumplido(getSettings().apiUltimaSync, min)) {
      sincronizarCatalogo().catch(e => console.error('[API] Sincronización:', e.message));
    }
  } catch (e) { console.error('[API] Tramo de sincronización:', e.message); }

  try { revisarAvisos(); } catch (e) { console.error('[avisos]', e.message); }

  for (const o of listOrganizaciones()) {
    conOrg(o.id, () => {
      try {
        const min = Number(getSettings().intervaloMin) || 0;
        const s = estadoDe(o.id);
        if (min <= 0 || s.corriendo || s.enCola) return;
        if (!dentroDeHorario(horarioVigente(o.id), ahora, MARGEN_APAGADO_MIN) || !cumplido(getSettings().ultimaAuto, min)) return;
        if (!['prueba', 'activa'].includes(getPlan().estado)) return;
        // Con la API, un tramo sin adjuntos pendientes no abre el navegador ni gasta minutos del plan
        if (apiConfigurada()) { emparejarEmpresa(); if (!pendientesDeAdjuntos().length || descansoAdjuntos() > 0) return; }
        setSetting('ultimaAuto', ahoraIso());
        startRun('programada').catch(() => {});
      } catch (e) { console.log(`[org ${o.id}] Ejecución automática omitida: ${e.message}`); }
    });
  }
}

/** Activa la revisión de tramos (sincronización con la API y bot de cada empresa). */
export function scheduleRuns() {
  if (reloj) return;
  reloj = setInterval(revisarTramos, 60_000);
  reloj.unref?.();
  setTimeout(revisarTramos, 15_000).unref?.();   // al encender: lo atrasado parte casi de inmediato
}
