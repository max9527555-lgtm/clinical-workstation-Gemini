/*
 * Clinical Workstation ESP32-S3-N16R8 Pure USB-HID Alt+Numpad Keyboard Firmware
 *
 * Zero PowerShell, zero Win+R, zero PC software required. Works across Win7 / Win10 / Win11.
 * Every printable character (Chinese, fullwidth punctuation, AND ASCII letters/digits/symbols)
 * is typed via pure USB HID Left-Alt + Keypad decimal codes (HID Usage 0x59..0x62),
 * completely bypassing Chinese IMEs (Microsoft Pinyin / Sogou) and CapsLock!
 *
 * Hardware:
 *   - Target: ESP32-S3-N16R8 (Dual Type-C board)
 *   - Right USB (CH340 UART0): Firmware flashing & Serial debug (115200)
 *   - Left USB (Native USB-OTG): Plugs into Windows PC as driverless USB HID Keyboard
 *   - Onboard RGB LED: GPIO 48 (WS2812)
 *
 * BLE Service (Nordic UART Service):
 *   - Device Name: Clinical-Workstation-HID
 *   - Service UUID: 6e400001-b5a3-f393-e0a9-e50e24dcca9e
 *   - RX (Write / WriteNR): 6e400002-b5a3-f393-e0a9-e50e24dcca9e
 *   - TX (Read / Notify):   6e400003-b5a3-f393-e0a9-e50e24dcca9e
 *
 * Protocol:
 *   - CFG:<keyMs>,<charMs>,<enterMs>
 *   - P:<msgId>:<seq>/<total>:<chunkBytes>   (each BLE packet <= 180 bytes)
 *   - E:<msgId>:<totalChunks>:<totalBytes>:<crc32Hex>
 *   - ABORT
 *   - Reassembled payload:
 *       GBK:<utf8_text>   (Alt + GBK decimal for non-ASCII, Alt + ASCII decimal for ASCII -> Win7/10/11 HIS/Chrome/Win32)
 *       UNI:<utf8_text>   (Alt + Unicode decimal for non-ASCII, Alt + ASCII decimal for ASCII -> Win11 Notepad/Word/RichEdit)
 */

#include <Arduino.h>
#include <BLE.h>
#include <USB.h>
#include <USBHIDKeyboard.h>
#include <math.h>
#include <string>
#include "gbk_table.h"

static constexpr uint8_t RGB_LED_PIN = 48;
static constexpr size_t MAX_PAYLOAD_BYTES = 65536;

// Raw USB HID Usage IDs (Keyboard/Keypad Page 0x07)
static constexpr uint8_t HID_MOD_LALT = 0x04;
static constexpr uint8_t HID_ENTER    = 0x28;
static constexpr uint8_t HID_TAB      = 0x2B;
static constexpr uint8_t HID_NUMLOCK  = 0x53;
static constexpr uint8_t KP_HID[10] = {
  0x62, // Keypad 0
  0x59, // Keypad 1
  0x5A, // Keypad 2
  0x5B, // Keypad 3
  0x5C, // Keypad 4
  0x5D, // Keypad 5
  0x5E, // Keypad 6
  0x5F, // Keypad 7
  0x60, // Keypad 8
  0x61  // Keypad 9
};

static const BLEUUID NUS_SERVICE_UUID("6e400001-b5a3-f393-e0a9-e50e24dcca9e");
static const BLEUUID NUS_RX_CHAR_UUID("6e400002-b5a3-f393-e0a9-e50e24dcca9e");
static const BLEUUID NUS_TX_CHAR_UUID("6e400003-b5a3-f393-e0a9-e50e24dcca9e");

struct TimingConfig {
  uint16_t keyMs   = 25;   // 10 ~ 80ms: key hold / release interval
  uint16_t charMs  = 35;   // 15 ~ 120ms: wait after each char/Hanzi commits
  uint16_t enterMs = 150;  // 50 ~ 400ms: extra pause after Enter
};

enum LedMode : uint8_t {
  LED_IDLE = 0,
  LED_CONNECTED = 1,
  LED_TYPING = 2
};

enum InputEncoding : uint8_t {
  ENC_GBK = 0,
  ENC_UNICODE = 1
};

static USBHIDKeyboard Keyboard;
static BLEServer gServer;
static BLECharacteristic gRxChr;
static BLECharacteristic gTxChr;
static SemaphoreHandle_t gMutex = nullptr;

