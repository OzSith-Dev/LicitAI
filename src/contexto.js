// Empresa (organización) en curso. Cada petición web y cada ejecución del bot corre dentro de un contexto
// con su orgId; las funciones de datos lo leen de aquí para no mezclar la información de distintos clientes.
import { AsyncLocalStorage } from 'node:async_hooks';

const als = new AsyncLocalStorage();

/** Ejecuta fn dentro del contexto de la empresa indicada. */
export const conOrg = (orgId, fn) => als.run({ orgId: Number(orgId) }, fn);

/** Empresa en curso; error si se llama fuera de un contexto (evita escribir datos sin dueño). */
export function orgId() {
  const id = als.getStore()?.orgId;
  if (!id) throw new Error('Operación sin empresa asociada.');
  return id;
}

/** Empresa en curso o null (para lo que también funciona a nivel global). */
export const orgIdOpcional = () => als.getStore()?.orgId ?? null;
