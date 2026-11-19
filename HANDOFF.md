# Handoff — LicitAI

Estado del proyecto al **16-10-2026**, para quien continúe el trabajo (persona o agente).
Instalación y uso: [README.md](README.md) e [INSTALACION.md](INSTALACION.md). Este documento cubre lo que no está en ellos: decisiones, hallazgos sobre el sitio y lo que queda pendiente.

## 1. Objetivo

Bot + app web que:

1. Busca en www.mercadopublico.cl por palabras clave configurables (estado **Publicada**, orden **Últimas publicadas**).
2. Captura ID, nombre y descripción corta del listado.
3. Abre la ficha (ventana emergente) y obtiene el responsable, la fecha de cierre y los días al cierre.
4. Entra a **Ver adjuntos**, descarga los anexos y los sube a Google Drive.
5. Obtiene el **presupuesto máximo/disponible** (dato clave para el usuario).
6. Lo muestra todo en un listado dinámico con links a los documentos.

## 2. Estado actual

| Componente | Estado |
|---|---|
| Búsqueda por palabra clave | ✅ Funciona |
| Lectura de ficha (responsable, cierre, días, detalle) | ✅ Funciona |
| Descarga de adjuntos | ⚠️ **Bloqueada por reCAPTCHA del sitio** (ver §4.1). Funcionó en las primeras ~10 licitaciones |
| Subida a Google Drive | ✅ Conectado y probado (46 de 46 documentos subidos) |
| Presupuesto desde ficha y documentos | ✅ Funciona y está evaluado (ver §5) |
| Presupuesto con IA (Claude / Gemini) | ⚠️ Implementado pero **sin probar con una key real**; solo se probó el manejo de keys inválidas |
| App web | ✅ Funciona en `http://localhost:3000` (WSL2) |

Datos locales (`data/`, fuera de git): 60 licitaciones (10 completas, 50 con adjuntos pendientes), 46 documentos descargados y subidos a Drive, 29 con presupuesto (26 desde la ficha, 3 desde documentos).
Configuración actual: palabra clave `camino`, máximo 60 por palabra, ejecución automática desactivada, Drive en `MercadoPublico/Licitaciones`, sin API key de IA.

Repositorio: `git@github.com:OzSith-Dev/LicitAI.git`, rama `main`.

## 3. Arquitectura

Node.js 24 (ESM), sin framework de frontend.

| Archivo | Rol |
|---|---|
| `src/scraper.js` | Bot Playwright: búsqueda, ficha, adjuntos, Drive, presupuesto |
| `src/presupuesto.js` | Extracción del presupuesto por capas (ficha → texto de documentos → IA) |
| `src/ia.js` | Claude (`@anthropic-ai/sdk`) y Gemini (`@google/genai`) detrás de la misma interfaz |
| `src/drive.js` | OAuth2 (scope `drive.file`) y subida de archivos |
| `src/db.js` | SQLite con `node:sqlite`, migraciones simples con `ALTER TABLE` |
| `src/runner.js` | Cola (una ejecución a la vez) y programación cada N horas; con `BOT_TOKEN` la cola la atiende el bot remoto |
| `src/bot-remoto.js`, `src/bot-api.js`, `src/sincro.js` | Bot separado de la web (Docker en un servidor en Chile): ver `BOT-REMOTO.md` |
| `src/server.js` | API REST con Express 5 y archivos estáticos |
| `public/` | Interfaz (HTML, CSS y JS sin dependencias) |

Las credenciales (Drive y las keys de IA) se guardan en la tabla `settings` de `data/app.db`, no en `.env`.

**Bot remoto (18-10-2026):** el bot puede correr separado de la web, en Docker en un servidor chileno, porque Mercado Público restringe el acceso internacional. La web pone las ejecuciones en cola y el bot las toma por HTTPS con `BOT_TOKEN`, trabaja sobre una copia local de los datos de la empresa y devuelve solo los cambios y los adjuntos nuevos. Detalles e instalación en `BOT-REMOTO.md`.

