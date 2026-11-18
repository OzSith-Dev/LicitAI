# LicitAI — guía de trabajo para Claude

Base para retomar el proyecto entre sesiones. El detalle histórico y los hallazgos técnicos están en
[HANDOFF.md](HANDOFF.md); el uso y la instalación, en [README.md](README.md) y [BOT-REMOTO.md](BOT-REMOTO.md).
Actualiza la sección «Estado y pendientes» al cerrar cada sesión de trabajo.

## Qué es

SaaS multiempresa (OmniSoft) que busca licitaciones y Compras Ágiles de Mercado Público para proveedores del
Estado: las trae por la API oficial de ChileCompra, sigue su estado, avisa por correo y baja sus adjuntos para
extraer el presupuesto. Competidor de referencia: LicitaLAB (análisis en el artefacto compartido con el socio).

Idioma del producto, del código (nombres, comentarios, commits) y de la conversación: español de Chile.

## Arquitectura en dos líneas

- **Web** (`src/server.js`, Express + SQLite `node:sqlite`): interfaz, API REST, sincronización con la API de
  ChileCompra, avisos por correo, reloj de tramos.
- **Bot** (`src/scraper.js`, Playwright): solo baja adjuntos. En el servidor corre aparte (`src/bot-remoto.js`) y
  recibe una «foto» de los datos de la empresa; devuelve lo que cambió (`src/sincro.js`).

| Archivo | Qué hace |
|---|---|
| `src/chilecompra.js` | Cliente de la API: licitaciones (v1) y Compra Ágil (v2). Una solicitud a la vez, conteo diario propio |
| `src/catalogo.js` | Catálogo común `mp_licitaciones`, seguimiento de estados, filtros y cruce con palabras clave |
| `src/compra-agil.js` | Pasada de Compra Ágil (corre primero en cada sincronización) |
| `src/avisos.js`, `src/correo.js` | Resumen de novedades por correo (Microsoft 365) y plantillas |
| `src/runner.js` | Cola de ejecuciones, tramos automáticos, «Actualizar ahora», descarga asistida |
| `src/scraper.js` | Navegador del bot: tramo de adjuntos, descarga en ZIP con texto de imagen |
| `src/presupuesto.js`, `src/ia.js` | Presupuesto desde ficha, documentos e IA (Claude o Gemini) |
| `src/db.js` | Esquema, migraciones y ajustes (globales en `settings`, por empresa en `org_settings`) |
| `public/` | Interfaz sin framework (`index.html`, `app.js`, `styles.css`) |

## Cómo se trabaja aquí

- **Probar antes de desplegar, sobre una copia.** Nunca correr pruebas contra `data/app.db`: copiarla con
  `VACUUM INTO` a la carpeta temporal de la sesión y usar `DATA_DIR=<copia> PORT=3999 node src/server.js`.
  Para iniciar sesión en la copia, crear ahí un usuario de prueba con `crearUsuario` de `src/auth.js`.
- **Revisar la interfaz con capturas** (Playwright, escritorio y 390 px) antes de decir que algo se ve bien.
- **Commits** en español, directo en `main`, con push. Un commit por cambio coherente. No incluir los archivos
  sueltos de la raíz (`wget-log*`, `get?request=*`, `reports/`, `research_notes/`) ni el cambio local de
  `DOMINIO` en `.env.servidor.example`.
- **Despliegue** (servidor Oracle en Santiago, `ssh ubuntu@<IP>`; la IP y el estado están en la memoria de Claude):
  `git archive HEAD src public [otros] | ssh … 'cd ~/app && tar x && docker compose up -d --build'`.
  Antes de un cambio de esquema o de una fase nueva, respaldo con `VACUUM INTO /data/respaldos/…`.
  Ojo: `docker compose exec -T` consume la entrada estándar; no combinarlo en la misma orden que recibe el `tar`.
- **El servidor solo está encendido de lunes a viernes, 08:00 a 20:00** (decisión de costo). Todo lo automático
  debe retomarse solo al encender; no asumir ejecución nocturna.
- **No dar un problema por cerrado sin su causa.** Medir qué responde el otro lado, buscar la última vez que
  funcionó y comparar variantes cambiando una cosa a la vez. Si algo queda sin explicar, decirlo.
