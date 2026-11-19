// Proceso de fondo de la extensión. Hace tres cosas:
//   1. Recuerda qué licitación se está viendo en cada pestaña (la ventana de adjuntos no muestra su ID).
//   2. Habla con LicitAI usando la dirección y la clave guardadas (las páginas de Mercado Público no pueden).
//   3. Recibe por partes cada archivo que bajó la página de adjuntos y lo sube a LicitAI.
const config = () => chrome.storage.local.get(['url', 'clave']);

async function llamar(ruta, { metodo = 'GET', cuerpo, tipo } = {}) {
  const { url, clave } = await config();
  if (!url || !clave) return { ok: false, sinConfigurar: true, error: 'Conecta la extensión con tu cuenta de LicitAI (ícono de la extensión).' };
  try {
    const r = await fetch(url.replace(/\/+$/, '') + '/api/extension' + ruta, {
      method: metodo,
      headers: { Authorization: 'Bearer ' + clave, ...(tipo ? { 'Content-Type': tipo } : {}) },
      body: cuerpo,
    });
    const datos = await r.json().catch(() => ({}));
    return r.ok ? { ok: true, datos, url } : { ok: false, estado: r.status, error: datos.error || `LicitAI respondió ${r.status}` };
  } catch (e) {
    return { ok: false, error: 'No se pudo conectar con LicitAI. ¿Está encendido el servicio?' };
  }
}

chrome.runtime.onMessage.addListener((m, quien, responder) => {
  const pestana = quien.tab?.id;
  (async () => {
    if (m.tipo === 'ficha' && pestana != null) {
      // La ficha avisa su ID: sirve para la ventana de adjuntos que se abra desde ella
      await chrome.storage.session.set({ ['lic:' + pestana]: m.id });
      return { ok: true };
    }
    if (m.tipo === 'cual') {
      const claves = ['lic:' + pestana, 'lic:' + quien.tab?.openerTabId];
      const g = await chrome.storage.session.get(claves);
      return { id: g[claves[0]] || g[claves[1]] || null };
    }
    if (m.tipo === 'api') return llamar(m.ruta, { metodo: m.metodo });
    if (m.tipo === 'puente-bajar') return puenteBajar(m, pestana);
    if (m.tipo === 'puente-cancelar') { for (const [t, p] of Object.entries(await puentes())) if (p.id === m.id) await puenteFin(Number(t), { error: 'Descarga cancelada.' }); return { ok: true }; }
    if (m.tipo === 'puente?') return { puente: Boolean((await puentes())[pestana]) };
    if (m.tipo === 'puente-avance') { const p = (await puentes())[pestana]; if (p) avisar(p.origen, { tipo: 'avance', id: p.id, ...m.datos }); return { ok: true }; }
    if (m.tipo === 'puente-fin') { await puenteFin(pestana, m.datos || {}); return { ok: true }; }
    if (m.tipo === 'registrar-puente') return registrarPuente(m.origen);
    return { ok: false, error: 'Mensaje desconocido' };
  })().then(responder);
  return true;   // la respuesta llega después
});
chrome.tabs.onRemoved.addListener(id => { chrome.storage.session.remove('lic:' + id); puenteFin(id, { error: 'Se cerró la pestaña de Mercado Público antes de terminar.' }, false); });

/* ---------- Puente: LicitAI pide los adjuntos y la extensión los busca en Mercado Público en segundo plano ---------- */
// Una pestaña sin foco abre la ficha, pasa a la lista de adjuntos y envía cada archivo; al terminar se cierra.
// Todo ocurre en el navegador del usuario, con su sesión. El avance vuelve a la pestaña de LicitAI que lo pidió.
const ESPERA_PUENTE_MS = 3 * 60 * 1000;
const relojes = new Map();
const puentes = async () => (await chrome.storage.session.get('puentes')).puentes || {};
const guardarPuentes = p => chrome.storage.session.set({ puentes: p });
const avisar = (pestana, datos) => chrome.tabs.sendMessage(pestana, { puente: datos }).catch(() => {});

