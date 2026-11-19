// Catálogo de licitaciones alimentado por la API de Mercado Público. Hace tres cosas, sin abrir el navegador:
//   1. Trae las licitaciones publicadas y pide el detalle de las nuevas (una sola vez por licitación).
//   2. Seguimiento: actualiza el estado y la fecha de cierre de las que alguna empresa ya tiene, sin volver
//      a buscarlas (publicada → cerrada → adjudicada / desierta / revocada).
//   3. Cruza el catálogo con las palabras clave de cada empresa y deja las que calzan en su listado, con los
//      adjuntos pendientes para el bot.
import { db, getSettings, setSetting, getKeywords, listOrganizaciones, registrarProcesoBusqueda, eliminarLicitaciones, setPresupuesto } from './db.js';
import { conOrg, orgId } from './contexto.js';
import { actualizarPresupuesto } from './presupuesto.js';
import { completarAnexosFicha } from './ficha.js';
import { sincronizarCompraAgil, fichaCompraAgil, URL_FICHA_CA } from './compra-agil.js';
import { normalizar, terminosDe, contieneTodos } from './texto.js';
import {
  apiConfigurada, licitacionesActivas, licitacionesDelDia, detalleLicitacion, usoApiHoy,
  ApiSinCuota, ESTADOS, ESTADOS_FINALES, TOPE_API_DIARIO,
} from './chilecompra.js';

const ahora = () => new Date().toLocaleString('sv-SE').replace(' ', 'T');   // AAAA-MM-DDTHH:MM:SS en hora local
const fechaApi = f => (f ? String(f).slice(0, 19) : null);
const URL_FICHA = 'http://www.mercadopublico.cl/Procurement/Modules/RFB/DetailsAcquisition.aspx?idlicitacion=';
const DIAS_ATRAS_MAX = 10;        // cuántos días hacia atrás se revisan los cambios de estado tras una pausa larga
const REVISION_CERRADAS_DIAS = 7; // una cerrada sin novedades se vuelve a consultar cada tantos días
const SIN_USO_DIAS = 3;           // lo que salió de publicadas y ninguna empresa sigue se borra del catálogo

const TIPOS = {
  L1: 'Licitación Pública menor a 100 UTM (L1)', LE: 'Licitación Pública entre 100 y 1.000 UTM (LE)',
  LP: 'Licitación Pública entre 1.000 y 2.000 UTM (LP)', LQ: 'Licitación Pública entre 2.000 y 5.000 UTM (LQ)',
  LR: 'Licitación Pública igual o superior a 5.000 UTM (LR)', LS: 'Licitación Pública de servicios personales especializados (LS)',
  E2: 'Licitación Privada menor a 100 UTM (E2)', CO: 'Licitación Privada entre 100 y 1.000 UTM (CO)',
  B2: 'Licitación Privada entre 1.000 y 2.000 UTM (B2)', H2: 'Licitación Privada entre 2.000 y 5.000 UTM (H2)',
  I2: 'Licitación Privada mayor a 5.000 UTM (I2)',
};
const MONEDAS = { CLP: 'Peso Chileno', CLF: 'Unidad de Fomento', USD: 'Dólar Americano', UTM: 'Unidad Tributaria Mensual', EUR: 'Euro' };
const PAGOS = { 1: 'Pago a 30 días', 2: 'Pago a 30, 60 y 90 días', 3: 'Pago al día', 4: 'Pago anual', 5: 'Pago bimensual',
  6: 'Pago contra entrega conforme', 7: 'Pagos mensuales', 8: 'Pago por estado de avance', 9: 'Pago trimestral', 10: 'Pago a 60 días' };
// "2026-12-02T13:00:00" -> "02-12-2026 13:00"
const fmtFecha = f => { const m = String(f || '').match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}:\d{2})/); return m ? `${m[3]}-${m[2]}-${m[1]} ${m[4]}` : null; };

/* ---------- Estado de la sincronización (lo consulta la app) ---------- */
const sync = { corriendo: false, inicio: null, fase: '', hechos: 0, total: 0, log: [], ultimo: null };
export function estadoCatalogo() {
  const s = getSettings();
  const n = db.prepare(`SELECT COUNT(*) AS total, SUM(estado_codigo = 5) AS publicadas, SUM(detalle_at IS NOT NULL AND estado_codigo = 5) AS conDetalle
    FROM mp_licitaciones WHERE COALESCE(modalidad, 'licitacion') = 'licitacion'`).get();
  const ca = db.prepare("SELECT COUNT(*) AS n FROM mp_licitaciones WHERE modalidad = 'compra_agil' AND estado_codigo = 5 AND fecha_cierre > ?").get(ahora()).n;
  return {
    configurada: apiConfigurada(), ticketDesdeEntorno: !s.chilecompraTicket && Boolean(process.env.CHILECOMPRA_TICKET),
    intervaloMin: Number(s.apiIntervaloMin) || 0, detallesPorTramo: Number(s.apiDetallesPorTramo) || 0,
    ultimaSync: s.apiUltimaSync || null, ultimoResumen: s.apiUltimoResumen ? JSON.parse(s.apiUltimoResumen) : null,
    usoHoy: usoApiHoy(), topeDiario: TOPE_API_DIARIO,
    catalogo: { total: n.total, publicadas: n.publicadas || 0, conDetalle: n.conDetalle || 0, comprasAgiles: ca },
    corriendo: sync.corriendo, fase: sync.fase, hechos: sync.hechos, total: sync.total, log: sync.log.slice(-80),
  };
}

