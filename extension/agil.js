// Ficha pública de una Compra Ágil (buscador.mercadopublico.cl/ficha?code=…). Sus adjuntos están a la vista en la
// misma ficha, sin verificación: este archivo los pide igual que la página (misma lista y mismo enlace de descarga,
// con el acceso público que la propia ficha obtiene) y los envía a la cuenta de LicitAI del usuario.
(async () => {
  const id = (new URLSearchParams(location.search).get('code') || '').trim();
  if (!/^[\w-]{5,40}$/.test(id)) return;
  const ACCESO = 'https://servicios-prd.mercadopublico.cl/v1/auth/publico';
  const ADJUNTOS = 'https://servicios-compra-agil.mercadopublico.cl/v1/adjuntos-compra-agil';
  const pedir = m => new Promise(ok => chrome.runtime.sendMessage(m, r => ok(r || { ok: false, error: chrome.runtime.lastError?.message || 'Sin respuesta de la extensión' })));
  const dormir = ms => new Promise(r => setTimeout(r, ms));
  await pedir({ tipo: 'ficha', id });
  const esPuente = (await pedir({ tipo: 'puente?' })).puente;   // lo pidió LicitAI: se trabaja sin esperar un clic
  const finPuente = datos => pedir({ tipo: 'puente-fin', datos });

  const panel = document.createElement('div');
  panel.id = 'licitai-panel';
  panel.className = 'lai-ficha';
  panel.innerHTML = '<div class="lai-cab"><b>Licit<span>AI</span></b><small></small></div><p class="lai-estado"></p><div class="lai-acc"><button type="button" class="lai-btn" hidden></button><a class="lai-abrir" target="_blank" rel="noopener" hidden>Abrir LicitAI</a></div>';
  const $ = s => panel.querySelector(s);
  $('.lai-cab small').textContent = id;
  const estado = (t, c = '') => { $('.lai-estado').textContent = t; $('.lai-estado').className = 'lai-estado ' + c; };
  const salir = (texto, clase, datos) => { estado(texto, clase); if (esPuente) finPuente(datos || (clase === 'mal' ? { error: texto } : { enviados: 0, total: 0, yaEstaban: true })); };
  document.body.prepend(panel);

  const info = await pedir({ tipo: 'api', ruta: `/licitaciones/${encodeURIComponent(id)}` });
  if (!info.ok) return salir(info.error || 'No se pudo consultar LicitAI.', 'mal');
  if (info.url) { $('.lai-abrir').href = info.url; $('.lai-abrir').hidden = false; }
  if (!info.datos.enListado) return salir('Esta Compra Ágil no está en tu listado de LicitAI. Agrégala con una palabra clave para poder enviar sus adjuntos.', 'mal');

  let token, archivos;
  try {
    const a = await (await fetch(ACCESO)).json();
    token = a?.payload?.access_token;
    if (!token) throw new Error('Mercado Público no entregó el acceso público.');
    const r = await fetch(`${ADJUNTOS}/listar/${encodeURIComponent(id)}`, { headers: { Authorization: 'Bearer ' + token } });
    if (!r.ok) throw new Error(`Mercado Público respondió ${r.status} al pedir la lista de adjuntos.`);
    archivos = ((await r.json())?.payload?.files || []).filter(f => f?.id && f?.nombreArchivo).map(f => ({ ref: String(f.id), nombre: String(f.nombreArchivo) }));
  } catch (e) { return salir(`No se pudo leer la lista de adjuntos: ${e.message}`, 'mal'); }

  pedir({ tipo: 'api', ruta: `/licitaciones/${encodeURIComponent(id)}/total/${archivos.length}`, metodo: 'POST' });
  if (!archivos.length) return salir('Esta Compra Ágil no tiene adjuntos publicados.', '', { enviados: 0, total: 0, yaEstaban: true });
  const ya = new Set(info.datos.documentos);
  let faltan = archivos.filter(f => !ya.has(f.nombre));
  if (!faltan.length) return salir(`Los ${archivos.length} adjunto(s) ya están en LicitAI.`, 'bien', { enviados: 0, total: archivos.length, yaEstaban: true });
  estado(`${archivos.length} adjunto(s) en esta Compra Ágil${ya.size ? `; ${archivos.length - faltan.length} ya están en LicitAI` : ''}.`);
  const boton = $('.lai-btn');
  boton.textContent = `Enviar ${faltan.length} adjunto(s) a LicitAI`;
  boton.hidden = false;

  /** Envía un archivo al proceso de fondo por partes; él lo sube a LicitAI. */
  function subir(f, blob) {
    return new Promise(async ok => {
      const canal = chrome.runtime.connect({ name: 'subir' });
      canal.onMessage.addListener(r => { ok(r); canal.disconnect(); });
      canal.onDisconnect.addListener(() => ok({ ok: false, error: 'Se cortó la comunicación con la extensión' }));
      canal.postMessage({ inicio: { id, nombre: f.nombre, tipo: 'Adjunto de Compra Ágil', tamano: `${Math.max(1, Math.round(blob.size / 1024))} KB` } });
      const bytes = new Uint8Array(await blob.arrayBuffer());
      const TROZO = 512 * 1024;
      for (let i = 0; i < bytes.length; i += TROZO) {
        let s = '';
        const parte = bytes.subarray(i, i + TROZO);
        for (let j = 0; j < parte.length; j += 0x8000) s += String.fromCharCode.apply(null, parte.subarray(j, j + 0x8000));
        canal.postMessage({ trozo: btoa(s) });
      }
      canal.postMessage({ fin: true });
    });
  }

  const enviar = async () => {
    boton.disabled = true;
    const total = faltan.length, fallas = [];
    let bien = 0;
    for (const [i, f] of faltan.entries()) {
      estado(`Enviando ${i + 1} de ${total}…`);
      if (esPuente) pedir({ tipo: 'puente-avance', datos: { texto: `Bajando ${i + 1} de ${total}: ${f.nombre}`, hechos: i, total } });
      try {
        const r = await fetch(`${ADJUNTOS}/descargar/${encodeURIComponent(f.ref)}`, { headers: { Authorization: 'Bearer ' + token } });
        if (!r.ok) throw new Error(`Mercado Público respondió ${r.status}`);
        if (/json|html/i.test(r.headers.get('content-type') || '')) throw new Error('Mercado Público no entregó el archivo');
        const s = await subir(f, await r.blob());
        if (!s.ok) throw new Error(s.error);
        bien++;
      } catch (e) { fallas.push(f.nombre); f.error = e.message; }
      // Sin apuro: una pausa corta entre archivos, como quien los baja a mano
      if (i < total - 1) await dormir(1200 + Math.random() * 1500);
    }
    if (bien) await pedir({ tipo: 'api', ruta: `/licitaciones/${encodeURIComponent(id)}/listo`, metodo: 'POST' });
    estado(bien === total ? `Listo: ${bien} adjunto(s) enviados a LicitAI.` : `${bien} de ${total} enviados. Faltó: ${faltan.filter(f => f.error).map(f => `${f.nombre} (${f.error})`).join('; ')}`, bien === total ? 'bien' : 'mal');
    faltan = faltan.filter(f => fallas.includes(f.nombre));
    boton.hidden = !faltan.length;
    boton.disabled = false;
    boton.textContent = 'Reintentar los que faltan';
    if (esPuente) finPuente(bien || !total ? { enviados: bien, total, fallas } : { error: `No se pudo bajar ningún adjunto: ${faltan[0]?.error || 'sin detalle'}` });
  };
  boton.addEventListener('click', enviar);
  if (esPuente) enviar();
})();
