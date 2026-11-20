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

## Estado y pendientes (al 19-11-2026, commit vigente: ver `git log`)

Hecho y en producción:

- **Fase 0:** medición de la API (script `scripts/fase0-api.mjs`).
- **Fase 1:** licitaciones nuevas y seguimiento de estado por API; bot solo para adjuntos, por tramos.
- **Fase 2:** filtros (exclusiones, regiones, tamaño), exportación CSV, avisos por correo vía Microsoft 365
  (`no-responder-licitai@omnisoft.cl`).
- **Fase 3:** Compra Ágil (calce solo por nombre; sin adjuntos).
- **Adjuntos por la extensión (decisión del usuario, 19-11):** el bot no baja adjuntos por defecto
  (`adjuntosSolo = 'ninguna'`); se bajan con la extensión de navegador. El bot queda disponible como opción.
- **Bot (cuando se activa):** declara la versión real del navegador, anota la puntuación de cada intento, rota entre
  las pendientes, descansa 20 min tras un rechazo, y existe el botón «Descargar adjuntos» con texto de imagen.

En curso: **por qué cae la puntuación de la verificación de adjuntos** (problema abierto).

- Serie medida en el servidor: 18-11 18:47 → 0,8; 19:18 → 0,8 (bajó 17 archivos); 19:28 → 0,1;
  19-11 08:02 → 0,2; 08:33 → 0,3; 09:03 → 0,2 (esta última con otra licitación: no depende de la licitación).
- Hipótesis que mejor calza: castigo por volumen acumulado (28 archivos, unos 40 MB, en una hora el 18-11), más
  largo cuanto más volumen. Sin probar. No se sabe si va atado a la IP del servidor o a la identidad del navegador.
- Prueba en curso: tramo de las 10:03 del 19-11 con el navegador completo (una sola variable). OmniSoft quedó
  con 1 licitación por tramo, un tramo por hora, pausas de 8 a 20 s, «todas las que calzan», navegador completo.
- Falta medir el perfil persistente y cuánto dura el castigo.
- **Botón «Descargar adjuntos»:** probado contra el simulador y con bot local. Sin prueba real en el servidor;
  mientras la verificación rechace al bot, no llega a mostrar la imagen.

- **Papelera y Google Drive (19-11):** toda licitación de la papelera se elimina sola a los 30 días de llegar (las ★ no);
  eliminar (a mano, por plazo o al borrar una búsqueda) también manda su carpeta de Drive a la papelera de Drive (del Drive de cada usuario que la tenga)
  (`eliminarConDrive`, `purgarPapelera` en `src/drive.js`; corre al iniciar y cada hora). Si Drive falla, la licitación
  queda con `papelera_motivo = 'eliminar'` y se reintenta. Probado con un Drive simulado sobre una copia; **sin prueba
  contra Google Drive real** (en producción Drive no está conectado).

- **Google Drive personal por usuario (19-11, decisión del usuario):** ya no hay Drive de la empresa. Cada usuario conecta
  su Google Drive en «Mi Google Drive» (menú de la cuenta; Configuración quedó abierta a todos, con los paneles de
  administración ocultos) y recibe ahí lo que **él** baja con la extensión (`documentos.bajado_por`). Tablas
  `drive_usuarios`, `drive_carpetas`, `drive_archivos`; `respaldarEnDrive` (`src/drive.js`) corre al terminar una descarga,
  al iniciar, cada hora y al conectar; una operación de Drive a la vez por empresa. Eliminar una licitación manda a la
  papelera su carpeta en el Drive de cada usuario que la tenga. Lo que baja el bot no va a ningún Drive (el bot ya no
  usa Drive). La conexión antigua por empresa se traspasa sola al usuario que la hizo. La app de Google (Client ID y
  Secret) sigue siendo una, del propietario. Probado con un Google simulado (`node --import <simulador>`) y dos usuarios;
  **probado contra Google real el 19-11**: el usuario conectó su Drive y subieron solos los 61 adjuntos en 13 carpetas Ese día también llegó sola una descarga nueva (2069-204-LE26, 2 archivos) y, al eliminarla definitivamente, su carpeta se quitó sin error ni pendiente (falta que el usuario confirme que la ve en la papelera de su Drive). Para que cualquier cliente conecte su cuenta, la app de Google Cloud debe estar
  publicada (en modo de prueba solo entran los correos anotados como usuarios de prueba).
  Las páginas públicas `/privacidad` y `/terminos` (`public/*.html`, borrador sin revisión legal) existen porque Google
  las exige para publicar la app; el contacto publicado es contacto@omnisoft.cl.

- **Total de documentos por licitación (19-11):** no existe en ninguna fuente pública (la API no lo trae; OCDS responde
  «Unable to connect to the remote server»; la ficha pública no lista los adjuntos y su sección 4 acertó el total en 1
  de 13). Solo está en la ventana «Ver adjuntos». Por eso el bot tiene el modo `adjuntosSolo = 'contar'`: abre esa
  ventana, anota `adjuntos_total` y no descarga. OmniSoft quedó en «contar», 1 licitación por tramo, tramo cada 60 min.
  `MP_BASE` (variable de entorno) apunta el bot al simulador local para pruebas.

