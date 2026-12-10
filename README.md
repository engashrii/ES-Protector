# ES PROTECTOR + ESPband control folder

A small Node.js backend connected to your supplied ES PROTECTOR page. It uses **no npm packages**.

## What is included

- `backend/server.js` — receives ESPband readings, validates them, and saves the latest reading.
- `public/index.html` — your frontend with a new **ESPband live data** panel and editable test form.
- `backend/data/latest.json` — saved latest reading (starts empty).
- `examples/sample-payload.json` — example JSON for the device.

The original 10-patient dashboard remains a **synthetic demo**. The new ESPband panel is separate and shows data sent to this backend.

## Run it

1. Install Node.js 18 or newer.
2. In a terminal, open this folder and run:

   ```bash
   npm start
   ```

3. Open `http://localhost:3000`.
4. Expand **Edit / send test data** in the ESPband panel, change the values, and press **Save reading**. The values are saved by the backend and appear in the panel.

No `npm install` step is needed. To protect write requests, copy `.env.example` to `.env` and set `ESPBAND_API_KEY` to a private value. If you do, enter that same key in the frontend form. Leave it blank only for local testing.

## ESP32 (Wi-Fi) - plug straight into the backend

The sketch `esp32/es_protector_esp32/es_protector_esp32.ino` sends readings directly to the backend port over Wi-Fi.

