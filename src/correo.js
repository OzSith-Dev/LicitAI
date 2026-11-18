// Envío de correos transaccionales (verificación de cuenta, recuperación de contraseña, avisos de la prueba).
// El proveedor es intercambiable: 'cloudflare' (Email Sending, API REST), 'microsoft' (Microsoft 365 por la
// API Graph, para dominios con correo en Outlook/Exchange Online) o 'registro' (no envía: guarda el correo en
// la tabla correos_salientes; sirve para desarrollo y mientras no haya proveedor configurado).
import { db, getSettings } from './db.js';
import { APP_NOMBRE } from './marca.js';

db.exec(`CREATE TABLE IF NOT EXISTS correos_salientes (
  id INTEGER PRIMARY KEY AUTOINCREMENT, para TEXT, asunto TEXT, html TEXT, texto TEXT,
  proveedor TEXT, estado TEXT, error TEXT, creado TEXT DEFAULT (datetime('now','localtime'))
)`);

export function configCorreo() {
  const s = getSettings();
  const proveedor = s.correoProveedor === 'cloudflare' && s.cfAccountId && s.cfApiToken && s.correoRemitente ? 'cloudflare'
    : s.correoProveedor === 'microsoft' && s.msTenantId && s.msClientId && s.msClientSecret && s.correoRemitente ? 'microsoft'
    : 'registro';
  return { proveedor, remitente: s.correoRemitente || `${APP_NOMBRE} <no-responder@localhost>`, appUrl: (s.appUrl || 'http://localhost:3000').replace(/\/+$/, '') };
}

async function enviarCloudflare({ para, asunto, html, texto }) {
  const s = getSettings();
  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(s.cfAccountId)}/email/sending/send`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${s.cfApiToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ to: para, from: s.correoRemitente, subject: asunto, html, text: texto }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.success) {
    const e = data.errors?.[0];
    const motivo = {
      10101: 'token no autorizado', 10103: 'tipo de token incorrecto', 10102: 'token sin permiso Email Sending: Edit',
      10105: 'la cuenta no tiene Email Sending habilitado', 10203: 'envío deshabilitado para el dominio', 10004: 'demasiados envíos, intenta luego',
      10202: 'correo inválido', 10001: 'formato de la solicitud inválido',
    }[e?.code];
    throw new Error(`Cloudflare no envió el correo: ${motivo || e?.message || `HTTP ${res.status}`}`);
  }
  if (data.result?.permanent_bounces?.length) throw new Error(`La dirección ${para} rechazó el correo.`);
  return data.result;
}

// Microsoft 365: app registrada en Entra ID con el permiso de aplicación Mail.Send (consentido por un
// administrador). Envía desde la casilla del remitente; el nombre visible es el de esa casilla.
let tokenMs = null;
async function tokenMicrosoft(s) {
  if (tokenMs && tokenMs.clave === s.msClientId && tokenMs.vence > Date.now() + 60_000) return tokenMs.valor;
  const res = await fetch(`https://login.microsoftonline.com/${encodeURIComponent(s.msTenantId)}/oauth2/v2.0/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: s.msClientId, client_secret: s.msClientSecret, scope: 'https://graph.microsoft.com/.default' }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Microsoft rechazó las credenciales: ${data.error_description?.split('\r')[0] || data.error || `HTTP ${res.status}`}`);
  tokenMs = { clave: s.msClientId, valor: data.access_token, vence: Date.now() + (data.expires_in || 3600) * 1000 };
  return tokenMs.valor;
}
const direccionDe = remitente => (String(remitente).match(/<([^>]+)>/)?.[1] || String(remitente)).trim();

