/**
 * Extracción del presupuesto máximo/disponible de una licitación.
 *
 * El monto que vale es el de los documentos (bases, resoluciones). Orden:
 *   1. Documentos: se extrae el texto (PDF, DOCX, ZIP con ellos), se buscan todos los montos y se
 *      puntúa el contexto de cada uno (frases como "presupuesto disponible" suman; "multa",
 *      "garantía" o "1.000 UTM" restan). Se acepta si hay un ganador claro (confianza alta) o si el
 *      mejor monto está junto a una frase del diccionario (frases aprendidas de la IA o agregadas a mano).
 *   2. IA (Claude o Gemini, si hay API key): si los documentos no son concluyentes, revisa los mejores
 *      fragmentos o, si no hay montos en el texto, lee el PDF principal completo. La frase que
 *      identifica se agrega al diccionario para la próxima vez.
 *   3. Ficha de Mercado Público ("Monto Total Estimado", "Presupuesto"): solo si ni los documentos
 *      ni la IA dan el monto, y siempre con confianza baja.
 */
import fs from 'node:fs';
import path from 'node:path';
import JSZip from 'jszip';
import mammoth from 'mammoth';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import {
  getLicitacion, setPresupuesto, listDiccionario, agregarFrase, registrarUsoFrase, normalizarFrase,
} from './db.js';
import { configIA, consultarFragmentos, consultarPdf } from './ia.js';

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
/* ---------------- Diccionario ---------------- */

const PESO_DICCIONARIO = 14;
const VARIANTES = { a: '[aá]', e: '[eé]', i: '[ií]', o: '[oó]', u: '[uúü]', n: '[nñ]' };

