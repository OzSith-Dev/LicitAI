// Ficha de una licitación en Mercado Público. Avisa su ID al proceso de fondo (la ventana de adjuntos que se
// abra desde aquí necesita saber a qué licitación pertenece) y muestra una franja de LicitAI con el acceso
// directo a «Ver adjuntos», que es donde se envían los archivos.
(async () => {
  const id = (document.getElementById('lblNumLicitacion')?.textContent || '').trim();
  const pedir = m => new Promise(ok => chrome.runtime.sendMessage(m, r => ok(r || { ok: false, error: chrome.runtime.lastError?.message })));
  // La página cargó sin los datos de la licitación (error del sitio, sesión, mantenimiento): en modo puente se avisa
  if (!id) { if ((await pedir({ tipo: 'puente?' })).puente) pedir({ tipo: 'puente-fin', datos: { error: 'Mercado Público no mostró la ficha de esta licitación.' } }); return; }
  await pedir({ tipo: 'ficha', id });

  // Modo puente (lo pidió LicitAI): esta pestaña trabaja sola. Va a la lista de adjuntos con la misma dirección
  // que usa el botón «Ver adjuntos» de la ficha; allí la extensión envía los archivos y luego cierra la pestaña.
  if ((await pedir({ tipo: 'puente?' })).puente) {
    const destino = ((document.getElementById('imgAdjuntos')?.getAttribute('onclick') || '').match(/open\('([^']+)'/) || [])[1];
    if (!destino) return pedir({ tipo: 'puente-fin', datos: { error: 'Esta licitación no tiene adjuntos publicados en Mercado Público.' } });
    await pedir({ tipo: 'puente-avance', datos: { texto: 'Abriendo los adjuntos…' } });
    location.assign(new URL(destino, location.href).href);
    return;
  }

  const info = await pedir({ tipo: 'api', ruta: `/licitaciones/${encodeURIComponent(id)}` });
  const adjuntos = document.getElementById('imgAdjuntos');
  const franja = document.createElement('div');
  franja.id = 'licitai-panel';
  franja.className = 'lai-ficha';
  franja.innerHTML = '<div class="lai-cab"><b>Licit<span>AI</span></b><small></small></div><p class="lai-estado"></p><div class="lai-acc"><button type="button" class="lai-btn" hidden>Ver adjuntos y enviarlos a LicitAI</button><a class="lai-abrir" target="_blank" rel="noopener" hidden>Abrir LicitAI</a></div>';
  const $ = s => franja.querySelector(s);
  $('.lai-cab small').textContent = id;
  const estado = (t, c = '') => { $('.lai-estado').textContent = t; $('.lai-estado').className = 'lai-estado ' + c; };
  if (info.url) { $('.lai-abrir').href = info.url; $('.lai-abrir').hidden = false; }

  if (!info.ok) estado(info.error || 'No se pudo consultar LicitAI.', 'mal');
  else if (!info.datos.enListado) estado('Esta licitación no está en tu listado de LicitAI. Agrégala con una palabra clave para poder enviar sus adjuntos.');
  else if (!adjuntos) estado('Esta licitación está en tu LicitAI, pero la ficha no muestra el botón «Ver adjuntos».');
  else {
    const n = info.datos.documentos.length;
    estado(n ? `Esta licitación está en tu LicitAI y ya tiene ${n} adjunto(s). Abre «Ver adjuntos» para enviar los que falten.` : 'Esta licitación está en tu LicitAI y aún no tiene adjuntos. Ábrelos para enviarlos con un clic.', n ? 'bien' : '');
    $('.lai-btn').hidden = false;
    // El mismo clic que haría el usuario: abre la ventana de adjuntos del sitio, donde aparece el botón de envío
    $('.lai-btn').addEventListener('click', () => adjuntos.click());
  }
  document.body.prepend(franja);
})();
