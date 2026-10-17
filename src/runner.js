import { db, getSettings } from './db.js';
import { runBot } from './scraper.js';

// Estado de la ejecución en curso (una a la vez), consultado por la app web.
const state = { corriendo: false, detener: false, ejecucionId: null, log: [], inicio: null, resumen: null };
let timer = null;

export function runState() {
  return { corriendo: state.corriendo, inicio: state.inicio, resumen: state.resumen, log: state.log.slice(-300) };
}

export function stopRun() {
  if (state.corriendo) state.detener = true;
}

export async function startRun(origen = 'manual') {
  if (state.corriendo) throw new Error('Ya hay una ejecución en curso.');
  Object.assign(state, { corriendo: true, detener: false, log: [], inicio: new Date().toISOString(), resumen: null });
  const { lastInsertRowid } = db.prepare("INSERT INTO ejecuciones (estado) VALUES ('corriendo')").run();
  state.ejecucionId = lastInsertRowid;

  const log = msg => {
    const line = `[${new Date().toLocaleTimeString('es-CL')}] ${msg}`;
    state.log.push(line);
    console.log(line);
  };
  log(`Inicio de ejecución (${origen})`);

  const terminar = (estado, resumen) => {
    state.resumen = resumen;
    db.prepare("UPDATE ejecuciones SET fin = datetime('now','localtime'), estado = ?, resumen = ?, log = ? WHERE id = ?")
      .run(estado, JSON.stringify(resumen), state.log.join('\n'), state.ejecucionId);
    state.corriendo = false;
  };

  const promise = runBot({ log, shouldStop: () => state.detener })
    .then(resumen => {
      log(`Fin: ${resumen.encontradas} encontradas · ${resumen.fichas} fichas leídas · ${resumen.procesadas} con adjuntos descargados`
        + ` · ${resumen.pendientes} con adjuntos pendientes · ${resumen.documentos} documentos · ${resumen.conPresupuesto} con presupuesto · ${resumen.errores} errores`);
      if (resumen.encontradas > resumen.fichas + resumen.errores) log(`(${resumen.encontradas - resumen.fichas - resumen.errores} ya estaban completas de ejecuciones anteriores)`);
      if (resumen.bloqueado) log('Aviso: Mercado Público bloqueó la página de adjuntos (verificación anti-bots). Las fichas sí se leyeron; los adjuntos quedan pendientes para una próxima ejecución.');
      terminar(state.detener ? 'detenida' : 'ok', resumen);
      return resumen;
    })
    .catch(e => {
      log(`Error fatal: ${e.message}`);
      terminar('error', { error: e.message });
      throw e;
    });
  return promise;
}

/** Programa ejecuciones automáticas cada N horas (0 = desactivado). */
export function scheduleRuns() {
  clearInterval(timer);
  const horas = Number(getSettings().intervaloHoras) || 0;
  if (horas <= 0) return;
  timer = setInterval(() => {
    if (!state.corriendo) startRun('programada').catch(() => {});
  }, horas * 3600 * 1000);
}
