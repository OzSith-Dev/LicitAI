const $ = sel => document.querySelector(sel);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

async function api(url, opts = {}) {
  const res = await fetch(url, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    body: opts.body && typeof opts.body !== 'string' ? JSON.stringify(opts.body) : opts.body,
  });
  if (res.status === 401) { location.href = '/login' + location.hash; throw new Error('Sesión expirada.'); }
  const data = res.headers.get('content-type')?.includes('json') ? await res.json() : await res.text();
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}

/* ---------- Navegación ---------- */
function currentTab() {
  const t = location.hash.replace('#', '').split('?')[0];
  if (t === 'ejecuciones' || t === 'bot') return 'buscador';
  if (t === 'empresas' && (!document.body.classList.contains('es-propietario') || document.body.classList.contains('una-empresa'))) return 'licitaciones';
  return ['licitaciones', 'buscador', 'papelera', 'config', 'empresas'].includes(t) ? t : 'licitaciones';
}
function showTab() {
  const tab = currentTab();
  document.querySelectorAll('.view').forEach(v => { v.hidden = v.id !== `view-${tab}`; });
  document.querySelectorAll('[data-tab]').forEach(a => a.classList.toggle('active', a.dataset.tab === tab));
  cerrarMenuUsuario();
  if (tab === 'config' || tab === 'buscador') loadConfig();
  if (tab === 'config') {
    if (esPropietario()) { loadDiccionario(); loadCorreos(); }
    // Quien no es administrador solo ve lo suyo: su extensión y su Google Drive
    if (document.body.classList.contains('es-admin')) {
      loadUsuarios(); loadEmpresaPropia();
      if (!document.body.classList.contains('una-empresa')) loadPlan();
    }
    // Menú › Usuarios: lleva directo al administrador de usuarios
    if (location.hash.startsWith('#config?usuarios')) requestAnimationFrame(() => $('#panel-usuarios').scrollIntoView({ block: 'start' }));
    if (location.hash.startsWith('#config?midrive')) requestAnimationFrame(() => $('#panel-drive').scrollIntoView({ block: 'start' }));
  }
  if (tab === 'empresas') loadEmpresas();
  if (tab === 'buscador') loadEjecuciones();
  if (tab === 'papelera') loadPapelera(); else loadPapeleraResumen();
  if (tab === 'licitaciones') loadLicitaciones();
}
window.addEventListener('hashchange', showTab);

/* ---------- Días al cierre (calculado en vivo) ---------- */
function cierreInfo(iso) {
  if (!iso) return { txt: 'Sin fecha', corto: 'Sin fecha', cls: '', dias: Infinity };
  const ms = new Date(iso) - Date.now();
  const dias = ms / 86400000;
  if (ms < 0) return { txt: 'Cerrada', corto: 'Cerrada', cls: 'danger', dias };
  if (dias < 1) {
    const h = Math.max(1, Math.round(ms / 3600000));
    return { txt: `Cierra en ${h} h`, corto: `${h} h`, cls: 'danger', dias };
  }
  const d = Math.floor(dias);
  return { txt: `${d} día${d === 1 ? '' : 's'} para el cierre`, corto: `${d} día${d === 1 ? '' : 's'}`, cls: d <= 3 ? 'danger' : d <= 7 ? 'warn' : 'ok', dias };
}
// Columna Publicación: fecha corta y hace cuánto se publicó
function pubInfo(iso) {
  if (!iso) return '<span class="muted">—</span>';
  const d = new Date(iso.length === 10 ? iso + 'T00:00:00' : iso);
  const dias = Math.floor((new Date().setHours(0, 0, 0, 0) - new Date(d).setHours(0, 0, 0, 0)) / 864e5);
  const hace = dias <= 0 ? 'hoy' : dias === 1 ? 'ayer' : `hace ${dias} días`;
  return `<b title="${esc(fmtFecha(iso))}">${esc(fmtCorta(iso.slice(0, 10)))}</b><small>${hace}</small>`;
}
// Fecha corta para la lista: "26 oct 15:01" (con año solo si no es el actual)
const fmtCorta = iso => {
  if (!iso) return '—';
  const d = new Date(iso.length === 10 ? iso + 'T00:00:00' : iso);
  const opts = { day: 'numeric', month: 'short' };
  if (d.getFullYear() !== new Date().getFullYear()) opts.year = 'numeric';
  if (iso.length > 10) Object.assign(opts, { hour: '2-digit', minute: '2-digit', hour12: false });
  return d.toLocaleString('es-CL', opts).replace(',', '');
};
const fmtFecha = iso => {
  if (!iso) return '—';
  const d = new Date(iso.length === 10 ? iso + 'T00:00:00' : iso);
  const opts = { day: '2-digit', month: 'short', year: 'numeric' };
  if (iso.length > 10) Object.assign(opts, { hour: '2-digit', minute: '2-digit' });
  return d.toLocaleString('es-CL', opts);
};

/* ---------- Presupuesto ---------- */
const fmtMonto = (v, m = 'CLP') => v == null ? '' : m === 'CLP' ? '$' + Number(v).toLocaleString('es-CL') : `${m} ${Number(v).toLocaleString('es-CL')}`;
const FUENTE = { ficha: 'Ficha', documento: 'Documento', diccionario: 'Diccionario', claude: 'Claude', gemini: 'Gemini', ia: 'IA', manual: 'Manual' };
const CONF_CLS = { alta: 'ok', media: 'yellow', baja: 'danger', pendiente: 'info' };
const CONF_TXT = { alta: 'Muy Confiable', media: 'Confiable', baja: 'Poco Confiable', pendiente: 'Revisión IA pendiente' };
// Grado de confianza para mostrar; una corrección manual es la decisión del usuario
const confianzaDe = l => l.presupuesto_fuente === 'manual'
  ? ['Manual', 'ok'] : [CONF_TXT[l.presupuesto_confianza] || l.presupuesto_confianza || '', CONF_CLS[l.presupuesto_confianza] || ''];

// Mientras falten los adjuntos, el presupuesto es provisorio: sin valor, se espera a los documentos para validarlo;
// con el valor de la información general de la ficha, se espera a los documentos para ratificarlo.
function pptoEspera(l) {
  if (esAgil(l) || !puedeBajar(l)) return '';   // en Compra Ágil el monto es el que informa la API: no depende de los adjuntos
  if (l.presupuesto_valor == null) return '<small class="ppto-espera" title="El presupuesto se busca también en las bases y anexos; todavía no se han descargado los adjuntos de esta licitación.">Se espera la descarga de los adjuntos para validar</small>';
  if (l.presupuesto_fuente === 'ficha') return '<small class="ppto-espera" title="Este valor viene de la información general de la licitación. Al descargar los adjuntos se compara con lo que dicen las bases.">Se espera descargar los adjuntos para ratificar el valor</small>';
  return '';
}

function pptoResumen(l) {
  if (l.presupuesto_valor == null) {
    const rango = l.monto && l.monto !== '$' ? l.monto : '';
    return `<span class="muted">—</span><div class="ppto-src"><span title="${esc(rango)}">${rango ? esc(rango) : 'No encontrado'}</span></div>${pptoEspera(l)}`;
  }
  const [confTxt, confCls] = confianzaDe(l);
  const iva = l.presupuesto_impuestos ? (l.presupuesto_impuestos === 'incluidos' ? ' · IVA incluido' : ' · sin IVA') : '';
  const fuente = FUENTE[l.presupuesto_fuente] || l.presupuesto_fuente || '';
  return `<span class="ppto-val" title="${esc((l.presupuesto_cita || '') + iva)}">${esc(fmtMonto(l.presupuesto_valor, l.presupuesto_moneda))}</span>
    <div class="ppto-src">
      ${l.presupuesto_nota ? `<span class="badge warn" title="${esc(l.presupuesto_nota)}">!</span>` : ''}
      ${l.presupuesto_fuente !== 'manual' ? `<span title="Fuente${iva}">${esc(fuente)}</span>` : ''}
      <span class="badge ${confCls}">${esc(confTxt)}</span>
    </div>${pptoEspera(l)}`;
}

// Nombre de la fuente: si es un documento descargado lo abre; si es la ficha, lleva al campo
function linkFuente(l) {
  const f = fuentePpto(l);
  const doc = f?.tipo === 'doc' && l.documentos.find(d => d.nombre === f.nombre);
  const url = doc && (doc.local_url || doc.drive_url);
  const txt = f?.tipo === 'ficha' ? f.campo : l.presupuesto_documento;   // "Ficha › Monto Total Estimado", sin repetir "Ficha"
  return url
    ? `<a class="link-fuente" href="${esc(url)}" target="_blank" rel="noopener" title="Abrir ${esc(doc.nombre)}">${esc(txt)}</a>`
    : `<span class="link-fuente" role="button" tabindex="0" data-act="ir-fuente" title="Ir al campo en la ficha">${esc(txt)}</span>`;
}

// Dónde se obtuvo el presupuesto: un documento adjunto o un campo de la ficha
function fuentePpto(l) {
  const ref = (l.presupuesto_documento || '').split(' · «')[0].trim();
  if (!ref || l.presupuesto_valor == null) return null;
  if (ref.startsWith('Ficha: ')) return { tipo: 'ficha', campo: ref.slice(7), ref };
  const doc = l.documentos.find(d => d.nombre === ref) || l.documentos.find(d => ref.includes(d.nombre) || d.nombre.includes(ref));
  return doc ? { tipo: 'doc', nombre: doc.nombre, ref } : { tipo: 'otro', ref };
}

const ICO_DOC_P = '<svg class="sub-ico" viewBox="0 0 20 20" aria-hidden="true"><path d="M5 2.5h6.5L15.5 6.5v11H5z"/><path d="M11.5 2.5v4h4"/></svg>';
const ICO_FICHA_P = '<svg class="sub-ico" viewBox="0 0 20 20" aria-hidden="true"><rect x="3" y="2.5" width="14" height="15" rx="2"/><path d="M6.5 7h7M6.5 10h7M6.5 13h4"/></svg>';

// Texto donde aparece el monto, con el monto resaltado y "…" si la cita empieza o termina a mitad de frase
function citaPpto(l) {
  // Desde la ficha: el campo con su valor y la justificación que escribió el comprador (textos completos, sin "…")
  const f = fuentePpto(l);
  const valorCampo = f?.tipo === 'ficha' && l.detalle?.[f.campo];
  if (valorCampo) {
    const just = l.detalle['Justificación del monto estimado'];
    return `<dl class="ppto-ficha">
      <div><dt>${esc(f.campo)}</dt><dd><b>${esc(/^\d+$/.test(String(valorCampo).trim()) ? fmtMonto(Number(valorCampo), l.presupuesto_moneda) : valorCampo)}</b></dd></div>
      ${just ? `<div><dt>Justificación del monto</dt><dd>${esc(just)}</dd></div>` : ''}
    </dl>`;
  }
  const t = (l.presupuesto_cita || '').trim();
  if (!t) return '';
  let h = esc(t);
  const n = l.presupuesto_valor != null ? Number(l.presupuesto_valor).toLocaleString('es-CL') : '';
  let i = n ? h.indexOf(n) : -1;
  if (i >= 0) {
    const fin = i + n.length;
    if (h[i - 1] === '$') i--;
    h = `${h.slice(0, i)}<mark>${h.slice(i, fin)}</mark>${h.slice(fin)}`;
  }
  const ini = /^[a-záéíóúüñ0-9,;]/.test(t) ? '…' : '';
  const cierre = /[.!?)»”"]$/.test(t) ? '' : '…';
  return `<blockquote class="ppto-cita">${ini}${h}${cierre}</blockquote>`;
}

