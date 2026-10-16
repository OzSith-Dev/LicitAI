const $ = sel => document.querySelector(sel);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

async function api(url, opts = {}) {
  const res = await fetch(url, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    body: opts.body && typeof opts.body !== 'string' ? JSON.stringify(opts.body) : opts.body,
  });
  const data = res.headers.get('content-type')?.includes('json') ? await res.json() : await res.text();
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}

/* ---------- Navegación ---------- */
function currentTab() {
  const t = location.hash.replace('#', '').split('?')[0];
  return ['licitaciones', 'config', 'ejecuciones'].includes(t) ? t : 'licitaciones';
}
function showTab() {
  const tab = currentTab();
  document.querySelectorAll('.view').forEach(v => { v.hidden = v.id !== `view-${tab}`; });
  document.querySelectorAll('.tab').forEach(a => a.classList.toggle('active', a.dataset.tab === tab));
  if (tab === 'config') loadConfig();
  if (tab === 'ejecuciones') loadEjecuciones();
  if (tab === 'licitaciones') loadLicitaciones();
}
window.addEventListener('hashchange', showTab);

/* ---------- Días al cierre (calculado en vivo) ---------- */
function cierreInfo(iso) {
  if (!iso) return { txt: 'Sin fecha', cls: '', dias: Infinity };
  const ms = new Date(iso) - Date.now();
  const dias = ms / 86400000;
  if (ms < 0) return { txt: 'Cerrada', cls: 'danger', dias };
  if (dias < 1) return { txt: `Cierra en ${Math.max(1, Math.round(ms / 3600000))} h`, cls: 'danger', dias };
  const d = Math.floor(dias);
  return { txt: `${d} día${d === 1 ? '' : 's'} para el cierre`, cls: d <= 3 ? 'danger' : d <= 7 ? 'warn' : 'ok', dias };
}
const fmtFecha = iso => {
  if (!iso) return '—';
  const d = new Date(iso.length === 10 ? iso + 'T00:00:00' : iso);
  const opts = { day: '2-digit', month: 'short', year: 'numeric' };
  if (iso.length > 10) Object.assign(opts, { hour: '2-digit', minute: '2-digit' });
  return d.toLocaleString('es-CL', opts);
};

/* ---------- Licitaciones ---------- */
let licitaciones = [];
const abiertos = new Set();

async function loadLicitaciones() {
  licitaciones = await api('/api/licitaciones');
  const sel = $('#f-keyword');
  const actual = sel.value;
  const kws = [...new Set(licitaciones.flatMap(l => l.keywords))].sort();
  sel.innerHTML = '<option value="">Todas las palabras clave</option>' + kws.map(k => `<option>${esc(k)}</option>`).join('');
  sel.value = kws.includes(actual) ? actual : '';
  renderLicitaciones();
}

function filtradas() {
  const texto = $('#f-texto').value.trim().toLowerCase();
  const kw = $('#f-keyword').value;
  const cierre = $('#f-cierre').value;
  const fav = $('#f-fav').checked;
  const list = licitaciones.filter(l => {
    const c = cierreInfo(l.fecha_cierre);
    if (cierre === 'vigentes' && c.dias < 0) return false;
    if ((cierre === '7' || cierre === '3') && (c.dias < 0 || c.dias > Number(cierre))) return false;
    if (kw && !l.keywords.includes(kw)) return false;
    if (fav && !l.favorita) return false;
    if (texto) {
      const hay = [l.id, l.nombre, l.descripcion, l.organismo, l.responsable, ...l.documentos.map(d => d.nombre)].join(' ').toLowerCase();
      if (!hay.includes(texto)) return false;
    }
    return true;
  });
  const orden = $('#f-orden').value;
  const key = {
    publicacion: (a, b) => (b.fecha_publicacion || '').localeCompare(a.fecha_publicacion || '') || b.created_at.localeCompare(a.created_at),
    cierre: (a, b) => (a.fecha_cierre || '9').localeCompare(b.fecha_cierre || '9'),
    docs: (a, b) => b.documentos.length - a.documentos.length,
  }[orden];
  return list.sort(key);
}

function renderStats() {
  const vigentes = licitaciones.filter(l => cierreInfo(l.fecha_cierre).dias >= 0);
  const urgentes = vigentes.filter(l => cierreInfo(l.fecha_cierre).dias <= 3);
  const docs = licitaciones.reduce((n, l) => n + l.documentos.filter(d => d.local_url || d.drive_url).length, 0);
  $('#stats').innerHTML = [
    [licitaciones.length, 'Licitaciones capturadas'],
    [vigentes.length, 'Vigentes'],
    [urgentes.length, 'Cierran en ≤ 3 días'],
    [docs, 'Documentos descargados'],
  ].map(([n, l]) => `<div class="stat"><div class="n">${n}</div><div class="l">${l}</div></div>`).join('');
}

