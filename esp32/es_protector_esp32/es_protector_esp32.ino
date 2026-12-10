/*
  ES PROTECTOR - ESPband (ESP32) -> backend (POST /api/data)

  Connects the ESP32 to your Wi-Fi and sends a JSON reading to the Node.js
  backend every few seconds. The dashboard's live panel then shows it.

  QUICK START
   1. Run the backend on your computer:  npm start
      It prints the address to use, e.g.  POST http://192.168.1.20:3000/api/data
   2. Edit the lines under "EDIT THESE" below (Wi-Fi name, password, PC IP, port, API key).
      API key: in the dashboard open "ESPband API key", press Generate (or type your own),
      then paste the same value into API_KEY below.
   3. Arduino IDE: Board = "ESP32 Dev Module" (install the "esp32 by Espressif" package),
      then Upload. Open Serial Monitor at 115200 baud.
   4. Open http://localhost:3000 and see the ESPband live data panel.

  The ESP32 and the computer must be on the same Wi-Fi network.
  No extra libraries are needed (WiFi and HTTPClient come with the ESP32 core).

  DATA: by default (USE_SIMULATED_DATA 1) the sketch sends realistic demo vitals,
  so everything works with no sensors attached. For real sensors set it to 0
  and fill in readRealSensors() at the bottom.

  This is a prototype, not a medical device. Do not send real patient data.
*/

#include <WiFi.h>
#include <HTTPClient.h>

// ===================== EDIT THESE =====================
const char *WIFI_SSID = "YOUR_WIFI_NAME";
const char *WIFI_PASSWORD = "YOUR_WIFI_PASSWORD";
const char *SERVER_HOST = "192.168.1.20";         // your computer's IP (shown when you run npm start)
const uint16_t SERVER_PORT = 3000;                // backend PORT
const char *API_KEY = "46C9R_WkBt4uRM-2ibA9FbUd"; // same key as in the dashboard "ESPband API key" box; "" = no key
// ======================================================

// Optional settings
const char *DEVICE_ID = "espband-01";
const char *PATIENT_NAME = "AboElmajd"; // fictional label only
const float LATITUDE = 30.5877;         // Zagazig
const float LONGITUDE = 31.5020;
const unsigned long SEND_INTERVAL_MS = 5000; // backend shows "online" if data is < 30 s old

#define USE_SIMULATED_DATA 0 // 1 = demo values, 0 = real sensors

struct Vitals
{
  float heartRate, systolic, diastolic, respiratoryRate, temperature; // NAN = not measured
};

Vitals readVitals();
bool connectWifi(unsigned long timeoutMs);
bool sendReading(const Vitals &v);
void checkBackend();

unsigned long lastSend = 0;
int failures = 0;

void setup()
{
  Serial.begin(115200);
  delay(500);
  Serial.println("\nES PROTECTOR ESP32 starting...");
  if (String(WIFI_SSID) == "YOUR_WIFI_NAME")
  {
    Serial.println("!! Edit WIFI_SSID / WIFI_PASSWORD / SERVER_HOST at the top of the sketch first.");
  }
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  if (connectWifi(20000))
    checkBackend();
}

void loop()
{
  if (WiFi.status() != WL_CONNECTED)
  {
    Serial.println("Wi-Fi lost, reconnecting...");
    if (!connectWifi(15000))
    {
      delay(2000);
      return;
    }
  }
  if (millis() - lastSend >= SEND_INTERVAL_MS || lastSend == 0)
  {
    lastSend = millis();
    if (sendReading(readVitals()))
    {
      failures = 0;
    }
    else if (++failures >= 5)
    { // something is stuck: restart the Wi-Fi link
      Serial.println("5 failed sends in a row, restarting Wi-Fi...");
      WiFi.disconnect();
      connectWifi(15000);
      failures = 0;
    }
  }
}

// One-off reachability test at boot so problems show up immediately in Serial Monitor.
void checkBackend()
{
  String url = String("http://") + SERVER_HOST + ":" + SERVER_PORT + "/api/health";
  HTTPClient http;
  http.setTimeout(5000);
  if (!http.begin(url))
  {
    Serial.println("Backend check: bad SERVER_HOST.");
    return;
  }
  int code = http.GET();
  if (code == 200)
  {
    Serial.println("Backend reachable.");
  }
  else
  {
    Serial.printf("Backend NOT reachable (%d %s). Check SERVER_HOST/PORT, same Wi-Fi, firewall.\n",
                  code, HTTPClient::errorToString(code).c_str());
  }
  http.end();
}

