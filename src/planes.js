// Planes de suscripción y sus límites. Cada empresa (organización) tiene su plan; el cobro en línea
// (Mercado Pago / Flow) actualizará el plan y su estado.
import { db, getKeywords, getOrganizacion } from './db.js';
import { orgId } from './contexto.js';

// null = sin límite. Precios referenciales en CLP mensuales (editables).
export const PLANES = {
  basico: { nombre: 'Básico', precio: 19990, usuarios: 1, palabras: 3, iaDia: 20, drive: false, descripcion: 'Para un profesional que sigue pocas búsquedas.' },
  pro: { nombre: 'Pro', precio: 49990, usuarios: 5, palabras: 15, iaDia: 200, drive: true, descripcion: 'Para equipos pequeños que postulan con frecuencia.' },
  empresa: { nombre: 'Empresa', precio: null, usuarios: null, palabras: null, iaDia: null, drive: true, descripcion: 'Sin límites, soporte y configuración a medida.' },
};
export const ESTADOS_PLAN = { prueba: 'En prueba', activa: 'Activa', vencida: 'Vencida', cancelada: 'Cancelada', suspendida: 'Suspendida' };

/** Plan de la empresa en curso (o de la indicada). */
export function getPlan(id) {
  const o = getOrganizacion(id ?? orgId());
  const planId = PLANES[o?.plan] ? o.plan : 'pro';
  return { id: planId, ...PLANES[planId], estado: ESTADOS_PLAN[o?.plan_estado] ? o.plan_estado : 'activa', vence: o?.plan_vence || null };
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
    ? { usuarios: 'usuario activo', palabras: 'palabra clave', iaDia: 'consulta de IA por día' }[tipo]
    : { usuarios: 'usuarios activos', palabras: 'palabras clave', iaDia: 'consultas de IA por día' }[tipo];
  throw new Error(`Tu plan ${plan.nombre} permite hasta ${limite} ${que}. Cambia de plan para agregar más.`);
}

export function usoPlan(usuariosActivos) {
  return { usuarios: usuariosActivos, palabras: getKeywords().length };
}