/* ---------- Catálogo ---------- */

export const nombreEstado = (codigo, texto) => texto || ESTADOS[codigo] || `Estado ${codigo}`;

const evento = (codigo, tipo, antes, despues) =>
  db.prepare('INSERT INTO mp_eventos (codigo, tipo, antes, despues) VALUES (?, ?, ?, ?)').run(codigo, tipo, antes ?? null, despues ?? null);

/** Lleva el estado y el cierre del catálogo a las filas de todas las empresas que tienen la licitación. */
export function propagar(codigo) {
  const c = db.prepare('SELECT estado_codigo, estado, fecha_cierre FROM mp_licitaciones WHERE codigo = ?').get(codigo);
  if (!c) return;
  if (c.estado_codigo != null) {
    // estado_desde solo se mueve con un cambio real (no al conocer por primera vez el estado de una fila antigua)
    db.prepare(`UPDATE licitaciones SET estado = ?, estado_desde = CASE WHEN estado_codigo IS NULL THEN estado_desde ELSE datetime('now','localtime') END,
      estado_codigo = ?, updated_at = datetime('now','localtime') WHERE id = ? AND estado_codigo IS NOT ?`)
      .run(nombreEstado(c.estado_codigo, c.estado), c.estado_codigo, codigo, c.estado_codigo);
  }
  if (c.fecha_cierre) {
    db.prepare('UPDATE licitaciones SET fecha_cierre = ? WHERE id = ? AND fecha_cierre IS NOT ?').run(c.fecha_cierre, codigo, c.fecha_cierre);
    // Si ampliaron el plazo de una que ya había pasado sola a la papelera por vencida, vuelve al listado
    db.prepare(`UPDATE licitaciones SET papelera_desde = NULL, papelera_motivo = NULL
      WHERE id = ? AND papelera_motivo = 'vencida' AND estado_codigo = 5 AND fecha_cierre > ?`).run(codigo, ahora());
  }
}

/**
 * Deja un aviso para cada empresa que tiene la licitación en su listado. Los cambios de estado se avisan solo
 * a quienes la marcaron con ★ (toda licitación termina cerrándose); los de fecha de cierre, a todas.
 */
function avisar(codigo, tipo, detalle) {
  db.prepare(`INSERT OR IGNORE INTO avisos (org_id, licitacion_id, tipo, detalle)
    SELECT org_id, id, ?, ? FROM licitaciones WHERE id = ? AND papelera_desde IS NULL AND (? = 'cierre' OR favorita = 1)`).run(tipo, detalle, codigo, tipo);
}

export function cambiarEstado(codigo, nuevo, texto = null) {
  const c = db.prepare('SELECT estado_codigo, estado FROM mp_licitaciones WHERE codigo = ?').get(codigo);
  if (!c || c.estado_codigo === nuevo) return false;
  db.prepare('UPDATE mp_licitaciones SET estado_codigo = ?, estado = ? WHERE codigo = ?').run(nuevo, nombreEstado(nuevo, texto), codigo);
  if (c.estado_codigo != null) {
    evento(codigo, 'estado', nombreEstado(c.estado_codigo, c.estado), nombreEstado(nuevo, texto));
    avisar(codigo, 'estado', nombreEstado(nuevo, texto));
  }
  return true;
}

export function cambiarCierre(codigo, nuevo) {
  const c = db.prepare('SELECT fecha_cierre FROM mp_licitaciones WHERE codigo = ?').get(codigo);
  if (!c || !nuevo || c.fecha_cierre === nuevo) return false;
  db.prepare('UPDATE mp_licitaciones SET fecha_cierre = ? WHERE codigo = ?').run(nuevo, codigo);
  if (c.fecha_cierre) { evento(codigo, 'cierre', c.fecha_cierre, nuevo); avisar(codigo, 'cierre', nuevo); }
  return true;
}

/** Resumen de la adjudicación: acta, oferentes y cuánto se adjudicó a cada proveedor. */
function resumenAdjudicacion(d) {
  const porProveedor = new Map();
  for (const it of d.Items?.Listado || []) {
    const a = it.Adjudicacion;
    if (!a?.RutProveedor) continue;
    const g = porProveedor.get(a.RutProveedor) || { rut: a.RutProveedor, nombre: a.NombreProveedor, items: 0, monto: 0 };
    g.items++;
    g.monto += (Number(a.CantidadAdjudicada) || 0) * (Number(a.MontoUnitario) || 0);
    porProveedor.set(a.RutProveedor, g);
  }
  if (!porProveedor.size && !d.Adjudicacion) return null;
  return {
    fecha: fechaApi(d.Adjudicacion?.Fecha || d.Fechas?.FechaAdjudicacion), numero: d.Adjudicacion?.Numero || null,
    oferentes: d.Adjudicacion?.NumeroOferentes ?? null, urlActa: d.Adjudicacion?.UrlActa || null, moneda: d.Moneda || 'CLP',
    items: d.Items?.Cantidad ?? null,
    ganadores: [...porProveedor.values()].sort((a, b) => b.monto - a.monto).map(g => ({ ...g, monto: Math.round(g.monto) })),
  };
}