// El presupuesto se muestra como un submódulo desplegable: la cabecera resume monto, fuente y confianza
const pptoPlegados = new Set();
function pptoDetalle(l) {
  const cands = (l.presupuesto_candidatos || []).filter(c => !(c.valor === l.presupuesto_valor && c.moneda === l.presupuesto_moneda));
  const plegado = pptoPlegados.has(l.id);
  const tipo = fuentePpto(l)?.tipo;
  const origen = l.presupuesto_documento ? (['doc', 'ficha'].includes(tipo) ? linkFuente(l) : esc(l.presupuesto_documento)) : '';
  const [confTxt, confCls] = confianzaDe(l);
  const iva = l.presupuesto_impuestos ? (l.presupuesto_impuestos === 'incluidos' ? 'IVA incluido' : 'Sin IVA') : '';
  // Línea 1: monto y confianza (en pantallas grandes ya están en la pestaña y se ocultan). Línea 2: de dónde salió.
  const resumen = l.presupuesto_valor != null
    ? `<div class="sub-linea"><b class="sub-monto">${esc(fmtMonto(l.presupuesto_valor, l.presupuesto_moneda))}</b>
        ${l.presupuesto_fuente !== 'manual' ? `<span class="badge ${confCls}">${esc(confTxt)}</span>` : ''}</div>
      <div class="sub-origen">${tipo === 'ficha' ? ICO_FICHA_P : ICO_DOC_P}<span class="sub-fuente">${esc(FUENTE[l.presupuesto_fuente] || '')}</span>
        ${origen ? `<span class="sub-sep" aria-hidden="true">›</span>${origen}` : ''}${iva ? `<span class="chip-iva">${iva}</span>` : ''}</div>`
    : '<span class="muted">No se encontró el presupuesto en la ficha ni en los documentos.</span>';
  return `<div class="caja ppto-caja sub ${plegado ? 'plegado' : ''}">
    <div class="sub-head" data-act="sub-ppto" role="button" tabindex="0" aria-expanded="${!plegado}">
      <span class="sub-chev" aria-hidden="true" title="${plegado ? 'Desplegar' : 'Plegar'} el detalle del presupuesto"><svg viewBox="0 0 20 20"><path d="m8 5 5 5-5 5"/></svg></span>
      <div class="sub-tit"><small>Presupuesto</small>${resumen}</div>
    </div>
    <div class="sub-body" ${plegado ? 'hidden' : ''}><div class="ppto-box">
    ${citaPpto(l)}
    ${l.presupuesto_nota ? `<p class="ppto-nota"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 3 18 17H2z"/><path d="M10 8.5v3.5M10 14.6v.1"/></svg><span>${esc(l.presupuesto_nota)}</span></p>` : ''}
    ${cands.length ? `<details><summary>Otros montos encontrados en los documentos (${cands.length})</summary>
      ${cands.map((c, i) => `<div class="cand">
        <div><b>${esc(fmtMonto(c.valor, c.moneda))}</b> <span class="hint">puntaje ${c.puntaje} · ${c.menciones} mención(es) · ${esc(c.documento)}</span>
        <div class="hint">«${esc(c.cita)}»</div></div>
        <button class="accion" style="--c:var(--accion)" data-act="ppto-usar" data-i="${(l.presupuesto_candidatos || []).indexOf(c)}">Usar este</button>
      </div>`).join('')}</details>` : ''}
    <div class="ppto-edit">
      <input class="ppto-input" inputmode="decimal" placeholder="Corregir monto, ej. 45.000.000">
      <select class="ppto-moneda"><option>CLP</option><option>UF</option><option>UTM</option><option>USD</option></select>
      <button class="accion" style="--c:var(--accion)" data-act="ppto-guardar"><svg class="ico-linea" viewBox="0 0 20 20" aria-hidden="true"><path d="m4.5 10.5 3.5 3.5 7.5-8"/></svg><span>Guardar</span></button>
      ${l.presupuesto_fuente === 'manual' ? '<button class="accion" style="--c:#64748b" data-act="ppto-auto"><span>Volver a automático</span></button>' : ''}
    </div>
  </div></div></div>`;
}

// Pliega o despliega el submódulo de presupuesto de una licitación
async function alternarSubPpto(id) {
  const caja = document.querySelector(`.fila[data-id="${CSS.escape(id)}"] .ppto-caja`);
  if (!caja) return;
  const head = caja.querySelector('.sub-head'), body = caja.querySelector('.sub-body');
  const plegar_ = !pptoPlegados.has(id);
  plegar_ ? pptoPlegados.add(id) : pptoPlegados.delete(id);
  caja.classList.toggle('plegado', plegar_);
  head.setAttribute('aria-expanded', String(!plegar_));
  head.querySelector('.sub-chev').title = `${plegar_ ? 'Desplegar' : 'Plegar'} el detalle del presupuesto`;
  if (plegar_) { await plegar(body, false, 180); if (pptoPlegados.has(id)) body.hidden = true; }
  else { body.hidden = false; plegar(body, true, 220); }
}

/* ---------- Licitaciones ---------- */
let licitaciones = [];
let firma = '';                  // para no redibujar si los datos no cambiaron
const abiertos = new Set();
const PASO = 100;                // filas por tanda ("Mostrar más")
let limite = PASO;

// Texto de búsqueda sin tildes ni mayúsculas
const plano = s => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

async function loadLicitaciones({ forzar = false } = {}) {
  const datos = await api('/api/licitaciones');
  loadPapeleraResumen();
  const nueva = JSON.stringify(datos);
  if (!forzar && nueva === firma) return;
  // Mientras se escribe dentro de una licitación abierta (p. ej. corrigiendo el monto) no se redibuja
  if (!forzar && document.activeElement?.closest?.('#lista') && document.activeElement.matches('input, select, textarea')) return;
  firma = nueva;
  licitaciones = datos.map(l => ({
    ...l,
    _busqueda: plano([l.id, l.nombre, l.descripcion, l.organismo, l.responsable, l.presupuesto_valor, ...l.documentos.map(d => d.nombre)].join(' ')),
  }));
  pintarRegiones();
  await loadBusquedas();
  renderLicitaciones();
  autoRevisar();
}

/* ---------- Pestañas de búsqueda (una por palabra clave) ---------- */
let busquedas = [];
let tabActiva = (() => { try { return localStorage.getItem('tabBusqueda') || ''; } catch { return ''; } })();
const enTab = l => !tabActiva || l.keywords.includes(tabActiva);

async function loadBusquedas() {
  try { busquedas = await api('/api/busquedas'); } catch { /* se mantiene la lista anterior */ }
  if (tabActiva && !busquedas.some(b => b.keyword === tabActiva)) elegirTab('', false);
  renderTabs();
  if (keywords.length) renderKeywords();   // los colores de las palabras dependen de las pestañas
}
function elegirTab(kw, render = true) {
  tabActiva = kw;
  try { localStorage.setItem('tabBusqueda', kw); } catch {}
  limite = PASO;
  if (render) { renderTabs(); renderLicitaciones(); }
}
const fmtProceso = t => {
  if (!t) return 'sin procesar';
  const d = new Date(t.replace(' ', 'T'));
  return d.toLocaleString('es-CL', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false }).replace(',', '');
};
function renderTabs() {
  const nav = $('#busq-tabs');
  const panel = $('#tab-panel');
  panel.style.setProperty('--tc', busquedas.find(b => b.keyword === tabActiva)?.color || 'var(--accion)');
  panel.classList.toggle('con-tabs', busquedas.length > 0);
  panel.classList.toggle('primera', !tabActiva);
  if (!busquedas.length) { nav.innerHTML = ''; return; }
  const cuenta = kw => licitaciones.filter(l => !kw || l.keywords.includes(kw)).length;
  const ultima = busquedas.map(b => b.ultimo_proceso).filter(Boolean).sort().pop();
  const tab = ({ kw, color, titulo, sub, cerrar, inactiva }) => `
    <div class="btab ${tabActiva === kw ? 'activa' : ''} ${inactiva ? 'inactiva' : ''}" style="--tc:${color}" role="tab" aria-selected="${tabActiva === kw}">
      <button type="button" class="btab-main" data-tab-kw="${esc(kw)}" title="${inactiva ? 'Ya no está en la configuración de búsqueda (historial)' : ''}">
        <span class="btab-ico">${kw ? '<svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="8.5" cy="8.5" r="5"/><path d="m12.5 12.5 4 4"/></svg>' : '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3.5 5h13M3.5 10h13M3.5 15h13"/></svg>'}</span>
        <span class="btab-txt"><b>${esc(titulo)}<em>${cuenta(kw)}</em></b><small>${sub}</small></span>
      </button>
      ${cerrar ? `<button type="button" class="btab-x" data-borrar-busq="${esc(kw)}" title="Eliminar búsqueda «${esc(kw)}»" aria-label="Eliminar búsqueda ${esc(kw)}">×</button>` : ''}
    </div>`;
  nav.innerHTML = tab({ kw: '', color: 'var(--accion)', titulo: 'Todas', sub: ultima ? `Últ. proceso ${esc(fmtProceso(ultima))}` : 'todas las búsquedas' })
    + busquedas.map(b => tab({
      kw: b.keyword, color: b.color || '#64748b', titulo: b.keyword, cerrar: true, inactiva: !b.activa,
      sub: `${b.activa ? '' : 'Historial · '}Últ. proceso ${esc(fmtProceso(b.ultimo_proceso))}`,
    })).join('');
}
$('#busq-tabs').addEventListener('click', async e => {
  const x = e.target.closest('[data-borrar-busq]');
  if (x) return borrarBusqueda(x.dataset.borrarBusq);
  const t = e.target.closest('[data-tab-kw]');
  if (t) elegirTab(t.dataset.tabKw);
});

async function borrarBusqueda(kw) {
  const b = busquedas.find(x => x.keyword === kw);
  if (!b) return;
  const compartidas = b.total - b.exclusivas;
  const ok = await confirmar({
    titulo: `¿Eliminar la búsqueda «${kw}»?`,
    html: `<p>Una vez eliminada <b>no se puede recuperar</b>.</p>
      <ul>
        <li>Se quitará «${esc(kw)}» de las palabras clave del buscador.</li>
        ${b.exclusivas ? `<li>Se borrarán <b>${b.exclusivas} licitaci${b.exclusivas === 1 ? 'ón' : 'ones'}</b> encontradas solo por esta búsqueda, con sus adjuntos guardados en LicitAI${b.favoritasExclusivas ? ` (<b>${b.favoritasExclusivas} con ★</b>)` : ''}.</li>` : ''}
        ${compartidas ? `<li>${compartidas} licitaci${compartidas === 1 ? 'ón' : 'ones'} que también encontró otra búsqueda se conservan.</li>` : ''}
      </ul>
      ${b.carpetasDrive ? `<div class="dlg-drive">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8.5 3h7l6 10.5-3.5 6h-12L2.5 13.5z"/><path d="M8.5 3 15 14.5M15.5 3 9 14.5M2.5 13.5h13"/></svg>
        <div><b>También se eliminarán ${b.carpetasDrive} carpeta${b.carpetasDrive === 1 ? '' : 's'} en Google Drive</b>
        con todos los documentos subidos. Quedarán en la papelera de Drive, desde donde Google las borra definitivamente a los 30 días.</div>
      </div>` : ''}`,
    aceptar: 'Eliminar búsqueda',
  });
  if (!ok) return;
  try {
    const r = await api(`/api/busquedas/${encodeURIComponent(kw)}`, { method: 'DELETE' });
    if (tabActiva === kw) elegirTab('', false);
    flash(`Búsqueda «${kw}» eliminada${r.eliminadas ? `: ${r.eliminadas} licitaciones borradas` : ''}${r.carpetasDrive ? ` y ${r.carpetasDrive} carpetas de Drive enviadas a la papelera` : ''}.`
      + (r.erroresDrive ? ` ${r.erroresDrive} quedaron en la papelera con la eliminación pendiente porque Google Drive no respondió; se reintenta sola.` : '')
      + (r.sinDrive ? ` ${r.sinDrive} tenían una carpeta en el Google Drive de un usuario que lo desconectó: esa carpeta no se pudo quitar.` : ''), Boolean(r.erroresDrive || r.sinDrive));
    await loadLicitaciones({ forzar: true });
  } catch (err) { flash(err.message, true); }
}

// Mensaje emergente de confirmación (reemplaza a confirm() del navegador)
// Devuelve true (aceptar), 'alt' (botón alternativo, si se indicó) o false (cancelar)
function confirmar({ titulo, html, aceptar = 'Aceptar', tipo = 'peligro', alternativa = null }) {
  const dlg = $('#dlg-confirm');
  $('#dlg-alt').hidden = !alternativa;
  if (alternativa) $('#dlg-alt span').textContent = alternativa;
  dlg.dataset.tipo = tipo;
  $('#dlg-ok').style.setProperty('--c', tipo === 'aviso' ? '#d97706' : tipo === 'ok' ? 'var(--accion)' : '#d64035');
  $('#dlg-titulo').textContent = titulo;
  $('#dlg-msg').innerHTML = html;
  $('#dlg-ok').querySelector('span').textContent = aceptar;
  dlg.returnValue = '';
  dlg.showModal();
  return new Promise(ok => dlg.addEventListener('close', () => ok(dlg.returnValue === 'si' || (dlg.returnValue === 'alt' && 'alt')), { once: true }));
}
$('#dlg-confirm').addEventListener('click', e => { if (e.target === e.currentTarget) e.currentTarget.close('no'); });

// Estado según Mercado Público (lo actualiza la API): solo se destaca cuando ya no está publicada
const ESTADO_MP = { 6: ['Cerrada', 'warn'], 7: ['Desierta', 'danger'], 8: ['Adjudicada', 'ok'], 18: ['Revocada', 'danger'], 19: ['Suspendida', 'warn'] };
const esAgil = l => l.modalidad === 'compra_agil';
// Se puede pedir la descarga de adjuntos de una licitación que aún no los tiene (las Compras Ágiles no tienen esta vía)
// Compra Ágil: sus adjuntos se bajan desde la ficha pública con la extensión (versión 0.4 o posterior); se sabe
// cuántos tiene por la API. Licitación: mientras su proceso no esté completo.
const conArchivo = l => l.documentos.filter(d => d.local_url || d.drive_url).length;
const extAgil = () => ext.lista && Number.parseFloat(ext.version) >= 0.4;
const puedeBajar = l => (esAgil(l) ? extAgil() && l.adjuntos_total > 0 && conArchivo(l) < l.adjuntos_total : ['pendiente', 'error', 'con_errores'].includes(l.proceso));
// En Compra Ágil los estados se llaman distinto (Proveedor seleccionado, Cancelada): se usa el nombre que entrega la API
const estadoMp = l => {
  if (!l.estado_codigo || l.estado_codigo === 5) return null;
  const e = ESTADO_MP[l.estado_codigo] || [l.estado || 'Otro estado', 'info'];
  return esAgil(l) && l.estado ? [l.estado, e[1]] : e;
};
const yaCerro = l => Boolean(estadoMp(l)) || cierreInfo(l.fecha_cierre).dias < 0;

// Regiones presentes en el listado, para el filtro
function pintarRegiones() {
  const sel = $('#f-region');
  const actual = sel.value;
  const regiones = [...new Set(licitaciones.map(l => (l.region || '').trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'es'));
  sel.innerHTML = '<option value="">Todas las regiones</option>' + regiones.map(r => `<option value="${esc(r)}">${esc(r)}</option>`).join('');
  sel.value = regiones.includes(actual) ? actual : '';
  sel.hidden = regiones.length < 2;
  $('#f-modalidad').hidden = !licitaciones.some(esAgil);   // sin Compras Ágiles en el listado, el filtro sobra
}
$('#f-region').addEventListener('change', () => { limite = PASO; renderLicitaciones(); });
$('#f-modalidad').addEventListener('change', () => { limite = PASO; renderLicitaciones(); });

// Exporta lo que se ve en el listado (con los filtros puestos) a un CSV que Excel abre directo
$('#btn-exportar').addEventListener('click', () => {
  const filas = filtradas();
  if (!filas.length) return flash('No hay licitaciones que exportar con estos filtros.', true);
  const adj = l => l.proceso === 'pendiente' && l.adjuntos_cola != null ? (l.adjuntos_cola ? 'En cola' : 'Sin adjuntos') : (PROCESO[l.proceso] || [l.proceso])[0];
  const columnas = [
    ['ID', l => l.id], ['Modalidad', l => (esAgil(l) ? 'Compra Ágil' : 'Licitación')], ['Nombre', l => l.nombre], ['Organismo', l => l.organismo], ['Región', l => (l.region || '').trim()], ['Tipo', l => l.tipo],
    ['Estado en Mercado Público', l => l.estado], ['Publicación', l => (l.fecha_publicacion || '').slice(0, 10)],
    ['Cierre', l => (l.fecha_cierre || '').replace('T', ' ').slice(0, 16)], ['Presupuesto', l => l.presupuesto_valor ?? ''], ['Moneda', l => l.presupuesto_moneda],
    ['Confianza del presupuesto', l => l.presupuesto_valor == null ? '' : (GRUPOS_CONF.find(g => g[0] === grupoConf(l)) || [])[1]],
    ['Palabras clave', l => l.keywords.join(', ')], ['Favorita', l => l.favorita ? 'Sí' : 'No'], ['Adjuntos', adj],
    ['Documentos', l => l.documentos.length], ['Enlace', l => (l.url_ficha || '').replace(/^http:/, 'https:')],
  ];
  // Punto y coma y BOM: así Excel en español separa las columnas y lee bien las tildes
  const celda = v => { const t = String(v ?? '').replace(/\s+/g, ' ').trim(); return /[";]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
  const csv = '\ufeff' + [columnas.map(c => c[0]), ...filas.map(l => columnas.map(c => c[1](l)))].map(f => f.map(celda).join(';')).join('\r\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  a.download = `licitaciones-${new Date().toLocaleDateString('sv-SE')}.csv`;
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  flash(`${filas.length} licitación(es) exportada(s).`);
});

function seguimientoHtml(l) {
  const e = estadoMp(l);
  const s = l.seguimiento;
  if (!e && !s?.eventos.length) return '';
  const fecha = iso => iso ? new Date(iso.replace(' ', 'T')).toLocaleString('es-CL', { dateStyle: 'medium', timeStyle: 'short' }) : '';
  const a = s?.adjudicacion;
  const monto = n => `${a.moneda === 'CLP' ? '$' : a.moneda + ' '}${Number(n).toLocaleString('es-CL')}`;
  return `<div class="caja seguimiento"><h4>Seguimiento</h4><div class="caja-scroll">
    <p class="seg-estado">Estado en Mercado Público: <span class="pill ${e ? e[1] : 'ok'}">${esc(e ? e[0] : 'Publicada')}</span>${l.estado_desde && e ? ` <small>desde el ${esc(fecha(l.estado_desde))}</small>` : ''}</p>
    ${a ? `<p class="seg-adj">${a.oferentes != null ? `${a.oferentes} oferente(s). ` : ''}${a.urlActa ? `<a href="${esc(a.urlActa)}" target="_blank" rel="noopener">Ver acta de adjudicación</a>` : ''}</p>
      ${a.ganadores.length ? `<table>${a.ganadores.slice(0, 8).map(g => `<tr><td>${esc(g.nombre)}<br><small>${esc(g.rut)} · ${g.items} ítem(s)</small></td><td class="num">${g.monto ? esc(monto(g.monto)) : '—'}</td></tr>`).join('')}</table>
      ${a.ganadores.length > 8 ? `<p class="hint">y ${a.ganadores.length - 8} proveedor(es) más en el acta.</p>` : ''}` : ''}` : ''}
    ${s?.eventos.length ? `<ul class="seg-eventos">${s.eventos.slice().reverse().map(ev => `<li><small>${esc(fecha(ev.fecha))}</small> ${ev.tipo === 'cierre'
      ? `Cambió la fecha de cierre: ${esc(fecha(ev.antes))} → <b>${esc(fecha(ev.despues))}</b>` : `${esc(ev.antes)} → <b>${esc(ev.despues)}</b>`}</li>`).join('')}</ul>` : ''}
  </div></div>`;
}

function filtradas() {
  const texto = plano($('#f-texto').value.trim());
  const kw = tabActiva;
  const cierre = $('#f-cierre').value;
  const fav = $('#f-fav').checked;
  const region = $('#f-region').value;
  const modalidad = $('#f-modalidad').value;
  const list = licitaciones.filter(l => {
    if (fConf && grupoConf(l) !== fConf) return false;
    const c = cierreInfo(l.fecha_cierre);
    if (cierre === 'vigentes' && yaCerro(l)) return false;
    if (cierre === 'seguimiento' && !yaCerro(l)) return false;
    if ((cierre === '7' || cierre === '3') && (yaCerro(l) || c.dias > Number(cierre))) return false;
    if (kw && !l.keywords.includes(kw)) return false;
    if (region && (l.region || '').trim() !== region) return false;
    if (modalidad && (esAgil(l) ? 'compra_agil' : 'licitacion') !== modalidad) return false;
    if (fav && !l.favorita) return false;
    if (texto && !texto.split(/\s+/).every(t => l._busqueda.includes(t))) return false;
    return true;
  });
  const orden = $('#f-orden').value;
  const key = {
    publicacion: (a, b) => (b.fecha_publicacion || '').localeCompare(a.fecha_publicacion || '') || b.created_at.localeCompare(a.created_at),
    cierre: (a, b) => (a.fecha_cierre || '9').localeCompare(b.fecha_cierre || '9'),
    docs: (a, b) => b.documentos.length - a.documentos.length,
    presupuesto: (a, b) => (b.presupuesto_moneda === 'CLP' ? b.presupuesto_valor : -1) - (a.presupuesto_moneda === 'CLP' ? a.presupuesto_valor : -1),
  }[orden];
  // Las que no tienen el dato quedan siempre al final, también con el orden invertido
  const sinDato = {
    publicacion: l => !l.fecha_publicacion, cierre: l => !l.fecha_cierre,
    presupuesto: l => l.presupuesto_valor == null || l.presupuesto_moneda !== 'CLP', docs: () => false,
  }[orden];
  return list.sort((a, b) => (sinDato(a) - sinDato(b)) || (ordenInverso ? key(b, a) : key(a, b)));
}

let ordenInverso = false;   // true: sentido contrario al habitual de la columna
const SENTIDO_ORDEN = {
  publicacion: ['más recientes primero', 'más antiguas primero'], cierre: ['próximas a cerrar primero', 'las que cierran más tarde primero'],
  presupuesto: ['de mayor a menor', 'de menor a mayor'], docs: ['más documentos primero', 'menos documentos primero'],
};

// Panel KPI: las tarjetas con filtro asociado se activan con un clic
let fConf = '';                  // filtro por grado de confianza del presupuesto
const grupoConf = l => l.presupuesto_valor == null ? 'sin' : l.presupuesto_fuente === 'manual' ? 'manual' : (l.presupuesto_confianza || 'baja');
const GRUPOS_CONF = [
  ['alta', 'Muy Confiable', 'ok'], ['media', 'Confiable', 'yellow'], ['baja', 'Poco Confiable', 'danger'],
  ['pendiente', 'Revisión IA pendiente', 'info'], ['manual', 'Corregido a mano', 'teal'], ['sin', 'Sin presupuesto', 'muted'],
];
const ICO = {
  lista: '<rect x="3" y="2.5" width="14" height="15" rx="2"/><path d="M6.5 7h7M6.5 10h7M6.5 13h4"/>',
  check: '<circle cx="10" cy="10" r="7.5"/><path d="m6.5 10.2 2.4 2.4 4.6-4.9"/>',
  reloj: '<circle cx="10" cy="10" r="7.5"/><path d="M10 5.5V10l3 2"/>',
  dinero: '<rect x="2.5" y="5" width="15" height="10" rx="2"/><circle cx="10" cy="10" r="2.2"/><path d="M5.5 8v4M14.5 8v4"/>',
  estrella: '<path d="m10 2.8 2.2 4.6 5 .6-3.7 3.4 1 5-4.5-2.5-4.5 2.5 1-5L2.8 8l5-.6z"/>',
  docs: '<path d="M5 2.5h6.5L15 6v11.5H5z"/><path d="M11.5 2.5V6H15M7.5 10h5M7.5 13h5"/>',
  rayo: '<path d="M11 2.5 4.5 11.5H10l-1 6 6.5-9H10z"/>',
};
const svg = d => `<svg viewBox="0 0 20 20" aria-hidden="true">${d}</svg>`;

function renderStats() {
  const base = licitaciones.filter(enTab);   // los indicadores siguen a la pestaña activa
  const vigentes = base.filter(l => !yaCerro(l));
  const urgentes = vigentes.filter(l => cierreInfo(l.fecha_cierre).dias <= 3);
  // Compras Ágiles vigentes de la pestaña: su tarjeta filtra el listado por esa modalidad
  const agiles = vigentes.filter(esAgil);
  const hayAgiles = base.some(esAgil);
  const modalidad = $('#f-modalidad').value;
  const favs = base.filter(l => l.favorita).length;
  const docsTot = base.reduce((n, l) => n + l.documentos.length, 0);
  const docs = base.reduce((n, l) => n + l.documentos.filter(d => d.local_url || d.drive_url).length, 0);
  const conPpto = vigentes.filter(l => l.presupuesto_moneda === 'CLP' && l.presupuesto_valor);
  const total = conPpto.reduce((n, l) => n + l.presupuesto_valor, 0);
  const cierre = $('#f-cierre').value;
  const fav = $('#f-fav').checked;
  const card = ({ ico, n, txt, sub = '', filtro, activo, cls = '' }) => {
    const tag = filtro ? 'button' : 'div';
    return `<${tag} ${filtro ? `type="button" data-kpi="${filtro}"` : ''} class="kpi-card ${cls} ${activo ? 'activo' : ''}">
      <span class="kpi-ico">${svg(ico)}</span>
      <span class="kpi-body"><b>${n}</b><span>${txt}</span>${sub ? `<small>${sub}</small>` : ''}</span></${tag}>`;
  };
  // Desglose del grado de confianza (sobre las vigentes)
  const cuenta = Object.fromEntries(GRUPOS_CONF.map(([k]) => [k, 0]));
  vigentes.forEach(l => cuenta[grupoConf(l)]++);
  const grupos = GRUPOS_CONF.filter(([k]) => cuenta[k]);
  const barra = grupos.map(([k, txt, cls]) =>
    `<span class="seg ${cls}" style="flex:${cuenta[k]}" title="${txt}: ${cuenta[k]}"></span>`).join('');
  const leyenda = grupos.map(([k, txt, cls]) =>
    `<button type="button" class="conf-item ${fConf === k ? 'activo' : ''}" data-conf="${k}" title="Filtrar: ${txt}">
      <i class="sw ${cls}"></i>${txt}<b>${cuenta[k]}</b></button>`).join('');

  $('#stats').innerHTML = `
    <div class="kpi-grid ${hayAgiles ? 'con-agil' : ''}">
      ${card({ ico: ICO.check, n: vigentes.length, txt: 'Vigentes', sub: `de ${base.length} capturadas`, filtro: 'vigentes', activo: cierre === 'vigentes' && !fav })}
      ${card({ ico: ICO.lista, n: base.length, txt: 'Capturadas', sub: 'incluye cerradas', filtro: 'todas', activo: cierre === '' && !fav })}
      ${hayAgiles ? card({ ico: ICO.rayo, n: agiles.length, txt: 'Compras Ágiles', sub: modalidad === 'compra_agil' ? 'clic para ver todo' : `y ${vigentes.length - agiles.length === 1 ? '1 licitación' : `${vigentes.length - agiles.length} licitaciones`}`, filtro: 'agil', activo: modalidad === 'compra_agil', cls: 'agil' }) : ''}
      ${card({ ico: ICO.reloj, n: urgentes.length, txt: 'Cierran ≤ 3 días', sub: urgentes.length ? 'requieren atención' : 'sin urgencias', filtro: '3', activo: cierre === '3', cls: urgentes.length ? 'alerta' : '' })}
      ${card({ ico: ICO.dinero, n: total ? fmtMonto(total) : '—', txt: 'Presupuesto vigente', sub: `${conPpto.length} con monto en CLP`, cls: 'ancha' })}
      ${card({ ico: ICO.estrella, n: favs, txt: 'Favoritas', filtro: 'fav', activo: fav, cls: 'fav' })}
      ${card({ ico: ICO.docs, n: docs, txt: 'Documentos', sub: `de ${docsTot} descargados` })}
    </div>
    ${vigentes.length ? `<div class="kpi-conf">
      <div class="kpi-conf-head"><span>Confianza del presupuesto <small>(vigentes)</small></span>
        <span class="contador" id="contador"></span>
        ${fConf ? '<button type="button" class="btn sm ghost" data-conf="">Quitar filtro</button>' : ''}${botonRevisarIA()}</div>
      <div class="conf-bar">${barra}</div>
      <div class="conf-leyenda">${leyenda}</div>
    </div>` : '<span class="contador" id="contador"></span>'}`;
}
$('#stats').addEventListener('click', e => {
  if (e.target.closest('#btn-revisar-ia')) return revisarConIA();
  const c = e.target.closest('[data-conf]');
  if (c) { fConf = fConf === c.dataset.conf ? '' : c.dataset.conf; limite = PASO; return renderLicitaciones(); }
  const b = e.target.closest('[data-kpi]');
  if (!b) return;
  const f = b.dataset.kpi;
  if (f === 'agil') $('#f-modalidad').value = $('#f-modalidad').value === 'compra_agil' ? '' : 'compra_agil';
  else if (f === 'fav') $('#f-fav').checked = !$('#f-fav').checked;
  else { $('#f-cierre').value = f === 'todas' ? '' : f; $('#f-fav').checked = false; }
  limite = PASO;
  renderLicitaciones();
});

// Botón "Revisar con IA": solo aparece si hay licitaciones esperando la revisión
let revisionIA = null;           // progreso mientras corre: { hechos, total }
function botonRevisarIA() {
  // Por pestaña: solo cuenta (y revisa) las pendientes de la búsqueda activa
  const n = licitaciones.filter(l => enTab(l) && l.presupuesto_confianza === 'pendiente').length;
  if (!n && !revisionIA) return '';
  const txt = revisionIA ? `Revisando con IA… ${revisionIA.hechos} de ${revisionIA.total}` : 'Revisar con IA';
  const ambito = tabActiva ? `de la búsqueda «${tabActiva}»` : 'de todas las búsquedas';
  return `<button type="button" class="btn sm ia-btn" id="btn-revisar-ia" ${revisionIA ? 'disabled' : ''}
    title="Revisa con IA el presupuesto de las licitaciones ${esc(ambito)} en «Revisión IA pendiente»">
    <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 2.5l1.6 4.4 4.4 1.6-4.4 1.6L10 14.5l-1.6-4.4L4 8.5l4.4-1.6zM15.5 13l.7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7z"/></svg>
    ${txt}${revisionIA ? '' : `<span class="ia-count">${n}</span>`}</button>`;
}
async function revisarConIA() {
  try {
    const tab = tabActiva;
    revisionIA = await api('/api/presupuestos', { method: 'POST', body: { soloPendientes: true, keyword: tab || undefined } });
    renderLicitaciones();
    while (revisionIA.corriendo) {
      await new Promise(r => setTimeout(r, 1500));
      revisionIA = await api('/api/presupuestos');
      if (revisionIA.corriendo) renderLicitaciones();
    }
    revisionIA = null;
    await loadLicitaciones({ forzar: true });
    const quedan = licitaciones.filter(l => (!tab || l.keywords.includes(tab)) && l.presupuesto_confianza === 'pendiente');
    if (!quedan.length) flash(`Revisión con IA terminada${tab ? ` en «${tab}»` : ''}: no quedan pendientes.`);
    else flash(`Quedan ${quedan.length} pendientes. ${quedan[0].presupuesto_nota || ''}`, true);
  } catch (e) {
    revisionIA = null; renderLicitaciones(); flash(e.message, true);
  }
}


const PROCESO = {
  completo: ['Docs listos', 'ok'], con_errores: ['Con errores', 'warn'], error: ['Error', 'danger'],
  procesando: ['Procesando…', 'info'], pendiente: ['Pendiente', ''],
  no_aplica: ['En Mercado Público', ''],   // Compra Ágil: el bot no baja sus documentos
};
const ICO_PROCESO = {
  ok: '<path d="m5 10.5 3.2 3.2L15 7"/>', warn: '<path d="M10 6v5M10 14h.01"/>', danger: '<path d="m6.5 6.5 7 7M13.5 6.5l-7 7"/>',
  info: '<path d="M10 4a6 6 0 1 1-6 6"/>', '': '<circle cx="10" cy="10" r="2"/>',
};
const ICO_ESTRELLA = '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="m10 2.6 2.3 4.7 5.1.7-3.7 3.6.9 5.1L10 14.3l-4.6 2.4.9-5.1L2.6 8l5.1-.7z"/></svg>';
const ICO_RELOJ_P = '<svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="7"/><path d="M10 6v4l2.6 1.6"/></svg>';

// Íconos a color: hoja con franja del tipo de archivo y carpeta estilo Windows
const COLOR_EXT = { pdf: '#e5322d', doc: '#2b6cd4', docx: '#2b6cd4', xls: '#1f8a4c', xlsx: '#1f8a4c', csv: '#1f8a4c', zip: '#c27c0e', rar: '#c27c0e', '7z': '#c27c0e' };
function iconoArchivo(ext) {
  const c = COLOR_EXT[ext] || '#64748b';
  const txt = (ext || 'doc').toUpperCase().slice(0, 4);
  return `<svg class="ico-archivo" viewBox="0 0 24 24" aria-hidden="true">
    <path d="M6.5 2h8.2L20 7.3V20a2 2 0 0 1-2 2H6.5a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2z" fill="#fff" stroke="${c}" stroke-width="1.4"/>
    <path d="M14.7 2v3.8a1.5 1.5 0 0 0 1.5 1.5H20" fill="${c}" fill-opacity=".18" stroke="${c}" stroke-width="1.4" stroke-linejoin="round"/>
    <rect x="1.5" y="11.2" width="${txt.length > 3 ? 17 : 15}" height="7.6" rx="1.8" fill="${c}"/>
    <text x="${txt.length > 3 ? 10 : 9}" y="16.85" text-anchor="middle" fill="#fff" font-size="${txt.length > 3 ? 5 : 5.6}" font-weight="800" font-family="system-ui, sans-serif">${esc(txt)}</text>
  </svg>`;
}
const ICO_CARPETA = `<svg class="ico-carpeta" viewBox="0 0 24 24" aria-hidden="true">
  <path d="M2.5 6.2A2.2 2.2 0 0 1 4.7 4h4.6l2.2 2.3h8A2.2 2.2 0 0 1 21.7 8.5v9.3a2.2 2.2 0 0 1-2.2 2.2H4.7a2.2 2.2 0 0 1-2.2-2.2z" fill="#e0a21b"/>
  <path d="M2.5 9.6a1.6 1.6 0 0 1 1.6-1.6h15.9a1.6 1.6 0 0 1 1.6 1.6v8.2a2.2 2.2 0 0 1-2.2 2.2H4.7a2.2 2.2 0 0 1-2.2-2.2z" fill="#ffc83d"/>
  <path d="M2.5 10.2h19.1" stroke="#fff" stroke-opacity=".55" stroke-width="1"/>
</svg>`;
const ICO_EXTERNO = '<svg class="ico-linea" viewBox="0 0 20 20" aria-hidden="true"><path d="M11 3.5h5.5V9M16.5 3.5 9 11M14 11.5v4a1 1 0 0 1-1 1H4.5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h4"/></svg>';
function docRow(d, fuente, carpetaUrl) {
  const esFuente = fuente?.tipo === 'doc' && fuente.nombre === d.nombre;
  const ext = (d.nombre.split('.').pop() || '').toLowerCase().slice(0, 4);
  const abrir = d.local_url || d.drive_url;
  const links = [
    abrir && `<a class="accion" style="--c:${COLOR_EXT[ext] || '#64748b'}" href="${esc(abrir)}" target="_blank" rel="noopener" title="Abrir ${esc(d.nombre)}">${iconoArchivo(ext)}<span>Abrir</span></a>`,
    // Abre la carpeta en el Explorador de Windows (Drive para escritorio o, si no, la copia local)
    (d.local_url || d.drive_url) &&
      `<button type="button" class="accion" style="--c:#d99a0b" data-act="carpeta" data-doc="${d.id}" title="Mostrar el archivo en su carpeta de Drive (Explorador de Windows)">${ICO_CARPETA}<span>Carpeta</span></button>`,
  ].filter(Boolean).join('');
  return `<div class="doc ${esFuente ? 'es-fuente' : ''}" ${esFuente ? 'data-fuente' : ''}>
    <span class="ext-ico">${iconoArchivo(ext)}</span>
    <div>
      <div class="doc-name">${esc(d.nombre)}</div>
      ${esFuente ? '<span class="fuente-tag">$ Origen del presupuesto</span>' : ''}
      <div class="doc-sub">${esc([d.tipo, d.tamano, d.fecha_subida && 'subido ' + d.fecha_subida, d.drive_url && 'en tu Google Drive'].filter(Boolean).join(' · '))}</div>
      ${d.error ? `<div class="doc-err">${esc(d.error)}</div>` : ''}
    </div>
    <div class="doc-links">${links}</div>
  </div>`;
}

// Marco del proyecto: descripción, fechas destacadas con línea de tiempo, responsable y organismo
function resumenProyecto(l) {
  const c = cierreInfo(l.fecha_cierre);
  const aFecha = iso => iso ? new Date(iso.length === 10 ? iso + 'T00:00:00' : iso) : null;   // sin hora = hora local, no UTC
  const ini = aFecha(l.fecha_publicacion);
  const fin = aFecha(l.fecha_cierre);
  const avance = ini && fin && fin > ini ? Math.min(100, Math.max(0, (Date.now() - ini) / (fin - ini) * 100)) : null;
  const dia = d => { const t = d ? d.toLocaleDateString('es-CL', { weekday: 'long' }) : ''; return t.charAt(0).toUpperCase() + t.slice(1); };
  const hora = iso => iso && iso.length > 10 ? new Date(iso).toLocaleTimeString('es-CL', { hour: '2-digit', minute: '2-digit', hour12: false }) + ' h' : '';
  const fecha = d => d ? d.toLocaleDateString('es-CL', { day: 'numeric', month: 'short', year: 'numeric' }) : '—';
  const ICO_CAL = '<svg viewBox="0 0 20 20" aria-hidden="true"><rect x="3" y="4.5" width="14" height="12.5" rx="2"/><path d="M3 8.5h14M7 2.5v4M13 2.5v4"/></svg>';
  const ICO_RELOJ = '<svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="7.5"/><path d="M10 5.5V10l3 2"/></svg>';
  return `<section class="proyecto">
    <div class="proy-tit">Descripción del proyecto</div>
    ${l.descripcion ? `<p class="det-desc">${esc(l.descripcion)}</p>` : '<p class="det-desc muted">Sin descripción.</p>'}
    <div class="fechas">
      <div class="fecha pub">
        <span class="f-ico">${ICO_CAL}</span>
        <div><small>Publicada</small><b>${esc(fecha(ini))}</b><span>${esc([dia(ini), hora(l.fecha_publicacion)].filter(Boolean).join(' · '))}</span></div>
      </div>
      <div class="f-linea" aria-hidden="true">
        <div class="f-barra ${c.cls}"><i style="width:${avance ?? 0}%"></i></div>
        <span class="badge ${c.cls}">${esc(c.txt)}</span>
      </div>
      <div class="fecha cie ${c.cls}">
        <span class="f-ico">${ICO_RELOJ}</span>
        <div><small>Cierre</small><b>${esc(fecha(fin))}</b><span>${esc([dia(fin), hora(l.fecha_cierre)].filter(Boolean).join(' · '))}</span></div>
      </div>
    </div>
    <dl class="det-meta">
      <div><dt>Responsable</dt><dd>${l.responsable_url ? `<a href="${esc(l.responsable_url)}" target="_blank" rel="noopener">${esc(l.responsable)}</a>` : esc(l.responsable || '—')}</dd></div>
      <div><dt>Organismo</dt><dd>${esc(l.organismo || '—')}</dd></div>
    </dl>
  </section>`;
}

function detalleHtml(l) {
  const fichaUrl = (l.url_ficha || '').replace(/^http:/, 'https:');
  const detalle = Object.entries(l.detalle || {});
  const fuente = fuentePpto(l);
  return `<div class="fila-det">
    <div class="det-col">
      ${resumenProyecto(l)}
      ${seguimientoHtml(l)}
      ${l.error ? `<p class="doc-err">${esc(l.error)}</p>` : ''}
      ${detalle.length ? `<div class="caja detalle"><h4>Ficha</h4><div class="caja-scroll"><table>${detalle.map(([k, v]) => fuente?.tipo === 'ficha' && fuente.campo === k
        ? `<tr class="es-fuente" data-fuente><td>${esc(k)} <span class="fuente-tag">$ Origen</span></td><td>${esc(v)}</td></tr>`
        : `<tr><td>${esc(k)}</td><td>${esc(v)}</td></tr>`).join('')}</table></div></div>` : ''}
    </div>
    <div class="det-col">
      ${pptoDetalle(l)}
      <div class="caja docs"><h4>Documentos (${l.documentos.length})${puedeBajar(l) && !enCola(l.id) ? ' <button type="button" class="btn-bajar" data-act="bajar">Descargar adjuntos</button>' : ''}</h4>
        <div class="caja-scroll">${l.documentos.length ? l.documentos.map(d => docRow(d, fuente, l.drive_folder_url)).join('') : `<div class="doc"><span></span><div class="doc-sub">${esAgil(l) ? (l.adjuntos_total > 0 ? 'Los documentos de esta Compra Ágil se bajan con la extensión de navegador (botón «Descargar adjuntos» del listado) o se ven en Mercado Público.' : 'Esta Compra Ágil no tiene documentos publicados.') : 'Sin documentos descargados'}</div></div>`}</div>
      </div>
    </div>
    <div class="det-links">
      ${fichaUrl ? `<a class="accion" style="--c:var(--accion)" href="${esc(fichaUrl)}" target="_blank" rel="noopener">${ICO_EXTERNO}<span>Ver en Mercado Público</span></a>` : ''}
      ${l.drive_folder_url ? `<a class="accion" style="--c:#2b6cd4" href="${esc(l.drive_folder_url)}" target="_blank" rel="noopener" title="Abrir la carpeta en Google Drive (navegador)">${ICO_CARPETA}<span>Carpeta en Drive</span></a>` : ''}
    </div>
  </div>`;
}

// Contador de documentos de la fila: "3/8 docs" cuando se sabe cuántos hay publicados en Mercado Público.
// De una licitación eso se sabe recién al abrir su ventana de adjuntos (la API no lo informa); de una Compra
// Ágil lo entrega la API, pero sus archivos se ven en Mercado Público.
function docsFila(l, conDocs) {
  const total = l.adjuntos_total ?? (l.documentos.length || null);
  if (esAgil(l) && !conDocs) return total == null ? '' : `<small class="docs-prog" title="Documentos publicados en Mercado Público para esta Compra Ágil">${total} doc${total === 1 ? '' : 's'} en Mercado Público</small>`;
  // Sin el total: el mínimo que muestra la ficha pública (los anexos que el comprador asoció a la oferta)
  if (total == null && l.anexos_ficha > 0) return `<small class="docs-prog" title="Al menos ${l.anexos_ficha}: son los documentos enlazados en la ficha de Mercado Público. Puede haber más (por ejemplo, las bases); el total se conoce al abrir los adjuntos.">${l.anexos_ficha}+ docs por bajar</small>`;
  if (total == null) return '<small class="docs-prog" title="Mercado Público no informa cuántos adjuntos tiene una licitación hasta que se abre su ventana de adjuntos. Se sabrá al descargarlos.">cantidad por conocer</small>';
  const falta = Math.max(0, total - conDocs);
  return `<small class="docs-prog" title="${conDocs} de ${total} documentos descargados${falta ? `; faltan ${falta}` : ''}"><span class="prog ${total && conDocs >= total ? 'lleno' : ''}"><i style="width:${total ? Math.min(100, Math.round(conDocs / total * 100)) : 0}%"></i></span>${conDocs}/${total} docs${falta && puedeBajar(l) ? ` · ${falta} por bajar` : ''}</small>`;
}

function fila(l) {
  const mp = estadoMp(l);
  // Si Mercado Público ya informó otro estado (adjudicada, desierta…), ese reemplaza a la cuenta regresiva
  const c = mp ? { txt: `${mp[0]} en Mercado Público`, corto: mp[0], cls: mp[1], dias: -1 } : cierreInfo(l.fecha_cierre);
  let [pTxt, pCls] = PROCESO[l.proceso] || [l.proceso, ''];
  let pTit = l.error || pTxt;
  // Con la API, "pendiente" se refiere solo a los adjuntos: en cola para un tramo del bot, o sin adjuntos
  if (l.proceso === 'no_aplica') {
    pTit = 'Los documentos de una Compra Ágil se ven en Mercado Público; con la extensión de LicitAI también se bajan';
    if (l.adjuntos_total > 0 && conArchivo(l) >= l.adjuntos_total) [pTxt, pCls, pTit] = ['Docs listos', 'ok', 'Los documentos de esta Compra Ágil ya están en LicitAI'];
  }
  if (l.proceso === 'pendiente' && l.adjuntos_cola != null) {
    [pTxt, pCls] = l.adjuntos_cola ? ['En cola', 'info'] : ['Sin adjuntos', ''];
    pTit = l.adjuntos_cola ? 'El bot bajará sus adjuntos en un próximo tramo'
      : mp ? 'Ya no está publicada: el bot no baja sus adjuntos'
        : l.adjuntos_con_extension ? 'Pulsa «Descargar adjuntos»: los baja tu navegador con la extensión de LicitAI'
          : l.adjuntos_solo_favoritas ? 'Márcala con ★ para que el bot baje sus adjuntos' : 'Sin adjuntos descargados';
  }
  // Estado en Mercado Público, siempre a la vista (lo actualiza la API)
  const mpPill = l.estado_codigo ? `<span class="pill mp ${mp ? mp[1] : 'ok'}" title="Estado en Mercado Público${l.estado_desde && mp ? ` desde el ${fmtCorta(l.estado_desde.replace(' ', 'T'))}` : ''}">${esc(mp ? mp[0] : 'Publicada')}</span>` : '';
  const open = abiertos.has(l.id);
  const conDocs = l.documentos.filter(d => d.local_url || d.drive_url).length;
  const clases = ['fila', open && 'open', l.favorita && 'fav', !l.favorita && c.dias >= 0 && c.dias <= 3 && 'urgente'].filter(Boolean).join(' ');
  return `<article class="${clases}" data-id="${esc(l.id)}">
    <div class="fila-main" data-act="toggle" role="button" tabindex="0" aria-expanded="${open}" title="${open ? 'Clic para contraer' : 'Clic para ver el detalle'}">
      <span class="chev" aria-hidden="true"><svg viewBox="0 0 20 20"><path d="m8 5 5 5-5 5"/></svg></span>
      <button class="star ${l.favorita ? 'on' : ''}" data-act="fav" title="${l.favorita ? 'Quitar de favoritas' : 'Marcar como favorita'}" aria-label="Favorita" aria-pressed="${Boolean(l.favorita)}">${ICO_ESTRELLA}</button>
      <div class="tit">
        <div class="l1"><span class="lic-id">${esc(l.id)}</span><span class="nombre" title="${esc(l.nombre)}">${esc(l.nombre)}</span></div>
        <div class="l2">${mpPill}${esAgil(l) ? '<span class="tag ag" title="Compra Ágil: hasta 100 UTM y plazos cortos">Compra Ágil</span>' : ''}<span class="org">${esc(l.organismo || l.responsable || '')}</span>${l.keywords.map(k => `<span class="tag">${esc(k)}</span>`).join('')}</div>
      </div>
      <div class="col-ppto" ${l.presupuesto_valor != null ? 'data-act="ver-ppto" title="Ver de dónde se obtuvo el presupuesto"' : ''}>${pptoResumen(l)}</div>
      <div class="col-pub">${pubInfo(l.fecha_publicacion)}</div>
      <div class="col-cierre"><span class="pill ${c.cls}" title="${esc(c.txt)}">${ICO_RELOJ_P}${esc(c.corto)}</span><small title="${esc(fmtFecha(l.fecha_cierre))}">${esc(fmtCorta(l.fecha_cierre))}</small></div>
      <div class="col-estado">${enCola(l.id) ? obtHtml(enCola(l.id)) : `<span class="pill ${pCls}" title="${esc(pTit)}"><svg viewBox="0 0 20 20" aria-hidden="true">${ICO_PROCESO[pCls] ?? ''}</svg>${esc(pTxt)}</span>
        ${docsFila(l, conDocs)}
        ${puedeBajar(l) && l.adjuntos_fallo ? `<small class="adj-fallo" title="La descarga automática no resultó: ${esc(l.adjuntos_fallo)} No se reintenta sola; usa el botón.">Falló la descarga</small>` : ''}
        ${puedeBajar(l) ? `<button type="button" class="btn-bajar" data-act="bajar" title="${ext.lista ? 'Los baja tu navegador con la extensión de LicitAI, en segundo plano' : 'Baja todos los adjuntos de una vez; Mercado Público pide escribir el texto de una imagen'}">Descargar adjuntos</button>
          ${l.url_ficha ? `<a class="lnk-ext" href="${esc(l.url_ficha.replace(/^http:/, 'https:'))}" target="_blank" rel="noopener" data-act="ext" title="Abre la ficha en Mercado Público. Con la extensión de LicitAI instalada, ahí aparece el botón para enviar los adjuntos desde tu navegador">con la extensión ↗</a>` : ''}` : ''}`}</div>
      <button type="button" class="fila-del" data-act="del" title="Enviar a la papelera" aria-label="Enviar ${esc(l.id)} a la papelera"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3.5 5.5h13M8 5.5V3.5h4v2M5 5.5l1 12h8l1-12M8.5 9v5.5M11.5 9v5.5"/></svg></button>
    </div>
    ${open ? detalleHtml(l) : ''}
  </article>`;
}

function renderLicitaciones() {
  renderStats();
  pintarLote();
  const list = filtradas();
  const visibles = list.slice(0, limite);
  $('#lista').innerHTML = visibles.map(fila).join('');
  $('#mas').hidden = list.length <= limite;
  $('#btn-mas').textContent = `Mostrar ${Math.min(PASO, list.length - limite)} más`;
  const enPestana = licitaciones.filter(enTab).length;
  $('#contador').textContent = list.length === enPestana ? `${list.length} licitaciones` : `${list.length} de ${enPestana}`;
  const orden = $('#f-orden').value;
  document.querySelectorAll('#lista-head [data-orden]').forEach(b => {
    const activo = b.dataset.orden === orden;
    b.classList.toggle('activo', activo);
    b.classList.toggle('asc', activo && (b.dataset.orden === 'cierre') !== ordenInverso);   // ▲ ascendente, ▼ descendente
    const [normal, inverso] = SENTIDO_ORDEN[b.dataset.orden];
    b.title = activo ? `Ordenado: ${ordenInverso ? inverso : normal}. Clic para invertir` : `Ordenar por ${b.textContent.trim().toLowerCase()}`;
  });
  if (!list.length) {
    $('#lista').innerHTML = `<div class="empty">${licitaciones.length ? 'Ninguna licitación coincide con los filtros.' : 'Aún no hay licitaciones. Configura tus palabras clave en <a href="#buscador">Buscador</a> y ejecuta el bot.'}</div>`;
  }
}

// Redibuja solo una fila (abrir/cerrar, favorita) sin tocar el resto de la lista
// Despliegue y repliegue animados (altura + opacidad); se omite si el sistema pide menos movimiento
const sinMovimiento = matchMedia('(prefers-reduced-motion: reduce)');
async function plegar(el, abrir, ms = 240) {
  if (!el || sinMovimiento.matches || !el.animate) return;
  const h = el.scrollHeight;
  el.style.overflow = 'hidden';
  const cuadros = [{ height: '0px', opacity: 0, transform: 'translateY(-4px)' }, { height: `${h}px`, opacity: 1, transform: 'none' }];
  await el.animate(abrir ? cuadros : cuadros.reverse(), { duration: ms, easing: 'cubic-bezier(.2, .7, .2, 1)' }).finished.catch(() => {});
  el.style.overflow = '';
}

// Abre o cierra una licitación sin redibujar la fila, para que la flecha gire con transición
async function alternarFila(id) {
  const el = document.querySelector(`.fila[data-id="${CSS.escape(id)}"]`);
  const l = licitaciones.find(x => x.id === id);
  if (!el || !l) return;
  const main = el.querySelector('.fila-main');
  if (abiertos.has(id)) {
    abiertos.delete(id);
    el.classList.remove('open');
    main.setAttribute('aria-expanded', 'false');
    main.title = 'Clic para ver el detalle';
    const det = el.querySelector('.fila-det');
    await plegar(det, false, 200);
    if (!abiertos.has(id)) det?.remove();
  } else {
    abiertos.add(id);
    el.classList.add('open');
    main.setAttribute('aria-expanded', 'true');
    main.title = 'Clic para contraer';
    el.querySelector('.fila-det')?.remove();
    main.insertAdjacentHTML('afterend', detalleHtml(l));
    plegar(el.querySelector('.fila-det'), true);
  }
}

// Lleva la vista al cuadro Presupuesto y al documento o campo de la ficha de donde salió, y los resalta
function mostrarOrigen(id, conCaja) {
  const el = document.querySelector(`.fila[data-id="${CSS.escape(id)}"]`);
  if (!el) return;
  const resaltar = n => { if (!n) return; n.classList.remove('resalta'); void n.offsetWidth; n.classList.add('resalta'); };
  const caja = el.querySelector('.ppto-caja');
  const origen = el.querySelector('[data-fuente]');
  const comportamiento = sinMovimiento.matches ? 'auto' : 'smooth';
  if (conCaja && caja) { caja.scrollIntoView({ behavior: comportamiento, block: 'nearest' }); resaltar(caja); }
  if (origen) {
    // dentro de la ficha o de Documentos (cada una con su propio scroll) se desplaza solo esa caja
    const cont = origen.closest('.caja-scroll');
    if (cont) cont.scrollTo({ top: cont.scrollTop + origen.getBoundingClientRect().top - cont.getBoundingClientRect().top - cont.clientHeight / 3, behavior: comportamiento });
    else if (!conCaja) origen.scrollIntoView({ behavior: comportamiento, block: 'nearest' });
    setTimeout(() => resaltar(origen), conCaja ? 150 : 0);
  }
}

function renderFila(id) {
  const el = document.querySelector(`.fila[data-id="${CSS.escape(id)}"]`);
  const l = licitaciones.find(x => x.id === id);
  if (el && l) el.outerHTML = fila(l);
}

let tBusqueda;
$('#f-texto').addEventListener('input', () => { clearTimeout(tBusqueda); tBusqueda = setTimeout(() => { limite = PASO; renderLicitaciones(); }, 120); });
['#f-cierre', '#f-orden', '#f-fav'].forEach(s => $(s).addEventListener('input', () => { if (s === '#f-orden') ordenInverso = false; limite = PASO; renderLicitaciones(); }));
$('#btn-mas').addEventListener('click', () => { limite += PASO; renderLicitaciones(); });
// Clic en el título de una columna: ordena por ella; otro clic en la misma invierte el sentido
$('#lista-head').addEventListener('click', e => {
  const b = e.target.closest('[data-orden]');
  if (!b) return;
  ordenInverso = $('#f-orden').value === b.dataset.orden ? !ordenInverso : false;
  $('#f-orden').value = b.dataset.orden;
  limite = PASO;
  renderLicitaciones();
});
// "/" enfoca la búsqueda
document.addEventListener('keydown', e => {
  if (e.key === '/' && currentTab() === 'licitaciones' && !e.target.closest('input, select, textarea')) {
    e.preventDefault();
    $('#f-texto').focus();
  }
});

$('#lista').addEventListener('keydown', e => {
  if ((e.key === 'Enter' || e.key === ' ') && (e.target.matches('.fila-main, .link-fuente, .sub-head'))) { e.preventDefault(); e.target.click(); }
});
$('#lista').addEventListener('click', async e => {
  const btn = e.target.closest('[data-act]');
  if (!btn || e.target.closest('a')) return;
  const id = btn.closest('.fila').dataset.id;
  const lic = licitaciones.find(l => l.id === id);
  if (btn.dataset.act === 'toggle') {
    alternarFila(id);
  } else if (btn.dataset.act === 'carpeta') {
    try {
      btn.disabled = true;
      const r = await api(`/api/documentos/${btn.dataset.doc}/carpeta`, { method: 'POST' });
      if (r.origen === 'local') flash('La licitación no está en tu Drive sincronizado; se abrió la carpeta local.');
    } catch (err) { flash(err.message, true); }
    finally { btn.disabled = false; }
  } else if (btn.dataset.act === 'sub-ppto') {
    alternarSubPpto(id);
  } else if (btn.dataset.act === 'ver-ppto' || btn.dataset.act === 'ir-fuente') {
    if (!abiertos.has(id)) await alternarFila(id);
    if (btn.dataset.act === 'ver-ppto' && pptoPlegados.has(id)) alternarSubPpto(id);
    mostrarOrigen(id, btn.dataset.act === 'ver-ppto');
  } else if (btn.dataset.act === 'ext') {
    return;   // enlace normal: abre la ficha en otra pestaña
  } else if (btn.dataset.act === 'bajar') {
    bajarAdjuntos(lic);
  } else if (btn.dataset.act === 'cola-quitar') {
    colaQuitar(id);
  } else if (btn.dataset.act === 'fav') {
    lic.favorita = lic.favorita ? 0 : 1;
    renderFila(id);
    renderStats();
    await api(`/api/licitaciones/${encodeURIComponent(id)}`, { method: 'PATCH', body: { favorita: lic.favorita } });
  } else if (btn.dataset.act.startsWith('ppto-')) {
    const card = btn.closest('.fila');
    const url = `/api/licitaciones/${encodeURIComponent(id)}`;
    try {
      btn.disabled = true;
      if (btn.dataset.act === 'ppto-usar') {
        const c = lic.presupuesto_candidatos[Number(btn.dataset.i)];
        await api(url, { method: 'PATCH', body: { presupuesto: { valor: c.valor, moneda: c.moneda, documento: c.documento, cita: c.cita, impuestos: c.impuestos } } });
      } else if (btn.dataset.act === 'ppto-guardar') {
        const raw = card.querySelector('.ppto-input').value.trim();
        const valor = Number(raw.replace(/\./g, '').replace(',', '.').replace(/[^\d.]/g, ''));
        if (!(valor > 0)) { alert('Ingresa un monto válido, por ejemplo 45.000.000'); btn.disabled = false; return; }
        await api(url, { method: 'PATCH', body: { presupuesto: { valor, moneda: card.querySelector('.ppto-moneda').value } } });
      } else if (btn.dataset.act === 'ppto-recalc') {
        await api(`${url}/presupuesto`, { method: 'POST' });
      } else if (btn.dataset.act === 'ppto-auto') {
        await api(url, { method: 'PATCH', body: { presupuesto: null } });
      }
    } catch (err) { alert(err.message); }
    document.activeElement?.blur?.();
    await loadLicitaciones({ forzar: true });
  } else if (btn.dataset.act === 'del') {
    const ok = await confirmar({
      titulo: `¿Enviar ${id} a la papelera?`,
      html: `<p><b>${esc(lic.nombre)}</b></p>
        <ul><li>Sale del listado y queda en la <b>Papelera</b>, donde puedes restaurarla o eliminarla definitivamente.</li>
        <li>Mientras esté en la papelera, las nuevas búsquedas la <b>omitirán</b> aunque vuelva a aparecer en Mercado Público.</li></ul>`,
      aceptar: 'Enviar a la papelera', tipo: 'aviso',
    });
    if (!ok) return;
    const fila = btn.closest('.fila');
    try {
      await api(`/api/licitaciones/${encodeURIComponent(id)}/papelera`, { method: 'POST' });
      if (!sinMovimiento.matches) await fila.animate([{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'translateX(40px)' }], { duration: 220, easing: 'ease-in' }).finished;
      licitaciones = licitaciones.filter(l => l.id !== id);
      abiertos.delete(id);
      firma = '';
      renderLicitaciones();
      loadPapeleraResumen();
      flash(`${id} enviada a la papelera.`);
    } catch (err) { flash(err.message, true); }
  }
});

/* ---------- Tema (claro / oscuro / según el sistema) ---------- */
const TEMAS = { auto: ['◐', 'Tema: automático (sigue al sistema)'], light: ['☀', 'Tema: claro'], dark: ['☾', 'Tema: oscuro'] };
function pintarTema() {
  const t = document.documentElement.dataset.theme || 'auto';
  $('#btn-tema').textContent = TEMAS[t][0];
  $('#btn-tema').title = `${TEMAS[t][1]} · clic para cambiar`;
  const oscuro = t === 'dark' || (t === 'auto' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.querySelector('link[rel=icon]').href = oscuro ? 'img/logo-oscuro-icono.png' : 'img/logo-claro-icono.png';
}
$('#btn-tema').addEventListener('click', () => {
  const orden = ['auto', 'light', 'dark'];
  const actual = document.documentElement.dataset.theme || 'auto';
  const sig = orden[(orden.indexOf(actual) + 1) % orden.length];
  if (sig === 'auto') delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme = sig;
  try { sig === 'auto' ? localStorage.removeItem('tema') : localStorage.setItem('tema', sig); } catch { /* sin almacenamiento */ }
  pintarTema();
});
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', pintarTema);
pintarTema();

/* ---------- Descarga de adjuntos con el texto de la imagen ---------- */
// El bot abre "Descargar seleccionados" en Mercado Público; ese botón exige escribir el texto de una imagen.
// Aquí se muestra la imagen y lo que el usuario escribe vuelve al bot, que baja todos los archivos juntos.
const adj = { id: null, t: null, n: 0 };
// Con la extensión de LicitAI instalada en este navegador, los adjuntos los baja ella: abre Mercado Público en
// una pestaña en segundo plano, con la sesión del usuario, y los envía a LicitAI. Sin extensión, lo hace el bot.
const ext = { lista: false, version: null };
window.addEventListener('message', e => {
  if (e.source !== window || e.origin !== location.origin || !e.data?.licitaiExt) return;
  const m = e.data;
  if (m.tipo === 'lista') { ext.lista = true; ext.version = m.version; pintarLote(); autoRevisar(); }
  else if (m.tipo === 'avance') colaAvance(m);
  else if (m.tipo === 'fin') colaFin(m);
});
window.postMessage({ licitaiApp: true, tipo: 'hola' }, location.origin);

/* ---------- Cola de descargas con la extensión: trabaja en segundo plano y se ve en el listado ---------- */
// «Descargar adjuntos» (de una licitación o de todas las del listado) solo anota la licitación en esta cola. La
// extensión las abre de a una en una pestaña sin foco, con una pausa entre ellas, y el avance se dibuja en la propia
// fila («En cola», «Obteniendo adjuntos…» con su aro), sin diálogo: se puede seguir usando LicitAI. La cola vive en
// esta pestaña: si se cierra o se recarga, lo que no alcanzó a bajar queda pendiente. Si Mercado Público rechaza una
// visita, la cola se vacía en vez de insistir.
const LOTE_MAX = 10;                        // licitaciones por tanda: pocas para no cargar la puntuación del navegador
const LOTE_PAUSA = [6000, 12000];           // pausa al azar entre una licitación y la siguiente (ms)
const cola = { items: [], actual: null, t: null, total: 0, hechas: 0, bien: 0, docs: 0, canceladas: 0, fallas: [] };
const enCola = id => cola.items.find(x => x.id === id);
const pendientesLote = () => filtradas().filter(l => puedeBajar(l) && l.url_ficha && !enCola(l.id));

/** Lo que muestra la columna «Adjuntos» de una licitación que está en la cola. El aro detiene o quita esa descarga. */
function obtHtml(it) {
  const baj = it.estado === 'bajando';
  const p = baj && it.total ? Math.max(8, Math.round((it.n - 1) / it.total * 100)) : 0;
  const clase = !baj ? 'espera' : it.total ? 'bajando' : 'abriendo';
  const det = !baj ? 'en espera' : it.total ? `archivo ${it.n} de ${it.total}` : 'abriendo…';
  return `<span class="obt ${clase}" data-obt><button type="button" class="obt-aro" data-act="cola-quitar" style="--p:${p}" title="${baj ? 'Detener esta descarga' : 'Quitar de la cola'}" aria-label="${baj ? 'Detener esta descarga' : 'Quitar de la cola'}"></button><span class="obt-txt"><b>${baj ? 'Obteniendo adjuntos…' : 'En cola'}</b><small title="${esc(it.texto || '')}">${det}</small></span></span>`;
}

function pintarLote() {
  const bar = $('#lote-bar');
  const activa = cola.items.length > 0;
  bar.classList.toggle('activa', activa);
  $('#lote-avance').hidden = !activa;
  if (activa) {
    const it = cola.actual;
    bar.hidden = false;
    $('#lote-texto').textContent = (cola.total > 1 ? `Obteniendo adjuntos: licitación ${Math.min(cola.hechas + 1, cola.total)} de ${cola.total}` : 'Obteniendo adjuntos')
      + (it ? ` · ${it.id}${it.total ? `, archivo ${it.n} de ${it.total}` : ''}` : ' · pausa antes de la siguiente')
      + '. Puedes seguir trabajando; no cierres ni recargues esta pestaña.';
    const parte = it && it.total ? (it.n - 1) / it.total : 0;
    $('#lote-avance i').style.width = Math.round((cola.hechas + parte) / Math.max(1, cola.total) * 100) + '%';
    $('#btn-lote').textContent = cola.total > 1 ? 'Detener todo' : 'Detener';
    return;
  }
  const n = ext.lista ? pendientesLote().length : 0;
  bar.hidden = !n;
  if (!n) return;
  const descanso = autoDescansoHasta();
  const hora = t => new Date(t).toLocaleTimeString('es-CL', { hour: '2-digit', minute: '2-digit', hour12: false });
  const esperan = candidatasAuto().length;
  $('#lote-texto').textContent = `${n} licitación(es) del listado sin sus adjuntos.`
    + (!autoActiva() ? ' La descarga automática está desactivada.'
      : Date.now() < descanso ? ` La descarga automática descansa hasta las ${hora(descanso)} porque Mercado Público rechazó una visita.`
        : esperan ? ` La descarga automática sigue con ${esperan === 1 ? 'la que falta' : `las ${esperan} que faltan`}${Date.now() < auto.sigue ? ` a las ${hora(auto.sigue)}` : ' en un momento'}.`
          : ' La descarga automática ya las intentó: usa el botón de cada una.');
  $('#btn-lote').textContent = n > LOTE_MAX ? `Descargar adjuntos de las primeras ${LOTE_MAX}` : `Descargar adjuntos de ${n === 1 ? 'esta' : `las ${n}`}`;
}

$('#btn-lote').addEventListener('click', async () => {
  if (cola.items.length) return colaDetener();
  const todas = pendientesLote();
  if (!todas.length) return;
  const tanda = todas.slice(0, LOTE_MAX);
  if (!await confirmar({ titulo: 'Descargar adjuntos de varias licitaciones', tipo: 'info', aceptar: 'Empezar',
    html: `La extensión traerá los adjuntos de <b>${tanda.length}</b> licitación(es) en segundo plano, de a una y con una pausa entre ellas (cerca de ${Math.max(1, Math.round(tanda.length * 0.5))} minuto(s)). El avance se ve en el listado y puedes seguir trabajando; solo no cierres ni recargues esta pestaña.${todas.length > tanda.length ? `<br><br>Quedarán ${todas.length - tanda.length} para la próxima tanda.` : ''}` })) return;
  encolar(tanda);
});

/** Anota licitaciones en la cola y la echa a andar si estaba detenida. */
function encolar(lics, auto = false) {
  const nuevas = lics.filter(l => l.url_ficha && !enCola(l.id));
  if (!nuevas.length) return;
  if (!cola.items.length) Object.assign(cola, { total: 0, hechas: 0, bien: 0, docs: 0, canceladas: 0, fallas: [], auto });
  if (!auto) cola.auto = false;   // si el usuario pide una, la tanda deja de ser «solo automática» (resumen y aviso al cerrar)
  for (const l of nuevas) cola.items.push({ id: l.id, url: l.url_ficha.replace(/^http:\/\/www\.mercadopublico/, 'https://www.mercadopublico'), estado: 'espera', n: 0, total: 0, texto: '', auto });
  cola.total += nuevas.length;
  renderLicitaciones();
  if (!cola.actual && !cola.t) colaSigue();
}

function colaSigue() {
  cola.t = null;
  const it = cola.items.find(x => x.estado === 'espera');
  if (!it) return colaTermina();
  it.estado = 'bajando';
  cola.actual = it;
  window.postMessage({ licitaiApp: true, tipo: 'bajar', id: it.id, url: it.url }, location.origin);
  // La extensión contesta de inmediato («Abriendo…»). Si no dice nada, quedó desconectada de esta pestaña (pasa al
  // actualizarla o recargarla en Chrome): se corta aquí en vez de dejar la fila esperando para siempre.
  clearTimeout(cola.sinRespuesta);
  cola.sinRespuesta = setTimeout(() => {
    if (cola.actual !== it || it.texto) return;
    ext.lista = false;
    cola.items = [it];   // lo que esperaba queda sin intentar y sin marca de falla
    it.auto = false;
    colaFin({ id: it.id, error: 'La extensión no respondió. Recarga esta página (F5) y revisa que la extensión de LicitAI esté activa en Chrome.' });
  }, 15000);
  colaVigia(it);
  renderLicitaciones();
}

// Si la pestaña de Mercado Público se queda sin avanzar (la ficha no cargó, el sitio no contestó), nadie avisa el
// final: tras 3 minutos sin noticias se le pide a la extensión cerrarla y la licitación queda como fallida.
const COLA_SIN_AVANCE = 3 * 60 * 1000;
function colaVigia(it) {
  clearTimeout(cola.vigia);
  cola.vigia = setTimeout(() => {
    if (cola.actual !== it) return;
    it.pegada = true;
    window.postMessage({ licitaiApp: true, tipo: 'cancelar', id: it.id }, location.origin);   // cierra la pestaña y responde «fin»
    setTimeout(() => { if (cola.actual === it) colaFin({ id: it.id }); }, 4000);              // por si la extensión tampoco contesta
  }, COLA_SIN_AVANCE);
}

/** Avance de la que se está bajando: se retoca solo su aro, sin redibujar el listado. */
function colaAvance(m) {
  const it = cola.actual;
  if (!it || it.id !== m.id) return;
  it.texto = m.texto || '';
  colaVigia(it);
  const x = /(\d+) de (\d+)/.exec(it.texto);
  if (x) { it.n = Number(x[1]); it.total = Number(x[2]); }
  for (const el of document.querySelectorAll(`.fila[data-id="${CSS.escape(it.id)}"] [data-obt]`)) el.outerHTML = obtHtml(it);
  pintarLote();
}

/** Terminó una licitación: anota el resultado y sigue con la próxima tras una pausa, o cierra la cola. */
function colaFin(m) {
  const it = cola.actual;
  if (!it || it.id !== m.id) return;
  clearTimeout(cola.vigia);
  if (it.pegada) m = { id: it.id, error: 'Mercado Público no respondió a tiempo (se quedó en «' + (it.texto || 'abriendo').replace(/…$/, '') + '»).' };
  // La extensión no tiene la clave: no es falla de la licitación. La cola se detiene sin marcar nada.
  const sinClave = !it.cancelada && /Conecta la extensión/i.test(m.error || '');
  cola.actual = null;
  cola.items = cola.items.filter(x => x !== it);
  cola.hechas++;
  if (it.cancelada) cola.canceladas++;
  else if (m.error) cola.fallas.push(`${it.id}: ${m.error}`);
  else { cola.bien++; cola.docs += m.enviados || 0; if ((m.fallas || []).length) cola.fallas.push(`${it.id}: faltaron ${m.fallas.length} archivo(s)`); }
  const rechazo = !it.cancelada && /no dejó abrir/i.test(m.error || '');
  // Descarga automática que no resultó (o que el usuario detuvo): se anota para no reintentarla sola; queda su botón.
  // Un rechazo de la verificación no es culpa de la licitación: esa se vuelve a intentar tras el descanso.
  const motivo = it.cancelada ? 'La detuviste' : m.error || ((m.fallas || []).length ? `Faltaron ${m.fallas.length} archivo(s)` : '');
  if (motivo && !it.cancelada) api(`/api/licitaciones/${encodeURIComponent(it.id)}/adjuntos-fallo`, { method: 'POST', body: { motivo, anotar: Boolean(it.auto && !rechazo && !sinClave), auto: Boolean(it.auto) } }).catch(() => {});
  else if (it.auto && it.cancelada) api(`/api/licitaciones/${encodeURIComponent(it.id)}/adjuntos-fallo`, { method: 'POST', body: { motivo, anotar: true, auto: true } }).catch(() => {});
  if (!motivo) autoDescanso(false);
  if (sinClave) {
    auto.sigue = Date.now() + AUTO_ENTRE_TANDAS;
    cola.fallas.pop();
    return colaTermina('A la extensión le falta tu clave de LicitAI: presiona su ícono en Chrome y pégala (se crea en Configuración → Extensión de navegador).');
  }
  // Un rechazo de la verificación vacía la cola: seguir visitando solo baja más la puntuación
  if (rechazo) {
    const hasta = autoDescanso(true);
    return colaTermina(`Mercado Público rechazó la visita y la cola se detuvo para no insistir.${autoActiva() ? ` La descarga automática descansa hasta las ${new Date(hasta).toLocaleTimeString('es-CL', { hour: '2-digit', minute: '2-digit', hour12: false })}.` : ' Prueba de nuevo en unos minutos.'}`);
  }
  if (!cola.items.length) return colaTermina();
  const pausa = cola.items.every(x => x.auto) ? AUTO_PAUSA : LOTE_PAUSA;
  cola.t = setTimeout(colaSigue, pausa[0] + Math.random() * (pausa[1] - pausa[0]));
  loadLicitaciones({ forzar: true });
}

function colaTermina(motivo = '') {
  clearTimeout(cola.t);
  cola.t = null; cola.actual = null; cola.items = [];
  const sin = cola.total - cola.hechas;
  const una = cola.total === 1 && !motivo;
  const texto = una
    ? (cola.canceladas ? 'Descarga cancelada.' : cola.fallas[0] || (cola.docs ? `${cola.docs} adjunto(s) descargados con tu navegador.` : 'Los adjuntos de esa licitación ya estaban en LicitAI.'))
    : `${motivo ? motivo + ' ' : ''}Adjuntos: ${cola.bien} de ${cola.total} licitación(es) listas (${cola.docs} archivo(s))${cola.canceladas ? `; ${cola.canceladas} detenida(s)` : ''}${sin > 0 ? `; ${sin} sin intentar` : ''}.${cola.fallas.length ? ' Con problemas: ' + cola.fallas.slice(0, 3).join(' · ') + (cola.fallas.length > 3 ? '…' : '') : ''}`;
  // Una tanda automática sin novedades (nada bajado, nada fallado) no interrumpe con un aviso
  if (!cola.auto || motivo || cola.docs || cola.fallas.length) flash(texto, Boolean(motivo) || cola.fallas.length > 0 || cola.bien < cola.total, una || cola.auto ? 6000 : 20000);
  if (cola.auto && !motivo) auto.sigue = Date.now() + AUTO_ENTRE_TANDAS;
  loadLicitaciones({ forzar: true });
}

/** Aro de una fila: detiene la que se está bajando o quita de la cola una que espera. */
function colaQuitar(id) {
  const it = enCola(id);
  if (!it) return;
  if (it === cola.actual) {
    it.cancelada = true;
    return window.postMessage({ licitaiApp: true, tipo: 'cancelar', id }, location.origin);   // la extensión responde con «fin»
  }
  cola.items = cola.items.filter(x => x !== it);
  cola.total--;
  if (!cola.items.length) return colaTermina();
  renderLicitaciones();
}

function colaDetener() {
  if (cola.items.some(x => x.auto) && autoActiva()) { autoPoner(false); flash('Descarga automática desactivada. Puedes volver a activarla en Configuración → Extensión de navegador.', false, 9000); }
  cola.items = cola.items.filter(x => x === cola.actual);   // las que esperaban quedan «sin intentar»
  if (cola.actual) colaQuitar(cola.actual.id); else colaTermina();
  renderLicitaciones();
}

// La cola vive en esta pestaña: el navegador pregunta antes de cerrarla o recargarla con descargas a medias
// (las automáticas no preguntan: se retoman solas al volver)
window.addEventListener('beforeunload', e => { if (cola.items.some(x => !x.auto)) { e.preventDefault(); e.returnValue = ''; } });

/* ---------- Descarga automática: lo pendiente se anota solo en la cola ---------- */
// Con la extensión conectada y esta pestaña abierta, las licitaciones sin adjuntos entran solas a la cola: tandas
// cortas, pausas más largas que las manuales y un descanso entre tandas. Una que falla queda anotada en el servidor
// (`adjuntos_fallo`) y no se reintenta sola: conserva su botón «Descargar adjuntos». Ante un rechazo de la
// verificación de Mercado Público todo descansa (30 min, y el doble cada vez que se repite, hasta 4 h).
// La preferencia y el descanso son de este navegador, igual que la extensión.
const AUTO_PAUSA = [20000, 40000];          // pausa entre licitaciones de una tanda automática (ms)
const AUTO_ENTRE_TANDAS = 5 * 60 * 1000;    // descanso entre una tanda automática y la siguiente
const AUTO_REVISAR = 5 * 60 * 1000;         // cada cuánto se mira si llegaron licitaciones nuevas
const auto = { sigue: 0, id: Math.random().toString(36).slice(2) };
const guardado = (k, v) => { try { if (v === undefined) return localStorage.getItem(k); if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch { /* sin almacenamiento: vale por esta sesión */ } return null; };
const autoActiva = () => guardado('descargaAuto') !== 'no';
function autoPoner(si) { guardado('descargaAuto', si ? null : 'no'); const c = $('#c-auto-adj'); if (c) c.checked = si; pintarLote(); if (si) autoRevisar(); }
const autoDescansoHasta = () => Number(guardado('descargaAutoDescanso') || 0);
/** Tras un rechazo: descanso creciente. Tras una descarga lograda: se olvidan los rechazos. Devuelve hasta cuándo descansa. */
function autoDescanso(rechazo) {
  if (!rechazo) { guardado('descargaAutoRechazos', null); return 0; }
  const n = Number(guardado('descargaAutoRechazos') || 0) + 1;
  const hasta = Date.now() + Math.min(30 * 2 ** (n - 1), 240) * 60 * 1000;
  guardado('descargaAutoRechazos', String(n)); guardado('descargaAutoDescanso', String(hasta));
  return hasta;
}
/** Una sola pestaña hace de descargadora automática: la que renueva este turno; las demás esperan a que venza. */
function autoTurno() {
  const [quien, cuando] = (guardado('descargaAutoTurno') || '').split('|');
  if (quien && quien !== auto.id && Date.now() - Number(cuando) < 90 * 1000) return false;
  guardado('descargaAutoTurno', `${auto.id}|${Date.now()}`);
  return true;
}
$('#c-auto-adj').checked = autoActiva();
$('#c-auto-adj').addEventListener('change', e => { autoPoner(e.target.checked); flash(e.target.checked ? 'Descarga automática activada en este navegador.' : 'Descarga automática desactivada en este navegador.'); });
const candidatasAuto = () => licitaciones.filter(l => puedeBajar(l) && l.url_ficha && !l.adjuntos_fallo && !enCola(l.id));
function autoRevisar() {
  if (!autoActiva() || !ext.lista || cola.items.length || Date.now() < auto.sigue || Date.now() < autoDescansoHasta()) return;
  const c = candidatasAuto();
  if (!c.length || !autoTurno()) return;
  encolar(c.slice(0, LOTE_MAX), true);
}
setInterval(() => {
  if (cola.items.length) return void (cola.items.some(x => x.auto) && autoTurno());   // mantiene el turno mientras trabaja
  if (!autoActiva() || !ext.lista) return;
  if (Date.now() - (auto.ultima || 0) < AUTO_REVISAR) return autoRevisar();   // p. ej. terminó el descanso entre tandas
  auto.ultima = Date.now();
  loadLicitaciones().then(autoRevisar).catch(() => {});
}, 60 * 1000);

async function bajarAdjuntos(lic) {
  if (ext.lista && lic.url_ficha) return encolar([lic]);
  try {
    await api(`/api/licitaciones/${encodeURIComponent(lic.id)}/adjuntos`, { method: 'POST' });
  } catch (e) { return flash(e.message, true); }
  adj.id = lic.id; adj.n = 0;
  $('#adj-lic').innerHTML = `<b>${esc(lic.id)}</b> · ${esc(lic.nombre)}`;
  $('#adj-estado').textContent = 'Abriendo la licitación en Mercado Público…';
  for (const id of ['#adj-captcha', '#adj-otra', '#adj-enviar']) $(id).hidden = true;
  $('#dlg-adjuntos').showModal();
  corriendo = true; clearTimeout(pollRun.t); pollRun();
  clearInterval(adj.t);
  adj.t = setInterval(seguirAdjuntos, 1000);
}
async function seguirAdjuntos() {
  let s;
  try { s = await api('/api/run'); } catch { return; }
  const ultima = (s.log[s.log.length - 1] || '').replace(/^\[[^\]]+\]\s*/, '');
  if (!s.corriendo) {
    // Terminó: se cierra el diálogo y se cuenta qué pasó
    clearInterval(adj.t);
    $('#dlg-adjuntos').close();
    const r = s.resumen || {};
    const bloqueo = r.bloqueado ? 'Mercado Público no dejó abrir los adjuntos en este intento; prueba de nuevo en unos minutos.' : '';
    flash(r.documentos ? `${r.documentos} adjunto(s) descargado(s) de ${adj.id}.` : bloqueo || r.error || ultima || 'No se descargaron adjuntos.', !r.documentos);
    adj.id = null;
    return loadLicitaciones({ forzar: true });
  }
  const c = s.captcha;
  $('#adj-captcha').hidden = !c;
  $('#adj-otra').hidden = $('#adj-enviar').hidden = !c || c.enviado;
  if (c && c.n !== adj.n) {
    // Imagen nueva (la primera, otra a pedido o un reintento): campo limpio y con el cursor listo
    adj.n = c.n;
    $('#adj-img').src = 'data:image/png;base64,' + c.imagen;
    $('#adj-detalle').textContent = c.mensaje || '';
    $('#adj-texto').value = '';
    $('#adj-texto').focus();
  }
  $('#adj-estado').textContent = c ? (c.enviado ? 'Enviando el texto y descargando…' : 'Escribe el texto y pulsa Descargar. Si no lo escribes en 4 minutos, la descarga se cancela.')
    : s.enCola ? (s.posicionCola > 1 ? 'En espera: el bot está terminando otra tarea.' : 'Avisando al bot…')
      : /Esperando que escribas/.test(ultima) ? 'Cargando la imagen de Mercado Público…' : ultima || 'Trabajando…';
}
$('#adj-form').addEventListener('submit', async e => {
  e.preventDefault();
  const texto = $('#adj-texto').value.trim();
  if (!texto) return $('#adj-texto').focus();
  $('#adj-enviar').hidden = $('#adj-otra').hidden = true;
  try { await api('/api/run/captcha', { method: 'POST', body: { texto } }); } catch (err) { flash(err.message, true); }
});
$('#adj-otra').addEventListener('click', async () => {
  $('#adj-enviar').hidden = $('#adj-otra').hidden = true;
  try { await api('/api/run/captcha', { method: 'POST', body: { otra: true } }); } catch (err) { flash(err.message, true); }
});
$('#adj-cancelar').addEventListener('click', async () => {
  clearInterval(adj.t);
  $('#dlg-adjuntos').close();
  await api('/api/run/stop', { method: 'POST' }).catch(() => {});
});
$('#dlg-adjuntos').addEventListener('cancel', e => { e.preventDefault(); $('#adj-cancelar').click(); });   // tecla Esc

/* ---------- Ejecución del bot ---------- */
let corriendo = false;

async function pollRun() {
  try {
    const s = await api('/api/run');
    const estabaCorriendo = corriendo;
    corriendo = s.corriendo;
    document.querySelectorAll('.bot').forEach(b => b.classList.toggle('on', s.corriendo));
    renderProgreso(s);
    $('#run-dot2').classList.toggle('on', s.corriendo);
    $('#run-panel').classList.toggle('corriendo', s.corriendo);
    renderRunStats(s);
    // Mientras trabaja, el botón de ejecutar desaparece (queda solo Detener) para que no se pulse dos veces
    $('#btn-run').hidden = s.corriendo;
    $('#btn-run').disabled = s.corriendo || Date.now() < (pollRun.bloqueoHasta || 0);
    $('#btn-stop').hidden = !s.corriendo;
    const ultima = s.log[s.log.length - 1] || '';
    // Píldora del encabezado: texto corto; el detalle completo va en la vista Buscador
    $('#run-text').textContent = s.corriendo ? 'Trabajando…' : s.sincronizando ? 'Revisando Mercado Público…'
      : s.resumen && !s.resumen.error ? `Última: ${s.resumen.encontradas} encontradas`
        : s.resumen?.error ? 'Última ejecución con error' : 'Detenido';
    $('#runbar').title = s.corriendo ? ultima.replace(/^\[[^\]]+\]\s*/, '') : 'Estado del bot buscador';
    const pos = s.corriendo && s.progreso ? `${s.progreso.actual}/${s.progreso.total} · ` : '';
    const sinc = s.sincronizando;
    $('#run-detalle').textContent = s.corriendo
      ? `Bot trabajando… ${pos}${ultima.replace(/^\[[^\]]+\]\s*/, '')}`
      : sinc ? `Revisando Mercado Público: ${sinc.fase || 'en curso'}${sinc.total ? ` (${sinc.hechos} de ${sinc.total})` : ''}. Lo nuevo aparece solo en Licitaciones.`
      : s.resumen && !s.resumen.error
        ? `Última ejecución: ${s.resumen.encontradas} encontradas · ${s.resumen.fichas ?? s.resumen.procesadas} fichas leídas · ${s.resumen.documentos} documentos`
          + (s.resumen.pendientes ? ` · ${s.resumen.pendientes} con adjuntos pendientes (bloqueo de Mercado Público)` : '')
        : s.resumen?.error ? `Última ejecución con error: ${s.resumen.error}` : 'Bot detenido';
    if (currentTab() === 'buscador') {
      loadCuotaIA();
      const el = $('#livelog');
      const abajo = el.scrollTop + el.clientHeight >= el.scrollHeight - 20;
      el.textContent = s.log.join('\n') || 'Sin actividad todavía.';
      $('#log-lineas').textContent = s.log.length ? `${s.log.length} líneas` : '';
      if (abajo) el.scrollTop = el.scrollHeight;
    }
    // Refresca la lista mientras trabaja y al terminar
    if ((s.corriendo || estabaCorriendo) && currentTab() === 'licitaciones') loadLicitaciones();
    // Al empezar o terminar una ejecución, actualiza el historial
    if (s.corriendo !== estabaCorriendo && currentTab() === 'buscador') loadEjecuciones();
  } catch { /* servidor no disponible momentáneamente */ }
  clearTimeout(pollRun.t);
  pollRun.t = setTimeout(pollRun, corriendo ? 2500 : 8000);
}

// Avance de la ejecución: en qué licitación va del total encontrado
function renderProgreso(s) {
  const p = s.corriendo && s.progreso;
  $('#run-prog').hidden = !p;
  if (!p) return;
  $('#rp-fill').style.width = `${Math.round(p.actual / p.total * 100)}%`;
  $('#rp-txt').innerHTML = `<b>${p.actual}</b> de <b>${p.total}</b> licitaciones · ${esc(p.id)}`;
}

// Barra de cuota de la IA: consultas usadas en las últimas 24 h y cuándo se libera
async function loadCuotaIA() {
  let c;
  try { c = await api('/api/ia/cuota'); } catch { return; }
  const el = $('#ia-cuota');
  el.hidden = !c.configurada;
  if (!c.configurada) return;
  const hora = t => new Date(t).toLocaleTimeString('es-CL', { hour: '2-digit', minute: '2-digit', hour12: false });
  const dia = t => new Date(t).toDateString() === new Date().toDateString() ? 'hoy' : 'mañana';
  const pct = c.limite ? Math.min(100, Math.round(c.usadas / c.limite * 100)) : 0;
  const cls = c.agotadaHasta || pct >= 100 ? 'agotada' : pct >= 75 ? 'alta' : '';
  const libera = c.mensual ? (c.agotadaHasta ? 'Agotada · se renueva el <b>día 1</b>' : 'Se renueva el día 1')
    : c.agotadaHasta ? `Agotada · se libera ${dia(c.agotadaHasta)} a las <b>${hora(c.agotadaHasta)}</b>`
    : c.reinicio && c.usadas ? `Se libera cupo ${dia(c.reinicio)} a las ${hora(c.reinicio)}` : 'Cupo completo disponible';
  el.className = `ia-cuota ${cls}`;
  el.innerHTML = `
    <div class="iac-head"><span><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 2.5l1.6 4.4 4.4 1.6-4.4 1.6L10 14.5l-1.6-4.4L4 8.5l4.4-1.6z"/></svg>
      Cuota de IA · ${esc(c.nombre)}</span>
      <b>${c.limite ? `${c.usadas} / ${c.limite}` : `${c.usadas}`} <small>${c.mensual ? 'consultas este mes' : c.limite ? 'consultas en 24 h' : 'consultas en 24 h (sin cupo fijo)'}</small></b></div>
    ${c.limite ? `<div class="iac-barra"><i style="width:${pct}%"></i></div>` : ''}
    <div class="iac-pie">${libera}</div>`;
}

// Cifras de la última ejecución (o de la actual) como tarjetas pequeñas
let ultimaEjecucion = null;     // respaldo cuando el servidor se reinició y no tiene resumen en memoria
function renderRunStats(s) {
  const r = s.resumen || (!s.corriendo && ultimaEjecucion?.resumen);
  $('#run-stats-tit').hidden = !r || r.error || s.corriendo;
  if (!r || r.error) { $('#run-stats').innerHTML = ''; return; }
  const item = (n, txt, cls = '') => `<div class="rs ${cls}"><b>${n ?? 0}</b><span>${txt}</span></div>`;
  $('#run-stats').innerHTML = [
    item(r.encontradas, 'encontradas'),
    item(r.fichas ?? r.procesadas, 'fichas leídas'),
    item(r.documentos, 'documentos'),
    item(r.errores, 'errores', r.errores ? 'mal' : ''),
    r.pendientes ? item(r.pendientes, 'adjuntos pendientes', 'aviso') : '',
    r.enPapelera ? item(r.enPapelera, 'omitidas (papelera)', 'aviso') : '',
  ].join('');
}

$('#btn-run').addEventListener('click', async () => {
  try {
    // Lo que se editó en la búsqueda y no se guardó (p. ej. una palabra recién agregada) vale para esta ejecución
    if (busquedaSinGuardar || $('#kw-input').value.trim()) { await guardarBusqueda(); loadConfig(); }
    // Se bloquea de inmediato y por unos segundos: evita el doble clic mientras llega la respuesta
    $('#btn-run').disabled = true;
    pollRun.bloqueoHasta = Date.now() + 8000;
    const r = await api('/api/run', { method: 'POST' });
    corriendo = Boolean(r?.corriendo ?? true);
    clearTimeout(pollRun.t);
    pollRun();
  } catch (e) { pollRun.bloqueoHasta = 0; $('#btn-run').disabled = false; alert(e.message); }
});
$('#btn-stop').addEventListener('click', () => api('/api/run/stop', { method: 'POST' }));

/* ---------- Configuración ---------- */
let keywords = [];
let coloresBusqueda = [];
let busquedaSinGuardar = false;   // cambios en palabras clave o alcance aún no guardados

// Aviso breve: en la zona de mensajes de la vista o, si la vista no tiene, como aviso flotante
function flash(msg, err = false, ms = 6000) {
  let f = $('.view:not([hidden]) .flash');
  if (!f) {
    f = $('#toast') || document.body.appendChild(Object.assign(document.createElement('div'), { id: 'toast', className: 'flash toast', role: 'status' }));
  }
  f.textContent = msg; f.hidden = false; f.classList.toggle('err', err);
  clearTimeout(flash.t); flash.t = setTimeout(() => { f.hidden = true; }, ms);
}

// Color de cada palabra = color de su pestaña en Licitaciones. Si aún no tiene pestaña, el que le asignará
// el servidor al guardarla (siguiente de la paleta, en el orden en que se agregaron)
function colorKeyword(k) {
  const b = busquedas.find(x => x.keyword === k);
  if (b) return b.color || '#64748b';
  if (!coloresBusqueda.length) return '';
  const nuevas = keywords.filter(x => !busquedas.some(b => b.keyword === x));
  return coloresBusqueda[(busquedas.length + nuevas.indexOf(k)) % coloresBusqueda.length];
}
function renderKeywords() {
  $('#kw-chips').innerHTML = keywords.map((k, i) => [k, i, colorKeyword(k)]).map(([k, i, c]) =>
    `<span class="chip"${c ? ` style="--kc:${esc(c)}"` : ''}><svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="8.5" cy="8.5" r="5"/><path d="m12.5 12.5 4 4"/></svg>${esc(k)}<button type="button" data-i="${i}" aria-label="Quitar ${esc(k)}" title="Quitar">×</button></span>`).join('');
  $('#kw-count').textContent = keywords.length ? `${keywords.length}` : '';
}
// Agregar o quitar una palabra la guarda al tiro (el bot la usa en la próxima ejecución). Si el servidor la
// rechaza (p. ej. límite del plan) se vuelve a la lista anterior.
async function guardarKeywords(anteriores, msg) {
  try {
    await api('/api/config', { method: 'PUT', body: { keywords } });
    flash(msg);
    loadBusquedas();   // pestaña nueva en Licitaciones y su color definitivo
  } catch (e) {
    keywords = anteriores;
    renderKeywords();
    flash(e.message, true);
  }
}
function agregarKeyword() {
  const v = $('#kw-input').value.trim();
  $('#kw-input').value = '';
  $('#kw-input').focus();
  if (!v || keywords.includes(v)) return;
  const anteriores = [...keywords];
  keywords.push(v);
  renderKeywords();
  guardarKeywords(anteriores, `«${v}» agregada y guardada.`);
}
$('#kw-add').addEventListener('click', agregarKeyword);
$('#kw-chips').addEventListener('click', e => {
  const b = e.target.closest('button[data-i]');
  if (!b) return;
  const anteriores = [...keywords];
  const [quitada] = keywords.splice(Number(b.dataset.i), 1);
  renderKeywords();
  guardarKeywords(anteriores, `«${quitada}» quitada de la búsqueda.`);
});
for (const id of ['#c-max', '#c-intervalo', '#c-reprocesar', '#c-espera-min', '#c-espera-max'])
  $(id).addEventListener('change', () => { busquedaSinGuardar = true; });
$('#kw-input').addEventListener('keydown', e => {
  if (e.key !== 'Enter' && e.key !== ',') return;
  e.preventDefault();
  agregarKeyword();
});

async function loadConfig() {
  const c = await api('/api/config');
  keywords = c.keywords;
  coloresBusqueda = c.coloresBusqueda || [];
  busquedaSinGuardar = false;
  renderKeywords();
  if (!busquedas.length) loadBusquedas();   // al entrar directo a esta vista aún no hay pestañas: sin ellas no se conocen los colores
  $('#c-max').value = c.maxPorKeyword;
  // Tramo guardado que no está entre las opciones (p. ej. 5 horas de una versión anterior): se agrega
  const sel = $('#c-intervalo');
  if (![...sel.options].some(o => Number(o.value) === c.intervaloMin)) sel.add(new Option(`${c.intervaloMin} minutos`, c.intervaloMin));
  sel.value = c.intervaloMin;
  $('#c-tramo').value = c.adjuntosPorTramo;
  $('#c-adj-solo').value = c.adjuntosSolo;
  $('#c-navegador').value = c.navegador;
  $('#c-perfil').checked = c.perfilNavegador;
  $('#c-modalidades').value = c.modalidades;
  $('#c-excluir').value = c.excluir.join(', ');
  const casillas = (id, opciones, marcadas) => { $(id).innerHTML = opciones.map(([k, txt]) => `<label class="dia-hor"><input type="checkbox" value="${esc(k)}" ${marcadas.includes(k) ? 'checked' : ''}><span>${esc(txt)}</span></label>`).join(''); };
  casillas('#c-regiones', c.regionesDisponibles, c.regiones);
  casillas('#c-tipos', c.tamanosDisponibles, c.tipos);
  if (c.avisos) {
    const a = c.avisos;
    $('#c-avisos-modo').value = a.modo;
    $('#c-avisos-hora').value = a.hora;
    $('#lbl-avisos-hora').hidden = a.modo !== 'diario';
    $('#avisos-status').className = 'drive-status' + (a.correoListo && a.modo !== 'no' && a.destinatarios.length ? ' ok' : '');
    $('#avisos-status').textContent = !a.correoListo ? `El correo del servicio aún no está configurado: los avisos se juntan (${a.pendientes} pendiente(s)) y saldrán cuando lo esté.`
      : !a.destinatarios.length ? 'Ningún usuario activo tiene un correo confirmado: no hay a quién avisar.'
        : a.modo === 'no' ? 'Avisos desactivados.'
          : `Se avisa a ${a.destinatarios.join(', ')}. ${a.pendientes} novedad(es) por enviar${a.ultimo ? ` · último correo: ${new Date(a.ultimo).toLocaleString('es-CL', { dateStyle: 'short', timeStyle: 'short' })}` : ''}.`;
  }
  $('#api-modo').hidden = !c.api?.activa;
  if (c.api?.activa) $('#api-modo').textContent = `Las licitaciones y su estado llegan por la API de Mercado Público${c.api.ultimaSync ? ` (última actualización: ${new Date(c.api.ultimaSync).toLocaleString('es-CL', { dateStyle: 'short', timeStyle: 'short' })})` : ''}. ${c.adjuntosSolo === 'ninguna' ? 'Los adjuntos se bajan con la extensión de navegador; el bot no visita Mercado Público.' : `El bot solo baja adjuntos: hay ${c.api.pendientes} licitación(es) esperando${c.adjuntosSolo === 'favoritas' ? ' (solo las ★)' : ''}.`}`;
  // Con la API, "ejecutar" es actualizar: cruza tus palabras con lo publicado, pide una revisión de Mercado
  // Público si hace falta y usa el bot solo para bajar adjuntos
  if (c.api?.activa) {
    $('#run-titulo').textContent = 'Ejecutar búsqueda';
    const etiqueta = $('#btn-run span'); if (etiqueta) etiqueta.textContent = 'Ejecutar ahora';
    $('#bus-hint').innerHTML = 'Tus palabras se comparan con todo lo publicado en Mercado Público, que se revisa solo cada cierto rato. Al guardar, lo que ya calza aparece de inmediato en Licitaciones. El bot se usa únicamente para bajar adjuntos.';
  }
  loadExtension();
  if (esPropietario()) loadApi();
  pintarHorario('hb', c.horarioBot);
  pintarHorario('hs', c.horarioServidor);
  $('#hs-resumen').textContent = `Servidor encendido de ${c.horarioServidor.desde} a ${c.horarioServidor.hasta}. Los tramos automáticos se cuentan desde la última ejecución y se retoman al encender.`;
  $('#c-reprocesar').checked = c.reprocesar;
  $('#c-espera-min').value = c.esperaMin;
  $('#c-espera-max').value = c.esperaMax;
  $('#c-client-id').value = c.driveClientId;
  $('#c-client-secret').value = '';
  $('#c-client-secret').placeholder = c.driveClientSecretSet ? '•••••••• (guardado)' : '';
  $('#c-ruta').value = c.driveRuta;
  $('#redirect-uri').textContent = `${location.origin}/oauth2callback`;
  const d = c.drive;
  const st = $('#drive-status');
  st.className = 'drive-status' + (d.conectado ? ' ok' : '');
  st.textContent = d.conectado
    ? `Conectado${d.email ? ' como ' + d.email : ''}. Lo que bajes con la extensión se copia a “${d.ruta}” de tu Drive.`
    : d.configurado ? 'Sin conectar. Presiona «Conectar con Google» para usar tu Drive personal.'
      : 'Google Drive aún no está habilitado en el servicio.';
  $('#btn-connect').hidden = !d.configurado && !esPropietario();
  $('#btn-disconnect').hidden = !d.conectado;

  $('#c-ia-proveedor').value = c.iaProveedor;
  $('#c-ia-modelo').value = c.claude.modelo;
  $('#c-gemini-modelo').value = c.gemini.modelo;
  for (const [id, cfg] of [['#c-ia-key', c.claude], ['#c-gemini-key', c.gemini]]) {
    $(id).value = '';
    $(id).placeholder = cfg.configurada ? (cfg.desdeEntorno ? 'Usando la variable de entorno' : '•••••••• (guardada)') : 'Pega aquí tu API key';
  }
  mostrarProveedor();
  $('#ia-status').className = 'drive-status' + (c.iaActiva ? ' ok' : '');
  $('#ia-status').textContent = c.iaActiva
    ? `${c.iaActiva} activo. Se usa solo cuando la ficha no trae el monto y los documentos no son concluyentes, o son escaneados.`
    : 'IA sin configurar. El presupuesto se obtiene igual desde la ficha y el texto de los documentos; la IA solo ayuda en los casos dudosos y en PDF escaneados.';
  if (c.correo) {
    $('#m-proveedor').value = c.correo.proveedor;
    $('#m-remitente').value = c.correo.remitente;
    $('#m-account').value = c.correo.cfAccountId;
    $('#m-ms-tenant').value = c.correo.msTenantId;
    $('#m-ms-client').value = c.correo.msClientId;
    $('#m-ms-secret').value = '';
    $('#m-ms-secret').placeholder = c.correo.msClientSecretSet ? '•••••••• (guardado)' : 'Pega aquí el valor del secreto';
    camposProveedorCorreo();
    $('#m-token').value = '';
    $('#m-token').placeholder = c.correo.cfApiTokenSet ? '•••••••• (guardado)' : 'Pega aquí el token';
    $('#m-appurl').value = c.correo.appUrl;
    $('#m-registro').checked = c.registro.abierto;
    $('#m-ts-site').value = c.registro.turnstileSiteKey;
    $('#m-ts-secret').value = '';
    $('#m-ts-secret').placeholder = c.registro.turnstileSecretSet ? '•••••••• (guardado)' : '';
    const activo = { cloudflare: 'Cloudflare Email Sending', microsoft: 'Microsoft 365' }[c.correo.activo];
    $('#correo-estado').className = 'drive-status' + (activo ? ' ok' : '');
    $('#correo-estado').textContent = activo
      ? `${activo} activo: los correos se envían de verdad.`
      : 'Sin proveedor activo: los correos no se envían, solo quedan en "Últimos correos" (útil para probar). Completa los datos del proveedor para activarlo.';
  }
  const actual = c.iaProveedor === 'gemini' ? c.gemini : c.claude;
  $('#btn-ia-borrar').hidden = !actual.configurada || actual.desdeEntorno;

  const params = new URLSearchParams(location.hash.split('?')[1] || '');
  if (params.get('drive') === 'ok') flash('Tu Google Drive quedó conectado. Lo que ya habías bajado se está copiando ahí.');
  if (params.has('drive_error')) flash('No se pudo conectar Google Drive: ' + params.get('drive_error'), true);
  if (params.toString()) history.replaceState(null, '', '#config');
}

async function guardarBusqueda() {
  const pendiente = $('#kw-input').value.trim();
  if (pendiente && !keywords.includes(pendiente)) { keywords.push(pendiente); $('#kw-input').value = ''; renderKeywords(); }
  await api('/api/config', {
    method: 'PUT',
    body: { keywords, maxPorKeyword: $('#c-max').value, reprocesar: $('#c-reprocesar').checked,
      modalidades: $('#c-modalidades').value,
      excluir: $('#c-excluir').value.split(',').map(t => t.trim()).filter(Boolean),
      regiones: [...document.querySelectorAll('#c-regiones input:checked')].map(i => i.value),
      tipos: [...document.querySelectorAll('#c-tipos input:checked')].map(i => i.value),
      esperaMin: $('#c-espera-min').value, esperaMax: $('#c-espera-max').value,
      // Los tramos del bot los define solo un administrador
      ...(document.body.classList.contains('es-admin') ? { intervaloMin: $('#c-intervalo').value, adjuntosPorTramo: $('#c-tramo').value, adjuntosSolo: $('#c-adj-solo').value, navegador: $('#c-navegador').value, perfilNavegador: $('#c-perfil').checked } : {}) },
  });
  busquedaSinGuardar = false;
}
$('#btn-save-bot').addEventListener('click', async () => {
  await guardarBusqueda();
  flash('Configuración de búsqueda guardada.');
  await loadBusquedas();   // las palabras nuevas ya tienen pestaña (y color definitivo)
  loadConfig();
});

/* ---------- Horarios ---------- */
function pintarHorario(pre, h) {
  document.querySelectorAll(`#${pre}-dias input`).forEach(i => { i.checked = h.dias.includes(Number(i.value)); });
  $(`#${pre}-desde`).value = h.desde;
  $(`#${pre}-hasta`).value = h.hasta;
}
const leerHorario = pre => ({ dias: [...document.querySelectorAll(`#${pre}-dias input:checked`)].map(i => Number(i.value)), desde: $(`#${pre}-desde`).value, hasta: $(`#${pre}-hasta`).value });
async function guardarHorario(campo, pre) {
  try {
    await api('/api/config', { method: 'PUT', body: { [campo]: leerHorario(pre) } });
    flash('Horario guardado; rige desde el siguiente reinicio.');
    loadConfig();
  } catch (e) { flash(e.message, true); }
}
$('#btn-save-horario-bot').addEventListener('click', () => guardarHorario('horarioBot', 'hb'));
$('#btn-save-horario-servidor').addEventListener('click', () => guardarHorario('horarioServidor', 'hs'));


