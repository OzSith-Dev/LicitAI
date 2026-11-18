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
// Versión de un archivo de public/ (su fecha de modificación): va en la dirección para que, tras una
// actualización, el navegador y Cloudflare pidan el archivo nuevo en vez de usar su copia guardada.
const version = archivo => { try { return Math.round(fs.statSync(path.resolve('public', archivo)).mtimeMs / 1000).toString(36); } catch { return '0'; } };

export function paginaConMarca(archivo) {
  return fs.readFileSync(path.resolve('public', archivo), 'utf8').replaceAll('LicitAI', APP_NOMBRE_HTML)
    .replace(/(src|href)="(app\.js|login\.js|styles\.css)"/g, (m, attr, f) => `${attr}="${f}?v=${version(f)}"`);
}
