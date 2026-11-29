<#
    Praxis NeueWege – SharePoint-Rechte Phase 1 ("Freigegebene Dokumente")
    ─────────────────────────────────────────────────────────────────────

    START (Ausführungsrichtlinie AllSigned → Skript ist nicht signiert):
        Unblock-File .\sharepoint-rechte-phase1.ps1
        Set-ExecutionPolicy Bypass -Scope Process -Force
        .\sharepoint-rechte-phase1.ps1 -ClientId <AppId>                      # nur prüfen (Standard)
        .\sharepoint-rechte-phase1.ps1 -ClientId <AppId> -Modus Anwenden
        .\sharepoint-rechte-phase1.ps1 -ClientId <AppId> -Modus Zuruecksetzen
    Alternativ in einem Schritt:
        pwsh.exe -ExecutionPolicy Bypass -File .\sharepoint-rechte-phase1.ps1 -ClientId <AppId>

    WICHTIG: Läuft NICHT in der ISE / Windows PowerShell 5.1.
    PnP.PowerShell 3.x braucht PowerShell 7.4 oder neuer (pwsh.exe):
        winget install --id Microsoft.PowerShell --source winget
        Install-Module PnP.PowerShell -Scope CurrentUser

    EINMALIG: eigene App-Registrierung für PnP (seit 09/2024 Pflicht, Global Admin nötig):
        Register-PnPEntraIDAppForInteractiveLogin -ApplicationName "PNW PnP Rechteverwaltung" `
            -Tenant praxisneuewegesonjapeltz978.onmicrosoft.com `
            -SharePointDelegatePermissions "AllSites.FullControl" `
            -GraphDelegatePermissions "Group.Read.All","User.Read.All" -Interactive
        → die ausgegebene AppId/ClientId bei -ClientId übergeben.

    MODI
      Pruefen        (Standard) ändert NICHTS. Zeigt Ist-Rechte, Soll-Rechte und führt
                     drei Gegenprüfungen aus:
                       G1  Code-Rollen  – jede Person, die laut App-Code in einen Ordner
                                          schreibt, hat danach Schreibrecht
                       G2  Team         – jedes aktive lizenzierte Konto ist in der Gruppe
                                          „Team“ (sonst verliert es Lesezugriff)
                       G3  Nutzung      – jede Person, die in den letzten 180 Tagen Dateien
                                          im Ordner angelegt/geändert hat, behält Schreibrecht
      Anwenden       führt zuerst die Prüfungen aus; bei Warnungen Abbruch, außer mit
                     -WarnungenAkzeptiert. Danach Nachkontrolle der gesetzten Rechte.
      Zuruecksetzen  stellt für alle Ziele die Vererbung wieder her (= Zustand vorher).

    OPTIONAL (Standard: aus – erst nach App-Änderung einschalten, siehe Hinweise)
      -SpesenGenehmigtSperren     Spesenbelege/Genehmigt nur noch TL + GF.
                                  ACHTUNG: Der Link in der Genehmigungsmail an die Fachkraft
                                  funktioniert dann nicht mehr (App hängt PDF nicht an).
      -VerlaufsberichteSperren    Phase 2: Verlaufsberichte nur noch TL-Ambulant + GF.
                                  NUR einschalten, wenn der Berichtsgenerator über den Worker
                                  ablegt (SP_CLIENT_ID/SP_CLIENT_SECRET in Cloudflare, Prod-Release).
                                  G3 prüft dafür die letzten 3 Tage: legt dort noch eine PERSON
                                  (statt der Worker-App) Dateien ab, läuft der Worker nicht → Abbruch.
      -LeitungsprotokolleSperren  vorhandene „Leitungsteam“-Protokolle in
                                  Protokolle/Teammeeting nur noch für die Leitungsrunde.
                                  Neue Leitungsprotokolle landen weiter offen (App-Änderung nötig).

    NICHT angefasst: Site-Berechtigungen, SharePoint-Listen, Spesenbelege (Hauptordner),
    Verlaufsberichte – dort schreiben alle Fachkräfte per App (Phase 2: Worker).
#>

[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$ClientId,
    [ValidateSet('Pruefen', 'Anwenden', 'Zuruecksetzen')][string]$Modus = 'Pruefen',
    [switch]$SpesenGenehmigtSperren,
    [switch]$VerlaufsberichteSperren,
    [switch]$LeitungsprotokolleSperren,
    [switch]$WarnungenAkzeptiert,
    [int]$NutzungTage = 180
)

$ErrorActionPreference = 'Stop'

# ── Umgebung prüfen ────────────────────────────────────────────────
if ($PSVersionTable.PSVersion -lt [version]'7.4') {
    Write-Host "Dieses Skript braucht PowerShell 7.4+ (aktuell $($PSVersionTable.PSVersion))." -ForegroundColor Red
    Write-Host 'Bitte mit pwsh.exe starten (nicht ISE / Windows PowerShell 5.1). Installation:' -ForegroundColor Yellow
    Write-Host '    winget install --id Microsoft.PowerShell --source winget' -ForegroundColor Yellow
    return
}
if (-not (Get-Module -ListAvailable -Name PnP.PowerShell)) {
    Write-Host 'Modul PnP.PowerShell fehlt. Installation mit:' -ForegroundColor Red
    Write-Host '    Install-Module PnP.PowerShell -Scope CurrentUser' -ForegroundColor Yellow
    return
}
Import-Module PnP.PowerShell

# ── Konstanten ─────────────────────────────────────────────────────
$SiteUrl  = 'https://praxisneuewegesonjapeltz978.sharepoint.com'
$Tenant   = 'praxisneuewegesonjapeltz978.onmicrosoft.com'
$Lib      = 'Freigegebene Dokumente'     # URL-Name der Bibliothek

$U_JESSICA = 'jessica.hermann@praxisneuewege.de'
$U_KILIAN  = 'kilian.freundl@praxisneuewege.de'
$U_NORDSTERN = 'nordstern@praxisneuewege.de'   # gemeinsames Hauskonto der Wohngruppe (legt laut G3 Protokolle ab)

# Geklärte Befunde aus dem Prüflauf vom 29.11.2026 – werden angezeigt, zählen aber nicht als Warnung
$G2_AUSNAHMEN = @{
    'nordstern@praxisneuewege.de' = 'Funktionskonto Wohngruppe – Rechte explizit gesetzt'
    'scan@praxisneuewege.de'      = 'Scanner-Konto – braucht keinen Zugriff auf diese Ordner'
}
$G3_BEKANNT = @{
    'Verlaufsberichte_Beta|katrin.lankl@praxisneuewege.de'  = 'Test vor Go-Live 15.09.2026, RC/Beta nicht im Portal'
    'Protokolle|franziska.edler@praxisneuewege.de'          = 'Alt-Ablage 25.06.2026 (.txt, alte App-Version), behält Lesezugriff'
}

# Personen, die laut App-Code schreiben (Stand Repo peltzm/pnw-app, 29.11.2026)
#   meetingprotokoll.html  FREIGABE_MAILS  → Ablage Protokolle/* und Nordstern/Protokolle/*
#   einarbeitung-beta.html GF_ERLAUBT      → Einarbeitung-Vorlagen, Einarbeitung-Ressourcen
#   spesenabrechnung.html  staticTL        → Spesenbelege/Genehmigt (Fallback-Liste)
$CODE_FREIGABE = @('nadine.grund@praxisneuewege.de', 'laura.meier@praxisneuewege.de',
    'joerg.schneider@praxisneuewege.de', $U_JESSICA, $U_KILIAN,
    'markus.peltz@praxisneuewege.de', 'sonja.peltz@praxisneuewege.de')
$CODE_GF = @('markus.peltz@praxisneuewege.de', 'sonja.peltz@praxisneuewege.de')
$CODE_SPESEN_TL = @('joerg.schneider@praxisneuewege.de', 'nadine.grund@praxisneuewege.de',
    'laura.meier@praxisneuewege.de', 'sonja.peltz@praxisneuewege.de', 'markus.peltz@praxisneuewege.de')

# Prinzipal-Kürzel: G:<Entra-Gruppe>  U:<UPN>  BESITZER (SharePoint-Besitzergruppe der Site)
# Rollen: Lesen | Mitwirken | Vollzugriff
$PROTOKOLL_SCHREIBER = @(
    @{ P = 'G:GF'; R = 'Mitwirken' }, @{ P = 'G:TL-Ambulant'; R = 'Mitwirken' },
    @{ P = "U:$U_JESSICA"; R = 'Mitwirken' }, @{ P = "U:$U_KILIAN"; R = 'Mitwirken' },
    @{ P = "U:$U_NORDSTERN"; R = 'Mitwirken' })

$Ziele = [System.Collections.Generic.List[object]]::new()
function Ziel($pfad, $art, $rechte, $code, $grund, [switch]$Anlegen, [int]$NutzungTage = 0) {
    $Ziele.Add([pscustomobject]@{
        Pfad = $pfad; Art = $art; Anlegen = [bool]$Anlegen; NutzungTage = $NutzungTage
        Rechte = @(@{ P = 'BESITZER'; R = 'Vollzugriff' }) + $rechte
        CodeSchreiber = $code; Grund = $grund })
}

Ziel 'Betriebsuebergang' 'Ordner' @(@{ P = 'G:GF'; R = 'Mitwirken' }, @{ P = 'G:Team'; R = 'Lesen' }) $CODE_GF `
    'App betriebsuebergang.html: alle lesen 613a-unterrichtung.pdf'