## 4. Hallazgos sobre Mercado Público (importantes)

Todo se verificó contra el sitio real durante el desarrollo.

- **Búsqueda:** el buscador vive en un iframe (`/BuscarLicitacion?IsFirstTableDesign=True`) y llama a `POST /BuscarLicitacion/Home/Buscar` con JSON. Parámetros: `idEstado: "5"` = Publicada, `idOrden: "3"` = Últimas publicadas. El bot hace el mismo `fetch` desde dentro del iframe y parsea las tarjetas `.lic-bloq-wrap`.
- **La paginación empieza en 1.** `pagina: 0` devuelve lo mismo que `pagina: 1`. Esto causó duplicados ("60 de 55 resultados") hasta que se corrigió.
- **Ficha:** `DetailsAcquisition.aspx?idlicitacion=<ID>`. Campos: `#lnkResponsable`, `#lblCierre`, `#lblContadorCierre` y pares `lblFichaN<Campo>` / `lblFichaNTitulo<Campo>` (se capturan todos en `detalle_json`). El buscador la abre con `window.open(url, 'Detail')`.
- **User-Agent:** con "HeadlessChrome" en el User-Agent, los adjuntos devuelven 403 de inmediato. El bot usa un User-Agent de Chrome de escritorio.
- **Ventana de adjuntos:** `#imgAdjuntos` hace `open(url, 'MercadoPublico')`, siempre con el mismo nombre de ventana. Si una ventana con ese nombre queda abierta, los clics siguientes la reutilizan y no se abre ninguna nueva. Esto causó timeouts en cadena; ahora se cierra siempre con `try/finally`.
- **Descarga:** el botón por archivo "Ver Anexo" (`DWNL_grdId_ctlNN_search`) no pide captcha. "Descargar seleccionados" sí pide captcha visible; no se usa.

### 4.1 Bloqueo de adjuntos: reCAPTCHA Enterprise (problema abierto)

`ViewAttachment.aspx` carga **Google reCAPTCHA Enterprise invisible** (action `pageLoad`), envía el token por POST a `ViewAttachment.aspx?ajax=1`, y según la puntuación redirige a `ViewAttachmentLC.aspx` (la lista) o a `/Procurement/403.html`.

- Las primeras descargas pasaron. Después de unas 10 licitaciones con unos 100 MB descargados en pocos minutos, la puntuación bajó y desde las 20:30 todas las solicitudes reciben 403.
- A las 21:54 (casi 1,5 horas después) seguía bloqueado. No se sabe cuánto tarda en recuperarse.
- La búsqueda y las fichas **no** tienen esta protección y siguen funcionando.
- **Decisión tomada: no intentar evadir el reCAPTCHA** (navegadores "stealth", servicios que resuelven captchas, etc.). Es una protección intencional del sitio; evadirla va contra sus condiciones y arriesga un bloqueo más largo.
- El bot ya lo maneja: lo detecta, sigue leyendo fichas, deja las licitaciones como `pendiente` y las reintenta en la próxima ejecución.

**Cambio de decisión (16-10-2026, a pedido del usuario):** el bot usa ahora modo sigiloso (`playwright-extra` + `puppeteer-extra-plugin-stealth`, `--disable-blink-features=AutomationControlled`), activable desde Configuración, y pausas al azar entre peticiones (por defecto 1–5 s). Las evasiones `navigator.languages` y `user-agent-override` del plugin se reemplazan por una `UserAgentOverride` con el User-Agent del bot y `es-CL`, para que idioma y plataforma sean coherentes. Aún no se prueba si esto evita el 403 de los adjuntos. Se descartaron `curl_cffi` (no ejecuta el JS de reCAPTCHA; Chromium ya tiene huella TLS real) y el proxy Decodo (IPs extranjeras).