async function enviarMicrosoft({ para, asunto, html }) {
  const s = getSettings();
  const desde = direccionDe(s.correoRemitente);
  const res = await fetch(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(desde)}/sendMail`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${await tokenMicrosoft(s)}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      message: { subject: asunto, body: { contentType: 'HTML', content: html }, toRecipients: [{ emailAddress: { address: para } }] },
      saveToSentItems: false,
    }),
  });
  if (res.status === 202) return;
  const e = (await res.json().catch(() => ({}))).error || {};
  const motivo = {
    ErrorAccessDenied: 'la app no tiene el permiso Mail.Send de aplicación con consentimiento de administrador',
    ResourceNotFound: `no existe la casilla ${desde} en Microsoft 365`, MailboxNotEnabledForRESTAPI: `la casilla ${desde} no tiene licencia de Exchange Online`,
  }[e.code];
  throw new Error(`Microsoft 365 no envió el correo: ${motivo || e.message || `HTTP ${res.status}`}`);
}

/** Envía un correo; siempre queda registrado en correos_salientes (con su estado). */
export async function enviarCorreo({ para, asunto, html, texto }) {
  const { proveedor } = configCorreo();
  const reg = db.prepare('INSERT INTO correos_salientes (para, asunto, html, texto, proveedor, estado) VALUES (?, ?, ?, ?, ?, ?)')
    .run(para, asunto, html, texto, proveedor, proveedor === 'registro' ? 'registrado' : 'enviando').lastInsertRowid;
  if (proveedor === 'registro') {
    console.log(`[correo] (sin proveedor) para ${para}: ${asunto}`);
    return { proveedor };
  }
  try {
    if (proveedor === 'microsoft') await enviarMicrosoft({ para, asunto, html, texto });
    else await enviarCloudflare({ para, asunto, html, texto });
    db.prepare("UPDATE correos_salientes SET estado = 'enviado' WHERE id = ?").run(reg);
    return { proveedor };
  } catch (e) {
    db.prepare("UPDATE correos_salientes SET estado = 'error', error = ? WHERE id = ?").run(e.message, reg);
    throw e;
  }
}

export const ultimosCorreos = (n = 20) => db.prepare('SELECT id, para, asunto, proveedor, estado, error, creado FROM correos_salientes ORDER BY id DESC LIMIT ?').all(n);

/* ---------- Plantillas (HTML simple compatible con clientes de correo) ---------- */
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function plantilla({ titulo, saludo, parrafos, boton, enlace, pie }) {
  const html = `<!doctype html><html lang="es"><body style="margin:0;background:#eef2f6;font-family:Segoe UI,Arial,sans-serif;color:#0e1f33">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="padding:28px 12px"><tr><td align="center">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border-radius:14px;overflow:hidden">
      <tr><td style="background:linear-gradient(135deg,#0b2e54,#0b6fb0);background-color:#0b2e54;padding:22px 28px;color:#ffffff;font-size:22px;font-weight:800;letter-spacing:.3px">
        ${APP_NOMBRE === 'LicitAI' ? 'Licit<span style="color:#3de0d6">AI</span>' : esc(APP_NOMBRE)}</td></tr>
      <tr><td style="padding:28px">
        <h1 style="margin:0 0 12px;font-size:20px;color:#0b2e54">${esc(titulo)}</h1>
        ${saludo ? `<p style="margin:0 0 12px;font-size:15px">${esc(saludo)}</p>` : ''}
        ${parrafos.map(p => `<p style="margin:0 0 12px;font-size:15px;line-height:1.5">${p}</p>`).join('')}
        ${boton ? `<p style="margin:22px 0"><a href="${esc(enlace)}" style="display:inline-block;background:#00a39b;color:#ffffff;text-decoration:none;font-weight:700;padding:12px 22px;border-radius:10px">${esc(boton)}</a></p>
        <p style="margin:0 0 12px;font-size:12px;color:#5d6c7f">Si el botón no funciona, copia este enlace en tu navegador:<br><span style="word-break:break-all">${esc(enlace)}</span></p>` : ''}
        ${pie ? `<p style="margin:18px 0 0;font-size:12px;color:#5d6c7f">${pie}</p>` : ''}
      </td></tr>
      <tr><td style="padding:14px 28px;background:#f3f5f8;font-size:11px;color:#8796a7">${esc(APP_NOMBRE)} · Licitaciones de Mercado Público. Recibiste este correo porque se usó tu dirección en ${esc(APP_NOMBRE)}.</td></tr>
    </table>
  </td></tr></table></body></html>`;
  const texto = [titulo, saludo, ...parrafos.map(p => p.replace(/<[^>]+>/g, '')), boton ? `${boton}: ${enlace}` : '', pie ? pie.replace(/<[^>]+>/g, '') : '']
    .filter(Boolean).join('\n\n');
  return { html, texto };
}

export function correoVerificacion({ nombre, enlace, empresa }) {
  return { asunto: `Confirma tu correo para activar ${APP_NOMBRE}`, ...plantilla({
    titulo: 'Confirma tu correo', saludo: `Hola ${nombre || ''}`.trim() + ',',
    parrafos: [`Creaste la cuenta de <b>${esc(empresa)}</b> en ${APP_NOMBRE}. Tu prueba gratis de 14 días ya está lista.`,
      'Confirma tu dirección de correo para empezar a usarla.'],
    boton: 'Confirmar mi correo', enlace, pie: 'El enlace vence en 48 horas. Si no creaste esta cuenta, ignora este mensaje.',
  }) };
}

export function correoRecuperacion({ nombre, enlace }) {
  return { asunto: `Restablece tu contraseña de ${APP_NOMBRE}`, ...plantilla({
    titulo: 'Restablecer contraseña', saludo: `Hola ${nombre || ''}`.trim() + ',',
    parrafos: [`Recibimos una solicitud para restablecer la contraseña de tu cuenta en ${APP_NOMBRE}.`],
    boton: 'Crear una nueva contraseña', enlace, pie: 'El enlace vence en 1 hora y sirve una sola vez. Si no lo pediste, ignora este mensaje: tu contraseña no cambia.',
  }) };
}

export function correoFinPrueba({ nombre, empresa, dias, enlace }) {
  return { asunto: dias > 0 ? `Tu prueba de ${APP_NOMBRE} termina en ${dias} día${dias === 1 ? '' : 's'}` : `Tu prueba de ${APP_NOMBRE} terminó`, ...plantilla({
    titulo: dias > 0 ? `Quedan ${dias} día${dias === 1 ? '' : 's'} de prueba` : 'Terminó tu prueba gratis',
    saludo: `Hola ${nombre || ''}`.trim() + ',',
    parrafos: [dias > 0
      ? `La prueba gratis de <b>${esc(empresa)}</b> en ${APP_NOMBRE} termina pronto. Elige un plan para seguir buscando licitaciones sin interrupciones.`
      : `La prueba gratis de <b>${esc(empresa)}</b> terminó. Tus datos se conservan: elige un plan para reactivar el bot y las búsquedas.`],
    boton: 'Ver planes', enlace,
  }) };
}

export function correoInvitacion({ nombre, empresa, invita, usuario, enlace }) {
  return { asunto: `${invita || 'Tu equipo'} te invitó a ${APP_NOMBRE}`, ...plantilla({
    titulo: `Te invitaron a ${APP_NOMBRE}`, saludo: `Hola ${nombre || ''}`.trim() + ',',
    parrafos: [`<b>${esc(invita || 'Un administrador')}</b> te agregó al equipo de <b>${esc(empresa)}</b> en ${APP_NOMBRE}, donde buscan y analizan licitaciones de Mercado Público.`,
      `Tu usuario es <b>${esc(usuario)}</b>. Crea tu contraseña para empezar.`],
    boton: 'Crear mi contraseña', enlace, pie: 'El enlace vence en 72 horas y sirve una sola vez. Si no esperabas esta invitación, ignora este mensaje.',
  }) };
}

export function correoBienvenida({ nombre, empresa, vence, enlace }) {
  return { asunto: `Bienvenido a ${APP_NOMBRE}`, ...plantilla({
    titulo: '¡Tu cuenta está lista!', saludo: `Hola ${nombre || ''}`.trim() + ',',
    parrafos: [`<b>${esc(empresa)}</b> ya tiene ${APP_NOMBRE} activo${vence ? `, con prueba gratis hasta el <b>${esc(vence)}</b>` : ''}. Así se empieza:`,
      '1. <b>Buscador</b>: escribe las palabras clave de tu rubro y presiona <b>Ejecutar ahora</b>.',
      '2. <b>Licitaciones</b>: revisa los resultados por pestaña, con fecha de cierre, presupuesto y documentos.',
      '3. <b>Configuración</b>: invita a tu equipo y, si quieres, conecta Google Drive para respaldar los adjuntos.'],
    boton: `Entrar a ${APP_NOMBRE}`, enlace,
  }) };
}

export function correoPrueba() {
  return { asunto: `Correo de prueba de ${APP_NOMBRE}`, ...plantilla({
    titulo: 'El envío de correos funciona', parrafos: [`Este es un correo de prueba enviado desde la configuración de ${APP_NOMBRE}.`],
  }) };
}

/**
 * Resumen de novedades de las licitaciones de una empresa. Cada lista trae { id, nombre, organismo, cierre,
 * presupuesto, detalle } ya como texto; aquí solo se arma el correo.
 */
export function correoAvisos({ nombre, empresa, nuevas = [], cambios = [], porCerrar = [], enlace }) {
  const item = (l, extra) => `<tr><td style="padding:8px 0;border-top:1px solid #e3e8ee;font-size:14px;line-height:1.45">
    <b style="color:#0b2e54">${esc(l.id)}</b> · ${esc(l.nombre)}<br>
    <span style="color:#5d6c7f;font-size:12px">${[l.organismo, l.cierre && `Cierra ${l.cierre}`, l.presupuesto].filter(Boolean).map(esc).join(' · ')}</span>
    ${extra ? `<br><span style="font-size:13px"><b>${esc(extra)}</b></span>` : ''}</td></tr>`;
  const bloque = (titulo, filas, extra, max = 25) => !filas.length ? '' : `<b style="font-size:15px;color:#0b2e54">${esc(titulo)} (${filas.length})</b>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:6px">${filas.slice(0, max).map(l => item(l, extra?.(l))).join('')}</table>
    ${filas.length > max ? `<span style="font-size:12px;color:#5d6c7f">y ${filas.length - max} más en la aplicación.</span>` : ''}`;
  const partes = [nuevas.length && `${nuevas.length} licitación${nuevas.length === 1 ? '' : 'es'} nueva${nuevas.length === 1 ? '' : 's'}`,
    cambios.length && `${cambios.length} cambio${cambios.length === 1 ? '' : 's'}`,
    porCerrar.length && `${porCerrar.length} por cerrar`].filter(Boolean);
  return {
    asunto: `${APP_NOMBRE}: ${partes.join(', ')}`,
    ...plantilla({
      titulo: 'Novedades en tus licitaciones', saludo: `Hola ${nombre}:`,
      parrafos: [`Esto cambió en las licitaciones de <b>${esc(empresa)}</b> desde el último aviso.`,
        bloque('Favoritas que cierran pronto', porCerrar), bloque('Cambios en las que sigues', cambios, l => l.detalle),
        bloque('Nuevas según tus palabras clave', nuevas)].filter(Boolean),
      boton: `Abrir ${APP_NOMBRE}`, enlace,
      pie: 'Un administrador de tu empresa puede cambiar la frecuencia de estos avisos o desactivarlos en Configuración → Avisos por correo.',
    }),
  };
}