async function saveDrive() {
  await api('/api/config', {
    method: 'PUT',
    // Las credenciales de la app de Google son del servicio: solo las envía el propietario
    body: esPropietario() ? { driveClientId: $('#c-client-id').value, driveClientSecret: $('#c-client-secret').value, driveRuta: $('#c-ruta').value } : { driveRuta: $('#c-ruta').value },
  });
}
$('#btn-save-drive').addEventListener('click', async () => { await saveDrive(); flash('Configuración de Drive guardada.'); loadConfig(); });
$('#btn-connect').addEventListener('click', async () => {
  try {
    await saveDrive();
    const { url } = await api('/api/drive/auth-url');
    location.href = url;
  } catch (e) { flash(e.message, true); }
});
$('#btn-disconnect').addEventListener('click', async () => {
  await api('/api/drive/disconnect', { method: 'POST' });
  flash('Tu Google Drive quedó desconectado. Lo que ya estaba en tu Drive sigue ahí.');
  loadConfig();
});

/* ---------- Extensión de navegador: clave personal ---------- */
async function loadExtension() {
  let e;
  try { e = await api('/api/mi-extension'); } catch { return; }
  const c = e.clave;
  const f = t => new Date(t.replace(' ', 'T')).toLocaleString('es-CL', { dateStyle: 'short', timeStyle: 'short' });
  $('#ext-status').className = 'drive-status' + (c ? ' ok' : '');
  $('#ext-status').textContent = c ? `Tienes una clave creada el ${f(c.creada)}. ${c.ultimo_uso ? `La extensión la usó por última vez el ${f(c.ultimo_uso)}.` : 'La extensión aún no la ha usado.'}`
    : 'Aún no tienes clave para la extensión.';
  $('#btn-ext-crear span').textContent = c ? 'Crear una clave nueva' : 'Crear clave';
  $('#btn-ext-borrar').hidden = !c;
}
$('#btn-ext-crear').addEventListener('click', async () => {
  try {
    const r = await api('/api/mi-extension', { method: 'POST' });
    $('#ext-clave').value = r.nueva;
    $('#ext-nueva').hidden = $('#btn-ext-copiar').hidden = false;
    $('#ext-clave').select();
    flash('Clave creada. Cópiala ahora: no se vuelve a mostrar.');
    loadExtension();
  } catch (e) { flash(e.message, true); }
});
$('#btn-ext-copiar').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText($('#ext-clave').value); flash('Clave copiada.'); } catch { $('#ext-clave').select(); flash('Selecciónala y cópiala con Ctrl+C.', true); }
});
$('#btn-ext-borrar').addEventListener('click', async () => {
  if (!await confirmar({ titulo: 'Borrar clave', html: 'La extensión dejará de poder enviar adjuntos hasta que crees otra clave y la pegues en ella.', aceptar: 'Borrar' })) return;
  await api('/api/mi-extension', { method: 'DELETE' });
  $('#ext-nueva').hidden = $('#btn-ext-copiar').hidden = true;
  flash('Clave borrada.');
  loadExtension();
});

