/**
 * Extracción del presupuesto máximo/disponible de una licitación.
 *
 * Capas, de la más confiable a la menos:
 *   1. Ficha de Mercado Público ("Monto Total Estimado", "Presupuesto", "Monto disponible").
 *   2. Documentos: se extrae el texto (PDF, DOCX, ZIP con ellos), se buscan todos los montos y se
 *      puntúa el contexto de cada uno (frases como "presupuesto disponible" suman; "multa",
 *      "garantía" o "1.000 UTM" restan).
 *   3. Claude (opcional, con API key): si la ficha no trae el monto y los documentos no dan un
 *      ganador claro, se le envían solo los mejores fragmentos para que elija y normalice.
 */
import fs from 'node:fs';
import path from 'node:path';
import JSZip from 'jszip';
import mammoth from 'mammoth';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { z } from 'zod';
import { getLicitacion, getSettings, setPresupuesto } from './db.js';

const MAX_PDF_PAGES = 150;

/* ---------------- Extracción de texto ---------------- */

async function pdfText(data) {
  const task = getDocument({ data: new Uint8Array(data), verbosity: 0, isEvalSupported: false });
  try {
    const doc = await task.promise;
    const pages = [];
    for (let i = 1; i <= Math.min(doc.numPages, MAX_PDF_PAGES); i++) {
      const content = await (await doc.getPage(i)).getTextContent();
      pages.push(content.items.map(it => it.str).join(' '));
    }
    return pages.join('\n');
  } finally {
    await task.destroy();
  }
}

// Los ZIP creados en Windows guardan los nombres en CP850, no en UTF-8
const CP850 = { 0x81: 'ü', 0x82: 'é', 0x90: 'É', 0xA0: 'á', 0xA1: 'í', 0xA2: 'ó', 0xA3: 'ú', 0xA4: 'ñ', 0xA5: 'Ñ', 0xA6: 'ª', 0xA7: 'º', 0xB5: 'Á', 0xD6: 'Í', 0xE0: 'Ó', 0xE9: 'Ú' };
function decodeZipName(bytes) {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { return Array.from(bytes, b => (b < 0x80 ? String.fromCharCode(b) : CP850[b] || '?')).join(''); }
}

async function textFromBuffer(name, data) {
  const ext = path.extname(name).toLowerCase();
  if (ext === '.pdf') return [{ nombre: name, texto: await pdfText(data) }];
  if (ext === '.docx') return [{ nombre: name, texto: (await mammoth.extractRawText({ buffer: data })).value }];
  if (ext === '.txt') return [{ nombre: name, texto: data.toString('utf8') }];
  if (ext === '.zip') {
    const zip = await JSZip.loadAsync(data, { decodeFileName: decodeZipName });
    const out = [];
    for (const entry of Object.values(zip.files)) {
      if (entry.dir || !/\.(pdf|docx|txt)$/i.test(entry.name)) continue;
      try { out.push(...await textFromBuffer(`${name} › ${path.basename(entry.name)}`, await entry.async('nodebuffer'))); }
      catch { /* un archivo dañado dentro del zip no detiene el resto */ }
    }
    return out;
  }
  return [];
}

/** Devuelve [{ nombre, texto }] (un ZIP puede aportar varios). */
export async function extraerTexto(filePath, nombre = path.basename(filePath)) {
  try {
    return await textFromBuffer(nombre, fs.readFileSync(filePath));
  } catch {
    return [];
  }
}

/* ---------------- Montos y puntuación ---------------- */

// $40.000.000 | $ 40.000.000,50 | 40.000.000.- | 1.234,5 UF | 500 UTM | $40 millones
const MONTO_RE = new RegExp([
  String.raw`(?<pesos>\$\s*(?<p>\d{1,3}(?:[.\s]\d{3})+(?:,\d{1,2})?|\d{4,}(?:,\d{1,2})?))(?!\d)`,
  String.raw`(?<millones>\$?\s*(?<m>\d{1,4}(?:,\d{1,3})?)\s*millones)`,
  String.raw`(?<puntos>(?<!\d)(?<q>\d{1,3}(?:\.\d{3}){2,}(?:,\d{1,2})?)(?!\d)\s*(?:\.-|-\.|pesos|CLP))`,
  String.raw`(?<uf>(?<u>\d{1,3}(?:\.\d{3})*(?:,\d{1,4})?|\d+(?:,\d{1,4})?)\s*(?:UF|U\.F\.)(?![a-z]))`,
  String.raw`(?<utm>(?<t>\d{1,3}(?:\.\d{3})*(?:,\d{1,2})?|\d+)\s*(?:UTM|U\.T\.M\.))`,
].join('|'), 'gi');

