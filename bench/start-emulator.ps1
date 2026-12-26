# LiveCockpit-Emulator starten.
#
#   .\bench\start-emulator.ps1                      nur auf diesem PC:  http://127.0.0.1:8078
#   .\bench\start-emulator.ps1 -Netzwerk            im WLAN/LAN erreichbar (mit Passwort)
#   .\bench\start-emulator.ps1 -Internet            über einen Cloudflare-Tunnel (https://….trycloudflare.com, mit Passwort)
#   -Passwort geheim   eigenes Passwort (sonst wird eins erzeugt und angezeigt)
#   -Port 8078         anderer Port
#
# Der Browser fragt nach Benutzer und Passwort: der Benutzername ist egal, nur das Passwort zählt.
# Für -Internet muss cloudflared installiert sein:  winget install --id Cloudflare.cloudflared
param(
    [string]$Passwort = '',
    [int]$Port = 8078,
    [switch]$Netzwerk,
    [switch]$Internet
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

if (($Netzwerk -or $Internet) -and -not $Passwort) {
    $chars = 'abcdefghijkmnpqrstuvwxyz23456789'.ToCharArray()
    $Passwort = -join (1..12 | ForEach-Object { $chars | Get-Random })
}

# Läuft auf dem Port schon etwas, würde ein Tunnel dieses andere Programm freigeben, vielleicht ohne Passwort.
if (Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue) {
    Write-Host "Port $Port ist schon belegt. Den laufenden Emulator beenden oder einen anderen Port nehmen: -Port 8079" -ForegroundColor Yellow
    exit 1
}

$env:PORT = "$Port"
$env:BENCH_PASS = $Passwort
$env:BENCH_HOST = if ($Netzwerk) { '0.0.0.0' } else { '127.0.0.1' }

$cloudflared = $null
if ($Internet) {
    $cloudflared = (Get-Command cloudflared -ErrorAction SilentlyContinue)
    if (-not $cloudflared) {
        $guess = Join-Path ${env:ProgramFiles(x86)} 'cloudflared\cloudflared.exe'
        if (Test-Path $guess) { $cloudflared = Get-Item $guess }
    }
    if (-not $cloudflared) {
        Write-Host 'cloudflared fehlt. Installieren mit:  winget install --id Cloudflare.cloudflared' -ForegroundColor Yellow
        exit 1
    }
}

$server = Start-Process node -ArgumentList 'bench/server.js' -PassThru -NoNewWindow
try {
    # der Server baut zuerst die App (stub SDK) und antwortet dann; 401 heißt: wartet auf das Passwort
    $ready = $false
    for ($i = 0; $i -lt 60 -and -not $ready; $i++) {
        Start-Sleep 1
        if ($server.HasExited) { throw 'Der Emulator ist beim Start abgebrochen, siehe Meldung oben.' }
        try { $null = Invoke-WebRequest -UseBasicParsing -TimeoutSec 3 "http://127.0.0.1:$Port/maps"; $ready = -not $Passwort }
        catch { $ready = [bool]($_.Exception.Response -and [int]$_.Exception.Response.StatusCode -eq 401) }
    }
    if (-not $ready) { throw 'Der Emulator antwortet nicht wie erwartet.' }
    Write-Host ''
    if ($Netzwerk) {
        $ips = Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' } | Select-Object -ExpandProperty IPAddress
        $ips | ForEach-Object { Write-Host "Emulator im Netzwerk:  http://$($_):$Port" -ForegroundColor Green }
    } else {
        Write-Host "Emulator:  http://127.0.0.1:$Port" -ForegroundColor Green
    }
    if ($Passwort) { Write-Host "Passwort:  $Passwort   (Benutzername egal)" -ForegroundColor Green }
    if ($Internet) {
        Write-Host 'Cloudflare-Tunnel startet, die https-Adresse (….trycloudflare.com) steht gleich unten.' -ForegroundColor Green
        Write-Host 'Beenden mit Strg+C.' -ForegroundColor Green
        $exe = if ($cloudflared -is [System.Management.Automation.CommandInfo]) { $cloudflared.Source } else { $cloudflared.FullName }
        & $exe tunnel --no-autoupdate --url "http://127.0.0.1:$Port"
    } else {
        Write-Host 'Beenden mit Strg+C.' -ForegroundColor Green
        Wait-Process -Id $server.Id
    }
} finally {
    if (-not $server.HasExited) { taskkill /PID $server.Id /T /F | Out-Null }
}
