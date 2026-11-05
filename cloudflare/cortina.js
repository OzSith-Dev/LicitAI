// Worker de Cloudflare para licitai.omnisoft.cl: deja pasar todo al servidor y, cuando está apagado, muestra
// la cortina. Se pega en Workers & Pages y se asocia a la ruta licitai.omnisoft.cl/*.
// HORARIO debe coincidir con los horarios licitai-encender y licitai-apagar de Oracle (hora de Chile).
const HORARIO = { dias: [1, 2, 3, 4, 5], desde: 8, hasta: 20 };   // días: 0 = domingo
const ESPERA_APAGADO_MS = 3000;   // fuera de horario el servidor no suele responder: no esperar el timeout completo
const DIAS = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];

function horaChile(fecha) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Santiago', weekday: 'short', hour: 'numeric', hourCycle: 'h23' })
    .formatToParts(fecha).map(x => [x.type, x.value]));
  return { dia: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday), hora: Number(p.hour) };
}

function enHorario(fecha) {
  const { dia, hora } = horaChile(fecha);
  return HORARIO.dias.includes(dia) && hora >= HORARIO.desde && hora < HORARIO.hasta;
}

/** Cuándo vuelve: "hoy", "mañana" o "el lunes", a la hora de encendido. */
function proximaApertura(fecha) {
  const { dia, hora } = horaChile(fecha);
  const a = `a las ${HORARIO.desde}:00`;
  if (HORARIO.dias.includes(dia) && hora < HORARIO.desde) return `hoy ${a}`;
  for (let n = 1; n <= 7; n++) {
    const d = (dia + n) % 7;
    if (HORARIO.dias.includes(d)) return n === 1 ? `mañana ${a}` : `el ${DIAS[d]} ${a}`;
  }
  return 'pronto';
}

