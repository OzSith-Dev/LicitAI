// Sincronización entre la app web y un bot remoto (p. ej. en un servidor en Chile, ver bot-remoto.js).
// La web arma una "foto" con los datos que el bot necesita para una empresa; el bot la carga en su propia
// base local, ejecuta el mismo código de siempre (scraper.js) y al terminar devuelve solo lo que cambió:
// columnas modificadas y filas nuevas. Así el bot no necesita acceso directo a la base de la web.
import path from 'node:path';
import { db, DOWNLOADS_DIR, carpetaAdjuntos } from './db.js';

// Ajustes globales que el bot usa (IA). El resto (correo, Turnstile, Google Drive, etc.) no sale de la web.
const AJUSTE_BOT = /^(ia|anthropic|gemini|fuenteDatos)/i;

// clave: columnas que identifican la fila en ambas bases (los id autoincrementales no coinciden entre ellas)
const TABLAS = [
  { tabla: 'organizaciones', clave: ['id'], filtro: 'id = ?' },
  { tabla: 'org_settings', clave: ['org_id', 'key'], filtro: 'org_id = ?' },
  { tabla: 'settings', clave: ['key'], global: true },
  { tabla: 'licitaciones', clave: ['org_id', 'id'], filtro: 'org_id = ?' },
  { tabla: 'documentos', clave: ['org_id', 'licitacion_id', 'nombre'], filtro: 'org_id = ?', autoId: true },
  { tabla: 'busquedas', clave: ['org_id', 'keyword'], filtro: 'org_id = ?' },
  { tabla: 'diccionario_presupuesto', clave: ['frase'], global: true, autoId: true },
  { tabla: 'ia_consultas', clave: ['ts', 'proveedor', 'org_id'], global: true },
  { tabla: 'ia_uso', clave: ['ts', 'proveedor', 'org_id'], filtro: 'org_id = ?' },
];
const PRESUPUESTO = /^presupuesto_/;

const columnas = tabla => db.prepare(`PRAGMA table_info(${tabla})`).all().map(c => c.name);
const claveDe = (t, fila) => JSON.stringify(t.clave.map(c => fila[c]));

// Rutas de los adjuntos: absolutas en cada máquina, relativas a la carpeta de adjuntos al viajar
const aRelativa = abs => {
  if (!abs) return abs;
  const rel = path.relative(DOWNLOADS_DIR, abs);
  if (!rel.startsWith('..') && !path.isAbsolute(rel)) return rel.split(path.sep).join('/');
  // Ruta guardada cuando la carpeta de datos estaba en otro lugar: lo que va después de ".../adjuntos/"
  const i = abs.split(path.sep).lastIndexOf('adjuntos');
  return i >= 0 ? abs.split(path.sep).slice(i + 1).join('/') : null;
};
const aAbsoluta = rel => rel ? path.join(DOWNLOADS_DIR, ...rel.split('/')) : rel;

/** Ruta absoluta y segura de un adjunto de la empresa a partir de su ruta relativa; null si sale de su carpeta. */
export function rutaAdjunto(org, rel) {
  if (typeof rel !== 'string' || !rel) return null;
  const abs = path.resolve(DOWNLOADS_DIR, ...rel.split('/'));
  const base = path.resolve(carpetaAdjuntos(org));
  if (!abs.startsWith(base + path.sep)) return null;
  // La empresa 1 usa la raíz de adjuntos: no puede tocar las carpetas org-N de las demás
  if (org === 1 && /^org-\d+$/.test(path.relative(base, abs).split(path.sep)[0])) return null;
  return abs;
}

function filasDe(t, org) {
  let filas = db.prepare(`SELECT * FROM ${t.tabla}${t.filtro ? ` WHERE ${t.filtro}` : ''}`).all(...(t.filtro ? [org] : []));
  if (t.tabla === 'settings') filas = filas.filter(f => AJUSTE_BOT.test(f.key));
  return filas.map(f => ({ ...f }));
}

/* ---------- En la web ---------- */

/** Foto de los datos de una empresa para el bot. */
export function armarFoto(org) {
  const foto = {};
  for (const t of TABLAS) {
    foto[t.tabla] = filasDe(t, org).map(f => {
      if (t.autoId) delete f.id;
      if (t.tabla === 'documentos') f.local_path = aRelativa(f.local_path);
      return f;
    });
  }
  return foto;
}