static volatile bool gBleConnected = false;
static volatile bool gLedKnown = false;
static volatile bool gNumLockOn = false;
static volatile bool gAbortRequested = false;
static volatile LedMode gLedMode = LED_IDLE;
static volatile bool gErrorFlashPending = false;

static TimingConfig gConfig;

// Fragment reassembly state (guarded by gMutex)
static bool gRxActive = false;
static uint32_t gRxMsgId = 0;
static uint32_t gRxExpectedSeq = 0;
static uint32_t gRxTotalChunks = 0;
static std::string gRxBuffer;

// Pending HID job (guarded by gMutex)
static bool gHasJob = false;
static uint32_t gJobMsgId = 0;
static std::string gJobPayload;

// ---- Helpers ----

static inline uint16_t clampU16(long v, uint16_t lo, uint16_t hi) {
  if (v < lo) return lo;
  if (v > hi) return hi;
  return static_cast<uint16_t>(v);
}

static uint32_t calcCrc32(const uint8_t *data, size_t len) {
  uint32_t crc = 0xFFFFFFFFu;
  for (size_t i = 0; i < len; ++i) {
    crc ^= data[i];
    for (int b = 0; b < 8; ++b) {
      crc = (crc & 1u) ? ((crc >> 1) ^ 0xEDB88320u) : (crc >> 1);
    }
  }
  return ~crc;
}

static void sendTxNotify(const String &msg) {
  if (!gBleConnected || !gTxChr) return;
  gTxChr.setValue(msg);
  if (gTxChr.getSubscribedCount() > 0) {
    gTxChr.notify();
  }
}

static void setRgb(uint8_t r, uint8_t g, uint8_t b) {
  rgbLedWrite(RGB_LED_PIN, r, g, b);
}

static void flashErrorLed() {
  for (int i = 0; i < 3; ++i) {
    setRgb(60, 0, 0);
    delay(120);
    setRgb(0, 0, 0);
    delay(100);
  }
}

static void updateStatusLed() {
  static uint32_t lastUpdate = 0;
  static bool cyanOn = false;
  uint32_t now = millis();

  if (gErrorFlashPending) {
    gErrorFlashPending = false;
    flashErrorLed();
    lastUpdate = 0;
  }

  LedMode mode = gLedMode;
  if (mode == LED_TYPING) {
    if (now - lastUpdate >= 140) {
      lastUpdate = now;
      cyanOn = !cyanOn;
      setRgb(0, cyanOn ? 38 : 0, cyanOn ? 38 : 0);
    }
  } else if (mode == LED_CONNECTED) {
    if (now - lastUpdate >= 200 || lastUpdate == 0) {
      lastUpdate = now;
      setRgb(0, 26, 0);
    }
  } else {
    if (now - lastUpdate >= 30) {
      lastUpdate = now;
      float phase = (now % 2600) * (2.0f * 3.1415926f / 2600.0f);
      uint8_t blue = static_cast<uint8_t>(2.0f + 13.0f * (1.0f - cosf(phase)));
      setRgb(0, 0, blue);
    }
  }
}

static bool smartDelay(uint32_t ms) {
  uint32_t start = millis();
  while (millis() - start < ms) {
    if (gAbortRequested) return false;
    updateStatusLed();
    uint32_t elapsed = millis() - start;
    uint32_t remain = (ms > elapsed) ? (ms - elapsed) : 0;
    delay(remain > 15 ? 15 : remain);
  }
  return !gAbortRequested;
}

// ---- Low-Level Raw USB HID Report Primitives ----

static void sendRawReport(uint8_t modifiers, uint8_t keycode) {
  KeyReport rep;
  rep.modifiers = modifiers;
  rep.reserved = 0;
  rep.keys[0] = keycode;
  rep.keys[1] = 0;
  rep.keys[2] = 0;
  rep.keys[3] = 0;
  rep.keys[4] = 0;
  rep.keys[5] = 0;
  Keyboard.sendReport(&rep);
}

static void releaseAllRaw() {
  sendRawReport(0, 0);
}

static bool tapRawKey(uint8_t hidKey, uint16_t keyMs) {
  sendRawReport(0, hidKey);
  if (!smartDelay(keyMs)) {
    releaseAllRaw();
    return false;
  }
  releaseAllRaw();
  return true;
}

