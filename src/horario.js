// Horarios: el del servidor (lo define el propietario; es cuando la máquina está encendida) y la ventana
// del bot de cada empresa (la define su administrador, siempre dentro del horario del servidor).
import { getSettings } from './db.js';

const HORARIO_DEFECTO = { dias: [1, 2, 3, 4, 5], desde: '08:00', hasta: '20:00' };   // días: 0 = domingo

/** Valida un horario recibido y lo deja en su forma canónica. */
export function normalizarHorario(h) {
  const dias = [...new Set((h?.dias || []).map(Number))].filter(d => Number.isInteger(d) && d >= 0 && d <= 6).sort();
  if (!dias.length) throw new Error('Elige al menos un día.');
  const hora = /^([01]\d|2[0-3]):[0-5]\d$/;
  if (!hora.test(h.desde) || !hora.test(h.hasta)) throw new Error('La hora no es válida.');
  if (h.desde >= h.hasta) throw new Error('La hora de término debe ser posterior a la de inicio.');
  return { dias, desde: h.desde, hasta: h.hasta };
}

function leer(texto) {
  try { return normalizarHorario(JSON.parse(texto)); } catch { return null; }
}
export const horarioServidor = () => leer(getSettings().horarioServidor) || HORARIO_DEFECTO;

/** Ventana del bot de la empresa en curso; sin ventana propia, usa el horario del servidor. */
export const horarioBot = () => leer(getSettings().horarioBot) || horarioServidor();

/** Lanza un error si la ventana del bot queda fuera del horario del servidor. */
export function validarVentanaBot(h) {
  const v = normalizarHorario(h);
  const s = horarioServidor();
  if (v.dias.some(d => !s.dias.includes(d)) || v.desde < s.desde || v.hasta > s.hasta) {
    throw new Error(`La ventana del bot debe quedar dentro del horario del servidor (${s.desde} a ${s.hasta}).`);
  }
  return v;
}

const minutos = hhmm => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3));

/** Indica si `ahora` cae en el horario, dejando libres los últimos `margenMin` minutos. */
export function dentroDeHorario(h, ahora = new Date(), margenMin = 0) {
  const m = ahora.getHours() * 60 + ahora.getMinutes();
  return h.dias.includes(ahora.getDay()) && m >= minutos(h.desde) && m < minutos(h.hasta) - margenMin;
}

/** Horas de encendido de un mes completo ('AAAA-MM') según el horario. */
export function horasDelMes(h, periodo) {
  const [anio, mes] = periodo.split('-').map(Number);
  const dias = new Date(anio, mes, 0).getDate();
  let n = 0;
  for (let d = 1; d <= dias; d++) if (h.dias.includes(new Date(anio, mes - 1, d).getDay())) n++;
  return n * (minutos(h.hasta) - minutos(h.desde)) / 60;
}
