# LicitAI

Bot + app web que:

1. Entra a **www.mercadopublico.cl** y busca licitaciones por las palabras clave que configures, con estado **Publicada** y orden **Últimas publicadas**.
2. Del listado captura **ID**, **nombre** y **descripción corta** (además de organismo, monto y fechas).
3. Abre cada licitación (ventana emergente de la ficha) y lee el **responsable**, la **fecha de cierre** y los **días que faltan para el cierre**, además del resto de la ficha.
4. Entra a **Ver adjuntos** y descarga cada anexo.
5. Sube los adjuntos a **Google Drive** (una subcarpeta por licitación dentro de la ruta que configures).
6. Obtiene el **presupuesto máximo/disponible** de cada licitación (ver abajo).
7. Muestra todo en un listado dinámico con filtros, días al cierre en vivo y links a cada documento.

## Requisitos

- Node.js 22.13 o superior (usa `node:sqlite`).
- Chromium de Playwright.

Para clonar e instalar en otro equipo, ver [INSTALACION.md](INSTALACION.md).

## Instalación

```bash
npm install
npm run setup:chromium   # descarga Chromium y, si faltan librerías del sistema, las extrae localmente sin sudo
npm start                # http://localhost:3000
```

Variables opcionales: `PORT` (3000), `HOST` (127.0.0.1), `DATA_DIR` (./data), `HEADLESS=false` para ver el navegador mientras trabaja.

## Uso

1. **Configuración → Palabras clave**: agrega palabras (Enter), define el máximo de licitaciones por palabra y, si quieres, ejecución automática cada N horas.
2. **Configuración → Google Drive** (opcional, ver abajo).
3. **Ejecutar bot ahora**. El log se ve en vivo y el listado se actualiza solo.

Las licitaciones ya procesadas no se vuelven a descargar (salvo que actives *Reprocesar*). Si conectas Drive después, los documentos ya descargados se suben en la siguiente ejecución.

Para ejecutarlo desde cron sin la web: `npm run bot`.

Para correr el bot en otra máquina (por ejemplo, en Docker en un servidor en Chile) y dejar la web en cualquier parte, ver [BOT-REMOTO.md](BOT-REMOTO.md).

## API de Mercado Público (recomendado)

