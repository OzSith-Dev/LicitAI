// Nombre que ve el usuario (títulos, pantalla de acceso, correos). Cada copia por cliente lo define
// con APP_NOMBRE en .env; en el maestro es LicitAI.
import fs from 'node:fs';
import path from 'node:path';

// MULTIEMPRESA=false: instalación para una sola empresa (copia por cliente): sin "Empresas clientes", planes
// ni registro público; el administrador solo gestiona sus usuarios.
export const MULTIEMPRESA = process.env.MULTIEMPRESA !== 'false';
export const APP_NOMBRE = (process.env.APP_NOMBRE || '').trim() || 'LicitAI';
const APP_NOMBRE_HTML = APP_NOMBRE.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Página de public/ con "LicitAI" reemplazado por el nombre de la app. */
export function paginaConMarca(archivo) {
  return fs.readFileSync(path.resolve('public', archivo), 'utf8').replaceAll('LicitAI', APP_NOMBRE_HTML);
}
