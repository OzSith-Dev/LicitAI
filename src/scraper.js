import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import JSZip from 'jszip';
import { chromium } from 'playwright';
import {
  db, DATA_DIR, carpetaAdjuntos, getKeywords, getSettings, upsertLicitacion, updateFicha, actualizarLicitacion,
  setProceso, upsertDocumento, getDocumento, registrarProcesoBusqueda, estaEnPapelera,
} from './db.js';
import { orgId } from './contexto.js';
import { driveEnabled, ensureLicitacionFolder, uploadFile } from './drive.js';
import { actualizarPresupuesto, ETIQUETA_CONFIANZA } from './presupuesto.js';
import { terminosDe, cumple } from './texto.js';
import { pendientesDeAdjuntos, soloContarAdjuntos } from './catalogo.js';

const BASE = process.env.MP_BASE || 'https://www.mercadopublico.cl';   // MP_BASE: solo para probar contra el simulador local
const SEARCH_PAGE = `${BASE}/Home/BusquedaLicitacion`;
// El bot se presenta con la versión REAL de su navegador. Mercado Público pide a Google reCAPTCHA una
// puntuación del visitante antes de mostrar los adjuntos, y una identidad que no calza con el navegador la
// hunde (medido el 18-11-2026: declarando Chrome 141 sobre un motor 156, puntuación 0,2 y página 403; con la
// versión real, 0,8 y pasa). Por eso la versión se toma del propio navegador y no queda escrita aquí.
// Solo se quita la marca "HeadlessChrome", con la que el sitio no carga ni la ficha.
const userAgentDe = version => `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${String(version).split('.')[0]}.0.0.0 Safari/537.36`;
const ESTADO_PUBLICADA = '5';
const ORDEN_ULTIMAS_PUBLICADAS = '3';
const POR_PAGINA = 10;
const MAX_PAGINAS = 40;   // tope de páginas revisadas por palabra clave (400 resultados)

const sleep = ms => new Promise(r => setTimeout(r, ms));
// Pausa al azar entre `min` y `max` segundos, como haría una persona; devuelve los segundos esperados.
async function pausaAleatoria({ min, max }, extraMs = 0) {
  const segundos = min + Math.random() * (max - min);
  await sleep(segundos * 1000 + extraMs);
  return segundos + extraMs / 1000;
}
const fmtMonto = r => `${r.moneda === 'CLP' ? '$' : r.moneda + ' '}${r.valor.toLocaleString('es-CL')}`;

async function presupuesto(id, log) {
  try {
    const { resultado, nota } = await actualizarPresupuesto(id, log);
    if (resultado) log(`   💰 Presupuesto: ${fmtMonto(resultado)} (${resultado.fuente}, ${ETIQUETA_CONFIANZA[resultado.confianza] || resultado.confianza})${nota ? ' · ' + nota : ''}`);
    else log(`   💰 Presupuesto no encontrado${nota ? ' · ' + nota : ''}`);
    return Boolean(resultado);
  } catch (e) {
    log(`   ✗ Presupuesto: ${e.message}`);
    return false;
  }
}
const safeName = s => s.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 150);

// "16/10/2026" -> "2026-10-16" ; "19-10-2026 15:00:00" -> "2026-10-19T15:00:00"
function toIso(s) {
  const m = s?.match(/(\d{2})[/-](\d{2})[/-](\d{4})(?:\s+(\d{2}:\d{2}(?::\d{2})?))?/);
  if (!m) return null;
  return `${m[3]}-${m[2]}-${m[1]}${m[4] ? 'T' + (m[4].length === 5 ? m[4] + ':00' : m[4]) : ''}`;
}

function launchOptions(conPantalla = false) {
  const env = { ...process.env };
  const localLibs = path.resolve('.chromium-libs/root/usr/lib/x86_64-linux-gnu');
  if (fs.existsSync(localLibs)) env.LD_LIBRARY_PATH = [localLibs, env.LD_LIBRARY_PATH].filter(Boolean).join(':');
  return { headless: conPantalla ? false : process.env.HEADLESS !== 'false', env, args: ['--disable-blink-features=AutomationControlled'] };
}

// El navegador completo necesita una pantalla. En un servidor no la hay: se levanta una virtual (Xvfb) la
// primera vez y queda para las siguientes. Devuelve false si no se puede (falta Xvfb): el bot usa el reducido.
let pantallaVirtual = null;
async function asegurarPantalla() {
  if (process.env.DISPLAY || process.env.WAYLAND_DISPLAY) return true;
  if (!pantallaVirtual) {
    pantallaVirtual = await new Promise(ok => {
      const x = spawn('Xvfb', [':99', '-screen', '0', '1366x768x24', '-nolisten', 'tcp'], { stdio: 'ignore' });
      x.on('error', () => ok(null));
      x.on('exit', () => { pantallaVirtual = null; });
      setTimeout(() => ok(x.exitCode === null ? x : null), 1200);
    });
  }
  if (!pantallaVirtual) return false;
  process.env.DISPLAY = ':99';
  return true;
}

/**
 * Abre el navegador del bot según los ajustes de la empresa. Dos opciones independientes, para medir cuál
 * mejora la puntuación de la verificación de adjuntos:
 *   - navegador 'completo': Chromium completo con pantalla, sin tocar el User-Agent (no hay nada que ocultar).
 *     'reducido' (por defecto): Chromium sin pantalla, declarando su versión real.
 *   - perfil persistente: conserva cookies y caché entre visitas, como el navegador de alguien que vuelve,
 *     en vez de aparecer cada vez como un visitante nuevo. Un perfil por empresa.
 * Devuelve { context, cerrar }.
 */