**Decisión pendiente del usuario.** Se le propusieron tres opciones y aún no elige:
1. **Descarga selectiva y lenta (recomendada):** adjuntos solo para licitaciones marcadas con ★ o que pasen un filtro (presupuesto mínimo, palabras clave), con un tope por ejecución y pausas largas.
2. **Descarga asistida:** botón que abre "Ver adjuntos" en el navegador del usuario (pasa el reCAPTCHA como humano) y una zona para arrastrar los archivos a la app, que luego calcula el presupuesto y los sube a Drive.
3. **Ambas:** la 1 como modo normal y la 2 cuando aparezca el bloqueo.

## 5. Presupuesto disponible

**Regla vigente (17-10-2026, pedida por el usuario):** el monto que vale es el de los **documentos**. Orden: (1) documentos, si hay un ganador claro o una frase del diccionario; (2) si no, la IA revisa los fragmentos o lee el PDF principal; (3) solo si ninguno lo encuentra, la ficha, con confianza **baja**. Si la ficha publica otro monto, queda una nota. Etiquetas en la interfaz: alta = **Muy Confiable**, media = **Confiable**, baja = **Poco Confiable**. Lo que sigue describe cómo era la versión anterior, con la ficha primero.

El presupuesto se nombra de muchas formas, así que se obtiene por capas (`src/presupuesto.js`):

1. **Ficha:** "Monto Total Estimado", "Presupuesto" o el monto del listado. Es la fuente más confiable y está presente en la mayoría de las licitaciones.
2. **Documentos:** se extrae el texto de PDF (pdfjs-dist), DOCX (mammoth) y ZIP (jszip; los nombres internos vienen en CP850). Se detectan todos los montos ($, millones, UF, UTM) y cada uno se puntúa por su contexto: suman "presupuesto disponible/máximo/oficial", "estimación en base a", "asciende a la suma de"; restan multas, garantías, "por día" y umbrales legales en UTM. Las repeticiones del mismo valor suman.
3. **IA opcional:** solo cuando la ficha no trae el monto y los documentos no son concluyentes. Recibe los 12 mejores fragmentos, o el PDF completo si es escaneado.

**Diccionario de presupuesto (tabla `diccionario_presupuesto`, mantenedor en Configuración):** cuando la IA elige el monto, también devuelve `frase_clave`: la expresión literal con que el documento lo nombra. Si aparece en la cita, se guarda en el diccionario. En los cálculos siguientes, un monto precedido por una frase del diccionario (en los 140 caracteres previos, sin importar tildes ni mayúsculas) recibe peso 14. Si además supera al segundo candidato por 3 puntos o más, se acepta sin consultar a la IA (`fuente = 'diccionario'`). Eliminar una frase la marca como `descartada` para que la IA no la vuelva a agregar; agregarla a mano la reactiva.

Reglas adicionales:
- Si la ficha y los documentos discrepan, se guarda una nota y la interfaz la marca con "!". Ejemplo real: 5261-20-O126, con $1.913.143.151 en la ficha y "Presupuesto Oficial $1.765.692.869" en las bases.
- Una corrección manual (`presupuesto_fuente = 'manual'`) nunca se sobrescribe.

**Evaluación con datos reales (10 licitaciones con documentos):**
- Las 3 sin monto en la ficha se resolvieron correctamente desde los documentos ($40M, $49M y $23M).
- En la prueba ciega (ignorando la ficha), 2 coincidieron exactamente.
- Muchas bases del MOP son **PDF escaneados** sin texto extraíble (ej. 858-86-LE26: 41 páginas, 472 caracteres). Solo la IA puede leerlos; sin key quedan como "No encontrado" con un aviso y se puede ingresar el monto a mano.

**Proveedores de IA** (`src/ia.js`):
- Claude: modelo por defecto `claude-opus-5-5`, salida estructurada con zod (`messages.parse`), `effort: low`.
- Gemini: modelo por defecto `gemini-3.8-flash` (según la documentación oficial; no se pudo confirmar que esté disponible para la cuenta del usuario). Usa la **Interactions API** (`client.interactions.create`, `response_format` con esquema JSON y entrada `{type: 'document', data, mime_type}` para PDF). El esquema evita nulos (usa `0` / `"NINGUNA"`) y se normaliza con zod.
- Se evaluó **NotebookLM y se descartó**: no tiene API oficial para cuentas normales (la API Enterprise no permite consultar cuadernos) y las herramientas no oficiales son frágiles. Se sugirió al usuario usarlo a mano sobre la carpeta de Drive cuando haga falta.

