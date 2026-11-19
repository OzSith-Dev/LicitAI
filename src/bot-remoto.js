// Bot remoto: corre aparte de la app web (p. ej. en Docker en un servidor en Chile, porque Mercado Público
// limita el acceso desde el extranjero). Pide trabajo a la web, carga en su base local la foto de los
// datos de la empresa, ejecuta el mismo bot de siempre (scraper.js) y devuelve a la web lo que cambió,
// junto con los adjuntos que descargó.
//
//   WEB_URL=https://licitai.ejemplo.cl BOT_TOKEN=... DATA_DIR=/data node src/bot-remoto.js
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { DATA_DIR } from './db.js';
import { conOrg } from './contexto.js';
import { runBot } from './scraper.js';
import { cargarFoto, calcularCambios, archivosNuevos, archivosDeFoto } from './sincro.js';

const WEB_URL = (process.env.WEB_URL || '').replace(/\/+$/, '');
const TOKEN = process.env.BOT_TOKEN;
const ESPERA_COLA_MS = (Number(process.env.BOT_ESPERA_SEG) || 5) * 1000;   // cada cuánto pregunta si hay trabajo
const AVANCE_MS = 2500;   // cada cuánto envía el log en vivo
const PENDIENTE = path.join(DATA_DIR, 'resultado-pendiente.json');   // resultado que no se alcanzó a entregar

