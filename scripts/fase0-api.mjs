// Fase 0: mide la API de ChileCompra con llamadas reales (unas 25 solicitudes en total).
// Uso: CHILECOMPRA_TICKET=xxxx node scripts/fase0-api.mjs
// No imprime datos personales: de cada respuesta muestra conteos, tiempos y nombres de campos.

const TICKET = process.env.CHILECOMPRA_TICKET;
if (!TICKET) {
  console.error('Falta CHILECOMPRA_TICKET. Ejemplo: CHILECOMPRA_TICKET=xxxx node scripts/fase0-api.mjs');
  process.exit(1);
}

const V1 = 'https://api.mercadopublico.cl/servicios/v1/publico';
const V2 = 'https://api2.mercadopublico.cl/v2/compra-agil';
const PAUSA_MS = 2000; // una solicitud a la vez; con menos pausa la v1 responde 10500 (peticiones simultáneas)
let solicitudes = 0;

const dormir = (ms) => new Promise((r) => setTimeout(r, ms));
const ddmmaaaa = (d) =>
  `${String(d.getDate()).padStart(2, '0')}${String(d.getMonth() + 1).padStart(2, '0')}${d.getFullYear()}`;

async function pedir(url, opciones = {}, intento = 1) {
  const r = await pedirUna(url, opciones);
  if (r.json?.Codigo === 10500 && intento < 4) { await dormir(5000 * intento); return pedir(url, opciones, intento + 1); }
  return r;
}

async function pedirUna(url, opciones = {}) {
  await dormir(PAUSA_MS);
  solicitudes++;
  const inicio = Date.now();
  try {
    const r = await fetch(url, { ...opciones, signal: AbortSignal.timeout(60_000) });
    const texto = await r.text();
    let json = null;
    try { json = JSON.parse(texto); } catch { /* respuesta no JSON */ }
    return { ok: r.ok, estado: r.status, ms: Date.now() - inicio, bytes: texto.length, json, texto, cabeceras: r.headers };
  } catch (e) {
    return { ok: false, estado: 0, ms: Date.now() - inicio, bytes: 0, json: null, texto: String(e), cabeceras: new Headers() };
  }
}

const v1 = (recurso, params) =>
  pedir(`${V1}/${recurso}.json?${new URLSearchParams({ ...params, ticket: TICKET })}`);
const v2 = (ruta = '', params = {}) =>
  pedir(`${V2}${ruta}${Object.keys(params).length ? '?' + new URLSearchParams(params) : ''}`, { headers: { ticket: TICKET } });

// Lista las rutas de campos con valor (no nulo ni vacío) de un objeto, sin mostrar los valores.
function campos(obj, prefijo = '', salida = new Set()) {
  if (Array.isArray(obj)) { if (obj.length) campos(obj[0], prefijo + '[]', salida); return salida; }
  if (obj && typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj)) campos(v, prefijo ? `${prefijo}.${k}` : k, salida);
    return salida;
  }
  if (obj !== null && obj !== '' && obj !== undefined) salida.add(prefijo);
  return salida;
}

function linea(titulo, r, extra = '') {
  console.log(`${titulo.padEnd(46)} HTTP ${r.estado}  ${String(r.ms).padStart(6)} ms  ${String(r.bytes).padStart(9)} bytes  ${extra}`);
  if (!r.ok || (r.json && r.json.Codigo)) console.log('    respuesta:', r.texto.slice(0, 300));
}

const hoy = new Date();
const ayer = new Date(Date.now() - 86_400_000);
// Último día hábil completo: si ayer fue fin de semana, retrocede al viernes.
const habil = new Date(ayer);
while ([0, 6].includes(habil.getDay())) habil.setDate(habil.getDate() - 1);

console.log(`\nFase 0 · API ChileCompra · ${hoy.toISOString()}\nDía de referencia: ${habil.toDateString()}\n`);

// ---------- Licitaciones (v1) ----------
console.log('== Licitaciones (v1)');
const activas = await v1('licitaciones', { estado: 'activas' });
const listaActivas = activas.json?.Listado ?? [];
linea('activas (todas las publicadas)', activas, `${activas.json?.Cantidad ?? '?'} licitaciones`);
if (listaActivas.length) console.log('    campos del listado:', [...campos(listaActivas[0])].join(', '));

for (const estado of ['publicada', 'cerrada', 'adjudicada', 'desierta', 'revocada', 'suspendida']) {
  const r = await v1('licitaciones', { fecha: ddmmaaaa(habil), estado });
  linea(`del día, estado ${estado}`, r, `${r.json?.Cantidad ?? '?'}`);
}
const delDia = await v1('licitaciones', { fecha: ddmmaaaa(habil) });
linea('del día, sin estado', delDia, `${delDia.json?.Cantidad ?? '?'}`);

let detalleLic = null;
if (listaActivas.length) {
  detalleLic = await v1('licitaciones', { codigo: listaActivas[0].CodigoExterno });
  const lic = detalleLic.json?.Listado?.[0];
  linea('detalle de una publicada', detalleLic);
  if (lic) {
    const c = [...campos(lic)];
    console.log(`    ${c.length} campos con valor. Ítems: ${lic.Items?.Cantidad ?? '?'}. Monto estimado visible: ${lic.MontoEstimado != null}`);
    console.log('    ¿trae adjuntos o documentos?:', c.filter((x) => /adjunt|document|anexo|archivo/i.test(x)).join(', ') || 'no');
    console.log('    campos:', c.join(', '));
  }
}

