// Pantalla de acceso: iniciar sesión, crear la cuenta de una empresa (prueba gratis), recuperar la contraseña
// y, en una instalación nueva, crear el primer administrador.
const $ = s => document.querySelector(s);
const params = new URLSearchParams(location.search);
let publico = { registroAbierto: false, turnstileSiteKey: null, diasPrueba: 14 };
let configurado = true;
let tokenTurnstile = '';

async function post(url, body) {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { const e = new Error(data.error || 'No se pudo completar la operación.'); e.codigo = data.codigo; throw e; }
  return data;
}
function mensaje(id, msg) {
  const el = $(id);
  el.textContent = msg || ''; el.hidden = !msg;
  if (msg && el.classList.contains('login-error')) {
    el.closest('form')?.animate([{ transform: 'translateX(0)' }, { transform: 'translateX(-8px)' }, { transform: 'translateX(8px)' }, { transform: 'translateX(0)' }], { duration: 260 });
  }
}
function ocupado(form, si) {
  const b = form.querySelector('.login-btn');
  b.disabled = si; b.classList.toggle('cargando', si);
}
const destino = () => '/' + (location.hash.startsWith('#') && !['#login', '#crear', '#olvide'].includes(location.hash) ? location.hash : '');

// Vistas: #login, #crear, #olvide (y las de estado: revisa tu correo, nueva contraseña, configuración inicial)
const VISTAS = ['#f-login', '#f-registro', '#f-crear', '#v-revisa', '#f-olvide', '#f-restablecer'];
function mostrar(id) {
  for (const v of VISTAS) $(v).hidden = v !== id;
  const el = $(id);
  el.querySelector('input')?.focus();
  if (id === '#f-crear') montarTurnstile();
}
function segunHash() {
  if (!configurado) return mostrar('#f-registro');
  if (params.get('restablecer')) return mostrar('#f-restablecer');
  if (location.hash === '#crear' && publico.registroAbierto) return mostrar('#f-crear');
  if (location.hash === '#olvide') return mostrar('#f-olvide');
  mostrar('#f-login');
}
addEventListener('hashchange', segunHash);

function montarTurnstile() {
  if (!publico.turnstileSiteKey || $('#c-turnstile').dataset.listo) return;
  $('#c-turnstile').dataset.listo = '1';
  const s = document.createElement('script');
  s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
  s.onload = () => window.turnstile.render('#c-turnstile', {
    sitekey: publico.turnstileSiteKey, theme: 'auto', language: 'es',
    callback: t => { tokenTurnstile = t; }, 'expired-callback': () => { tokenTurnstile = ''; },
  });
  document.head.appendChild(s);
}

(async () => {
  const [estado, pub] = await Promise.all([fetch('/api/auth/estado').then(r => r.json()), fetch('/api/auth/publico').then(r => r.json()).catch(() => publico)]);
  if (estado.usuario && !params.get('restablecer')) return location.replace(destino());
  configurado = estado.configurado;
  publico = pub;
  $('#c-dias').textContent = publico.diasPrueba;
  document.querySelectorAll('.solo-registro').forEach(e => { e.hidden = !publico.registroAbierto; });
  if (params.get('verificado') === '1') mensaje('#l-aviso', '¡Correo confirmado! Ya puedes iniciar sesión.');
  if (params.get('verificado') === '0') mensaje('#l-error', params.get('motivo') || 'El enlace no es válido.');
  if (params.get('restablecer')) await prepararEnlace(params.get('restablecer'));
  segunHash();
})();

document.querySelectorAll('.ver-clave').forEach(b => b.addEventListener('click', () => {
  const i = b.previousElementSibling;
  i.type = i.type === 'password' ? 'text' : 'password';
}));

// Iniciar sesión
$('#f-login').addEventListener('submit', async e => {
  e.preventDefault();
  mensaje('#l-error', ''); mensaje('#l-aviso', ''); $('#l-reenviar').hidden = true;
  ocupado(e.target, true);
  try {
    await post('/api/auth/login', { usuario: $('#l-usuario').value, clave: $('#l-clave').value, recordar: $('#l-recordar').checked });
    location.replace(destino());
  } catch (err) {
    mensaje('#l-error', err.message);
    $('#l-reenviar').hidden = err.codigo !== 'sin_verificar';
    ocupado(e.target, false);
  }
});
$('#l-reenviar').addEventListener('click', async () => {
  await post('/api/auth/reenviar', { email: $('#l-usuario').value }).catch(() => {});
  mensaje('#l-error', '');
  mensaje('#l-aviso', 'Si la cuenta existe y falta confirmarla, te enviamos un nuevo enlace.');
  $('#l-reenviar').hidden = true;
});