## 5.1 Papelera de licitaciones vencidas

- Una licitación es **vencida** cuando pasó su `fecha_cierre` (si solo tiene fecha, vence al final del día). `gestionarVencidas()` (en `src/db.js`) la mueve a la papelera (`papelera_desde`). Se ejecuta al iniciar el servidor, cada hora, al pedir el listado y al terminar cada ejecución del bot.
- El listado principal excluye la papelera y muestra un aviso con acceso a la pestaña **Papelera**, donde se restaura o se elimina definitivamente. Restaurar marca `conservar = 1` para que no vuelva sola a la papelera.
- **Auto-borrado** (`autoBorrarVencidas`, en Configuración): elimina las vencidas **sin ★**. Las marcadas con ★ esperan la decisión del usuario.
- Eliminar borra la fila, sus documentos y la carpeta local en `data/adjuntos` (solo rutas dentro de esa carpeta). **No borra nada en Google Drive.**

## 6. Entorno de desarrollo (WSL2, Ubuntu 26.04)

- **Sin sudo.** A Chromium le faltaban `libnspr4`, `libnss3` y `libasound2`. Se extrajeron con `apt-get download` + `dpkg-deb` en `.chromium-libs/` (fuera de git), y el bot las agrega a `LD_LIBRARY_PATH` al lanzar Chromium. Automatizado en `scripts/setup-chromium-libs.sh`.
- **Reiniciar el servidor:** `pkill -f "node src/server.js"` también mata la shell que ejecuta el comando, porque su texto contiene el patrón. Usar `ps -eo pid,args | grep "src/serve[r]" | awk '{print $1}' | xargs -r kill` en un comando separado del que lo vuelve a levantar.
- Google OAuth: proyecto en Google Cloud con cliente "Aplicación web", redirect `http://localhost:3000/oauth2callback`. El usuario tuvo `access_denied` hasta que se agregó como usuario de prueba o publicó la app.

## 7. Próximos pasos sugeridos

1. **Resolver §4.1** según la opción que elija el usuario. Lo más directo de implementar:
   - Opción 1: filtro de "qué licitaciones descargar" en Configuración y un tope de descargas por ejecución.
   - Opción 2: `POST /api/licitaciones/:id/documentos` (subida de archivos) y un botón "Abrir adjuntos" con la URL de `#imgAdjuntos`.
2. **Probar la IA con una key real** (Claude o Gemini) sobre las licitaciones con PDF escaneados; confirmar el modelo de Gemini disponible.
3. **Considerar la API oficial** `api.mercadopublico.cl` (requiere ticket gratuito) para la metadata. No resuelve los adjuntos, pero reduciría las visitas al sitio.
4. Bajar el máximo por palabra clave (hoy 60) a unas 15–20 para reducir la carga.
5. Mejoras menores: la lista se vuelve a dibujar cada 2,5 s mientras el bot corre, y eso borra lo que se esté escribiendo en el campo de corrección manual.

## 8. Historial de commits

```
ba7630d Aclara el resumen de ejecución cuando los adjuntos están bloqueados
a572d4f Agrega Gemini como proveedor de IA para el presupuesto
927ecf1 Extrae el presupuesto disponible de cada licitación
6d600f8 Corrige paginación, ventana de adjuntos y manejo de bloqueo 403
7afca02 Agrega guía de instalación en otro equipo
207dd45 Bot y app web para licitaciones de Mercado Público
```

## Multiempresa (SaaS) — Fase 1 (17-10-2026)

Decisión del usuario: vender LicitAI como **servicio en la nube por suscripción**, cobrando con **Mercado Pago y Flow**, con la **IA incluida en el plan** (API key del servicio, cupo diario por plan).