export async function abrirNavegador(s, log) {
  let completo = s.navegador === 'completo';
  if (completo && !(await asegurarPantalla())) { log('El navegador completo necesita Xvfb y no está instalado: se usa el reducido.'); completo = false; }
  const opciones = { acceptDownloads: true, locale: 'es-CL' };
  if (s.perfilNavegador === 'true') {
    // En modo reducido hay que conocer la versión antes de abrir el perfil, para declararla en el User-Agent
    if (!completo) { const b = await chromium.launch(launchOptions()); opciones.userAgent = userAgentDe(b.version()); await b.close(); }
    const dir = path.join(DATA_DIR, 'perfil-navegador', `org-${orgId()}-${completo ? 'completo' : 'reducido'}`);
    fs.mkdirSync(dir, { recursive: true });
    const context = await chromium.launchPersistentContext(dir, { ...launchOptions(completo), ...opciones });
    log(`Navegador ${completo ? 'completo' : 'reducido'} con perfil persistente (${(await context.cookies()).length} cookies guardadas de visitas anteriores)`);
    return { context, cerrar: () => context.close() };
  }
  const browser = await chromium.launch(launchOptions(completo));
  if (!completo) opciones.userAgent = userAgentDe(browser.version());
  if (completo) log('Navegador completo');
  return { context: await browser.newContext(opciones), cerrar: () => browser.close() };
}

/** Abre el buscador y devuelve el iframe donde vive la búsqueda de licitaciones. */
async function openSearch(page) {
  await page.goto(SEARCH_PAGE, { waitUntil: 'domcontentloaded', timeout: 60000 });
  for (let i = 0; i < 60; i++) {
    const frame = page.frames().find(f => f.url().includes('/BuscarLicitacion?'));
    if (frame) {
      await frame.waitForLoadState('domcontentloaded');
      await frame.waitForFunction(() => window.jQuery && window.$.Busqueda, null, { timeout: 30000 }).catch(() => {});
      return frame;
    }
    await sleep(500);
  }
  throw new Error('No se encontró el buscador de licitaciones en la página.');
}