async function puenteBajar({ id, url }, origen) {
  let u;
  try { u = new URL(url); } catch { return { ok: false, error: 'La dirección de la ficha no es válida.' }; }
  // Solo fichas de licitación o de Compra Ágil de un sitio para el que la extensión tiene permiso (Mercado Público)
  const esFicha = /\/Procurement\/Modules\/RFB\/DetailsAcquisition\.aspx$/i.test(u.pathname) || (u.pathname === '/ficha' && u.searchParams.has('code'));
  if (!esFicha || !(await chrome.permissions.contains({ origins: [u.origin + '/*'] }))) {
    return { ok: false, error: 'Esa dirección no es una ficha de Mercado Público.' };
  }
  const { url: licitai, clave } = await config();
  if (!licitai || !clave) return { ok: false, error: 'Conecta la extensión con tu cuenta de LicitAI (ícono de la extensión).' };
  const pestana = await chrome.tabs.create({ url: u.href, active: false });
  const p = await puentes();
  p[pestana.id] = { id, origen };
  await guardarPuentes(p);
  await chrome.storage.session.set({ ['lic:' + pestana.id]: id });
  relojes.set(pestana.id, setTimeout(() => puenteFin(pestana.id, { error: 'Mercado Público tardó demasiado en responder.' }), ESPERA_PUENTE_MS));
  avisar(origen, { tipo: 'avance', id, texto: 'Abriendo la licitación en Mercado Público…' });
  return { ok: true };
}

/** Termina un puente: avisa el resultado a LicitAI y cierra la pestaña de trabajo. */
async function puenteFin(pestana, datos, cerrar = true) {
  const p = await puentes();
  const este = p[pestana];
  if (!este) return;
  delete p[pestana];
  await guardarPuentes(p);
  clearTimeout(relojes.get(pestana)); relojes.delete(pestana);
  avisar(este.origen, { tipo: 'fin', id: este.id, ...datos });
  if (cerrar) chrome.tabs.remove(pestana).catch(() => {});
}

// Si la verificación del sitio rechaza la visita, la pestaña termina en una página de error: se informa y se cierra
chrome.tabs.onUpdated.addListener(async (id, cambio) => {
  if (!cambio.url || !(await puentes())[id]) return;
  if (/\/403\.html/i.test(cambio.url)) puenteFin(id, { error: 'Mercado Público no dejó abrir los adjuntos en este intento. Prueba de nuevo en unos minutos o ábrelos tú desde la ficha.' });
});

/** Para una instalación de LicitAI en otra dirección: inyecta el puente también en ese sitio. */
async function registrarPuente(origen) {
  if (!origen || origen === 'https://licitai.omnisoft.cl') return { ok: true };
  try {
    await chrome.scripting.unregisterContentScripts({ ids: ['puente-extra'] }).catch(() => {});
    await chrome.scripting.registerContentScripts([{ id: 'puente-extra', matches: [origen + '/*'], js: ['puente.js'], runAt: 'document_start' }]);
    return { ok: true };
  } catch (e) { return { ok: false, error: e.message }; }
}

// Subida de un archivo: llega troceado en base64 por un canal que mantiene despierto a este proceso
chrome.runtime.onConnect.addListener(canal => {
  if (canal.name !== 'subir') return;
  let meta = null;
  const partes = [];
  canal.onMessage.addListener(async m => {
    if (m.inicio) { meta = m.inicio; return; }
    if (m.trozo) { partes.push(Uint8Array.from(atob(m.trozo), c => c.charCodeAt(0))); return; }
    if (m.fin) {
      const q = new URLSearchParams({ nombre: meta.nombre, tipo: meta.tipo || '', descripcion: meta.descripcion || '', tamano: meta.tamano || '', fecha: meta.fecha || '' });
      const r = await llamar(`/licitaciones/${encodeURIComponent(meta.id)}/adjuntos?${q}`, { metodo: 'PUT', cuerpo: new Blob(partes), tipo: 'application/octet-stream' });
      canal.postMessage(r);
    }
  });
});