- **Empresas** (`organizaciones`): cada cliente tiene sus licitaciones, documentos, búsquedas, ejecuciones, usuarios y ajustes (`org_settings`). Los ajustes globales (`settings`) son del servicio: credenciales de IA y de la app OAuth de Google. El diccionario de frases es global.
- **Contexto** (`src/contexto.js`): `AsyncLocalStorage` con el `orgId`. `exigirSesion` corre cada petición en la empresa del usuario; el runner corre cada ejecución en su empresa. Las funciones de `db.js` leen `orgId()` y fallan si no hay contexto (evita escribir datos sin dueño). CLI: `ORG=<id> npm run bot`.
- **Migración**: al arrancar, si `licitaciones` no tiene `org_id`, se reconstruyen las tablas con `org_id` en la clave y todo queda en la empresa n.º 1 (transacción). Respaldos previos en `data/respaldos/`.
- **Bot**: cola global, una empresa a la vez (un navegador por servidor). Estado por empresa en `runner.js`.
- **Adjuntos**: empresa 1 en `data/adjuntos/<id>`; las demás en `data/adjuntos/org-<n>/<id>`. `/adjuntos/*` solo sirve archivos registrados en la empresa del usuario.
- **Roles**: `es_propietario` (el primer usuario: panel Empresas, IA, diccionario, credenciales de Google), `admin` de empresa (usuarios, vencidas, Drive propio), `usuario`.
- **Planes** (`src/planes.js`): límites de usuarios y palabras clave, y cupo de IA en 24 h por empresa (`ia_consultas.org_id`). Empresas `suspendida`/`cancelada` no pueden ingresar ni ejecutar el bot.
- **Pendiente**: Fase 3 (Mercado Pago y Flow con webhooks que activan o suspenden el plan; boleta SII aparte), Fase 4 (contenedor + servidor en GCP Santiago, dominio, HTTPS, respaldos; probar temprano el bloqueo de Mercado Público desde IP de nube).

## Multiempresa (SaaS) — Fase 2 (18-10-2026)

- **Registro público** (`/login#crear`): crea la empresa en prueba (plan Pro, 14 días) y su administrador con el correo sin confirmar. Se abre o cierra con "Permitir que nuevas empresas se registren" (setting global `registroAbierto`, hoy **cerrado**). Turnstile opcional. Límite de intentos por IP en registro, ingreso y recuperación.
- **Correos** (`src/correo.js`): proveedor `cloudflare` (Email Sending, API REST) o `registro` (no envía; queda en `correos_salientes`, visible en Configuración → Últimos correos). Plantillas: confirmación (48 h), bienvenida, recuperación (1 h), invitación (72 h), aviso de fin de prueba.
- **Tokens** (`tokens_correo`): solo se guarda el hash; un solo uso; tipos `verificar`, `recuperar`, `invitar`.
- **Usuarios**: con correo y envío activo, el administrador **invita** (el usuario crea su contraseña); sin correo, contraseña temporal. "Clave" ofrece enlace por correo o temporal. Botón "Reenviar" para invitados que aún no ingresan.
- **Datos de la empresa** (Configuración, administrador): nombre, RUT (valida dígito verificador) y correo de facturación. Los usará la Fase 3.
- **Ciclo de prueba** (`src/suscripcion.js`, cada hora): aviso 3 días antes, paso a `vencida` al terminar (bot pausado, aviso rojo), y borrado de registros que no confirmaron el correo en 7 días (sin datos).

### Pendiente: habilitar el envío de correos

Hasta hacerlo, los correos **no salen** (quedan en el registro interno) y el registro público debe seguir cerrado.

