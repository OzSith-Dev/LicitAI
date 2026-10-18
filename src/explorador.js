// Abre carpetas en el Explorador de Windows desde WSL.
// Un único PowerShell queda encendido y atiende pedidos por stdin: así cada clic no paga el arranque
// de PowerShell, se reutiliza la ventana si la carpeta ya está abierta y se trae la ventana al frente
// (Windows abre detrás del navegador las ventanas lanzadas por un proceso en segundo plano).
import { spawn } from 'node:child_process';

const SCRIPT = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
Add-Type -Name W -Namespace U -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
[DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
[DllImport("user32.dll")] public static extern void keybd_event(byte k, byte s, uint f, UIntPtr e);
'@
$shell = New-Object -ComObject Shell.Application
$bases = @{}
$carpetas = @{}

function Buscar-Base($ruta) {
  if ($bases[$ruta] -and (Test-Path -LiteralPath $bases[$ruta])) { return $bases[$ruta] }
  foreach ($u in Get-PSDrive -PSProvider FileSystem) { foreach ($n in 'Mi unidad', 'My Drive') {
    $p = Join-Path $u.Root (Join-Path $n $ruta)
    if (Test-Path -LiteralPath $p) { $bases[$ruta] = $p; return $p } } }
  return $null
}
function Buscar-Carpeta($base, $id) {
  $k = "$base|$id"
  if ($carpetas[$k] -and (Test-Path -LiteralPath $carpetas[$k])) { return $carpetas[$k] }
  $c = Get-ChildItem -LiteralPath $base -Directory | Where-Object { $_.Name.StartsWith("$id - ") -or $_.Name -eq $id } | Select-Object -First 1
  if ($c) { $carpetas[$k] = $c.FullName; return $c.FullName }
  return $null
}
function Ventana($carpeta) {
  foreach ($w in $shell.Windows()) { if ($w.Document.Folder.Self.Path -eq $carpeta) { return $w } }
  return $null
}
function Al-Frente($w) {
  $h = [IntPtr]$w.HWND
  if ([U.W]::IsIconic($h)) { [U.W]::ShowWindow($h, 9) | Out-Null }
  # Pulsar y soltar Alt habilita SetForegroundWindow desde un proceso en segundo plano
  [U.W]::keybd_event(0x12, 0, 0, [UIntPtr]::Zero); [U.W]::keybd_event(0x12, 0, 2, [UIntPtr]::Zero)
  [U.W]::SetForegroundWindow($h) | Out-Null
}
function Abrir($req) {
  $carpeta = $null; $archivo = $null; $origen = 'local'
  if ($req.ruta) { $base = Buscar-Base $req.ruta; if ($base) { $carpeta = Buscar-Carpeta $base $req.id } }
  if ($carpeta) { $origen = 'drive'; $f = Join-Path $carpeta $req.archivo; if (Test-Path -LiteralPath $f) { $archivo = $f } }
  elseif ($req.local -and (Test-Path -LiteralPath $req.local)) { $archivo = $req.local; $carpeta = Split-Path -LiteralPath $req.local }
  if (-not $carpeta) { return 'ninguno' }
  $w = Ventana $carpeta
  if ($w) {
    if ($archivo) { $item = $w.Document.Folder.ParseName((Split-Path -Leaf $archivo)); if ($item) { $w.Document.SelectItem($item, 29) } }
  } else {
    if ($archivo) { Start-Process explorer.exe -ArgumentList ('/select,"' + $archivo + '"') }
    else { Start-Process explorer.exe -ArgumentList ('"' + $carpeta + '"') }
    for ($i = 0; $i -lt 40 -and -not $w; $i++) { Start-Sleep -Milliseconds 100; $w = Ventana $carpeta }
  }
  if ($w) { Al-Frente $w }
  return $origen
}

[Console]::Out.WriteLine('listo')
while ($true) {
  $linea = [Console]::In.ReadLine()
  if ($null -eq $linea) { break }
  try {
    $req = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($linea)) | ConvertFrom-Json
    $r = Abrir $req
  } catch { $r = 'error' }
  [Console]::Out.WriteLine($r)
}
`;

let ps = null;
let listo = null;
let cola = Promise.resolve();

function iniciar() {
  if (ps) return listo;
  ps = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-EncodedCommand', Buffer.from(SCRIPT, 'utf16le').toString('base64')], { stdio: ['pipe', 'pipe', 'ignore'] });
  let buffer = '';
  const esperando = [];
  ps.stdout.on('data', chunk => {
    buffer += chunk.toString();
    let i;
    while ((i = buffer.indexOf('\n')) >= 0) {
      const linea = buffer.slice(0, i).trim();
      buffer = buffer.slice(i + 1);
      esperando.shift()?.(linea);
    }
  });
  const proc = ps;
  proc.on('exit', () => { if (ps === proc) { ps = null; listo = null; } esperando.splice(0).forEach(fn => fn('error')); });
  proc.on('error', () => {});
  proc.leer = () => new Promise(ok => esperando.push(ok));
  listo = proc.leer();
  return listo;
}

function reiniciar() {
  try { ps?.kill(); } catch {}
  ps = null; listo = null;
}

/** Precalienta PowerShell para que el primer clic sea rápido. */
export function precalentarExplorador() {
  iniciar()?.catch(() => {});
}

/**
 * Abre la carpeta del documento: primero en Google Drive para escritorio, si no la copia local.
 * Devuelve 'drive', 'local', 'ninguno' o 'error'.
 */
export function abrirEnExplorador({ ruta, id, archivo, local }) {
  const tarea = cola.then(async () => {
    await iniciar();
    const proc = ps;
    if (!proc) return 'error';
    const respuesta = proc.leer();
    proc.stdin.write(Buffer.from(JSON.stringify({ ruta, id, archivo, local })).toString('base64') + '\n');
    let reloj;
    const limite = new Promise(ok => { reloj = setTimeout(() => { reiniciar(); ok('error'); }, 15000); });
    const r = await Promise.race([respuesta, limite]);
    clearTimeout(reloj);
    return r;
  });
  cola = tarea.catch(() => {});
  return tarea;
}
