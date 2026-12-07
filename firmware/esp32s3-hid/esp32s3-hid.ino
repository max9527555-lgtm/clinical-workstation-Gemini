/*
 * Clinical Workstation ESP32-S3-N16R8 BLE-to-USB-HID Keyboard Firmware
 *
 * Hardware:
 *   - Target: ESP32-S3-N16R8 (Dual Type-C board)
 *   - Right USB (CH340 UART0): Firmware flashing & Serial debug (115200)
 *   - Left USB (Native USB-OTG): Plugs into hospital Windows PC as driverless USB HID Keyboard
 *   - Onboard RGB LED: GPIO 48 (WS2812)
 *
 * BLE Service (Nordic UART Service):
 *   - Device Name: Clinical-Workstation-HID
 *   - Service UUID: 6e400001-b5a3-f393-e0a9-e50e24dcca9e
 *   - RX (Write / WriteNR): 6e400002-b5a3-f393-e0a9-e50e24dcca9e
 *   - TX (Read / Notify):   6e400003-b5a3-f393-e0a9-e50e24dcca9e
 *
 * Protocol:
 *   - CFG:<keyMs>,<charMs>,<enterMs>,<winRMs>,<clipMs>
 *   - P:<msgId>:<seq>/<total>:<chunkBytes>   (each BLE packet <= 180 bytes)
 *   - E:<msgId>:<totalChunks>:<totalBytes>:<crc32Hex>
 *   - ABORT
 *   - Reassembled payload:
 *       CLIP:<base64_utf8>   (Mode 1: Win+R PowerShell Set-Clipboard + Ctrl+V, auto-chunked <= 259 chars)
 *       RAW:<utf8_text>      (Mode 2: Pure USB HID + GBK Alt+Keypad decimal codes with forced NumLock)
 */

#include <Arduino.h>
#include <BLE.h>
#include <USB.h>
#include <USBHIDKeyboard.h>
#include <mbedtls/base64.h>
#include <math.h>
#include <string>
#include <vector>
#include "gbk_table.h"

static constexpr uint8_t RGB_LED_PIN = 48;
static constexpr size_t MAX_PAYLOAD_BYTES = 65536;
static constexpr size_t MAX_CLIP_UTF8_SEGMENT = 87;  // 87 UTF-8 bytes -> <=116 Base64 chars -> Win+R command <=247 chars (<259 limit)

static const BLEUUID NUS_SERVICE_UUID("6e400001-b5a3-f393-e0a9-e50e24dcca9e");
static const BLEUUID NUS_RX_CHAR_UUID("6e400002-b5a3-f393-e0a9-e50e24dcca9e");
static const BLEUUID NUS_TX_CHAR_UUID("6e400003-b5a3-f393-e0a9-e50e24dcca9e");

static const uint8_t KP_DIGITS[10] = {
  KEY_KP_0, KEY_KP_1, KEY_KP_2, KEY_KP_3, KEY_KP_4,
  KEY_KP_5, KEY_KP_6, KEY_KP_7, KEY_KP_8, KEY_KP_9
};

struct TimingConfig {
  uint16_t keyMs   = 30;    // 15 ~ 80ms: key press/release interval
  uint16_t charMs  = 40;    // 20 ~ 120ms: wait after each char/Hanzi
  uint16_t enterMs = 150;   // 50 ~ 400ms: extra pause after Enter
  uint16_t winRMs  = 800;   // 400 ~ 1500ms: wait for Win+R dialog
  uint16_t clipMs  = 1200;  // 600 ~ 2500ms: wait for PowerShell Set-Clipboard
};

enum LedMode : uint8_t {
  LED_IDLE = 0,
  LED_CONNECTED = 1,
  LED_TYPING = 2
};

static USBHIDKeyboard Keyboard;
static BLEServer gServer;
static BLECharacteristic gRxChr;
static BLECharacteristic gTxChr;
static SemaphoreHandle_t gMutex = nullptr;

static volatile bool gBleConnected = false;
static volatile bool gLedKnown = false;
static volatile bool gNumLockOn = false;
static volatile bool gCapsLockOn = false;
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

// Delay while keeping RGB cyan blink responsive and checking abort flag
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

// ---- USB HID Keyboard Event & Primitives ----

