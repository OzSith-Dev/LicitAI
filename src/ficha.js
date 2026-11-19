// Lectura de la ficha pública de una licitación (la misma página que ve cualquier visitante, sin verificación)
// para saber cuántos documentos tiene como mínimo. La API no informa los adjuntos y la ventana «Ver adjuntos»
// pasa por reCAPTCHA; en cambio, la sección «4. Antecedentes para incluir en la oferta» de la ficha enlaza cada
// anexo que el comprador asoció (bases incluidas, cuando las asocia). Comprobado el 19-11-2026 en dos
// licitaciones: cada enlace distinto es un archivo distinto y todos están en la ventana de adjuntos, que puede
// tener más. Por eso el número es un piso («3+ docs»), no el total.
import { db } from './db.js';
import { APP_NOMBRE } from './marca.js';

const FICHA = 'https://www.mercadopublico.cl/Procurement/Modules/RFB/DetailsAcquisition.aspx?idlicitacion=';
const PAUSA_MS = 3000;       // entre fichas: sin apuro
const POR_PASADA = 40;       // fichas por sincronización
const REINTENTO_DIAS = 2;    // una ficha que no se pudo leer se vuelve a intentar después de este plazo
const sleep = ms => new Promise(r => setTimeout(r, ms));
const ahora = () => new Date().toLocaleString('sv-SE').replace(' ', 'T');

if (!db.prepare('PRAGMA table_info(mp_licitaciones)').all().some(c => c.name === 'anexos_ficha')) {
  db.exec('ALTER TABLE mp_licitaciones ADD COLUMN anexos_ficha INTEGER');     // anexos enlazados en la ficha (mínimo de documentos)
  db.exec('ALTER TABLE mp_licitaciones ADD COLUMN anexos_ficha_at TEXT');     // cuándo se leyó la ficha
}

/** Cuántos anexos distintos enlaza la ficha de una licitación; null si la ficha no se pudo leer. */
export async function anexosDeFicha(codigo) {
  try {
    // Se identifica como LicitAI: es una lectura automática y no pretende pasar por una persona
    const r = await fetch(FICHA + encodeURIComponent(codigo), { headers: { 'User-Agent': `${APP_NOMBRE}/1.0 (+https://licitai.omnisoft.cl)` }, signal: AbortSignal.timeout(40_000) });
    if (!r.ok) return null;
    const html = await r.text();
    if (!html.includes('lblNumLicitacion')) return null;   // no es la ficha (página de error o de espera)
    return new Set([...html.matchAll(/VerAntecedentes\.aspx\?enc=([^"'&]+)/g)].map(m => m[1])).size;
  } catch { return null; }
}

/**
 * Completa el mínimo de documentos de las licitaciones vigentes que alguna empresa tiene en su listado y cuyo
 * total aún no se conoce. Devuelve cuántas fichas leyó.
 */
export async function completarAnexosFicha(log = () => {}) {
  const limite = new Date(Date.now() - REINTENTO_DIAS * 86400000).toLocaleString('sv-SE').replace(' ', 'T');
  const pendientes = db.prepare(`SELECT DISTINCT l.id FROM licitaciones l JOIN mp_licitaciones c ON c.codigo = l.id
    WHERE COALESCE(l.modalidad, 'licitacion') = 'licitacion' AND l.papelera_desde IS NULL AND l.adjuntos_total IS NULL
      AND COALESCE(l.estado_codigo, 5) = 5 AND c.anexos_ficha IS NULL AND (c.anexos_ficha_at IS NULL OR c.anexos_ficha_at < ?)
    ORDER BY l.fecha_cierre LIMIT ?`).all(limite, POR_PASADA).map(f => f.id);
  let leidas = 0;
  for (const id of pendientes) {
    const n = await anexosDeFicha(id);
    db.prepare('UPDATE mp_licitaciones SET anexos_ficha = ?, anexos_ficha_at = ? WHERE codigo = ?').run(n, ahora(), id);
    if (n !== null) leidas++;
    await sleep(PAUSA_MS);
  }
  if (pendientes.length) log(`Fichas: ${leidas} de ${pendientes.length} leídas para conocer el mínimo de documentos`);
  return leidas;
}

/** Mínimo de documentos conocido por la ficha, para las licitaciones indicadas: { [id]: n }. */
export function anexosFichaDe(ids) {
  if (!ids.length) return {};
  const filas = db.prepare(`SELECT codigo, anexos_ficha FROM mp_licitaciones WHERE anexos_ficha IS NOT NULL AND codigo IN (${ids.map(() => '?').join(', ')})`).all(...ids);
  return Object.fromEntries(filas.map(f => [f.codigo, f.anexos_ficha]));
}