/* ---------- Avisos por correo (administrador) ---------- */
$('#c-avisos-modo').addEventListener('change', () => { $('#lbl-avisos-hora').hidden = $('#c-avisos-modo').value !== 'diario'; });
$('#btn-save-avisos').addEventListener('click', async () => {
  try {
    await api('/api/config', { method: 'PUT', body: { avisosCorreo: $('#c-avisos-modo').value, avisosHora: $('#c-avisos-hora').value } });
    flash('Avisos guardados.');
    loadConfig();
  } catch (e) { flash(e.message, true); }
});
$('#btn-avisos-enviar').addEventListener('click', async () => {
  try {
    const r = await api('/api/avisos/enviar', { method: 'POST' });
    flash(r.enviados ? `Correo enviado a ${r.enviados} destinatario(s) con ${r.novedades} novedad(es).` : r.motivo, !r.enviados);
  } catch (e) { flash(e.message, true); }
  loadConfig();
});

/* ---------- API de Mercado Público (propietario) ---------- */
let apiTimer = null;
async function loadApi() {
  let e;
  try { e = await api('/api/catalogo'); } catch { return; }
  const fecha = iso => new Date(iso).toLocaleString('es-CL', { dateStyle: 'short', timeStyle: 'short' });
  const r = e.ultimoResumen;
  $('#api-status').className = 'drive-status' + (e.configurada ? ' ok' : '');
  $('#api-status').innerHTML = !e.configurada
    ? 'Sin ticket: el bot busca en el sitio de Mercado Público.'
    : `${e.corriendo
      ? `Sincronizando: ${esc(e.fase)}${e.total ? ` (${e.hechos} de ${e.total})` : ''}`
      : `Ticket activo${e.ticketDesdeEntorno ? ' (definido en el servidor)' : ''}. ${e.ultimaSync ? `Última sincronización: ${esc(fecha(e.ultimaSync))}` : 'Aún no se ha sincronizado'}`}
      · ${e.catalogo.publicadas.toLocaleString('es-CL')} licitaciones publicadas en el catálogo (${e.catalogo.conDetalle.toLocaleString('es-CL')} con detalle) y ${(e.catalogo.comprasAgiles || 0).toLocaleString('es-CL')} Compras Ágiles abiertas
      · ${e.usoHoy.toLocaleString('es-CL')} de ${e.topeDiario.toLocaleString('es-CL')} solicitudes usadas hoy
      ${r && !e.corriendo ? `<br><small>${r.error ? `Terminó con un problema: ${esc(r.error)}. ` : ''}${r.detalles} detalles, ${r.cambiosEstado} cambio(s) de estado, ${r.nuevasEmpresas} licitación(es) nueva(s) para las empresas.</small>` : ''}`;
  if (document.activeElement !== $('#c-api-intervalo')) $('#c-api-intervalo').value = e.intervaloMin;
  if (document.activeElement !== $('#c-api-detalles')) $('#c-api-detalles').value = e.detallesPorTramo;
  $('#c-api-ticket').placeholder = e.configurada ? 'Ticket guardado (escribe otro para cambiarlo)' : 'Pega aquí el ticket';
  $('#btn-api-sync').disabled = !e.configurada || e.corriendo;
  $('#btn-api-borrar').hidden = !e.configurada || e.ticketDesdeEntorno;
  $('#api-log').hidden = !e.log.length;
  $('#api-log').textContent = e.log.join('\n');
  clearTimeout(apiTimer);
  // Mientras sincroniza se refresca solo; al terminar, también el listado
  if (e.corriendo) apiTimer = setTimeout(loadApi, 3000);
  else if (loadApi.corria) loadLicitaciones({ forzar: true });
  loadApi.corria = e.corriendo;
}
$('#btn-save-api').addEventListener('click', async () => {
  try {
    await api('/api/config', { method: 'PUT', body: { chilecompraTicket: $('#c-api-ticket').value, apiIntervaloMin: $('#c-api-intervalo').value, apiDetallesPorTramo: $('#c-api-detalles').value } });
    $('#c-api-ticket').value = '';
    flash('Configuración de la API guardada.');
    loadConfig();
  } catch (e) { flash(e.message, true); }
});
$('#btn-api-probar').addEventListener('click', async () => {
  try {
    if ($('#c-api-ticket').value.trim()) await api('/api/config', { method: 'PUT', body: { chilecompraTicket: $('#c-api-ticket').value } });
    $('#c-api-ticket').value = '';
    await api('/api/catalogo/probar', { method: 'POST' });
    flash('El ticket funciona.');
  } catch (e) { flash(e.message, true); }
  loadApi();
});
$('#btn-api-sync').addEventListener('click', async () => {
  try { await api('/api/catalogo/sincronizar', { method: 'POST' }); flash('Sincronización iniciada.'); } catch (e) { flash(e.message, true); }
  loadApi();
});
$('#btn-api-borrar').addEventListener('click', async () => {
  if (!await confirmar({ titulo: 'Borrar ticket', html: 'Sin ticket, el bot vuelve a buscar en el sitio de Mercado Público y el estado de las licitaciones deja de actualizarse.', aceptar: 'Borrar' })) return;
  await api('/api/config', { method: 'PUT', body: { borrarChilecompraTicket: true } });
  flash('Ticket borrado.');
  loadConfig();
});