static void onKeyboardLedEvent(void *arg, esp_event_base_t event_base, int32_t event_id, void *event_data) {
  (void)arg;
  (void)event_base;
  if (event_id == ARDUINO_USB_HID_KEYBOARD_LED_EVENT && event_data != nullptr) {
    auto *data = reinterpret_cast<arduino_usb_hid_keyboard_event_data_t *>(event_data);
    gNumLockOn = (data->numlock != 0);
    gCapsLockOn = (data->capslock != 0);
    gLedKnown = true;
  }
}

static bool tapKey(uint8_t keyCode, uint16_t keyMs) {
  Keyboard.press(keyCode);
  if (!smartDelay(keyMs)) {
    Keyboard.releaseAll();
    return false;
  }
  Keyboard.release(keyCode);
  return true;
}

static bool ensureNumLockOn(const TimingConfig &cfg) {
  for (int attempt = 0; attempt < 2; ++attempt) {
    if (gLedKnown && gNumLockOn) return true;
    if (!gLedKnown) {
      // Wait briefly in case host LED report arrives right after enumeration
      if (!smartDelay(80)) return false;
      if (gLedKnown && gNumLockOn) return true;
      if (!gLedKnown) return true;  // Host has not reported LEDs yet; avoid blind flip
    }
    if (!tapKey(KEY_NUM_LOCK, cfg.keyMs)) return false;
    for (int waitStep = 0; waitStep < 10; ++waitStep) {
      if (!smartDelay(20)) return false;
      if (gNumLockOn) return true;
    }
  }
  return true;
}

static bool ensureCapsLockOff(const TimingConfig &cfg) {
  if (!gLedKnown || !gCapsLockOn) return true;
  if (!tapKey(KEY_CAPS_LOCK, cfg.keyMs)) return false;
  for (int waitStep = 0; waitStep < 10; ++waitStep) {
    if (!smartDelay(20)) return false;
    if (!gCapsLockOn) return true;
  }
  return true;
}

static bool typeAsciiCommand(const std::string &cmd, const TimingConfig &cfg) {
  uint16_t gapMs = (cfg.keyMs >= 20) ? (cfg.keyMs / 2) : 10;
  for (size_t i = 0; i < cmd.size(); ++i) {
    if (gAbortRequested) {
      Keyboard.releaseAll();
      return false;
    }
    uint8_t ch = static_cast<uint8_t>(cmd[i]);
    if (ch < 0x20 || ch > 0x7E) continue;
    Keyboard.press(ch);
    if (!smartDelay(cfg.keyMs)) {
      Keyboard.releaseAll();
      return false;
    }
    Keyboard.release(ch);
    if (!smartDelay(gapMs)) {
      Keyboard.releaseAll();
      return false;
    }
  }
  return true;
}

// ---- Mode 1: CLIP: Base64 -> Chunked Win+R PowerShell Set-Clipboard + Ctrl+V ----

static std::string encodeBase64(const uint8_t *data, size_t len) {
  size_t outLen = 0;
  size_t cap = ((len + 2) / 3) * 4 + 4;
  std::string out(cap, '\0');
  if (mbedtls_base64_encode(reinterpret_cast<unsigned char *>(&out[0]), cap, &outLen, data, len) != 0) {
    return "";
  }
  out.resize(outLen);
  return out;
}

static bool decodeBase64(const char *b64, size_t b64Len, std::string &out) {
  size_t needed = 0;
  int rc = mbedtls_base64_decode(nullptr, 0, &needed, reinterpret_cast<const unsigned char *>(b64), b64Len);
  if (rc != MBEDTLS_ERR_BASE64_BUFFER_TOO_SMALL && rc != 0) {
    return false;
  }
  if (needed > MAX_PAYLOAD_BYTES) return false;
  out.assign(needed, '\0');
  size_t written = 0;
  if (needed == 0) return true;
  rc = mbedtls_base64_decode(reinterpret_cast<unsigned char *>(&out[0]), needed, &written,
                             reinterpret_cast<const unsigned char *>(b64), b64Len);
  if (rc != 0) return false;
  out.resize(written);
  return true;
}

static std::string normalizeWindowsNewlines(const std::string &in) {
  std::string out;
  out.reserve(in.size() + 32);
  for (size_t i = 0; i < in.size(); ++i) {
    char c = in[i];
    if (c == '\r') {
      out.push_back('\r');
      if (i + 1 < in.size() && in[i + 1] == '\n') {
        out.push_back('\n');
        ++i;
      } else {
        out.push_back('\n');
      }
    } else if (c == '\n') {
      out.push_back('\r');
      out.push_back('\n');
    } else {
      out.push_back(c);
    }
  }
  return out;
}

