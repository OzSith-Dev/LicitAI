// Avisos por correo de las novedades de cada empresa: licitaciones nuevas, cambios de estado o de fecha de
// cierre y favoritas por cerrar. Las novedades se anotan en la tabla "avisos" (catalogo.js) y aquí se juntan
// en un solo correo por empresa, según la frecuencia que eligió su administrador.
import { db, getSettings, setSetting, getOrganizacion, listOrganizaciones } from './db.js';
import { conOrg, orgId } from './contexto.js';
import { configCorreo, enviarCorreo, correoAvisos } from './correo.js';

const HORAS_POR_CERRAR = 48;   // una favorita se avisa una vez cuando le quedan menos de estas horas
const DIAS_GUARDADOS = 7;      // los avisos más antiguos se descartan, se hayan enviado o no
const ESPERA_MIN = 15;         // separación mínima entre correos con la frecuencia "cada vez que hay novedades"
const REINTENTO_MIN = 15;      // tras un envío fallido (casilla o credenciales con problemas) no se insiste cada minuto
const fallos = new Map();      // empresa -> momento del último envío fallido
const ahora = () => new Date().toLocaleString('sv-SE').replace(' ', 'T');
const fechaCorta = iso => { const m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}:\d{2}))?/); return m ? `${m[3]}-${m[2]}-${m[1]}${m[4] ? ' ' + m[4] : ''}` : ''; };

export const modoAvisos = () => { const m = getSettings().avisosCorreo; return ['no', 'diario', 'cada'].includes(m) ? m : 'diario'; };

/** Quiénes reciben los avisos de la empresa en curso: usuarios activos con correo confirmado. */
const destinatarios = () => db.prepare(`SELECT nombre, email FROM usuarios
  WHERE org_id = ? AND activo = 1 AND email IS NOT NULL AND email <> '' AND email_verificado = 1`).all(orgId());

/** Anota las favoritas publicadas que cierran pronto (una sola vez por fecha de cierre). */
function anotarPorCerrar() {
  const limite = new Date(Date.now() + HORAS_POR_CERRAR * 3600_000).toLocaleString('sv-SE').replace(' ', 'T');
  db.prepare(`INSERT OR IGNORE INTO avisos (org_id, licitacion_id, tipo, detalle)
    SELECT org_id, id, 'por_cerrar', fecha_cierre FROM licitaciones
    WHERE org_id = ? AND favorita = 1 AND papelera_desde IS NULL AND COALESCE(estado_codigo, 5) = 5 AND fecha_cierre > ? AND fecha_cierre <= ?`)
    .run(orgId(), ahora(), limite);
}

/** Avisos sin enviar de la empresa en curso, con los datos de cada licitación. */
function pendientes() {
  anotarPorCerrar();
  return db.prepare(`SELECT a.id AS aviso, a.tipo, a.detalle, l.id, l.nombre, l.organismo, l.fecha_cierre, l.presupuesto_valor, l.presupuesto_moneda, l.url_ficha
    FROM avisos a JOIN licitaciones l ON l.org_id = a.org_id AND l.id = a.licitacion_id
    WHERE a.org_id = ? AND a.enviado IS NULL AND l.papelera_desde IS NULL ORDER BY l.fecha_cierre`).all(orgId());
}

export function estadoAvisos() {
  const s = getSettings();
  return { modo: modoAvisos(), hora: s.avisosHora || '09:00', ultimo: s.avisosUltimo || null, pendientes: pendientes().length,
    destinatarios: destinatarios().map(d => d.email), correoListo: configCorreo().proveedor !== 'registro' };
}

/**
 * Envía a los usuarios de la empresa en curso un correo con las novedades pendientes.
 * Devuelve { novedades, enviados, motivo }: motivo explica por qué no salió nada.
 */