function mostrarProveedor() {
  const p = $('#c-ia-proveedor').value;
  document.querySelectorAll('[data-proveedor]').forEach(el => { el.hidden = el.dataset.proveedor !== p; });
}
$('#c-ia-proveedor').addEventListener('change', mostrarProveedor);

const iaBody = () => ({
  iaProveedor: $('#c-ia-proveedor').value,
  anthropicApiKey: $('#c-ia-key').value, iaModelo: $('#c-ia-modelo').value,
  geminiApiKey: $('#c-gemini-key').value, geminiModelo: $('#c-gemini-modelo').value,
});
$('#btn-save-ia').addEventListener('click', async () => {
  await api('/api/config', { method: 'PUT', body: iaBody() });
  flash('Configuración de IA guardada.');
  loadConfig();
});
$('#btn-ia-probar').addEventListener('click', async () => {
  try {
    await api('/api/config', { method: 'PUT', body: iaBody() });
    const r = await api('/api/ia/probar', { method: 'POST' });
    flash(`Conexión con ${r.proveedor} OK (${r.modelo}).`);
    loadConfig();
  } catch (e) { flash(e.message, true); loadConfig(); }
});
$('#btn-ia-borrar').addEventListener('click', async () => {
  const gem = $('#c-ia-proveedor').value === 'gemini';
  await api('/api/config', { method: 'PUT', body: gem ? { borrarGeminiApiKey: true } : { borrarAnthropicApiKey: true } });
  flash('API key eliminada.');
  loadConfig();
});
$('#btn-recalc-todos').addEventListener('click', async () => {
  try {
    await api('/api/presupuestos', { method: 'POST' });
    const el = $('#recalc-status');
    const tick = async () => {
      const r = await api('/api/presupuestos');
      el.textContent = r.corriendo ? `Recalculando… ${r.hechos} de ${r.total}` : `Listo: ${r.hechos} licitaciones recalculadas.`;
      if (r.corriendo) setTimeout(tick, 1500);
    };
    tick();
  } catch (e) { flash(e.message, true); }
});

