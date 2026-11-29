<#
    PNW Worker SharePoint – App-Berechtigung für die Berichtsablage über den Worker
    ───────────────────────────────────────────────────────────────────────────────

    START (Ausführungsrichtlinie AllSigned → Skript ist nicht signiert):
        Unblock-File .\einrichten-worker-sharepoint.ps1
        Set-ExecutionPolicy Bypass -Scope Process -Force
        .\einrichten-worker-sharepoint.ps1
    Alternativ in einem Schritt:
        pwsh.exe -ExecutionPolicy Bypass -File .\einrichten-worker-sharepoint.ps1

    Bitte in pwsh oder der normalen PowerShell-Konsole starten (nicht in der ISE –
    dort scheitert die Graph-Anmeldung am Fensterhandle). Anmeldung als Global Admin;
    beim ersten Mal die Einwilligung „im Namen der Organisation“ bestätigen.

    Was das Skript macht:
      1. legt die App-Registrierung „PNW Worker SharePoint“ an (falls nicht vorhanden)
      2. gibt ihr die Graph-Anwendungsberechtigung Sites.Selected (inkl. Admin-Zustimmung)
         → die App darf zunächst auf KEINE Site zugreifen …
      3. … außer auf die Intranet-Site praxisneuewegesonjapeltz978.sharepoint.com (Rolle „write“)
      4. erzeugt einen geheimen Clientschlüssel (24 Monate) und zeigt ihn EINMALIG an
      5. zeigt Anwendungs-ID und Schlüssel als Tabelle

    Danach in Cloudflare (Workers → pnw-kilanka-proxy → Settings → Variables and Secrets,
    Typ „Secret“) eintragen:
        SP_CLIENT_ID      = Anwendungs-ID
        SP_CLIENT_SECRET  = Schlüssel
    Ein Deploy ist nicht nötig, Secrets wirken sofort.

    Erneut ausführen ist unschädlich: App und Berechtigungen werden wiederverwendet,
    es wird nur ein zusätzlicher Schlüssel erzeugt (alte Schlüssel bleiben bis Ablauf gültig).

    Benötigt nur das Modul Microsoft.Graph.Authentication (kommt mit Microsoft.Graph.Users).
#>

$ErrorActionPreference = 'Stop'

$AppName  = 'PNW Worker SharePoint'
$TenantId = '1ac059d9-8d39-43ab-a8db-bd9197bde0f4'
$SiteHost = 'praxisneuewegesonjapeltz978.sharepoint.com'
$GraphAppId = '00000003-0000-0000-c000-000000000000'   # Microsoft Graph

if (-not (Get-Module -ListAvailable -Name Microsoft.Graph.Authentication)) {
    Write-Host 'Modul Microsoft.Graph.Authentication fehlt. Installation mit:' -ForegroundColor Red
    Write-Host '    Install-Module Microsoft.Graph.Authentication -Scope CurrentUser' -ForegroundColor Yellow
    return
}
Import-Module Microsoft.Graph.Authentication

Write-Host 'Anmeldung bei Microsoft Graph …' -ForegroundColor Cyan
Connect-MgGraph -TenantId $TenantId -NoWelcome -Scopes 'Application.ReadWrite.All', 'AppRoleAssignment.ReadWrite.All', 'Sites.FullControl.All'

function G([string]$methode, [string]$pfad, $body) {
    $uri = "https://graph.microsoft.com/v1.0/$pfad"
    if ($null -ne $body) {
        return Invoke-MgGraphRequest -Method $methode -Uri $uri -Body ($body | ConvertTo-Json -Depth 10) -ContentType 'application/json'
    }
    return Invoke-MgGraphRequest -Method $methode -Uri $uri
}

# ── Graph-Rolle Sites.Selected ermitteln ─────────────────────────
$graphSp = @((G GET "servicePrincipals?`$filter=appId eq '$GraphAppId'&`$select=id,appRoles").value)[0]
$rolle   = @($graphSp.appRoles | Where-Object { $_.value -eq 'Sites.Selected' -and $_.allowedMemberTypes -contains 'Application' })[0]
if (-not $rolle) { throw 'Graph-Rolle Sites.Selected nicht gefunden.' }