Ziel 'Betriebsuebergang/Briefe' 'Ordner' @(@{ P = 'G:GF'; R = 'Mitwirken' }) $CODE_GF `
    'Einzelbriefe §613a – nur GF (Versand aus der App durch GF)'
Ziel 'Betriebsuebergang/empfaenger.json' 'Datei' @(@{ P = 'G:GF'; R = 'Mitwirken' }) $CODE_GF `
    'Empfängerliste mit Adressen – nur GF'
Ziel 'Einarbeitung-Vorlagen' 'Ordner' @(@{ P = 'G:GF'; R = 'Mitwirken' }) $CODE_GF `
    'Vertrag, Personalfragebogen, Unterschrift_Sonja.png – nur GF (GF_ERLAUBT)'
Ziel 'Einarbeitung-Ressourcen' 'Ordner' @(@{ P = 'G:GF'; R = 'Mitwirken' }, @{ P = 'G:Team'; R = 'Lesen' }) $CODE_GF `
    'Upload nur GF-Reiter; Links im Fahrplan lesen alle'
Ziel 'Templates' 'Ordner' @(@{ P = 'G:GF'; R = 'Mitwirken' }) $CODE_GF `
    'Alte Word-Vorlagen, nur noch berichtsgenerator-beta.html'
Ziel 'Verlaufsberichte_Beta' 'Ordner' @(@{ P = 'G:GF'; R = 'Mitwirken' }) $CODE_GF `
    'Test-Backend Beta/RC'
