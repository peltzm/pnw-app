<#
    PNW SharePoint Worker – einmalige Einrichtung (App-Registrierung + Zertifikat)
    ──────────────────────────────────────────────────────────────────────────────

    START (Ausführungsrichtlinie AllSigned → Skript ist nicht signiert):
        Unblock-File .\einrichten-sharepoint-worker.ps1
        Set-ExecutionPolicy Bypass -Scope Process -Force
        .\einrichten-sharepoint-worker.ps1
    Alternativ in einem Schritt:
        pwsh.exe -ExecutionPolicy Bypass -File .\einrichten-sharepoint-worker.ps1

    Läuft in PowerShell 7 (pwsh), NICHT in der ISE. Anmeldung als Global Admin;
    beim ersten Mal die Einwilligung „im Namen der Organisation“ bestätigen.
    Benötigt das Modul Microsoft.Graph.Authentication:
        Install-Module Microsoft.Graph.Authentication -Scope CurrentUser

    Was das Skript macht:
      1. legt die App-Registrierung „PNW SharePoint Worker“ an (falls nicht vorhanden)
      2. erzeugt ein Zertifikat (2 Jahre) im Arbeitsspeicher und hinterlegt den
         öffentlichen Teil an der App (ersetzt ein evtl. älteres Zertifikat)
      3. gibt der App die SharePoint-Anwendungsberechtigung Sites.Selected
         (inkl. Admin-Zustimmung) → zunächst Zugriff auf KEINE Site …
      4. … außer Vollzugriff auf die Intranet-Site (nötig, um Rechte zu setzen)
      5. zeigt die drei Werte für Cloudflare an (der private Schlüssel nur jetzt!)

    Danach in Cloudflare (Workers → pnw-sharepoint → Settings → Variables and Secrets,
    jeweils „Add“ → Typ „Secret“):
        SP_CLIENT_ID        = Anwendungs-ID
        SP_CERT_THUMBPRINT  = Fingerabdruck (x5t)
        SP_CERT_KEY         = kompletter Block von -----BEGIN PRIVATE KEY----- bis
                              -----END PRIVATE KEY----- (liegt auch in der Zwischenablage)

    Erneut ausführen ist unschädlich: App und Rechte werden wiederverwendet, das
    Zertifikat wird erneuert → danach SP_CERT_THUMBPRINT und SP_CERT_KEY in
    Cloudflare ebenfalls erneuern (sonst schlägt die Anmeldung des Workers fehl).
#>

$ErrorActionPreference = 'Stop'

if ($PSVersionTable.PSVersion -lt [version]'7.0') {
    Write-Host "Bitte in PowerShell 7 (pwsh) starten – aktuell $($PSVersionTable.PSVersion)." -ForegroundColor Red
    return
}
if (-not (Get-Module -ListAvailable -Name Microsoft.Graph.Authentication)) {
    Write-Host 'Modul Microsoft.Graph.Authentication fehlt:' -ForegroundColor Red
    Write-Host '    Install-Module Microsoft.Graph.Authentication -Scope CurrentUser' -ForegroundColor Yellow
    return
}
Import-Module Microsoft.Graph.Authentication

$AppName  = 'PNW SharePoint Worker'
$TenantId = '1ac059d9-8d39-43ab-a8db-bd9197bde0f4'
$SiteHost = 'praxisneuewegesonjapeltz978.sharepoint.com'
$SharePointAppId = '00000003-0000-0ff1-ce00-000000000000'   # Office 365 SharePoint Online

Write-Host 'Anmeldung bei Microsoft Graph …' -ForegroundColor Cyan
Connect-MgGraph -TenantId $TenantId -NoWelcome -Scopes 'Application.ReadWrite.All', 'AppRoleAssignment.ReadWrite.All', 'Sites.FullControl.All'

function G([string]$methode, [string]$pfad, $body) {
    $uri = "https://graph.microsoft.com/v1.0/$pfad"
    if ($null -ne $body) {
        return Invoke-MgGraphRequest -Method $methode -Uri $uri -Body ($body | ConvertTo-Json -Depth 10) -ContentType 'application/json'
    }
    return Invoke-MgGraphRequest -Method $methode -Uri $uri
}
function B64Url([byte[]]$b) { [Convert]::ToBase64String($b).TrimEnd('=').Replace('+', '-').Replace('/', '_') }

# ── SharePoint-Rolle Sites.Selected ─────────────────────────────
$spSp  = @((G GET "servicePrincipals?`$filter=appId eq '$SharePointAppId'&`$select=id,appRoles").value)[0]
$rolle = @($spSp.appRoles | Where-Object { $_.value -eq 'Sites.Selected' -and $_.allowedMemberTypes -contains 'Application' })[0]
if (-not $rolle) { throw 'SharePoint-Rolle Sites.Selected nicht gefunden.' }

