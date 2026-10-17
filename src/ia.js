/**
 * Proveedores de IA para encontrar el presupuesto cuando las reglas no bastan.
 * Claude (Anthropic) o Gemini (Google): misma pregunta, mismo formato de respuesta.
 */
import fs from 'node:fs';
import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { GoogleGenAI } from '@google/genai';
import { z } from 'zod';
import { getSettings } from './db.js';

export const PROVEEDORES = {
  claude: { nombre: 'Claude', modeloDefecto: 'claude-opus-5-5' },
  gemini: { nombre: 'Gemini', modeloDefecto: 'gemini-3.8-flash' },
};

/** Configuración activa o null si el proveedor elegido no tiene API key. */
export function configIA() {
  const s = getSettings();
  const proveedor = s.iaProveedor === 'gemini' ? 'gemini' : 'claude';
  const apiKey = proveedor === 'gemini'
    ? s.geminiApiKey || process.env.GEMINI_API_KEY || ''
    : s.anthropicApiKey || process.env.ANTHROPIC_API_KEY || '';
  const modelo = (proveedor === 'gemini' ? s.geminiModelo : s.iaModelo) || PROVEEDORES[proveedor].modeloDefecto;
  return apiKey ? { proveedor, nombre: PROVEEDORES[proveedor].nombre, apiKey, modelo } : null;
}

export const ResultadoIA = z.object({
  encontrado: z.boolean(),
  monto: z.number().nullable(),
  moneda: z.enum(['CLP', 'UF', 'UTM', 'USD']).nullable(),
  impuestos: z.enum(['incluidos', 'excluidos', 'no_indica']),
  tipo: z.string().describe('Cómo lo llama el documento, p. ej. "presupuesto disponible", "monto estimado"'),
  fragmento: z.number().int().nullable().describe('Número del fragmento del que sale el monto'),
  confianza: z.enum(['alta', 'media', 'baja']),
  razon: z.string(),
});

const SYSTEM = `Eres un analista de licitaciones públicas chilenas (Mercado Público).
Recibes fragmentos (o un documento) de las bases y anexos de UNA licitación.
Identifica el presupuesto máximo/disponible de la contratación: el tope que la entidad tiene para pagar
por el contrato completo. Puede aparecer como "presupuesto disponible", "presupuesto máximo", "monto
estimado", "monto total estimado", "valor referencial", "disponibilidad presupuestaria", "estimación en
base a", "montos de la contratación", "no podrá exceder", etc.
No es presupuesto: multas, garantías (seriedad, fiel cumplimiento), pólizas, umbrales legales en UTM
("igual o superior a 1.000 UTM"), requisitos de patrimonio/facturación, precios unitarios ni montos de ejemplo.
Si hay montos por ítem o por año y también un total, devuelve el total. Si nada indica el presupuesto
con claridad, responde encontrado=false. No inventes montos que no estén en el material entregado.`;

function promptFragmentos(licitacion, rank) {
  const fragmentos = rank.slice(0, 12).map((c, i) =>
    `[${i + 1}] Documento: ${c.documento}\nMonto detectado: ${c.valor} ${c.moneda} (aparece ${c.menciones} vez/veces)\n«${c.cita}»`).join('\n\n');
  return `Licitación ${licitacion.id}: ${licitacion.nombre}\n${licitacion.descripcion || ''}\n\nFragmentos:\n\n${fragmentos}`;
}

function promptPdf(licitacion, archivo) {
  return `Licitación ${licitacion.id}: ${licitacion.nombre}\nEl documento adjunto ("${archivo.nombre}") es parte de sus bases. `
    + 'No hay fragmentos numerados: deja "fragmento" vacío y explica en "razon" dónde aparece el monto (sección o página) citando la frase.';
}

/* ---------------- Claude ---------------- */

async function claude(ia, contenido) {
  const client = new Anthropic({ apiKey: ia.apiKey, maxRetries: 2, timeout: 300_000 });
  const response = await client.messages.parse({
    model: ia.modelo,
    max_tokens: 4000,
    output_config: { effort: 'low', format: zodOutputFormat(ResultadoIA) },
    system: SYSTEM,
    messages: [{ role: 'user', content: contenido }],
  });
  if (response.stop_reason === 'refusal') throw new Error('El modelo rechazó la solicitud.');
  if (!response.parsed_output) throw new Error('Respuesta sin formato válido.');
  return response.parsed_output;
}

/* ---------------- Gemini ---------------- */

