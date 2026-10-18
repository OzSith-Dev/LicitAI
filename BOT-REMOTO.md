# Bot remoto (por ejemplo, en un servidor en Chile)

Mercado Público restringe el acceso desde fuera de Chile: la página de adjuntos responde 403 a las IP
extranjeras. Por eso el bot se puede separar de la app web y correr en un servidor chileno dentro de Docker.
La web y la base de datos pueden quedar en cualquier parte.

```
 Servidor en Chile                          Servidor de la web (cualquier país)
┌───────────────────────┐   HTTPS + token   ┌───────────────────────────────┐
│ Docker: bot remoto    │ ◄──────────────── │ App web + base de datos       │
│ Chromium + scraper    │ ────────────────► │ cola de ejecuciones, log      │
│ copia de trabajo      │  resultados y     │ en vivo, adjuntos             │
│ y caché de adjuntos   │  adjuntos nuevos  │                               │
└───────────────────────┘                   └───────────────────────────────┘
        │ navega con IP chilena
        ▼
  mercadopublico.cl
```

## Cómo funciona

1. La web pone en cola las ejecuciones: el botón «Ejecutar bot ahora» y las programadas cada N horas.
   Con `BOT_TOKEN` configurado, la web **ya no abre el navegador**: deja la ejecución en la cola.
2. El bot remoto pregunta a la web cada 15 s si hay trabajo (`POST /api/bot/tomar`). Al tomar uno recibe
   una foto de los datos de esa empresa: palabras clave, ajustes, licitaciones, documentos, diccionario de
   presupuestos y credenciales de Drive e IA.
3. El bot carga esa foto en su propia base local y ejecuta el bot de siempre (`scraper.js`): busca,
   lee las fichas, descarga los adjuntos, calcula los presupuestos y sube los documentos a Drive.
4. Mientras trabaja envía el log cada 2,5 s (`/api/bot/avance`), así que el log en vivo y el botón
   «Detener» funcionan igual que antes.
5. Al terminar sube los adjuntos nuevos (`PUT /api/bot/archivo`) y luego **solo lo que cambió**
   (`/api/bot/resultado`). Si el usuario cambió algo en la web mientras tanto (favorita o presupuesto
   manual), no se pisa.

Algunos detalles más:

- **Si la web no responde al terminar**, el resultado queda guardado en el volumen del bot y se
  entrega en cuanto vuelva.
- **Si el bot se cae a mitad de camino**, después de 10 minutos sin noticias la web da la ejecución
  por interrumpida y la empresa puede volver a ejecutar.
- **Los adjuntos que el bot no tiene** (por ejemplo, la primera vez) los trae desde la web al empezar
  y los guarda en su volumen. Así puede calcular presupuestos sin volver a descargarlos de Mercado
  Público.

## 1. Preparar la web

En el `.env` de la web:

```bash
BOT_TOKEN=<valor largo y secreto>   # generar con: openssl rand -hex 32
HOST=0.0.0.0                        # o dejar 127.0.0.1 detrás de un proxy (nginx, Caddy, Cloudflare Tunnel)
```

Reinicia la web. Desde ese momento la web no ejecuta el bot por su cuenta.

La web tiene que ser accesible desde el servidor chileno **por HTTPS**, porque el token y las
credenciales de Drive e IA viajan en cada trabajo. Usa un dominio con certificado, un proxy con TLS
o un túnel.

Para volver al bot local, quita `BOT_TOKEN` y reinicia la web.

## 2. Instalar el bot en el servidor chileno

Se necesitan Docker y Docker Compose. En el servidor:

```bash
git clone <repositorio> licitai && cd licitai
cp .env.bot.example .env.bot      # completar WEB_URL y BOT_TOKEN (el mismo de la web)
docker compose -f docker-compose.bot.yml up -d --build
docker compose -f docker-compose.bot.yml logs -f
```

En el log debe aparecer `Bot remoto conectado a https://…`. Luego pulsa «Ejecutar bot ahora» en la
web: en el log en vivo aparecerá «Ejecución tomada por el bot remoto».

Para actualizar el bot:

```bash
git pull && docker compose -f docker-compose.bot.yml up -d --build
```

Variables de `.env.bot`:

| Variable | Para qué |
|---|---|
| `WEB_URL` | Dirección pública de la web, sin `/` al final. |
| `BOT_TOKEN` | El mismo valor que en la web. |
| `BOT_NOMBRE` | Nombre que aparece en el log (opcional). |
| `BOT_ESPERA_SEG` | Cada cuántos segundos pregunta si hay trabajo (opcional, 15 por defecto). |

El volumen `bot-datos` guarda la copia de trabajo y la caché de adjuntos. Se puede borrar sin perder
nada: la web es la fuente de verdad.

## Sin Docker

También funciona con Node 24 directamente (en Linux hay que tener las librerías de Chromium:
`npx playwright install --with-deps chromium`):

```bash
WEB_URL=https://… BOT_TOKEN=… DATA_DIR=./datos-bot node src/bot-remoto.js
```

`DATA_DIR` tiene que ser una carpeta propia del bot, nunca la de una web: el bot vacía su base local
en cada trabajo, y se niega a hacerlo si encuentra usuarios en ella.

## Seguridad

- El token da acceso a los datos de las empresas que el bot atiende. Guárdalo como una contraseña y
  cámbialo en ambos lados si se filtra.
- La web solo acepta del bot cambios para la empresa de la ejecución que tomó. La empresa (plan,
  nombre) no la puede modificar.
- De los ajustes globales, el bot solo recibe los de Drive e IA, nunca los de correo ni Turnstile.

## Archivos

- `src/bot-remoto.js`: el programa del bot (bucle: pedir trabajo, ejecutar, entregar).
- `src/bot-api.js`: la API `/api/bot/*` de la web (solo existe con `BOT_TOKEN`).
- `src/sincro.js`: arma la foto, la carga en el bot, calcula los cambios y los aplica en la web.
- `src/runner.js`: la cola es la misma para el bot local y el remoto (`BOT_REMOTO`).
- `Dockerfile`, `docker-compose.bot.yml`, `.env.bot.example`.