const PROCESO = {
  completo: ['Documentos listos', 'ok'], con_errores: ['Con errores', 'warn'], error: ['Error', 'danger'],
  procesando: ['Procesando…', 'info'], pendiente: ['Pendiente', ''],
};

function docRow(d) {
  const ext = (d.nombre.split('.').pop() || '').toLowerCase().slice(0, 4);
  const links = [
    d.drive_url && `<a class="btn sm" href="${esc(d.drive_url)}" target="_blank" rel="noopener">Ver en Drive</a>`,
    d.local_url && `<a class="btn sm ghost" href="${esc(d.local_url)}" target="_blank" rel="noopener">Local</a>`,
  ].filter(Boolean).join('');
  return `<div class="doc">
    <span class="ext ${esc(ext)}">${esc(ext)}</span>
    <div>
      <div class="doc-name">${esc(d.nombre)}</div>
      <div class="doc-sub">${esc([d.tipo, d.tamano, d.fecha_subida && 'subido ' + d.fecha_subida].filter(Boolean).join(' · '))}</div>
      ${d.error ? `<div class="doc-err">${esc(d.error)}</div>` : ''}
    </div>
    <div class="doc-links">${links}</div>
  </div>`;
}

function card(l) {
  const c = cierreInfo(l.fecha_cierre);
  const [pTxt, pCls] = PROCESO[l.proceso] || [l.proceso, ''];
  const open = abiertos.has(l.id);
  const fichaUrl = (l.url_ficha || '').replace(/^http:/, 'https:');
  const detalle = Object.entries(l.detalle || {});
  return `<article class="card" data-id="${esc(l.id)}">
    <div class="card-head">
      <span class="lic-id">${esc(l.id)}</span>
      <span class="badge info">${esc(l.estado || '—')}</span>
      <span class="badge ${pCls}" title="${esc(l.error || '')}">${esc(pTxt)}</span>
      <span class="spacer"></span>
      <span class="badge ${c.cls}">${esc(c.txt)}</span>
      <button class="star ${l.favorita ? 'on' : ''}" data-act="fav" title="Marcar como favorita" aria-label="Favorita">★</button>
    </div>
    <h3>${esc(l.nombre)}</h3>
    <p class="desc ${open ? 'open' : ''}">${esc(l.descripcion)}</p>
    ${l.error ? `<p class="doc-err">${esc(l.error)}</p>` : ''}
    <dl class="meta">
      <div><dt>Responsable</dt><dd>${l.responsable_url ? `<a href="${esc(l.responsable_url)}" target="_blank" rel="noopener">${esc(l.responsable)}</a>` : esc(l.responsable || l.organismo || '—')}</dd></div>
      <div><dt>Fecha de cierre</dt><dd>${esc(fmtFecha(l.fecha_cierre))}</dd></div>
      <div><dt>Publicada</dt><dd>${esc(fmtFecha(l.fecha_publicacion))}</dd></div>
      <div><dt>Monto</dt><dd>${esc(l.monto && l.monto !== '$' ? l.monto : 'No informado')}</dd></div>
    </dl>
    <div class="chips">${l.keywords.map(k => `<span class="chip">${esc(k)}</span>`).join('')}${l.tipo ? `<span class="chip">${esc(l.tipo)}</span>` : ''}</div>
    ${open ? `
      <div class="docs">${l.documentos.length ? l.documentos.map(docRow).join('') : '<div class="doc"><span></span><div class="doc-sub">Sin documentos descargados</div></div>'}</div>
      ${detalle.length ? `<div class="detalle"><table>${detalle.map(([k, v]) => `<tr><td>${esc(k)}</td><td>${esc(v)}</td></tr>`).join('')}</table></div>` : ''}
    ` : ''}
    <div class="card-foot">
      <button class="btn sm" data-act="toggle">${open ? 'Ocultar' : `Ver documentos (${l.documentos.length}) y detalle`}</button>
      ${l.drive_folder_url ? `<a href="${esc(l.drive_folder_url)}" target="_blank" rel="noopener">Carpeta en Drive</a>` : ''}
      ${fichaUrl ? `<a href="${esc(fichaUrl)}" target="_blank" rel="noopener">Ver en Mercado Público</a>` : ''}
      <span class="spacer"></span>
      <button class="btn sm ghost danger" data-act="del" title="Quitar de la lista">Quitar</button>
    </div>
  </article>`;
}

