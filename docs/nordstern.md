# Nordstern Haus (`nordstern.html`)

Mobile Ansicht von Home Assistant der Wohngruppe Nordstern für das Team – ohne VPN, ohne Portfreigabe, ohne DNS-Änderung.

## Weg der Daten

```
Handy → nordstern.html (MSAL, Entra) → Worker pnw-kilanka-proxy /api/nordstern
      → Workers-VPC-Binding HA_NORDSTERN (VPC-Service „nordstern-ha“, 01a22120-f3a8-7943-9e0d-58dbe3208c91)
      → Cloudflare Tunnel „nordstern-ha“ → cloudflared-Container auf dem DietPi (HA Container 2026.9.2)
      → http://127.0.0.1:8123
```

- Zugriff: Entra-Gruppe `PNW-App-Nordstern` (Gruppe `GF` verschachtelt + Personen aus `nordsternteam@`), Skript `scripts/erstelle-pnw-app-nordstern.ps1`.
- HA-Token: Long-Lived-Token des HA-Benutzers `pnw-worker` als Worker-Secret `HA_TOKEN`. Der Browser sieht HA nie direkt.
- Freigegeben werden nur: `climate.*`, `lock.*`, `binary_sensor.*` (Rauch, Tür, Fenster, Öffnung, Wasser), Müll-Sensoren (Name/ID enthält Müll/Abfall/Tonne/…). Sperrliste: `NORDSTERN_SPERRE` im Worker.
- Schalten: freigegeben (28.11.2026) für alle Thermostate, 16–22 °C (Bad OG 24 °C). Jede Änderung springt nach 60 Min. per Cron (*/5) aufs Wochenprogramm zurück (vorher „auto“ → auto, sonst alte Solltemperatur). Protokoll in KV `nordstern:protokoll:*` (365 Tage), abrufbar über `/api/nordstern/protokoll` (nur Markus).
- Verlauf: `/api/nordstern/verlauf?id=…&stunden=48` aus der HA-History.
- Räume der Rauchmelder fest im Worker (`NORDSTERN_RAUCH_RAUM`), weil die HA-Template-API nur für Admins offen ist.

## cloudflared auf dem DietPi

```bash
docker run -d --name cloudflared --restart unless-stopped --network host \
  cloudflare/cloudflared:latest tunnel --no-autoupdate run --token <TOKEN>
```
Token-Wechsel: `docker rm -f cloudflared` und neu starten.