# ── 1. App-Registrierung ────────────────────────────────────────
$f = [uri]::EscapeDataString("displayName eq '$AppName'")
$app = @((G GET "applications?`$filter=$f&`$select=id,appId,displayName,requiredResourceAccess").value)[0]
if (-not $app) {
    $app = G POST 'applications' @{
        displayName    = $AppName
        signInAudience = 'AzureADMyOrg'
        notes          = 'Cloudflare Worker pnw-kilanka-proxy: Ablage der Berichts-PDFs (Sites.Selected, nur Intranet-Site)'
        requiredResourceAccess = @(@{
            resourceAppId  = $GraphAppId
            resourceAccess = @(@{ id = $rolle.id; type = 'Role' })
        })
    }
    Write-Host "  App '$AppName' angelegt." -ForegroundColor Green
} else {
    Write-Host "  App '$AppName' existiert bereits." -ForegroundColor DarkGray
}

# ── Dienstprinzipal ─────────────────────────────────────────────
$sp = @((G GET "servicePrincipals?`$filter=appId eq '$($app.appId)'&`$select=id").value)[0]
if (-not $sp) {
    $sp = G POST 'servicePrincipals' @{ appId = $app.appId }
    Write-Host '  Dienstprinzipal angelegt.' -ForegroundColor Green
    Start-Sleep -Seconds 10   # Replikation abwarten
}

# ── 2. Admin-Zustimmung für Sites.Selected ──────────────────────
$vorhanden = @((G GET "servicePrincipals/$($sp.id)/appRoleAssignments").value) |
    Where-Object { $_.appRoleId -eq $rolle.id -and $_.resourceId -eq $graphSp.id }
if (-not $vorhanden) {
    G POST "servicePrincipals/$($graphSp.id)/appRoleAssignedTo" @{
        principalId = $sp.id; resourceId = $graphSp.id; appRoleId = $rolle.id
    } | Out-Null
    Write-Host '  Sites.Selected zugestimmt.' -ForegroundColor Green
} else {
    Write-Host '  Sites.Selected bereits zugestimmt.' -ForegroundColor DarkGray
}

# ── 3. Schreibrecht nur auf die Intranet-Site ───────────────────
$site = G GET "sites/${SiteHost}:/?`$select=id,webUrl"
$rechte = @((G GET "sites/$($site.id)/permissions").value)
$hat = $rechte | Where-Object { @($_.grantedToIdentitiesV2.application.id) + @($_.grantedToIdentities.application.id) -contains $app.appId }
if (-not $hat) {
    G POST "sites/$($site.id)/permissions" @{
        roles = @('write')
        grantedToIdentities = @(@{ application = @{ id = $app.appId; displayName = $AppName } })
    } | Out-Null
    Write-Host "  Schreibrecht auf $($site.webUrl) erteilt." -ForegroundColor Green
} else {
    Write-Host "  Site-Berechtigung besteht bereits." -ForegroundColor DarkGray
}

# ── 4. Geheimer Schlüssel ───────────────────────────────────────
$pw = G POST "applications/$($app.id)/addPassword" @{
    passwordCredential = @{ displayName = 'Cloudflare Worker pnw-kilanka-proxy'; endDateTime = (Get-Date).AddMonths(24).ToString('o') }
}

# ── 5. Ergebnis ─────────────────────────────────────────────────
Write-Host "`n=== In Cloudflare als Secrets eintragen ===" -ForegroundColor Cyan
@(
    [pscustomobject]@{ Secret = 'SP_CLIENT_ID';     Wert = $app.appId }
    [pscustomobject]@{ Secret = 'SP_CLIENT_SECRET'; Wert = $pw.secretText }
) | Format-Table -AutoSize -Wrap
Write-Host ("Schlüssel gültig bis {0:dd.MM.yyyy} – wird nur jetzt angezeigt." -f [datetime]$pw.endDateTime) -ForegroundColor Yellow
Write-Host 'Cloudflare: Workers → pnw-kilanka-proxy → Settings → Variables and Secrets → Add → Typ „Secret“' -ForegroundColor Yellow
