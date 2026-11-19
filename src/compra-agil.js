// Compra Ágil (API v2 de Mercado Público). Usa el mismo catálogo que las licitaciones (mp_licitaciones, con
// modalidad = 'compra_agil') para que la búsqueda por palabras, los filtros, el seguimiento y los avisos
// funcionen igual. Diferencias con las licitaciones:
//   - Se publican unas 5.900 al día y duran poco. Del listado se guarda lo básico de cada una (nombre, monto,
//     organismo, región, cierre) y las palabras clave se comparan SOLO con el nombre. El detalle (descripción
//     y productos) se pide únicamente para las que alguna empresa ya tiene en su listado.
//     ALCANCE PENDIENTE: las que mencionan la palabra clave solo en la descripción o en los productos no se
//     detectan. Calzar con el detalle de todas costaría unas 5.900 solicitudes diarias (de 10.000) y varias
//     horas, por lo lenta que es la API. Camino previsto: abrir una ventana nocturna de carga (más horas de
//     servidor, por ejemplo de madrugada) y completar ahí el detalle de las publicadas del día.
//   - El bot no baja sus adjuntos (proceso 'no_aplica'): la API solo entrega el nombre de cada archivo.
//   - Estados propios, llevados a los códigos del catálogo: publicada 5, cerrada 6, desierta 7,
//     proveedor seleccionado 8, cancelada 18.
import { db, getSettings, setSetting } from './db.js';
import { normalizar } from './texto.js';
import { comprasAgilesConCambios, detalleCompraAgil } from './chilecompra.js';
import { cambiarEstado, cambiarCierre, propagar } from './catalogo.js';

export const URL_FICHA_CA = 'https://buscador.mercadopublico.cl/ficha?code=';
const ESTADO_CA = { publicada: 5, cerrada: 6, desierta: 7, proveedor_seleccionado: 8, oc_emitida: 8, cancelada: 18 };
const VENTANA_H = 3;            // los cambios se piden por tramos de estas horas (cada consulta entrega a lo más 10.000)
const ATRAS_MAX_H = 72;         // tras una pausa larga (fin de semana) no se mira más atrás que esto: ya cerraron
const SOLAPE_MIN = 10;          // la API agrupa los cambios cada 5 minutos: se repite un poco de la pasada anterior
const PAGINAS_MAX = 400;        // tope de páginas por pasada (20.000 compras), por si la API devuelve de más
const DETALLES_MAX = 60;        // detalles por pasada: los de las recién calzadas y el seguimiento de las cerradas
const REVISAR_CADA_H = 3;       // una compra ya cerrada se vuelve a consultar con esta separación, hasta su resultado
const SEGUIR_DIAS = 20;         // pasado este plazo desde el cierre sin resultado, se deja de consultar

const local = d => d.toLocaleString('sv-SE').replace(' ', 'T');   // AAAA-MM-DDTHH:MM:SS en hora local
// La API mezcla "2026-11-18 17:04", "2026-11-19T17:15:00Z" y "2026-11-18T17:05:01.363Z": todas son hora de Chile
const fecha = f => { const m = String(f || '').match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::(\d{2}))?/); return m ? `${m[1]}T${m[2]}:${m[3] || '00'}` : null; };
const fmt = f => { const m = String(fecha(f) || '').match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}:\d{2})/); return m ? `${m[3]}-${m[2]}-${m[1]} ${m[4]}` : null; };
const pesos = (n, moneda) => `${!moneda || moneda === 'CLP' ? '$ ' : ''}${Number(n).toLocaleString('es-CL', { maximumFractionDigits: 2 })}${moneda && moneda !== 'CLP' ? ' ' + moneda : ''}`;

/** Campos de la ficha que ve el usuario, a partir del listado o del detalle de la API. */
export function fichaCompraAgil(d) {
  const f = {};
  const poner = (k, v) => { const t = v === null || v === undefined ? '' : String(v).trim(); if (t) f[k] = t; };
  poner('Modalidad', 'Compra Ágil');
  poner('Estado', d.estado?.glosa);
  poner('Llamado', d.convocatoria?.descripcion);
  const monto = d.presupuesto?.monto_disponible ?? d.montos?.monto_disponible;
  const moneda = d.presupuesto?.moneda ?? d.montos?.moneda;
  if (Number(monto) > 0) poner('Monto disponible', pesos(monto, moneda));
  poner('Fecha de publicación', fmt(d.fechas?.fecha_publicacion));
  poner('Fecha de cierre', fmt(d.fechas?.fecha_cierre));
  poner('Cierre del primer llamado', fmt(d.convocatoria?.fecha_cierre_primer_llamado ?? d.fechas?.fecha_cierre_primer_llamado));
  poner('Cierre del segundo llamado (si lo hay)', fmt(d.convocatoria?.fecha_cierre_segundo_llamado ?? d.fechas?.fecha_cierre_segundo_llamado));
  poner('Unidad de compra', d.institucion?.unidad_compra);
  poner('Región', d.institucion?.nombre_region);
  poner('Dirección de entrega', d.entrega?.direccion_entrega);
  if (Number(d.entrega?.plazo_entrega_dias) > 0) poner('Plazo de entrega', `${d.entrega.plazo_entrega_dias} día(s)`);
  (d.productos_solicitados || []).slice(0, 15).forEach((p, i) => poner(`Producto ${i + 1}`, `${p.cantidad ?? ''} ${p.unidad_medida || ''} · ${p.nombre || ''}${p.descripcion ? ': ' + p.descripcion : ''}`.trim()));
  if ((d.productos_solicitados || []).length > 15) poner('Más productos', `${d.productos_solicitados.length - 15} adicionales en Mercado Público`);
  if ((d.documentos || []).length) poner('Documentos en Mercado Público', d.documentos.map(x => x.nombre).join(', '));
  poner('Cotizaciones recibidas', d.resumen?.total_ofertas_recibidas);
  poner('Motivo', d.motivos?.motivo_cancelacion || d.motivos?.motivo_desierta || d.motivos?.motivo_seleccion);
  return f;
}

