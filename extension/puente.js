// Corre en la página de LicitAI y une sus botones con la extensión. La página no puede hablarle a la extensión
// directamente: le deja mensajes en la ventana y este archivo los lleva al proceso de fondo, y trae de vuelta
// el avance. Así «Descargar adjuntos» en LicitAI hace que la extensión abra Mercado Público en segundo plano.
(() => {
  const VERSION = chrome.runtime.getManifest().version;
  const aLaPagina = datos => window.postMessage({ licitaiExt: true, ...datos }, location.origin);
  const presentarse = () => aLaPagina({ tipo: 'lista', version: VERSION });

  window.addEventListener('message', e => {
    if (e.source !== window || e.origin !== location.origin || !e.data?.licitaiApp) return;
    if (e.data.tipo === 'hola') return presentarse();
    if (e.data.tipo === 'bajar') {
      chrome.runtime.sendMessage({ tipo: 'puente-bajar', id: String(e.data.id), url: String(e.data.url) }, r => {
        if (!r?.ok) aLaPagina({ tipo: 'fin', id: e.data.id, error: r?.error || chrome.runtime.lastError?.message || 'La extensión no respondió.' });
      });
    }
    if (e.data.tipo === 'cancelar') chrome.runtime.sendMessage({ tipo: 'puente-cancelar', id: String(e.data.id) });
  });
  // Avance y resultado que manda el proceso de fondo mientras trabaja en Mercado Público
  chrome.runtime.onMessage.addListener(m => { if (m?.puente) aLaPagina(m.puente); });
  presentarse();
  document.addEventListener('DOMContentLoaded', presentarse);
})();