/** Guarda el detalle que entregó la API. Devuelve true si cambió el estado o el cierre. */
function aplicarDetalle(d) {
  const codigo = d.CodigoExterno;
  // Se guarda sin correos, teléfonos ni RUT de personas: no se usan y son datos personales
  const limpio = { ...d, Comprador: { ...d.Comprador } };
  for (const k of Object.keys(limpio)) if (/^(Email|Fono)/.test(k)) delete limpio[k];
  delete limpio.Comprador.RutUsuario;
  db.prepare('INSERT OR IGNORE INTO mp_licitaciones (codigo) VALUES (?)').run(codigo);
  const cambioEstado = cambiarEstado(codigo, Number(d.CodigoEstado), d.Estado);
  const cambioCierre = cambiarCierre(codigo, fechaApi(d.Fechas?.FechaCierre));
  db.prepare(`UPDATE mp_licitaciones SET nombre = ?, descripcion = ?, estado_codigo = ?, estado = ?, organismo = ?, region = ?, tipo = ?, moneda = ?,
      monto_estimado = ?, fecha_publicacion = ?, fecha_cierre = COALESCE(?, fecha_cierre), fecha_adjudicacion = ?, texto = ?, detalle_json = ?,
      adjudicacion_json = ?, detalle_at = ? WHERE codigo = ?`)
    .run(d.Nombre ?? null, d.Descripcion ?? null, Number(d.CodigoEstado), nombreEstado(Number(d.CodigoEstado), d.Estado), d.Comprador?.NombreOrganismo?.trim() ?? null, d.Comprador?.RegionUnidad?.trim() ?? null,
      d.Tipo ?? null, d.Moneda ?? null, d.MontoEstimado ?? null, fechaApi(d.Fechas?.FechaPublicacion), fechaApi(d.Fechas?.FechaCierre),
      fechaApi(d.Fechas?.FechaAdjudicacion), normalizar(`${d.Nombre || ''} ${d.Descripcion || ''}`), JSON.stringify(limpio),
      Number(d.CodigoEstado) === 8 ? JSON.stringify(resumenAdjudicacion(d)) : null, ahora(), codigo);
  propagar(codigo);
  return cambioEstado || cambioCierre;
}

/* ---------- Cruce con las palabras clave de cada empresa ---------- */

// Regiones: clave (como queda el nombre sin tildes, espacios ni signos) y nombre para mostrar
export const REGIONES = [['arica', 'Arica y Parinacota'], ['tarapaca', 'Tarapacá'], ['antofagasta', 'Antofagasta'], ['atacama', 'Atacama'],
  ['coquimbo', 'Coquimbo'], ['valparaiso', 'Valparaíso'], ['metropolitana', 'Metropolitana'], ['higgins', "O'Higgins"], ['maule', 'Maule'],
  ['nuble', 'Ñuble'], ['biobio', 'Biobío'], ['araucania', 'Araucanía'], ['losrios', 'Los Ríos'], ['loslagos', 'Los Lagos'],
  ['aysen', 'Aysén'], ['magallanes', 'Magallanes']];
// Tamaños de licitación pública según su tipo (no aplica a las Compras Ágiles, que son todas de hasta 100 UTM)
export const TAMANOS = [['L1', 'Menos de 100 UTM'], ['LE', '100 a 1.000 UTM'], ['LP', '1.000 a 2.000 UTM'], ['LQ', '2.000 a 5.000 UTM'],
  ['LR', 'Más de 5.000 UTM'], ['otros', 'Otros tipos (privadas, servicios especializados)']];
const lista = json => { try { const l = JSON.parse(json); return Array.isArray(l) ? l.map(String).filter(Boolean) : []; } catch { return []; } };

/**
 * Qué busca la empresa: 'ambas' (licitaciones y Compras Ágiles juntas), 'licitacion' o 'compra_agil'.
 * Reemplaza al interruptor «Incluir Compras Ágiles» de la primera versión, que se respeta si aún no se eligió.
 */
export const modalidadesDe = s => (['ambas', 'licitacion', 'compra_agil'].includes(s.modalidades) ? s.modalidades : s.compraAgil === 'false' ? 'licitacion' : 'ambas');

/** Filtros de la empresa en curso: modalidad, palabras que descartan, regiones y tamaños. */
function filtrosEmpresa() {
  const s = getSettings();
  const tipos = lista(s.tipos).filter(t => TAMANOS.some(([k]) => k === t));   // descarta valores de versiones anteriores
  return { excluir: lista(s.excluir).map(normalizar).filter(Boolean), regiones: lista(s.regiones), tipos: new Set(tipos), otros: tipos.includes('otros'), modalidades: modalidadesDe(s) };
}
/** ¿El proceso del catálogo ({ texto, region, tipo, modalidad }) pasa los filtros? */
function pasaFiltros(f, c) {
  const agil = c.modalidad === 'compra_agil';
  if (f.modalidades !== 'ambas' && (f.modalidades === 'compra_agil') !== agil) return false;
  if (f.excluir.some(x => (c.texto || '').includes(x))) return false;
  if (f.regiones.length && c.region) {
    const r = normalizar(c.region).replace(/[^a-z]/g, '');
    if (!f.regiones.some(k => r.includes(k))) return false;
  }
  // El tamaño solo aplica a las licitaciones
  if (!agil && f.tipos.size && !(f.tipos.has(c.tipo) || (f.otros && !TAMANOS.some(([k]) => k === c.tipo)))) return false;
  return true;
}