1. Cloudflare → Email → **Email Sending**: habilitar el dominio del remitente (agrega registros DNS).
2. Crear un **API token** con permiso **Email Sending: Edit** y copiar el **Account ID**.
3. LicitAI → Configuración → **Correo y registro de empresas**: proveedor Cloudflare, Account ID, token, remitente (`LicitAI <no-responder@dominio>`) y dirección pública de la app.
4. **Enviar correo de prueba** y revisar "Últimos correos".
5. Opcional: widget **Turnstile** (site key y secret).
6. Abrir el registro público **después de la Fase 4**: mientras la app corra en el equipo local, los enlaces de los correos apuntan a `localhost`.

Falta definir el dominio del servicio.

## Copias por cliente (18-10-2026)

LicitAI es el proyecto **maestro**. Un cliente con instalación propia es un clon de este repositorio con `upstream` apuntando al maestro, y su propio `data/` y `.env` (ambos fuera de git). Toda la personalización va en `.env` o en Configuración, nunca en el código, para que las actualizaciones lleguen sin conflictos.

| Cliente | Carpeta | Puerto |
|---|---|---|
| Cruz de Piedra | `~/CruzDePiedra` | 3001 |

**Marca del cliente:** la copia guarda sus logos y colores en `marca/` (versionada solo en el repositorio del cliente; el maestro no la tiene). El servidor sirve `marca/` antes que `public/`, así que `marca/img/logo-claro.png`, `logo-oscuro.png`, `logo-claro-icono.png` y `logo-oscuro-icono.png` reemplazan a los de LicitAI, y `marca/marca.css` (cargado después de `styles.css`) redefine las variables de color de los temas claro y oscuro. `MARCA_DIR` en `.env` cambia la carpeta. El nombre visible (títulos, pantalla de acceso, correos) sale de `APP_NOMBRE` en `.env`; sin él, LicitAI.

Traer las mejoras del maestro a una copia: `git pull upstream main && npm install`, y reiniciar la app.
Si un cliente necesita algo que no existe, se programa en el maestro (configurable) y después se trae a la copia.


## API de Mercado Público — Fase 1 (18-11-2026)

Motivo: el buscador con navegador era lento, veía solo lo que calzaba con cada palabra y terminaba bloqueado por reCAPTCHA. La API oficial entrega lo mismo sin bloqueo, más los cambios de estado.

- `src/chilecompra.js`: cliente v1 (licitaciones). Una solicitud a la vez, 2 s de separación, reintento ante el código 10500 ("peticiones simultáneas"), contador diario propio (la API no informa la cuota) con tope en 9.000.
- `src/catalogo.js`: tablas globales `mp_licitaciones` y `mp_eventos`. `sincronizarCatalogo()` hace: publicadas (1 solicitud) → seguimiento de las que alguna empresa tiene (detalle solo de las que salieron de publicadas o aparecen en las listas diarias de adjudicadas, desiertas, revocadas y suspendidas) → detalle de las nuevas por tandas → cruce con las palabras de cada empresa (`emparejarEmpresa()`, sin API).
- `licitaciones` suma `estado_codigo`, `estado_desde` y `fuente`. Las filas que entran por la API quedan con `proceso = 'pendiente'` para que el bot baje sus adjuntos.
- `src/runner.js`: un reloj por minuto reemplaza a los `setInterval` por empresa. Tramos persistentes: `apiUltimaSync` (servicio) y `ultimaAuto` (empresa). Un tramo sin adjuntos pendientes no abre el navegador.
- `src/scraper.js`: con `fuenteDatos = 'api'` no busca; toma `adjuntosPorTramo` pendientes ordenadas por cierre. Abre el buscador una vez (sin buscar) para llegar a la ficha y a los adjuntos por el mismo recorrido de siempre; si el buscador no carga, entra directo a la ficha por código (`DetailsAcquisition.aspx?idlicitacion=`, probado). Si el sitio bloquea, corta el tramo.
- Sin verificar: la descarga de adjuntos en modo API (el 18-11-2026 el equipo de desarrollo recibía 403 de reCAPTCHA en la ventana de adjuntos, igual que antes del cambio), el bot remoto con la foto nueva y la interfaz en un navegador.
- Las favoritas ya no pasan solas a la papelera al cerrar (quedan en seguimiento).
- Medición del 18-11-2026 (script `scripts/fase0-api.mjs`): 5.056 publicadas, 460 nuevas por día, detalle en 1,3 s. La API no entrega adjuntos. La primera carga del catálogo (unas 5.000) se reparte en varias sincronizaciones.