/* ---------- Papelera ---------- */
let papelera = [];
const MOTIVO_PAP = { vencida: ['Vencida', 'warn'], manual: ['Quitada', 'info'], filtro: ['Fuera de filtros', 'info'], eliminar: ['Eliminación pendiente', 'danger'] };
// Cuándo se elimina sola una licitación de la papelera (a los 30 días de llegar; las ★ no se eliminan solas)
const plazoPapelera = l => l.papelera_motivo === 'eliminar' ? 'se reintenta sola: Google Drive no respondió' : l.favorita ? 'con ★: no se elimina sola' : l.dias_restantes <= 0 ? 'se elimina hoy' : `se elimina en ${l.dias_restantes} día${l.dias_restantes === 1 ? '' : 's'}`;

function pintarResumenPapelera() {
  const n = papelera.length;
  const vencidas = papelera.filter(l => l.papelera_motivo === 'vencida');
  const fav = vencidas.filter(l => l.favorita).length;
  $('#papelera-count').hidden = false;
  $('#papelera-count').classList.toggle('cero', n === 0);
  $('#papelera-count').textContent = n;
  $('#pap-total').textContent = n;
  // El aviso del panel principal es para las vencidas: se eliminan solas al cumplir su plazo
  $('#aviso-papelera').hidden = vencidas.length === 0;
  $('#aviso-papelera-texto').textContent = vencidas.length === 0 ? '' :
    `🗑 ${vencidas.length === 1 ? '1 licitación vencida' : `${vencidas.length} licitaciones vencidas`} en la papelera${fav ? ` (${fav} con ★)` : ''}. Se eliminan solas a los 30 días de llegar; restaura antes las que quieras conservar.`;
}
async function loadPapeleraResumen() {
  try { papelera = await api('/api/papelera'); pintarResumenPapelera(); } catch { /* sin conexión momentánea */ }
}
const ICO_RESTAURAR = '<svg class="ico-linea" viewBox="0 0 20 20" aria-hidden="true"><path d="M4 10a6 6 0 1 0 1.8-4.3M4 3.5v3.2h3.2"/></svg>';
const ICO_BORRAR = '<svg class="ico-linea" viewBox="0 0 20 20" aria-hidden="true"><path d="M3.5 5.5h13M8 5.5V3.5h4v2M5 5.5l1 12h8l1-12M8.5 9v5.5M11.5 9v5.5"/></svg>';
async function loadPapelera() {
  papelera = await api('/api/papelera');
  pintarResumenPapelera();
  $('#pap-todas').checked = false;
  $('#pap-hint').textContent = papelera.length
    ? 'Restaurar devuelve la licitación al listado. La papelera se vacía sola: cada licitación se elimina a los 30 días de haber llegado (las ★ no). Eliminar borra la licitación, sus adjuntos en LicitAI y su carpeta de Google Drive. Mientras estén aquí, las nuevas búsquedas las omiten.'
    : '';
  $('#tabla-papelera tbody').innerHTML = papelera.map(l => {
    const [mot, motCls] = MOTIVO_PAP[l.papelera_motivo] || MOTIVO_PAP.vencida;
    return `<tr data-id="${esc(l.id)}">
    <td class="pap-check"><input type="checkbox" class="pap-sel" value="${esc(l.id)}" aria-label="Seleccionar ${esc(l.id)}"></td>
    <td class="pap-lic">${l.favorita ? '<span class="star-on" title="Favorita">★</span> ' : ''}<b>${esc(l.id)}</b> · ${esc(l.nombre)}<div class="org">${esc(l.organismo || '')}</div></td>
    <td><span class="pill ${motCls}">${mot}</span></td>
    <td>${esc(fmtFecha(l.fecha_cierre))}</td>
    <td>${l.presupuesto_valor != null ? esc(fmtMonto(l.presupuesto_valor, l.presupuesto_moneda)) : '—'}</td>
    <td>${l.documentos}</td>
    <td>${esc(fmtFecha(l.papelera_desde?.replace(' ', 'T')))}<div class="org">${plazoPapelera(l)}</div></td>
    <td class="pap-acc">
      <button type="button" class="accion" style="--c:var(--accion)" data-pap="restaurar" title="Restaurar al listado">${ICO_RESTAURAR}<span>Restaurar</span></button>
      <button type="button" class="accion" style="--c:#d64035" data-pap="eliminar" title="Eliminar definitivamente">${ICO_BORRAR}<span>Eliminar</span></button>
    </td>
  </tr>`;
  }).join('') || '<tr><td colspan="8" class="pap-vacia">🗑 La papelera está vacía.</td></tr>';
  actualizarBotonesPapelera();
}
const seleccionPapelera = () => [...document.querySelectorAll('.pap-sel:checked')].map(c => c.value);
function actualizarBotonesPapelera() {
  const sel = seleccionPapelera();
  const n = sel.length;
  $('#btn-pap-restaurar').disabled = $('#btn-pap-eliminar').disabled = n === 0;
  $('#btn-pap-restaurar').querySelector('em').textContent = n;
  $('#btn-pap-eliminar').querySelector('em').textContent = n;
  $('#btn-pap-vaciar').disabled = papelera.length === 0;
  $('#btn-pap-vaciar').querySelector('em').textContent = papelera.length;
  $('#pap-seleccion').textContent = n ? `${n} de ${papelera.length} seleccionada${n === 1 ? '' : 's'}` : '';
  document.querySelectorAll('#tabla-papelera tbody tr[data-id]').forEach(tr => tr.classList.toggle('sel', tr.querySelector('.pap-sel').checked));
  const todas = document.querySelectorAll('.pap-sel');
  $('#pap-todas').checked = todas.length > 0 && n === todas.length;
  $('#pap-todas').indeterminate = n > 0 && n < todas.length;
  // Efecto en el contador de los botones al cambiar
  document.querySelectorAll('.pap-masivas em').forEach(em => { em.classList.remove('salta'); void em.offsetWidth; em.classList.add('salta'); });
}
$('#tabla-papelera').addEventListener('change', e => {
  if (e.target.id === 'pap-todas') document.querySelectorAll('.pap-sel').forEach(c => { c.checked = e.target.checked; });
  actualizarBotonesPapelera();
});
// Clic en la fila (fuera de los botones) marca o desmarca
$('#tabla-papelera').addEventListener('click', async e => {
  const accion = e.target.closest('[data-pap]');
  const tr = e.target.closest('tr[data-id]');
  if (!tr) return;
  if (accion) return accion.dataset.pap === 'restaurar' ? restaurarPapelera([tr.dataset.id]) : eliminarPapelera([tr.dataset.id]);
  if (!e.target.closest('input, a, button')) { const c = tr.querySelector('.pap-sel'); c.checked = !c.checked; actualizarBotonesPapelera(); }
});
async function restaurarPapelera(ids) {
  const r = await api('/api/papelera/restaurar', { method: 'POST', body: { ids } });
  flash(`${r.restauradas} licitación(es) restaurada(s) al listado.`);
  await loadPapelera();
  firma = '';
}
async function eliminarPapelera(ids, todas = false) {
  const lista = todas ? papelera : papelera.filter(l => ids.includes(l.id));
  const fav = lista.filter(l => l.favorita).length;
  const conDrive = lista.filter(l => l.carpetas_drive).length;
  const ok = await confirmar({
    titulo: todas ? '¿Vaciar la papelera?' : lista.length === 1 ? `¿Eliminar definitivamente ${lista[0].id}?` : `¿Eliminar definitivamente ${lista.length} licitaciones?`,
    html: `<p>Esta acción <b>no se puede deshacer</b>.</p>
      <ul><li>Se borrarán ${lista.length} licitación(es) de la app${fav ? ` (<b>${fav} con ★</b>)` : ''}, junto con sus adjuntos guardados en LicitAI.</li>
      ${conDrive ? `<li>También se eliminarán <b>${conDrive} carpeta${conDrive === 1 ? '' : 's'} de Google Drive</b> con sus documentos; quedan en la papelera de Drive, que Google vacía a los 30 días.</li>` : ''}</ul>`,
    aceptar: todas ? `Vaciar papelera (${lista.length})` : `Eliminar definitivamente (${lista.length})`,
  });
  if (!ok) return;
  const r = await api('/api/papelera/eliminar', { method: 'POST', body: todas ? { todas: true } : { ids } });
  flash(`${r.eliminadas} licitación(es) eliminada(s) definitivamente${r.carpetasDrive ? `, con ${r.carpetasDrive} carpeta(s) de Google Drive` : ''}.`
    + (r.pendientes ? ` ${r.pendientes} quedaron con la eliminación pendiente porque Google Drive no respondió; se reintenta sola.` : '')
    + (r.sinDrive ? ` ${r.sinDrive} tenían una carpeta en el Google Drive de un usuario que lo desconectó: esa carpeta no se pudo quitar.` : ''), Boolean(r.pendientes || r.sinDrive));
  loadPapelera();
}
$('#btn-pap-restaurar').addEventListener('click', () => restaurarPapelera(seleccionPapelera()));
$('#btn-pap-eliminar').addEventListener('click', () => eliminarPapelera(seleccionPapelera()));
$('#btn-pap-vaciar').addEventListener('click', () => eliminarPapelera([], true));

/* ---------- Diccionario de presupuesto ---------- */
const ORIGEN_FRASE = { manual: ['Manual', ''], claude: ['Claude', 'info'], gemini: ['Gemini', 'info'] };

async function loadDiccionario() {
  const filas = await api('/api/diccionario');
  $('#tabla-dic tbody').innerHTML = filas.map(f => {
    const [origen, cls] = ORIGEN_FRASE[f.origen] || [f.origen, ''];
    return `<tr>
      <td>${esc(f.texto)}</td>
      <td><span class="badge ${cls}">${esc(origen)}</span></td>
      <td>${f.licitacion_id ? `<span title="${esc(f.cita || '')}">${esc(f.licitacion_id)}</span>` : '—'}</td>
      <td>${f.usos}</td>
      <td>${esc(fmtFecha(f.created_at?.replace(' ', 'T')))}</td>
      <td><button class="btn sm danger ghost" data-borrar-frase="${f.id}" data-texto="${esc(f.texto)}">Eliminar</button></td>
    </tr>`;
  }).join('') || '<tr><td colspan="6">Todavía no hay frases. Se agregan solas cuando la IA encuentra un presupuesto, o puedes agregarlas tú.</td></tr>';
}
$('#dic-form').addEventListener('submit', async e => {
  e.preventDefault();
  try {
    await api('/api/diccionario', { method: 'POST', body: { texto: $('#dic-texto').value } });
    $('#dic-texto').value = '';
    flash('Frase agregada al diccionario.');
    loadDiccionario();
  } catch (err) { flash(err.message, true); }
});
$('#tabla-dic').addEventListener('click', async e => {
  const b = e.target.closest('[data-borrar-frase]');
  if (!b || !confirm(`¿Eliminar «${b.dataset.texto}» del diccionario? La IA no la volverá a agregar.`)) return;
  await api(`/api/diccionario/${b.dataset.borrarFrase}`, { method: 'DELETE' });
  flash('Frase eliminada.');
  loadDiccionario();
});

/* ---------- Historial de ejecuciones ---------- */
function duracion(inicio, fin) {
  if (!fin) return '—';
  const seg = Math.round((new Date(fin.replace(' ', 'T')) - new Date(inicio.replace(' ', 'T'))) / 1000);
  if (!(seg >= 0)) return '—';
  return seg < 60 ? `${seg} s` : seg < 3600 ? `${Math.floor(seg / 60)} min ${seg % 60} s` : `${Math.floor(seg / 3600)} h ${Math.floor(seg % 3600 / 60)} min`;
}