- **Informar con hechos:** qué se probó y dónde (copia local, simulador, servidor) y qué quedó sin verificar.

## Reglas con Mercado Público

- **API:** ticket personal en `CHILECOMPRA_TICKET` (`.env` del servidor) o en Configuración. 10.000 solicitudes
  diarias; el código se detiene en 9.000. La v1 exige 2 s entre solicitudes (si no, error 10500). La v2 (Compra
  Ágil) es lenta, a veces responde 429 momentáneo y sus fechas son hora de Chile aunque traigan «Z».
- **Adjuntos:** la ventana «Ver adjuntos» pasa por reCAPTCHA y el sitio devuelve la puntuación
  (`ViewAttachment.aspx?ajax=1` → `{"valid":…,"score":…}`); el bot la anota en cada intento.
  - El bot se presenta con la versión real de su navegador. Disfrazarlo (versión fija, modo sigiloso) dio 0 a 0,2.
  - La puntuación tiene memoria: visitas seguidas la bajan. Tras un rechazo hay 20 minutos de descanso.
  - **No hacer pruebas en ráfaga contra el sitio**: una por hora como máximo y cambiando una sola variable.
  - **No sondear la protección con identidades falsas ni automatizar la lectura de la imagen de texto.** La
    descarga en ZIP existe porque el texto lo escribe el usuario.
  - Para probar la descarga en ZIP sin tocar el sitio se usó un simulador local del formulario (mismos `id` y
    `name`: `DWNL_grdId_ctlNN_chk`, `DWNL_ctl03`, `img[src*="Captcha.aspx"]`, `DWNL$ctl10`, `DWNL$ctl11`).
- Los datos de la API traen nombres, correos y teléfonos de funcionarios: se guardan sin correos ni teléfonos y no
  se usan para contacto comercial.

## Estado y pendientes (al 18-11-2026, commit `fe3134b`)

Hecho y en producción:

- **Fase 0:** medición de la API (script `scripts/fase0-api.mjs`).
- **Fase 1:** licitaciones nuevas y seguimiento de estado por API; bot solo para adjuntos, por tramos.
- **Fase 2:** filtros (exclusiones, regiones, tamaño), exportación CSV, avisos por correo vía Microsoft 365
  (`no-responder-licitai@omnisoft.cl`).
- **Fase 3:** Compra Ágil (calce solo por nombre; sin adjuntos).
- **Adjuntos:** causa del bloqueo encontrada y corregida; botón «Descargar adjuntos» con texto de imagen.

En curso:

- **Medición del ritmo de adjuntos.** OmniSoft quedó con 1 licitación por tramo, cada 30 min, pausas de 8 a 20 s
  y «todas las que calzan». Datos del 18-11: 0,8 a las 18:48 y 19:18; 0,1 a las 19:28 (6 min después de bajar 17
  archivos). Falta la serie de la mañana, y luego medir de a uno el perfil persistente y el navegador completo
  (ambos construidos, apagados por defecto).
- **Botón «Descargar adjuntos»:** probado contra el simulador y con bot local. Falta la prueba real del usuario
  en el servidor (bot remoto); el primer intento falló porque la ficha no cargó a tiempo.

Pendiente de decidir o construir:

- Volver OmniSoft a «solo las ★» o dejar «todas» cuando termine la medición.
- **Fase 4:** resumen de las bases con IA (requisitos, criterios, garantías, multas, con cita) y recomendación
  de postular. La IA no se ha probado en serio con una clave real.
- **Fase 5:** seguimiento comercial (en estudio, postulada, ganada, perdida), notas, responsable.
- **Fase 6:** inteligencia de mercado (precios adjudicados, competidores) con datos abiertos.
- Calce completo de Compra Ágil (ver «Pendiente» en HANDOFF.md): carga de madrugada, 24/7 u otra vía.
- Telegram como segundo canal de avisos; avisos por usuario.
- Pasarela de pago, registro público abierto, página pública y captación de clientes.
- Sin verificar: cotizaciones y proveedor elegido en Compra Ágil; el enlace público de su ficha.
- Dependencias sin uso en `package.json`: `playwright-extra`, `puppeteer-extra-plugin-stealth`.