// Esquema sin nulos (más compatible): 0 / "NINGUNA" significan "no aplica"
const SCHEMA_GEMINI = {
  type: 'object',
  properties: {
    encontrado: { type: 'boolean' },
    monto: { type: 'number', description: 'Monto del presupuesto; 0 si no se encontró' },
    moneda: { type: 'string', enum: ['CLP', 'UF', 'UTM', 'USD', 'NINGUNA'] },
    impuestos: { type: 'string', enum: ['incluidos', 'excluidos', 'no_indica'] },
    tipo: { type: 'string', description: 'Cómo lo llama el documento, p. ej. "presupuesto disponible"' },
    fragmento: { type: 'integer', description: 'Número del fragmento del que sale el monto; 0 si no aplica' },
    confianza: { type: 'string', enum: ['alta', 'media', 'baja'] },
    razon: { type: 'string' },
  },
  required: ['encontrado', 'monto', 'moneda', 'impuestos', 'tipo', 'fragmento', 'confianza', 'razon'],
};

async function gemini(ia, input) {
  const client = new GoogleGenAI({ apiKey: ia.apiKey });
  const interaction = await client.interactions.create({
    model: ia.modelo,
    system_instruction: SYSTEM,
    input,
    response_format: { type: 'text', mime_type: 'application/json', schema: SCHEMA_GEMINI },
  });
  if (!interaction.output_text) throw new Error('Gemini no devolvió respuesta.');
  const raw = JSON.parse(interaction.output_text);
  return ResultadoIA.parse({
    ...raw,
    monto: raw.monto > 0 ? raw.monto : null,
    moneda: raw.moneda === 'NINGUNA' ? null : raw.moneda,
    fragmento: raw.fragmento > 0 ? raw.fragmento : null,
  });
}

/* ---------------- API común ---------------- */

function mensajeError(ia, e) {
  if (e instanceof Anthropic.AuthenticationError) return 'API key de Claude inválida.';
  if (e instanceof Anthropic.NotFoundError) return `El modelo "${ia.modelo}" no existe o no está disponible para tu cuenta.`;
  if (e instanceof Anthropic.RateLimitError) return 'Límite de uso de Claude alcanzado; intenta más tarde.';
  if (e instanceof Anthropic.APIError) return `Error de la API de Claude (${e.status}): ${e.message}`;
  if (ia.proveedor === 'gemini' && typeof (e.status ?? e.statusCode) === 'number') {
    // Los errores de la API de Gemini traen el detalle en el body: [{ error: { message, details: [{ reason }] } }]
    const status = e.status ?? e.statusCode;
    let detalle = '';
    try {
      const body = JSON.parse(e.body);
      const err = (Array.isArray(body) ? body[0] : body)?.error || {};
      detalle = [err.message, err.details?.find(d => d.reason)?.reason].filter(Boolean).join(' ');
    } catch { /* body no es JSON */ }
    if (/API_KEY_INVALID|API key not valid/i.test(detalle)) return 'API key de Gemini inválida.';
    if (status === 401 || status === 403) return 'API key de Gemini sin permisos para este modelo.';
    if (status === 404) return `El modelo "${ia.modelo}" no existe o no está disponible para tu cuenta.`;
    if (status === 429) return 'Límite de uso de Gemini alcanzado; intenta más tarde.';
    return `Error de la API de Gemini (${status}): ${detalle || e.message}`;
  }
  return e.message;
}

async function ejecutar(ia, fn) {
  try {
    return await fn();
  } catch (e) {
    throw new Error(mensajeError(ia, e));
  }
}

/** Elige el presupuesto entre los fragmentos mejor puntuados. */
export function consultarFragmentos(ia, licitacion, rank) {
  const texto = promptFragmentos(licitacion, rank);
  return ejecutar(ia, () => ia.proveedor === 'gemini'
    ? gemini(ia, texto)
    : claude(ia, texto));
}

/** Lee directamente un PDF (escaneado) y busca el presupuesto. */
export function consultarPdf(ia, licitacion, archivo) {
  const data = fs.readFileSync(archivo.local_path).toString('base64');
  const texto = promptPdf(licitacion, archivo);
  return ejecutar(ia, () => ia.proveedor === 'gemini'
    ? gemini(ia, [{ type: 'text', text: texto }, { type: 'document', data, mime_type: 'application/pdf' }])
    : claude(ia, [
      { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } },
      { type: 'text', text: texto },
    ]));
}

/** Llamada mínima para verificar key y modelo. */
export function probarIA(ia) {
  return ejecutar(ia, async () => {
    if (ia.proveedor === 'gemini') {
      await new GoogleGenAI({ apiKey: ia.apiKey }).interactions.create({ model: ia.modelo, input: 'Responde solo: ok' });
    } else {
      await new Anthropic({ apiKey: ia.apiKey, maxRetries: 0, timeout: 60_000 }).messages.create({
        model: ia.modelo, max_tokens: 200, output_config: { effort: 'low' },
        messages: [{ role: 'user', content: 'Responde solo: ok' }],
      });
    }
  });
}
