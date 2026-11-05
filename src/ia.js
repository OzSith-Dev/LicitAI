/**
 * Proveedores de IA para encontrar el presupuesto cuando las reglas no bastan.
 * Claude (Anthropic) o Gemini (Google): misma pregunta, mismo formato de respuesta.
 */
import fs from 'node:fs';
import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { GoogleGenAI } from '@google/genai';
import { z } from 'zod';
import { db, getSettings, setSetting } from './db.js';
import { orgIdOpcional } from './contexto.js';
import { getPlan, mesEnCurso } from './planes.js';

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

const DESC_FRASE_CLAVE = 'Expresión copiada LITERALMENTE del texto (2 a 8 palabras seguidas, sin números ni montos) con la que el '
  + 'documento NOMBRA el presupuesto, tomada de la misma oración que el monto; p. ej. "monto disponible para esta contratación" '
  + 'o "recursos comprometidos para la ejecución". Debe empezar por el sustantivo que identifica el monto, no por verbos '
  + 'ni conectores como "alcanzan" o "asciende a". Vacío si no hay una.';

export const ResultadoIA = z.object({
  encontrado: z.boolean(),
  monto: z.number().nullable(),
  moneda: z.enum(['CLP', 'UF', 'UTM', 'USD']).nullable(),
  impuestos: z.enum(['incluidos', 'excluidos', 'no_indica']),
  tipo: z.string().describe('Cómo lo llama el documento, p. ej. "presupuesto disponible", "monto estimado"'),
  fragmento: z.number().int().nullable().describe('Número del fragmento del que sale el monto'),
  frase_clave: z.string().describe(DESC_FRASE_CLAVE),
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

async function claude(ia, contenido, uso) {
  const client = new Anthropic({ apiKey: ia.apiKey, maxRetries: 2, timeout: 300_000 });
  const response = await client.messages.parse({
    model: ia.modelo,
    max_tokens: 4000,
    output_config: { effort: 'low', format: zodOutputFormat(ResultadoIA) },
    system: SYSTEM,
    messages: [{ role: 'user', content: contenido }],
  });
  uso.entrada = response.usage.input_tokens + (response.usage.cache_creation_input_tokens || 0) + (response.usage.cache_read_input_tokens || 0);
  uso.salida = response.usage.output_tokens;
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
    frase_clave: { type: 'string', description: DESC_FRASE_CLAVE },
    confianza: { type: 'string', enum: ['alta', 'media', 'baja'] },
    razon: { type: 'string' },
  },
  required: ['encontrado', 'monto', 'moneda', 'impuestos', 'tipo', 'fragmento', 'frase_clave', 'confianza', 'razon'],
};

async function gemini(ia, input, uso) {
  const client = new GoogleGenAI({ apiKey: ia.apiKey });
  const interaction = await client.interactions.create({
    model: ia.modelo,
    system_instruction: SYSTEM,
    input,
    response_format: { type: 'text', mime_type: 'application/json', schema: SCHEMA_GEMINI },
  });
  uso.entrada = interaction.usage?.total_input_tokens || 0;
  uso.salida = interaction.usage?.total_output_tokens || 0;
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

export class LimiteIA extends Error {}

// Segundos de espera que sugiere la API ("retryDelay": "33s" en el detalle del error de Gemini)
function esperaSugerida(e) {
  const m = String(e.body ?? e.message ?? '').match(/retryDelay"?\s*:\s*"?(\d+(?:\.\d+)?)s/);
  return m ? Number(m[1]) : null;
}

// Cuota diaria agotada: no se vuelve a consultar al proveedor hasta esta hora
const cuotaAgotadaHasta = {};

/* ---------- Uso de la IA (barra de cuota en la app) ----------
   La cuota de Gemini es una ventana móvil de 24 h: cada consulta "se libera" 24 h después de hecha
   (así lo indica Google en el "retry in …"). Para Claude no hay cupo diario fijo; solo se cuenta. */
db.exec(`CREATE TABLE IF NOT EXISTS ia_consultas (ts INTEGER NOT NULL, proveedor TEXT NOT NULL)`);
if (!db.prepare('PRAGMA table_info(ia_consultas)').all().some(c => c.name === 'org_id')) {
  db.exec('ALTER TABLE ia_consultas ADD COLUMN org_id INTEGER NOT NULL DEFAULT 1');
}
const VENTANA = 24 * 3600_000;
const LIMITE_DEFECTO = { gemini: 20, claude: null };
function leerCuota(prov) {
  try { return JSON.parse(getSettings()[`iaCuota_${prov}`] || '{}'); } catch { return {}; }
}
function guardarCuota(prov, datos) {
  setSetting(`iaCuota_${prov}`, JSON.stringify({ ...leerCuota(prov), ...datos }));
}
// Recupera la suspensión por cuota agotada si el servidor se reinició
for (const prov of ['gemini', 'claude']) {
  const c = leerCuota(prov);
  if (c.agotadaHasta > Date.now()) cuotaAgotadaHasta[prov] = c.agotadaHasta;
}
// Registro permanente para calcular el costo por empresa (ia_consultas solo guarda la ventana de la cuota)
db.exec(`CREATE TABLE IF NOT EXISTS ia_uso (
  ts INTEGER NOT NULL, proveedor TEXT NOT NULL, org_id INTEGER NOT NULL, modelo TEXT, tokens_entrada INTEGER NOT NULL DEFAULT 0, tokens_salida INTEGER NOT NULL DEFAULT 0
)`);
function contarConsulta(prov, modelo, uso) {
  db.prepare('INSERT INTO ia_uso (ts, proveedor, org_id, modelo, tokens_entrada, tokens_salida) VALUES (?, ?, ?, ?, ?, ?)')
    .run(Date.now(), prov, orgIdOpcional() ?? 0, modelo, uso.entrada || 0, uso.salida || 0);
  db.prepare('INSERT INTO ia_consultas (ts, proveedor, org_id) VALUES (?, ?, ?)').run(Date.now(), prov, orgIdOpcional() ?? 0);
  db.prepare('DELETE FROM ia_consultas WHERE ts < ?').run(Date.now() - 7 * VENTANA);
}

// Uso de la empresa en el mes (la IA va incluida en el plan, con un cupo mensual)
const usoEmpresa = org => db.prepare('SELECT COUNT(*) AS n FROM ia_uso WHERE org_id = ? AND ts >= ?').get(org, mesEnCurso().inicio).n;

/**
 * Estado de la cuota para la barra de la app. Si el plan de la empresa tiene cupo diario de IA, se muestra
 * ese cupo; si es ilimitado (plan Empresa), se muestra el cupo del proveedor (la API key del servicio).
 */
export function cuotaIA() {
  const s = getSettings();
  const prov = s.iaProveedor === 'gemini' ? 'gemini' : 'claude';
  const ia = configIA();
  const c = leerCuota(prov);
  const agotadaProv = cuotaAgotadaHasta[prov] > Date.now() ? cuotaAgotadaHasta[prov] : null;
  const org = orgIdOpcional();
  const plan = org ? getPlan() : null;
  const base = { proveedor: prov, nombre: PROVEEDORES[prov].nombre, modelo: ia?.modelo || null, configurada: Boolean(ia) };
  if (plan && plan.iaMes != null) {
    const n = usoEmpresa(org);
    const fin = mesEnCurso().fin;
    const agotadaHasta = n >= plan.iaMes ? fin : agotadaProv;
    return { ...base, nombre: `plan ${plan.nombre}`, usadas: agotadaHasta ? Math.max(n, plan.iaMes) : n, limite: plan.iaMes, mensual: true,
      agotadaHasta, reinicio: agotadaHasta || fin };
  }
  const v = db.prepare('SELECT COUNT(*) AS n, MIN(ts) AS primera FROM ia_consultas WHERE proveedor = ? AND ts > ?').get(prov, Date.now() - VENTANA);
  const limite = c.limite ?? LIMITE_DEFECTO[prov];
  return {
    ...base, usadas: agotadaProv && limite ? Math.max(v.n, limite) : v.n, limite,
    // cuándo se libera cupo: al vencer la suspensión o, si no, cuando la consulta más antigua sale de la ventana
    agotadaHasta: agotadaProv, reinicio: agotadaProv || (v.primera ? v.primera + VENTANA : null),
  };
}

/** Lanza LimiteIA si la empresa en curso ya usó el cupo mensual de IA de su plan. */
function verificarCupoPlan() {
  const org = orgIdOpcional();
  if (!org) return;
  const plan = getPlan();
  if (plan.iaMes == null) return;
  if (usoEmpresa(org) >= plan.iaMes) throw new LimiteIA(`Alcanzaste las ${plan.iaMes} consultas de IA de este mes de tu plan ${plan.nombre}; se renuevan el día 1`);
}

// "Please retry in 17h28m36s" → milisegundos
function msHastaReintento(texto) {
  const m = String(texto).match(/retry in\s+(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?/i);
  return m ? ((+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0)) * 1000 : null;
}

/**
 * Ejecuta la llamada. Ante el límite por minuto espera lo indicado y reintenta (hasta 3 veces);
 * ante la cuota diaria agotada no reintenta y suspende las consultas hasta que se libere.
 */
async function ejecutar(ia, fn) {
  verificarCupoPlan();
  const hasta = cuotaAgotadaHasta[ia.proveedor];
  if (hasta > Date.now()) {
    throw new LimiteIA(`Cuota diaria de ${ia.nombre} agotada; se libera a las ${new Date(hasta).toLocaleTimeString('es-CL', { hour: '2-digit', minute: '2-digit' })}`);
  }
  for (let intento = 1; ; intento++) {
    try {
      const uso = {};
      const r = await fn(uso);
      contarConsulta(ia.proveedor, ia.modelo, uso);
      return r;
    } catch (e) {
      const status = e.status ?? e.statusCode;
      const limite = status === 429 || e instanceof Anthropic.RateLimitError;
      const detalle = String(e.body ?? e.message ?? '');
      if (limite && /per day|PerDay|daily/i.test(detalle)) {
        const espera = msHastaReintento(detalle) ?? 3600_000;
        cuotaAgotadaHasta[ia.proveedor] = Date.now() + espera;
        const cupo = detalle.match(/limit:\s*(\d+)\s*requests per day/i)?.[1];
        guardarCuota(ia.proveedor, { agotadaHasta: Date.now() + espera, ...(cupo ? { limite: Number(cupo) } : {}) });
        throw new LimiteIA(`Cuota diaria de ${ia.nombre} agotada${cupo ? ` (${cupo} consultas por día en tu plan)` : ''}; `
          + `se libera a las ${new Date(Date.now() + espera).toLocaleTimeString('es-CL', { hour: '2-digit', minute: '2-digit' })}`);
      }
      if (limite && intento <= 3) {
        const seg = Math.min(90, (esperaSugerida(e) ?? 20 * intento) + 2);
        await new Promise(r => setTimeout(r, seg * 1000));
        continue;
      }
      throw limite ? new LimiteIA(mensajeError(ia, e)) : new Error(mensajeError(ia, e));
    }
  }
}

/** Elige el presupuesto entre los fragmentos mejor puntuados. */
export function consultarFragmentos(ia, licitacion, rank) {
  const texto = promptFragmentos(licitacion, rank);
  return ejecutar(ia, uso => ia.proveedor === 'gemini'
    ? gemini(ia, texto, uso)
    : claude(ia, texto, uso));
}

/** Lee directamente un PDF (escaneado) y busca el presupuesto. */
export function consultarPdf(ia, licitacion, archivo) {
  const data = fs.readFileSync(archivo.local_path).toString('base64');
  const texto = promptPdf(licitacion, archivo);
  return ejecutar(ia, uso => ia.proveedor === 'gemini'
    ? gemini(ia, [{ type: 'text', text: texto }, { type: 'document', data, mime_type: 'application/pdf' }], uso)
    : claude(ia, [
      { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } },
      { type: 'text', text: texto },
    ], uso));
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