function renderLicitaciones() {
  renderStats();
  const list = filtradas();
  $('#lista').innerHTML = list.length
    ? list.map(card).join('')
    : `<div class="empty">${licitaciones.length ? 'Ninguna licitación coincide con los filtros.' : 'Aún no hay licitaciones. Configura tus palabras clave y ejecuta el bot.'}</div>`;
}

['#f-texto', '#f-keyword', '#f-cierre', '#f-orden', '#f-fav'].forEach(s => $(s).addEventListener('input', renderLicitaciones));

$('#lista').addEventListener('click', async e => {
  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  const id = btn.closest('.card').dataset.id;
  const lic = licitaciones.find(l => l.id === id);
  if (btn.dataset.act === 'toggle') {
    abiertos.has(id) ? abiertos.delete(id) : abiertos.add(id);
  } else if (btn.dataset.act === 'fav') {
    lic.favorita = lic.favorita ? 0 : 1;
    await api(`/api/licitaciones/${encodeURIComponent(id)}`, { method: 'PATCH', body: { favorita: lic.favorita } });
  } else if (btn.dataset.act === 'del') {
    if (!confirm(`¿Quitar ${id} de la lista? Si vuelve a aparecer en una búsqueda, el bot la capturará de nuevo.`)) return;
    await api(`/api/licitaciones/${encodeURIComponent(id)}`, { method: 'DELETE' });
    licitaciones = licitaciones.filter(l => l.id !== id);
  }
  renderLicitaciones();
});

/* ---------- Ejecución del bot ---------- */
let corriendo = false;
let logVisible = false;

async function pollRun() {
  try {
    const s = await api('/api/run');
    const estabaCorriendo = corriendo;
    corriendo = s.corriendo;
    $('#run-dot').classList.toggle('on', s.corriendo);
    $('#btn-run').disabled = s.corriendo;
    $('#btn-stop').hidden = !s.corriendo;
    const ultima = s.log[s.log.length - 1] || '';
    $('#run-text').textContent = s.corriendo
      ? `Bot trabajando… ${ultima.replace(/^\[[^\]]+\]\s*/, '')}`
      : s.resumen && !s.resumen.error
        ? `Última ejecución: ${s.resumen.encontradas} encontradas · ${s.resumen.procesadas} procesadas · ${s.resumen.documentos} documentos`
          + (s.resumen.bloqueado ? ' · adjuntos bloqueados temporalmente por Mercado Público, reintenta más tarde' : '')
        : s.resumen?.error ? `Última ejecución con error: ${s.resumen.error}` : 'Bot detenido';
    if (logVisible) {
      const el = $('#livelog');
      const abajo = el.scrollTop + el.clientHeight >= el.scrollHeight - 20;
      el.textContent = s.log.join('\n') || 'Sin actividad todavía.';
      if (abajo) el.scrollTop = el.scrollHeight;
    }
    // Refresca la lista mientras trabaja y al terminar
    if ((s.corriendo || estabaCorriendo) && currentTab() === 'licitaciones') loadLicitaciones();
  } catch { /* servidor no disponible momentáneamente */ }
  setTimeout(pollRun, corriendo ? 2500 : 8000);
}

$('#btn-run').addEventListener('click', async () => {
  try {
    await api('/api/run', { method: 'POST' });
    logVisible = true; $('#livelog').hidden = false; $('#btn-log').textContent = 'Ocultar log';
    corriendo = true;
  } catch (e) { alert(e.message); }
});
$('#btn-stop').addEventListener('click', () => api('/api/run/stop', { method: 'POST' }));
$('#btn-log').addEventListener('click', () => {
  logVisible = !logVisible;
  $('#livelog').hidden = !logVisible;
  $('#btn-log').textContent = logVisible ? 'Ocultar log' : 'Ver log';
});

/* ---------- Configuración ---------- */
let keywords = [];

function flash(msg, err = false) {
  const f = $('#flash');
  f.textContent = msg; f.hidden = false; f.classList.toggle('err', err);
  clearTimeout(flash.t); flash.t = setTimeout(() => { f.hidden = true; }, 6000);
}

function renderKeywords() {
  $('#kw-chips').innerHTML = keywords.map((k, i) =>
    `<span class="chip">${esc(k)}<button type="button" data-i="${i}" aria-label="Quitar ${esc(k)}">×</button></span>`).join('');
}
$('#kw-chips').addEventListener('click', e => {
  const b = e.target.closest('button[data-i]');
  if (b) { keywords.splice(Number(b.dataset.i), 1); renderKeywords(); }
});
$('#kw-input').addEventListener('keydown', e => {
  if (e.key !== 'Enter' && e.key !== ',') return;
  e.preventDefault();
  const v = e.target.value.trim();
  if (v && !keywords.includes(v)) keywords.push(v);
  e.target.value = '';
  renderKeywords();
});

