// Consumo y ganancia por empresa (panel del propietario). El VPS es compartido: su costo del mes se reparte
// según los minutos de bot de cada empresa. La IA se calcula con los tokens registrados en ia_uso.
import { db, getSettings, setSetting, listOrganizaciones } from './db.js';
import { PLANES, getPlan } from './planes.js';
import { horarioServidor, horasDelMes } from './horario.js';

db.exec(`CREATE TABLE IF NOT EXISTS gastos_empresa (
  id INTEGER PRIMARY KEY AUTOINCREMENT, org_id INTEGER NOT NULL, periodo TEXT NOT NULL, descripcion TEXT NOT NULL, monto REAL NOT NULL
)`);
if (!db.prepare('PRAGMA table_info(organizaciones)').all().some(c => c.name === 'precio_mensual')) {
  db.exec('ALTER TABLE organizaciones ADD COLUMN precio_mensual INTEGER');   // precio pactado; sin él rige el del plan
}

// CLP. La IA, por millón de tokens; la comisión, en % del ingreso
const COSTOS_DEFECTO = { vpsHora: 0, vpsFijoMes: 0, iaEntrada: 0, iaSalida: 0, comisionPct: 0 };

export function getCostos() {
  try { return { ...COSTOS_DEFECTO, ...JSON.parse(getSettings().costos) }; } catch { return { ...COSTOS_DEFECTO }; }
}
export function setCostos(b) {
  const c = {};
  for (const k of Object.keys(COSTOS_DEFECTO)) c[k] = Math.max(0, Number(b?.[k]) || 0);
  setSetting('costos', JSON.stringify(c));
}

const validarPeriodo = p => {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(String(p))) throw new Error('El mes no es válido.');
  return p;
};
const porOrg = filas => new Map(filas.map(f => [f.org_id, f]));

export function setPrecioEmpresa(id, precio) {
  const v = precio === null || precio === '' ? null : Math.max(0, Math.round(Number(precio) || 0));
  db.prepare('UPDATE organizaciones SET precio_mensual = ? WHERE id = ?').run(v, id);
}
export const listGastos = (org, periodo) => db.prepare('SELECT id, descripcion, monto FROM gastos_empresa WHERE org_id = ? AND periodo = ? ORDER BY id')
  .all(org, validarPeriodo(periodo));
export function agregarGasto(org, { periodo, descripcion, monto }) {
  const texto = String(descripcion || '').trim();
  const valor = Number(monto);
  if (!texto) throw new Error('Escribe una descripción.');
  if (!(valor > 0)) throw new Error('El monto debe ser mayor que cero.');
  db.prepare('INSERT INTO gastos_empresa (org_id, periodo, descripcion, monto) VALUES (?, ?, ?, ?)').run(org, validarPeriodo(periodo), texto, valor);
}
export const eliminarGasto = id => db.prepare('DELETE FROM gastos_empresa WHERE id = ?').run(id);

/** Resumen de un mes ('AAAA-MM'): por empresa y total. El costo del VPS es el del mes completo según el horario. */
export function consumoEmpresas(periodo) {
  validarPeriodo(periodo);
  const c = getCostos();
  const [anio, mes] = periodo.split('-').map(Number);
  const bot = porOrg(db.prepare(`SELECT org_id, SUM((julianday(fin) - julianday(inicio)) * 1440) AS minutos
    FROM ejecuciones WHERE fin IS NOT NULL AND substr(inicio, 1, 7) = ? GROUP BY org_id`).all(periodo));
  const ia = porOrg(db.prepare(`SELECT org_id, COUNT(*) AS consultas, SUM(tokens_entrada) AS entrada, SUM(tokens_salida) AS salida
    FROM ia_uso WHERE ts >= ? AND ts < ? GROUP BY org_id`).all(new Date(anio, mes - 1, 1).getTime(), new Date(anio, mes, 1).getTime()));
  const gastos = porOrg(db.prepare('SELECT org_id, SUM(monto) AS total FROM gastos_empresa WHERE periodo = ? GROUP BY org_id').all(periodo));

  const horas = horasDelMes(horarioServidor(), periodo);
  const vpsTotal = horas * c.vpsHora + c.vpsFijoMes;
  const minutosTotal = [...bot.values()].reduce((n, b) => n + b.minutos, 0);

  // La empresa del propietario no paga el plan: solo cuenta si se le pactó un precio
  const propias = new Set(db.prepare('SELECT DISTINCT org_id FROM usuarios WHERE es_propietario = 1').all().map(r => r.org_id));
  const empresas = listOrganizaciones().map(o => {
    const minutos = bot.get(o.id)?.minutos || 0;
    const u = ia.get(o.id);
    const ingreso = o.plan_estado === 'activa' ? (o.precio_mensual ?? (propias.has(o.id) ? 0 : PLANES[o.plan]?.precio ?? 0)) : 0;
    const plan = getPlan(o.id);
    const vps = minutosTotal ? vpsTotal * minutos / minutosTotal : 0;
    const costoIa = ((u?.entrada || 0) * c.iaEntrada + (u?.salida || 0) * c.iaSalida) / 1e6;
    const comision = ingreso * c.comisionPct / 100;
    const otros = gastos.get(o.id)?.total || 0;
    return { id: o.id, nombre: o.nombre, precioMensual: o.precio_mensual, limMinutos: o.lim_minutos, limIa: o.lim_ia_mes, limDisco: o.lim_disco_gb,
      topeMinutos: plan.minutos, topeIa: plan.iaMes, ingreso, minutos: Math.round(minutos), vps: Math.round(vps),
      consultas: u?.consultas || 0, ia: Math.round(costoIa), comision: Math.round(comision), otros: Math.round(otros),
      ganancia: Math.round(ingreso - vps - costoIa - comision - otros) };
  });
  const suma = k => empresas.reduce((n, e) => n + e[k], 0);
  const vpsSinAsignar = minutosTotal ? 0 : Math.round(vpsTotal);   // mes sin ejecuciones: nadie lo absorbe
  return { periodo, costos: c, horas, vpsTotal: Math.round(vpsTotal), vpsSinAsignar, empresas,
    totales: { ingreso: suma('ingreso'), ia: suma('ia'), comision: suma('comision'), otros: suma('otros'), ganancia: suma('ganancia') - vpsSinAsignar } };
}
