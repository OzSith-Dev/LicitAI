// Ejecuta el bot una vez desde la terminal (útil para cron): npm run bot
import { startRun } from './runner.js';

startRun('cli')
  .then(() => process.exit(0))
  .catch(() => process.exit(1));