static void onKeyboardLedEvent(void *arg, esp_event_base_t event_base, int32_t event_id, void *event_data) {
  (void)arg;
  (void)event_base;
  if (event_id == ARDUINO_USB_HID_KEYBOARD_LED_EVENT && event_data != nullptr) {
    auto *data = reinterpret_cast<arduino_usb_hid_keyboard_event_data_t *>(event_data);
    gNumLockOn = (data->numlock != 0);
    gLedKnown = true;
  }
}

static bool ensureNumLockOn(const TimingConfig &cfg) {
  for (int attempt = 0; attempt < 2; ++attempt) {
    if (gLedKnown && gNumLockOn) return true;
    if (!gLedKnown) {
      if (!smartDelay(80)) return false;
      if (gLedKnown && gNumLockOn) return true;
      if (!gLedKnown) return true;
    }
    if (!tapRawKey(HID_NUMLOCK, cfg.keyMs)) return false;
    for (int waitStep = 0; waitStep < 12; ++waitStep) {
      if (!smartDelay(20)) return false;
      if (gNumLockOn) return true;
    }
  }
  return true;
}

// Type any decimal Alt-code strictly using Left Alt + Keypad digits (0x59..0x62), no leading zeros
static bool typeAltNumpadDecimal(uint32_t code, const TimingConfig &cfg) {
  if (code == 0) return true;

  uint8_t digits[10];
  int count = 0;
  uint32_t v = code;
  while (v > 0 && count < 10) {
    digits[count++] = static_cast<uint8_t>(v % 10);
    v /= 10;
  }
  if (count == 0) return true;

  // 1. Hold Left Alt
  sendRawReport(HID_MOD_LALT, 0);
  if (!smartDelay(cfg.keyMs)) {
    releaseAllRaw();
    return false;
  }

  // 2. Tap each Keypad digit while keeping Left Alt held
  for (int i = count - 1; i >= 0; --i) {
    uint8_t kpHid = KP_HID[digits[i]];
    sendRawReport(HID_MOD_LALT, kpHid);
    if (!smartDelay(cfg.keyMs)) {
      releaseAllRaw();
      return false;
    }
    sendRawReport(HID_MOD_LALT, 0);
    if (!smartDelay(cfg.keyMs)) {
      releaseAllRaw();
      return false;
    }
  }

  // 3. Release Left Alt -> Windows commits the character cleanly
  releaseAllRaw();
  return smartDelay(cfg.charMs);
}

static size_t utf8CharLen(uint8_t lead) {
  if ((lead & 0x80u) == 0x00u) return 1;
  if ((lead & 0xE0u) == 0xC0u) return 2;
  if ((lead & 0xF0u) == 0xE0u) return 3;
  if ((lead & 0xF8u) == 0xF0u) return 4;
  return 1;
}