async function loadConfig() {
  const c = await api('/api/config');
  keywords = c.keywords;
  renderKeywords();
  $('#c-max').value = c.maxPorKeyword;
  $('#c-intervalo').value = c.intervaloHoras;
  $('#c-reprocesar').checked = c.reprocesar;
  $('#c-client-id').value = c.driveClientId;
  $('#c-client-secret').value = '';
  $('#c-client-secret').placeholder = c.driveClientSecretSet ? '•••••••• (guardado)' : '';
  $('#c-ruta').value = c.driveRuta;
  $('#redirect-uri').textContent = `${location.origin}/oauth2callback`;
  const d = c.drive;
  const st = $('#drive-status');
  st.className = 'drive-status' + (d.conectado ? ' ok' : '');
  st.textContent = d.conectado
    ? `Conectado${d.email ? ' como ' + d.email : ''}. Los adjuntos se subirán a “${d.ruta}”.`
    : d.configurado ? 'Credenciales guardadas. Falta conectar con tu cuenta de Google.'
      : 'No configurado. Los adjuntos se guardan solo en este equipo (carpeta data/adjuntos).';
  $('#btn-disconnect').hidden = !d.conectado;

  const params = new URLSearchParams(location.hash.split('?')[1] || '');
  if (params.has('drive')) flash('Google Drive conectado correctamente.');
  if (params.has('drive_error')) flash('No se pudo conectar Google Drive: ' + params.get('drive_error'), true);
  if (params.toString()) history.replaceState(null, '', '#config');
}

$('#btn-save-bot').addEventListener('click', async () => {
  const pendiente = $('#kw-input').value.trim();
  if (pendiente && !keywords.includes(pendiente)) { keywords.push(pendiente); $('#kw-input').value = ''; renderKeywords(); }
  await api('/api/config', {
    method: 'PUT',
    body: { keywords, maxPorKeyword: $('#c-max').value, intervaloHoras: $('#c-intervalo').value, reprocesar: $('#c-reprocesar').checked },
  });
  flash('Configuración de búsqueda guardada.');
});

async function saveDrive() {
  await api('/api/config', {
    method: 'PUT',
    body: { driveClientId: $('#c-client-id').value, driveClientSecret: $('#c-client-secret').value, driveRuta: $('#c-ruta').value },
  });
}
$('#btn-save-drive').addEventListener('click', async () => { await saveDrive(); flash('Credenciales guardadas.'); loadConfig(); });
$('#btn-connect').addEventListener('click', async () => {
  try {
    await saveDrive();
    const { url } = await api('/api/drive/auth-url');
    location.href = url;
  } catch (e) { flash(e.message, true); }
});
$('#btn-disconnect').addEventListener('click', async () => {
  await api('/api/drive/disconnect', { method: 'POST' });
  flash('Google Drive desconectado.');
  loadConfig();
});

/* ---------- Ejecuciones ---------- */
async function loadEjecuciones() {
  const rows = await api('/api/ejecuciones');
  const cls = { ok: 'ok', error: 'danger', detenida: 'warn', interrumpida: 'warn', corriendo: 'info' };
  $('#tabla-ejecuciones tbody').innerHTML = rows.map(r => `<tr>
    <td>${r.id}</td><td>${esc(r.inicio)}</td><td>${esc(r.fin || '—')}</td>
    <td><span class="badge ${cls[r.estado] || ''}">${esc(r.estado)}</span></td>
    <td>${r.resumen ? (r.resumen.error ? esc(r.resumen.error) : `${r.resumen.encontradas} encontradas · ${r.resumen.procesadas} procesadas · ${r.resumen.documentos} docs · ${r.resumen.errores} errores${r.resumen.bloqueado ? ' · bloqueado (403)' : ''}`) : '—'}</td>
    <td><button class="btn sm" data-log="${r.id}">Ver log</button></td>
  </tr>`).join('') || '<tr><td colspan="6">Sin ejecuciones todavía.</td></tr>';
}
$('#tabla-ejecuciones').addEventListener('click', async e => {
  const b = e.target.closest('[data-log]');
  if (!b) return;
  const el = $('#hist-log');
  el.textContent = await api(`/api/ejecuciones/${b.dataset.log}/log`);
  el.hidden = false;
});

showTab();
pollRun();
