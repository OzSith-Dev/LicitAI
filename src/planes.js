// Planes de suscripción y sus límites. Cada empresa (organización) tiene su plan; el cobro en línea
// (Mercado Pago / Flow) actualizará el plan y su estado.
import fs from 'node:fs';
import path from 'node:path';
import { db, getKeywords, getOrganizacion, carpetaAdjuntos } from './db.js';
import { orgId } from './contexto.js';

// Topes por empresa que define el propietario; sin valor rige el del plan (lo "a convenir" del plan Empresa)
const LIMITES_EMPRESA = { minutos: 'lim_minutos', iaMes: 'lim_ia_mes', discoGb: 'lim_disco_gb' };
const colsOrg = new Set(db.prepare('PRAGMA table_info(organizaciones)').all().map(c => c.name));
for (const col of Object.values(LIMITES_EMPRESA)) if (!colsOrg.has(col)) db.exec(`ALTER TABLE organizaciones ADD COLUMN ${col} INTEGER`);

// null = sin límite. Precios referenciales en CLP mensuales (editables). minutos: de bot al mes; iaMes: consultas al mes.
export const PLANES = {
  basico: { nombre: 'Básico', precio: 19990, usuarios: 1, palabras: 3, minutos: 300, iaMes: 40, discoGb: 5, drive: false, descripcion: 'Para un profesional que sigue pocas búsquedas.' },
  pro: { nombre: 'Pro', precio: 49990, usuarios: 5, palabras: 15, minutos: 1500, iaMes: 200, discoGb: 25, drive: true, descripcion: 'Para equipos pequeños que postulan con frecuencia.' },
  empresa: { nombre: 'Empresa', precio: 99990, desde: true, usuarios: null, palabras: null, minutos: 4000, iaMes: 400, discoGb: 60, drive: true, descripcion: 'Más capacidad, soporte y límites a convenir.' },
};
export const ESTADOS_PLAN = { prueba: 'En prueba', activa: 'Activa', vencida: 'Vencida', cancelada: 'Cancelada', suspendida: 'Suspendida' };

/** Plan de la empresa en curso (o de la indicada). */
export function getPlan(id) {
  const o = getOrganizacion(id ?? orgId());
  const planId = PLANES[o?.plan] ? o.plan : 'pro';
  const propios = Object.fromEntries(Object.entries(LIMITES_EMPRESA).filter(([, col]) => o?.[col] != null).map(([k, col]) => [k, o[col]]));
  return { id: planId, ...PLANES[planId], ...propios, estado: ESTADOS_PLAN[o?.plan_estado] ? o.plan_estado : 'activa', vence: o?.plan_vence || null };
}

/** Topes propios de una empresa; vacío vuelve al del plan. */
export function setLimitesEmpresa(id, limites) {
  for (const [k, col] of Object.entries(LIMITES_EMPRESA)) {
    if (limites[k] === undefined) continue;
    const v = limites[k] === null || limites[k] === '' ? null : Math.max(0, Math.round(Number(limites[k]) || 0));
    db.prepare(`UPDATE organizaciones SET ${col} = ? WHERE id = ?`).run(v, id);
  }
}

/** Cambia el plan de una empresa (solo el propietario del servicio; con el cobro en línea lo hará la pasarela). */
export function setPlan(id, { plan, estado, vence }) {
  if (plan !== undefined && !PLANES[plan]) throw new Error('Plan no válido.');
  if (estado !== undefined && !ESTADOS_PLAN[estado]) throw new Error('Estado no válido.');
  const o = getOrganizacion(id);
  if (!o) throw new Error('Empresa no encontrada.');
  db.prepare('UPDATE organizaciones SET plan = ?, plan_estado = ?, plan_vence = ? WHERE id = ?')
    .run(plan ?? o.plan, estado ?? o.plan_estado, vence !== undefined ? (vence || null) : o.plan_vence, id);
}

/** Lanza un error claro si la acción supera el límite del plan. */
export function verificarLimite(tipo, cantidadNueva) {
  const plan = getPlan();
  const limite = plan[tipo];
  if (limite == null || cantidadNueva <= limite) return;
  const que = limite === 1
    ? { usuarios: 'usuario activo', palabras: 'palabra clave' }[tipo]
    : { usuarios: 'usuarios activos', palabras: 'palabras clave' }[tipo];
  throw new Error(`Tu plan ${plan.nombre} permite hasta ${limite} ${que}. Cambia de plan para agregar más.`);
}

/** Inicio del mes en curso y del siguiente (los topes mensuales se renuevan el día 1). */
export function mesEnCurso(ahora = new Date()) {
  return { inicio: new Date(ahora.getFullYear(), ahora.getMonth(), 1).getTime(), fin: new Date(ahora.getFullYear(), ahora.getMonth() + 1, 1).getTime() };
}

const minutosDelMes = org => {
  const mes = new Date().toLocaleDateString('en-CA').slice(0, 7);
  return Math.round(db.prepare(`SELECT SUM((julianday(fin) - julianday(inicio)) * 1440) AS m FROM ejecuciones
    WHERE org_id = ? AND fin IS NOT NULL AND substr(inicio, 1, 7) = ?`).get(org, mes).m || 0);
};

/** Espacio de los adjuntos de la empresa, en GB. La empresa 1 usa la raíz: sus carpetas org-N son de las demás. */
function discoGb(org) {
  const base = carpetaAdjuntos(org);
  let bytes = 0;
  const sumar = dir => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory() && dir === base && org === 1 && /^org-\d+$/.test(e.name)) continue;
      const ruta = path.join(dir, e.name);
      if (e.isDirectory()) sumar(ruta);
      else if (e.isFile()) bytes += fs.statSync(ruta).size;
    }
  };
  sumar(base);
  return Math.round(bytes / 1e8) / 10;
}

export function usoPlan(usuariosActivos) {
  const org = orgId();
  const ia = db.prepare('SELECT COUNT(*) AS n FROM ia_uso WHERE org_id = ? AND ts >= ?').get(org, mesEnCurso().inicio).n;
  return { usuarios: usuariosActivos, palabras: getKeywords().length, minutos: minutosDelMes(org), ia, discoGb: discoGb(org) };
}

/** Lanza un error claro si la empresa ya usó sus minutos de bot del mes o su espacio. */
export function verificarConsumo() {
  const org = orgId();
  const plan = getPlan();
  if (plan.minutos != null && minutosDelMes(org) >= plan.minutos) {
    throw new Error(`Se usaron los ${plan.minutos} minutos de bot de este mes del plan ${plan.nombre}; se renuevan el día 1.`);
  }
  if (plan.discoGb != null && discoGb(org) >= plan.discoGb) {
    throw new Error(`Se llenaron los ${plan.discoGb} GB de adjuntos del plan ${plan.nombre}. Vacía la papelera o elimina licitaciones vencidas para seguir.`);
  }
}