// Quita los códigos de color de terminal que traen algunos mensajes de error de Playwright
const sinAnsi = s => String(s ?? '').replace(/\u001b\[[0-9;]*m/g, '');
const recortar = (s, n) => s.length > n ? s.slice(0, n) + '…' : s;

const ESTADO_EJEC = {
  ok: ['ok', 'Completada', '<path d="m5 10.5 3.2 3.2L15 7"/>'],
  error: ['danger', 'Error', '<path d="M10 6v5M10 14h.01"/>'],
  detenida: ['warn', 'Detenida', '<rect x="6.5" y="6.5" width="7" height="7" rx="1"/>'],
  interrumpida: ['warn', 'Interrumpida', '<path d="M7 6v8M13 6v8"/>'],
  corriendo: ['info', 'En curso', '<path d="M7.5 5.5v9l7-4.5z"/>'],
};
async function loadEjecuciones() {
  const rows = await api('/api/ejecuciones');
  const chip = (n, txt, cls = '') => `<span class="res-chip ${cls}"><b>${n ?? 0}</b> ${txt}</span>`;
  $('#tabla-ejecuciones tbody').innerHTML = rows.map(r => {
    const [cls, txt, ico] = ESTADO_EJEC[r.estado] || ['', r.estado, ''];
    const res = r.resumen ? (r.resumen.error
      ? `<span class="res-err" title="${esc(sinAnsi(r.resumen.error))}">${esc(recortar(sinAnsi(r.resumen.error).split('\n')[0], 110))}</span>`
      : [chip(r.resumen.encontradas, 'encontradas'), chip(r.resumen.fichas ?? r.resumen.procesadas, 'fichas'), chip(r.resumen.documentos, 'docs'),
         r.resumen.errores ? chip(r.resumen.errores, 'errores', 'mal') : '',
         r.resumen.pendientes ? chip(r.resumen.pendientes, 'adjuntos pendientes', 'aviso') : r.resumen.bloqueado ? '<span class="res-chip mal">bloqueado (403)</span>' : ''].join(''))
      : '<span class="muted">—</span>';
    return `<tr>
      <td class="h-num">${r.id}</td>
      <td><b>${esc(fmtFecha(r.inicio?.replace(' ', 'T')))}</b></td>
      <td>${r.estado === 'corriendo' ? 'en curso' : duracion(r.inicio, r.fin)}</td>
      <td><span class="badge est ${cls}"><svg viewBox="0 0 20 20" aria-hidden="true">${ico}</svg>${esc(txt)}</span></td>
      <td class="h-res"><div class="res-wrap">${res}</div></td>
      <td>${r.estado === 'corriendo' ? '' : `<button class="accion" style="--c:#475569" data-log="${r.id}"><svg class="ico-linea" viewBox="0 0 20 20" aria-hidden="true"><path d="M4 5h12M4 10h12M4 15h8"/></svg><span>Ver log</span></button>`}</td>
    </tr>`;
  }).join('') || '<tr><td colspan="6" class="muted">Sin ejecuciones todavía.</td></tr>';
  ultimaEjecucion = rows.find(r => r.estado !== 'corriendo') || null;
  renderRunStats({ corriendo, resumen: null });
  const oks = rows.filter(r => r.estado === 'ok').length;
  $('#hist-resumen').textContent = rows.length ? `${rows.length} ejecuciones · ${oks} completadas` : '';
}
// "Ver log" despliega el log de esa ejecución en una fila bajo ella; un segundo clic lo oculta.
$('#tabla-ejecuciones').addEventListener('click', async e => {
  const b = e.target.closest('[data-log]');
  if (!b) return;
  const fila = b.closest('tr');
  const abierta = fila.nextElementSibling?.classList.contains('log-row') ? fila.nextElementSibling : null;
  const etiqueta = b.querySelector('span') || b;
  if (abierta) { etiqueta.textContent = 'Ver log'; b.classList.remove('activo'); await plegar(abierta.querySelector('.livelog'), false, 200); abierta.remove(); return; }
  const texto = await api(`/api/ejecuciones/${b.dataset.log}/log`);
  fila.insertAdjacentHTML('afterend', `<tr class="log-row"><td colspan="6"><pre class="livelog">${esc(sinAnsi(texto) || 'Sin log.')}</pre></td></tr>`);
  etiqueta.textContent = 'Ocultar log'; b.classList.add('activo');
  plegar(fila.nextElementSibling.querySelector('.livelog'), true);
});

// <details> con despliegue animado (p. ej. "Otros montos encontrados")
document.addEventListener('click', async e => {
  const sum = e.target.closest('details > summary');
  if (!sum || sinMovimiento.matches) return;
  const det = sum.parentElement;
  const cuerpo = [...det.children].filter(c => c !== sum);
  if (!cuerpo.length) return;
  e.preventDefault();
  if (det.open) {
    await Promise.all(cuerpo.map(c => plegar(c, false, 180)));
    det.open = false;
  } else {
    det.open = true;
    cuerpo.forEach(c => plegar(c, true, 220));
  }
});

/* ---------- Paneles del Buscador: mover (arrastrar), ancho completo/medio y alto ajustable ---------- */
const LAYOUT_KEY = 'layoutBuscador';
function guardarLayout() {
  const panels = [...document.querySelectorAll('#bus-layout > .bus-panel')];
  const datos = panels.map(p => ({ id: p.dataset.panel, ancho: p.classList.contains('ancho'), alto: p.style.height || '' }));
  try { localStorage.setItem(LAYOUT_KEY, JSON.stringify(datos)); } catch {}
}
function aplicarLayout() {
  let datos;
  try { datos = JSON.parse(localStorage.getItem(LAYOUT_KEY) || 'null'); } catch {}
  const cont = $('#bus-layout');
  if (!Array.isArray(datos)) return;
  for (const d of datos) {
    const p = cont.querySelector(`[data-panel="${d.id}"]`);
    if (!p) continue;
    cont.appendChild(p);
    p.classList.toggle('ancho', Boolean(d.ancho));
    p.style.height = d.alto || '';
  }
}
// Anima los paneles que cambian de lugar (FLIP)
function conAnimacion(cambio) {
  const panels = [...document.querySelectorAll('#bus-layout > .bus-panel:not(.arrastrando)')];
  const antes = new Map(panels.map(p => [p, p.getBoundingClientRect()]));
  cambio();
  if (sinMovimiento.matches) return;
  for (const p of panels) {
    const a = antes.get(p), d = p.getBoundingClientRect();
    const dx = a.left - d.left, dy = a.top - d.top;
    if (dx || dy) p.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'none' }], { duration: 220, easing: 'cubic-bezier(.2, .7, .2, 1)' });
  }
}
function iniciarPaneles() {
  const cont = $('#bus-layout');
  aplicarLayout();
  // Agregar el tirador de alto a cada panel
  cont.querySelectorAll('.bus-panel').forEach(p => p.insertAdjacentHTML('beforeend', '<span class="pt-resize" title="Arrastra para cambiar el alto" aria-hidden="true"></span>'));

  cont.addEventListener('click', e => {
    const b = e.target.closest('.pt-ancho');
    if (!b) return;
    const p = b.closest('.bus-panel');
    conAnimacion(() => p.classList.toggle('ancho'));
    guardarLayout();
  });
  // Doble clic en el tirador de alto: vuelve al alto automático
  cont.addEventListener('dblclick', e => {
    const r = e.target.closest('.pt-resize');
    if (r) { r.closest('.bus-panel').style.height = ''; guardarLayout(); }
  });

  cont.addEventListener('pointerdown', e => {
    const grip = e.target.closest('.pt-grip');
    const rs = e.target.closest('.pt-resize');
    if (rs) return redimensionar(e, rs.closest('.bus-panel'));
    if (!grip || e.button !== 0) return;
    e.preventDefault();
    const panel = grip.closest('.bus-panel');
    const r = panel.getBoundingClientRect();
    // Mientras se arrastra, el panel se reduce a una tarjeta manejable que sigue al puntero
    const w = Math.min(r.width, 560), h = Math.min(r.height, 380);
    const dx = (e.clientX - r.left) * w / r.width, dy = Math.min(e.clientY - r.top, h - 24);
    const hueco = document.createElement('div');
    hueco.className = 'bus-hueco' + (panel.classList.contains('ancho') ? ' ancho' : '');
    hueco.style.height = `${r.height}px`;
    panel.after(hueco);
    const altoPrevio = panel.style.height;   // alto elegido por el usuario (o automático)
    Object.assign(panel.style, { width: `${w}px`, height: `${h}px`, left: `${e.clientX - dx}px`, top: `${e.clientY - dy}px` });
    panel.classList.add('arrastrando');
    document.body.classList.add('moviendo-panel');
    const mover = ev => {
      panel.style.left = `${ev.clientX - dx}px`;
      panel.style.top = `${ev.clientY - dy}px`;
      // Panel bajo el puntero: el hueco se mueve antes o después de él
      const otro = [...cont.querySelectorAll('.bus-panel:not(.arrastrando)')].find(p => {
        const b = p.getBoundingClientRect();
        return ev.clientX >= b.left && ev.clientX <= b.right && ev.clientY >= b.top && ev.clientY <= b.bottom;
      });
      if (!otro) return;
      const b = otro.getBoundingClientRect();
      const antes = otro.classList.contains('ancho') || hueco.classList.contains('ancho')
        ? ev.clientY < b.top + b.height / 2 : ev.clientX < b.left + b.width / 2;
      const destino = antes ? otro : otro.nextSibling;
      if (destino !== hueco && destino !== hueco.nextSibling) conAnimacion(() => cont.insertBefore(hueco, destino));
      // Desplaza la página si el panel se acerca a los bordes de la ventana
      if (ev.clientY < 80) scrollBy(0, -12); else if (ev.clientY > innerHeight - 60) scrollBy(0, 12);
    };
    const soltar = () => {
      removeEventListener('pointermove', mover);
      removeEventListener('pointerup', soltar);
      const destino = hueco.getBoundingClientRect();
      const fin = () => {
        panel.classList.remove('arrastrando');
        document.body.classList.remove('moviendo-panel');
        Object.assign(panel.style, { width: '', left: '', top: '', height: altoPrevio });
        hueco.replaceWith(panel);
        guardarLayout();
      };
      if (sinMovimiento.matches) return fin();
      panel.style.transition = 'left .2s ease, top .2s ease, width .2s ease, height .2s ease, transform .2s ease';
      Object.assign(panel.style, { left: `${destino.left}px`, top: `${destino.top}px`, width: `${destino.width}px`, height: `${Math.min(destino.height, innerHeight)}px` });
      setTimeout(() => { panel.style.transition = ''; fin(); }, 200);
    };
    addEventListener('pointermove', mover);
    addEventListener('pointerup', soltar);
  });
}
function redimensionar(e, panel) {
  e.preventDefault();
  const y0 = e.clientY, h0 = panel.getBoundingClientRect().height;
  panel.classList.add('redimensionando');
  const mover = ev => { panel.style.height = `${Math.max(180, h0 + ev.clientY - y0)}px`; };
  const soltar = () => {
    removeEventListener('pointermove', mover); removeEventListener('pointerup', soltar);
    panel.classList.remove('redimensionando');
    guardarLayout();
  };
  addEventListener('pointermove', mover);
  addEventListener('pointerup', soltar);
}

// El robot del panel de ejecución es el mismo dibujo del encabezado, más grande
(() => {
  const bot = $('#run-bot').cloneNode(true);
  bot.removeAttribute('id');
  bot.classList.add('bot-grande');
  $('#run-ico').appendChild(bot);
})();
iniciarPaneles();

/* ---------- Menú de usuario ---------- */
function cerrarMenuUsuario() {
  const m = document.getElementById('usr-menu');
  if (!m || m.hidden) return;
  m.hidden = true;
  $('#usr-btn').setAttribute('aria-expanded', 'false');
}
$('#usr-btn').addEventListener('click', e => {
  e.stopPropagation();
  const m = $('#usr-menu');
  m.hidden = !m.hidden;
  $('#usr-btn').setAttribute('aria-expanded', String(!m.hidden));
});
document.addEventListener('click', e => { if (!e.target.closest('.usr')) cerrarMenuUsuario(); });
document.addEventListener('keydown', e => { if (e.key === 'Escape') cerrarMenuUsuario(); });
$('#usr-salir').addEventListener('click', async () => {
  await fetch('/api/auth/logout', { method: 'POST' });
  location.href = '/login';
});
$('#usr-clave').addEventListener('click', () => {
  cerrarMenuUsuario();
  $('#f-clave').reset(); $('#c-error').hidden = true;
  $('#dlg-clave').showModal();
});
$('#c-cancelar').addEventListener('click', () => $('#dlg-clave').close());
$('#f-clave').addEventListener('submit', async e => {
  e.preventDefault();
  const err = m => { $('#c-error').textContent = m; $('#c-error').hidden = !m; };
  if ($('#c-nueva').value !== $('#c-nueva2').value) return err('Las contraseñas nuevas no coinciden.');
  try {
    await api('/api/auth/clave', { method: 'POST', body: { actual: $('#c-actual').value, nueva: $('#c-nueva').value } });
    $('#c-cancelar').hidden = false; $('#c-obligatoria').hidden = true;
    $('#dlg-clave').close();
    flash('Contraseña actualizada.');
  } catch (ex) { err(ex.message); }
});
/* ---------- Administración de usuarios ---------- */
let usuariosData = { usuarios: [], roles: {}, yo: null };
let usuarioEditando = null;
const iniciales = t => String(t || '?').split(/\s+/).map(p => p[0]).join('').slice(0, 2).toUpperCase();
const ICO_EDITAR = '<svg class="ico-linea" viewBox="0 0 20 20" aria-hidden="true"><path d="M4 13.5V16h2.5l8-8L12 5.5zM12 5.5l2.5 2.5"/></svg>';
const ICO_CORREO = '<svg class="ico-linea" viewBox="0 0 20 20" aria-hidden="true"><rect x="2.5" y="4.5" width="15" height="11" rx="2"/><path d="m3 5.5 7 5.5 7-5.5"/></svg>';
const ICO_LLAVE = '<svg class="ico-linea" viewBox="0 0 20 20" aria-hidden="true"><circle cx="7" cy="11" r="3.5"/><path d="M9.5 8.5 16 2M13.5 4.5l2 2"/></svg>';

async function loadUsuarios() {
  if (!document.body.classList.contains('es-admin')) return;
  usuariosData = await api('/api/usuarios');
  const { usuarios, roles, yo, correoActivo } = usuariosData;
  const activos = usuarios.filter(u => u.activo).length;
  const plan = planData?.plan;
  $('#usr-resumen').textContent = `${usuarios.length} usuario${usuarios.length === 1 ? '' : 's'} · ${activos} activo${activos === 1 ? '' : 's'}`
    + (plan ? ` · plan ${plan.nombre}: ${plan.usuarios == null ? 'usuarios ilimitados' : `hasta ${plan.usuarios}`}` : '');
  $('#tabla-usuarios tbody').innerHTML = usuarios.map(u => `<tr data-id="${u.id}" class="${u.activo ? '' : 'inactivo'}">
    <td><div class="usr-celda"><span class="usr-avatar ${u.rol === 'admin' ? '' : 'normal'}">${esc(iniciales(u.nombre || u.usuario))}</span>
      <div><b>${esc(u.nombre || u.usuario)}${u.id === yo ? ' <span class="pill info">Tú</span>' : ''}</b>
      <small>${esc(u.usuario)}${u.email && u.email !== u.usuario ? ` · ${esc(u.email)}` : ''}</small></div></div></td>
    <td><span class="pill ${u.rol === 'admin' ? 'warn' : ''}">${esc(roles[u.rol] || u.rol)}</span></td>
    <td>${u.activo ? '<span class="pill ok">Activo</span>' : '<span class="pill danger">Desactivado</span>'}${u.debe_cambiar ? ' <span class="pill" title="Debe cambiar su contraseña temporal">Clave temporal</span>'
      : !u.ultimo_acceso && u.id !== yo ? ' <span class="pill info" title="Aún no ingresa por primera vez">Invitado</span>' : ''}</td>
    <td>${u.ultimo_acceso ? esc(fmtFecha(u.ultimo_acceso.replace(' ', 'T'))) : '<span class="muted">Nunca</span>'}</td>
    <td class="pap-acc">
      <button type="button" class="accion" style="--c:#2563eb" data-usr="editar" title="Editar">${ICO_EDITAR}<span>Editar</span></button>
      ${correoActivo && u.email && !u.ultimo_acceso && u.id !== yo ? `<button type="button" class="accion" style="--c:var(--accion)" data-usr="invitar" title="Reenviar invitación a ${esc(u.email)}">${ICO_CORREO}<span>Reenviar</span></button>` : ''}
      <button type="button" class="accion" style="--c:#7c3aed" data-usr="clave" title="Restablecer contraseña">${ICO_LLAVE}<span>Clave</span></button>
      ${u.id === yo ? '' : `<button type="button" class="accion" style="--c:${u.activo ? '#d97706' : 'var(--accion)'}" data-usr="activo"><span>${u.activo ? 'Desactivar' : 'Activar'}</span></button>
      <button type="button" class="accion" style="--c:#d64035" data-usr="eliminar" title="Eliminar">${ICO_BORRAR}</button>`}
    </td></tr>`).join('');
}
function abrirDialogoUsuario(u = null) {
  usuarioEditando = u;
  $('#f-usuario').reset();
  $('#u-error').hidden = true;
  $('#u-titulo').textContent = u ? `Editar ${u.nombre || u.usuario}` : 'Nuevo usuario';
  $('#u-guardar span').textContent = u ? 'Guardar cambios' : 'Crear usuario';
  $('#u-usuario').disabled = Boolean(u);
  $('#u-nota').hidden = Boolean(u);
  notaNuevoUsuario();
  if (u) { $('#u-nombre').value = u.nombre || ''; $('#u-usuario').value = u.usuario; $('#u-email').value = u.email || ''; $('#u-rol').value = u.rol; }
  $('#dlg-usuario').showModal();
}
function mostrarTemporal(titulo, msg, clave) {
  $('#t-titulo').textContent = titulo;
  $('#t-msg').innerHTML = msg;
  $('#t-clave').textContent = clave;
  $('#t-copiar span').textContent = 'Copiar';
  $('#dlg-temporal').showModal();
}
$('#t-copiar').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText($('#t-clave').textContent); $('#t-copiar span').textContent = '¡Copiada!'; } catch {}
});
// Al crear: con correo (y envío configurado) se invita por correo; sin correo, contraseña temporal
function notaNuevoUsuario() {
  const invita = usuariosData.correoActivo && $('#u-email').value.trim();
  $('#u-nota').textContent = invita
    ? 'Le enviaremos una invitación por correo para que cree su propia contraseña.'
    : usuariosData.correoActivo
      ? 'Con correo, le llega una invitación para crear su contraseña. Sin correo, se genera una contraseña temporal para entregarle.'
      : 'Se generará una contraseña temporal que el usuario deberá cambiar al ingresar.';
  $('#u-guardar span').textContent = usuarioEditando ? 'Guardar cambios' : invita ? 'Crear e invitar' : 'Crear usuario';
}
$('#u-email').addEventListener('input', () => { if (!usuarioEditando) notaNuevoUsuario(); });
$('#btn-usr-nuevo').addEventListener('click', () => abrirDialogoUsuario());
$('#u-cancelar').addEventListener('click', () => $('#dlg-usuario').close());
$('#f-usuario').addEventListener('submit', async e => {
  e.preventDefault();
  const datos = { nombre: $('#u-nombre').value, email: $('#u-email').value, rol: $('#u-rol').value };
  try {
    if (usuarioEditando) {
      await api(`/api/usuarios/${usuarioEditando.id}`, { method: 'PATCH', body: datos });
      $('#dlg-usuario').close();
      flash('Usuario actualizado.');
    } else {
      const r = await api('/api/usuarios', { method: 'POST', body: { ...datos, usuario: $('#u-usuario').value } });
      $('#dlg-usuario').close();
      if (r.invitado) flash(`Usuario creado. Enviamos la invitación a ${r.invitado}.`);
      else mostrarTemporal('Usuario creado', `${r.avisoCorreo ? `<b>${esc(r.avisoCorreo)}</b> ` : ''}Entrega a <b>${esc(datos.nombre)}</b> (usuario <b>${esc($('#u-usuario').value)}</b>) esta contraseña temporal:`, r.claveTemporal);
    }
    loadUsuarios(); loadPlan();
  } catch (err) { $('#u-error').textContent = err.message; $('#u-error').hidden = false; }
});
$('#tabla-usuarios').addEventListener('click', async e => {
  const b = e.target.closest('[data-usr]');
  if (!b) return;
  const u = usuariosData.usuarios.find(x => x.id === Number(b.closest('tr').dataset.id));
  const nombre = esc(u.nombre || u.usuario);
  try {
    if (b.dataset.usr === 'editar') return abrirDialogoUsuario(u);
    if (b.dataset.usr === 'invitar') {
      const r = await api(`/api/usuarios/${u.id}/invitar`, { method: 'POST' });
      return flash(`Invitación reenviada a ${r.enviado}.`);
    }
    if (b.dataset.usr === 'clave') {
      const porCorreo = usuariosData.correoActivo && u.email;
      const ok = await confirmar({ titulo: `¿Restablecer la contraseña de ${u.nombre || u.usuario}?`, tipo: 'aviso',
        aceptar: porCorreo ? 'Enviar enlace por correo' : 'Restablecer', alternativa: porCorreo ? 'Contraseña temporal' : null,
        html: porCorreo
          ? `<ul><li><b>Enlace por correo</b>: le llega a <b>${esc(u.email)}</b> para que elija una nueva (vence en 24 horas).</li><li><b>Contraseña temporal</b>: se la entregas tú; se cierran sus sesiones y deberá cambiarla al ingresar.</li></ul>`
          : '<ul><li>Se generará una contraseña temporal y se cerrarán sus sesiones abiertas.</li><li>Al ingresar deberá cambiarla.</li></ul>' });
      if (!ok) return;
      const r = await api(`/api/usuarios/${u.id}/restablecer`, { method: 'POST', body: { porCorreo: ok === true && porCorreo } });
      if (r.enviado) return flash(`Enviamos el enlace para restablecer la contraseña a ${r.enviado}.`);
      mostrarTemporal('Contraseña restablecida', `Nueva contraseña temporal para <b>${nombre}</b>:`, r.claveTemporal);
    } else if (b.dataset.usr === 'activo') {
      if (u.activo) {
        const ok = await confirmar({ titulo: `¿Desactivar a ${u.nombre || u.usuario}?`, tipo: 'aviso', aceptar: 'Desactivar',
          html: '<ul><li>No podrá ingresar y se cerrarán sus sesiones abiertas.</li><li>Puedes volver a activarlo cuando quieras.</li></ul>' });
        if (!ok) return;
      }
      await api(`/api/usuarios/${u.id}`, { method: 'PATCH', body: { activo: !u.activo } });
      flash(u.activo ? 'Usuario desactivado.' : 'Usuario activado.');
    } else if (b.dataset.usr === 'eliminar') {
      const ok = await confirmar({ titulo: `¿Eliminar a ${u.nombre || u.usuario}?`, aceptar: 'Eliminar usuario',
        html: '<p>Esta acción <b>no se puede deshacer</b>. Si solo quieres impedir su acceso, usa <b>Desactivar</b>.</p>' });
      if (!ok) return;
      await api(`/api/usuarios/${u.id}`, { method: 'DELETE' });
      flash('Usuario eliminado.');
    }
    loadUsuarios(); loadPlan();
  } catch (err) { flash(err.message, true); }
});

/* ---------- Datos de la empresa (administrador) ---------- */
async function loadEmpresaPropia() {
  if (!document.body.classList.contains('es-admin')) return;
  const e = await api('/api/empresa');
  $('#emp-nombre').value = e.nombre || ''; $('#emp-rut').value = e.rut || ''; $('#emp-email').value = e.email || '';
}
$('#btn-save-empresa').addEventListener('click', async () => {
  try {
    await api('/api/empresa', { method: 'PATCH', body: { nombre: $('#emp-nombre').value, rut: $('#emp-rut').value, email: $('#emp-email').value } });
    $('#usr-org').textContent = $('#emp-nombre').value.trim();
    flash('Datos de la empresa guardados.');
    loadEmpresaPropia();
  } catch (err) { flash(err.message, true); }
});