/** Resultado de una compra con proveedor seleccionado, a partir de las cotizaciones que entregue la API. */
function resultado(d) {
  const cot = Array.isArray(d.proveedores_cotizando) ? d.proveedores_cotizando : [];
  const elegida = c => c.seleccion?.proveedor_seleccionado === true || /selecc|adjudic|ganad/i.test(String(c.estado_por_comprador || c.estado_cotizacion?.glosa || ''));
  const ganadores = cot.filter(elegida).map(c => ({ rut: c.rut_proveedor, nombre: c.razon_social, items: (c.productos_cotizados || []).length, monto: Math.round(Number(c.monto_total ?? c.valor_neto) || 0) }));
  return { fecha: fecha(d.fechas?.fecha_ultimo_cambio), numero: null, oferentes: cot.length || d.resumen?.total_ofertas_recibidas || null, urlActa: null,
    moneda: d.presupuesto?.moneda || 'CLP', items: (d.productos_solicitados || []).length || null, ganadores };
}

/** Guarda lo que trae el listado de una compra publicada. Devuelve true si es nueva en el catálogo. */
function guardarListado(it, marca) {
  const codigo = it.codigo;
  const estado = ESTADO_CA[it.estado?.codigo] ?? 5;
  const cierre = fecha(it.fechas?.fecha_cierre);
  const existe = db.prepare('SELECT 1 FROM mp_licitaciones WHERE codigo = ?').get(codigo);
  if (!existe) {
    db.prepare(`INSERT INTO mp_licitaciones (codigo, modalidad, nombre, estado_codigo, estado, organismo, region, tipo, moneda, monto_estimado,
        fecha_publicacion, fecha_cierre, texto, detalle_json, vista_at) VALUES (?, 'compra_agil', ?, ?, ?, ?, ?, 'AG', ?, ?, ?, ?, ?, ?, ?)`)
      .run(codigo, it.nombre ?? null, estado, it.estado?.glosa || 'Publicada', it.institucion?.organismo_comprador?.trim() ?? null, it.institucion?.nombre_region?.trim() ?? null,
        it.montos?.moneda ?? 'CLP', it.montos?.monto_disponible_clp ?? it.montos?.monto_disponible ?? null, fecha(it.fechas?.fecha_publicacion), cierre,
        normalizar(it.nombre), JSON.stringify(it), marca);
    return true;
  }
  const e = cambiarEstado(codigo, estado, it.estado?.glosa);
  const c = cambiarCierre(codigo, cierre);   // p. ej. al abrirse el segundo llamado
  db.prepare('UPDATE mp_licitaciones SET vista_at = ?, monto_estimado = COALESCE(?, monto_estimado) WHERE codigo = ?')
    .run(marca, it.montos?.monto_disponible_clp ?? it.montos?.monto_disponible ?? null, codigo);
  if (e || c) propagar(codigo);
  return false;
}

/** Guarda el detalle de una compra: descripción, productos y, si corresponde, el resultado. */
function guardarDetalle(d) {
  const codigo = d.codigo;
  const estado = ESTADO_CA[d.estado?.codigo] ?? null;
  if (estado != null) cambiarEstado(codigo, estado, d.estado?.glosa);
  cambiarCierre(codigo, fecha(d.fechas?.fecha_cierre));
  // El texto de búsqueda sigue siendo solo el nombre, para que todas las compras se comparen con la misma vara
  db.prepare(`UPDATE mp_licitaciones SET descripcion = ?, detalle_json = ?, adjudicacion_json = ?, detalle_at = ? WHERE codigo = ?`)
    .run(d.descripcion ?? null, JSON.stringify({ ...d, proveedores_cotizando: undefined }), estado === 8 ? JSON.stringify(resultado(d)) : null, local(new Date()), codigo);
  propagar(codigo);
  // La ficha y la descripción llegan a las empresas que la tienen (sin tocar lo que el usuario corrigió)
  db.prepare("UPDATE licitaciones SET descripcion = ?, detalle_json = ?, adjuntos_total = ? WHERE id = ? AND modalidad = 'compra_agil'")
    .run(d.descripcion ?? null, JSON.stringify(fichaCompraAgil(d)), Array.isArray(d.documentos) ? d.documentos.length : null, codigo);
}