Ziel 'Nordstern' 'Ordner' ($PROTOKOLL_SCHREIBER + @(@{ P = 'G:PNW-App-Nordstern'; R = 'Lesen' })) $CODE_FREIGABE `
    'Protokoll-Ablage durch Freigebende; Nordstern-Team liest (Mail-Links)'
Ziel 'Protokolle' 'Ordner' ($PROTOKOLL_SCHREIBER + @(@{ P = 'G:Team'; R = 'Lesen' })) $CODE_FREIGABE `
    'Ablage nur durch Freigebende; Teilnehmende öffnen Mail-Link (lesen)'
Ziel 'Rueckmeldungen' 'Ordner' @(@{ P = 'G:GF'; R = 'Mitwirken' }, @{ P = 'G:TL-Ambulant'; R = 'Mitwirken' }) @() `
    'rueckmeldung.html legt PDFs ab – Ordner fehlt noch, wird angelegt' -Anlegen
if ($VerlaufsberichteSperren) {
    Ziel 'Verlaufsberichte' 'Ordner' @(@{ P = 'G:GF'; R = 'Mitwirken' }, @{ P = 'G:TL-Ambulant'; R = 'Mitwirken' }) @() `
        'Ablage über Worker-App; lesen nur Teamleitungen (Freigabe-Links) und GF' -NutzungTage 3
}
if ($SpesenGenehmigtSperren) {
    Ziel 'Spesenbelege/Genehmigt' 'Ordner' @(@{ P = 'G:GF'; R = 'Mitwirken' }, @{ P = 'G:TL-Ambulant'; R = 'Mitwirken' }) $CODE_SPESEN_TL `
        'Genehmigte Sammel-PDFs – nur TL + GF'
}

# ── Anmeldung ──────────────────────────────────────────────────────
Write-Host 'Anmeldung bei SharePoint (Browserfenster) …' -ForegroundColor Cyan
Connect-PnPOnline -Url $SiteUrl -Interactive -ClientId $ClientId -Tenant $Tenant
$web = Get-PnPWeb -Includes ServerRelativeUrl
$libUrl = ($web.ServerRelativeUrl.TrimEnd('/') + '/' + $Lib)
$liste = Get-PnPList -Includes RootFolder | Where-Object { $_.RootFolder.ServerRelativeUrl -eq $libUrl }
if (-not $liste) { throw "Bibliothek '$Lib' nicht gefunden." }
$besitzer = Get-PnPGroup -AssociatedOwnerGroup
Write-Host "Bibliothek: $($liste.Title) ($libUrl) · Besitzergruppe: $($besitzer.Title)" -ForegroundColor DarkGray

# Rollennamen sprachunabhängig über den Rollentyp
$rollen = @{}
foreach ($rd in Get-PnPRoleDefinition) {
    switch ($rd.RoleTypeKind.ToString()) {
        'Reader'        { $rollen['Lesen'] = $rd.Name }
        'Contributor'   { $rollen['Mitwirken'] = $rd.Name }
        'Administrator' { $rollen['Vollzugriff'] = $rd.Name }
    }
}

# ── Optional: Leitungsprotokolle als Einzeldateien ─────────────────
if ($LeitungsprotokolleSperren) {
    $lp = Get-PnPFolderItem -FolderSiteRelativeUrl "$Lib/Protokolle/Teammeeting" -ItemType File |
        Where-Object { $_.Name -like '*Leitungsteam*' }
    foreach ($f in $lp) {
        Ziel "Protokolle/Teammeeting/$($f.Name)" 'Datei' $PROTOKOLL_SCHREIBER $CODE_FREIGABE 'Leitungsteam-Protokoll'
    }
    Write-Host "$(@($lp).Count) Leitungsteam-Protokolle als Einzelziele aufgenommen." -ForegroundColor DarkGray
}

# ── Graph-Hilfen ───────────────────────────────────────────────────
function Graph-Alle([string]$url) {
    $erg = @()
    while ($url) {
        $r = Invoke-PnPGraphMethod -Url $url -Method Get
        $erg += @($r.value)
        $url = $r.'@odata.nextLink'
    }
    return $erg
}
$gruppenCache = @{}
function Gruppe([string]$name) {
    if (-not $gruppenCache.ContainsKey($name)) {
        $f = [uri]::EscapeDataString("displayName eq '$name'")
        $g = @(Graph-Alle "v1.0/groups?`$filter=$f&`$select=id,displayName,groupTypes,securityEnabled")
        if ($g.Count -ne 1) { throw "Entra-Gruppe '$name' nicht eindeutig gefunden ($($g.Count) Treffer)." }
        $m = Graph-Alle "v1.0/groups/$($g[0].id)/transitiveMembers/microsoft.graph.user?`$select=id,displayName,userPrincipalName,mail&`$top=999"
        $gruppenCache[$name] = [pscustomobject]@{
            Id = $g[0].id; Unified = (@($g[0].groupTypes) -contains 'Unified')
            Upns = @($m | ForEach-Object { $_.userPrincipalName.ToLower() }) }
    }
    return $gruppenCache[$name]
}
function Login-Fuer([string]$p) {
    if ($p -like 'G:*') {
        $g = Gruppe $p.Substring(2)
        if ($g.Unified) { return "c:0o.c|federateddirectoryclaimprovider|$($g.Id)" }
        return "c:0t.c|tenant|$($g.Id)"
    }
    if ($p -like 'U:*') { return "i:0#.f|membership|$($p.Substring(2))" }
    throw "Unbekannter Prinzipal $p"
}
function Personen-Mit([object]$ziel, [string[]]$rollenNamen) {
    $s = [System.Collections.Generic.HashSet[string]]::new()
    foreach ($r in $ziel.Rechte) {
        if ($rollenNamen -notcontains $r.R -or $r.P -eq 'BESITZER') { continue }
        if ($r.P -like 'G:*') { (Gruppe $r.P.Substring(2)).Upns | ForEach-Object { [void]$s.Add($_) } }
        else { [void]$s.Add($r.P.Substring(2).ToLower()) }
    }
    # Besitzergruppe der Site hat überall Vollzugriff
    $besitzerUpns | ForEach-Object { [void]$s.Add($_) }
    return ,$s
}
$SCHREIBEN = @('Mitwirken', 'Vollzugriff')
$besitzerUpns = @(Get-PnPGroupMember -Group $besitzer | Where-Object { $_.Email } | ForEach-Object { $_.Email.ToLower() })

# ── SharePoint-Hilfen ──────────────────────────────────────────────
function Element-Holen($ziel) {
    $url = "$libUrl/$($ziel.Pfad)"
    $it = $null
    try {
        if ($ziel.Art -eq 'Datei') {
            $it = Get-PnPFile -Url $url -AsListItem
        } else {
            $it = (Get-PnPFolder -Url $url -Includes ListItemAllFields).ListItemAllFields
        }
    } catch { $it = $null }
    if ($it) { Get-PnPProperty -ClientObject $it -Property HasUniqueRoleAssignments | Out-Null }
    return $it
}
function Ist-Rechte($it) {
    if (-not $it) { return 'fehlt' }
    if (-not $it.HasUniqueRoleAssignments) { return 'geerbt (wie Bibliothek)' }
    $ra = Get-PnPProperty -ClientObject $it -Property RoleAssignments
    $teile = foreach ($a in $ra) {
        Get-PnPProperty -ClientObject $a -Property Member, RoleDefinitionBindings | Out-Null
        "$($a.Member.Title)=" + (($a.RoleDefinitionBindings | ForEach-Object Name) -join '/')
    }
    return ($teile -join '; ')
}
function Soll-Text($ziel) {
    ($ziel.Rechte | ForEach-Object {
        $n = if ($_.P -eq 'BESITZER') { 'Besitzer' } else { $_.P.Substring(2) }
        "$n=$($_.R)" }) -join '; '
}

# ═══ ZURÜCKSETZEN ══════════════════════════════════════════════════
if ($Modus -eq 'Zuruecksetzen') {
    $erg = foreach ($z in $Ziele) {
        $it = Element-Holen $z
        $st = if (-not $it) { 'fehlt' }
              elseif (-not $it.HasUniqueRoleAssignments) { 'erbt bereits' }
              else { Set-PnPListItemPermission -List $liste -Identity $it.Id -InheritPermissions -SystemUpdate | Out-Null; 'Vererbung wiederhergestellt' }
        [pscustomobject]@{ Ziel = $z.Pfad; Ergebnis = $st }
    }
    $erg | Format-Table -AutoSize -Wrap
    return
}

# ═══ ÜBERSICHT IST / SOLL ══════════════════════════════════════════
Write-Host "`n=== Ist- und Soll-Rechte ===" -ForegroundColor Cyan
$uebersicht = foreach ($z in $Ziele) {
    $it = Element-Holen $z
    $z | Add-Member -NotePropertyName Item -NotePropertyValue $it -Force
    [pscustomobject]@{ Ziel = $z.Pfad; Ist = (Ist-Rechte $it); Soll = (Soll-Text $z) }
}
$uebersicht | Format-Table -AutoSize -Wrap

$warnungen = [System.Collections.Generic.List[object]]::new()

# ═══ G1: Code-Rollen ═══════════════════════════════════════════════
Write-Host "=== G1 Code-Rollen: haben alle Personen, die laut App schreiben, Schreibrecht? ===" -ForegroundColor Cyan
$g1 = foreach ($z in $Ziele) {
    $w = Personen-Mit $z $SCHREIBEN
    foreach ($upn in $z.CodeSchreiber) {
        $ok = $w.Contains($upn.ToLower())
        if (-not $ok) { $warnungen.Add("G1: $upn fehlt Schreibrecht auf $($z.Pfad)") }
        [pscustomobject]@{ Ziel = $z.Pfad; Person = $upn; Ergebnis = $(if ($ok) { 'OK' } else { 'WARNUNG: kein Schreibrecht' }) }
    }
}
$g1 | Where-Object Ergebnis -ne 'OK' | Format-Table -AutoSize
Write-Host ("G1: {0} Prüfungen, {1} Warnungen" -f @($g1).Count, @($g1 | Where-Object Ergebnis -ne 'OK').Count)

# ═══ G2: Team-Vollständigkeit ══════════════════════════════════════
Write-Host "`n=== G2 Team: ist jedes aktive lizenzierte Konto in der Gruppe 'Team'? ===" -ForegroundColor Cyan
$team = Gruppe 'Team'
$konten = Graph-Alle "v1.0/users?`$select=displayName,userPrincipalName,accountEnabled,assignedLicenses&`$top=999" |
    Where-Object { $_.accountEnabled -and @($_.assignedLicenses).Count -gt 0 }
$g2 = $konten | Where-Object { $team.Upns -notcontains $_.userPrincipalName.ToLower() } |
    ForEach-Object {
        $upn = $_.userPrincipalName.ToLower()
        [pscustomobject]@{ Name = $_.displayName; UPN = $upn
            Ergebnis = $(if ($G2_AUSNAHMEN.ContainsKey($upn)) { 'AKZEPTIERT: ' + $G2_AUSNAHMEN[$upn] } else { 'WARNUNG: verliert Lesezugriff' }) } }
foreach ($k in $g2 | Where-Object Ergebnis -like 'WARNUNG*') { $warnungen.Add("G2: $($k.UPN) ist lizenziert, aber nicht in 'Team'") }
if ($g2) { $g2 | Format-Table -AutoSize } else { Write-Host 'G2: alle lizenzierten Konten sind in Team.' -ForegroundColor Green }
Write-Host ("G2: {0} lizenzierte Konten, {1} davon nicht in Team" -f @($konten).Count, @($g2).Count)

# ═══ G3: Tatsächliche Nutzung ══════════════════════════════════════
Write-Host "`n=== G3 Nutzung: wer hat in den letzten $NutzungTage Tagen dort angelegt/geändert? ===" -ForegroundColor Cyan
$seit = (Get-Date).AddDays(-$NutzungTage)
$alle = Get-PnPListItem -List $liste -PageSize 2000 -Fields FileRef, Author, Editor, Modified, Created
$g3 = foreach ($z in $Ziele) {
    $w = Personen-Mit $z $SCHREIBEN
    $pfad = "$libUrl/$($z.Pfad)"
    $seitZ = if ($z.NutzungTage -gt 0) { (Get-Date).AddDays(-$z.NutzungTage) } else { $seit }
    $treffer = $alle | Where-Object {
        ($_.FieldValues.FileRef -eq $pfad -or $_.FieldValues.FileRef -like "$pfad/*") -and
        ([datetime]$_.FieldValues.Modified -ge $seitZ -or [datetime]$_.FieldValues.Created -ge $seitZ) }
    $personen = @{}
    foreach ($t in $treffer) {
        foreach ($feld in 'Author', 'Editor') {
            $u = $t.FieldValues[$feld]
            if ($u -and $u.Email) { $personen[$u.Email.ToLower()] = $u.LookupValue }
        }
    }
    foreach ($mail in $personen.Keys) {
        $ok = $w.Contains($mail)
        $bekannt = $G3_BEKANNT["$($z.Pfad)|$mail"]
        if (-not $ok -and -not $bekannt) { $warnungen.Add("G3: $($personen[$mail]) ($mail) hat zuletzt in $($z.Pfad) geschrieben, hätte danach kein Schreibrecht") }
        [pscustomobject]@{ Ziel = $z.Pfad; Person = $personen[$mail]; Mail = $mail
            Ergebnis = $(if ($ok) { 'OK' } elseif ($bekannt) { "AKZEPTIERT: $bekannt" } else { 'WARNUNG: verliert Schreibrecht' }) }
    }
}
if ($g3) { $g3 | Sort-Object Ziel, Ergebnis | Format-Table -AutoSize } else { Write-Host 'G3: keine Aktivität im Zeitraum.' }

# ── Zusammenfassung ────────────────────────────────────────────────
Write-Host "`n=== Ergebnis ===" -ForegroundColor Cyan
if ($warnungen.Count) {
    $warnungen | ForEach-Object { [pscustomobject]@{ Warnung = $_ } } | Format-Table -AutoSize -Wrap
} else { Write-Host 'Keine Warnungen – niemand verliert benötigten Zugriff.' -ForegroundColor Green }

if ($Modus -eq 'Pruefen') {
    Write-Host "`nPrüfmodus: nichts geändert. Zum Umsetzen: -Modus Anwenden" -ForegroundColor Yellow
    return
}
if ($warnungen.Count -and -not $WarnungenAkzeptiert) {
    Write-Host "`nAbbruch: $($warnungen.Count) Warnung(en). Erst klären oder bewusst mit -WarnungenAkzeptiert starten." -ForegroundColor Red
    return
}

# ═══ ANWENDEN ══════════════════════════════════════════════════════
# Erst ALLE Gruppen/Personen in der Site bekannt machen (EnsureUser) – schlägt hier etwas
# fehl, bricht das Skript ab, BEVOR irgendwo die Vererbung beendet wird.
Write-Host "`n=== Gruppen und Personen in der Site registrieren ===" -ForegroundColor Cyan
$logins = $Ziele | ForEach-Object { $_.Rechte } | Where-Object { $_.P -ne 'BESITZER' } |
    ForEach-Object { $_.P } | Sort-Object -Unique
$TenantId = '1ac059d9-8d39-43ab-a8db-bd9197bde0f4'
$aufloesung = foreach ($p in $logins) {
    # Kandidaten der Reihe nach: Sicherheitsgruppe, M365-Gruppe; für „Team“ als letzte
    # Möglichkeit „Jeder außer externen Benutzern“ (= alle internen Konten, nur Lesen)
    $kandidaten = @(Login-Fuer $p)
    if ($p -like 'G:*') {
        $gid = (Gruppe $p.Substring(2)).Id
        $kandidaten += "c:0o.c|federateddirectoryclaimprovider|$gid"
        if ($p -eq 'G:Team') { $kandidaten += "c:0-.f|rolemanager|spo-grid-all-users/$TenantId" }
    }
    $treffer = $null; $fehler = ''
    foreach ($k in ($kandidaten | Select-Object -Unique)) {
        try { $u = New-PnPUser -LoginName $k; $treffer = $u; break }
        catch { $fehler = $_.Exception.Message }
    }
    if ($treffer) {
        $hinweis = if ($treffer.LoginName -like '*spo-grid-all-users*') { 'OK (Ersatz: Jeder außer externen Benutzern)' } else { 'OK' }
        [pscustomobject]@{ Prinzipal = $p; Login = $treffer.LoginName; Ergebnis = $hinweis }
    } else {
        [pscustomobject]@{ Prinzipal = $p; Login = $kandidaten[0]; Ergebnis = "FEHLER: $fehler" }
    }
}
$aufloesung | Format-Table -AutoSize -Wrap
if ($aufloesung | Where-Object Ergebnis -notlike 'OK*') {
    Write-Host 'Abbruch: nicht alle Gruppen/Personen auflösbar – es wurde nichts geändert.' -ForegroundColor Red
    return
}
$loginVon = @{}; foreach ($a in $aufloesung) { $loginVon[$a.Prinzipal] = $a.Login }

Write-Host "`n=== Rechte werden gesetzt ===" -ForegroundColor Cyan
foreach ($z in $Ziele) {
    if (-not $z.Item -and $z.Anlegen) {
        $teile = @($z.Pfad -split '/')
        $eltern = if ($teile.Count -gt 1) { $Lib + '/' + ($teile[0..($teile.Count - 2)] -join '/') } else { $Lib }
        Add-PnPFolder -Name $teile[-1] -Folder $eltern | Out-Null
        Write-Host "  Ordner $($z.Pfad) angelegt." -ForegroundColor Green
        $z.Item = Element-Holen $z
    }
    if (-not $z.Item) { Write-Host "  $($z.Pfad): nicht gefunden – übersprungen." -ForegroundColor Yellow; continue }
    $erstes = $true
    foreach ($r in $z.Rechte) {
        $rolle = $rollen[$r.R]
        if ($r.P -eq 'BESITZER') {
            Set-PnPListItemPermission -List $liste -Identity $z.Item.Id -Group $besitzer -AddRole $rolle -ClearExisting:$erstes -SystemUpdate | Out-Null
        } else {
            Set-PnPListItemPermission -List $liste -Identity $z.Item.Id -User $loginVon[$r.P] -AddRole $rolle -ClearExisting:$erstes -SystemUpdate | Out-Null
        }
        $erstes = $false
    }
    Write-Host "  $($z.Pfad): gesetzt." -ForegroundColor Green
}

# ═══ NACHKONTROLLE ═════════════════════════════════════════════════
Write-Host "`n=== Nachkontrolle (tatsächlich gesetzte Rechte) ===" -ForegroundColor Cyan
$Ziele | ForEach-Object {
    [pscustomobject]@{ Ziel = $_.Pfad; Ist = (Ist-Rechte (Element-Holen $_)) }
} | Format-Table -AutoSize -Wrap
Write-Host 'Rückgängig jederzeit mit:  -Modus Zuruecksetzen' -ForegroundColor Yellow
