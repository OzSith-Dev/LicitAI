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
    return { ok: false, error: 'Mensaje desconocido' };
  })().then(responder);
  return true;   // la respuesta llega después
});
chrome.tabs.onRemoved.addListener(id => chrome.storage.session.remove('lic:' + id));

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