// Escape quotes/backslashes so DEVICE_ID / PATIENT_NAME can never break the JSON.
static String jsonEscape(const char *in)
{
  String out;
  for (const char *c = in; *c; ++c)
  {
    if (*c == '"' || *c == '\\')
      out += '\\';
    if ((unsigned char)*c >= 0x20)
      out += *c;
  }
  return out;
}

bool connectWifi(unsigned long timeoutMs)
{
  Serial.printf("Connecting to Wi-Fi \"%s\"", WIFI_SSID);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  unsigned long start = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - start < timeoutMs)
  {
    delay(500);
    Serial.print(".");
  }
  if (WiFi.status() == WL_CONNECTED)
  {
    Serial.printf("\nConnected. ESP32 IP: %s  (RSSI %d dBm)\n",
                  WiFi.localIP().toString().c_str(), WiFi.RSSI());
    return true;
  }
  Serial.println("\nWi-Fi connection failed. Check SSID/password (2.4 GHz only).");
  return false;
}

// Appends  ,"name":value  only when the value was measured.
static void addField(String &json, const char *name, float value, int decimals)
{
  if (isnan(value))
    return;
  json += ",\"";
  json += name;
  json += "\":";
  json += String(value, decimals);
}

bool sendReading(const Vitals &v)
{
  // Map Wi-Fi RSSI (-100..-50 dBm) to the 0..31 "signalQuality" scale the backend expects.
  int csq = constrain(map(WiFi.RSSI(), -100, -50, 0, 31), 0, 31);

  String json = "{\"deviceId\":\"";
  json += jsonEscape(DEVICE_ID);
  json += "\",\"patientName\":\"";
  json += jsonEscape(PATIENT_NAME);
  json += "\",\"source\":\"espband\"";
  addField(json, "heartRate", v.heartRate, 0);
  addField(json, "systolic", v.systolic, 0);
  addField(json, "diastolic", v.diastolic, 0);
  addField(json, "respiratoryRate", v.respiratoryRate, 0);
  addField(json, "temperature", v.temperature, 1);
  json += ",\"signalQuality\":" + String(csq);
  addField(json, "latitude", LATITUDE, 5);
  addField(json, "longitude", LONGITUDE, 5);
  json += "}";

  String url = String("http://") + SERVER_HOST + ":" + SERVER_PORT + "/api/data";
  HTTPClient http;
  http.setTimeout(8000);
  if (!http.begin(url))
  {
    Serial.println("HTTP begin failed (check SERVER_HOST).");
    return false;
  }
  http.addHeader("Content-Type", "application/json");
  if (API_KEY[0] != '\0')
    http.addHeader("x-api-key", API_KEY);

  int code = http.POST(json);
  if (code == 201)
  {
    Serial.printf("POST %s -> 201 OK\n", url.c_str());
  }
  else if (code == 401)
  {
    Serial.println("POST -> 401: API key does not match. Copy the key from the dashboard into API_KEY.");
  }
  else if (code > 0)
  {
    Serial.printf("POST -> %d  %s\n", code, http.getString().c_str());
  }
  else
  {
    Serial.printf("POST failed: %s  (is the backend running, same Wi-Fi, firewall allows port %u?)\n",
                  HTTPClient::errorToString(code).c_str(), SERVER_PORT);
  }
  http.end();
  return code == 201;
}

#if USE_SIMULATED_DATA

// Slow random walk around healthy resting values, kept inside the backend's valid ranges.
static float walk(float value, float lo, float hi, float step)
{
  value += ((int)random(-100, 101) / 100.0f) * step;
  return constrain(value, lo, hi);
}

Vitals readVitals()
{
  static Vitals s = {78, 120, 78, 16, 36.8};
  s.heartRate = walk(s.heartRate, 60, 100, 2);
  s.systolic = walk(s.systolic, 105, 135, 2);
  s.diastolic = walk(s.diastolic, 65, 85, 1.5);
  s.respiratoryRate = walk(s.respiratoryRate, 12, 20, 0.8);
  s.temperature = walk(s.temperature, 36.4, 37.3, 0.1);
  return s;
}

#else

// ---- Real sensors: fill this in ----
// Return NAN for anything you do not measure; it is simply left out of the JSON.
// Example parts: MAX30102 (heart rate), DS18B20 or MLX90614 (temperature).
Vitals readVitals()
{
  Vitals v = {NAN, NAN, NAN, NAN, NAN};
  // v.heartRate   = ...;
  // v.temperature = ...;
  return v;
}

#endif
