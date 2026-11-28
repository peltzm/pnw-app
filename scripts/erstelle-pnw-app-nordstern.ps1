<#
    PNW-App-Nordstern – Entra-Sicherheitsgruppe und Redirect-URI für die App „Nordstern Haus“

    Start (Ausführungsrichtlinie AllSigned → Skript ist nicht signiert):
        Unblock-File .\erstelle-pnw-app-nordstern.ps1
        Set-ExecutionPolicy Bypass -Scope Process -Force
        .\erstelle-pnw-app-nordstern.ps1
    Alternativ in einem Schritt:
        powershell.exe -ExecutionPolicy Bypass -File .\erstelle-pnw-app-nordstern.ps1

    Bitte in der normalen PowerShell-Konsole starten (nicht in der ISE – dort scheitert
    die Anmeldung teils am Fensterhandle).

    Was das Skript macht:
      1. legt die Sicherheitsgruppe „PNW-App-Nordstern“ an (falls noch nicht vorhanden)
      2. verschachtelt die Rollengruppe „GF“ als Mitglied
      3. übernimmt alle Personen aus dem Verteiler nordsternteam@praxisneuewege.de als
         Einzelmitglieder (Verteiler/M365-Gruppen lassen sich nicht in Sicherheitsgruppen
         verschachteln) – Skript bei Teamwechseln einfach erneut ausführen
      4. ergänzt die Redirect-URI der neuen App in der App-Registrierung „Verlaufsbericht-App“
      5. zeigt Gruppe und Mitglieder an

    Benötigt nur das Modul Microsoft.Graph.Authentication (kommt mit Microsoft.Graph.Users).
#>

$ErrorActionPreference = 'Stop'

$GruppenName   = 'PNW-App-Nordstern'
$RollenGruppen = @('GF')
$TeamVerteiler = 'nordsternteam@praxisneuewege.de'
$AppId         = 'f7e00950-2421-43b5-b48a-447bf8e7d4b3'   # App-Registrierung „Verlaufsbericht-App“
$RedirectUri   = 'https://apps.praxisneuewege.de/nordstern.html'
$TenantId      = '1ac059d9-8d39-43ab-a8db-bd9197bde0f4'

if (-not (Get-Module -ListAvailable -Name Microsoft.Graph.Authentication)) {
    Write-Host 'Modul Microsoft.Graph.Authentication fehlt. Installation mit:' -ForegroundColor Red
    Write-Host '    Install-Module Microsoft.Graph.Authentication -Scope CurrentUser' -ForegroundColor Yellow
    return
}
Import-Module Microsoft.Graph.Authentication

Write-Host 'Anmeldung bei Microsoft Graph …' -ForegroundColor Cyan
Connect-MgGraph -TenantId $TenantId -Scopes 'Group.ReadWrite.All', 'User.Read.All', 'Application.ReadWrite.All' -NoWelcome

function Finde-Gruppe([string]$filterAusdruck) {
    $f = [uri]::EscapeDataString($filterAusdruck)
    return @((Invoke-MgGraphRequest -Method GET -Uri "https://graph.microsoft.com/v1.0/groups?`$filter=$f&`$select=id,displayName,mail,securityEnabled").value)[0]
}
function Mitglied-Hinzu([string]$gruppenId, [string]$objektId, [string]$anzeige, $vorhanden) {
    if ($vorhanden -contains $objektId) {
        Write-Host "  $anzeige ist bereits Mitglied." -ForegroundColor DarkGray
        return
    }
    $ref = @{ '@odata.id' = "https://graph.microsoft.com/v1.0/directoryObjects/$objektId" } | ConvertTo-Json
    Invoke-MgGraphRequest -Method POST -Uri "https://graph.microsoft.com/v1.0/groups/$gruppenId/members/`$ref" -Body $ref -ContentType 'application/json' | Out-Null
    Write-Host "  $anzeige hinzugefügt." -ForegroundColor Green
}

