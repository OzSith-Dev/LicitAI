// Ventana de la extensión: guarda la dirección de LicitAI y la clave personal, y prueba la conexión.
// Con una clave ya guardada se muestra solo una parte de ella y los campos quedan bloqueados; «Cambiar clave»
// los vuelve a habilitar para pegar otra.
const $ = id => document.getElementById(id);
const mostrar = (texto, clase = '') => { $('estado').hidden = false; $('estado').textContent = texto; $('estado').className = clase; };
const parte = clave => `${clave.slice(0, 8)}…${clave.slice(-4)}`;   // "lai_1a2b…9f0c": se reconoce sin exponerla

/** Deja la ventana en modo «clave guardada» (bloqueada) o en modo edición. */
function pintar({ url, clave }, editando = false) {
  const guardada = Boolean(clave) && !editando;
  $('url').value = url || 'https://licitai.omnisoft.cl';
  $('clave').type = guardada ? 'text' : 'password';
  $('clave').value = guardada ? parte(clave) : '';
  $('clave').placeholder = 'lai_…';
  $('url').disabled = $('clave').disabled = $('guardar').disabled = guardada;
  $('cambiar').hidden = !guardada;
  $('ayuda-clave').textContent = guardada ? 'Clave guardada. Para usar otra, pulsa «Cambiar clave».' : 'Se crea en LicitAI → Configuración → Extensión de navegador.';
  if (editando) $('clave').focus();
}

async function probar() {
  const r = await chrome.runtime.sendMessage({ tipo: 'api', ruta: '/yo' });
  if (r?.ok) mostrar(`Conectada: ${r.datos.usuario} · ${r.datos.empresa}`, 'bien');
  else if (!r?.sinConfigurar) mostrar(r?.error || 'No se pudo conectar.', 'mal');
  return Boolean(r?.ok);
}

const guardado = () => chrome.storage.local.get(['url', 'clave']);
guardado().then(c => { pintar(c); if (c.clave) probar(); });

$('cambiar').addEventListener('click', async () => {
  pintar(await guardado(), true);
  mostrar('Pega la clave nueva y pulsa «Guardar y probar». La anterior se reemplaza al guardar.');
});

$('guardar').addEventListener('click', async () => {
  let url;
  try { url = new URL($('url').value.trim()); } catch { return mostrar('La dirección no es válida. Ejemplo: https://licitai.omnisoft.cl', 'mal'); }
  const clave = $('clave').value.trim();
  if (!/^lai_[0-9a-f]{48}$/.test(clave)) return mostrar(clave ? 'La clave no tiene el formato esperado (empieza con lai_ y tiene 52 caracteres).' : 'Pega la clave de la extensión.', 'mal');
  // Permiso para hablar con ese sitio (Chrome lo pregunta una vez)
  const permitido = await chrome.permissions.request({ origins: [url.origin + '/*'] }).catch(() => false);
  if (!permitido) return mostrar('Sin ese permiso la extensión no puede enviar los adjuntos a LicitAI.', 'mal');
  const anterior = await guardado();
  await chrome.storage.local.set({ url: url.origin, clave });
  mostrar('Probando…');
  if (await probar()) { chrome.runtime.sendMessage({ tipo: 'registrar-puente', origen: url.origin }); return pintar(await guardado()); }
  // La clave nueva no sirvió: se conserva la anterior (si había) y se deja el campo listo para corregir
  if (anterior.clave) await chrome.storage.local.set(anterior); else await chrome.storage.local.remove('clave');
});