/** Aplica en la base de la web los cambios que devolvió el bot para la empresa `org`. */
export function aplicarCambios(org, cambios) {
  db.exec('BEGIN');
  try {
    for (const t of TABLAS) {
      const lista = cambios?.[t.tabla];
      if (!Array.isArray(lista) || !lista.length) continue;
      const validas = new Set(columnas(t.tabla));
      for (const { clave, valores, nueva } of lista) {
        const k = { ...clave };
        // El bot solo puede escribir en la empresa que se le asignó
        if ('org_id' in k || validas.has('org_id')) k.org_id = t.tabla === 'ia_consultas' ? k.org_id : org;
        if (t.tabla === 'organizaciones') continue;   // la empresa (plan, nombre) la administra solo la web
        if (t.tabla === 'settings' && !AJUSTE_BOT.test(String(k.key))) continue;
        const v = { ...valores };
        for (const c of Object.keys(v)) if (!validas.has(c) || t.clave.includes(c) || c === 'id' && t.autoId) delete v[c];
        if (t.tabla === 'documentos' && 'local_path' in v) v.local_path = aAbsoluta(v.local_path);
        // Un presupuesto ingresado a mano en la web mientras el bot trabajaba no se pisa
        if (t.tabla === 'licitaciones' && Object.keys(v).some(c => PRESUPUESTO.test(c))) {
          const actual = db.prepare('SELECT presupuesto_fuente FROM licitaciones WHERE org_id = ? AND id = ?').get(k.org_id, k.id);
          if (actual?.presupuesto_fuente === 'manual') for (const c of Object.keys(v)) if (PRESUPUESTO.test(c)) delete v[c];
        }
        const where = t.clave.map(c => `${c} = ?`).join(' AND ');
        const params = t.clave.map(c => k[c]);
        const cols = Object.keys(v);
        const existe = db.prepare(`SELECT 1 FROM ${t.tabla} WHERE ${where}`).get(...params);
        if (existe) {
          if (cols.length) db.prepare(`UPDATE ${t.tabla} SET ${cols.map(c => `${c} = ?`).join(', ')} WHERE ${where}`).run(...cols.map(c => v[c]), ...params);
        } else if (nueva) {
          const todas = [...t.clave, ...cols];
          db.prepare(`INSERT INTO ${t.tabla} (${todas.join(', ')}) VALUES (${todas.map(() => '?').join(', ')})`)
            .run(...t.clave.map(c => k[c]), ...cols.map(c => v[c]));
        }
      }
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

/* ---------- En el bot ---------- */

/** Reemplaza la base local del bot por la foto recibida. Devuelve la foto tal como quedó cargada (para comparar). */
export function cargarFoto(foto) {
  // Seguro: esto vacía tablas. Nunca sobre la base real de una web (la única que tiene usuarios).
  const conUsuarios = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'usuarios'").get()
    && db.prepare('SELECT 1 FROM usuarios LIMIT 1').get();
  if (conUsuarios) throw new Error(`La carpeta de datos (${DOWNLOADS_DIR}) pertenece a una app web: el bot remoto necesita una propia (DATA_DIR).`);
  const cargada = {};
  db.exec('BEGIN');
  try {
    for (const t of TABLAS) {
      // La base del bot es solo una copia de trabajo: se vacía entera (también lo de otras empresas)
      db.exec(`DELETE FROM ${t.tabla}`);
      const validas = new Set(columnas(t.tabla));
      cargada[t.tabla] = new Map();
      for (const original of foto[t.tabla] || []) {
        const f = Object.fromEntries(Object.entries(original).filter(([c]) => validas.has(c)));
        if (t.tabla === 'documentos') f.local_path = aAbsoluta(f.local_path);
        const cols = Object.keys(f);
        db.prepare(`INSERT INTO ${t.tabla} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map(c => f[c]));
        cargada[t.tabla].set(claveDe(t, f), f);
      }
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return cargada;
}

/**
 * Lo que cambió en la base local desde que se cargó la foto: por tabla, una lista de
 * { clave, valores, nueva }. Solo viajan las columnas que cambiaron.
 */
export function calcularCambios(org, cargada) {
  const cambios = {};
  for (const t of TABLAS) {
    const antes = cargada[t.tabla] || new Map();
    const lista = [];
    for (const f of filasDe(t, org)) {
      const previa = antes.get(claveDe(t, f));
      const valores = {};
      for (const [c, val] of Object.entries(f)) {
        if (t.clave.includes(c) || (c === 'id' && t.autoId)) continue;
        if (!previa || previa[c] !== val) valores[c] = t.tabla === 'documentos' && c === 'local_path' ? aRelativa(val) : val;
      }
      if (!previa || Object.keys(valores).length) {
        lista.push({ clave: Object.fromEntries(t.clave.map(c => [c, f[c]])), valores, nueva: !previa });
      }
    }
    if (lista.length) cambios[t.tabla] = lista;
  }
  return cambios;
}

/** Documentos cuyo archivo descargó el bot en esta ejecución (hay que subirlos a la web). */
export const archivosNuevos = cambios => (cambios.documentos || [])
  .filter(d => d.valores.local_path)
  .map(d => ({ rel: d.valores.local_path, abs: aAbsoluta(d.valores.local_path) }));

/** Documentos de la foto con archivo, como { rel, abs } en esta máquina. */
export const archivosDeFoto = foto => (foto.documentos || [])
  .filter(d => d.local_path)
  .map(d => ({ rel: d.local_path, abs: aAbsoluta(d.local_path) }));
