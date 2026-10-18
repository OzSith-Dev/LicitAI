// Pantalla de acceso: inicia sesión o, si aún no hay usuarios, crea el administrador.
const $ = s => document.querySelector(s);

async function post(url, body) {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'No se pudo completar la operación.');
  return data;
}
function error(id, msg) {
  const el = $(id);
  el.textContent = msg; el.hidden = !msg;
  if (msg) el.closest('form').animate([{ transform: 'translateX(0)' }, { transform: 'translateX(-8px)' }, { transform: 'translateX(8px)' }, { transform: 'translateX(0)' }], { duration: 260 });
}
function ocupado(form, si) {
  const b = form.querySelector('.login-btn');
  b.disabled = si; b.classList.toggle('cargando', si);
}
const destino = () => '/' + (location.hash || '');

(async () => {
  const estado = await fetch('/api/auth/estado').then(r => r.json());
  if (estado.usuario) return location.replace(destino());
  const form = estado.configurado ? $('#f-login') : $('#f-registro');
  form.hidden = false;
  form.querySelector('input').focus();
})();

document.querySelectorAll('.ver-clave').forEach(b => b.addEventListener('click', () => {
  const i = b.previousElementSibling;
  i.type = i.type === 'password' ? 'text' : 'password';
}));

$('#f-login').addEventListener('submit', async e => {
  e.preventDefault();
  error('#l-error', '');
  ocupado(e.target, true);
  try {
    await post('/api/auth/login', { usuario: $('#l-usuario').value, clave: $('#l-clave').value, recordar: $('#l-recordar').checked });
    location.replace(destino());
  } catch (err) { error('#l-error', err.message); ocupado(e.target, false); }
});

$('#f-registro').addEventListener('submit', async e => {
  e.preventDefault();
  error('#r-error', '');
  if ($('#r-clave').value !== $('#r-clave2').value) return error('#r-error', 'Las contraseñas no coinciden.');
  ocupado(e.target, true);
  try {
    await post('/api/auth/registro', { nombre: $('#r-nombre').value, usuario: $('#r-usuario').value, clave: $('#r-clave').value });
    location.replace(destino());
  } catch (err) { error('#r-error', err.message); ocupado(e.target, false); }
});