/** Ejecuta la misma búsqueda que hace el buscador del sitio y parsea las tarjetas de resultado. */
async function buscar(frame, keyword, pagina) {
  return frame.evaluate(async ({ keyword, pagina, estado, orden, porPagina }) => {
    const body = {
      textoBusqueda: keyword, idEstado: estado, codigoRegion: '-1', idTipoLicitacion: '-1',
      fechaInicio: null, fechaFin: null, registrosPorPagina: String(porPagina), idTipoFecha: [],
      idOrden: orden, compradores: [], garantias: null, rubros: [], proveedores: [],
      montoEstimadoTipo: [0], esPublicoMontoEstimado: null, pagina,
    };
    const res = await fetch('/BuscarLicitacion/Home/Buscar', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=UTF-8', 'X-Requested-With': 'XMLHttpRequest' },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`Búsqueda HTTP ${res.status}`);
    const doc = new DOMParser().parseFromString(await res.text(), 'text/html');
    const clean = el => (el?.textContent || '').replace(/\s+/g, ' ').trim();
    const total = clean(doc.querySelector('.n-result')).replace(/\D/g, '');
    const items = [...doc.querySelectorAll('.lic-bloq-wrap')].map(card => {
      const cols = [...card.querySelectorAll('.lic-block-body .col-md-4')];
      const col = label => cols.find(c => clean(c.querySelector('p')).toLowerCase().startsWith(label));
      const onclick = card.querySelector('a[onclick*="verFicha"]')?.getAttribute('onclick') || '';
      const cierreCol = col('fecha de cierre');
      return {
        id: clean(card.querySelector('.id-licitacion span')),
        nombre: clean(card.querySelector('h2')),
        descripcion: clean(card.querySelector('.lic-block-body p.text-weight-light')),
        estado: clean(card.querySelector('.estado-texto')),
        monto: clean(col('monto')?.querySelector('span')),
        fecha_publicacion: clean(col('fecha de publicación')?.querySelector('span')),
        fecha_cierre: clean(cierreCol?.querySelector('span')),
        dias_cierre: clean(cierreCol?.querySelectorAll('span')[1]).replace(/[()]/g, ''),
        organismo: clean(card.querySelector('.lic-bloq-footer strong')),
        url_ficha: (onclick.match(/verFicha\('([^']+)'/) || [])[1] || null,
      };
    });
    return { total: Number(total) || 0, items };
  }, { keyword, pagina, estado: ESTADO_PUBLICADA, orden: ORDEN_ULTIMAS_PUBLICADAS, porPagina: POR_PAGINA });
}

/** Abre la ficha como ventana emergente (igual que al hacer clic en el resultado); sin buscador, va directo. */
async function abrirFicha(context, frame, url) {
  const httpsUrl = url.replace(/^http:\/\/www\.mercadopublico/, 'https://www.mercadopublico');
  if (frame) try {
    const [popup] = await Promise.all([
      context.waitForEvent('page', { timeout: 15000 }),
      frame.evaluate(u => window.$.Busqueda.verFicha(u), url),
    ]);
    await popup.waitForLoadState('domcontentloaded', { timeout: 60000 });
    if (popup.url().includes('DetailsAcquisition')) return popup;
    await popup.close();
  } catch { /* si el popup falla, abrimos la ficha directamente */ }
  const page = await context.newPage();
  await page.goto(httpsUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
  return page;
}

async function leerFicha(page) {
  await page.waitForSelector('#lblNumLicitacion', { timeout: 30000 });
  return page.evaluate(() => {
    const t = id => (document.getElementById(id)?.textContent || '').replace(/\s+/g, ' ').trim();
    const resp = document.getElementById('lnkResponsable');
    const contador = document.getElementById('lblContadorCierre');
    const detalle = {};
    for (const el of document.querySelectorAll('[id^="lblFicha"][id*="Titulo"]')) {
      const valueId = el.id.replace('Titulo', '');
      const label = t(el.id).replace(/:$/, '');
      const value = t(valueId);
      if (label && value) detalle[label] = value;
    }
    return {
      responsable: resp ? resp.textContent.trim() : t('lblResponsable'),
      responsable_url: resp?.href || null,
      cierre: t('lblCierre'),
      dias_cierre: contador ? (contador.parentElement?.textContent || '').replace(/\s+/g, ' ').trim() : null,
      estado: t('lblFicha1Estado') || null,
      tipo: t('lblFicha1Tipo'),
      region: t('lblFicha2Region'),
      detalle,
      tieneAdjuntos: Boolean(document.getElementById('imgAdjuntos')),
    };
  });
}

export class SitioBloqueado extends Error {}
class DescargaCancelada extends Error {}
const MSG_BLOQUEO = 'Mercado Público bloqueó los adjuntos (403, verificación anti-bots); se reintentará en la próxima ejecución.';

/**
 * Abre "Ver adjuntos". El sitio usa siempre el nombre de ventana 'MercadoPublico': si una ventana
 * con ese nombre queda abierta, los clics siguientes la reutilizan y no se abre ninguna nueva.
 * Por eso quien llama debe cerrarla siempre.
 */
async function abrirAdjuntos(context, ficha) {
  try {
    const [popup] = await Promise.all([
      context.waitForEvent('page', { timeout: 15000 }),
      ficha.click('#imgAdjuntos'),
    ]);
    return popup;
  } catch {
    // Respaldo: abrir directamente la URL que el botón pasa a window.open
    const href = await ficha.evaluate(() => {
      const m = (document.getElementById('imgAdjuntos')?.getAttribute('onclick') || '').match(/open\('([^']+)'/);
      return m ? new URL(m[1], location.href).href : null;
    });
    if (!href) throw new Error('No se encontró el enlace "Ver adjuntos".');
    const page = await context.newPage();
    await page.goto(href, { referer: ficha.url(), waitUntil: 'domcontentloaded', timeout: 60000 });
    return page;
  }
}

/**
 * "Ver adjuntos": abre la ventana de anexos y descarga uno a uno con "Ver Anexo". Con `soloContar`, anota cuántos
 * documentos hay (el único lugar donde Mercado Público informa el total) y cierra la ventana sin descargar nada.
 */
async function descargarAdjuntos(context, ficha, lic, log, espera, anotarVerificacion = () => {}, soloContar = false) {
  // Antes de mostrar los adjuntos, el sitio consulta a reCAPTCHA y devuelve la puntuación que obtuvo el bot
  // ({"valid":true,"score":0.8}). Se anota en cada intento: es el dato para saber qué ritmo tolera el sitio.
  let verificacion = null;
  const oir = r => { if (/ViewAttachment\.aspx\?ajax=1/i.test(r.url())) r.text().then(t => { verificacion = JSON.parse(t); }).catch(() => {}); };
  context.on('response', oir);
  const popup = await abrirAdjuntos(context, ficha);
  try {
    // ViewAttachment.aspx redirige a ViewAttachmentLC.aspx: esperamos la página final.
    await popup.waitForLoadState('networkidle', { timeout: 60000 }).catch(() => {});
    context.off('response', oir);
    const bloqueada = popup.url().includes('403');
    const puntuacion = typeof verificacion?.score === 'number' ? verificacion.score : null;
    log(`   Verificación de Mercado Público: ${puntuacion === null ? 'puntuación no informada' : `puntuación ${puntuacion}`} (${bloqueada ? 'rechazada' : 'aceptada'})`);
    anotarVerificacion({ id: lic.id, hora: new Date().toLocaleTimeString('es-CL', { hour12: false }), puntuacion, aceptada: !bloqueada });
    if (bloqueada) throw new SitioBloqueado(MSG_BLOQUEO);
    await popup.waitForSelector('#DWNL_grdId, #lblTableTitleAttachment', { timeout: 30000 }).catch(() => {});

    const filas = await popup.evaluate(() => {
      const t = el => (el?.textContent || '').replace(/\s+/g, ' ').trim();
      return [...document.querySelectorAll('input[id^="DWNL_grdId_"][id$="_search"]')].map(btn => {
        const prefix = btn.id.replace(/_search$/, '');
        return {
          boton: btn.id,
          nombre: t(document.getElementById(`${prefix}_File`)),
          tipo: t(document.getElementById(`${prefix}_Type`)),
          descripcion: t(document.getElementById(`${prefix}_Description`)),
          tamano: t(document.getElementById(`${prefix}_FileLength`)),
          fecha_subida: t(document.getElementById(`${prefix}_AtcDateTime`)),
        };
      });
    });
    log(`   ${filas.length} adjunto(s) encontrados`);
    actualizarLicitacion(lic.id, { adjuntos_total: filas.length });
    if (soloContar) return [];

    const dir = path.join(carpetaAdjuntos(), safeName(lic.id));
    fs.mkdirSync(dir, { recursive: true });
    const descargados = [];
    for (const fila of filas) {
      const archivo = path.join(dir, safeName(fila.nombre || fila.boton));
      const previo = getDocumento(lic.id, fila.nombre);
      if (previo?.local_path && fs.existsSync(previo.local_path)) {
        descargados.push({ ...fila, local_path: previo.local_path, drive_url: previo.drive_url });
        continue;
      }
      try {
        const [download] = await Promise.all([
          popup.waitForEvent('download', { timeout: 120000 }),
          popup.click(`#${fila.boton}`),
        ]);
        await download.saveAs(archivo);
        log(`   ↓ ${fila.nombre} (${fila.tamano})`);
        upsertDocumento({ licitacion_id: lic.id, ...fila, local_path: archivo, error: null });
        descargados.push({ ...fila, local_path: archivo });
      } catch (e) {
        log(`   ✗ ${fila.nombre}: ${e.message.split('\n')[0]}`);
        upsertDocumento({ licitacion_id: lic.id, ...fila, error: `Descarga: ${e.message.split('\n')[0]}` });
      }
      // Pausa al azar más un extra proporcional al tamaño (+1 s cada 5 MB, máx. 10 s)
      const kb = Number(String(fila.tamano).replace(/\D/g, '')) || 0;
      await pausaAleatoria(espera, Math.min(10000, kb / 5));
    }
    return descargados;
  } finally {
    await popup.close().catch(() => {});
  }
}

/* ---------- Descarga asistida: todos los adjuntos en un ZIP, con el texto de la imagen que escribe el usuario ---------- */

const MAX_ZIP_KB = 18000;        // el sitio no deja bajar más de 20.480 KB por vez: se arman grupos bajo ese tope
const INTENTOS_TEXTO = 3;        // veces que se vuelve a pedir el texto si el sitio no lo acepta
export const OTRA_IMAGEN = '\u0000otra';   // respuesta del usuario cuando la imagen no se lee: se pide una nueva

// Nombres dentro del ZIP de Mercado Público: no vienen marcados como UTF-8 (un «°» o una «ó» llegan como un
// solo byte) y traen un número de orden delante y los espacios cambiados por «_»: "3-Anexo_N°2_Programa.docx".
const nombreEnZip = bytes => { try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return new TextDecoder('windows-1252').decode(bytes); } };
const sinAdornos = t => String(t).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
/** Fila de la tabla de adjuntos que corresponde a un archivo del ZIP (para conservar su nombre original y sus datos). */
export function filaDelZip(nombre, grupo) {
  const sinNumero = nombre.replace(/^\d+-/, '');
  const clave = sinAdornos(sinNumero);
  const exacta = grupo.find(f => f.nombre === nombre) || grupo.find(f => sinAdornos(f.nombre) === clave) || grupo.find(f => sinAdornos(f.nombre) === sinAdornos(nombre));
  if (exacta) return exacta;
  // Si el nombre no calza (caracteres que el sitio reemplazó), vale el número de orden cuando la extensión coincide
  const n = Number((nombre.match(/^(\d+)-/) || [])[1]);
  const ext = t => (String(t).match(/\.([a-z0-9]{1,5})$/i) || [])[1]?.toLowerCase();
  const porOrden = n >= 1 ? grupo[n - 1] : null;
  return porOrden && ext(porOrden.nombre) === ext(nombre) ? porOrden : null;
}

/**
 * Baja los adjuntos con "Descargar seleccionados": una sola descarga por grupo en vez de un clic por archivo.
 * Ese botón exige escribir el texto de una imagen; el bot NO lo lee: `pedirTexto(imagenPngBase64, mensaje)`
 * se lo muestra al usuario y devuelve lo que escribió (null si canceló o no respondió a tiempo).
 */
export async function descargarEnZip(context, ficha, lic, log, pedirTexto, anotarVerificacion = () => {}) {
  let verificacion = null;
  const oir = r => { if (/ViewAttachment\.aspx\?ajax=1/i.test(r.url())) r.text().then(t => { verificacion = JSON.parse(t); }).catch(() => {}); };
  context.on('response', oir);
  const popup = await abrirAdjuntos(context, ficha);
  try {
    await popup.waitForLoadState('networkidle', { timeout: 60000 }).catch(() => {});
    context.off('response', oir);
    const bloqueada = popup.url().includes('403');
    const puntuacion = typeof verificacion?.score === 'number' ? verificacion.score : null;
    log(`   Verificación de Mercado Público: ${puntuacion === null ? 'puntuación no informada' : `puntuación ${puntuacion}`} (${bloqueada ? 'rechazada' : 'aceptada'})`);
    anotarVerificacion({ id: lic.id, hora: new Date().toLocaleTimeString('es-CL', { hour12: false }), puntuacion, aceptada: !bloqueada });
    if (bloqueada) throw new SitioBloqueado(MSG_BLOQUEO);
    await popup.waitForSelector('#DWNL_grdId, #lblTableTitleAttachment', { timeout: 30000 }).catch(() => {});

    const leerFilas = () => popup.evaluate(() => {
      const t = el => (el?.textContent || '').replace(/\s+/g, ' ').trim();
      return [...document.querySelectorAll('input[id^="DWNL_grdId_"][id$="_search"]')].map(btn => {
        const prefix = btn.id.replace(/_search$/, '');
        return { casilla: `${prefix}_chk`, boton: btn.id, nombre: t(document.getElementById(`${prefix}_File`)), tipo: t(document.getElementById(`${prefix}_Type`)),
          descripcion: t(document.getElementById(`${prefix}_Description`)), tamano: t(document.getElementById(`${prefix}_FileLength`)), fecha_subida: t(document.getElementById(`${prefix}_AtcDateTime`)) };
      });
    });
    const filas = await leerFilas();
    log(`   ${filas.length} adjunto(s) encontrados`);
    actualizarLicitacion(lic.id, { adjuntos_total: filas.length });
    if (soloContar) return [];
    if (!filas.length) return [];
    const kb = f => Number(String(f.tamano).replace(/\D/g, '')) || 0;
    const dir = path.join(carpetaAdjuntos(), safeName(lic.id));
    fs.mkdirSync(dir, { recursive: true });
    const descargados = [];
    const guardar = (fila, archivo) => { upsertDocumento({ licitacion_id: lic.id, ...fila, local_path: archivo, error: null }); descargados.push({ ...fila, local_path: archivo }); };

    // Los que ya están en disco no se bajan de nuevo; los que superan el tope van aparte, con su botón "Ver"
    const faltan = [];
    for (const f of filas) {
      const previo = getDocumento(lic.id, f.nombre);
      if (previo?.local_path && fs.existsSync(previo.local_path)) descargados.push({ ...f, local_path: previo.local_path, drive_url: previo.drive_url });
      else faltan.push(f);
    }
    const grandes = faltan.filter(f => kb(f) > MAX_ZIP_KB);
    const grupos = [];
    for (const f of faltan.filter(x => kb(x) <= MAX_ZIP_KB)) {
      const g = grupos.at(-1);
      if (g && g.reduce((n, x) => n + kb(x), 0) + kb(f) <= MAX_ZIP_KB) g.push(f); else grupos.push([f]);
    }
    // El sitio pregunta "la descarga supera los 10.240 KB, ¿desea continuar?": se acepta. Otros avisos se guardan.
    let aviso = '';
    popup.on('dialog', d => { aviso = d.message(); d.accept().catch(() => {}); });

    for (const [i, grupo] of grupos.entries()) {
      const etiqueta = grupos.length > 1 ? ` (grupo ${i + 1} de ${grupos.length})` : '';
      let listo = false, mensaje = '';
      for (let intento = 1; intento <= INTENTOS_TEXTO && !listo; intento++) {
        // Marcar solo los archivos de este grupo (los id de las casillas no cambian entre recargas de la página)
        await popup.evaluate(ids => { for (const c of document.querySelectorAll('input[id^="DWNL_grdId_"][id$="_chk"]')) c.checked = ids.includes(c.id); }, grupo.map(f => f.casilla));
        const img = popup.locator('img[src*="Captcha.aspx"]').first();
        await img.waitFor({ state: 'visible', timeout: 20000 });
        const png = (await img.screenshot()).toString('base64');
        log(`   Esperando que escribas el texto de la imagen${etiqueta}${intento > 1 ? ` (intento ${intento})` : ''}`);
        const texto = await pedirTexto(png, `${grupo.length} archivo(s), ${Math.round(grupo.reduce((n, x) => n + kb(x), 0) / 1024 * 10) / 10} MB${etiqueta}.${mensaje ? ' ' + mensaje : ''}`);
        if (texto === null) throw new DescargaCancelada('Descarga cancelada: no se escribió el texto de la imagen.');
        if (texto === OTRA_IMAGEN) {
          await Promise.all([popup.waitForLoadState('load').catch(() => {}), popup.getByText('Generar nuevo código').click()]);
          await popup.waitForTimeout(1200);
          intento--; mensaje = '';
          continue;
        }
        await popup.fill('input[name="DWNL$ctl10"]', texto.trim());
        aviso = '';
        const espera = popup.waitForEvent('download', { timeout: 60000 }).catch(() => null);
        await popup.click('input[name="DWNL$ctl11"]');
        const descarga = await espera;
        if (!descarga) {
          // Sin descarga: lo habitual es que el texto no coincida. La página se recarga con otra imagen.
          await popup.waitForLoadState('load', { timeout: 20000 }).catch(() => {});
          mensaje = aviso ? `Mercado Público respondió: «${aviso.slice(0, 160)}».` : 'Mercado Público no aceptó el texto. Prueba con la imagen nueva.';
          log(`   ✗ ${mensaje}`);
          continue;
        }
        const tmp = path.join(dir, `.descarga-${Date.now()}`);
        await descarga.saveAs(tmp);
        const nombreBajado = descarga.suggestedFilename() || '';
        const datos = fs.readFileSync(tmp);
        const esZip = datos.subarray(0, 2).toString('latin1') === 'PK';
        if (esZip && !(grupo.length === 1 && /\.zip$/i.test(grupo[0].nombre))) {
          // Cada archivo del ZIP se guarda por separado, asociado a su fila de la tabla cuando el nombre coincide
          const zip = await JSZip.loadAsync(datos, { decodeFileName: nombreEnZip });
          const dentro = Object.values(zip.files).filter(z => !z.dir);
          for (const z of dentro) {
            const base = z.name.split('/').pop();
            const fila = filaDelZip(base, grupo) || { nombre: base, tipo: null, descripcion: null, tamano: null, fecha_subida: null };
            const archivo = path.join(dir, safeName(fila.nombre || base));
            fs.writeFileSync(archivo, await z.async('nodebuffer'));
            guardar(fila, archivo);
          }
          fs.rmSync(tmp, { force: true });
          log(`   ↓ ${dentro.length} archivo(s) en una sola descarga (${Math.round(datos.length / 1024)} KB)${etiqueta}`);
        } else {
          // Un solo archivo seleccionado puede llegar sin comprimir
          const fila = grupo.length === 1 ? grupo[0] : { nombre: nombreBajado || `adjuntos-${i + 1}`, tipo: null, descripcion: null, tamano: null, fecha_subida: null };
          const archivo = path.join(dir, safeName(fila.nombre));
          fs.renameSync(tmp, archivo);
          guardar(fila, archivo);
          log(`   ↓ ${fila.nombre} (${Math.round(datos.length / 1024)} KB)`);
        }
        listo = true;
      }
      if (!listo) { log(`   ✗ No se pudo bajar${etiqueta}: el texto de la imagen no fue aceptado en ${INTENTOS_TEXTO} intentos.`); for (const f of grupo) upsertDocumento({ licitacion_id: lic.id, ...f, error: 'Descarga: el texto de la imagen no fue aceptado' }); }
    }
    // Archivos demasiado grandes para "Descargar seleccionados": su botón "Ver" no pide el texto
    for (const f of grandes) {
      try {
        const [d] = await Promise.all([popup.waitForEvent('download', { timeout: 180000 }), popup.click(`#${f.boton}`)]);
        const archivo = path.join(dir, safeName(f.nombre || f.boton));
        await d.saveAs(archivo);
        guardar(f, archivo);
        log(`   ↓ ${f.nombre} (${f.tamano}), aparte por su tamaño`);
      } catch (e) {
        log(`   ✗ ${f.nombre}: ${e.message.split('\n')[0]}`);
        upsertDocumento({ licitacion_id: lic.id, ...f, error: `Descarga: ${e.message.split('\n')[0]}` });
      }
    }
    return descargados;
  } finally {
    await popup.close().catch(() => {});
  }
}

async function subirADrive(lic, docs, log) {
  const pendientes = docs.filter(d => !d.drive_url);
  if (!driveEnabled() || pendientes.length === 0) return null;
  const folder = await ensureLicitacionFolder(safeName(`${lic.id} - ${lic.nombre}`).slice(0, 120));
  let ok = 0;
  for (const d of pendientes) {
    try {
      const f = await uploadFile(d.local_path, folder.id);
      upsertDocumento({ licitacion_id: lic.id, ...d, drive_id: f.id, drive_url: f.webViewLink, error: null });
      ok++;
    } catch (e) {
      log(`   ✗ Drive ${d.nombre}: ${e.message}`);
      upsertDocumento({ licitacion_id: lic.id, ...d, error: `Drive: ${e.message}` });
    }
  }
  log(`   ☁ ${ok} de ${pendientes.length} subido(s) a Drive`);
  return folder.webViewLink;
}

/** Sube a Drive cualquier documento descargado que aún no esté allí (p. ej. de antes de conectar Drive). */
async function sincronizarDrive(log) {
  if (!driveEnabled()) return;
  const docs = db.prepare(`
    SELECT d.*, l.nombre AS lic_nombre FROM documentos d JOIN licitaciones l ON l.org_id = d.org_id AND l.id = d.licitacion_id
    WHERE d.org_id = ? AND d.local_path IS NOT NULL AND d.drive_url IS NULL
  `).all(orgId()).filter(d => fs.existsSync(d.local_path));
  if (docs.length === 0) return;
  log(`Sincronizando ${docs.length} documento(s) pendientes con Drive`);
  const porLic = Map.groupBy(docs, d => d.licitacion_id);
  for (const [id, lista] of porLic) {
    const folderUrl = await subirADrive({ id, nombre: lista[0].lic_nombre }, lista, log);
    if (folderUrl) actualizarLicitacion(id, { drive_folder_url: folderUrl });
  }
}

/**
 * Ejecuta el bot completo. `log(msg)` recibe el progreso; `shouldStop()` permite cancelar.
 * Devuelve un resumen { encontradas, nuevas, procesadas, documentos, errores }.
 */
/**
 * @param asistida    id de una licitación: baja solo sus adjuntos, en ZIP, pidiendo al usuario el texto de la imagen
 * @param pedirTexto  (imagenPngBase64, mensaje) => Promise<string|null>; obligatorio con `asistida`
 */
export async function runBot({ log = console.log, shouldStop = () => false, progreso = () => {}, asistida = null, pedirTexto = null } = {}) {
  const keywords = getKeywords();
  const s = getSettings();
  // Modo API: las licitaciones ya llegaron por la API de Mercado Público (catalogo.js); el bot no busca,
  // solo baja los adjuntos de un tramo de las pendientes, empezando por las que cierran antes.
  const modoApi = s.fuenteDatos === 'api' || Boolean(asistida);
  if (!modoApi && keywords.length === 0) throw new Error('No hay palabras clave configuradas.');
  const maxPorKeyword = Math.max(1, Number(s.maxPorKeyword) || 20);
  const reprocesar = s.reprocesar === 'true';
  const espera = { min: Math.max(0, Number(s.esperaMin) || 0), max: 0 };
  espera.max = Math.max(espera.min, Number(s.esperaMax) || 0);
  // procesadas = fichas leídas y adjuntos descargados; pendientes = ficha leída pero adjuntos bloqueados
  const resumen = { encontradas: 0, nuevas: 0, fichas: 0, procesadas: 0, pendientes: 0, documentos: 0, conPresupuesto: 0, errores: 0, enPapelera: 0 };
  const omitidas = new Set();   // ids en la papelera: no se vuelven a capturar

  let tramo = [];
  let contar = false;   // tramo que solo cuenta los documentos de cada licitación, sin descargarlos
  if (asistida) {
    if (!pedirTexto) throw new Error('La descarga asistida necesita a alguien que escriba el texto de la imagen.');
    const l = db.prepare('SELECT id, nombre, url_ficha FROM licitaciones WHERE org_id = ? AND id = ?').get(orgId(), asistida);
    if (!l) throw new Error('La licitación no existe.');
    tramo = [l];
    resumen.encontradas = 1;
    resumen.enCola = 0;
    log(`Descarga de adjuntos de ${l.id} con el texto de la imagen`);
  } else if (modoApi) {
    contar = soloContarAdjuntos();
    const pendientes = pendientesDeAdjuntos();
    tramo = pendientes.slice(0, Math.max(1, Number(s.adjuntosPorTramo) || 8));
    resumen.encontradas = tramo.length;
    resumen.enCola = pendientes.length - tramo.length;
    if (!tramo.length) { log(contar ? 'Todas las licitaciones ya tienen su cantidad de documentos.' : 'No hay adjuntos pendientes: las licitaciones y su estado se actualizan solos por la API.'); return resumen; }
    log(contar ? `Tramo para contar los documentos de ${tramo.length} licitación(es), sin descargarlos${resumen.enCola ? ` (quedan ${resumen.enCola} para los próximos tramos)` : ''}`
      : `Tramo de ${tramo.length} licitación(es) con adjuntos pendientes${resumen.enCola ? ` (quedan ${resumen.enCola} para los próximos tramos)` : ''}`);
  }

  // Sin "modo sigiloso": los datos que inventaba (tarjeta gráfica, plugins, versión) eran justo lo que delataba al bot
  const { context, cerrar } = await abrirNavegador(s, log);
  try {
    const porId = new Map(tramo.map(l => [l.id, l]));
    // El buscador se abre también en modo API, aunque no se busque: la ficha y sus adjuntos se abren desde
    // él igual que lo haría una persona (mismo recorrido de siempre). Si no carga, se va directo a la ficha.
    const page = await context.newPage();
    log(`Abriendo ${SEARCH_PAGE}`);
    let frame = null;
    try { frame = await openSearch(page); } catch (e) { if (!modoApi) throw e; log('   El buscador no cargó; las fichas se abren directo por su código.'); }

    // 1) Búsqueda por cada palabra clave (Publicadas, últimas publicadas primero). Solo sin la API.
    for (const kw of modoApi ? [] : keywords) {
      if (shouldStop()) break;
      // La paginación del buscador empieza en 1 (pedir la 0 devuelve lo mismo que la 1).
      let pagina = 1, total = 0, revisados = 0;
      const vistos = new Set();
      const revisadosIds = new Set();
      const terminos = terminosDe(kw);
      while (vistos.size < maxPorKeyword && pagina <= MAX_PAGINAS) {
        const r = await buscar(frame, terminos.join(' '), pagina);
        total = r.total;
        let nuevos = 0;
        for (const it of r.items) {
          if (vistos.size >= maxPorKeyword) break;
          if (!it.id || revisadosIds.has(it.id)) continue;
          revisadosIds.add(it.id);
          nuevos++;
          if (!/publicada/i.test(it.estado) || !cumple(terminos, it)) continue;
          vistos.add(it.id);
          if (estaEnPapelera(it.id)) {
            if (!omitidas.has(it.id)) log(`⊘ ${it.id} omitida: está en la papelera (restáurala para volver a procesarla)`);
            omitidas.add(it.id);
            continue;
          }
          if (!porId.has(it.id)) porId.set(it.id, it);
          upsertLicitacion({
            ...it, keyword: kw,
            fecha_publicacion: toIso(it.fecha_publicacion), fecha_cierre: toIso(it.fecha_cierre),
          });
        }
        if (r.items.length < POR_PAGINA || nuevos === 0 || pagina * POR_PAGINA >= total) break;
        pagina++;
        await pausaAleatoria(espera);
      }
      revisados = revisadosIds.size;
      log(`"${kw}": ${vistos.size} licitaciones publicadas con todas las palabras (${terminos.join(' + ')}; revisadas ${revisados} de ${total} resultados)`);
      registrarProcesoBusqueda(kw, vistos.size);
    }
    if (!modoApi) resumen.encontradas = porId.size;
    resumen.enPapelera = omitidas.size;
    if (omitidas.size) log(`⊘ ${omitidas.size} resultado(s) omitido(s) porque están en la papelera`);

    // 2) Para cada licitación: ficha (popup) + adjuntos + Drive
    let bloqueado = false;
    const procesadasAhora = new Set();
    let posicion = 0;
    for (const lic of porId.values()) {
      progreso(++posicion, porId.size, lic.id);
      if (shouldStop()) { log('Ejecución detenida por el usuario.'); break; }
      const actual = db.prepare('SELECT proceso FROM licitaciones WHERE org_id = ? AND id = ?').get(orgId(), lic.id);
      const faltaDrive = driveEnabled() && db.prepare(
        'SELECT COUNT(*) AS n FROM documentos WHERE org_id = ? AND licitacion_id = ? AND local_path IS NOT NULL AND drive_url IS NULL').get(orgId(), lic.id).n > 0;
      if (!asistida && actual?.proceso === 'completo' && !reprocesar && !faltaDrive) continue;
      if (actual?.proceso === 'pendiente') resumen.nuevas++;

      log(`▶ ${lic.id} · ${lic.nombre}`);
      setProceso(lic.id, 'procesando');
      actualizarLicitacion(lic.id, { adjuntos_intento: new Date().toLocaleString('sv-SE').replace(' ', 'T') });
      let ficha;
      try {
        ficha = await abrirFicha(context, frame, lic.url_ficha);
        let f;
        try { f = await leerFicha(ficha); } catch (e) {
          // La ficha a veces tarda en responder: un segundo intento, directo, antes de darla por fallida
          log('   La ficha no cargó a tiempo; se intenta de nuevo.');
          await ficha.close().catch(() => {});
          ficha = await abrirFicha(context, null, lic.url_ficha);
          f = await leerFicha(ficha);
        }
        updateFicha(lic.id, { ...f, fecha_cierre: toIso(f.cierre) });
        resumen.fichas++;
        log(`   Responsable: ${f.responsable} · Cierre: ${f.cierre} · ${f.dias_cierre || ''}`);

        if (f.tieneAdjuntos && bloqueado) {
          log('   Adjuntos omitidos: las descargas siguen bloqueadas; quedan pendientes');
          setProceso(lic.id, 'pendiente', MSG_BLOQUEO);
          resumen.pendientes++;
        } else if (contar && f.tieneAdjuntos) {
          // Solo contar: se abre la ventana, se anota el total y la licitación sigue pendiente de descarga (extensión)
          await descargarAdjuntos(context, ficha, lic, log, espera, v => { (resumen.verificaciones ||= []).push(v); }, true);
          setProceso(lic.id, 'pendiente', null);
          resumen.contadas = (resumen.contadas || 0) + 1;
        } else {
          let docs = [];
          const anotar = v => { (resumen.verificaciones ||= []).push(v); };
          if (f.tieneAdjuntos) docs = asistida ? await descargarEnZip(context, ficha, lic, log, pedirTexto, anotar) : await descargarAdjuntos(context, ficha, lic, log, espera, anotar);
          else { log('   Sin adjuntos publicados'); actualizarLicitacion(lic.id, { adjuntos_total: 0 }); }
          resumen.documentos += docs.length;

          const folderUrl = await subirADrive(lic, docs, log);
          const conError = db.prepare('SELECT COUNT(*) AS n FROM documentos WHERE org_id = ? AND licitacion_id = ? AND error IS NOT NULL').get(orgId(), lic.id).n;
          setProceso(lic.id, conError ? 'con_errores' : 'completo', conError ? `${conError} documento(s) con error` : null, folderUrl);
          resumen.procesadas++;
        }
      } catch (e) {
        if (e instanceof SitioBloqueado) {
          bloqueado = true;
          resumen.bloqueado = true;
          log('   ✗ Mercado Público bloqueó los adjuntos (403, verificación anti-bots). Se siguen leyendo las fichas; los adjuntos quedan pendientes.');
          setProceso(lic.id, 'pendiente', MSG_BLOQUEO);
          resumen.pendientes++;
          // Con la API la ficha ya está completa: no vale la pena seguir visitando el sitio en este tramo
          if (modoApi) { log('   El tramo termina aquí; el resto queda para el siguiente.'); await ficha?.close().catch(() => {}); break; }
        } else if (e instanceof DescargaCancelada) {
          log(`   ${e.message}`);
          setProceso(lic.id, 'pendiente', null);
          resumen.pendientes++;
        } else {
          resumen.errores++;
          log(`   ✗ Error: ${e.message.split('\n')[0]}`);
          setProceso(lic.id, 'error', e.message.split('\n')[0]);
        }
      } finally {
        await ficha?.close().catch(() => {});
      }
      if (!contar && await presupuesto(lic.id, log)) resumen.conPresupuesto++;   // contar no trae documentos nuevos
      procesadasAhora.add(lic.id);
      if (!shouldStop()) log(`   ⏳ Pausa de ${(await pausaAleatoria(espera)).toFixed(1)} s antes de la siguiente`);
    }

    // Licitaciones ya completas de ejecuciones anteriores que aún no tienen presupuesto calculado
    for (const id of porId.keys()) {
      if (shouldStop() || procesadasAhora.has(id)) continue;
      const l = db.prepare('SELECT presupuesto_fuente, presupuesto_candidatos, presupuesto_confianza FROM licitaciones WHERE org_id = ? AND id = ?').get(orgId(), id);
      if (l && ((!l.presupuesto_fuente && !l.presupuesto_candidatos) || l.presupuesto_confianza === 'pendiente')) {
        log(`▶ ${id} · calculando presupuesto con documentos ya descargados`);
        await presupuesto(id, log);
      }
    }

    try { await sincronizarDrive(log); } catch (e) { log(`✗ Sincronización con Drive: ${e.message}`); }
  } finally {
    await cerrar().catch(() => {});
  }
  return resumen;
}