static bool executeAltNumpadText(const std::string &utf8, InputEncoding encMode, const TimingConfig &cfg) {
  if (!ensureNumLockOn(cfg)) return false;

  // Clean slate: ensure no modifier keys are held before starting
  releaseAllRaw();
  if (!smartDelay(cfg.keyMs)) return false;

  size_t i = 0;
  const size_t n = utf8.size();
  while (i < n) {
    if (gAbortRequested) {
      releaseAllRaw();
      return false;
    }

    uint8_t b0 = static_cast<uint8_t>(utf8[i]);
    if (b0 < 0x80u) {
      ++i;
      if (b0 == '\r') {
        continue;  // Normalize CRLF -> single Enter
      }
      if (b0 == '\n') {
        if (!tapRawKey(HID_ENTER, cfg.keyMs)) return false;
        if (!smartDelay(cfg.enterMs)) return false;
        continue;
      }
      if (b0 == '\t') {
        if (!tapRawKey(HID_TAB, cfg.keyMs)) return false;
        if (!smartDelay(cfg.charMs)) return false;
        continue;
      }
      if (b0 >= 0x20u && b0 <= 0x7Eu) {
        // Pure Alt + ASCII decimal code: zero Shift, completely bypasses Chinese IME & CapsLock!
        if (!typeAltNumpadDecimal(b0, cfg)) return false;
      }
      continue;
    }

    // Decode UTF-8 multi-byte codepoint
    size_t clen = utf8CharLen(b0);
    if (i + clen > n) {
      ++i;
      continue;
    }
    uint32_t cp = 0;
    if (clen == 2) {
      cp = ((b0 & 0x1Fu) << 6) | (static_cast<uint8_t>(utf8[i + 1]) & 0x3Fu);
    } else if (clen == 3) {
      cp = ((b0 & 0x0Fu) << 12)
         | ((static_cast<uint8_t>(utf8[i + 1]) & 0x3Fu) << 6)
         | (static_cast<uint8_t>(utf8[i + 2]) & 0x3Fu);
    } else if (clen == 4) {
      cp = ((b0 & 0x07u) << 18)
         | ((static_cast<uint8_t>(utf8[i + 1]) & 0x3Fu) << 12)
         | ((static_cast<uint8_t>(utf8[i + 2]) & 0x3Fu) << 6)
         | (static_cast<uint8_t>(utf8[i + 3]) & 0x3Fu);
    }
    i += clen;

    if (cp >= 0x0080u && cp <= 0xFFFFu) {
      uint32_t codeToSend = 0;
      if (encMode == ENC_UNICODE) {
        codeToSend = cp;
      } else {
        codeToSend = lookupUnicodeToGbk(static_cast<uint16_t>(cp));
      }
      if (codeToSend != 0) {
        if (!typeAltNumpadDecimal(codeToSend, cfg)) return false;
      }
    }
  }

  releaseAllRaw();
  return true;
}

// ---- BLE Packet Parser (runs inside BLE callback, non-blocking) ----