const num = s => Number(s.replace(/[.\s]/g, '').replace(',', '.'));

// [patrón, peso] buscados en el contexto previo (y algunos posteriores) al monto
const POSITIVOS = [
  [/presupuesto\s+(m[aá]ximo|disponible|oficial|referencial|estimado|asignado|total|autorizado)/i, 12],
  [/(dispondr[aá]|dispone|cuenta)\s+(de|con)\s+(un\s+)?presupuesto/i, 12],
  [/disponibilidad\s+presupuestaria/i, 9],
  [/monto\s+(total\s+)?(m[aá]ximo|disponible|estimado|referencial|asignado)/i, 10],
  [/monto\s+total\s+(del\s+contrato|de\s+la\s+contrataci[oó]n)/i, 8],
  [/montos?\s+de\s+la\s+contrataci[oó]n/i, 8],
  [/estimaci[oó]n\s+en\s+base\s+a/i, 9],
  [/valor\s+(m[aá]ximo|referencial|estimado|total\s+(del\s+contrato|de\s+la\s+contrataci[oó]n))/i, 8],
  [/precio\s+(m[aá]ximo|referencial|tope)/i, 6],
  [/asciende\s+a(\s+la\s+(suma|cantidad)\s+de)?\s*$/i, 7],
  [/no\s+podr[aá]n?\s+(exceder|superar|sobrepasar)/i, 6],
  [/(ofertas?|propuestas?)\s+que\s+(superen|excedan|sobrepasen)/i, 6],
  [/presupuesto/i, 5],
  [/financiamiento|imputaci[oó]n/i, 2],
];
const POSTERIORES = [
  [/impuestos?\s+incluidos|iva\s+incluido|con\s+todos\s+los\s+impuestos/i, 3],
  [/^\s*\.?-?\s*\(\s*[a-záéíóúñ ]+(pesos|millones)/i, 3], // "$40.000.000.- (cuarenta millones de pesos)"
];
const NEGATIVOS = [
  [/multas?\b/i, -12],
  [/garant[ií]as?|boletas?|fiel\s+cumplimiento|seriedad\s+de\s+la\s+oferta|p[oó]lizas?|vale\s+vista/i, -12],
  [/por\s+(cada\s+)?d[ií]a|diari[ao]s?/i, -6],
  [/patrimonio|capital|facturaci[oó]n|ventas\s+anuales|experiencia|seguro/i, -7],
  [/(inferior|superior|igual|mayor|menor)\s+(o\s+igual\s+)?a\s*$/i, -9],
  [/(remuneraci[oó]n|sueldo|honorarios?)\s/i, -4],
  [/sanci[oó]n|indemnizaci[oó]n|penalidad/i, -8],
];
// Montos "de reglamento" que casi nunca son el presupuesto
const UMBRALES_UTM = new Set([100, 1000, 2000, 5000]);

function puntuar(antes, despues, monto) {
  let score = 0;
  const cerca = antes.slice(-140);
  for (const [re, w] of POSITIVOS) {
    if (re.test(cerca)) { score += w; break; } // el más específico que aparezca cerca
  }
  if (!score) for (const [re, w] of POSITIVOS) if (re.test(antes)) { score += Math.round(w / 2); break; }
  for (const [re, w] of POSTERIORES) if (re.test(despues)) score += w;
  for (const [re, w] of NEGATIVOS) if (re.test(cerca)) score += w;
  if (monto.moneda === 'UTM' && UMBRALES_UTM.has(monto.valor)) score -= 10;
  if (monto.moneda === 'CLP' && monto.valor < 500000) score -= 8;
  return score;
}

function pesoDocumento(nombre) {
  if (/bases|aprueba|resoluci|res\.?\s|rex|llamado|t[eé]rminos\s+de\s+referencia/i.test(nombre)) return 2;
  if (/formato|formulario|anexo\s+econ|declaraci/i.test(nombre)) return -2; // plantillas con "$____"
  return 0;
}

/** Todas las menciones de montos en un texto, con puntaje y cita. */
export function candidatosEnTexto(texto, documento) {
  const plano = texto.replace(/\s+/g, ' ');
  const out = [];
  for (const m of plano.matchAll(MONTO_RE)) {
    const g = m.groups;
    let monto;
    if (g.pesos) monto = { valor: num(g.p), moneda: 'CLP' };
    else if (g.millones) monto = { valor: Math.round(num(g.m) * 1e6), moneda: 'CLP' };
    else if (g.puntos) monto = { valor: num(g.q), moneda: 'CLP' };
    else if (g.uf) monto = { valor: num(g.u), moneda: 'UF' };
    else if (g.utm) monto = { valor: num(g.t), moneda: 'UTM' };
    if (!monto || !Number.isFinite(monto.valor) || monto.valor <= 0) continue;
    const antes = plano.slice(Math.max(0, m.index - 260), m.index);
    const despues = plano.slice(m.index + m[0].length, m.index + m[0].length + 120);
    const score = puntuar(antes, despues, monto) + pesoDocumento(documento);
    out.push({
      ...monto, score, documento,
      cita: (antes.slice(-180) + m[0] + despues.slice(0, 90)).trim(),
      impuestos: /impuestos?\s+incluidos|iva\s+incluido|con\s+todos\s+los\s+impuestos/i.test(antes.slice(-80) + despues)
        ? 'incluidos' : /m[aá]s\s+iva|\+\s*iva|neto|sin\s+iva|exento/i.test(antes.slice(-60) + despues.slice(0, 60)) ? 'excluidos' : null,
    });
  }
  return out;
}

/** Agrupa menciones del mismo valor: la repetición en varios lugares suma confianza. */
export function rankear(candidatos) {
  const grupos = new Map();
  for (const c of candidatos.filter(c => c.score > 0)) {
    const key = `${c.moneda}:${c.valor}`;
    const g = grupos.get(key);
    if (!g) grupos.set(key, { ...c, menciones: 1, total: c.score });
    else {
      g.menciones++;
      g.total += Math.min(4, c.score / 3);
      if (c.score > g.score) Object.assign(g, { score: c.score, cita: c.cita, documento: c.documento });
      g.impuestos ??= c.impuestos;
    }
  }
  return [...grupos.values()].sort((a, b) => b.total - a.total);
}

function confianza(rank) {
  const [a, b] = rank;
  if (!a) return null;
  const margen = a.total - (b?.total ?? 0);
  if (a.total >= 16 && margen >= 6) return 'alta';
  if (a.total >= 10 && margen >= 3) return 'media';
  return 'baja';
}

/* ---------------- Ficha ---------------- */

export function desdeFicha(detalle = {}, montoListado = '') {
  const campos = ['Monto Total Estimado', 'Presupuesto', 'Monto Estimado', 'Monto disponible', 'Monto total disponible'];
  for (const campo of campos) {
    const raw = detalle[campo];
    if (!raw) continue;
    const valor = Number(String(raw).replace(/[^\d,]/g, '').replace(',', '.'));
    if (valor > 0) {
      const just = detalle['Justificación del monto estimado'] || '';
      return {
        valor, moneda: /UF\b/.test(raw) ? 'UF' : 'CLP', fuente: 'ficha', confianza: 'alta',
        documento: `Ficha: ${campo}`, cita: just || `${campo}: ${raw}`,
        impuestos: /impuestos?\s+incluidos|iva\s+incluido/i.test(just) ? 'incluidos' : null,
      };
    }
  }
  // Tarjeta del listado: "Monto disponible $3.886.503" / "Monto estimado $1.109.970"
  const m = montoListado.match(/\$\s*([\d.]+)/);
  if (m && num(m[1]) > 0) {
    return { valor: num(m[1]), moneda: 'CLP', fuente: 'ficha', confianza: 'alta', documento: 'Listado de búsqueda', cita: montoListado, impuestos: null };
  }
  return null;
}

/* ---------------- Claude (opcional) ---------------- */

const ResultadoIA = z.object({
  encontrado: z.boolean(),
  monto: z.number().nullable(),
  moneda: z.enum(['CLP', 'UF', 'UTM', 'USD']).nullable(),
  impuestos: z.enum(['incluidos', 'excluidos', 'no_indica']),
  tipo: z.string().describe('Cómo lo llama el documento, p. ej. "presupuesto disponible", "monto estimado"'),
  fragmento: z.number().int().nullable().describe('Número del fragmento del que sale el monto'),
  confianza: z.enum(['alta', 'media', 'baja']),
  razon: z.string(),
});

const SYSTEM_IA = `Eres un analista de licitaciones públicas chilenas (Mercado Público).
Recibes fragmentos de las bases y anexos de UNA licitación, cada uno con un monto detectado.
Identifica el presupuesto máximo/disponible de la contratación: el tope que la entidad tiene para pagar
por el contrato completo. Puede aparecer como "presupuesto disponible", "presupuesto máximo", "monto
estimado", "monto total estimado", "valor referencial", "disponibilidad presupuestaria", "estimación en
base a", "montos de la contratación", "no podrá exceder", etc.
No es presupuesto: multas, garantías (seriedad, fiel cumplimiento), pólizas, umbrales legales en UTM
("igual o superior a 1.000 UTM"), requisitos de patrimonio/facturación, precios unitarios ni montos de ejemplo.
Si hay montos por ítem o por año y también un total, devuelve el total. Si ningún fragmento indica el
presupuesto con claridad, responde encontrado=false. No inventes montos que no estén en los fragmentos.`;

export async function arbitrarConIA({ apiKey, modelo, licitacion, rank }) {
  const client = new Anthropic({ apiKey, maxRetries: 2, timeout: 120_000 });
  const fragmentos = rank.slice(0, 12).map((c, i) =>
    `[${i + 1}] Documento: ${c.documento}\nMonto detectado: ${c.valor} ${c.moneda} (aparece ${c.menciones} vez/veces)\n«${c.cita}»`).join('\n\n');
  const response = await client.messages.parse({
    model: modelo,
    max_tokens: 4000,
    output_config: { effort: 'low', format: zodOutputFormat(ResultadoIA) },
    system: SYSTEM_IA,
    messages: [{
      role: 'user',
      content: `Licitación ${licitacion.id}: ${licitacion.nombre}\n${licitacion.descripcion || ''}\n\nFragmentos:\n\n${fragmentos}`,
    }],
  });
  if (response.stop_reason === 'refusal') throw new Error('El modelo rechazó la solicitud.');
  const r = response.parsed_output;
  if (!r) throw new Error('Respuesta sin formato válido.');
  if (!r.encontrado || !r.monto) return null;
  const origen = r.fragmento ? rank[r.fragmento - 1] : rank.find(c => c.valor === r.monto);
  return {
    valor: r.monto, moneda: r.moneda || 'CLP', fuente: 'ia', confianza: r.confianza,
    documento: origen?.documento || null, cita: origen?.cita || r.razon,
    impuestos: r.impuestos === 'no_indica' ? null : r.impuestos, tipo: r.tipo,
  };
}

const MAX_PDF_IA_BYTES = 30 * 1024 * 1024;

/** Último recurso: Claude lee directamente un PDF escaneado (sin texto extraíble). */
export async function leerPdfConIA({ apiKey, modelo, licitacion, archivo }) {
  const client = new Anthropic({ apiKey, maxRetries: 2, timeout: 300_000 });
  const data = fs.readFileSync(archivo.local_path).toString('base64');
  const response = await client.messages.parse({
    model: modelo,
    max_tokens: 4000,
    output_config: { effort: 'low', format: zodOutputFormat(ResultadoIA) },
    system: SYSTEM_IA,
    messages: [{
      role: 'user',
      content: [
        { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } },
        { type: 'text', text: `Licitación ${licitacion.id}: ${licitacion.nombre}\nEl documento adjunto ("${archivo.nombre}") es parte de sus bases. No hay fragmentos numerados: deja "fragmento" en null y explica en "razon" dónde aparece el monto (sección o página) citando la frase.` },
      ],
    }],
  });
  if (response.stop_reason === 'refusal') throw new Error('El modelo rechazó la solicitud.');
  const r = response.parsed_output;
  if (!r) throw new Error('Respuesta sin formato válido.');
  if (!r.encontrado || !r.monto) return null;
  return {
    valor: r.monto, moneda: r.moneda || 'CLP', fuente: 'ia', confianza: r.confianza,
    documento: archivo.nombre, cita: r.razon, impuestos: r.impuestos === 'no_indica' ? null : r.impuestos, tipo: r.tipo,
  };
}