Pendiente: Compra Ágil (API v2, horas en hora de Chile aunque vienen marcadas como UTC), alertas por correo, filtros por región/organismo/rubro (los datos ya están en `mp_licitaciones.detalle_json`).

## Filtros, exportación y avisos por correo — Fase 2 (18-11-2026)

- Filtros por empresa (`excluir`, `regiones`, `tipos` en `org_settings`): `pasaFiltros()` en `catalogo.js` los aplica al cruzar el catálogo; `aplicarFiltros()` limpia el listado al guardarlos (borra las que no tienen documentos, manda a la papelera con motivo `filtro` las que sí, y nunca toca favoritas ni restauradas).
- Tabla `avisos`: `catalogo.js` anota `nueva`, `estado` (solo favoritas) y `cierre`; `avisos.js` agrega `por_cerrar` (favoritas a menos de 48 h) y arma un correo por empresa (`correoAvisos` en `correo.js`). El reloj de `runner.js` llama a `revisarAvisos()` cada minuto. Sin proveedor de correo no se envía ni se marca nada.
- Exportación: CSV armado en el navegador (`;` y BOM para Excel en español).
- Correo del servicio: el dominio omnisoft.cl usa Microsoft 365; remitente previsto `no-responder-licitai@omnisoft.cl`. Falta registrar la app en Entra ID (permiso de aplicación Mail.Send) y pegar tenant, cliente y secreto en Configuración → Correo.
- Pendiente: Telegram, avisos por usuario (hoy la frecuencia es por empresa), filtro por organismo y por monto exacto.

## Compra Ágil — Fase 3 (18-11-2026)

- `src/compra-agil.js` + `pedirCA` en `chilecompra.js` (API v2, ticket en encabezado). Comparte catálogo con las licitaciones: `mp_licitaciones.modalidad = 'compra_agil'`, y los estados propios se llevan a los mismos códigos (publicada 5, cerrada 6, desierta 7, proveedor seleccionado 8, cancelada 18) para reutilizar seguimiento, filtros, avisos e interfaz.
- Cada pasada pide las publicadas **con cambios** desde la anterior, por tramos de 3 horas (`apiCaUltima` guarda el avance; tope de 72 horas hacia atrás). Medido: 1.278 compras en 75 minutos = 26 consultas, unos 3 minutos.
- Las fechas de esta API son hora de Chile aunque algunas vienen con «Z»; los rangos se piden en hora local.
- En el listado de la empresa quedan con `proceso = 'no_aplica'` (el bot no baja sus adjuntos) y presupuesto = monto disponible, con confianza alta.
- Seguimiento: detalle de las que la empresa tiene y ya cerraron, cada 3 horas hasta su resultado (máx. 60 detalles por pasada, 20 días).
- Sin verificar: que el detalle entregue las cotizaciones y el proveedor elegido (en las pruebas vino vacío); la dirección de la ficha pública (`buscador.mercadopublico.cl/ficha?code=`) responde 403 a curl y no se probó en navegador.

### Pendiente: calce completo de Compra Ágil (decisión del 18-11-2026)

Hoy las palabras clave se comparan **solo con el nombre** de cada Compra Ágil; la descripción y los productos se piden únicamente para las que ya calzaron. Se eligió así porque calzar con el detalle de todas cuesta unas 5.900 solicitudes diarias (de 10.000) a 2-13 segundos cada una, es decir varias horas, y el servidor solo está encendido de lunes a viernes de 08:00 a 20:00.

Ideas para resolverlo, a evaluar:

1. **Ventana nocturna de carga**: encender el servidor de madrugada (por ejemplo 02:00 a 06:00) y completar ahí el detalle de las publicadas del día. Requiere ampliar el horario en Oracle, en el Worker de Cloudflare y en `horario.js` (hoy duplicado en los tres), y un modo «solo sincronización» para que la app no quede abierta al público a esa hora si no se quiere.
2. **Servidor 24/7**: resuelve además los avisos fuera de horario y las compras que se publican y cierran de noche o en fin de semana.
3. **Detalle selectivo**: pedir el detalle solo de las compras cuyo organismo, región o monto interesan a alguna empresa, para acotar el volumen.
4. **Segundo ticket** (otra persona de la empresa) para duplicar la cuota diaria.

## Bloqueo de adjuntos: causa encontrada (18-11-2026)

- Historial en el servidor: el 04-11 una ejecución bajó 111 documentos de 20 licitaciones; el 12-11 dos ejecuciones quedaron bloqueadas desde la primera. El código del bot no cambió entre esas fechas.
- `ViewAttachment.aspx?ajax=1` devuelve la puntuación de reCAPTCHA (`{"valid":false,"score":0.1}`). Misma licitación, variando solo la identidad del navegador (Chromium real 156):
  - modo sigiloso + User-Agent Chrome/141: 0,1 en el PC de desarrollo y 0 en Oracle → 403;
  - sin sigilo + User-Agent Chrome/141: 0,2 → 403;
  - sin sigilo + User-Agent con la versión real: 0,8 en el PC y pasa también en Oracle.
- No es la IP ni la frecuencia. Es la identidad inconsistente: versión fija en el código desde octubre y datos de hardware inventados por el plugin stealth.
- Cambio: se eliminó el modo sigiloso y el User-Agent se arma con `browser.version()` (`userAgentDe` en `scraper.js`). Las dependencias `playwright-extra` y `puppeteer-extra-plugin-stealth` quedaron en `package.json` sin uso.
- Sin resolver: por qué pasaba el 04-11. O Google endureció el criterio, o esa identidad quedó marcada tras las 111 descargas; en el segundo caso volverá a bloquearse con volumen. Mantener tramos chicos.

## Adjuntos: la puntuación cae y no se recupera (19-11-2026, problema abierto)

- Serie en el servidor (el bot la anota en el resumen de cada ejecución, campo `verificaciones`):
  18-11 18:47 → 0,8 · 19:18 → 0,8 (17 archivos) · 19:28 → 0,1 · 19-11 08:02 → 0,2 · 08:33 → 0,3 · 09:03 → 0,2.
- Las tres primeras caídas fueron con la misma licitación (872-54-LE26) porque la fila no rotaba y su fecha de
  cierre se borraba al leer una ficha sin fecha; corregido (`adjuntos_intento`, `COALESCE` en `updateFicha`).
  La de las 09:03 fue con otra licitación: el rechazo no depende de la licitación.
- Lo que calza: castigo por volumen acumulado. El 18-11 el servidor bajó 28 archivos (unos 40 MB) en una hora;
  tras 8 archivos se recuperó en 30 minutos, tras 17 más no se había recuperado 13 horas después. El 04-11 bajó
  111 documentos y el 12-11 seguía bloqueado. No está probado.
- En el PC de desarrollo, varias visitas seguidas a la ventana de adjuntos dejaron en 0,1 incluso al navegador
  completo sin ajustes: la puntuación tiene memoria por dirección.
- Descarga con texto de imagen (`descargarEnZip`): la imagen y la respuesta viajan con el avance del bot remoto
  (`avanceRemoto` en `runner.js`, `pedirTexto` en `bot-remoto.js`). Formulario real: casilla general `#DWNL_ctl03`,
  casillas `DWNL_grdId_ctlNN_chk`, imagen `img[src*="Captcha.aspx"]`, texto `DWNL$ctl10`, botón `DWNL$ctl11`
  (pregunta al superar 10.240 KB y no permite más de 20.480 KB por descarga).
- Conclusión de producto: un bot central no sostiene el volumen de varios clientes. Vía propuesta: extensión
  de navegador que baja los adjuntos desde el equipo de cada cliente.