static void handleBlePacket(const uint8_t *data, size_t len) {
  if (!data || len == 0) return;

  if (len >= 5 && memcmp(data, "ABORT", 5) == 0) {
    gAbortRequested = true;
    xSemaphoreTake(gMutex, portMAX_DELAY);
    gRxActive = false;
    gRxBuffer.clear();
    gHasJob = false;
    gJobPayload.clear();
    xSemaphoreGive(gMutex);
    sendTxNotify("ACK:ABORT");
    return;
  }

  // Config packet: CFG:<keyMs>,<charMs>,<enterMs> (also tolerates extra trailing params)
  if (len >= 4 && memcmp(data, "CFG:", 4) == 0) {
    std::string s(reinterpret_cast<const char *>(data + 4), len - 4);
    long v1 = 25, v2 = 35, v3 = 150;
    if (sscanf(s.c_str(), "%ld,%ld,%ld", &v1, &v2, &v3) >= 3) {
      xSemaphoreTake(gMutex, portMAX_DELAY);
      gConfig.keyMs   = clampU16(v1, 10, 80);
      gConfig.charMs  = clampU16(v2, 15, 120);
      gConfig.enterMs = clampU16(v3, 50, 400);
      xSemaphoreGive(gMutex);
      sendTxNotify("ACK:CFG");
    } else {
      gErrorFlashPending = true;
      sendTxNotify("ERR:CFG");
    }
    return;
  }

  // Fragment packet: P:<msgId>:<seq>/<total>:<payload>
  if (len >= 6 && data[0] == 'P' && data[1] == ':') {
    const char *p = reinterpret_cast<const char *>(data);
    const char *c1 = static_cast<const char *>(memchr(p + 2, ':', len - 2));
    if (!c1) { gErrorFlashPending = true; sendTxNotify("ERR:PKT"); return; }
    size_t off1 = static_cast<size_t>(c1 - p);
    const char *slash = static_cast<const char *>(memchr(c1 + 1, '/', len - off1 - 1));
    if (!slash) { gErrorFlashPending = true; sendTxNotify("ERR:PKT"); return; }
    size_t offSlash = static_cast<size_t>(slash - p);
    const char *c2 = static_cast<const char *>(memchr(slash + 1, ':', len - offSlash - 1));
    if (!c2) { gErrorFlashPending = true; sendTxNotify("ERR:PKT"); return; }

    uint32_t msgId = static_cast<uint32_t>(strtoul(p + 2, nullptr, 10));
    uint32_t seq   = static_cast<uint32_t>(strtoul(c1 + 1, nullptr, 10));
    uint32_t total = static_cast<uint32_t>(strtoul(slash + 1, nullptr, 10));
    const char *chunkPtr = c2 + 1;
    size_t chunkLen = len - static_cast<size_t>(chunkPtr - p);

    if (total == 0 || seq >= total) {
      gErrorFlashPending = true;
      sendTxNotify("ERR:SEQ");
      return;
    }

    bool ok = true;
    xSemaphoreTake(gMutex, portMAX_DELAY);
    if (seq == 0) {
      gRxActive = true;
      gRxMsgId = msgId;
      gRxExpectedSeq = 0;
      gRxTotalChunks = total;
      gRxBuffer.clear();
      gRxBuffer.reserve(min(total * 160u, static_cast<uint32_t>(MAX_PAYLOAD_BYTES)));
    }
    if (!gRxActive || gRxMsgId != msgId || seq != gRxExpectedSeq || total != gRxTotalChunks) {
      gRxActive = false;
      gRxBuffer.clear();
      ok = false;
    } else if (gRxBuffer.size() + chunkLen > MAX_PAYLOAD_BYTES) {
      gRxActive = false;
      gRxBuffer.clear();
      ok = false;
    } else {
      gRxBuffer.append(chunkPtr, chunkLen);
      gRxExpectedSeq = seq + 1;
    }
    xSemaphoreGive(gMutex);

    if (!ok) {
      gErrorFlashPending = true;
      sendTxNotify("ERR:SEQ");
    }
    return;
  }

  // End verification packet: E:<msgId>:<totalChunks>:<totalBytes>:<crc32Hex>
  if (len >= 6 && data[0] == 'E' && data[1] == ':') {
    std::string s(reinterpret_cast<const char *>(data + 2), len - 2);
    unsigned long msgId = 0, totalChunks = 0, totalBytes = 0, expectedCrc = 0;
    if (sscanf(s.c_str(), "%lu:%lu:%lu:%lx", &msgId, &totalChunks, &totalBytes, &expectedCrc) != 4) {
      gErrorFlashPending = true;
      sendTxNotify("ERR:END");
      return;
    }

    bool ok = false;
    bool busy = false;
    xSemaphoreTake(gMutex, portMAX_DELAY);
    if (gRxActive && gRxMsgId == msgId && gRxExpectedSeq == totalChunks && gRxBuffer.size() == totalBytes) {
      uint32_t actualCrc = calcCrc32(reinterpret_cast<const uint8_t *>(gRxBuffer.data()), gRxBuffer.size());
      if (actualCrc == static_cast<uint32_t>(expectedCrc)) {
        if (gHasJob) {
          busy = true;
        } else {
          gJobMsgId = msgId;
          gJobPayload.swap(gRxBuffer);
          gHasJob = true;
          gAbortRequested = false;
          ok = true;
        }
      }
    }
    gRxActive = false;
    gRxBuffer.clear();
    xSemaphoreGive(gMutex);

    if (ok) {
      sendTxNotify(String("ACK:RX:") + String(msgId));
    } else if (busy) {
      gErrorFlashPending = true;
      sendTxNotify("ERR:BUSY");
    } else {
      gErrorFlashPending = true;
      sendTxNotify("ERR:CHECKSUM");
    }
    return;
  }

  // Direct short packet fallback (for nRF Connect debugging)
  if ((len > 4 && (memcmp(data, "GBK:", 4) == 0 || memcmp(data, "UNI:", 4) == 0 || memcmp(data, "RAW:", 4) == 0))) {
    bool queued = false;
    xSemaphoreTake(gMutex, portMAX_DELAY);
    if (!gHasJob) {
      gJobMsgId = 0;
      gJobPayload.assign(reinterpret_cast<const char *>(data), len);
      gHasJob = true;
      gAbortRequested = false;
      queued = true;
    }
    xSemaphoreGive(gMutex);
    if (queued) sendTxNotify("ACK:RX:0");
    else { gErrorFlashPending = true; sendTxNotify("ERR:BUSY"); }
    return;
  }

  gErrorFlashPending = true;
  sendTxNotify("ERR:UNKNOWN");
}

// ---- Arduino Setup & Loop ----