export async function enviarAvisos() {
  const O = orgId();
  const lista = pendientes();
  if (!lista.length) return { novedades: 0, enviados: 0, motivo: 'No hay novedades pendientes.' };
  const cfg = configCorreo();
  if (cfg.proveedor === 'registro') return { novedades: lista.length, enviados: 0, motivo: 'Falta configurar el correo del servicio.' };
  const para = destinatarios();
  if (!para.length) return { novedades: lista.length, enviados: 0, motivo: 'Ningún usuario activo tiene un correo confirmado.' };

  // "quedan 3 días" / "en 5 horas", para que se entienda de un vistazo cuánto falta
  const quedan = iso => {
    const h = (new Date(iso).getTime() - Date.now()) / 3600_000;
    if (!iso || !(h > 0)) return '';
    return h < 1 ? 'en menos de 1 hora' : h < 48 ? `en ${Math.round(h)} hora${Math.round(h) === 1 ? '' : 's'}` : `quedan ${Math.floor(h / 24)} días`;
  };
  const fila = a => ({
    id: a.id, nombre: a.nombre, organismo: a.organismo, cierre: fechaCorta(a.fecha_cierre).replace(' ', ' a las '), quedan: quedan(a.fecha_cierre),
    url: (a.url_ficha || '').replace(/^http:/, 'https:'),
    presupuesto: a.presupuesto_valor != null ? `${a.presupuesto_moneda === 'CLP' ? '$' : (a.presupuesto_moneda || '') + ' '}${Number(a.presupuesto_valor).toLocaleString('es-CL')}` : '',
    detalle: a.tipo === 'estado' ? `Ahora está ${a.detalle.toLowerCase()}` : a.tipo === 'cierre' ? 'Cambió la fecha de cierre' : '',
  });
  const de = tipos => lista.filter(a => tipos.includes(a.tipo)).map(fila);
  const empresa = getOrganizacion(O)?.nombre || '';
  let enviados = 0, error = null;
  for (const d of para) {
    const c = correoAvisos({ nombre: d.nombre, empresa, nuevas: de(['nueva']), cambios: de(['estado', 'cierre']), porCerrar: de(['por_cerrar']), enlace: cfg.appUrl });
    try { await enviarCorreo({ para: d.email, ...c }); enviados++; } catch (e) { error = e.message; }
  }
  // Con al menos un correo entregado al proveedor, las novedades se dan por avisadas
  if (enviados) {
    const marcar = db.prepare('UPDATE avisos SET enviado = ? WHERE id = ?');
    const t = ahora();
    for (const a of lista) marcar.run(t, a.aviso);
    setSetting('avisosUltimo', t);
  }
  return { novedades: lista.length, enviados, motivo: enviados ? null : error };
}

/** Lo llama el reloj de tramos una vez por minuto: envía lo que corresponde a cada empresa. */
export function revisarAvisos() {
  const limite = new Date(Date.now() - DIAS_GUARDADOS * 86400000).toLocaleString('sv-SE');
  db.prepare('DELETE FROM avisos WHERE creado < ?').run(limite);
  if (configCorreo().proveedor === 'registro') return;
  const ya = new Date();
  const hhmm = `${String(ya.getHours()).padStart(2, '0')}:${String(ya.getMinutes()).padStart(2, '0')}`;
  for (const o of listOrganizaciones()) {
    if (!['prueba', 'activa'].includes(o.plan_estado)) continue;
    conOrg(o.id, () => {
      const s = getSettings();
      const modo = modoAvisos();
      const ultimo = s.avisosUltimo || '';
      const toca = modo === 'cada' ? (!ultimo || Date.now() - new Date(ultimo).getTime() >= ESPERA_MIN * 60_000)
        : modo === 'diario' ? hhmm >= (s.avisosHora || '09:00') && ultimo.slice(0, 10) < ahora().slice(0, 10)
          : false;
      if (!toca || Date.now() - (fallos.get(o.id) || 0) < REINTENTO_MIN * 60_000) return;
      enviarAvisos().then(r => {
        if (r.enviados) { fallos.delete(o.id); console.log(`[avisos] ${o.nombre}: ${r.novedades} novedad(es) a ${r.enviados} destinatario(s)`); }
        else if (r.novedades && r.motivo) { fallos.set(o.id, Date.now()); console.error(`[avisos] ${o.nombre}: ${r.motivo}`); }
      }).catch(e => { fallos.set(o.id, Date.now()); console.error(`[avisos] ${o.nombre}: ${e.message}`); });
    });
  }
}
