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
- Schalten: `NORDSTERN_SCHALTEN = false`. Wenn freigegeben, nur Solltemperatur der Thermostate zwischen 16 und 22 °C.

## cloudflared auf dem DietPi

```bash
docker run -d --name cloudflared --restart unless-stopped --network host \
  cloudflare/cloudflared:latest tunnel --no-autoupdate run --token <TOKEN>
```
Token-Wechsel: `docker rm -f cloudflared` und neu starten.