/**
 * Aplica los filtros a lo que ya está en el listado. De las que llegaron por la API y no son favoritas, las
 * que dejaron de calzar se quitan: sin documentos se borran (si los filtros se relajan, vuelven solas desde
 * el catálogo); con documentos descargados pasan a la papelera (motivo "filtro") y regresan si vuelven a calzar.
 */
export function aplicarFiltros() {
  const O = orgId();
  const f = filtrosEmpresa();
  const filas = db.prepare(`SELECT l.id, l.papelera_desde, c.texto, c.region, c.tipo, c.modalidad,
      (SELECT COUNT(*) FROM documentos d WHERE d.org_id = l.org_id AND d.licitacion_id = l.id) AS docs
    FROM licitaciones l JOIN mp_licitaciones c ON c.codigo = l.id
    WHERE l.org_id = ? AND l.fuente = 'api' AND l.favorita = 0 AND COALESCE(l.conservar, 0) = 0
      AND (l.papelera_desde IS NULL OR l.papelera_motivo = 'filtro')`).all(O);
  let quitadas = 0, devueltas = 0;
  const borrar = [];
  for (const l of filas) {
    const pasa = pasaFiltros(f, l);
    if (!pasa && !l.papelera_desde) {
      if (l.docs) db.prepare("UPDATE licitaciones SET papelera_desde = datetime('now','localtime'), papelera_motivo = 'filtro' WHERE org_id = ? AND id = ?").run(O, l.id);
      else borrar.push(l.id);
      db.prepare('DELETE FROM avisos WHERE org_id = ? AND licitacion_id = ? AND enviado IS NULL').run(O, l.id);
      quitadas++;
    } else if (pasa && l.papelera_desde) {
      db.prepare('UPDATE licitaciones SET papelera_desde = NULL, papelera_motivo = NULL WHERE org_id = ? AND id = ?').run(O, l.id);
      devueltas++;
    }
  }
  eliminarLicitaciones(borrar);
  return { quitadas, devueltas };
}

/** Campos de la ficha con los mismos nombres que usa la app (y el cálculo del presupuesto). */
function fichaDesdeApi(d) {
  const f = {};
  const poner = (k, v) => { const t = v === null || v === undefined ? '' : String(v).trim(); if (t) f[k] = t; };
  poner('Estado', d.Estado);
  poner('Tipo de licitación', TIPOS[d.Tipo] || d.Tipo);
  poner('Moneda', MONEDAS[d.Moneda] || d.Moneda);
  if (Number(d.MontoEstimado) > 0) {
    const n = Number(d.MontoEstimado).toLocaleString('es-CL', { maximumFractionDigits: 2 });
    poner('Monto Total Estimado', d.Moneda === 'CLP' || !d.Moneda ? `$ ${n}` : d.Moneda === 'CLF' ? `${n} UF` : `${n} ${d.Moneda}`);
    poner('Justificación del monto estimado', d.JustificacionMontoEstimado);
  }
  poner('Fecha de publicación', fmtFecha(d.Fechas?.FechaPublicacion));
  poner('Fecha de cierre', fmtFecha(d.Fechas?.FechaCierre));
  poner('Inicio de preguntas', fmtFecha(d.Fechas?.FechaInicio));
  poner('Fin de preguntas', fmtFecha(d.Fechas?.FechaFinal));
  poner('Publicación de respuestas', fmtFecha(d.Fechas?.FechaPubRespuestas));
  poner('Apertura técnica', fmtFecha(d.Fechas?.FechaActoAperturaTecnica));
  poner('Apertura económica', fmtFecha(d.Fechas?.FechaActoAperturaEconomica));
  poner('Fecha estimada de adjudicación', fmtFecha(d.Fechas?.FechaEstimadaAdjudicacion));
  poner('Visita a terreno', fmtFecha(d.Fechas?.FechaVisitaTerreno));
  if (Number(d.TiempoDuracionContrato) > 0) poner('Duración del contrato', `${d.TiempoDuracionContrato} ${d.TipoDuracionContrato || ''}`.trim());
  poner('Modalidad de pago', PAGOS[d.Modalidad]);
  poner('Unidad de compra', d.Comprador?.NombreUnidad);
  poner('Comuna', d.Comprador?.ComunaUnidad);
  poner('Región', d.Comprador?.RegionUnidad);
  poner('Reclamos recibidos por el organismo', d.CantidadReclamos);
  poner('Permite subcontratación', d.SubContratacion == null ? null : Number(d.SubContratacion) ? 'Sí' : 'No');
  poner('Contrato renovable', d.EsRenovable == null ? null : Number(d.EsRenovable) ? 'Sí' : 'No');
  poner('Toma de razón', d.TomaRazon == null ? null : Number(d.TomaRazon) ? 'Sí' : 'No');
  poner('Productos o servicios', d.Items?.Cantidad);
  return f;
}

/**
 * Deja en el listado de la empresa en curso las licitaciones publicadas del catálogo que calzan con sus
 * palabras clave (las más recientes, hasta el máximo por palabra). No usa la API. Devuelve cuántas son nuevas.
 */
