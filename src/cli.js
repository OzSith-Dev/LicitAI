// Ejecuta el bot una vez desde la terminal (útil para cron): npm run bot
// En multiempresa se indica la empresa con ORG=<id> (por defecto la n.º 1).
import { conOrg } from './contexto.js';
import { startRun } from './runner.js';

conOrg(Number(process.env.ORG) || 1, () => startRun('cli'))
  .then(() => process.exit(0))
  .catch(() => process.exit(1));