# ── 1. App-Registrierung ────────────────────────────────────────
$f = [uri]::EscapeDataString("displayName eq '$AppName'")
$app = @((G GET "applications?`$filter=$f&`$select=id,appId,displayName").value)[0]
if (-not $app) {
    $app = G POST 'applications' @{
        displayName    = $AppName
        signInAudience = 'AzureADMyOrg'
        notes          = 'Cloudflare Worker pnw-sharepoint: Ordner mit eigenen Rechten anlegen (Sites.Selected, nur Intranet-Site)'
        requiredResourceAccess = @(@{ resourceAppId = $SharePointAppId; resourceAccess = @(@{ id = $rolle.id; type = 'Role' }) })
    }
    Write-Host "  App '$AppName' angelegt." -ForegroundColor Green
} else {
    Write-Host "  App '$AppName' existiert bereits." -ForegroundColor DarkGray
}

# ── 2. Zertifikat (nur im Speicher, nichts im Zertifikatsspeicher) ──
$rsa  = [System.Security.Cryptography.RSA]::Create(2048)
$req  = [System.Security.Cryptography.X509Certificates.CertificateRequest]::new(
            "CN=$AppName", $rsa,
            [System.Security.Cryptography.HashAlgorithmName]::SHA256,
            [System.Security.Cryptography.RSASignaturePadding]::Pkcs1)
$cert = $req.CreateSelfSigned([DateTimeOffset]::Now.AddMinutes(-5), [DateTimeOffset]::Now.AddYears(2))
$x5t  = B64Url $cert.GetCertHash()        # SHA-1-Fingerabdruck, base64url
$pem  = "-----BEGIN PRIVATE KEY-----`n" +
        ([Convert]::ToBase64String($rsa.ExportPkcs8PrivateKey()) -replace '.{64}', "`$0`n").TrimEnd("`n") +
        "`n-----END PRIVATE KEY-----"

G PATCH "applications/$($app.id)" @{
    keyCredentials = @(@{
        type = 'AsymmetricX509Cert'; usage = 'Verify'
        displayName = "Cloudflare Worker pnw-sharepoint $(Get-Date -Format 'dd.MM.yyyy')"
        key = [Convert]::ToBase64String($cert.RawData)
    })
} | Out-Null
Write-Host '  Zertifikat an der App hinterlegt.' -ForegroundColor Green

# ── Dienstprinzipal ─────────────────────────────────────────────
$sp = @((G GET "servicePrincipals?`$filter=appId eq '$($app.appId)'&`$select=id").value)[0]
if (-not $sp) {
    $sp = G POST 'servicePrincipals' @{ appId = $app.appId }
    Write-Host '  Dienstprinzipal angelegt.' -ForegroundColor Green
    Start-Sleep -Seconds 10
}

# ── 3. Admin-Zustimmung Sites.Selected (SharePoint) ─────────────
$vorhanden = @((G GET "servicePrincipals/$($sp.id)/appRoleAssignments").value) |
    Where-Object { $_.appRoleId -eq $rolle.id -and $_.resourceId -eq $spSp.id }
if (-not $vorhanden) {
    G POST "servicePrincipals/$($spSp.id)/appRoleAssignedTo" @{ principalId = $sp.id; resourceId = $spSp.id; appRoleId = $rolle.id } | Out-Null
    Write-Host '  SharePoint Sites.Selected zugestimmt.' -ForegroundColor Green
} else {
    Write-Host '  SharePoint Sites.Selected bereits zugestimmt.' -ForegroundColor DarkGray
}

# ── 4. Vollzugriff nur auf die Intranet-Site ────────────────────
$site = G GET "sites/${SiteHost}:/?`$select=id,webUrl"
$perm = @((G GET "sites/$($site.id)/permissions").value) |
    Where-Object { (@($_.grantedToIdentitiesV2.application.id) + @($_.grantedToIdentities.application.id)) -contains $app.appId } |
    Select-Object -First 1
if (-not $perm) {
    $perm = G POST "sites/$($site.id)/permissions" @{
        roles = @('write'); grantedToIdentities = @(@{ application = @{ id = $app.appId; displayName = $AppName } })
    }
}
if (@($perm.roles) -notcontains 'fullcontrol') {
    G PATCH "sites/$($site.id)/permissions/$($perm.id)" @{ roles = @('fullcontrol') } | Out-Null
}
Write-Host "  Vollzugriff auf $($site.webUrl) gesetzt." -ForegroundColor Green

# ── 5. Ergebnis ─────────────────────────────────────────────────
Set-Clipboard -Value $pem
Write-Host "`n=== In Cloudflare als Secrets eintragen (Worker pnw-sharepoint) ===" -ForegroundColor Cyan
@(
    [pscustomobject]@{ Secret = 'SP_CLIENT_ID';       Wert = $app.appId }
    [pscustomobject]@{ Secret = 'SP_CERT_THUMBPRINT'; Wert = $x5t }
    [pscustomobject]@{ Secret = 'SP_CERT_KEY';        Wert = '(Block unten – liegt auch in der Zwischenablage)' }
) | Format-Table -AutoSize
Write-Host $pem
Write-Host ("`nZertifikat gültig bis {0:dd.MM.yyyy}. Der private Schlüssel wird nirgends gespeichert – nur jetzt kopieren." -f $cert.NotAfter) -ForegroundColor Yellow
