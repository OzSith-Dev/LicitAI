// Acceso con usuario y contraseña. Contraseñas con scrypt (sal por usuario); sesiones con un token
// aleatorio en una cookie HttpOnly. Si aún no hay usuarios, la pantalla de acceso crea el administrador.
import { APP_NOMBRE } from './marca.js';
import crypto from 'node:crypto';
import { db } from './db.js';
import { conOrg, orgId } from './contexto.js';

db.exec(`
  CREATE TABLE IF NOT EXISTS usuarios (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    usuario     TEXT NOT NULL UNIQUE COLLATE NOCASE,
    nombre      TEXT,
    hash        TEXT NOT NULL,
    created_at  TEXT DEFAULT (datetime('now','localtime')),
    ultimo_acceso TEXT
  );
  CREATE TABLE IF NOT EXISTS sesiones (
    token       TEXT PRIMARY KEY,
    usuario_id  INTEGER NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
    expira      INTEGER NOT NULL
  );
`);

// Columnas agregadas con el administrador de usuarios
const colsUsuarios = new Set(db.prepare('PRAGMA table_info(usuarios)').all().map(c => c.name));
for (const [col, tipo] of [['email', 'TEXT'], ['rol', "TEXT DEFAULT 'usuario'"], ['activo', 'INTEGER DEFAULT 1'], ['debe_cambiar', 'INTEGER DEFAULT 0'],
  // Multiempresa: empresa del usuario y marca del propietario del servicio (ve y administra todas las empresas)
  ['org_id', 'INTEGER NOT NULL DEFAULT 1'], ['es_propietario', 'INTEGER DEFAULT 0'],
  // Registro público: el correo se confirma antes de poder ingresar (los creados por un administrador ya vienen confirmados)
  ['email_verificado', 'INTEGER DEFAULT 1']]) {
  if (!colsUsuarios.has(col)) db.exec(`ALTER TABLE usuarios ADD COLUMN ${col} ${tipo}`);
}
// El primer usuario (creado en la pantalla de acceso) es administrador
db.exec("UPDATE usuarios SET rol = 'admin' WHERE id = (SELECT MIN(id) FROM usuarios) AND NOT EXISTS (SELECT 1 FROM usuarios WHERE rol = 'admin')");
// El primer usuario de la instalación es el propietario del servicio
db.exec('UPDATE usuarios SET es_propietario = 1 WHERE id = (SELECT MIN(id) FROM usuarios) AND NOT EXISTS (SELECT 1 FROM usuarios WHERE es_propietario = 1)');

export const ROLES = { admin: 'Administrador', usuario: 'Usuario' };

const COOKIE = 'licitai_sesion';
const DIA = 24 * 3600_000;

function hashear(clave, sal = crypto.randomBytes(16).toString('hex')) {
  return `${sal}:${crypto.scryptSync(clave, sal, 64).toString('hex')}`;
}
function verificar(clave, guardado) {
  const [sal, h] = String(guardado).split(':');
  if (!sal || !h) return false;
  const calc = crypto.scryptSync(clave, sal, 64);
  const esperado = Buffer.from(h, 'hex');
  return esperado.length === calc.length && crypto.timingSafeEqual(calc, esperado);
}
function validarClave(clave) {
  if (String(clave || '').length < 8) throw new Error('La contraseña debe tener al menos 8 caracteres.');
}

export const hayUsuarios = () => db.prepare('SELECT COUNT(*) AS n FROM usuarios').get().n > 0;