static size_t utf8CharLen(uint8_t lead) {
  if ((lead & 0x80u) == 0x00u) return 1;
  if ((lead & 0xE0u) == 0xC0u) return 2;
  if ((lead & 0xF0u) == 0xE0u) return 3;
  if ((lead & 0xF8u) == 0xF0u) return 4;
  return 1;
}

static bool executeClipboardSegment(const std::string &segB64, const TimingConfig &cfg) {
  if (!ensureCapsLockOff(cfg)) return false;

  // Open Win+R Run dialog
  Keyboard.press(KEY_LEFT_GUI);
  if (!smartDelay(cfg.keyMs)) { Keyboard.releaseAll(); return false; }
  Keyboard.press('r');
  if (!smartDelay(cfg.keyMs)) { Keyboard.releaseAll(); return false; }
  Keyboard.releaseAll();

  if (!smartDelay(cfg.winRMs)) return false;

  // Pure ASCII command: clear clipboard first, then write UTF-8 decoded from Base64
  std::string cmd = "powershell -w hidden -c \"Set-Clipboard $null; Set-Clipboard ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('";
  cmd += segB64;
  cmd += "')))\"";

  if (!typeAsciiCommand(cmd, cfg)) return false;
  if (!tapKey(KEY_RETURN, cfg.keyMs)) return false;
  if (!smartDelay(cfg.clipMs)) return false;

  // Paste with Ctrl+V into the currently focused hospital EMR input box
  Keyboard.press(KEY_LEFT_CTRL);
  if (!smartDelay(cfg.keyMs)) { Keyboard.releaseAll(); return false; }
  Keyboard.press('v');
  if (!smartDelay(cfg.keyMs)) { Keyboard.releaseAll(); return false; }
  Keyboard.releaseAll();

  return smartDelay(cfg.enterMs);
}

static bool executeClipboardMode(const std::string &b64Payload, const TimingConfig &cfg) {
  if (b64Payload.empty()) return true;

  std::string utf8Raw;
  if (!decodeBase64(b64Payload.c_str(), b64Payload.size(), utf8Raw)) {
    return false;
  }
  std::string utf8 = normalizeWindowsNewlines(utf8Raw);
  if (utf8.empty()) return true;

  size_t pos = 0;
  while (pos < utf8.size()) {
    if (gAbortRequested) return false;
    size_t end = pos;
    while (end < utf8.size()) {
      size_t clen = utf8CharLen(static_cast<uint8_t>(utf8[end]));
      if (end + clen > utf8.size()) clen = utf8.size() - end;
      // Keep \r\n together across segments
      if (utf8[end] == '\r' && end + 1 < utf8.size() && utf8[end + 1] == '\n') {
        clen = 2;
      }
      if (end > pos && (end - pos + clen) > MAX_CLIP_UTF8_SEGMENT) {
        break;
      }
      end += clen;
    }
    if (end == pos) end = pos + 1;
    std::string segB64 = encodeBase64(reinterpret_cast<const uint8_t *>(utf8.data() + pos), end - pos);
    if (segB64.empty()) return false;
    if (!executeClipboardSegment(segB64, cfg)) return false;
    pos = end;
  }
  return true;
}

// ---- Mode 2: RAW: Pure USB HID + GBK Alt+Keypad ----

static bool typeAltNumpadDecimal(uint16_t gbkCode, const TimingConfig &cfg) {
  // Convert decimal value without leading zeros
  uint8_t digits[6];
  int count = 0;
  uint16_t v = gbkCode;
  if (v == 0) return true;
  while (v > 0 && count < 6) {
    digits[count++] = static_cast<uint8_t>(v % 10);
    v /= 10;
  }

  Keyboard.press(KEY_LEFT_ALT);
  if (!smartDelay(cfg.keyMs)) { Keyboard.releaseAll(); return false; }

  for (int i = count - 1; i >= 0; --i) {
    uint8_t kpKey = KP_DIGITS[digits[i]];
    Keyboard.press(kpKey);
    if (!smartDelay(cfg.keyMs)) { Keyboard.releaseAll(); return false; }
    Keyboard.release(kpKey);
    if (!smartDelay(cfg.keyMs)) { Keyboard.releaseAll(); return false; }
  }

  Keyboard.release(KEY_LEFT_ALT);
  return smartDelay(cfg.charMs);
}

