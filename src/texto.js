// Coincidencia de palabras clave, común al buscador del sitio (scraper.js) y al catálogo de la API (catalogo.js).
/* El buscador del sitio trae las licitaciones que tengan CUALQUIERA de las palabras (con "de" en la búsqueda
   trae casi todas). Por eso se usan solo las palabras con significado y se exige que estén TODAS en el nombre
   o la descripción, sin importar tildes, mayúsculas, orden ni plurales simples ("caminos" encuentra "camino"). */
const VACIAS = new Set(['de', 'del', 'la', 'las', 'el', 'los', 'y', 'e', 'o', 'u', 'a', 'al', 'en', 'para', 'por', 'con',
  'sin', 'un', 'una', 'unos', 'unas', 'que', 'se', 'su', 'sus', 'lo', 'le', 'les', 'sobre', 'entre', 'hasta', 'desde']);
export const normalizar = t => String(t || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
export function terminosDe(keyword) {
  const palabras = normalizar(keyword).split(/[^a-z0-9ñ]+/).filter(p => p && !VACIAS.has(p));
  return palabras.length ? palabras : normalizar(keyword).split(/\s+/).filter(Boolean);
}
const raiz = p => p.length > 4 ? p.replace(/(es|s)$/, '') : p;
/** ¿El texto ya normalizado contiene todos los términos? */
export const contieneTodos = (terminos, textoNormalizado) => terminos.every(t => textoNormalizado.includes(raiz(t)));
export const cumple = (terminos, it) => contieneTodos(terminos, normalizar(`${it.nombre} ${it.descripcion}`));