export function crearUsuario({ usuario, nombre, clave, email = null, rol = null, debeCambiar = false, org = null }) {
  usuario = String(usuario || '').trim();
  if (!/^[\w.@-]{3,40}$/.test(usuario)) throw new Error('El usuario debe tener entre 3 y 40 caracteres (letras, números, punto, guion o @).');
  validarClave(clave);
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error('El correo no es válido.');
  const primero = !hayUsuarios();
  const rolFinal = primero ? 'admin' : (ROLES[rol] ? rol : 'usuario');
  const empresa = org ?? (primero ? 1 : orgId());
  try {
    return db.prepare('INSERT INTO usuarios (usuario, nombre, hash, email, rol, debe_cambiar, org_id, es_propietario) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(usuario, String(nombre || '').trim() || usuario, hashear(clave), email || null, rolFinal, debeCambiar ? 1 : 0, empresa, primero ? 1 : 0).lastInsertRowid;
  } catch { throw new Error('Ese usuario ya existe.'); }
}

/* ---------- Administración de usuarios ---------- */
const adminsActivos = org => db.prepare("SELECT COUNT(*) AS n FROM usuarios WHERE org_id = ? AND rol = 'admin' AND activo = 1").get(org).n;

export function listUsuarios() {
  return db.prepare(`SELECT u.id, u.usuario, u.nombre, u.email, u.rol, u.activo, u.debe_cambiar, u.created_at, u.ultimo_acceso,
    (SELECT COUNT(*) FROM sesiones s WHERE s.usuario_id = u.id AND s.expira > ?) AS sesiones
    FROM usuarios u WHERE u.org_id = ? ORDER BY u.rol = 'admin' DESC, u.nombre COLLATE NOCASE`).all(Date.now(), orgId());
}

/** Contraseña temporal legible (sin caracteres ambiguos). */
export function claveTemporal() {
  const abc = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  return Array.from(crypto.randomBytes(12), b => abc[b % abc.length]).join('');
}

const usuarioDeLaEmpresa = id => db.prepare('SELECT * FROM usuarios WHERE id = ? AND org_id = ?').get(id, orgId());

export function actualizarUsuario(id, cambios, actor) {
  const u = usuarioDeLaEmpresa(id);
  if (!u) throw new Error('Usuario no encontrado.');
  const propio = u.id === actor.id;
  const rol = cambios.rol !== undefined ? cambios.rol : u.rol;
  const activo = cambios.activo !== undefined ? (cambios.activo ? 1 : 0) : u.activo;
  if (!ROLES[rol]) throw new Error('Rol no válido.');
  if (propio && (rol !== 'admin' || !activo)) throw new Error('No puedes quitarte el rol de administrador ni desactivar tu propia cuenta.');
  if (u.rol === 'admin' && u.activo && (rol !== 'admin' || !activo) && adminsActivos(u.org_id) <= 1) throw new Error('Debe quedar al menos un administrador activo.');
  const email = cambios.email !== undefined ? (String(cambios.email).trim() || null) : u.email;
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error('El correo no es válido.');
  const nombre = cambios.nombre !== undefined ? (String(cambios.nombre).trim() || u.usuario) : u.nombre;
  db.prepare('UPDATE usuarios SET nombre = ?, email = ?, rol = ?, activo = ? WHERE id = ?').run(nombre, email, rol, activo, id);
  if (!activo) db.prepare('DELETE FROM sesiones WHERE usuario_id = ?').run(id);   // desactivar = cerrar sus sesiones
}

/** Restablece la contraseña: genera una temporal, cierra sus sesiones y obliga a cambiarla al ingresar. */
export function restablecerClave(id) {
  if (!usuarioDeLaEmpresa(id)) throw new Error('Usuario no encontrado.');
  const clave = claveTemporal();
  db.prepare('UPDATE usuarios SET hash = ?, debe_cambiar = 1 WHERE id = ?').run(hashear(clave), id);
  db.prepare('DELETE FROM sesiones WHERE usuario_id = ?').run(id);
  return clave;
}

export function eliminarUsuario(id, actor) {
  const u = usuarioDeLaEmpresa(id);
  if (!u) throw new Error('Usuario no encontrado.');
  if (u.id === actor.id) throw new Error('No puedes eliminar tu propia cuenta.');
  if (u.rol === 'admin' && u.activo && adminsActivos(u.org_id) <= 1) throw new Error('Debe quedar al menos un administrador activo.');
  if (u.es_propietario) throw new Error('No se puede eliminar al propietario del servicio.');
  db.prepare('DELETE FROM sesiones WHERE usuario_id = ?').run(id);
  db.prepare('DELETE FROM usuarios WHERE id = ?').run(id);
}

export const contarUsuariosActivos = (org = orgId()) => db.prepare('SELECT COUNT(*) AS n FROM usuarios WHERE org_id = ? AND activo = 1').get(org).n;

export function iniciarSesion(usuario, clave, recordar) {
  const u = db.prepare('SELECT * FROM usuarios WHERE usuario = ?').get(String(usuario || '').trim());
  // Se verifica igual aunque el usuario no exista, para no revelar cuáles existen por el tiempo de respuesta
  const ok = verificar(String(clave || ''), u?.hash || hashear('x'));
  if (!u || !ok) throw new Error('Usuario o contraseña incorrectos.');
  if (!u.activo) throw new Error('Tu cuenta está desactivada. Contacta al administrador.');
  if (!u.email_verificado) {
    const e = new Error('Confirma tu correo antes de ingresar. Revisa tu bandeja de entrada (y la carpeta de spam).');
    e.codigo = 'sin_verificar';
    throw e;
  }
  const org = db.prepare('SELECT plan_estado FROM organizaciones WHERE id = ?').get(u.org_id);
  if (!u.es_propietario && ['suspendida', 'cancelada'].includes(org?.plan_estado)) {
    throw new Error(`La cuenta de tu empresa está suspendida. Contacta a soporte de ${APP_NOMBRE}.`);
  }
  const token = crypto.randomBytes(32).toString('hex');
  const dur = recordar ? 30 * DIA : DIA;
  db.prepare('INSERT INTO sesiones (token, usuario_id, expira) VALUES (?, ?, ?)').run(token, u.id, Date.now() + dur);
  db.prepare("UPDATE usuarios SET ultimo_acceso = datetime('now','localtime') WHERE id = ?").run(u.id);
  db.prepare('DELETE FROM sesiones WHERE expira < ?').run(Date.now());
  return { token, maxAge: recordar ? dur : null };
}

export function cambiarClave(usuarioId, actual, nueva) {
  const u = db.prepare('SELECT * FROM usuarios WHERE id = ?').get(usuarioId);
  if (!u || !verificar(String(actual || ''), u.hash)) throw new Error('La contraseña actual no es correcta.');
  validarClave(nueva);
  if (verificar(String(nueva), u.hash)) throw new Error('La nueva contraseña debe ser distinta de la actual.');
  db.prepare('UPDATE usuarios SET hash = ?, debe_cambiar = 0 WHERE id = ?').run(hashear(nueva), usuarioId);
}

function leerCookie(req) {
  const m = (req.headers.cookie || '').match(new RegExp(`(?:^|;\\s*)${COOKIE}=([a-f0-9]{64})`));
  return m?.[1] || null;
}
export function usuarioDeSesion(req) {
  const token = leerCookie(req);
  if (!token) return null;
  return db.prepare(`SELECT u.id, u.usuario, u.nombre, u.email, u.rol, u.debe_cambiar, u.ultimo_acceso, u.org_id, u.es_propietario,
      o.nombre AS org_nombre
    FROM sesiones s JOIN usuarios u ON u.id = s.usuario_id JOIN organizaciones o ON o.id = u.org_id
    WHERE s.token = ? AND s.expira > ? AND u.activo = 1
      AND (u.es_propietario = 1 OR o.plan_estado NOT IN ('suspendida', 'cancelada'))`).get(token, Date.now()) || null;
}

export function ponerCookie(res, { token, maxAge }) {
  res.setHeader('Set-Cookie', `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax${maxAge ? `; Max-Age=${Math.floor(maxAge / 1000)}` : ''}`);
}
export function cerrarSesion(req, res) {
  const token = leerCookie(req);
  if (token) db.prepare('DELETE FROM sesiones WHERE token = ?').run(token);
  res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
}

// Rutas que no requieren sesión: la pantalla de acceso y sus recursos
const PUBLICAS = [/^\/login(\.html)?$/, /^\/(privacidad|terminos)$/, /^\/login\.js$/, /^\/styles\.css$/, /^\/marca\.css$/, /^\/img\//, /^\/favicon/,
  /^\/api\/auth\/(estado|login|registro|registro-empresa|verificar|reenviar|olvide|restablecer|publico|enlace)$/];

/** Middleware: sin sesión, las páginas redirigen a /login y la API responde 401. */
export function exigirSesion(req, res, next) {
  if (PUBLICAS.some(r => r.test(req.path))) return next();
  const u = usuarioDeSesion(req);
  // Todo lo que sigue (rutas, bot, datos) corre en el contexto de la empresa del usuario
  if (u) { req.usuario = u; return conOrg(u.org_id, next); }
  if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'Sesión expirada. Vuelve a iniciar sesión.' });
  if (req.path === '/' || req.path.endsWith('.html')) return res.redirect('/login');
  return res.status(401).end();
}

