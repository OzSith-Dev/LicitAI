// Ventana de la extensión: guarda la dirección de LicitAI y la clave personal, y prueba la conexión.
const $ = id => document.getElementById(id);
const mostrar = (texto, clase = '') => { $('estado').hidden = false; $('estado').textContent = texto; $('estado').className = clase; };

async function probar() {
  const r = await chrome.runtime.sendMessage({ tipo: 'api', ruta: '/yo' });
  if (r?.ok) mostrar(`Conectada: ${r.datos.usuario} · ${r.datos.empresa}`, 'bien');
  else if (!r?.sinConfigurar) mostrar(r?.error || 'No se pudo conectar.', 'mal');
}

chrome.storage.local.get(['url', 'clave']).then(c => {
  $('url').value = c.url || 'https://licitai.omnisoft.cl';
  if (c.clave) { $('clave').placeholder = 'Clave guardada (escribe otra para cambiarla)'; probar(); }
});

$('guardar').addEventListener('click', async () => {
  let url;
  try { url = new URL($('url').value.trim()); } catch { return mostrar('La dirección no es válida. Ejemplo: https://licitai.omnisoft.cl', 'mal'); }
  // Permiso para hablar con ese sitio (Chrome lo pregunta una vez)
  const permitido = await chrome.permissions.request({ origins: [url.origin + '/*'] }).catch(() => false);
  if (!permitido) return mostrar('Sin ese permiso la extensión no puede enviar los adjuntos a LicitAI.', 'mal');
  const clave = $('clave').value.trim();
  if (clave && !/^lai_[0-9a-f]{48}$/.test(clave)) return mostrar('La clave no tiene el formato esperado (empieza con lai_).', 'mal');
  await chrome.storage.local.set({ url: url.origin, ...(clave ? { clave } : {}) });
  $('clave').value = '';
  mostrar('Probando…');
  probar();
});