1. Run `npm start`. The console prints your endpoint, e.g. `POST http://192.168.1.20:3000/api/data`.
2. Open the `.ino` in the Arduino IDE (install the **esp32 by Espressif** board package) and edit the four lines under **EDIT THESE**: `WIFI_SSID`, `WIFI_PASSWORD`, `SERVER_HOST` (the computer's IP), `SERVER_PORT` (3000).
3. Select **ESP32 Dev Module**, Upload, and open Serial Monitor at 115200 baud. You should see `POST ... -> 201 OK` every 5 seconds.
4. Open `http://localhost:3000`: the live panel shows **Source: ESP32 / Wi-Fi**.

Notes:
- The ESP32 and the computer must be on the same 2.4 GHz Wi-Fi network. If the POST fails, allow Node.js / port 3000 through the computer's firewall.
- Serial Monitor tells you what is wrong: `Backend NOT reachable` (IP/port/firewall), `401` (API key mismatch), `201 OK` (working). The server console logs every request too.
- By default the sketch sends **simulated** vitals so it works with nothing attached. Set `USE_SIMULATED_DATA` to `0` and fill in `readVitals()` to use real sensors (e.g. MAX30102, DS18B20). Anything you return as `NAN` is left out of the JSON.

## ESPband API key (set it in the dashboard)

On the dashboard open **ESPband API key** (inside the device panel):

1. Type a key (8-128 characters: letters, numbers and `_ . ~ + = -`) and press **Save key**, or press **Generate random key**.
2. Press **Copy sketch line** and paste it over `API_KEY` in the ESP32 sketch, then upload again.
3. From then on the backend rejects any POST without the matching `x-api-key` header (HTTP 401). **Disable key** turns the check off (local demo only).

Details:
- The key is saved in `backend/data/config.json` (owner-only permissions, ignored by git). A key saved in the dashboard overrides `ESPBAND_API_KEY` in `.env`.
- The key is only displayed, and can only be changed without the old key, on the computer that runs the server (`http://localhost:3000`). Other devices can change it only by sending the current key in `x-api-key` (type it in the "API key" field of the test-data form).
- Keys are sent over plain HTTP. Use HTTPS before using this outside a trusted network.

## API

- `GET /api/health` — backend status.
- `GET /api/data` — latest reading and whether it arrived within the last 30 seconds.
- `POST /api/data` — send a JSON reading. If a key is set, include the `x-api-key` header. At least one vital sign is required.
- `GET /api/config` — whether a key is enabled (the key itself is only returned to the server computer).
- `POST /api/config` — `{"apiKey":"..."}`, `{"apiKey":""}` (disable) or `{"generate":true}`. Server computer only, or send the current `x-api-key`.

Example request from a computer on the same network:

```bash
curl -X POST http://localhost:3000/api/data \
  -H 'Content-Type: application/json' \
  -H 'x-api-key: YOUR_KEY_IF_CONFIGURED' \
  --data '{"deviceId":"espband-01","patientName":"Test patient","heartRate":82,"systolic":120,"diastolic":78,"respiratoryRate":16,"temperature":36.8,"signalQuality":18,"latitude":30.5877,"longitude":31.5020}'
```

Supported readings (all readings are optional; send at least one):

| JSON field | Also accepted | Example / range |
|---|---|---|
| `heartRate` | `heart_rate`, `hr` | `82` bpm; 20–250 |
| `systolic` | `sbp` | `120` mmHg; 40–300 |
| `diastolic` | `dbp` | `78` mmHg; 20–200 |
| `respiratoryRate` | `respiratory_rate`, `rr` | `16` /min; 1–100 |
| `temperature` | `temp` | `36.8` °C; 25–45 |
| `signalQuality` | `signal_quality`, `csq` | ESPband `AT+CSQ` quality 0–31; `99` means unknown |
| `latitude`, `longitude` | `lat`, `lon`, `lng` | Optional GPS coordinates |

`deviceId` and `patientName` are optional labels. Each accepted reading receives a server timestamp and is written to `backend/data/latest.json`.

## ESPband connection notes

The ESPband is a **cellular modem, not a sensor**. A microcontroller or sensor board must read the measurements, build the JSON payload, and send it over GPRS. Configure the correct APN for the SIM card and use the public address of your hosted backend.

A typical ESPband HTTP POST flow is shown below. Exact commands vary by firmware; replace the APN, public host, key, and JSON byte length. Omit the `USERDATA` line if no key is configured.

```text
AT+SAPBR=3,1,"CONTYPE","GPRS"
AT+SAPBR=3,1,"APN","YOUR_APN"
AT+SAPBR=1,1
AT+HTTPINIT
AT+HTTPPARA="CID",1
AT+HTTPPARA="URL","http://YOUR_PUBLIC_HOST:3000/api/data"
AT+HTTPPARA="CONTENT","application/json"
AT+HTTPPARA="USERDATA","x-api-key: YOUR_KEY"
AT+HTTPDATA=<JSON_BYTE_LENGTH>,10000
{"deviceId":"espband-01","heartRate":82,"systolic":120,"diastolic":78,"respiratoryRate":16,"temperature":36.8,"signalQuality":18}
AT+HTTPACTION=1
AT+HTTPREAD
AT+HTTPTERM
```

`localhost` only works on the computer running the server; a ESPband out on the cellular network cannot reach it. For a real device, host the backend at a reachable address and check that your ESPband firmware supports the required HTTP/TLS setup.

## Important safety note

This is a simple prototype, not a medical device. The supplied page's simulated patient information is fictional. Do not send real patient-identifiable or clinical data over this starter backend: its sample HTTP setup is not encrypted and it does not provide user accounts, access control, or clinical validation. Use HTTPS/TLS, proper authentication, restricted network access, and a security review before any real deployment.

## Editing the page (beginner guide)

Open `public/index.html`. Everything you normally change is in the block between `CONFIG START` and `CONFIG END` near the top:

| Setting | Where in `CONFIG` |
|---|---|
| Backend address (`baseUrl`), endpoints, API key header, refresh speed | `CONFIG.api` |
| ESPband panel title, fixed patient name | `CONFIG.band` |
| Map styles, default centre, zoom, ambulance start (optional Google key) | `CONFIG.map` |

- **Map:** works with no key and no account. `CONFIG.map.layers` lists the map styles in the switcher (OpenStreetMap, Carto, Esri satellite, OpenTopoMap). Add any tile map by adding one line with its `{z}/{x}/{y}` URL. The first entry is the default. Google Maps is optional: set `provider: 'google'` and `googleMapsKey`.
- HTML sections are numbered (`SECTION 1` ... `SECTION 8`), CSS and JS sections have title banners.
- The ESPband panel is read-only. Data only arrives from the device (or your own POST to `/api/data`).