/** Middleware: solo administradores. */
export function soloAdmin(req, res, next) {
  if (req.usuario?.rol === 'admin') return next();
  res.status(403).json({ error: 'Solo un administrador puede hacer esto.' });
}

/** Middleware: solo el propietario del servicio (panel de empresas, IA, diccionario). */
export function soloPropietario(req, res, next) {
  if (req.usuario?.es_propietario) return next();
  res.status(403).json({ error: 'Solo el propietario del servicio puede hacer esto.' });
}

/* ---------- Panel del propietario: empresas ---------- */
export function crearEmpresa({ nombre, plan = 'pro', estado = 'prueba', vence = null, rut = null, email = null, admin }) {
  nombre = String(nombre || '').trim();
  if (!nombre) throw new Error('Indica el nombre de la empresa.');
  if (!admin?.usuario) throw new Error('Indica el usuario administrador de la empresa.');
  db.exec('BEGIN');
  try {
    const org = Number(db.prepare('INSERT INTO organizaciones (nombre, plan, plan_estado, plan_vence, rut, email) VALUES (?, ?, ?, ?, ?, ?)')
      .run(nombre, plan, estado, vence || null, rut || null, email || null).lastInsertRowid);
    const clave = admin.clave || claveTemporal();
    conOrg(org, () => crearUsuario({ usuario: admin.usuario, nombre: admin.nombre, email: admin.email || email, rol: 'admin', clave, debeCambiar: true, org }));
    db.exec('COMMIT');
    return { org, claveTemporal: clave };
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}

export function resumenEmpresas() {
  const desde = Date.now() - 24 * 3600_000;
  const iaPorOrg = Object.fromEntries(db.prepare('SELECT org_id, COUNT(*) AS n FROM ia_consultas WHERE ts > ? GROUP BY org_id').all(desde).map(r => [r.org_id, r.n]));
  return db.prepare(`SELECT o.*,
      (SELECT COUNT(*) FROM usuarios u WHERE u.org_id = o.id AND u.activo = 1) AS usuarios,
      (SELECT COUNT(*) FROM licitaciones l WHERE l.org_id = o.id AND l.papelera_desde IS NULL) AS licitaciones,
      (SELECT MAX(u.ultimo_acceso) FROM usuarios u WHERE u.org_id = o.id) AS ultimo_acceso,
      (SELECT MAX(e.inicio) FROM ejecuciones e WHERE e.org_id = o.id) AS ultima_ejecucion
    FROM organizaciones o ORDER BY o.id`).all().map(o => ({ ...o, ia24h: iaPorOrg[o.id] || 0 }));
}

export function actualizarEmpresa(id, { nombre, rut, email }) {
  const o = db.prepare('SELECT * FROM organizaciones WHERE id = ?').get(id);
  if (!o) throw new Error('Empresa no encontrada.');
  db.prepare('UPDATE organizaciones SET nombre = ?, rut = ?, email = ? WHERE id = ?')
    .run(String(nombre ?? o.nombre).trim() || o.nombre, rut !== undefined ? (rut || null) : o.rut, email !== undefined ? (email || null) : o.email, id);
}

/** RUT chileno: valida el dígito verificador (módulo 11) y lo deja como 76.123.456-7. */
export function rutValido(rut) {
  const s = String(rut).replace(/[.\s-]/g, '').toUpperCase();
  if (!/^\d{7,8}[\dK]$/.test(s)) return false;
  let suma = 0, m = 2;
  for (let i = s.length - 2; i >= 0; i--) { suma += Number(s[i]) * m; m = m === 7 ? 2 : m + 1; }
  const dv = 11 - (suma % 11);
  return s.at(-1) === (dv === 11 ? '0' : dv === 10 ? 'K' : String(dv));
}
export function formatearRut(rut) {
  const s = String(rut).replace(/[.\s-]/g, '').toUpperCase();
  return `${s.slice(0, -1).replace(/\B(?=(\d{3})+(?!\d))/g, '.')}-${s.at(-1)}`;
}

/* ---------- Registro público, verificación de correo y recuperación de contraseña ---------- */
db.exec(`CREATE TABLE IF NOT EXISTS tokens_correo (
  token_hash TEXT PRIMARY KEY, usuario_id INTEGER NOT NULL, tipo TEXT NOT NULL, expira INTEGER NOT NULL, usado INTEGER DEFAULT 0
)`);
const sha = t => crypto.createHash('sha256').update(t).digest('hex');
export const DIAS_PRUEBA = 14;

/** Token de un solo uso enviado por correo (se guarda solo su hash). */
export function crearTokenCorreo(usuarioId, tipo, horas) {
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('UPDATE tokens_correo SET usado = 1 WHERE usuario_id = ? AND tipo = ? AND usado = 0').run(usuarioId, tipo);   // invalida los anteriores
  db.prepare('INSERT INTO tokens_correo (token_hash, usuario_id, tipo, expira) VALUES (?, ?, ?, ?)').run(sha(token), usuarioId, tipo, Date.now() + horas * 3600_000);
  return token;
}
function consumirToken(token, ...tipos) {
  const t = db.prepare(`SELECT * FROM tokens_correo WHERE token_hash = ? AND tipo IN (${tipos.map(() => '?').join(',')})`).get(sha(String(token || '')), ...tipos);
  if (!t || t.usado || t.expira < Date.now()) throw new Error('El enlace no es válido o ya venció. Solicita uno nuevo.');
  db.prepare('UPDATE tokens_correo SET usado = 1 WHERE token_hash = ?').run(t.token_hash);
  return t.usuario_id;
}

/**
 * Alta de una empresa desde la página pública: crea la empresa en prueba (plan Pro, 14 días) y su
 * administrador con el correo sin confirmar. Devuelve { usuarioId, nombre, empresa, email }.
 */
export function registrarEmpresa({ empresa, rut, nombre, email, clave }) {
  empresa = String(empresa || '').trim();
  email = String(email || '').trim().toLowerCase();
  if (empresa.length < 2) throw new Error('Indica el nombre de tu empresa.');
  if (!String(nombre || '').trim()) throw new Error('Indica tu nombre.');
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error('El correo no es válido.');
  validarClave(clave);
  if (rut && !rutValido(rut)) throw new Error('El RUT no es válido (revisa el dígito verificador).');
  rut = rut ? formatearRut(rut) : null;
  if (db.prepare('SELECT 1 FROM usuarios WHERE usuario = ? OR lower(email) = ?').get(email, email)) {
    throw new Error('Ya existe una cuenta con ese correo. Inicia sesión o recupera tu contraseña.');
  }
  const vence = new Date(Date.now() + DIAS_PRUEBA * 86400_000).toLocaleDateString('en-CA');   // fecha local AAAA-MM-DD
  db.exec('BEGIN');
  try {
    const org = Number(db.prepare("INSERT INTO organizaciones (nombre, plan, plan_estado, plan_vence, rut, email) VALUES (?, 'pro', 'prueba', ?, ?, ?)")
      .run(empresa, vence, rut || null, email).lastInsertRowid);
    const usuarioId = Number(db.prepare(`INSERT INTO usuarios (usuario, nombre, hash, email, rol, org_id, email_verificado)
      VALUES (?, ?, ?, ?, 'admin', ?, 0)`).run(email, String(nombre).trim(), hashear(clave), email, org).lastInsertRowid);
    db.exec('COMMIT');
    return { usuarioId, nombre: String(nombre).trim(), empresa, email };
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}

export function verificarCorreo(token) {
  const id = consumirToken(token, 'verificar');
  db.prepare('UPDATE usuarios SET email_verificado = 1 WHERE id = ?').run(id);
  return id;
}

/** Usuario (aún sin confirmar) por correo, para reenviar la verificación. */
export const usuarioSinVerificar = email => db.prepare('SELECT id, nombre, org_id FROM usuarios WHERE (usuario = ? OR lower(email) = ?) AND email_verificado = 0 AND activo = 1')
  .get(String(email || '').trim(), String(email || '').trim().toLowerCase());

/** Usuario activo por usuario o correo, para recuperar la contraseña (debe tener correo). */
export const usuarioParaRecuperar = dato => db.prepare(`SELECT u.id, u.nombre, u.email FROM usuarios u WHERE (u.usuario = ? OR lower(u.email) = ?)
  AND u.activo = 1 AND u.email IS NOT NULL`).get(String(dato || '').trim(), String(dato || '').trim().toLowerCase());

export function restablecerConToken(token, nueva) {
  validarClave(nueva);
  const id = consumirToken(token, 'recuperar', 'invitar');
  // Restablecer por correo (o aceptar una invitación) también confirma la dirección
  db.prepare('UPDATE usuarios SET hash = ?, debe_cambiar = 0, email_verificado = 1 WHERE id = ?').run(hashear(nueva), id);
  db.prepare('DELETE FROM sesiones WHERE usuario_id = ?').run(id);
}

/** Tipo de un enlace aún válido ('recuperar' | 'invitar'), para que la pantalla de acceso muestre el título correcto. */
export function tipoDeToken(token) {
  const t = db.prepare('SELECT tipo, usado, expira FROM tokens_correo WHERE token_hash = ?').get(sha(String(token || '')));
  return t && !t.usado && t.expira > Date.now() ? t.tipo : null;
}

/** Datos para el correo de bienvenida tras confirmar la cuenta. */
export const datosBienvenida = id => db.prepare(`SELECT u.nombre, u.email, o.nombre AS empresa, o.plan_vence FROM usuarios u
  JOIN organizaciones o ON o.id = u.org_id WHERE u.id = ?`).get(id);

/**
 * Limpieza periódica: borra los tokens vencidos y las empresas registradas desde la página pública cuyo
 * administrador nunca confirmó el correo en 7 días (sin licitaciones ni otros usuarios). Devuelve cuántas borró.
 */
export function limpiarRegistrosSinConfirmar(dias = 7) {
  db.prepare('DELETE FROM tokens_correo WHERE expira < ? OR usado = 1').run(Date.now() - 7 * DIA);
  const orgs = db.prepare(`SELECT o.id FROM organizaciones o WHERE o.id <> 1 AND o.plan_estado IN ('prueba', 'vencida') AND o.creada < datetime('now', 'localtime', ?)
    AND NOT EXISTS (SELECT 1 FROM usuarios u WHERE u.org_id = o.id AND (u.email_verificado = 1 OR u.es_propietario = 1))
    AND NOT EXISTS (SELECT 1 FROM licitaciones l WHERE l.org_id = o.id)`).all(`-${dias} days`);
  for (const { id } of orgs) {
    db.exec('BEGIN');
    try {
      const ids = db.prepare('SELECT id FROM usuarios WHERE org_id = ?').all(id).map(u => u.id);
      for (const u of ids) { db.prepare('DELETE FROM sesiones WHERE usuario_id = ?').run(u); db.prepare('DELETE FROM tokens_correo WHERE usuario_id = ?').run(u); }
      db.prepare('DELETE FROM usuarios WHERE org_id = ?').run(id);
      for (const t of ['org_settings', 'busquedas', 'ejecuciones']) db.prepare(`DELETE FROM ${t} WHERE org_id = ?`).run(id);
      db.prepare('DELETE FROM organizaciones WHERE id = ?').run(id);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); console.error(`[limpieza] empresa ${id}:`, e.message); }
  }
  return orgs.length;
}
