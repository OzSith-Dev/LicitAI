// Envío de correos transaccionales (verificación de cuenta, recuperación de contraseña, avisos de la prueba).
// El proveedor es intercambiable: 'cloudflare' (Email Sending, API REST), 'microsoft' (Microsoft 365 por la
// API Graph, para dominios con correo en Outlook/Exchange Online) o 'registro' (no envía: guarda el correo en
// la tabla correos_salientes; sirve para desarrollo y mientras no haya proveedor configurado).
import fs from 'node:fs';
import path from 'node:path';
import { db, getSettings } from './db.js';
import { APP_NOMBRE } from './marca.js';

// Logotipo de la cabecera (logo-correo.png: versión para fondo oscuro con transparencia). Una copia por cliente puede traer el suyo en marca/img.
// Con Microsoft 365 viaja dentro del correo (se ve aunque el servidor esté apagado); con otros proveedores se
// enlaza a la app. Sin archivo, la cabecera muestra el nombre en texto.
const LOGO_CID = 'logo-licitai';
const LOGO_MARCA = '{{LOGO_SRC}}';
const logoArchivo = () => [path.resolve(process.env.MARCA_DIR || 'marca', 'img/logo-correo.png'), path.resolve('public/img/logo-correo.png')].find(f => fs.existsSync(f)) || null;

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
      message: {
        subject: asunto, body: { contentType: 'HTML', content: html.replaceAll(LOGO_MARCA, `cid:${LOGO_CID}`) }, toRecipients: [{ emailAddress: { address: para } }],
        ...(html.includes(LOGO_MARCA) && logoArchivo() ? { attachments: [{ '@odata.type': '#microsoft.graph.fileAttachment', name: 'logo.png', contentType: 'image/png',
          contentBytes: fs.readFileSync(logoArchivo()).toString('base64'), contentId: LOGO_CID, isInline: true }] } : {}),
      },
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
    else await enviarCloudflare({ para, asunto, html: html.replaceAll(LOGO_MARCA, `${configCorreo().appUrl}/img/logo-oscuro.png`), texto });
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

