# Handoff — Postulador Mercado Público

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

Repositorio: `git@github.com:OzSith-Dev/postulador-mercado-publico.git`, rama `main`.

## 3. Arquitectura

Node.js 24 (ESM), sin framework de frontend.

| Archivo | Rol |
|---|---|
| `src/scraper.js` | Bot Playwright: búsqueda, ficha, adjuntos, Drive, presupuesto |
| `src/presupuesto.js` | Extracción del presupuesto por capas (ficha → texto de documentos → IA) |
| `src/ia.js` | Claude (`@anthropic-ai/sdk`) y Gemini (`@google/genai`) detrás de la misma interfaz |
| `src/drive.js` | OAuth2 (scope `drive.file`) y subida de archivos |
| `src/db.js` | SQLite con `node:sqlite`, migraciones simples con `ALTER TABLE` |
| `src/runner.js` | Una ejecución a la vez y programación cada N horas |
| `src/server.js` | API REST con Express 5 y archivos estáticos |
| `public/` | Interfaz (HTML, CSS y JS sin dependencias) |

Las credenciales (Drive y las keys de IA) se guardan en la tabla `settings` de `data/app.db`, no en `.env`.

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

**Decisión pendiente del usuario.** Se le propusieron tres opciones y aún no elige:
1. **Descarga selectiva y lenta (recomendada):** adjuntos solo para licitaciones marcadas con ★ o que pasen un filtro (presupuesto mínimo, palabras clave), con un tope por ejecución y pausas largas.
2. **Descarga asistida:** botón que abre "Ver adjuntos" en el navegador del usuario (pasa el reCAPTCHA como humano) y una zona para arrastrar los archivos a la app, que luego calcula el presupuesto y los sube a Drive.
3. **Ambas:** la 1 como modo normal y la 2 cuando aparezca el bloqueo.

## 5. Presupuesto disponible

El presupuesto se nombra de muchas formas, así que se obtiene por capas (`src/presupuesto.js`):

1. **Ficha:** "Monto Total Estimado", "Presupuesto" o el monto del listado. Es la fuente más confiable y está presente en la mayoría de las licitaciones.
2. **Documentos:** se extrae el texto de PDF (pdfjs-dist), DOCX (mammoth) y ZIP (jszip; los nombres internos vienen en CP850). Se detectan todos los montos ($, millones, UF, UTM) y cada uno se puntúa por su contexto: suman "presupuesto disponible/máximo/oficial", "estimación en base a", "asciende a la suma de"; restan multas, garantías, "por día" y umbrales legales en UTM. Las repeticiones del mismo valor suman.
3. **IA opcional:** solo cuando la ficha no trae el monto y los documentos no son concluyentes. Recibe los 12 mejores fragmentos, o el PDF completo si es escaneado.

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