static bool executeRawMode(const std::string &utf8, const TimingConfig &cfg) {
  if (!ensureNumLockOn(cfg)) return false;
  if (!ensureCapsLockOff(cfg)) return false;

  size_t i = 0;
  const size_t n = utf8.size();
  while (i < n) {
    if (gAbortRequested) {
      Keyboard.releaseAll();
      return false;
    }

    uint8_t b0 = static_cast<uint8_t>(utf8[i]);
    if (b0 < 0x80u) {
      ++i;
      if (b0 == '\r') {
        continue;
      }
      if (b0 == '\n') {
        if (!tapKey(KEY_RETURN, cfg.keyMs)) return false;
        if (!smartDelay(cfg.enterMs)) return false;
        continue;
      }
      if (b0 == '\t') {
        if (!tapKey(KEY_TAB, cfg.keyMs)) return false;
        if (!smartDelay(cfg.charMs)) return false;
        continue;
      }
      if (b0 >= 0x20u && b0 <= 0x7Eu) {
        Keyboard.press(b0);
        if (!smartDelay(cfg.keyMs)) { Keyboard.releaseAll(); return false; }
        Keyboard.release(b0);
        if (!smartDelay(cfg.charMs)) return false;
      }
      continue;
    }

    // Decode UTF-8 multi-byte codepoint
    uint32_t cp = 0;
    size_t clen = utf8CharLen(b0);
    if (i + clen > n) {
      ++i;
      continue;
    }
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
      uint16_t gbk = lookupUnicodeToGbk(static_cast<uint16_t>(cp));
      if (gbk != 0) {
        if (!typeAltNumpadDecimal(gbk, cfg)) return false;
      }
    }
  }
  Keyboard.releaseAll();
  return true;
}

// ---- BLE Packet Parser (runs inside BLE callback, non-blocking) ----

static void handleBlePacket(const uint8_t *data, size_t len) {
  if (!data || len == 0) return;

  // Strip optional trailing CR/LF on control commands only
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

  if (len >= 4 && memcmp(data, "CFG:", 4) == 0) {
    std::string s(reinterpret_cast<const char *>(data + 4), len - 4);
    long v1 = 30, v2 = 40, v3 = 150, v4 = 800, v5 = 1200;
    if (sscanf(s.c_str(), "%ld,%ld,%ld,%ld,%ld", &v1, &v2, &v3, &v4, &v5) == 5) {
      xSemaphoreTake(gMutex, portMAX_DELAY);
      gConfig.keyMs   = clampU16(v1, 15, 80);
      gConfig.charMs  = clampU16(v2, 20, 120);
      gConfig.enterMs = clampU16(v3, 50, 400);
      gConfig.winRMs  = clampU16(v4, 400, 1500);
      gConfig.clipMs  = clampU16(v5, 600, 2500);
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

  // Fallback: direct unfragmented CLIP: or RAW: packet (for debug tools like nRF Connect)
  if ((len > 5 && memcmp(data, "CLIP:", 5) == 0) || (len > 4 && memcmp(data, "RAW:", 4) == 0)) {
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
    if (queued) {
      sendTxNotify("ACK:RX:0");
    } else {
      gErrorFlashPending = true;
      sendTxNotify("ERR:BUSY");
    }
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
    Keyboard.releaseAll();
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
  gTxChr.setValue("READY");

  gRxChr.onWrite([](BLECharacteristic c, const BLEConnInfo &conn) {
    (void)conn;
    String val = c.getStringValue();
    handleBlePacket(reinterpret_cast<const uint8_t *>(val.c_str()), val.length());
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

  Serial.println("Clinical-Workstation-HID ready (BLE + USB-OTG HID).");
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
    if (payload.size() >= 5 && memcmp(payload.data(), "CLIP:", 5) == 0) {
      ok = executeClipboardMode(payload.substr(5), cfg);
    } else if (payload.size() >= 4 && memcmp(payload.data(), "RAW:", 4) == 0) {
      ok = executeRawMode(payload.substr(4), cfg);
    } else {
      ok = false;
    }

    Keyboard.releaseAll();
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