function plantilla({ titulo, saludo, parrafos, boton, enlace, pie, despedida }) {
  const cabecera = logoArchivo()
    ? `<img src="${LOGO_MARCA}" alt="${esc(APP_NOMBRE)}" height="40" style="display:block;height:40px;width:auto;border:0;outline:none">`
    : `<span style="color:#ffffff;font-size:24px;font-weight:800;letter-spacing:.3px">${APP_NOMBRE === 'LicitAI' ? 'Licit<span style="color:#3de0d6">AI</span>' : esc(APP_NOMBRE)}</span>`;
  const html = `<!doctype html><html lang="es"><body style="margin:0;background:#eef2f6;font-family:Segoe UI,Helvetica,Arial,sans-serif;color:#0e1f33">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#eef2f6;padding:28px 12px"><tr><td align="center">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#ffffff;border-radius:16px;overflow:hidden;border:1px solid #dfe6ee">
      <tr><td style="background:linear-gradient(135deg,#0b2e54,#0b6fb0);background-color:#0b2e54;padding:22px 32px">${cabecera}</td></tr>
      <tr><td style="padding:30px 32px 26px">
        <h1 style="margin:0 0 14px;font-size:22px;line-height:1.3;color:#0b2e54">${esc(titulo)}</h1>
        ${saludo ? `<p style="margin:0 0 10px;font-size:16px;line-height:1.5">${esc(saludo)}</p>` : ''}
        ${parrafos.map(p => (/^<(table|div)/.test(p) ? p : `<p style="margin:0 0 14px;font-size:15px;line-height:1.6">${p}</p>`)).join('')}
        ${boton ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:24px 0 18px"><tr><td style="background:#00a39b;border-radius:10px">
          <a href="${esc(enlace)}" style="display:inline-block;color:#ffffff;text-decoration:none;font-weight:700;font-size:15px;padding:13px 26px">${esc(boton)}</a></td></tr></table>
        <p style="margin:0 0 12px;font-size:12px;line-height:1.5;color:#7a8898">¿El botón no funciona? Copia este enlace en tu navegador:<br><span style="word-break:break-all">${esc(enlace)}</span></p>` : ''}
        ${despedida ? `<p style="margin:18px 0 0;font-size:15px;line-height:1.5">${despedida}</p>` : ''}
        ${pie ? `<p style="margin:18px 0 0;padding-top:14px;border-top:1px solid #e3e8ee;font-size:12px;line-height:1.5;color:#5d6c7f">${pie}</p>` : ''}
      </td></tr>
      <tr><td style="padding:16px 32px;background:#f3f5f8;font-size:11px;line-height:1.5;color:#8796a7">${esc(APP_NOMBRE)} te ayuda a encontrar y seguir licitaciones de Mercado Público. Recibiste este correo porque tu dirección está registrada en ${esc(APP_NOMBRE)}. Este buzón no recibe respuestas.</td></tr>
    </table>
  </td></tr></table></body></html>`;
  const plano = p => p.replace(/<\/(tr|p|div|h\d)>/g, '\n').replace(/<br\s*\/?>/g, '\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
  const texto = [titulo, saludo, ...parrafos.map(plano), boton ? `${boton}: ${enlace}` : '', despedida ? plano(despedida) : '', pie ? plano(pie) : '']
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
 * quedan, presupuesto, detalle, url } ya como texto; aquí solo se arma el correo.
 */
export function correoAvisos({ nombre, empresa, nuevas = [], cambios = [], porCerrar = [], enlace }) {
  const MAX = 20;
  // Una tarjeta por licitación, con una franja del color de su sección
  const tarjeta = (l, color, destacado) => `<tr><td style="padding:0 0 10px">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e3e8ee;border-left:4px solid ${color};border-radius:10px;background:#ffffff"><tr><td style="padding:12px 14px">
      <div style="font-size:11px;font-weight:700;letter-spacing:.3px;color:#5d6c7f">${esc(l.id)}</div>
      <div style="margin:3px 0 6px;font-size:15px;font-weight:700;line-height:1.35;color:#0b2e54">${l.url ? `<a href="${esc(l.url)}" style="color:#0b2e54;text-decoration:none">${esc(l.nombre)}</a>` : esc(l.nombre)}</div>
      ${destacado ? `<div style="margin:0 0 6px"><span style="display:inline-block;background:${color};color:#ffffff;font-size:12px;font-weight:700;padding:3px 10px;border-radius:999px">${esc(destacado)}</span></div>` : ''}
      ${l.organismo ? `<div style="font-size:13px;line-height:1.5;color:#44546a">${esc(l.organismo)}</div>` : ''}
      <div style="font-size:13px;line-height:1.5;color:#44546a">${[l.cierre && `Cierra el <b>${esc(l.cierre)}</b>${l.quedan ? ` (${esc(l.quedan)})` : ''}`,
        l.presupuesto && `Presupuesto: <b style="color:#0e1f33">${esc(l.presupuesto)}</b>`].filter(Boolean).join(' &nbsp;·&nbsp; ')}</div>
    </td></tr></table></td></tr>`;
  const seccion = (titulo, ayuda, filas, color, destacado) => !filas.length ? '' : `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:22px 0 0">
    <tr><td style="padding:0 0 10px"><div style="font-size:16px;font-weight:700;color:#0b2e54">${esc(titulo)} <span style="color:${color}">(${filas.length})</span></div>
      <div style="font-size:13px;line-height:1.5;color:#5d6c7f">${esc(ayuda)}</div></td></tr>
    ${filas.slice(0, MAX).map(l => tarjeta(l, color, destacado?.(l))).join('')}
    ${filas.length > MAX ? `<tr><td style="font-size:13px;color:#5d6c7f">…y ${filas.length - MAX} más que puedes ver en ${esc(APP_NOMBRE)}.</td></tr>` : ''}</table>`;
  const n = (cant, uno, varios) => (cant === 1 ? `1 ${uno}` : `${cant} ${varios}`);
  const partes = [nuevas.length && n(nuevas.length, 'licitación nueva', 'licitaciones nuevas'), cambios.length && n(cambios.length, 'cambio', 'cambios'),
    porCerrar.length && n(porCerrar.length, 'favorita por cerrar', 'favoritas por cerrar')].filter(Boolean);
  const frase = partes.length > 1 ? `${partes.slice(0, -1).join(', ')} y ${partes.at(-1)}` : partes[0];
  return {
    asunto: `${APP_NOMBRE}: ${frase}`,
    ...plantilla({
      titulo: 'Tienes novedades en tus licitaciones',
      saludo: `¡Hola${nombre ? ` ${nombre}` : ''}!`,
      parrafos: [`Revisamos Mercado Público por ti y encontramos <b>${esc(frase)}</b> para <b>${esc(empresa)}</b>. Aquí va el resumen:`,
        seccion('Favoritas que cierran pronto', 'Les quedan menos de 48 horas. Si vas a postular, este es el momento.', porCerrar, '#d9482b', l => l.quedan && `Cierra ${l.quedan}`),
        seccion('Cambios en las que sigues', 'Mercado Público actualizó estas licitaciones.', cambios, '#b7791f', l => l.detalle),
        seccion('Nuevas según tus palabras clave', 'Recién publicadas. Marca con ★ las que te interesen para seguir su resultado.', nuevas, '#00a39b')].filter(Boolean),
      boton: `Ver todo en ${APP_NOMBRE}`, enlace,
      despedida: '¡Mucho éxito en tus postulaciones!',
      pie: `¿Muchos correos o muy pocos? Un administrador de ${esc(empresa)} puede cambiar la frecuencia o desactivar estos avisos en Configuración → Avisos por correo.`,
    }),
  };
}