const pagina = (titulo, texto) => `<!doctype html>
<html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="300"><title>${titulo}</title>
<style>
:root { color-scheme: light dark; --fondo: #f2f5f8; --tarjeta: #fff; --texto: #0f2a44; --suave: #5b6b7c; --marca: #0d9488; --borde: #c9d3dd; --omni-1: #15304f; --omni-2: #348a8a; }
@media (prefers-color-scheme: dark) { :root { --fondo: #0d1b2a; --tarjeta: #14263a; --texto: #e8eef4; --suave: #9fb0c0; --marca: #2dd4bf; --borde: #33475c; --omni-1: #dfe7f1; --omni-2: #4fb8b8; } }
* { box-sizing: border-box; }
body { margin: 0; min-height: 100vh; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 18px; padding: 16px; background: var(--fondo); color: var(--texto); font-family: system-ui, -apple-system, "Segoe UI", sans-serif; }
main { width: 100%; max-width: 440px; padding: 36px 28px; border-radius: 16px; background: var(--tarjeta); text-align: center; box-shadow: 0 8px 30px rgba(15, 42, 68, .12); }
.logo { font-size: 1.7rem; font-weight: 800; letter-spacing: -.02em; margin-bottom: 20px; }
.logo span { color: var(--marca); }
.luna { width: 52px; height: 52px; fill: var(--marca); }
h1 { font-size: 1.35rem; margin: 14px 0 8px; }
p { margin: 0; color: var(--suave); line-height: 1.5; }
.omni-sign { display: inline-flex; align-items: center; gap: 8px; color: var(--suave); font-size: 12px; flex-wrap: wrap; justify-content: center; row-gap: 4px; }
.omni-brand { display: inline-flex; align-items: center; gap: 5px; text-decoration: none; }
.omni-brand b { font: 700 15px/1 Poppins, Montserrat, "Segoe UI", system-ui, sans-serif; letter-spacing: -.2px; }
.omni-1 { color: var(--omni-1); } .omni-2 { color: var(--omni-2); }
.omni-mark { flex: none; }
.omni-web { display: inline-flex; align-items: center; gap: 4px; padding-left: 8px; border-left: 1px solid var(--borde); color: var(--suave); font-weight: 600; text-decoration: none; }
.omni-web svg { fill: none; stroke: currentColor; stroke-width: 2.25; stroke-linecap: round; stroke-linejoin: round; }
.omni-web:hover, .omni-brand:hover b { text-decoration: underline; }
</style></head>
<body><main><div class="logo">Licit<span>AI</span></div><svg class="luna" viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>
<h1>${titulo}</h1><p>${texto}</p></main><div class="omni-sign"><span>Desarrollado por</span><a class="omni-brand" href="https://www.omnisoft.cl" target="_blank" rel="noopener" aria-label="OmniSoft (abre www.omnisoft.cl)"><svg class="omni-mark" width="22" height="22" viewBox="180 160 940 940" aria-hidden="true" focusable="false"><g fill="var(--omni-1)"><path d="M495,255 C320,330 195,480 198,640 C200,800 330,930 520,965 C580,975 622,948 620,905 C618,862 582,850 545,848 C430,838 338,735 330,580 C322,450 392,330 495,255 Z"/><path d="M782,268 C700,222 560,212 494,262 C452,295 455,368 480,396 C502,420 532,410 547,396 C602,354 682,346 748,356 L748,316 L782,316 Z"/><path d="M836,412 C760,375 642,370 592,404 C556,430 558,490 600,510 C662,540 800,545 858,640 C900,720 872,860 792,950 C762,990 736,1030 712,1062 C862,1012 992,882 1012,702 C1024,602 992,522 956,520 L912,520 L912,470 L838,470 Z"/><path d="M270,876 C340,1000 470,1080 612,1080 C682,1080 712,1040 706,1000 C700,970 670,964 640,974 C520,1000 380,982 270,876 Z"/></g><path fill="var(--omni-2)" d="M370,440 C350,560 400,650 520,700 C622,742 762,760 802,862 C812,900 802,930 792,955 C842,880 852,800 822,730 C782,640 682,620 580,598 C470,574 382,540 370,440 Z"/><g fill="var(--omni-2)"><rect x="1015" y="175" width="47" height="47"/><rect x="938" y="221" width="52" height="52"/><rect x="1048" y="284" width="47" height="47"/><rect x="875" y="280" width="57" height="57"/><rect x="790" y="307" width="72" height="72"/><rect x="970" y="343" width="58" height="58"/><rect x="862" y="380" width="73" height="73"/><rect x="945" y="455" width="47" height="47"/></g></svg><b><span class="omni-1">Omni</span><span class="omni-2">Soft</span></b></a><a class="omni-web" href="https://www.omnisoft.cl" target="_blank" rel="noopener"><svg viewBox="0 0 24 24" width="12" height="12" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20M2 12h20"/></svg> www.omnisoft.cl</a></div></body></html>`;

function cortina(request, abierto, fecha) {
  const titulo = abierto ? 'Estamos despertando' : 'LicitAI está durmiendo';
  const texto = abierto ? 'El servicio se está iniciando. Vuelve a intentarlo en unos minutos.' : `Estará operativa nuevamente ${proximaApertura(fecha)}.`;
  const cabeceras = { 'cache-control': 'no-store', 'retry-after': '300' };
  if (new URL(request.url).pathname.startsWith('/api/')) {
    return Response.json({ error: `${titulo}. ${texto}` }, { status: 503, headers: cabeceras });
  }
  return new Response(pagina(titulo, texto), { status: 503, headers: { ...cabeceras, 'content-type': 'text/html; charset=utf-8' } });
}

export default {
  async fetch(request) {
    const ahora = new Date();
    const abierto = enHorario(ahora);
    const control = new AbortController();
    const espera = abierto ? null : setTimeout(() => control.abort(), ESPERA_APAGADO_MS);
    try {
      const r = await fetch(request, { signal: control.signal });
      if (r.status < 520 || r.status > 530) return r;   // 52x: Cloudflare no pudo llegar al servidor
    } catch { /* apagado o sin respuesta: va la cortina */ } finally {
      clearTimeout(espera);
    }
    return cortina(request, abierto, ahora);
  },
};