/* ---------- Correo y registro (propietario) ---------- */
async function loadCorreos() {
  const filas = await api('/api/correo/ultimos').catch(() => []);
  const cls = { enviado: 'ok', registrado: 'info', error: 'danger', enviando: 'warn' };
  $('#tabla-correos tbody').innerHTML = filas.map(c => `<tr><td>${esc(fmtFecha(c.creado.replace(' ', 'T')))}</td><td>${esc(c.para)}</td>
    <td>${esc(c.asunto)}</td><td><span class="pill ${cls[c.estado] || ''}" title="${esc(c.error || '')}">${esc(c.estado)}</span></td></tr>`).join('')
    || '<tr><td colspan="4" class="muted">Todavía no se ha enviado ningún correo.</td></tr>';
}
// Solo los campos del proveedor elegido
function camposProveedorCorreo() {
  const p = $('#m-proveedor').value;
  document.querySelectorAll('#panel-correo .prov-cloudflare').forEach(e => { e.hidden = p !== 'cloudflare'; });
  document.querySelectorAll('#panel-correo .prov-microsoft').forEach(e => { e.hidden = p !== 'microsoft'; });
}
$('#m-proveedor').addEventListener('change', camposProveedorCorreo);
$('#btn-save-correo').addEventListener('click', async () => {
  try {
    await api('/api/config', { method: 'PUT', body: {
      correoProveedor: $('#m-proveedor').value, correoRemitente: $('#m-remitente').value, cfAccountId: $('#m-account').value,
      cfApiToken: $('#m-token').value || undefined,
      msTenantId: $('#m-ms-tenant').value, msClientId: $('#m-ms-client').value, msClientSecret: $('#m-ms-secret').value || undefined, appUrl: $('#m-appurl').value, registroAbierto: $('#m-registro').checked,
      turnstileSiteKey: $('#m-ts-site').value, turnstileSecret: $('#m-ts-secret').value || undefined,
    } });
    flash('Configuración de correo y registro guardada.');
    loadConfig();
  } catch (e) { flash(e.message, true); }
});
$('#btn-correo-prueba').addEventListener('click', async () => {
  try {
    const r = await api('/api/correo/prueba', { method: 'POST', body: {} });
    flash(r.proveedor !== 'registro' ? `Correo de prueba enviado a ${r.para}.` : 'Sin proveedor activo: el correo quedó solo en el registro interno.', r.proveedor === 'registro');
  } catch (e) { flash(e.message, true); }
  loadCorreos();
});

/* ---------- Aviso del plan (prueba gratis / vencida) ---------- */
async function avisoPlan() {
  const el = $('#aviso-plan');
  try {
    const { plan, uso } = await api('/api/plan');
    const admin = document.body.classList.contains('es-admin');
    const botonPlanes = admin ? '<a class="accion solido" style="--c:var(--primary)" href="#config"><span>Ver planes</span></a>' : '';
    if (plan.estado === 'prueba' && plan.vence) {
      const hoy = new Date().toLocaleDateString('en-CA');
      const dias = Math.max(0, Math.round((new Date(`${plan.vence.slice(0, 10)}T00:00:00`) - new Date(`${hoy}T00:00:00`)) / 86400000));
      el.className = 'aviso-plan';
      el.innerHTML = `<span>🎁 Prueba gratis del plan <b>${esc(plan.nombre)}</b>: ${dias === 0 ? 'termina <b>hoy</b>' : `quedan <b>${dias} día${dias === 1 ? '' : 's'}</b>`}.</span>${botonPlanes}`;
      el.hidden = false;
    } else if (['vencida', 'cancelada'].includes(plan.estado)) {
      el.className = 'aviso-plan vencida';
      el.innerHTML = `<span>⏸ ${plan.estado === 'vencida' ? 'Tu prueba o suscripción terminó' : 'La suscripción está cancelada'}: el bot está pausado. Tus datos se conservan.</span>${botonPlanes}`;
      el.hidden = false;
    } else {
      const topes = [[uso.minutos, plan.minutos, 'minutos de bot'], [uso.ia, plan.iaMes, 'consultas de IA'], [uso.discoGb, plan.discoGb, 'GB de adjuntos']]
        .filter(([u, tope]) => tope != null && u >= tope * .8);
      const agotado = topes.some(([u, tope]) => u >= tope);
      el.className = `aviso-plan${agotado ? ' vencida' : ''}`;
      el.innerHTML = `<span>${agotado ? '⏸ Llegaste al tope' : '⚠ Te acercas al tope'} de tu plan ${esc(plan.nombre)}: ${topes.map(([u, tope, txt]) => `${u} de ${tope} ${txt}`).join(' · ')}.</span>${botonPlanes}`;
      el.hidden = !topes.length;
    }
  } catch { el.hidden = true; }
}

/* ---------- Panel del propietario: empresas clientes ---------- */
let miOrg = null;
const esPropietario = () => document.body.classList.contains('es-propietario');
let empresasData = null;
let empresaEditando = null;
async function loadEmpresas() {
  if (!esPropietario()) return;
  loadConsumo();
  empresasData = await api('/api/empresas');
  const { empresas, planes, estados } = empresasData;
  const activas = empresas.filter(e => ['activa', 'prueba'].includes(e.plan_estado));
  const ingreso = empresas.filter(e => e.plan_estado === 'activa' && e.id !== miOrg).reduce((n, e) => n + (planes[e.plan]?.precio || 0), 0);
  $('#emp-resumen').textContent = `${empresas.length} empresa${empresas.length === 1 ? '' : 's'} · ${activas.length} con acceso`;
  const kpi = (n, t) => `<div class="rs"><b>${n}</b><span>${t}</span></div>`;
  $('#emp-kpis').innerHTML = [
    kpi(empresas.filter(e => e.plan_estado === 'activa').length, 'activas (pagando)'),
    kpi(empresas.filter(e => e.plan_estado === 'prueba').length, 'en prueba'),
    kpi(empresas.filter(e => ['vencida', 'suspendida', 'cancelada'].includes(e.plan_estado)).length, 'sin acceso / vencidas'),
    kpi(fmtCLP(ingreso), 'ingreso mensual estimado'),
    kpi(empresas.reduce((n, e) => n + e.ia24h, 0), 'consultas IA (24 h)'),
  ].join('');
  const clsEstado = { activa: 'ok', prueba: 'info', vencida: 'warn', cancelada: 'danger', suspendida: 'danger' };
  $('#tabla-empresas tbody').innerHTML = empresas.map(e => `<tr data-id="${e.id}">
    <td><div class="usr-celda"><span class="usr-avatar ${e.id === miOrg ? '' : 'normal'}">${esc(iniciales(e.nombre))}</span>
      <div><b>${esc(e.nombre)}${e.id === miOrg ? ' <span class="pill info">Tu empresa</span>' : ''}</b><small>${esc([e.rut, e.email].filter(Boolean).join(' · ') || `#${e.id}`)}</small></div></div></td>
    <td><span class="pill">${esc(planes[e.plan]?.nombre || e.plan)}</span></td>
    <td><span class="pill ${clsEstado[e.plan_estado] || ''}">${esc(estados[e.plan_estado] || e.plan_estado)}</span></td>
    <td>${e.plan_vence ? esc(fmtFecha(e.plan_vence)) : '<span class="muted">—</span>'}</td>
    <td>${e.usuarios}${planes[e.plan]?.usuarios != null ? `<span class="muted"> / ${planes[e.plan].usuarios}</span>` : ''}</td>
    <td>${e.licitaciones}</td>
    <td>${e.ia24h}</td>
    <td>${e.ultimo_acceso ? esc(fmtFecha(e.ultimo_acceso.replace(' ', 'T'))) : '<span class="muted">Nunca</span>'}</td>
    <td class="pap-acc">
      <button type="button" class="accion" style="--c:#2563eb" data-emp="editar">${ICO_EDITAR}<span>Editar</span></button>
      ${e.id === miOrg ? '' : e.plan_estado === 'suspendida'
        ? '<button type="button" class="accion" style="--c:var(--accion)" data-emp="reactivar"><span>Reactivar</span></button>'
        : '<button type="button" class="accion" style="--c:#d97706" data-emp="suspender"><span>Suspender</span></button>'}
    </td></tr>`).join('');
}
function abrirDialogoEmpresa(e = null) {
  empresaEditando = e;
  const { planes, estados } = empresasData;
  $('#f-empresa').reset();
  $('#e-error').hidden = true;
  $('#e-plan').innerHTML = Object.entries(planes).map(([id, p]) => `<option value="${id}">${esc(p.nombre)}${p.precio ? ` · ${fmtCLP(p.precio)}/mes` : ''}</option>`).join('');
  $('#e-estado').innerHTML = Object.entries(estados).map(([id, t]) => `<option value="${id}">${esc(t)}</option>`).join('');
  $('#e-titulo').textContent = e ? `Editar ${e.nombre}` : 'Nueva empresa';
  $('#e-guardar span').textContent = e ? 'Guardar cambios' : 'Crear empresa';
  $('#e-admin').hidden = Boolean(e);
  $('#e-adm-usuario').required = !e;
  if (e) {
    $('#e-nombre').value = e.nombre; $('#e-rut').value = e.rut || ''; $('#e-email').value = e.email || '';
    $('#e-plan').value = e.plan; $('#e-estado').value = e.plan_estado; $('#e-vence').value = (e.plan_vence || '').slice(0, 10);
  } else {
    $('#e-plan').value = 'pro'; $('#e-estado').value = 'prueba';
    const d = new Date(Date.now() + 14 * 86400000);
    $('#e-vence').value = d.toLocaleDateString('en-CA');   // prueba de 14 días (fecha local)
  }
  $('#dlg-empresa').showModal();
}
$('#btn-emp-nueva').addEventListener('click', () => abrirDialogoEmpresa());
$('#e-cancelar').addEventListener('click', () => $('#dlg-empresa').close());
$('#f-empresa').addEventListener('submit', async ev => {
  ev.preventDefault();
  const datos = { nombre: $('#e-nombre').value, rut: $('#e-rut').value, email: $('#e-email').value,
    plan: $('#e-plan').value, estado: $('#e-estado').value, vence: $('#e-vence').value };
  try {
    if (empresaEditando) {
      await api(`/api/empresas/${empresaEditando.id}`, { method: 'PATCH', body: datos });
      $('#dlg-empresa').close();
      flash('Empresa actualizada.');
    } else {
      const r = await api('/api/empresas', { method: 'POST', body: { ...datos, adminNombre: $('#e-adm-nombre').value, adminUsuario: $('#e-adm-usuario').value, adminEmail: $('#e-adm-email').value } });
      $('#dlg-empresa').close();
      mostrarTemporal('Empresa creada', `Entrega al administrador de <b>${esc(datos.nombre)}</b> (usuario <b>${esc($('#e-adm-usuario').value)}</b>) esta contraseña temporal:`, r.claveTemporal);
    }
    loadEmpresas();
  } catch (err) { $('#e-error').textContent = err.message; $('#e-error').hidden = false; }
});
/* ---------- Consumo y ganancia por empresa ---------- */
let consumoData = null;
let empresaGastos = null;
const pesos = n => `${n < 0 ? '-' : ''}$${Math.abs(Number(n)).toLocaleString('es-CL')}`;
async function loadConsumo() {
  if (!$('#con-periodo').value) $('#con-periodo').value = new Date().toLocaleDateString('en-CA').slice(0, 7);
  consumoData = await api(`/api/empresas/consumo?periodo=${$('#con-periodo').value}`);
  const { costos: c, horas, vpsTotal, vpsSinAsignar, empresas, totales: t } = consumoData;
  $('#con-resumen').textContent = `VPS estimado para el mes completo (${horas} h encendido), repartido por minutos de bot. El ingreso usa el precio y estado actuales de cada empresa.`
    + (c.iaEntrada || c.iaSalida ? '' : ' Falta ingresar el precio de la IA.');
  const kpi = (n, txt, cls = '') => `<div class="rs ${cls}"><b>${n}</b><span>${txt}</span></div>`;
  $('#con-kpis').innerHTML = [
    kpi(pesos(t.ingreso), 'ingresos'),
    kpi(pesos(vpsTotal), vpsSinAsignar ? 'VPS (sin ejecuciones)' : 'VPS'),
    kpi(pesos(t.ia), 'IA'),
    kpi(pesos(t.comision + t.otros), 'comisiones y otros'),
    kpi(pesos(t.ganancia), 'ganancia', t.ganancia < 0 ? 'mal' : ''),
  ].join('');
  $('#tabla-consumo tbody').innerHTML = empresas.map(e => `<tr data-id="${e.id}">
    <td><b>${esc(e.nombre)}</b></td><td>${pesos(e.ingreso)}</td><td>${e.minutos}<small class="muted"> / ${e.topeMinutos ?? '∞'}</small></td><td>${pesos(e.vps)}</td>
    <td>${pesos(e.ia)}<small class="muted"> · ${e.consultas} / ${e.topeIa ?? '∞'}</small></td><td>${pesos(e.comision)}</td><td>${pesos(e.otros)}</td>
    <td class="${e.ganancia < 0 ? 'perdida' : ''}"><b>${pesos(e.ganancia)}</b></td>
    <td class="pap-acc"><button type="button" class="accion" style="--c:#2563eb" data-gastos><span>Precio y gastos</span></button></td></tr>`).join('');
  $('#co-vps-hora').value = c.vpsHora;
  $('#co-vps-fijo').value = c.vpsFijoMes;
  $('#co-ia-in').value = c.iaEntrada;
  $('#co-ia-out').value = c.iaSalida;
  $('#co-comision').value = c.comisionPct;
}
$('#con-periodo').addEventListener('change', loadConsumo);
$('#btn-save-costos').addEventListener('click', async () => {
  try {
    await api('/api/empresas/costos', { method: 'PUT', body: { vpsHora: $('#co-vps-hora').value, vpsFijoMes: $('#co-vps-fijo').value,
      iaEntrada: $('#co-ia-in').value, iaSalida: $('#co-ia-out').value, comisionPct: $('#co-comision').value } });
    flash('Costos guardados.');
    loadConsumo();
  } catch (e) { flash(e.message, true); }
});
async function pintarGastos() {
  const { gastos } = await api(`/api/empresas/${empresaGastos.id}/gastos?periodo=${consumoData.periodo}`);
  $('#g-lista').innerHTML = gastos.map(g => `<li><span>${esc(g.descripcion)}</span><span>${pesos(g.monto)}
    <button type="button" class="accion" style="--c:#dc2626" data-gasto="${g.id}"><span>Quitar</span></button></span></li>`).join('');
}
$('#tabla-consumo').addEventListener('click', async ev => {
  if (!ev.target.closest('[data-gastos]')) return;
  empresaGastos = consumoData.empresas.find(x => x.id === Number(ev.target.closest('tr').dataset.id));
  $('#g-titulo').textContent = `${empresaGastos.nombre} · ${consumoData.periodo}`;
  $('#g-precio').value = empresaGastos.precioMensual ?? '';
  $('#g-lim-min').value = empresaGastos.limMinutos ?? '';
  $('#g-lim-ia').value = empresaGastos.limIa ?? '';
  $('#g-lim-disco').value = empresaGastos.limDisco ?? '';
  $('#g-desc').value = $('#g-monto').value = '';
  await pintarGastos();
  $('#dlg-gastos').showModal();
});
$('#g-cerrar').addEventListener('click', () => { $('#dlg-gastos').close(); loadConsumo(); });
$('#g-agregar').addEventListener('click', async () => {
  try {
    await api(`/api/empresas/${empresaGastos.id}/gastos`, { method: 'POST', body: { periodo: consumoData.periodo, descripcion: $('#g-desc').value, monto: $('#g-monto').value } });
    $('#g-desc').value = $('#g-monto').value = '';
    await pintarGastos();
  } catch (e) { flash(e.message, true); }
});
$('#g-lista').addEventListener('click', async ev => {
  const b = ev.target.closest('[data-gasto]');
  if (!b) return;
  await api(`/api/empresas/gastos/${b.dataset.gasto}`, { method: 'DELETE' });
  await pintarGastos();
});
$('#f-gasto').addEventListener('submit', async ev => {
  ev.preventDefault();
  try {
    await api(`/api/empresas/${empresaGastos.id}`, { method: 'PATCH', body: { precioMensual: $('#g-precio').value,
      limites: { minutos: $('#g-lim-min').value, iaMes: $('#g-lim-ia').value, discoGb: $('#g-lim-disco').value } } });
    $('#dlg-gastos').close();
    loadConsumo();
  } catch (e) { flash(e.message, true); }
});

$('#tabla-empresas').addEventListener('click', async ev => {
  const b = ev.target.closest('[data-emp]');
  if (!b) return;
  const e = empresasData.empresas.find(x => x.id === Number(b.closest('tr').dataset.id));
  try {
    if (b.dataset.emp === 'editar') return abrirDialogoEmpresa(e);
    if (b.dataset.emp === 'suspender') {
      const ok = await confirmar({ titulo: `¿Suspender ${e.nombre}?`, tipo: 'aviso', aceptar: 'Suspender',
        html: '<ul><li>Sus usuarios no podrán ingresar y el bot no ejecutará sus búsquedas.</li><li>Sus datos se conservan; puedes reactivarla cuando quieras.</li></ul>' });
      if (!ok) return;
      await api(`/api/empresas/${e.id}`, { method: 'PATCH', body: { estado: 'suspendida' } });
      flash(`${e.nombre} suspendida.`);
    } else if (b.dataset.emp === 'reactivar') {
      await api(`/api/empresas/${e.id}`, { method: 'PATCH', body: { estado: 'activa' } });
      flash(`${e.nombre} reactivada.`);
    }
    loadEmpresas();
  } catch (err) { flash(err.message, true); }
});

/* ---------- Plan y suscripción ---------- */
let planData = null;
const fmtCLP = n => n == null ? 'A convenir' : `$${Number(n).toLocaleString('es-CL')}`;
async function loadPlan() {
  if (!document.body.classList.contains('es-admin')) return;
  planData = await api('/api/plan');
  const { plan, planes, estados, uso } = planData;
  const barra = (usado, limite, txt) => {
    const pct = limite ? Math.min(100, Math.round(usado / limite * 100)) : 0;
    return `<div class="plan-uso"><div class="pu-txt"><span>${txt}</span><b>${usado}${limite == null ? ' <small>/ ilimitado</small>' : ` <small>/ ${limite}</small>`}</b></div>
      <div class="iac-barra ${pct >= 100 ? 'lleno' : pct >= 80 ? 'alto' : ''}"><i style="width:${limite == null ? 100 : pct}%"></i></div></div>`;
  };
  $('#plan-actual').innerHTML = `<div class="plan-actual">
    <div class="pa-nombre"><small>Plan actual</small><b>${esc(plan.nombre)}</b>
      <span class="pill ${plan.estado === 'activa' ? 'ok' : plan.estado === 'prueba' ? 'info' : 'danger'}">${esc(estados[plan.estado])}</span>
      ${plan.vence ? `<small>Renueva el ${esc(fmtFecha(plan.vence))}</small>` : ''}</div>
    <div class="pa-usos">${barra(uso.usuarios, plan.usuarios, 'Usuarios activos')}${barra(uso.palabras, plan.palabras, 'Palabras clave')}
      ${barra(uso.minutos, plan.minutos, 'Minutos de bot este mes')}${barra(uso.ia, plan.iaMes, 'Consultas de IA este mes')}${barra(uso.discoGb, plan.discoGb, 'GB de adjuntos')}</div>
  </div>`;
  $('#planes').innerHTML = Object.entries(planes).map(([id, p]) => `<div class="plan-card ${id === plan.id ? 'actual' : ''}">
    ${id === plan.id ? '<span class="pc-actual">Plan actual</span>' : ''}
    <h3>${esc(p.nombre)}</h3>
    <div class="pc-precio">${p.desde ? '<small>Desde </small>' : ''}${fmtCLP(p.precio)}${p.precio != null ? '<small> / mes</small>' : ''}</div>
    <p class="hint">${esc(p.descripcion)}</p>
    <ul>
      <li>${p.usuarios == null ? 'Usuarios ilimitados' : `Hasta ${p.usuarios} usuario${p.usuarios === 1 ? '' : 's'}`}</li>
      <li>${p.palabras == null ? 'Palabras clave ilimitadas' : `Hasta ${p.palabras} palabras clave`}</li>
      <li>${Number(p.minutos).toLocaleString('es-CL')} minutos de bot al mes</li>
      <li>${p.iaMes} consultas de IA al mes</li>
      <li>${p.discoGb} GB para adjuntos</li>
      <li>${p.drive ? 'Respaldo en Google Drive' : '<span class="muted">Sin Google Drive</span>'}</li>
    </ul>
    ${id === plan.id ? '' : esPropietario()
      ? `<button type="button" class="accion" style="--c:var(--primary)" data-plan="${id}"><span>Cambiar a ${esc(p.nombre)}</span></button>`
      : '<span class="pc-pronto">Pago en línea próximamente</span>'}
  </div>`).join('');
}
$('#planes').addEventListener('click', async e => {
  const b = e.target.closest('[data-plan]');
  if (!b) return;
  const p = planData.planes[b.dataset.plan];
  const ok = await confirmar({ titulo: `¿Cambiar al plan ${p.nombre}?`, tipo: 'ok', aceptar: 'Cambiar plan',
    html: '<p>Los nuevos límites se aplican de inmediato. Lo que ya existe se conserva, pero no podrás agregar más usuarios ni palabras clave por sobre el límite.</p><p class="hint">El cobro aún no está conectado a una pasarela de pago.</p>' });
  if (!ok) return;
  try { await api(`/api/empresas/${miOrg}`, { method: 'PATCH', body: { plan: b.dataset.plan } }); flash(`Plan cambiado a ${p.nombre}.`); loadPlan(); loadUsuarios(); }
  catch (err) { flash(err.message, true); }
});

(async () => {
  try {
    const u = await api('/api/auth/yo');
    document.body.classList.toggle('es-admin', u.rol === 'admin');
    document.body.classList.toggle('es-propietario', Boolean(u.es_propietario));
    document.body.classList.toggle('una-empresa', u.multiempresa === false);
    miOrg = u.org_id;
    $('#usr-org').textContent = u.org_nombre || '';
    $('#usr-rol').textContent = u.rol === 'admin' ? 'Administrador' : 'Usuario';
    if (location.hash.startsWith('#config') || location.hash.startsWith('#empresas')) showTab();
    avisoPlan();
    // Contraseña temporal: hay que cambiarla antes de seguir
    if (u.debe_cambiar) {
      $('#f-clave').reset();
      $('#c-obligatoria').hidden = false;
      $('#c-cancelar').hidden = true;
      $('#dlg-clave').addEventListener('cancel', ev => { if (!$('#c-cancelar').hidden) return; ev.preventDefault(); });
      $('#dlg-clave').showModal();
    }
    const ini = iniciales(u.nombre || u.usuario);
    $('#usr-avatar').textContent = $('#usr-avatar2').textContent = ini;
    $('#usr-nombre').textContent = u.nombre || u.usuario;
    $('#usr-usuario').textContent = u.usuario;
    $('#usr-btn').title = `${u.nombre || u.usuario} · cuenta`;
  } catch { /* sin sesión: api() ya redirige al acceso */ }
})();

showTab();
pollRun();