// Primera configuración (instalación nueva): crear el administrador
$('#f-registro').addEventListener('submit', async e => {
  e.preventDefault();
  mensaje('#r-error', '');
  if ($('#r-clave').value !== $('#r-clave2').value) return mensaje('#r-error', 'Las contraseñas no coinciden.');
  ocupado(e.target, true);
  try {
    await post('/api/auth/registro', { nombre: $('#r-nombre').value, usuario: $('#r-usuario').value, clave: $('#r-clave').value });
    location.replace(destino());
  } catch (err) { mensaje('#r-error', err.message); ocupado(e.target, false); }
});

// Crear cuenta de empresa (prueba gratis)
$('#f-crear').addEventListener('submit', async e => {
  e.preventDefault();
  mensaje('#c-error', '');
  if ($('#c-clave').value !== $('#c-clave2').value) return mensaje('#c-error', 'Las contraseñas no coinciden.');
  if (publico.turnstileSiteKey && !tokenTurnstile) return mensaje('#c-error', 'Completa la verificación de seguridad.');
  ocupado(e.target, true);
  try {
    const r = await post('/api/auth/registro-empresa', {
      empresa: $('#c-empresa').value, rut: $('#c-rut').value, nombre: $('#c-nombre').value,
      email: $('#c-email').value, clave: $('#c-clave').value, turnstile: tokenTurnstile,
    });
    $('#v-email').textContent = r.email;
    mensaje('#v-aviso', r.correoEnviado ? '' : 'Tu cuenta se creó, pero el correo no pudo enviarse ahora. Usa "reenviar" en unos minutos.');
    mostrar('#v-revisa');
  } catch (err) {
    mensaje('#c-error', err.message);
    window.turnstile?.reset('#c-turnstile'); tokenTurnstile = '';
  } finally { ocupado(e.target, false); }
});
$('#v-reenviar').addEventListener('click', async () => {
  await post('/api/auth/reenviar', { email: $('#v-email').textContent }).catch(() => {});
  mensaje('#v-aviso', 'Listo: si falta confirmar la cuenta, te enviamos un nuevo enlace.');
});

// Recuperar contraseña
$('#f-olvide').addEventListener('submit', async e => {
  e.preventDefault();
  ocupado(e.target, true);
  try {
    await post('/api/auth/olvide', { usuario: $('#o-usuario').value });
    mensaje('#o-aviso', 'Si encontramos una cuenta con ese dato, te enviamos un enlace para crear una nueva contraseña. Revisa tu correo.');
  } catch (err) { mensaje('#o-aviso', err.message); }
  finally { ocupado(e.target, false); }
});

// Nueva contraseña desde el enlace: recuperación o invitación de un administrador (otro título)
let esInvitacion = false;
async function prepararEnlace(token) {
  const { tipo } = await fetch(`/api/auth/enlace?token=${encodeURIComponent(token)}`).then(r => r.json()).catch(() => ({}));
  if (!tipo) {
    history.replaceState(null, '', '/login');
    params.delete('restablecer');
    return mensaje('#l-error', 'El enlace no es válido o ya venció. Pide uno nuevo.');
  }
  esInvitacion = tipo === 'invitar';
  if (esInvitacion) {
    $('#n-titulo').textContent = 'Crea tu contraseña';
    $('#n-hint').textContent = `Te invitaron a ${document.querySelector('meta[name=app-nombre]').content}. Elige una contraseña de al menos 8 caracteres para activar tu cuenta.`;
    $('#f-restablecer .login-btn span').textContent = 'Activar mi cuenta';
  }
}
$('#f-restablecer').addEventListener('submit', async e => {
  e.preventDefault();
  mensaje('#n-error', '');
  if ($('#n-clave').value !== $('#n-clave2').value) return mensaje('#n-error', 'Las contraseñas no coinciden.');
  ocupado(e.target, true);
  try {
    await post('/api/auth/restablecer', { token: params.get('restablecer'), clave: $('#n-clave').value });
    history.replaceState(null, '', '/login');
    params.delete('restablecer');
    mostrar('#f-login');
    mensaje('#l-aviso', esInvitacion ? '¡Cuenta activada! Inicia sesión con tu usuario y la contraseña que elegiste.' : 'Contraseña actualizada. Inicia sesión con la nueva contraseña.');
  } catch (err) { mensaje('#n-error', err.message); ocupado(e.target, false); }
});