const adjudicadas = await v1('licitaciones', { fecha: ddmmaaaa(habil), estado: 'adjudicada' });
const unaAdj = adjudicadas.json?.Listado?.[0];
if (unaAdj) {
  const r = await v1('licitaciones', { codigo: unaAdj.CodigoExterno });
  const lic = r.json?.Listado?.[0];
  linea('detalle de una adjudicada', r);
  if (lic) {
    const items = lic.Items?.Listado ?? [];
    const conGanador = items.filter((i) => i.Adjudicacion?.RutProveedor).length;
    console.log(`    ítems: ${items.length}, con proveedor adjudicado: ${conGanador}, con monto unitario: ${items.filter((i) => i.Adjudicacion?.MontoUnitario).length}`);
    console.log(`    acta: ${Boolean(lic.Adjudicacion?.UrlActa)}, número de oferentes: ${lic.Adjudicacion?.NumeroOferentes ?? 'sin dato'}`);
  }
}

// ---------- Órdenes de compra (v1) ----------
console.log('\n== Órdenes de compra (v1)');
const ocs = await v1('ordenesdecompra', { fecha: ddmmaaaa(habil), estado: 'todos' });
const listaOc = ocs.json?.Listado ?? [];
linea('del día, todos los estados', ocs, `${ocs.json?.Cantidad ?? '?'} órdenes`);
if (listaOc.length) {
  console.log('    campos del listado:', [...campos(listaOc[0])].join(', '));
  const r = await v1('ordenesdecompra', { codigo: listaOc[0].Codigo });
  const oc = r.json?.Listado?.[0];
  linea('detalle de una orden', r);
  if (oc) console.log(`    tipo: ${oc.Tipo}, licitación asociada: ${Boolean(oc.CodigoLicitacion)}, ítems: ${oc.Items?.Cantidad ?? '?'}\n    campos: ${[...campos(oc)].join(', ')}`);
}

// ---------- Compra Ágil (v2) ----------
console.log('\n== Compra Ágil (v2)');
const iso = (d) => d.toISOString().slice(0, 19) + 'Z';
const desde = new Date(habil); desde.setHours(0, 0, 0, 0);
const hasta = new Date(habil); hasta.setHours(23, 59, 59, 0);

const publicadasDia = await v2('', { publicado_desde: iso(desde), publicado_hasta: iso(hasta), tamano_pagina: 50, ordenar_por: 'FechaPublicacion' });
const pag = publicadasDia.json?.payload?.paginacion;
linea('publicadas en el día (página 1 de 50)', publicadasDia, `${pag?.total_resultados ?? '?'} en total, ${pag?.total_paginas ?? '?'} páginas`);
const itemsCA = publicadasDia.json?.payload?.items ?? [];
if (itemsCA.length) console.log('    campos del listado:', [...campos(itemsCA[0])].join(', '));

const cambiosDia = await v2('', { cambio_desde: iso(desde), cambio_hasta: iso(hasta), tamano_pagina: 50 });
const pagC = cambiosDia.json?.payload?.paginacion;
linea('con cambios en el día', cambiosDia, `${pagC?.total_resultados ?? '?'} en total, ${pagC?.total_paginas ?? '?'} páginas`);

const cambiosHora = await v2('', { ttl_cambio_ms: 3_600_000, tamano_pagina: 50 });
linea('con cambios en la última hora', cambiosHora, `${cambiosHora.json?.payload?.paginacion?.total_resultados ?? '?'}`);

const abiertas = await v2('', { estado: 'publicada', tamano_pagina: 10 });
linea('abiertas ahora (todas)', abiertas, `${abiertas.json?.payload?.paginacion?.total_resultados ?? '?'}`);

if (itemsCA.length) {
  const r = await v2('/' + encodeURIComponent(itemsCA[0].codigo));
  linea('detalle de una publicada', r);
  if (r.json?.payload) console.log('    campos:', [...campos(r.json.payload)].join(', '));
}
const seleccionadas = await v2('', { estado: 'proveedor_seleccionado', tamano_pagina: 10 });
const unaSel = seleccionadas.json?.payload?.items?.[0];
if (unaSel) {
  const r = await v2('/' + encodeURIComponent(unaSel.codigo));
  const p = r.json?.payload;
  linea('detalle de una con proveedor elegido', r);
  if (p) {
    const cot = p.proveedores_cotizando ?? [];
    console.log(`    cotizaciones: ${cot.length}, con monto total: ${cot.filter((c) => c.monto_total != null).length}, documentos: ${(p.documentos ?? []).length}, orden de compra: ${p.orden_compra?.id_orden_compra != null || p.id_orden_compra != null}`);
    if (cot.length) console.log('    campos de una cotización:', [...campos(cot[0])].join(', '));
  }
}
const cabeceras = [...cambiosHora.cabeceras.entries()].filter(([k]) => /rate|quota|limit|retry|remaining/i.test(k));
console.log('    cabeceras de cuota:', cabeceras.length ? JSON.stringify(cabeceras) : 'ninguna');

// ---------- Proyección de cuota ----------
console.log('\n== Proyección de consumo diario (cuota: 10.000 solicitudes)');
const nLic = Number(delDia.json?.Cantidad) || 0;
const nCA = Number(pag?.total_resultados) || 0;
const nCambios = Number(pagC?.total_resultados) || 0;
console.log(`Licitaciones con movimiento en el día: ${nLic} → hasta ${nLic} solicitudes de detalle`);
console.log(`Compras Ágiles publicadas en el día: ${nCA} → ${Math.ceil(nCA / 50)} páginas de listado + ${nCA} detalles si se piden todos`);
console.log(`Compras Ágiles con cambios en el día: ${nCambios} → ${Math.ceil(nCambios / 50)} páginas de listado`);
console.log(`Solicitudes usadas por esta medición: ${solicitudes}`);