Con un ticket de la [API de ChileCompra](https://www.chilecompra.cl/api/) (gratis, se pide con Clave Única) la app deja de buscar con el navegador:

- **Licitaciones nuevas**: una sincronización trae todas las publicadas y pide el detalle de cada una una sola vez. Cada empresa ve las que calzan con sus palabras clave (las más recientes, hasta el máximo por palabra).
- **Seguimiento**: el estado (publicada, cerrada, adjudicada, desierta, revocada, suspendida) y la fecha de cierre de las licitaciones ya capturadas se actualizan solos, sin repetir la búsqueda. Las ★ favoritas no pasan a la papelera al cerrar: quedan en el listado (filtro *En seguimiento*) con su resultado, el acta y los proveedores adjudicados.
- **Bot**: solo baja adjuntos, por tramos (por ejemplo 8 licitaciones cada 2 horas), empezando por las que cierran antes. Pocas visitas y espaciadas reducen el bloqueo anti-bots del sitio.

Dónde se configura:

| Qué | Quién | Dónde |
|---|---|---|
| Ticket, cada cuánto se sincroniza y cuántas licitaciones nuevas por sincronización | Propietario del servicio | Configuración → API de Mercado Público (o `CHILECOMPRA_TICKET` en `.env`) |
| Cada cuánto trabaja el bot, cuántas licitaciones por tramo y si baja adjuntos de todas o solo de las ★ | Administrador de cada empresa | Buscador → Alcance |
| Ventana horaria del bot | Administrador de cada empresa | Configuración → Horario del bot |

Los tramos se cuentan desde la última ejecución guardada, así que sobreviven a los reinicios: al encender el servidor se retoma lo atrasado. La API permite 10.000 solicitudes al día por ticket; la app se detiene en 9.000 y muestra el consumo del día.

Sin ticket todo funciona como antes: el bot busca en el sitio por cada palabra clave.

### Extensión de navegador (vía recomendada para los adjuntos)

La carpeta [`extension/`](extension/) es una extensión de Chrome (también sirve en Edge). Cuando el usuario abre «Ver adjuntos» en una licitación de Mercado Público, agrega un panel con el botón **Enviar adjuntos a LicitAI**: baja cada archivo con el navegador y la sesión del propio usuario y lo envía a su cuenta. No depende del bot ni de su puntuación, y LicitAI no guarda claves de Mercado Público.

1. En LicitAI: Configuración → Extensión de navegador → **Crear clave** (personal, se muestra una sola vez).
2. En Chrome: `chrome://extensions` → «Modo de desarrollador» → «Cargar descomprimida» → carpeta `extension`.
3. Ícono de LicitAI → dirección del sitio y clave → «Guardar y probar».
4. En Mercado Público: abrir una licitación del listado → «Ver adjuntos» → botón del panel.

Con la extensión instalada, el botón **Descargar adjuntos** de LicitAI la usa como puente: abre la ficha en una pestaña en segundo plano, pasa a la lista de adjuntos, envía los archivos y cierra la pestaña; el avance se ve en LicitAI. El bot ya no baja adjuntos por defecto (Buscador → Alcance → «El bot baja adjuntos de: Ninguna»); sin extensión, el botón avisa que hay que instalarla. Quien prefiera el bot puede volver a activarlo ahí mismo.

Límites actuales: la licitación debe estar ya en el listado de la empresa; solo licitaciones (Compra Ágil usa otro sitio); se instala a mano (aún no está en la tienda de Chrome).

### Descargar adjuntos con el texto de la imagen

En cada licitación sin adjuntos hay un botón **Descargar adjuntos**. El bot abre la ventana de adjuntos de Mercado Público, marca todos los archivos y usa «Descargar seleccionados», que los entrega juntos en un ZIP. Ese botón del sitio exige escribir el texto de una imagen: LicitAI muestra la imagen y **el usuario escribe el texto** (el bot no la lee). Si la imagen no se entiende se puede pedir otra; si el texto no coincide, se vuelve a pedir (hasta 3 veces). Sin respuesta en 4 minutos, la descarga se cancela. Los archivos se guardan por separado; si suman más de 18 MB se bajan por grupos (un texto por grupo).

### Compra Ágil

Con el mismo ticket, la sincronización trae también las **Compras Ágiles** publicadas (compras de hasta 100 UTM, con plazos cortos). Aparecen en el mismo listado con la etiqueta *Compra Ágil*, con sus filtros, seguimiento de estado (cerrada, desierta, cancelada, proveedor seleccionado), segundo llamado y avisos. En Buscador → Alcance → *Qué buscar* se elige entre licitaciones y Compras Ágiles juntas, solo licitaciones o solo Compras Ágiles; el máximo por palabra se aplica aparte a cada modalidad.

Límites actuales:

- **Se buscan solo por su nombre.** Las que mencionan la palabra clave únicamente en la descripción o en los productos no se detectan (ver «Pendiente» en HANDOFF.md).
- **Sin adjuntos descargados**: la API solo entrega el nombre de cada documento; se abren en Mercado Público.
- Con el servidor apagado de noche y los fines de semana, una compra que se publica y cierra en ese lapso no alcanza a verse.

### Filtros, exportación y avisos

- **Filtros** (Buscador → Filtros): palabras que descartan una licitación, regiones y tamaño (L1 a LR; el tamaño solo aplica a las licitaciones). Se aplican a lo que llega por la API; al cambiarlos, lo que deja de calzar sale del listado (las ★ favoritas no se tocan) y lo que vuelve a calzar regresa.
- **Listado**: filtro por región y botón **Exportar**, que descarga lo que se ve en pantalla como CSV para Excel.
- **Avisos por correo** (Configuración → Avisos por correo, administrador): un solo correo con las licitaciones nuevas, los cambios de fecha de cierre, el resultado de las favoritas y las favoritas a las que les quedan menos de 48 horas. Frecuencia: un resumen al día, cada vez que hay novedades (mínimo 15 minutos entre correos) o desactivado. Lo reciben los usuarios activos con correo confirmado. Requiere el correo del servicio configurado (Configuración → Correo); mientras no lo esté, los avisos se guardan hasta 7 días.

## Conectar Google Drive

1. En [Google Cloud Console](https://console.cloud.google.com/) crea un proyecto y habilita **Google Drive API**.
2. Configura la **pantalla de consentimiento OAuth** (tipo Externo) y agrega tu correo como usuario de prueba.
3. Crea un **ID de cliente OAuth** tipo *Aplicación web* con URI de redireccionamiento `http://localhost:3000/oauth2callback` (debe coincidir con la URL desde la que abres la app).
4. Pega Client ID y Client Secret en la app, define la ruta (ej. `MercadoPublico/Licitaciones`) y presiona **Conectar con Google**.

La app usa el permiso `drive.file`: solo ve los archivos y carpetas que ella misma crea, no el resto de tu Drive. Por eso la ruta configurada la crea la app (si ya existe una carpeta con ese nombre creada a mano, la app creará otra propia).

Sin Drive conectado, los adjuntos quedan en `data/adjuntos/<ID>/` y la app los enlaza localmente.

## Presupuesto disponible

El presupuesto se nombra de muchas formas en las bases ("presupuesto disponible", "monto estimado", "estimación en base a", "valor referencial", "no podrá exceder"…), así que se obtiene por capas (`src/presupuesto.js`):

1. **Ficha** de Mercado Público: "Monto Total Estimado", "Presupuesto" o el monto del listado. Es la fuente más confiable.
2. **Documentos**: se extrae el texto de PDF, Word y ZIP, se detectan todos los montos ($, millones, UF, UTM) y cada uno se puntúa según las frases que lo rodean. Suman frases como "presupuesto disponible"; restan "multa", "garantía", "por día" o umbrales legales como "1.000 UTM". Las repeticiones del mismo valor suman confianza.
3. **IA** (opcional, **Claude** o **Gemini**, con API key en Configuración): solo cuando no hay valor en la ficha y los documentos no son concluyentes. Recibe únicamente los mejores fragmentos, no los documentos completos. También lee directamente los PDF escaneados, que no tienen texto extraíble.
   - Claude: API key en [platform.claude.com](https://platform.claude.com/settings/keys) (pago por uso). Modelo por defecto `claude-opus-5-5`.
   - Gemini: API key en [Google AI Studio](https://aistudio.google.com/apikey) (tiene nivel gratuito con límites). Modelo por defecto `gemini-3.8-flash`.
   - También se pueden entregar por variables de entorno: `ANTHROPIC_API_KEY` o `GEMINI_API_KEY`.

Si la ficha y los documentos no coinciden, la app lo marca con "!". En el detalle de cada licitación se ve la cita de donde salió el monto y otros montos candidatos ("Usar este"), y se puede corregir a mano. Un valor manual no se sobrescribe en ejecuciones posteriores.

## Estructura

```
src/chilecompra.js  cliente de la API de Mercado Público (una solicitud a la vez, conteo diario)
src/catalogo.js  catálogo por API: licitaciones nuevas, seguimiento de estados y cruce con palabras clave
src/compra-agil.js  Compra Ágil (API v2): publicadas con cambios, detalle de las que calzan y seguimiento
src/extension-api.js  API de la extensión de navegador (clave personal por usuario)
extension/       extensión de Chrome que envía los adjuntos desde el navegador del usuario
src/avisos.js    avisos por correo de novedades (resumen por empresa)
src/texto.js     coincidencia de palabras clave
src/scraper.js   bot Playwright (adjuntos; sin ticket también busca y lee la ficha)
src/drive.js     OAuth2 + subida a Google Drive
src/presupuesto.js  extracción del presupuesto (ficha, texto de documentos, IA)
src/ia.js        proveedores de IA (Claude y Gemini) con el mismo formato de respuesta
src/db.js        SQLite (licitaciones, documentos, configuración, ejecuciones)
src/runner.js    cola de ejecuciones y tramos automáticos (sincronización con la API y bot de cada empresa)
src/server.js    API REST y servidor de la app web
public/          interfaz web
data/            base de datos y adjuntos descargados (no versionar)
```

## Notas sobre el sitio

- La búsqueda usa el mismo endpoint que el buscador del sitio (`/BuscarLicitacion/Home/Buscar`, `idEstado=5` Publicada, `idOrden=3` Últimas publicadas) ejecutado dentro de la página.
- La página de adjuntos responde 403 a navegadores con User-Agent "HeadlessChrome"; el bot usa un User-Agent de Chrome de escritorio.
- Los adjuntos se descargan uno a uno con el botón "Ver Anexo", que no pide captcha (el botón "Descargar seleccionados" sí lo pide).
- Si Mercado Público cambia su HTML, los selectores a revisar están en `src/scraper.js`.