/**
 * Pasada de Compra Ágil dentro de la sincronización general.
 * @param log, r (resumen que se completa), fase(nombre, total), avance(), emparejar() -> cruza con las empresas
 */
export async function sincronizarCompraAgil({ log, r, fase, avance, emparejar }) {
  const ahora = new Date();
  const marca = local(ahora);
  // 1) Publicadas con cambios desde la última pasada, por tramos
  const ultima = getSettings().apiCaUltima;
  let desde = new Date(Math.max(ultima ? new Date(ultima).getTime() - SOLAPE_MIN * 60_000 : ahora.getTime() - 24 * 3600_000, ahora.getTime() - ATRAS_MAX_H * 3600_000));
  fase('Compra Ágil');
  let paginas = 0, vistas = 0, nuevas = 0;
  while (desde < ahora && paginas < PAGINAS_MAX) {
    const hasta = new Date(Math.min(desde.getTime() + VENTANA_H * 3600_000, ahora.getTime()));
    for (let pagina = 1; paginas < PAGINAS_MAX; pagina++) {
      const p = await comprasAgilesConCambios(local(desde), local(hasta), pagina);
      paginas++;
      const items = p?.items || [];
      db.exec('BEGIN');
      try { for (const it of items) if (it?.codigo) { vistas++; if (guardarListado(it, marca)) nuevas++; } db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; }
      if (!items.length || pagina >= (p?.paginacion?.total_paginas || 1)) break;
    }
    // El avance queda guardado tramo a tramo: si la pasada se corta, la siguiente sigue desde aquí
    setSetting('apiCaUltima', local(hasta));
    desde = hasta;
    emparejar();
  }
  r.comprasAgiles = nuevas;
  log(`Compra Ágil: ${vistas} publicadas con cambios (${nuevas} nuevas en el catálogo) · ${paginas} consulta(s)`);

  // 2) Detalle: primero las que las empresas acaban de recibir (aún sin descripción); luego el seguimiento de
  //    las que ya cerraron y esperan resultado
  const sinDetalle = db.prepare(`SELECT DISTINCT l.id FROM licitaciones l JOIN mp_licitaciones c ON c.codigo = l.id
    WHERE l.modalidad = 'compra_agil' AND c.detalle_at IS NULL AND l.papelera_desde IS NULL ORDER BY l.fecha_cierre`).all().map(f => f.id);
  const limiteRevision = local(new Date(ahora.getTime() - REVISAR_CADA_H * 3600_000));
  const limiteSeguir = local(new Date(ahora.getTime() - SEGUIR_DIAS * 86400_000));
  const porSeguir = db.prepare(`SELECT DISTINCT l.id FROM licitaciones l JOIN mp_licitaciones c ON c.codigo = l.id
    WHERE l.modalidad = 'compra_agil' AND COALESCE(c.estado_codigo, 5) IN (5, 6) AND c.fecha_cierre < ? AND c.fecha_cierre > ?
      AND c.detalle_at IS NOT NULL AND c.detalle_at < ? AND (l.papelera_desde IS NULL OR l.favorita = 1) ORDER BY c.detalle_at`).all(marca, limiteSeguir, limiteRevision).map(f => f.id);
  const tanda = [...sinDetalle, ...porSeguir].slice(0, DETALLES_MAX);
  fase('Compra Ágil: detalle', tanda.length);
  let cambios = 0;
  for (const id of tanda) {
    const antes = db.prepare('SELECT estado_codigo FROM mp_licitaciones WHERE codigo = ?').get(id)?.estado_codigo;
    const d = await detalleCompraAgil(id);
    r.detalles++;
    if (d) guardarDetalle(d);
    else db.prepare('UPDATE mp_licitaciones SET detalle_at = ? WHERE codigo = ?').run(local(new Date()), id);   // ya no existe: no se insiste
    const despues = db.prepare('SELECT estado_codigo, estado FROM mp_licitaciones WHERE codigo = ?').get(id);
    if (antes != null && despues && antes !== despues.estado_codigo) { cambios++; r.cambiosEstado++; log(`${id}: ahora ${despues.estado}`); }
    avance();
  }
  if (tanda.length) log(`Compra Ágil: ${tanda.length} detalle(s) consultados, ${cambios} cambio(s) de estado${sinDetalle.length + porSeguir.length > tanda.length ? ` (quedan ${sinDetalle.length + porSeguir.length - tanda.length} para la próxima pasada)` : ''}`);
}
