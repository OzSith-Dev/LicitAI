import { getSettings, gestionarVencidas, listOrganizaciones, crearEjecucion, cerrarEjecucion } from './db.js';
import { conOrg, orgId } from './contexto.js';
import { runBot } from './scraper.js';
import { getPlan } from './planes.js';

// Estado de la ejecución de cada empresa, consultado por la app web. El bot atiende a una empresa a la
// vez (un solo navegador en el servidor): las demás esperan en la cola.
const estados = new Map();
const cola = [];
let ocupado = false;
const timers = new Map();

function estadoDe(org) {
  if (!estados.has(org)) estados.set(org, { corriendo: false, enCola: false, detener: false, log: [], inicio: null, resumen: null, progreso: null });
  return estados.get(org);
}

/** Estado de la empresa en curso. */
export function runState() {
  const s = estadoDe(orgId());
  const posicion = s.enCola ? cola.indexOf(orgId()) + 1 : 0;
  return { corriendo: s.corriendo || s.enCola, enCola: s.enCola, posicionCola: posicion, inicio: s.inicio,
    resumen: s.resumen, progreso: s.progreso, log: s.log.slice(-300) };
}

export function stopRun() {
  const org = orgId();
  const s = estadoDe(org);
  if (s.enCola) {
    cola.splice(cola.indexOf(org), 1);
    Object.assign(s, { enCola: false });
    s.log.push(`[${new Date().toLocaleTimeString('es-CL')}] Ejecución cancelada antes de empezar.`);
  } else if (s.corriendo) s.detener = true;
}

/** Pone en la cola una ejecución para la empresa en curso. Devuelve una promesa que termina con el resumen. */
export function startRun(origen = 'manual') {
  const org = orgId();
  const s = estadoDe(org);
  // Validaciones síncronas: el error llega directo a quien pidió la ejecución
  if (s.corriendo || s.enCola) throw new Error('Ya hay una ejecución en curso o en espera.');
  const plan = getPlan();
  if (!['prueba', 'activa'].includes(plan.estado)) throw new Error('La suscripción no está activa; el bot no puede ejecutarse.');
  Object.assign(s, { enCola: true, detener: false, log: [], inicio: null, resumen: null, progreso: null });
  if (ocupado) s.log.push(`[${new Date().toLocaleTimeString('es-CL')}] En cola: el bot está atendiendo otra búsqueda; empezará en cuanto termine.`);
  return new Promise((resolve, reject) => {
    cola.push(org);
    s.esperando = { origen, resolve, reject };
    siguiente();
  });
}

function siguiente() {
  if (ocupado || cola.length === 0) return;
  const org = cola.shift();
  const s = estadoDe(org);
  const { origen, resolve, reject } = s.esperando;
  delete s.esperando;
  ocupado = true;
  conOrg(org, () => ejecutar(org, origen)).then(resolve, reject).finally(() => { ocupado = false; siguiente(); });
}

async function ejecutar(org, origen) {
  const s = estadoDe(org);
  Object.assign(s, { corriendo: true, enCola: false, inicio: new Date().toISOString() });
  const ejecucionId = crearEjecucion();
  const log = msg => {
    const line = `[${new Date().toLocaleTimeString('es-CL')}] ${msg}`;
    s.log.push(line);
    console.log(`[org ${org}] ${line}`);
  };
  log(`Inicio de ejecución (${origen})`);
  const terminar = (estado, resumen) => {
    s.resumen = resumen;
    cerrarEjecucion(ejecucionId, estado, resumen, s.log.join('\n'));
    s.corriendo = false;
  };
  try {
    // progreso: en qué licitación va del total encontrado (p. ej. 19 de 60)
    const resumen = await runBot({ log, shouldStop: () => s.detener, progreso: (actual, total, id) => { s.progreso = { actual, total, id }; } });
    log(`Fin: ${resumen.encontradas} encontradas · ${resumen.fichas} fichas leídas · ${resumen.procesadas} con adjuntos descargados`
      + ` · ${resumen.pendientes} con adjuntos pendientes · ${resumen.documentos} documentos · ${resumen.conPresupuesto} con presupuesto · ${resumen.errores} errores`);
    if (resumen.encontradas > resumen.fichas + resumen.errores) log(`(${resumen.encontradas - resumen.fichas - resumen.errores} ya estaban completas de ejecuciones anteriores)`);
    const v = gestionarVencidas();
    if (v.movidas) log(`🗑 ${v.movidas} licitación(es) vencida(s) pasaron a la papelera`);
    if (v.borradas) log(`🗑 ${v.borradas} licitación(es) vencida(s) sin ★ se borraron automáticamente`);
    if (resumen.bloqueado) log('Aviso: Mercado Público bloqueó la página de adjuntos (verificación anti-bots). Las fichas sí se leyeron; los adjuntos quedan pendientes para una próxima ejecución.');
    terminar(s.detener ? 'detenida' : 'ok', resumen);
    return resumen;
  } catch (e) {
    log(`Error fatal: ${e.message}`);
    terminar('error', { error: e.message });
    throw e;
  }
}

/** Programa las ejecuciones automáticas de cada empresa (cada N horas; 0 = desactivado). */
export function scheduleRuns() {
  for (const t of timers.values()) clearInterval(t);
  timers.clear();
  for (const o of listOrganizaciones()) {
    const horas = conOrg(o.id, () => Number(getSettings().intervaloHoras) || 0);
    if (horas <= 0) continue;
    timers.set(o.id, setInterval(() => conOrg(o.id, () => {
      try { startRun('programada').catch(() => {}); } catch { /* ya en curso o suscripción inactiva */ }
    }), horas * 3600 * 1000));
  }
}