export function emparejarEmpresa() {
  const O = orgId();
  const keywords = getKeywords();
  if (!keywords.length) return 0;
  const s = getSettings();
  const max = Math.max(1, Number(s.maxPorKeyword) || 20);
  const filtros = filtrosEmpresa();
  // Licitaciones: con el detalle ya pedido. Compras Ágiles: basta el nombre que trae el listado.
  const candidatas = db.prepare(`SELECT codigo, texto, region, tipo, COALESCE(modalidad, 'licitacion') AS modalidad FROM mp_licitaciones
    WHERE estado_codigo = 5 AND fecha_cierre > ? AND (detalle_at IS NOT NULL OR modalidad = 'compra_agil') ORDER BY fecha_publicacion DESC`).all(ahora())
    .filter(c => pasaFiltros(filtros, c));
  let nuevas = 0;
  const idsNuevas = [];
  for (const kw of keywords) {
    const terminos = terminosDe(kw);
    // El máximo por palabra se aplica a cada modalidad por separado: las Compras Ágiles son muchas más y,
    // con un tope común, dejarían fuera a las licitaciones
    const todas = candidatas.filter(c => contieneTodos(terminos, c.texto || ''));
    const calzan = ['licitacion', 'compra_agil'].flatMap(m => todas.filter(c => c.modalidad === m).slice(0, max));
    for (const { codigo, modalidad } of calzan) {
      const previa = db.prepare('SELECT keywords, papelera_desde FROM licitaciones WHERE org_id = ? AND id = ?').get(O, codigo);
      if (previa?.papelera_desde) continue;   // la quitaron del listado: no vuelve sola
      const kws = new Set(previa?.keywords ? previa.keywords.split('|') : []);
      if (previa) {
        if (!kws.has(kw)) db.prepare('UPDATE licitaciones SET keywords = ? WHERE org_id = ? AND id = ?').run([...kws.add(kw)].join('|'), O, codigo);
        continue;
      }
      const c = db.prepare('SELECT * FROM mp_licitaciones WHERE codigo = ?').get(codigo);
      const d = JSON.parse(c.detalle_json);
      const ag = modalidad === 'compra_agil';
      // Compra Ágil: el bot no baja sus adjuntos (proceso "no_aplica"); se ven en Mercado Público
      const tipo = ag ? 'Compra Ágil (hasta 100 UTM)' : TIPOS[c.tipo] || c.tipo || '';
      db.prepare(`INSERT INTO licitaciones (org_id, id, nombre, descripcion, organismo, monto, estado, estado_codigo, estado_desde, tipo, region,
          fecha_publicacion, fecha_cierre, responsable, url_ficha, keywords, detalle_json, proceso, fuente, modalidad)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now','localtime'), ?, ?, ?, ?, ?, ?, ?, ?, ?, 'api', ?)`)
        .run(O, codigo, c.nombre, c.descripcion, c.organismo, tipo, nombreEstado(c.estado_codigo, c.estado), c.estado_codigo,
          tipo, c.region, (c.fecha_publicacion || '').slice(0, 10) || null, c.fecha_cierre,
          ag ? null : d.Comprador?.NombreUsuario || null, ag ? URL_FICHA_CA + encodeURIComponent(codigo) : URL_FICHA + encodeURIComponent(codigo),
          kw, JSON.stringify(ag ? fichaCompraAgil(d) : fichaDesdeApi(d)), ag ? 'no_aplica' : 'pendiente', ag ? 'compra_agil' : 'licitacion');
      nuevas++;
      if (ag && Array.isArray(d.documentos)) db.prepare('UPDATE licitaciones SET adjuntos_total = ? WHERE org_id = ? AND id = ?').run(d.documentos.length, O, codigo);
      db.prepare("INSERT OR IGNORE INTO avisos (org_id, licitacion_id, tipo, detalle) VALUES (?, ?, 'nueva', '')").run(O, codigo);
      // Presupuesto: en Compra Ágil el monto disponible lo informa el comprador y es el dato definitivo
      if (ag && c.monto_estimado > 0) {
        setPresupuesto(codigo, { resultado: { valor: c.monto_estimado, moneda: c.moneda || 'CLP', fuente: 'ficha', confianza: 'alta',
          documento: 'Ficha: Monto disponible', cita: 'Monto disponible informado por el comprador en la Compra Ágil' }, candidatos: [], nota: null });
      } else if (!ag) idsNuevas.push(codigo);
    }
    registrarProcesoBusqueda(kw, calzan.length);
  }
  // Presupuesto inicial con el monto de la ficha, sin esperar a los adjuntos (se recalcula cuando lleguen)
  if (idsNuevas.length) {
    (async () => { for (const id of idsNuevas) await actualizarPresupuesto(id).catch(() => {}); })();
  }
  return nuevas;
}

/**
 * Para explicarle al usuario qué está pasando con su búsqueda: cuántas publicadas calzan con sus palabras clave,
 * cuántas de ellas dejan pasar sus filtros y qué filtros tiene puestos. No modifica nada.
 */
