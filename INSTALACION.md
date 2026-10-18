# Instalación en otro equipo

Guía para clonar y poner en marcha LicitAI en un equipo nuevo.

## 1. Prerrequisitos

| Requisito | Versión / detalle | Cómo verificar |
|---|---|---|
| Git | Cualquier versión reciente | `git --version` |
| Acceso al repositorio | Clave SSH registrada en GitHub, o HTTPS con token personal | `ssh -T git@github.com` |
| Node.js | **22.13 o superior** (usa `node:sqlite` sin flags). Recomendado: 24 LTS | `node --version` |
| npm | Viene con Node.js | `npm --version` |
| Conexión a internet | Acceso a `www.mercadopublico.cl`, `googleapis.com` y `playwright.azureedge.net` (descarga de Chromium) | — |
| Espacio en disco | ~400 MB (dependencias + Chromium) más lo que ocupen los adjuntos | — |
| Puerto libre | 3000 (o el que definas con `PORT`) | — |

### Sistema operativo

- **Linux / WSL2 (Ubuntu, Debian):** soportado. Chromium necesita algunas librerías del sistema (`libnss3`, `libnspr4`, `libasound2`). El script `npm run setup:chromium` las instala con `sudo` o, si no hay sudo, las extrae localmente en `.chromium-libs/`. Requiere `apt-get` y `dpkg-deb`.
- **Windows (nativo):** soportado. El script de setup es bash, así que en su lugar ejecuta `npx playwright install chromium`.
- **macOS:** soportado. Usa `npx playwright install chromium`.

### Instalar Node.js (si no lo tienes)

Recomendado con [nvm](https://github.com/nvm-sh/nvm) en Linux/macOS:

```bash
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash
nvm install 24
```

En Windows, descarga el instalador LTS desde [nodejs.org](https://nodejs.org/).

### Acceso SSH a GitHub (si no lo tienes)

```bash
ssh-keygen -t ed25519 -C "tu-correo@ejemplo.com"
cat ~/.ssh/id_ed25519.pub   # copia esta clave en GitHub → Settings → SSH and GPG keys
ssh -T git@github.com       # debe responder "Hi <usuario>!"
```

## 2. Clonar e instalar

```bash
git clone git@github.com:OzSith-Dev/LicitAI.git
cd LicitAI
npm install
npm run setup:chromium        # Linux/WSL
# npx playwright install chromium   # Windows / macOS
npm start
```

Abre **http://localhost:3000**. Ejecuta siempre los comandos desde la carpeta raíz del proyecto: la app busca `public/` y `data/` en relación al directorio actual.

## 3. Lo que NO viene en el repositorio

La carpeta `data/` está excluida de git (contiene datos locales y credenciales). En un equipo nuevo la app parte vacía:

| Qué | Dónde vive | Qué hacer en el equipo nuevo |
|---|---|---|
| Palabras clave y configuración | `data/app.db` | Volver a configurarlas en **Configuración** |
| Credenciales y conexión de Google Drive | `data/app.db` | Volver a conectar (ver sección 4) |
| API key de Claude o Gemini | `data/app.db` | Volver a pegarla en **Configuración → Presupuesto disponible** |
| Licitaciones capturadas e historial | `data/app.db` | Se vuelven a capturar al ejecutar el bot |
| Adjuntos descargados | `data/adjuntos/` | Se vuelven a descargar; los ya subidos a Drive siguen allí |

Si prefieres llevar todo tal cual, copia la carpeta `data/` completa del equipo anterior (con la app detenida) a la raíz del proyecto en el equipo nuevo.

## 4. Google Drive en el equipo nuevo

Puedes reutilizar el mismo Client ID y Client Secret de Google Cloud, pero:

1. Si la app se abre en una URL distinta (otro puerto, otro host, o `127.0.0.1` en vez de `localhost`), agrega esa URL de retorno en Google Cloud Console → **Credenciales → tu ID de cliente OAuth → URI de redireccionamiento autorizados**, por ejemplo `http://localhost:3000/oauth2callback`. La URL exacta aparece en la app, en **Configuración → Google Drive → ¿Cómo obtengo el Client ID…?**
2. En la app, pega Client ID y Client Secret, define la ruta de carpeta y presiona **Conectar con Google**.
3. Si la pantalla de consentimiento está en modo *Prueba*, la cuenta de Google con la que te conectes debe estar en la lista de **usuarios de prueba**.

Nota: con el permiso `drive.file`, cada conexión solo ve lo que la app creó con ese mismo Client ID. Si usas el mismo Client ID y la misma ruta, la app reutiliza las carpetas existentes.

## 5. Variables de entorno opcionales

| Variable | Por defecto | Uso |
|---|---|---|
| `PORT` | `3000` | Puerto de la app web |
| `HOST` | `127.0.0.1` | Usa `0.0.0.0` para abrirla desde otros equipos de la red |
| `DATA_DIR` | `./data` | Carpeta de base de datos y adjuntos |
| `HEADLESS` | `true` | `false` para ver el navegador mientras el bot trabaja |
| `ANTHROPIC_API_KEY` | — | API key de Claude (alternativa a ingresarla en Configuración) |
| `GEMINI_API_KEY` | — | API key de Gemini (alternativa a ingresarla en Configuración) |
| `EMPRESA_NOMBRE` | `Mi empresa` | Nombre de la primera empresa al crear una base nueva |

Ejemplo: `PORT=8080 HOST=0.0.0.0 npm start`

`npm start` y `npm run bot` también leen un archivo `.env` en la raíz del proyecto (fuera de git), si existe:

```
PORT=3001
EMPRESA_NOMBRE=Cruz de Piedra
```

## 6. Verificación rápida

1. `npm start` muestra `LicitAI en http://localhost:3000`.
2. En **Configuración**, agrega una palabra clave (por ejemplo `computadores`), pon `2` en máximo por palabra y guarda.
3. Presiona **Ejecutar bot ahora**: el log debe mostrar las licitaciones encontradas, el responsable, la fecha de cierre y los adjuntos descargados.

## 7. Problemas comunes

| Síntoma | Causa probable | Solución |
|---|---|---|
| `error while loading shared libraries: libnspr4.so` | Faltan librerías de Chromium (Linux) | `npm run setup:chromium` |
| `Executable doesn't exist at .../ms-playwright/...` | Chromium no descargado | `npx playwright install chromium` |
| `No such built-in module: node:sqlite` | Node.js anterior a 22.13 | Actualiza Node.js |
| `EADDRINUSE` al iniciar | Puerto ocupado | `PORT=3001 npm start` |
| `redirect_uri_mismatch` al conectar Drive | URL de retorno no registrada | Ver sección 4, paso 1 |
| `access_denied` al conectar Drive | Tu cuenta no es usuario de prueba | Agrégala en la pantalla de consentimiento OAuth |
| Adjuntos con error 403 | Mercado Público bloqueó el acceso | Reintenta más tarde; revisa `USER_AGENT` en `src/scraper.js` |
