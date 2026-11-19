// Ventana «Ver adjuntos» de Mercado Público. Agrega un panel de LicitAI que, con un clic, baja cada archivo con
// la sesión del usuario (el mismo botón «Ver» de cada fila) y lo envía a su cuenta de LicitAI.
(async () => {
  const filas = [...document.querySelectorAll('input[id^="DWNL_grdId_"][id$="_search"]')].map(boton => {
    const p = boton.id.replace(/_search$/, '');
    const t = s => (document.getElementById(`${p}_${s}`)?.textContent || '').replace(/\s+/g, ' ').trim();
    return { boton, nombre: t('File'), tipo: t('Type'), descripcion: t('Description'), tamano: t('FileLength'), fecha: t('AtcDateTime') };
  }).filter(f => f.nombre);
  const pedir0 = m => new Promise(ok => chrome.runtime.sendMessage(m, r => ok(r || {})));
  const esPuente = (await pedir0({ tipo: 'puente?' })).puente;   // lo pidió LicitAI: se trabaja sin esperar un clic
  const finPuente = datos => pedir0({ tipo: 'puente-fin', datos });
  if (!filas.length) { if (esPuente) finPuente({ error: 'Mercado Público no mostró adjuntos para esta licitación.' }); return; }

  const pedir = m => new Promise(ok => chrome.runtime.sendMessage(m, r => ok(r || { ok: false, error: chrome.runtime.lastError?.message || 'Sin respuesta de la extensión' })));
  const dormir = ms => new Promise(r => setTimeout(r, ms));
  // La ventana no muestra el ID de la licitación: lo recuerda la extensión desde la ficha que la abrió
  const id = (await pedir({ tipo: 'cual' })).id || (document.body.innerText.match(/\b\d{2,7}-\d{1,5}-[A-Z]{1,2}\d{2,3}\b/) || [])[0] || null;

  const panel = document.createElement('div');
  panel.id = 'licitai-panel';
  panel.innerHTML = `<div class="lai-cab"><b>Licit<span>AI</span></b><small></small></div><p class="lai-estado"></p><ul class="lai-lista" hidden></ul>
    <div class="lai-acc"><button type="button" class="lai-btn" hidden></button><a class="lai-abrir" target="_blank" rel="noopener" hidden>Abrir LicitAI</a></div>`;
  document.body.prepend(panel);
  const $ = s => panel.querySelector(s);
  const estado = (texto, clase = '') => { $('.lai-estado').textContent = texto; $('.lai-estado').className = 'lai-estado ' + clase; };
  $('.lai-cab small').textContent = id || '';

  const salir = (texto, clase) => { estado(texto, clase); if (esPuente) finPuente(clase === 'mal' ? { error: texto } : { enviados: 0, total: filas.length, yaEstaban: true }); };
  if (!id) return salir('No se pudo saber de qué licitación son estos adjuntos. Ábrelos desde la ficha de la licitación.', 'mal');
  const info = await pedir({ tipo: 'api', ruta: `/licitaciones/${encodeURIComponent(id)}` });
  if (!info.ok) return salir(info.error, 'mal');
  if (info.url) { $('.lai-abrir').href = info.url; $('.lai-abrir').hidden = false; }
  if (!info.datos.enListado) return salir('Esta licitación no está en tu listado de LicitAI. Agrégala con una palabra clave y vuelve a abrir esta ventana.', 'mal');

  pedir({ tipo: 'api', ruta: `/licitaciones/${encodeURIComponent(id)}/total/${filas.length}`, metodo: 'POST' });   // LicitAI muestra cuántos adjuntos hay
  const ya = new Set(info.datos.documentos);
  const faltan = filas.filter(f => !ya.has(f.nombre));
  if (!faltan.length) return salir(`Los ${filas.length} adjuntos ya están en LicitAI.`, 'bien');
  estado(`${filas.length} adjunto(s) en esta licitación${ya.size ? `; ${filas.length - faltan.length} ya están en LicitAI` : ''}.`);
  const boton = $('.lai-btn');
  boton.textContent = `Enviar ${faltan.length} adjunto(s) a LicitAI`;
  boton.hidden = false;

  /** Baja un archivo igual que al pulsar su botón «Ver»: el mismo formulario de la página, con ese botón. */
  async function bajar(fila) {
    const form = fila.boton.form;
    const datos = new URLSearchParams(new FormData(form));
    datos.append(fila.boton.name + '.x', '9');
    datos.append(fila.boton.name + '.y', '9');
    const r = await fetch(form.action, { method: 'POST', body: datos, credentials: 'include' });
    if (!r.ok) throw new Error(`Mercado Público respondió ${r.status}`);
    if (/text\/html/i.test(r.headers.get('content-type') || '') && !/attachment/i.test(r.headers.get('content-disposition') || '')) {
      throw new Error('Mercado Público no entregó el archivo (vuelve a abrir «Ver adjuntos»)');
    }
    return r.blob();
  }

  /** Envía un archivo al proceso de fondo por partes; él lo sube a LicitAI. */
  function subir(fila, blob) {
    return new Promise(async ok => {
      const canal = chrome.runtime.connect({ name: 'subir' });
      canal.onMessage.addListener(r => { ok(r); canal.disconnect(); });
      canal.onDisconnect.addListener(() => ok({ ok: false, error: 'Se cortó la comunicación con la extensión' }));
      canal.postMessage({ inicio: { id, nombre: fila.nombre, tipo: fila.tipo, descripcion: fila.descripcion, tamano: fila.tamano, fecha: fila.fecha } });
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
    const lista = $('.lai-lista');
    lista.hidden = false;
    lista.innerHTML = faltan.map(f => `<li><i></i><span></span></li>`).join('');
    [...lista.children].forEach((li, i) => { li.querySelector('span').textContent = faltan[i].nombre; });
    let bien = 0;
    for (const [i, fila] of faltan.entries()) {
      const li = lista.children[i];
      li.className = 'en-curso';
      estado(`Enviando ${i + 1} de ${faltan.length}…`);
      if (esPuente) pedir0({ tipo: 'puente-avance', datos: { texto: `Bajando ${i + 1} de ${faltan.length}: ${fila.nombre}`, hechos: i, total: faltan.length } });
      try {
        const blob = await bajar(fila);
        const r = await subir(fila, blob);
        if (!r.ok) throw new Error(r.error);
        li.className = 'bien';
        bien++;
      } catch (e) {
        li.className = 'mal';
        li.title = e.message;
        li.querySelector('span').textContent += ` — ${e.message}`;
      }
      // Sin apuro: una pausa corta entre archivos, como quien los baja a mano
      if (i < faltan.length - 1) await dormir(1200 + Math.random() * 1500);
    }
    const fin = bien ? await pedir({ tipo: 'api', ruta: `/licitaciones/${encodeURIComponent(id)}/listo`, metodo: 'POST' }) : null;
    const p = fin?.datos?.presupuesto;
    const monto = p ? ` Presupuesto: ${p.moneda === 'CLP' ? '$' : p.moneda + ' '}${Number(p.valor).toLocaleString('es-CL')}.` : '';
    estado(bien === faltan.length ? `Listo: ${bien} adjunto(s) enviados a LicitAI.${monto}` : `${bien} de ${faltan.length} enviados. Revisa los marcados en rojo.${monto}`, bien === faltan.length ? 'bien' : 'mal');
    boton.hidden = bien === faltan.length;
    boton.disabled = false;
    boton.textContent = 'Reintentar los que faltan';
    const total = faltan.length;
    const fallas = faltan.filter((f, i) => lista.children[i].className === 'mal').map((f, i) => f.nombre);
    if (bien !== total) faltan.splice(0, faltan.length, ...faltan.filter((f, i) => lista.children[i].className === 'mal'));
    if (esPuente) finPuente({ enviados: bien, total, fallas, presupuesto: p || null });
  };
  boton.addEventListener('click', enviar);
  if (esPuente) enviar();
})();