export function diagnosticoCruce() {
  const s = getSettings();
  const keywords = getKeywords();
  const max = Math.max(1, Number(s.maxPorKeyword) || 20);
  const f = filtrosEmpresa();
  const todas = db.prepare(`SELECT texto, region, tipo, COALESCE(modalidad, 'licitacion') AS modalidad FROM mp_licitaciones
    WHERE estado_codigo = 5 AND fecha_cierre > ? AND (detalle_at IS NOT NULL OR modalidad = 'compra_agil')`).all(ahora());
  const cuenta = () => ({ licitacion: 0, compra_agil: 0 });
  const calzan = cuenta(), pasan = cuenta();
  let topado = false;
  const terminos = keywords.map(terminosDe);
  for (const c of todas) {
    if (!terminos.some(t => contieneTodos(t, c.texto || ''))) continue;
    calzan[c.modalidad]++;
    if (pasaFiltros(f, c)) pasan[c.modalidad]++;
  }
  for (const t of terminos) for (const m of ['licitacion', 'compra_agil']) {
    if (todas.filter(c => c.modalidad === m && contieneTodos(t, c.texto || '') && pasaFiltros(f, c)).length > max) topado = true;
  }
  const filtros = [];
  if (f.tipos.size) filtros.push('tamaño: ' + TAMANOS.filter(([k]) => f.tipos.has(k)).map(([, n]) => n).join(', '));
  if (f.regiones.length) filtros.push('regiones: ' + REGIONES.filter(([k]) => f.regiones.includes(k)).map(([, n]) => n).join(', '));
  if (f.excluir.length) filtros.push('sin las que digan: ' + lista(s.excluir).join(', '));
  if (f.modalidades !== 'ambas') filtros.push(f.modalidades === 'licitacion' ? 'se buscan solo licitaciones' : 'se buscan solo Compras Ágiles');
  return { calzan, pasan, filtros, max, topado, sinDetalle: db.prepare("SELECT COUNT(*) AS n FROM mp_licitaciones WHERE COALESCE(modalidad, 'licitacion') = 'licitacion' AND estado_codigo = 5 AND detalle_at IS NULL").get().n };
}

function emparejarTodas(log) {
  let total = 0;
  for (const o of listOrganizaciones()) {
    if (!['prueba', 'activa'].includes(o.plan_estado)) continue;
    try {
      const n = conOrg(o.id, emparejarEmpresa);
      if (n) log(`${o.nombre}: ${n} licitación(es) nueva(s) según sus palabras clave`);
      total += n;
    } catch (e) { log(`✗ ${o.nombre}: ${e.message}`); }
  }
  return total;
}

/**
 * Licitaciones de la empresa en curso que esperan al bot para bajar sus adjuntos. Con el ajuste «ninguna» (el
 * normal: los adjuntos se bajan con la extensión de navegador) el bot no tiene nada que bajar y no visita el sitio. Primero las que nunca se
 * intentaron (por cierre más próximo) y después las ya intentadas, de la más antigua a la más reciente: así una
 * que el sitio rechaza no se repite tramo tras tramo dejando a las demás sin turno. Con "solo favoritas",
 * el bot visita Mercado Público únicamente por las que el usuario marcó con ★ (menos visitas, menos bloqueos).
 */
// Qué hace el bot con los adjuntos: 'ninguna' (no visita el sitio), 'contar' (abre la ventana de adjuntos solo para
// anotar cuántos documentos tiene cada licitación; no descarga), 'todas' o 'favoritas' (los descarga).
const modoAdjuntos = () => { const m = getSettings().adjuntosSolo; return ['todas', 'favoritas', 'contar'].includes(m) ? m : 'ninguna'; };
export const soloContarAdjuntos = () => modoAdjuntos() === 'contar';
/** Licitaciones que esperan su tramo del bot. En modo 'contar', las que aún no tienen su total de documentos. */
export const pendientesDeAdjuntos = () => (modoAdjuntos() === 'ninguna' ? [] : db.prepare(`SELECT id, nombre, url_ficha FROM licitaciones
  WHERE org_id = ? AND papelera_desde IS NULL AND proceso IN ('pendiente', 'error') AND COALESCE(estado_codigo, 5) = 5
    AND COALESCE(modalidad, 'licitacion') = 'licitacion'
    AND (fecha_cierre IS NULL OR fecha_cierre > ?) AND (? = 0 OR favorita = 1) AND (? = 0 OR adjuntos_total IS NULL)
  ORDER BY adjuntos_intento IS NOT NULL, adjuntos_intento, fecha_cierre IS NULL, fecha_cierre`)
  .all(orgId(), ahora(), modoAdjuntos() === 'favoritas' ? 1 : 0, modoAdjuntos() === 'contar' ? 1 : 0));

/* ---------- Seguimiento que ve el usuario ---------- */

/** Historial y resultado de las licitaciones indicadas: { [id]: { eventos, adjudicacion } }. */
export function seguimientoDe(ids) {
  const salida = {};
  if (!ids.length) return salida;
  const marcas = ids.map(() => '?').join(', ');
  for (const e of db.prepare(`SELECT codigo, fecha, tipo, antes, despues FROM mp_eventos WHERE codigo IN (${marcas}) ORDER BY id`).all(...ids)) {
    (salida[e.codigo] ||= { eventos: [], adjudicacion: null }).eventos.push({ fecha: e.fecha, tipo: e.tipo, antes: e.antes, despues: e.despues });
  }
  for (const a of db.prepare(`SELECT codigo, adjudicacion_json FROM mp_licitaciones WHERE adjudicacion_json IS NOT NULL AND codigo IN (${marcas})`).all(...ids)) {
    (salida[a.codigo] ||= { eventos: [], adjudicacion: null }).adjudicacion = JSON.parse(a.adjudicacion_json);
  }
  return salida;
}

