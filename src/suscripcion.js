// Ciclo de vida de la suscripción. Por ahora: la prueba gratis (aviso 3 días antes y paso a "vencida" al
// terminar). En la Fase 3 aquí se procesarán los avisos de pago de Mercado Pago y Flow.
import { db } from './db.js';
import { configCorreo, enviarCorreo, correoFinPrueba } from './correo.js';
import { limpiarRegistrosSinConfirmar } from './auth.js';

if (!db.prepare('PRAGMA table_info(organizaciones)').all().some(c => c.name === 'aviso_prueba')) {
  db.exec('ALTER TABLE organizaciones ADD COLUMN aviso_prueba TEXT');   // último aviso enviado: '3d' | 'fin'
}

const hoy = () => new Date().toLocaleDateString('en-CA');   // AAAA-MM-DD local
const diasHasta = fecha => Math.round((new Date(`${fecha}T00:00:00`) - new Date(`${hoy()}T00:00:00`)) / 86400_000);

async function avisar(org, dias) {
  const admins = db.prepare("SELECT nombre, email FROM usuarios WHERE org_id = ? AND rol = 'admin' AND activo = 1 AND email IS NOT NULL").all(org.id);
  const enlace = `${configCorreo().appUrl}/#config`;
  for (const a of admins) {
    await enviarCorreo({ para: a.email, ...correoFinPrueba({ nombre: a.nombre, empresa: org.nombre, dias, enlace }) })
      .catch(e => console.error(`[pruebas] aviso a ${a.email}:`, e.message));
  }
}

/** Limpia los registros que nunca confirmaron el correo y revisa las empresas en prueba: avisa cuando quedan 3 días o menos y las marca vencidas al terminar. */
export async function revisarPruebas() {
  const borradas = limpiarRegistrosSinConfirmar();
  if (borradas) console.log(`[pruebas] ${borradas} registro(s) sin confirmar eliminados`);
  const enPrueba = db.prepare("SELECT * FROM organizaciones WHERE plan_estado = 'prueba' AND plan_vence IS NOT NULL").all();
  for (const org of enPrueba) {
    const dias = diasHasta(org.plan_vence.slice(0, 10));
    if (dias < 0) {
      db.prepare("UPDATE organizaciones SET plan_estado = 'vencida', aviso_prueba = 'fin' WHERE id = ?").run(org.id);
      await avisar(org, 0);
    } else if (dias <= 3 && !org.aviso_prueba) {
      db.prepare("UPDATE organizaciones SET aviso_prueba = '3d' WHERE id = ?").run(org.id);
      await avisar(org, Math.max(dias, 1));
    }
  }
}
