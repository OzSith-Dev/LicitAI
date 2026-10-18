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

## Opción A: web y bot en una VM de Oracle Cloud en Santiago (recomendada)

Todo queda en un solo servidor con IP chilena, en tres contenedores:

- `web`: la app y la base de datos.
- `bot`: el navegador.
- `caddy`: el HTTPS automático.

El bot habla con la web por la red interna de Docker. Archivo: `docker-compose.yml`.

Sirve cualquier VM Linux en Chile. Aquí se usa Oracle Cloud, que tiene regiones en Santiago
(`sa-santiago-1`) y Valparaíso, y una capa gratuita con máquinas ARM (Ampere).

### A1. Crear la VM

En cloud.oracle.com, con la región **Chile Central (Santiago)** seleccionada arriba a la derecha, entra a
**Compute › Instances › Create instance**:

- **Image:** Canonical Ubuntu 24.04.
- **Shape:** `VM.Standard.A1.Flex` (Ampere, ARM) con **2 OCPU y 12 GB**. Entra en la capa gratuita.
  - Si aparece «Out of capacity», prueba otro *availability domain* o inténtalo más tarde.
  - También sirve una AMD con 4 GB o más, aunque esa es de pago.
- **Networking:** deja que cree la VCN y la subred pública, con «Assign a public IPv4 address» activado.
- **Add SSH keys:** «Generate a key pair for me» y **descarga la clave privada**. Es la única forma de
  entrar.
- **Boot volume:** 50 GB.

**Abrir los puertos 80 y 443**, en dos lugares:

1. **En Oracle:** entra a la instancia › su **Subnet** › **Security List** › **Add Ingress Rules**.
   Agrega dos reglas con Source CIDR `0.0.0.0/0`, protocolo TCP y puertos de destino `80` y `443`.
2. **Dentro de la VM:** las imágenes de Oracle traen un firewall propio que bloquea todo excepto SSH.
   Se abre en A3.

Para que la IP no cambie, en la instancia entra a **Attached VNICs › IPv4 Addresses**, edita la IP
pública y elige **Reserved public IP**.

### A2. Dominio

- **Con dominio propio:** crea un registro **A** (por ejemplo `licitaciones.miempresa.cl`) que apunte
  a la IP estática.
- **Sin dominio:** usa `<IP con guiones>.sslip.io`. Por ejemplo, para la IP `34.176.10.20` sería
  `34-176-10-20.sslip.io`. Funciona sin configurar nada.

### A3. Instalar Docker y bajar el código

Entra por SSH desde tu PC (en WSL), con la clave que descargaste:

```bash
chmod 600 ~/clave-oracle.key
ssh -i ~/clave-oracle.key ubuntu@<IP>
```

Ya en la VM:

```bash
# Firewall interno de las imágenes de Oracle: abrir HTTP y HTTPS
sudo iptables -I INPUT 6 -m state --state NEW -p tcp --dport 80 -j ACCEPT
sudo iptables -I INPUT 6 -m state --state NEW -p tcp --dport 443 -j ACCEPT
sudo netfilter-persistent save

curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker $USER && newgrp docker
```

El repositorio es privado, así que la VM necesita una **deploy key** de solo lectura:

```bash
ssh-keygen -t ed25519 -N "" -f ~/.ssh/id_ed25519 && cat ~/.ssh/id_ed25519.pub
```

Copia la línea que se imprime en GitHub › repositorio › **Settings › Deploy keys › Add deploy key**
(sin marcar «Allow write access»). Luego:

```bash
git clone git@github.com:<usuario>/<repositorio>.git app && cd app
cp .env.servidor.example .env && nano .env      # DOMINIO, BOT_TOKEN (openssl rand -hex 32), nombres
mkdir -p datos/web datos/bot && sudo chown -R 1000:1000 datos
```

### A4. Traer los datos actuales (si ya hay una instalación)

En el PC donde corre hoy la app, crea una copia consistente de la base y comprime los adjuntos:

```bash
cd ~/CruzDePiedra
node -e "new (require('node:sqlite').DatabaseSync)('data/app.db').exec(\"VACUUM INTO 'respaldo.db'\")"
tar czf datos.tgz respaldo.db -C data adjuntos
```

Súbelo a la VM desde el PC con `scp -i ~/clave-oracle.key datos.tgz ubuntu@<IP>:~/` y, en la VM:

```bash
cd ~/app && tar xzf ~/datos.tgz -C datos/web && mv datos/web/respaldo.db datos/web/app.db
sudo chown -R 1000:1000 datos
```

Las rutas de los adjuntos se corrigen solas al iniciar.

### A5. Levantar

```bash
docker compose up -d --build
docker compose logs -f          # Ctrl+C para salir; los contenedores siguen corriendo
```

Abre `https://<DOMINIO>`. El primer certificado tarda unos segundos. Pulsa «Ejecutar bot ahora»: el
log debe decir «Ejecución tomada por el bot remoto».

Luego **detén la app del PC**, para que no queden dos instalaciones ejecutando búsquedas.

### A6. Google Drive (si estaba conectado)

La dirección de retorno de Drive cambia al dominio nuevo:

1. En la consola de **Google Cloud** (donde creaste las credenciales de Drive), entra a **APIs y servicios › Credenciales ›** el cliente OAuth de la app.
2. En «URI de redireccionamiento autorizados», agrega `https://<DOMINIO>/oauth2callback`.
3. En la app, ve a Configuración › Google Drive y conéctalo de nuevo.

### Mantenimiento

- **Actualizar:** `cd ~/app && git pull && docker compose up -d --build`
- **Respaldar:** copia la carpeta `~/app/datos/web` (base y adjuntos).
- **Botón «Carpeta» de los documentos:** abre el Explorador de Windows, así que en el servidor no
  funciona. Usa «Abrir» o Drive.

## Opción B: solo el bot en Chile, la web en otro lugar

### B1. Preparar la web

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

### B2. Instalar el bot en el servidor chileno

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
