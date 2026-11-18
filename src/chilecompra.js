// Cliente de la API oficial de Mercado Público (ChileCompra), versión 1: licitaciones.
// Reglas medidas en la práctica: una solicitud a la vez y con al menos 2 s de separación (con menos responde
// 10500 "peticiones simultáneas"); 10.000 solicitudes diarias por ticket, que la API no informa: se cuentan aquí.
import { getSettings, setSetting } from './db.js';

const BASE = 'https://api.mercadopublico.cl/servicios/v1/publico';
const SEPARACION_MS = 2000;
const TOPE_DIARIO = 9000;   // deja margen bajo las 10.000 del ticket
const sleep = ms => new Promise(r => setTimeout(r, ms));

export const ticketApi = () => (getSettings().chilecompraTicket || process.env.CHILECOMPRA_TICKET || '').trim();
export const apiConfigurada = () => Boolean(ticketApi());

export class ApiSinCuota extends Error {}

const hoy = () => new Date().toLocaleDateString('sv-SE');   // AAAA-MM-DD en hora local

/** Solicitudes hechas hoy con el ticket (se reinicia al cambiar el día). */
export function usoApiHoy() {
  const [fecha, n] = String(getSettings().apiUso || '').split('|');
  return fecha === hoy() ? Number(n) || 0 : 0;
}
const contarSolicitud = () => setSetting('apiUso', `${hoy()}|${usoApiHoy() + 1}`);

// Todas las solicitudes pasan por esta fila: de a una y separadas
let fila = Promise.resolve();
let ultima = 0;

function pedir(params) {
  const turno = fila.then(() => pedirAhora(params));
  fila = turno.catch(() => {});
  return turno;
}

async function pedirAhora(params) {
  const ticket = ticketApi();
  if (!ticket) throw new Error('Falta el ticket de la API de Mercado Público.');
  for (let intento = 1; ; intento++) {
    if (usoApiHoy() >= TOPE_DIARIO) throw new ApiSinCuota(`Se alcanzó el tope diario de ${TOPE_DIARIO} solicitudes a la API de Mercado Público.`);
    await sleep(Math.max(0, ultima + SEPARACION_MS - Date.now()));
    contarSolicitud();
    let r, json;
    try {
      r = await fetch(`${BASE}/licitaciones.json?${new URLSearchParams({ ...params, ticket })}`, { signal: AbortSignal.timeout(60_000) });
      json = await r.json().catch(() => null);
    } catch (e) {
      ultima = Date.now();
      if (intento >= 3) throw new Error(`La API de Mercado Público no respondió (${e.name === 'TimeoutError' ? 'tiempo agotado' : e.message}).`);
      await sleep(5000 * intento);
      continue;
    }
    ultima = Date.now();
    if (json && Array.isArray(json.Listado)) return json;
    // 10500: el servidor aún cree que hay otra solicitud en curso; basta esperar
    if (json?.Codigo === 10500 && intento < 4) { await sleep(5000 * intento); continue; }
    if (r.status >= 500 && intento < 3) { await sleep(5000 * intento); continue; }
    throw new Error(`API de Mercado Público: ${json?.Mensaje || `HTTP ${r.status}`}`);
  }
}

/* ---------- Compra Ágil (API v2) ---------- */
// Es otra API: el ticket va en un encabezado, responde lento (2 a 13 s) y a veces con 504. Comparte la fila y
// el conteo diario con la v1. Sus fechas vienen en hora de Chile aunque algunas traen una "Z" de UTC: los
// rangos se piden igual, en hora local.
const BASE_CA = 'https://api2.mercadopublico.cl/v2/compra-agil';

function pedirCA(ruta, params = {}) {
  const turno = fila.then(async () => {
    const ticket = ticketApi();
    if (!ticket) throw new Error('Falta el ticket de la API de Mercado Público.');
    const q = new URLSearchParams(params).toString();
    for (let intento = 1; ; intento++) {
      if (usoApiHoy() >= TOPE_DIARIO) throw new ApiSinCuota(`Se alcanzó el tope diario de ${TOPE_DIARIO} solicitudes a la API de Mercado Público.`);
      await sleep(Math.max(0, ultima + SEPARACION_MS - Date.now()));
      contarSolicitud();
      let r = null, json = null, fallo = null;
      try {
        r = await fetch(`${BASE_CA}${ruta}${q ? '?' + q : ''}`, { headers: { ticket }, signal: AbortSignal.timeout(60_000) });
        json = await r.json().catch(() => null);
      } catch (e) { fallo = e.name === 'TimeoutError' ? 'tiempo agotado' : e.message; }
      ultima = Date.now();
      if (json?.success === 'OK') return json.payload;
      if (r?.status === 404) return null;
      // 429: en la práctica es un freno momentáneo (minutos después vuelve a responder), no el fin de la cuota
      // diaria. Se espera lo que indique la API, o medio minuto por intento, antes de insistir.
      if (r?.status === 429) {
        if (intento >= 4) throw new Error('La API de Compra Ágil está limitando las consultas; se retoma en la próxima pasada.');
        await sleep(Math.min(120, Number(r.headers.get('retry-after')) || 30 * intento) * 1000);
        continue;
      }
      if ((fallo || r.status >= 500) && intento < 3) { await sleep(8000 * intento); continue; }
      throw new Error(`API de Compra Ágil: ${fallo || json?.errors?.[0]?.detalle || json?.errors?.[0]?.mensaje || `HTTP ${r.status}`}`);
    }
  });
  fila = turno.catch(() => {});
  return turno;
}

/** Una página (50) de Compras Ágiles publicadas con cambios entre dos momentos ('AAAA-MM-DDTHH:MM:SS', hora local). */
export const comprasAgilesConCambios = (desde, hasta, pagina = 1) => pedirCA('', {
  cambio_desde: desde + 'Z', cambio_hasta: hasta + 'Z', estado: 'publicada', tamano_pagina: 50, numero_pagina: pagina, ordenar_por: 'FechaUltimaModificacion',
});

/** Detalle de una Compra Ágil (descripción, productos, entrega, cotizaciones), o null si ya no existe. */
export const detalleCompraAgil = codigo => pedirCA('/' + encodeURIComponent(codigo));

const ddmmaaaa = d => `${String(d.getDate()).padStart(2, '0')}${String(d.getMonth() + 1).padStart(2, '0')}${d.getFullYear()}`;

/** Todas las licitaciones publicadas hoy vigentes: [{ CodigoExterno, Nombre, CodigoEstado, FechaCierre }]. */
export const licitacionesActivas = async () => (await pedir({ estado: 'activas' })).Listado;

/** Licitaciones que tomaron un estado en un día (p. ej. las adjudicadas ese día). Mismos campos que las activas. */
export const licitacionesDelDia = async (fecha, estado) => (await pedir({ fecha: ddmmaaaa(fecha), estado })).Listado;

/** Detalle completo de una licitación, o null si la API no la entrega. */
export const detalleLicitacion = async codigo => (await pedir({ codigo })).Listado[0] || null;

/** Prueba el ticket con una consulta mínima (una licitación inexistente responde con lista vacía). */
export async function probarApi() {
  await pedir({ codigo: '0-0-L100' });
  return { ok: true, usoHoy: usoApiHoy(), tope: TOPE_DIARIO };
}

export const ESTADOS = { 5: 'Publicada', 6: 'Cerrada', 7: 'Desierta', 8: 'Adjudicada', 18: 'Revocada', 19: 'Suspendida' };
export const ESTADOS_FINALES = [7, 8, 18];   // ya no cambian: se dejan de seguir
export const TOPE_API_DIARIO = TOPE_DIARIO;