if (!WEB_URL || !TOKEN) {
  console.error('Faltan WEB_URL (dirección de la app web) y/o BOT_TOKEN (el mismo valor configurado en la web).');
  process.exit(1);
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
const hora = () => new Date().toLocaleTimeString('es-CL');
const auth = { Authorization: `Bearer ${TOKEN}` };

async function api(ruta, { method = 'POST', body, intentos = 1 } = {}) {
  for (let i = 1; ; i++) {
    try {
      const r = await fetch(WEB_URL + ruta, {
        method, headers: { ...auth, ...(body !== undefined && { 'Content-Type': 'application/json' }) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      if (r.status === 204) return null;
      const data = await r.json().catch(() => ({}));
      if (!r.ok) throw Object.assign(new Error(data.error || `HTTP ${r.status}`), { status: r.status });
      return data;
    } catch (e) {
      if (i >= intentos || e.status < 500) throw e;   // errores 4xx no se arreglan reintentando
      await sleep(Math.min(60_000, 2000 * 2 ** i));
    }
  }
}

/** Baja de la web los adjuntos que este bot aún no tiene (se guardan en su volumen para la próxima vez). */
async function traerArchivos(org, foto, log) {
  const faltan = archivosDeFoto(foto).filter(a => !fs.existsSync(a.abs));
  if (!faltan.length) return;
  log(`Trayendo ${faltan.length} adjunto(s) desde la web (para presupuestos y Drive)`);
  let ok = 0;
  for (const a of faltan) {
    try {
      const r = await fetch(`${WEB_URL}/api/bot/archivo?org=${org}&ruta=${encodeURIComponent(a.rel)}`, { headers: auth });
      if (!r.ok) continue;
      fs.mkdirSync(path.dirname(a.abs), { recursive: true });
      await pipeline(Readable.fromWeb(r.body), fs.createWriteStream(a.abs));
      ok++;
    } catch { fs.rmSync(a.abs, { force: true }); }
  }
  if (ok < faltan.length) log(`   ${faltan.length - ok} adjunto(s) no se pudieron traer; se descargarán de nuevo si hace falta`);
}

async function subirArchivo(ejecucionId, a) {
  for (let i = 1; ; i++) {
    try {
      const r = await fetch(`${WEB_URL}/api/bot/archivo?ejecucionId=${ejecucionId}&ruta=${encodeURIComponent(a.rel)}`, {
        method: 'PUT', headers: { ...auth, 'Content-Type': 'application/octet-stream', 'Content-Length': String(fs.statSync(a.abs).size) },
        body: fs.createReadStream(a.abs), duplex: 'half',
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return;
    } catch (e) {
      if (i >= 5) throw e;
      await sleep(3000 * i);
    }
  }
}

/** Entrega el resultado: primero los adjuntos nuevos, luego los cambios. Se guarda en disco hasta lograrlo. */
async function entregar(resultado) {
  fs.writeFileSync(PENDIENTE, JSON.stringify(resultado));
  const archivos = archivosNuevos(resultado.cambios || {}).filter(a => fs.existsSync(a.abs));
  for (const a of archivos) await subirArchivo(resultado.ejecucionId, a);
  try {
    await api('/api/bot/resultado', { body: resultado, intentos: 8 });
  } catch (e) {
    if (e.status !== 404) throw e;
    console.error(`La web no reconoce la ejecución ${resultado.ejecucionId}; se descarta su resultado.`);
  }
  fs.rmSync(PENDIENTE, { force: true });
}

async function trabajar({ org, ejecucionId, foto, trabajo }) {
  const lineas = [];       // por enviar
  const completo = [];     // todo el log de esta ejecución
  let progreso = null;
  let detener = false;
  const log = msg => {
    const l = `[${hora()}] ${msg}`;
    lineas.push(l); completo.push(l);
    console.log(`[org ${org}] ${l}`);
  };
  // Envía el avance cada pocos segundos; la respuesta dice si el usuario pidió detener
  let enviando = false;
  const enviarAvance = async () => {
    if (enviando) return;
    enviando = true;
    try {
      const r = await api('/api/bot/avance', { body: { ejecucionId, lineas: lineas.splice(0), progreso, ...(captcha !== undefined ? { captcha } : {}) } });
      if (r?.detener) detener = true;
      if (r?.captchaRespuesta) respuesta = r.captchaRespuesta;
    } catch { /* la web no respondió: se reintenta en el siguiente envío */ } finally { enviando = false; }
  };
  const timer = setInterval(enviarAvance, AVANCE_MS);

  // Descarga asistida: la imagen viaja a la web con el avance y la respuesta del usuario vuelve por el mismo canal
  let captcha, respuesta = null, nCaptcha = 0;
  const pedirTexto = async (imagen, mensaje) => {
    const n = ++nCaptcha;
    captcha = { n, imagen, mensaje };
    const inicio = Date.now();
    // La imagen sale de inmediato (si justo hay un envío en curso, se espera a que termine y se repite)
    while (respuesta?.n !== n && !detener && Date.now() - inicio < 4 * 60 * 1000) { while (enviando) await sleep(100); await enviarAvance(); await sleep(700); }
    const texto = respuesta?.n === n ? respuesta.texto : null;
    captcha = null;            // la web deja de mostrar la imagen
    await enviarAvance();
    return texto;
  };

  let resumen, error, cambios;
  try {
    const cargada = cargarFoto(foto);
    log(`Bot remoto (${process.env.BOT_NOMBRE || 'sin nombre'}) trabajando`);
    await conOrg(org, async () => {
      await traerArchivos(org, foto, log);
      try {
        resumen = await runBot({ log, shouldStop: () => detener, progreso: (actual, total, id) => { progreso = { actual, total, id }; },
          ...(trabajo?.asistida ? { asistida: trabajo.asistida, pedirTexto } : {}) });
      } catch (e) {
        error = e.message;
      }
      // Aunque haya fallado a mitad de camino, lo que alcanzó a hacer se entrega
      cambios = calcularCambios(org, cargada);
    });
  } catch (e) {
    error = e.message;
  } finally {
    clearInterval(timer);
  }
  const n = Object.values(cambios || {}).reduce((a, l) => a + l.length, 0);
  log(`Bot remoto: entregando ${n} cambio(s) a la web`);
  try {
    await entregar({ ejecucionId, resumen, error, cambios, lineas: lineas.splice(0), logCompleto: completo.join('\n') });
  } catch (e) {
    console.error(`No se pudo entregar el resultado (${e.message}); queda guardado y se reintentará.`);
  }
}

async function main() {
  console.log(`Bot remoto conectado a ${WEB_URL} · datos en ${DATA_DIR}`);
  let avisado = false;
  for (;;) {
    try {
      // Un resultado sin entregar (la web estaba caída o el bot se reinició) va antes que cualquier trabajo nuevo
      if (fs.existsSync(PENDIENTE)) {
        console.log('Entregando el resultado pendiente de la ejecución anterior…');
        await entregar(JSON.parse(fs.readFileSync(PENDIENTE, 'utf8')));
      }
      const t = await api('/api/bot/tomar');
      avisado = false;
      if (t) {
        console.log(`Trabajo: empresa ${t.org}, ejecución ${t.ejecucionId}`);
        await trabajar(t);
        continue;   // puede haber otra empresa esperando
      }
    } catch (e) {
      if (e.status === 401) { console.error('La web rechazó el BOT_TOKEN. Revisa que sea el mismo en ambos lados.'); process.exit(1); }
      if (!avisado) console.error(`Sin conexión con la web (${e.message}); se reintenta cada ${ESPERA_COLA_MS / 1000} s`);
      avisado = true;
    }
    await sleep(ESPERA_COLA_MS);
  }
}

main();