void setup() {
  Serial.begin(115200);
  gMutex = xSemaphoreCreateMutex();
  setRgb(0, 0, 12);

  // Initialize native USB-OTG HID Keyboard (left Type-C port)
  Keyboard.onEvent(ARDUINO_USB_HID_KEYBOARD_LED_EVENT, onKeyboardLedEvent);
  Keyboard.begin();
  USB.productName("Clinical Workstation HID");
  USB.manufacturerName("ClinicalWorkstation");
  USB.begin();

  // Initialize BLE Server (ESP32 Arduino Core 4.0 BLE API)
  BTStatus st = BLE.begin("Clinical-Workstation-HID");
  if (!st) {
    Serial.printf("BLE.begin failed: %s\n", st.toString());
    flashErrorLed();
    return;
  }
  BLE.setMTU(256);

  gServer = BLE.createServer();
  gServer.onConnect([](BLEServer s, const BLEConnInfo &conn) {
    (void)s;
    gBleConnected = true;
    gLedMode = LED_CONNECTED;
    Serial.printf("BLE connected: %s (MTU %u)\n", conn.getAddress().toString().c_str(), conn.getMTU());
  });
  gServer.onDisconnect([](BLEServer s, const BLEConnInfo &conn, uint8_t reason) {
    (void)s;
    (void)conn;
    Serial.printf("BLE disconnected (0x%02X)\n", reason);
    gBleConnected = false;
    gAbortRequested = true;
    xSemaphoreTake(gMutex, portMAX_DELAY);
    gRxActive = false;
    gRxBuffer.clear();
    xSemaphoreGive(gMutex);
    releaseAllRaw();
    gLedMode = LED_IDLE;
    BLE.startAdvertising();
  });

  BLEService svc = gServer.createService(NUS_SERVICE_UUID);
  gRxChr = svc.createCharacteristic(
    NUS_RX_CHAR_UUID,
    BLEProperty::Write | BLEProperty::WriteNR,
    BLEPermission::WriteOpen
  );
  gTxChr = svc.createCharacteristic(
    NUS_TX_CHAR_UUID,
    BLEProperty::Read | BLEProperty::Notify,
    BLEPermission::ReadOpen
  );
  gTxChr.setValue("READY:V2");

  gRxChr.onWrite([](BLECharacteristic c, const BLEConnInfo &conn) {
    (void)conn;
    size_t len = 0;
    const uint8_t *raw = c.getValue(&len);
    if (raw && len > 0) {
      handleBlePacket(raw, len);
    }
  });

  st = gServer.start();
  if (!st) {
    Serial.printf("BLE server.start failed: %s\n", st.toString());
    flashErrorLed();
    return;
  }

  BLEAdvertising adv = BLE.getAdvertising();
  adv.addServiceUUID(NUS_SERVICE_UUID);
  st = adv.start();
  if (!st) {
    Serial.printf("BLE adv.start failed: %s\n", st.toString());
    flashErrorLed();
    return;
  }

  Serial.println("Clinical-Workstation-HID v2 ready (Pure Alt+Keypad GBK/Unicode USB-HID).");
}

void loop() {
  updateStatusLed();

  bool hasJob = false;
  uint32_t msgId = 0;
  std::string payload;
  TimingConfig cfg;

  xSemaphoreTake(gMutex, portMAX_DELAY);
  if (gHasJob) {
    hasJob = true;
    msgId = gJobMsgId;
    payload.swap(gJobPayload);
    gHasJob = false;
    cfg = gConfig;
  }
  xSemaphoreGive(gMutex);

  if (hasJob) {
    gLedMode = LED_TYPING;
    bool ok = false;
    if (payload.size() >= 4 && (memcmp(payload.data(), "GBK:", 4) == 0 || memcmp(payload.data(), "RAW:", 4) == 0)) {
      ok = executeAltNumpadText(payload.substr(4), ENC_GBK, cfg);
    } else if (payload.size() >= 4 && memcmp(payload.data(), "UNI:", 4) == 0) {
      ok = executeAltNumpadText(payload.substr(4), ENC_UNICODE, cfg);
    } else {
      ok = false;
    }

    releaseAllRaw();
    gLedMode = gBleConnected ? LED_CONNECTED : LED_IDLE;

    if (gAbortRequested) {
      gAbortRequested = false;
      sendTxNotify(String("ABORTED:") + String(msgId));
    } else if (ok) {
      sendTxNotify(String("DONE:") + String(msgId));
    } else {
      gErrorFlashPending = true;
      sendTxNotify(String("ERR:EXEC:") + String(msgId));
    }
  }

  delay(10);
}