/* ---------- Sincronización ---------- */

/**
 * Sincroniza con la API. Es incremental: si se corta (apagado del servidor, falta de cuota), la siguiente
 * pasada continúa donde quedó. Devuelve un resumen.
 */
export async function sincronizarCatalogo() {
  if (sync.corriendo) throw new Error('Ya hay una sincronización en curso.');
  if (!apiConfigurada()) throw new Error('Falta el ticket de la API de Mercado Público.');
  Object.assign(sync, { corriendo: true, inicio: ahora(), fase: 'Publicadas', hechos: 0, total: 0, log: [] });
  const log = msg => { const l = `[${new Date().toLocaleTimeString('es-CL')}] ${msg}`; sync.log.push(l); console.log(`[API] ${l}`); };
  const r = { publicadas: 0, nuevasCatalogo: 0, cambiosEstado: 0, cambiosCierre: 0, detalles: 0, nuevasEmpresas: 0, comprasAgiles: 0, solicitudes: usoApiHoy(), error: null };
  const pedirDetalle = async codigo => {
    const d = await detalleLicitacion(codigo);
    r.detalles++;
    if (d) return aplicarDetalle(d);
    // La API no la entrega: se anota la consulta para no pedirla en cada pasada
    db.prepare('UPDATE mp_licitaciones SET detalle_at = ?, texto = COALESCE(texto, ?) WHERE codigo = ?')
      .run(ahora(), normalizar(db.prepare('SELECT nombre FROM mp_licitaciones WHERE codigo = ?').get(codigo)?.nombre), codigo);
    return false;
  };
  // 0) Compra Ágil primero: son compras de plazo corto y no deben esperar al detalle de las licitaciones nuevas.
  //    Trae las publicadas con cambios desde la última pasada y el estado de las que siguen las empresas.
  try {
    await sincronizarCompraAgil({ log, r, fase: (f, total = 0) => Object.assign(sync, { fase: f, hechos: 0, total }), avance: () => { sync.hechos++; }, emparejar: () => { r.nuevasEmpresas += emparejarTodas(log); } });
  } catch (e) {
    r.errorCompraAgil = e.message;
    log(`${e instanceof ApiSinCuota ? '⏸' : '✗'} Compra Ágil: ${e.message}`);
  }
  sync.fase = 'Publicadas';
  try {
    // 1) Publicadas: una sola solicitud trae todas, con nombre y fecha de cierre
    const activas = await licitacionesActivas();
    const marca = ahora();
    r.publicadas = activas.length;
    const enActivas = new Set();
    db.exec('BEGIN');
    try {
      const insertar = db.prepare("INSERT OR IGNORE INTO mp_licitaciones (codigo, nombre, estado_codigo, estado, fecha_cierre) VALUES (?, ?, 5, 'Publicada', ?)");
      const ver = db.prepare('UPDATE mp_licitaciones SET vista_at = ?, nombre = COALESCE(?, nombre) WHERE codigo = ?');
      for (const a of activas) {
        if (!a.CodigoExterno) continue;
        enActivas.add(a.CodigoExterno);
        r.nuevasCatalogo += Number(insertar.run(a.CodigoExterno, a.Nombre ?? null, fechaApi(a.FechaCierre)).changes);
        ver.run(marca, a.Nombre ?? null, a.CodigoExterno);
        const e = cambiarEstado(a.CodigoExterno, 5);         // p. ej. una suspendida que se reanuda
        const c = cambiarCierre(a.CodigoExterno, fechaApi(a.FechaCierre));
        if (e) r.cambiosEstado++;
        if (c) r.cambiosCierre++;
        if (e || c) propagar(a.CodigoExterno);
      }
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    log(`${activas.length} licitaciones publicadas (${r.nuevasCatalogo} nuevas en el catálogo${r.cambiosCierre ? `, ${r.cambiosCierre} con cambio de fecha de cierre` : ''})`);

    // 2) Seguimiento de las que alguna empresa tiene y aún pueden cambiar
    sync.fase = 'Seguimiento';
    const seguidas = new Set(db.prepare(`SELECT DISTINCT id FROM licitaciones WHERE COALESCE(modalidad, 'licitacion') = 'licitacion' AND COALESCE(estado_codigo, 5) NOT IN (${ESTADOS_FINALES.join(', ')})`).all().map(f => f.id));
    const porRevisar = new Set();
    const estadoCat = db.prepare('SELECT estado_codigo, detalle_at FROM mp_licitaciones WHERE codigo = ?');
    for (const id of seguidas) {
      const c = estadoCat.get(id);
      if (!c) { db.prepare('INSERT OR IGNORE INTO mp_licitaciones (codigo) VALUES (?)').run(id); porRevisar.add(id); continue; }   // capturada antes por el bot
      // Ya no figura entre las publicadas: cerró, la adjudicaron, la revocaron…
      if (!enActivas.has(id) && (c.estado_codigo == null || c.estado_codigo === 5)) porRevisar.add(id);
      // Cerrada o suspendida hace tiempo sin novedades: se vuelve a mirar cada tantos días
      else if ([6, 19].includes(c.estado_codigo) && (!c.detalle_at || c.detalle_at < new Date(Date.now() - REVISION_CERRADAS_DIAS * 86400000).toLocaleString('sv-SE').replace(' ', 'T'))) porRevisar.add(id);
    }
    // Cambios de estado de cada día desde la última sincronización (una cerrada que hoy se adjudica, etc.)
    const ultimo = getSettings().apiUltimoSeguimiento;
    const desde = new Date(Math.max(ultimo ? new Date(ultimo + 'T00:00:00').getTime() : Date.now() - 2 * 86400000, Date.now() - DIAS_ATRAS_MAX * 86400000));
    desde.setHours(0, 0, 0, 0);
    if ([...seguidas].some(id => !porRevisar.has(id) && estadoCat.get(id)?.estado_codigo !== 5)) {
      for (const dia = new Date(desde); dia <= new Date(); dia.setDate(dia.getDate() + 1)) {
        for (const estado of ['adjudicada', 'desierta', 'revocada', 'suspendida']) {
          for (const l of await licitacionesDelDia(dia, estado)) {
            if (seguidas.has(l.CodigoExterno) && estadoCat.get(l.CodigoExterno)?.estado_codigo !== Number(l.CodigoEstado)) porRevisar.add(l.CodigoExterno);
          }
        }
      }
    }
    sync.total = porRevisar.size;
    for (const id of porRevisar) {
      const antes = estadoCat.get(id)?.estado_codigo;
      await pedirDetalle(id);
      sync.hechos++;
      const despues = estadoCat.get(id)?.estado_codigo;
      if (antes != null && despues != null && antes !== despues) { r.cambiosEstado++; log(`${id}: ${nombreEstado(antes)} → ${nombreEstado(despues)}`); }
    }
    for (const id of seguidas) propagar(id);   // filas capturadas antes por el bot: toman el estado que ya conoce el catálogo
    setSetting('apiUltimoSeguimiento', marca.slice(0, 10));
    log(`Seguimiento: ${seguidas.size} licitaciones seguidas, ${porRevisar.size} consultadas, ${r.cambiosEstado} cambio(s) de estado`);

    // 3) Detalle de las publicadas nuevas (hace falta la descripción para cruzarlas con las palabras clave).
    //    Primero las que ya calzan por el nombre con alguna palabra de alguna empresa; el resto, por tandas.
    sync.fase = 'Detalle de nuevas';
    const terminos = listOrganizaciones().flatMap(o => conOrg(o.id, getKeywords)).map(terminosDe);
    const sinDetalle = db.prepare("SELECT codigo, nombre FROM mp_licitaciones WHERE COALESCE(modalidad, 'licitacion') = 'licitacion' AND estado_codigo = 5 AND detalle_at IS NULL AND vista_at = ?").all(marca);
    const prioridad = c => (terminos.some(t => contieneTodos(t, normalizar(c.nombre))) ? 0 : 1);
    const tanda = sinDetalle.sort((a, b) => prioridad(a) - prioridad(b)).slice(0, Math.max(0, Number(getSettings().apiDetallesPorTramo) || 300));
    Object.assign(sync, { hechos: 0, total: tanda.length });
    let parcial = 0;
    for (const c of tanda) {
      await pedirDetalle(c.codigo);
      sync.hechos++;
      // Cada cierto número se cruzan con las empresas, para que vayan apareciendo sin esperar al final
      if (++parcial % 50 === 0) r.nuevasEmpresas += emparejarTodas(log);
    }
    if (sinDetalle.length) log(`Detalle de ${tanda.length} licitaciones nuevas${sinDetalle.length > tanda.length ? ` (quedan ${sinDetalle.length - tanda.length} para las próximas sincronizaciones)` : ''}`);

    // Limpieza: lo que dejó de estar publicado y ninguna empresa sigue
    const limite = new Date(Date.now() - SIN_USO_DIAS * 86400000).toLocaleString('sv-SE').replace(' ', 'T');
    db.prepare(`DELETE FROM mp_licitaciones WHERE (vista_at IS NULL OR vista_at < ?) AND creada < ?
      AND codigo NOT IN (SELECT id FROM licitaciones)`).run(limite, limite.replace('T', ' '));
    db.prepare('DELETE FROM mp_eventos WHERE codigo NOT IN (SELECT codigo FROM mp_licitaciones)').run();
  } catch (e) {
    r.error = e.message;
    log(`${e instanceof ApiSinCuota ? '⏸' : '✗'} ${e.message}`);
  }
  // 4) Cruce con las palabras clave: no usa la API, así que se hace aunque lo anterior haya fallado
  sync.fase = 'Cruce con palabras clave';
  r.nuevasEmpresas += emparejarTodas(log);
  // 5) Mínimo de documentos de cada licitación, leído de su ficha pública (no usa la API ni la ventana de adjuntos)
  sync.fase = 'Documentos de cada ficha';
  try { r.fichas = await completarAnexosFicha(log); } catch (e) { log(`✗ Fichas: ${e.message}`); }
  r.solicitudes = usoApiHoy() - r.solicitudes;
  r.fin = ahora();
  log(`Fin: ${r.detalles} detalles, ${r.cambiosEstado} cambios de estado, ${r.nuevasEmpresas} licitaciones nuevas para las empresas · ${r.solicitudes} solicitudes (van ${usoApiHoy()} hoy)`);
  setSetting('apiUltimaSync', r.fin);
  setSetting('apiUltimoResumen', JSON.stringify(r));
  Object.assign(sync, { corriendo: false, fase: '', ultimo: r });
  return r;
}
