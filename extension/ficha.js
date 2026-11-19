// Ficha de una licitación en Mercado Público: avisa su ID al proceso de fondo, para que la ventana de adjuntos
// que se abra desde aquí sepa a qué licitación pertenece.
(() => {
  const id = (document.getElementById('lblNumLicitacion')?.textContent || '').trim();
  if (id) chrome.runtime.sendMessage({ tipo: 'ficha', id });
})();