/* ---------------- Orquestación ---------------- */

/**
 * Calcula el presupuesto de una licitación.
 * @param lic      fila de licitación (id, nombre, descripcion, monto, detalle)
 * @param archivos [{ nombre, local_path }]
 * @param ia       { apiKey, modelo } o null para no usar Claude
 */
export async function calcularPresupuesto(lic, archivos, ia, log = () => {}) {
  const ficha = desdeFicha(lic.detalle, lic.monto || '');

  const candidatos = [];
  const escaneados = [];
  for (const a of archivos) {
    if (!a.local_path || !fs.existsSync(a.local_path)) continue;
    const textos = await extraerTexto(a.local_path, a.nombre);
    const chars = textos.reduce((n, t) => n + t.texto.trim().length, 0);
    // PDF casi sin texto para su tamaño = escaneado (imágenes)
    const kb = fs.statSync(a.local_path).size / 1024;
    if (/\.pdf$/i.test(a.nombre) && (chars < 200 || (kb > 300 && chars < 2000))) escaneados.push(a);
    for (const t of textos) candidatos.push(...candidatosEnTexto(t.texto, t.nombre));
  }
  const rank = rankear(candidatos);
  const conf = confianza(rank);
  const top = rank.filter(c => c.total >= 5).slice(0, 5).map(({ valor, moneda, total, menciones, documento, cita, impuestos }) =>
    ({ valor, moneda, puntaje: Math.round(total), menciones, documento, cita, impuestos }));

  let resultado = ficha;
  let nota = null;
  if (ficha) {
    // Si los documentos apuntan con fuerza a otro valor, se avisa (p. ej. ficha sin IVA y bases con IVA)
    const best = rank[0];
    if (best && (conf === 'alta' || conf === 'media') && best.moneda === ficha.moneda && Math.abs(best.valor - ficha.valor) / ficha.valor > 0.02) {
      nota = `Los documentos indican ${best.moneda} ${best.valor.toLocaleString('es-CL')}`;
    }
  } else if (rank.length && conf === 'alta') {
    resultado = { ...rank[0], fuente: 'documento', confianza: conf };
  } else if (ia?.apiKey && rank.length) {
    try {
      resultado = await arbitrarConIA({ apiKey: ia.apiKey, modelo: ia.modelo, licitacion: lic, rank });
      if (resultado) log(`   🤖 Claude eligió ${resultado.moneda} ${resultado.valor.toLocaleString('es-CL')} (${resultado.confianza})`);
    } catch (e) {
      log(`   ✗ Claude: ${e.message}`);
      resultado = null;
    }
    if (!resultado) resultado = { ...rank[0], fuente: 'documento', confianza: 'baja' };
  } else if (rank.length) {
    resultado = { ...rank[0], fuente: 'documento', confianza: conf };
  }

  // Sin monto y con PDFs escaneados: Claude lee el más probable (bases/resolución primero)
  if (!resultado && escaneados.length && ia?.apiKey) {
    const pdf = escaneados
      .filter(a => fs.statSync(a.local_path).size <= MAX_PDF_IA_BYTES)
      .sort((a, b) => pesoDocumento(b.nombre) - pesoDocumento(a.nombre))[0];
    if (pdf) {
      try {
        log(`   🤖 Claude leyendo PDF escaneado: ${pdf.nombre}`);
        resultado = await leerPdfConIA({ apiKey: ia.apiKey, modelo: ia.modelo, licitacion: lic, archivo: pdf });
      } catch (e) {
        log(`   ✗ Claude: ${e.message}`);
      }
    }
  }

  if (!resultado && escaneados.length) {
    nota = `${escaneados.length} PDF escaneado(s) sin texto` + (ia?.apiKey ? '' : '; configura la API de Claude para leerlos');
  }
  return { resultado, candidatos: top, nota };
}

/* ---------------- Integración con la base de datos ---------------- */

export function configIA() {
  const s = getSettings();
  const apiKey = s.anthropicApiKey || process.env.ANTHROPIC_API_KEY || '';
  return apiKey ? { apiKey, modelo: s.iaModelo || 'claude-opus-5-5' } : null;
}

/** Recalcula y guarda el presupuesto de una licitación con lo que haya en la ficha y en disco. */
export async function actualizarPresupuesto(id, log = () => {}) {
  const lic = getLicitacion(id);
  if (!lic) return null;
  const r = await calcularPresupuesto(lic, lic.documentos, configIA(), log);
  setPresupuesto(id, r);
  return r;
}