/** Frases del diccionario como expresiones regulares que ignoran tildes, mayúsculas y espacios extra. */
export function compilarDiccionario(filas = listDiccionario()) {
  return filas
    .map(f => ({
      id: f.id, texto: f.texto,
      re: new RegExp(f.frase.split(' ').map(p => [...p].map(ch => VARIANTES[ch] || ch.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')).join('')).join('[\\s,.:;-]+'), 'i'),
    }))
    .sort((a, b) => b.texto.length - a.texto.length); // la más específica primero
}

/** Valida y agrega al diccionario la frase que la IA identificó junto al monto. */
function aprenderFrase(ia, lic, resultado, log) {
  const texto = (resultado?.frase_clave || '').trim().replace(/\s+/g, ' ');
  const frase = normalizarFrase(texto);
  const palabras = frase.split(' ').filter(Boolean).length;
  if (!frase || palabras < 2 || palabras > 10 || /\d|\$/.test(frase)) return;
  if (NEGATIVOS.some(([re]) => re.test(frase))) return; // "monto de la garantía" no es presupuesto
  // Debe aparecer de verdad en el texto de donde salió el monto (si hay texto)
  if (resultado.cita && !normalizarFrase(resultado.cita).includes(frase)) return;
  const r = agregarFrase({ texto, origen: ia.proveedor, licitacion_id: lic.id, cita: resultado.cita });
  if (r.estado === 'agregada') log(`   📖 Frase agregada al diccionario: «${texto}»`);
}

// Montos "de reglamento" que casi nunca son el presupuesto
const UMBRALES_UTM = new Set([100, 1000, 2000, 5000]);

function puntuar(antes, despues, monto, diccionario) {
  let score = 0;
  const cerca = antes.slice(-140);
  for (const [re, w] of POSITIVOS) {
    if (re.test(cerca)) { score += w; break; } // el más específico que aparezca cerca
  }
  const frase = diccionario.find(f => f.re.test(cerca)) || null;
  if (frase) score = Math.max(score, PESO_DICCIONARIO);
  if (!score) for (const [re, w] of POSITIVOS) if (re.test(antes)) { score += Math.round(w / 2); break; }
  for (const [re, w] of POSTERIORES) if (re.test(despues)) score += w;
  // Con una frase del diccionario, lo negativo solo cuenta entre la frase y el monto
  // (una "garantía" en la oración anterior no debe restarle)
  const tramo = frase ? cerca.slice(cerca.search(frase.re)) : cerca;
  for (const [re, w] of NEGATIVOS) if (re.test(tramo)) score += w;
  if (monto.moneda === 'UTM' && UMBRALES_UTM.has(monto.valor)) score -= 10;
  if (monto.moneda === 'CLP' && monto.valor < 500000) score -= 8;
  return { score, frase };
}

function pesoDocumento(nombre) {
  if (/bases|aprueba|resoluci|res\.?\s|rex|llamado|t[eé]rminos\s+de\s+referencia/i.test(nombre)) return 2;
  if (/formato|formulario|anexo\s+econ|declaraci/i.test(nombre)) return -2; // plantillas con "$____"
  return 0;
}

/** Todas las menciones de montos en un texto, con puntaje y cita. */
export function candidatosEnTexto(texto, documento, diccionario = []) {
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
    const p = puntuar(antes, despues, monto, diccionario);
    const score = p.score + pesoDocumento(documento);
    out.push({
      ...monto, score, documento, frase: p.frase,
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
      if (c.score > g.score) Object.assign(g, { score: c.score, cita: c.cita, documento: c.documento, frase: c.frase ?? g.frase });
      g.impuestos ??= c.impuestos;
      g.frase ??= c.frase;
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

/* ---------------- IA (opcional: Claude o Gemini) ---------------- */

const MAX_PDF_IA_BYTES = 30 * 1024 * 1024;

// "pendiente": la IA no pudo revisar (límite de uso, error de red); se reintenta en el próximo cálculo
export const ETIQUETA_CONFIANZA = { alta: 'Muy Confiable', media: 'Confiable', baja: 'Poco Confiable', pendiente: 'Revisión IA pendiente' };
const etiqueta = c => ETIQUETA_CONFIANZA[c] || c;
const fmt = r => `${r.moneda} ${r.valor.toLocaleString('es-CL')}`;

function desdeIA(ia, r, origen) {
  if (!r.encontrado || !r.monto) return null;
  return {
    valor: r.monto, moneda: r.moneda || 'CLP', fuente: ia.proveedor, confianza: r.confianza,
    documento: origen?.documento || null, cita: origen?.cita || r.razon,
    impuestos: r.impuestos === 'no_indica' ? null : r.impuestos, tipo: r.tipo, frase_clave: r.frase_clave,
  };
}

export async function arbitrarConIA(ia, licitacion, rank) {
  const r = await consultarFragmentos(ia, licitacion, rank);
  return desdeIA(ia, r, r.fragmento ? rank[r.fragmento - 1] : rank.find(c => c.valor === r.monto));
}

export async function leerPdfConIA(ia, licitacion, archivo) {
  const r = await consultarPdf(ia, licitacion, archivo);
  return desdeIA(ia, r, { documento: archivo.nombre, cita: r.razon });
}

/* ---------------- Orquestación ---------------- */

/**
 * Calcula el presupuesto de una licitación.
 * @param lic      fila de licitación (id, nombre, descripcion, monto, detalle)
 * @param archivos [{ nombre, local_path }]
 * @param ia       configIA() o null para no usar IA
 */
export async function calcularPresupuesto(lic, archivos, ia, log = () => {}) {
  const ficha = desdeFicha(lic.detalle, lic.monto || '');
  const diccionario = compilarDiccionario();

  const candidatos = [];
  const escaneados = [];
  for (const a of archivos) {
    if (!a.local_path || !fs.existsSync(a.local_path)) continue;
    const textos = await extraerTexto(a.local_path, a.nombre);
    const chars = textos.reduce((n, t) => n + t.texto.trim().length, 0);
    // PDF casi sin texto para su tamaño = escaneado (imágenes)
    const kb = fs.statSync(a.local_path).size / 1024;
    if (/\.pdf$/i.test(a.nombre) && (chars < 200 || (kb > 300 && chars < 2000))) escaneados.push(a);
    for (const t of textos) candidatos.push(...candidatosEnTexto(t.texto, t.nombre, diccionario));
  }
  const rank = rankear(candidatos);
  const conf = confianza(rank);
  const top = rank.filter(c => c.total >= 5).slice(0, 5).map(({ valor, moneda, total, menciones, documento, cita, impuestos }) =>
    ({ valor, moneda, puntaje: Math.round(total), menciones, documento, cita, impuestos }));

  let resultado = null;
  let nota = null;
  const hayDocumentos = archivos.some(a => a.local_path && fs.existsSync(a.local_path));

  // 1) Documentos: ganador claro o frase del diccionario
  if (rank[0]?.frase && rank[0].total - (rank[1]?.total ?? 0) >= 3) {
    resultado = {
      ...rank[0], fuente: 'diccionario', confianza: conf === 'alta' ? 'alta' : 'media',
      documento: `${rank[0].documento} · «${rank[0].frase.texto}»`,
    };
    registrarUsoFrase(rank[0].frase.id);
    log(`   📖 Diccionario: «${rank[0].frase.texto}» → ${fmt(rank[0])}`);
  } else if (rank.length && conf === 'alta') {
    resultado = { ...rank[0], fuente: 'documento', confianza: 'alta' };
  }

  // 2) La IA revisa los documentos cuando no son concluyentes
  let falloIA = null;
  // Si la IA ya revisó esta licitación, se reutiliza su respuesta (cuida la cuota diaria de la API)
  if (!resultado && ['claude', 'gemini'].includes(lic.presupuesto_fuente) && lic.presupuesto_confianza !== 'pendiente' && lic.presupuesto_valor != null) {
    resultado = {
      valor: lic.presupuesto_valor, moneda: lic.presupuesto_moneda, fuente: lic.presupuesto_fuente, confianza: lic.presupuesto_confianza,
      documento: lic.presupuesto_documento, cita: lic.presupuesto_cita, impuestos: lic.presupuesto_impuestos,
    };
  }
  if (!resultado && hayDocumentos && ia?.apiKey) {
    if (rank.length) {
      try {
        resultado = await arbitrarConIA(ia, lic, rank);
        if (resultado) aprenderFrase(ia, lic, resultado, log);
      } catch (e) {
        log(`   ✗ ${ia.nombre}: ${e.message}`);
        falloIA = e.message;
      }
    }
    if (!resultado && !falloIA) {
      // Sin montos legibles (o la IA no eligió ninguno): lee el PDF más probable completo,
      // primero bases/resoluciones y, entre ellos, los escaneados
      const pdf = archivos
        .filter(a => /\.pdf$/i.test(a.nombre) && a.local_path && fs.existsSync(a.local_path) && fs.statSync(a.local_path).size <= MAX_PDF_IA_BYTES)
        .sort((a, b) => pesoDocumento(b.nombre) - pesoDocumento(a.nombre) || escaneados.includes(b) - escaneados.includes(a))[0];
      if (pdf) {
        try {
          log(`   🤖 ${ia.nombre} leyendo ${escaneados.includes(pdf) ? 'PDF escaneado' : 'PDF'}: ${pdf.nombre}`);
          resultado = await leerPdfConIA(ia, lic, pdf);
          // Sin texto con qué verificar la frase: se acepta tal como la cita la IA
          if (resultado) aprenderFrase(ia, lic, { ...resultado, cita: null }, log);
        } catch (e) {
          log(`   ✗ ${ia.nombre}: ${e.message}`);
          falloIA = e.message;
        }
      }
    }
    if (resultado) log(`   🤖 ${ia.nombre} encontró ${fmt(resultado)} (${etiqueta(resultado.confianza)})`);
    else if (!falloIA) log(`   🤖 ${ia.nombre} no encontró el presupuesto en los documentos`);
  }

  // La IA no alcanzó a revisar: se muestra el mejor monto disponible como provisorio, sin marcarlo "baja"
  if (!resultado && falloIA) {
    const provisorio = ficha || rank[0];
    if (provisorio) resultado = { ...provisorio, fuente: ficha ? 'ficha' : 'documento', confianza: 'pendiente' };
    return { resultado, candidatos: top, nota: `Revisión con IA pendiente (${falloIA}); se reintentará en el próximo cálculo` };
  }

  // Sin IA configurada: lo mejor que dieron los documentos, con su propia confianza
  if (!resultado && !ia?.apiKey && rank.length && conf === 'media') {
    resultado = { ...rank[0], fuente: 'documento', confianza: 'media' };
  }

  // 3) Ni documentos ni IA: la ficha (o el mejor monto dudoso) con baja confianza
  if (!resultado && ficha) {
    resultado = { ...ficha, confianza: 'baja' };
    nota = hayDocumentos ? 'No se encontró en los documentos; se usa el monto de la ficha' : 'Sin documentos descargados; se usa el monto de la ficha';
  } else if (!resultado && rank.length) {
    resultado = { ...rank[0], fuente: 'documento', confianza: 'baja' };
  }

  // Aviso si la ficha publica otro monto que el de los documentos (p. ej. ficha sin IVA y bases con IVA)
  if (resultado && ficha && resultado.fuente !== 'ficha' && resultado.moneda === ficha.moneda
      && Math.abs(resultado.valor - ficha.valor) / ficha.valor > 0.02) {
    nota = `La ficha indica ${fmt(ficha)}`;
  }
  if (!resultado && escaneados.length) {
    nota = `${escaneados.length} PDF escaneado(s) sin texto` + (ia?.apiKey ? '' : '; configura Claude o Gemini para leerlos');
  }
  return { resultado, candidatos: top, nota };
}

/* ---------------- Integración con la base de datos ---------------- */

/** Recalcula y guarda el presupuesto de una licitación con lo que haya en la ficha y en disco. */
export async function actualizarPresupuesto(id, log = () => {}) {
  const lic = getLicitacion(id);
  if (!lic) return null;
  const r = await calcularPresupuesto(lic, lic.documentos, configIA(), log);
  setPresupuesto(id, r);
  return r;
}