- **Descarga automática de adjuntos (19-11):** con LicitAI abierto y la extensión conectada, lo pendiente entra solo a
  la cola (`autoRevisar` en `public/app.js`): tandas de hasta 10, pausa de 20 a 40 s, 5 min entre tandas, revisión de
  novedades cada 5 min, una sola pestaña a la vez. Si una falla queda `licitaciones.adjuntos_fallo` y no se reintenta
  sola (conserva su botón). Ante un rechazo (403) descansa 30 min, y el doble cada vez, hasta 4 h. Interruptor en
  Configuración → Extensión (preferencia y descanso viven en `localStorage` de ese navegador). Probado solo contra el
  simulador.
  - **20-11:** si la extensión no tiene clave, la cola se detiene sin marcar nada (antes marcó como fallidas las 37
    pendientes de producción; `db.js` limpia esas marcas al iniciar). Si la pestaña de Mercado Público no avanza en
    3 min (`colaVigia`), se cierra y la licitación queda fallida: el reloj del proceso de fondo de la extensión no
    sirve para eso porque Chrome lo duerme. Extensión 0.4.2: la ficha que carga sin datos avisa en vez de callar.
    Sin explicar: por qué 1171317-106-LP26 se quedó en «Abriendo…» en el navegador del usuario el 20-11.
- **Adjuntos de Compra Ágil (19-11, extensión 0.4.0, `extension/agil.js`):** la ficha pública
  (`buscador.mercadopublico.cl/ficha?code=`) abre sin verificación y lista sus adjuntos. La página pide un acceso
  público (`servicios-prd…/v1/auth/publico`), la lista (`servicios-compra-agil…/v1/adjuntos-compra-agil/listar/<código>`)
  y cada archivo (`…/descargar/<id>`); la extensión hace lo mismo desde esa ficha, en el navegador del usuario. Medido
  con dos visitas en navegador real (una descarga). **No hacerlo desde el servidor**: el clasificador de permisos lo
  bloqueó y no se debe rodear. Esos sitios responden 403 a curl. Probado contra el simulador; falta la prueba del
  usuario contra el sitio real con la 0.4.0. El presupuesto de una Compra Ágil no se recalcula con sus documentos.

- **Extensión rumbo a la Chrome Web Store (19-11):** versión 0.4.2 sin `optional_host_permissions` ni `scripting`; habla
  solo con `https://licitai.omnisoft.cl` (constante `LICITAI` en `extension/fondo.js`; las pruebas locales la cambian en
  la copia de prueba) y con Mercado Público. El usuario creó la cuenta de desarrollador; el paquete, la captura y los
  textos de la ficha quedaron en `C:\Users\crist\Downloads\LicitAI-tienda`. Falta: envío a revisión, y con la dirección
  de la tienda cambiar el instructivo de instalación por un botón «Instalar extensión».

Pendiente de decidir o construir:

- **Extensión de navegador** (`extension/`, `src/extension-api.js`): prototipo hecho el 19-11. En la ventana
  «Ver adjuntos» agrega un botón que baja cada archivo con el navegador del usuario y lo envía a LicitAI con una
  clave personal (`lai_…`). Probada en Chromium real contra el simulador (`ViewAttachmentLC`, botón «Ver» por
  fila); **probada por el usuario contra Mercado Público real el 19-11 (12:46)**: el botón «Descargar adjuntos» de LicitAI bajó
  por el puente los 4 archivos de 3382-11-LE26 (una licitación, una vez; el lote aún no se prueba contra el sitio). Desde la versión 0.3 hace de puente: el botón
  «Descargar adjuntos» de LicitAI (`puente.js` ↔ `fondo.js`) abre la ficha en una pestaña sin foco, baja y
  envía los archivos y la cierra; probado de punta a punta contra el simulador. Sobre ese puente hay una **cola de descargas en segundo plano**
  (`cola` en `public/app.js`): «Descargar adjuntos» de una fila o la barra «Descargar adjuntos de las N» anotan las
  licitaciones en la cola, sin diálogo; cada fila muestra «En cola» u «Obteniendo adjuntos…» con un aro de avance que
  también la detiene. Hasta 10 por tanda, de a una, pausa de 6 a 12 s, se vacía ante un rechazo (403). La cola vive en la
  pestaña (se pierde al recargar). El usuario bajó una tanda de 10 (42 archivos) contra el sitio real el 19-11 con la
  versión anterior (con diálogo); la versión en segundo plano está probada solo contra el simulador. Pendiente: agregar la licitación al listado
  si no está, Compra Ágil, empaquetar o publicar en la tienda, clave visible para usuarios no administradores.
  No guardar claves de Mercado Público de los clientes.
- **Fase 4:** resumen de las bases con IA (requisitos, criterios, garantías, multas, con cita) y recomendación
  de postular. La IA no se ha probado en serio con una clave real.
- **Fase 5:** seguimiento comercial (en estudio, postulada, ganada, perdida), notas, responsable.
- **Fase 6:** inteligencia de mercado (precios adjudicados, competidores) con datos abiertos.
- Calce completo de Compra Ágil (ver «Pendiente» en HANDOFF.md): carga de madrugada, 24/7 u otra vía.
- Telegram como segundo canal de avisos; avisos por usuario.
- Pasarela de pago, registro público abierto, página pública y captación de clientes.
- Sin verificar: cotizaciones y proveedor elegido en Compra Ágil; el enlace público de su ficha.
- Dependencias sin uso en `package.json`: `playwright-extra`, `puppeteer-extra-plugin-stealth`.