# ── 1. Gruppe suchen bzw. anlegen ────────────────────────────────
$gruppe = Finde-Gruppe "displayName eq '$GruppenName'"
if ($gruppe) {
    Write-Host "Gruppe $GruppenName existiert bereits." -ForegroundColor Yellow
} else {
    $body = @{
        displayName     = $GruppenName
        description     = 'Zugriff auf die PNW-App Nordstern Haus (Home Assistant Wohngruppe Nordstern)'
        mailEnabled     = $false
        mailNickname    = 'PNW-App-Nordstern'
        securityEnabled = $true
    } | ConvertTo-Json
    $gruppe = Invoke-MgGraphRequest -Method POST -Uri 'https://graph.microsoft.com/v1.0/groups' -Body $body -ContentType 'application/json; charset=utf-8'
    Write-Host "Gruppe $GruppenName angelegt." -ForegroundColor Green
    Start-Sleep -Seconds 5
}
$gruppenId = $gruppe.id
$vorhanden = @((Invoke-MgGraphRequest -Method GET -Uri "https://graph.microsoft.com/v1.0/groups/$gruppenId/members?`$select=id").value | ForEach-Object { $_.id })

# ── 2. Rollengruppen verschachteln ───────────────────────────────
Write-Host 'Rollengruppen:' -ForegroundColor Cyan
foreach ($rg in $RollenGruppen) {
    $g = Finde-Gruppe "displayName eq '$rg'"
    if (-not $g) { Write-Host "  Gruppe $rg nicht gefunden – übersprungen." -ForegroundColor Red; continue }
    Mitglied-Hinzu $gruppenId $g.id "Gruppe $rg" $vorhanden
}

# ── 3. Personen aus dem Nordstern-Verteiler übernehmen ───────────
Write-Host "Personen aus $TeamVerteiler`:" -ForegroundColor Cyan
$team = Finde-Gruppe "mail eq '$TeamVerteiler'"
if (-not $team) {
    Write-Host "  Verteiler $TeamVerteiler nicht als Gruppe gefunden – Mitglieder bitte manuell ergänzen." -ForegroundColor Red
} else {
    $personen = @((Invoke-MgGraphRequest -Method GET -Uri "https://graph.microsoft.com/v1.0/groups/$($team.id)/transitiveMembers/microsoft.graph.user?`$select=id,displayName,userPrincipalName,accountEnabled&`$top=999").value)
    foreach ($p in $personen) {
        if ($p.accountEnabled -eq $false) { Write-Host "  $($p.displayName) ist deaktiviert – übersprungen." -ForegroundColor DarkGray; continue }
        Mitglied-Hinzu $gruppenId $p.id $p.displayName $vorhanden
    }
}

# ── 4. Redirect-URI in der App-Registrierung ergänzen ────────────
$appFilter = [uri]::EscapeDataString("appId eq '$AppId'")
$app = @((Invoke-MgGraphRequest -Method GET -Uri "https://graph.microsoft.com/v1.0/applications?`$filter=$appFilter&`$select=id,displayName,spa").value)[0]
if (-not $app) {
    Write-Host "App-Registrierung $AppId nicht gefunden – Redirect-URI bitte im Portal eintragen: $RedirectUri" -ForegroundColor Red
} else {
    $uris = @($app.spa.redirectUris)
    if ($uris -contains $RedirectUri) {
        Write-Host "Redirect-URI ist bereits eingetragen ($($app.displayName))." -ForegroundColor DarkGray
    } else {
        $neu = @{ spa = @{ redirectUris = @($uris + $RedirectUri) } } | ConvertTo-Json -Depth 5
        Invoke-MgGraphRequest -Method PATCH -Uri "https://graph.microsoft.com/v1.0/applications/$($app.id)" -Body $neu -ContentType 'application/json' | Out-Null
        Write-Host "Redirect-URI ergänzt ($($app.displayName), Single-Page-Webanwendung)." -ForegroundColor Green
    }
}

# ── 5. Ergebnis anzeigen ─────────────────────────────────────────
Write-Host ''
Write-Host 'Gruppe:' -ForegroundColor Cyan
[pscustomobject]@{ Name = $GruppenName; ObjektId = $gruppenId; Sicherheitsgruppe = $true } | Format-Table -AutoSize

Write-Host 'Mitglieder:' -ForegroundColor Cyan
(Invoke-MgGraphRequest -Method GET -Uri "https://graph.microsoft.com/v1.0/groups/$gruppenId/members?`$select=displayName,userPrincipalName").value |
    ForEach-Object { [pscustomobject]@{ Name = $_.displayName; Anmeldename = $_.userPrincipalName } } |
    Sort-Object Name | Format-Table -AutoSize
