/*
 * Clinical Workstation ESP32-S3-N16R8 v5: 3-in-1 USB Composite Device
 *   1. USB-MSC (Read-Only 64KB FAT12 Virtual U-Disk): Plug into any Win7/10/11 PC and open
 *      the built-in "病历键盘助手.exe" directly from the popped-up drive — zero config, no internet needed.
 *   2. USB-CDC Serial: High-speed UTF-8 bridge to "病历键盘助手.exe" for Mode 1 (PASTE or TYPE,
 *      selected solely in the Clinical Workstation HTML; 100% compatible with Microsoft Pinyin/Sogou/Win11 Notepad).
 *   3. USB-HID Keyboard: Pure raw 8-byte Alt+GBK Keypad fallback for Mode 2 (locked-down PCs banning .exe).
 *
 * RGB LED (GPIO 48):
 *   - Disconnected: gentle red breathing
 *   - On BLE connect: 5s gentle green breathing
 *   - After 5s connected (including while typing/sending): completely OFF
 */

#include <Arduino.h>
#include <BLE.h>
#include <USB.h>
#include <USBCDC.h>
#include <USBMSC.h>
#include <USBHIDKeyboard.h>
#include <mbedtls/base64.h>
#include <math.h>
#include <string>
#include "gbk_table.h"
#include "msc_disk.h"

static constexpr uint8_t RGB_LED_PIN = 48;
static constexpr uint32_t CONNECTED_GREEN_BREATH_MS = 5000;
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
  uint16_t keyMs   = 25;
  uint16_t charMs  = 35;
  uint16_t enterMs = 150;
};

enum JobResult : uint8_t {
  JOB_OK = 0,
  JOB_ABORTED = 1,
  JOB_NO_HELPER = 2,
  JOB_ERR = 3
};

static USBCDC USBSerial;
static USBMSC MSC;
static USBHIDKeyboard Keyboard;
static BLEServer gServer;
static BLECharacteristic gRxChr;
static BLECharacteristic gTxChr;
static SemaphoreHandle_t gMutex = nullptr;

static volatile bool gBleConnected = false;
static volatile uint32_t gConnectedAtMs = 0;
static volatile bool gLedOffApplied = false;
static volatile bool gLedKnown = false;
static volatile bool gNumLockOn = false;
static volatile bool gAbortRequested = false;

static volatile uint32_t gHelperOkId = 0xFFFFFFFFu;
static volatile uint32_t gHelperErrId = 0xFFFFFFFFu;
static String gUsbLineBuf;
static String gUartLineBuf;

static TimingConfig gConfig;

// Fragment reassembly state (guarded by gMutex)
static bool gRxActive = false;
static uint32_t gRxMsgId = 0;
static uint32_t gRxExpectedSeq = 0;
static uint32_t gRxTotalChunks = 0;
static std::string gRxBuffer;

// Pending job (guarded by gMutex)
static bool gHasJob = false;
static uint32_t gJobMsgId = 0;
static std::string gJobPayload;

// ---- Read-Only Virtual USB Flash Drive (USBMSC) Callbacks ----

static int32_t onMscRead(uint32_t lba, uint32_t offset, void *buffer, uint32_t bufsize) {
  uint64_t pos = static_cast<uint64_t>(lba) * MSC_DISK_SECTOR_SIZE + offset;
  uint64_t totalDisk = static_cast<uint64_t>(MSC_DISK_SECTOR_COUNT) * MSC_DISK_SECTOR_SIZE;
  if (pos >= totalDisk || buffer == nullptr || bufsize == 0) return 0;
  if (pos + bufsize > totalDisk) {
    bufsize = static_cast<uint32_t>(totalDisk - pos);
  }
  uint8_t *dst = static_cast<uint8_t *>(buffer);
  if (pos >= MSC_DISK_STORED_BYTES) {
    memset(dst, 0, bufsize);
  } else if (pos + bufsize <= MSC_DISK_STORED_BYTES) {
    memcpy(dst, MSC_DISK_IMAGE + pos, bufsize);
  } else {
    uint32_t first = static_cast<uint32_t>(MSC_DISK_STORED_BYTES - pos);
    memcpy(dst, MSC_DISK_IMAGE + pos, first);
    memset(dst + first, 0, bufsize - first);
  }
  return static_cast<int32_t>(bufsize);
}

static int32_t onMscWrite(uint32_t lba, uint32_t offset, uint8_t *buffer, uint32_t bufsize) {
  (void)lba; (void)offset; (void)buffer; (void)bufsize;
  return 0; // Hardware write-protected virtual U-disk (immune to PC viruses & sudden unplug)
}

static bool onMscStartStop(uint8_t power_condition, bool start, bool load_eject) {
  (void)power_condition; (void)start; (void)load_eject;
  return true;
}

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

// LED behavior:
//   - Disconnected: gentle red breathing
//   - Just connected: 5 seconds gentle green breathing
//   - After 5s connected (including while typing/sending): completely OFF (no steady light, no blinking)
static void updateStatusLed() {
  static uint32_t lastUpdate = 0;
  uint32_t now = millis();

  if (!gBleConnected) {
    gLedOffApplied = false;
    if (now - lastUpdate >= 30) {
      lastUpdate = now;
      float phase = (now % 2400) * (2.0f * 3.1415926f / 2400.0f);
      uint8_t red = static_cast<uint8_t>(2.0f + 14.0f * (1.0f - cosf(phase)));
      setRgb(red, 0, 0);
    }
    return;
  }

  int32_t elapsedSigned = static_cast<int32_t>(now - gConnectedAtMs);
  uint32_t elapsed = (elapsedSigned < 0) ? 0u : static_cast<uint32_t>(elapsedSigned);
  if (elapsed < CONNECTED_GREEN_BREATH_MS) {
    gLedOffApplied = false;
    if (now - lastUpdate >= 30) {
      lastUpdate = now;
      float phase = (elapsed % 1666) * (2.0f * 3.1415926f / 1666.0f);
      uint8_t green = static_cast<uint8_t>(2.0f + 16.0f * (1.0f - cosf(phase)));
      setRgb(0, green, 0);
    }
  } else if (!gLedOffApplied) {
    setRgb(0, 0, 0);
    gLedOffApplied = true;
  }
}

// ---- Mode 1: Host Serial Bridge (USB-CDC + UART0 CH340) ----

static void processHostLine(Stream &port, const String &line) {
  if (line == "PING") {
    port.print("PONG:CLINICAL-HID-V5\n");
    return;
  }
  if (line.startsWith("HELPER_OK:")) {
    gHelperOkId = static_cast<uint32_t>(strtoul(line.c_str() + 10, nullptr, 10));
    return;
  }
  if (line.startsWith("HELPER_ERR:")) {
    gHelperErrId = static_cast<uint32_t>(strtoul(line.c_str() + 11, nullptr, 10));
    return;
  }
}

static void pollOnePort(Stream &port, String &buf) {
  while (port.available() > 0) {
    int c = port.read();
    if (c < 0) break;
    if (c == '\n') {
      buf.trim();
      if (buf.length() > 0) processHostLine(port, buf);
      buf = "";
    } else if (c != '\r') {
      if (buf.length() < 128) buf += static_cast<char>(c);
    }
  }
}

static void pollHostSerial() {
  pollOnePort(USBSerial, gUsbLineBuf);
  pollOnePort(Serial, gUartLineBuf);
}

static bool smartDelay(uint32_t ms) {
  uint32_t start = millis();
  while (millis() - start < ms) {
    if (gAbortRequested) return false;
    pollHostSerial();
    updateStatusLed();
    uint32_t elapsed = millis() - start;
    uint32_t remain = (ms > elapsed) ? (ms - elapsed) : 0;
    delay(remain > 12 ? 12 : remain);
  }
  return !gAbortRequested;
}

static void writeLineToPort(Stream &port, const std::string &line) {
  const uint8_t *ptr = reinterpret_cast<const uint8_t *>(line.data());
  size_t rem = line.size();
  while (rem > 0) {
    size_t chunk = rem > 256 ? 256 : rem;
    port.write(ptr, chunk);
    ptr += chunk;
    rem -= chunk;
    if (rem > 0) delay(1);
  }
}

static JobResult executeHelperBridgeMode(uint32_t msgId, const std::string &utf8, bool unicodeType) {
  if (utf8.empty()) return JOB_OK;
  std::string b64 = encodeBase64(reinterpret_cast<const uint8_t *>(utf8.data()), utf8.size());
  if (b64.empty()) return JOB_ERR;

  std::string line = unicodeType ? "TYPE:" : "PASTE:";
  line += std::to_string(msgId);
  line += ":";
  line += b64;
  line += "\n";

  gHelperOkId = 0xFFFFFFFFu;
  gHelperErrId = 0xFFFFFFFFu;

  if (USBSerial) {
    writeLineToPort(USBSerial, line);
    USBSerial.flush();
  }
  writeLineToPort(Serial, line);
  Serial.flush();

  uint32_t waitMs = unicodeType ? (3500u + static_cast<uint32_t>(utf8.size() * 12u)) : 3500u;
  if (waitMs > 30000u) waitMs = 30000u;
  uint32_t start = millis();
  while (millis() - start < waitMs) {
    if (gAbortRequested) return JOB_ABORTED;
    pollHostSerial();
    updateStatusLed();
    if (gHelperOkId == msgId) return JOB_OK;
    if (gHelperErrId == msgId) return JOB_ERR;
    delay(8);
  }
  return JOB_NO_HELPER;
}

// ---- Mode 2: Pure Raw USB HID Alt+GBK Keypad Fallback ----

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

  sendRawReport(HID_MOD_LALT, 0);
  if (!smartDelay(cfg.keyMs)) { releaseAllRaw(); return false; }

  for (int i = count - 1; i >= 0; --i) {
    uint8_t kpHid = KP_HID[digits[i]];
    sendRawReport(HID_MOD_LALT, kpHid);
    if (!smartDelay(cfg.keyMs)) { releaseAllRaw(); return false; }
    sendRawReport(HID_MOD_LALT, 0);
    if (!smartDelay(cfg.keyMs)) { releaseAllRaw(); return false; }
  }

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

static JobResult executeGbkAltNumpadMode(const std::string &utf8, const TimingConfig &cfg) {
  if (!ensureNumLockOn(cfg)) return JOB_ABORTED;
  releaseAllRaw();
  if (!smartDelay(cfg.keyMs)) return JOB_ABORTED;

  size_t i = 0;
  const size_t n = utf8.size();
  while (i < n) {
    if (gAbortRequested) { releaseAllRaw(); return JOB_ABORTED; }

    uint8_t b0 = static_cast<uint8_t>(utf8[i]);
    if (b0 < 0x80u) {
      ++i;
      if (b0 == '\r') continue;
      if (b0 == '\n') {
        if (!tapRawKey(HID_ENTER, cfg.keyMs)) return JOB_ABORTED;
        if (!smartDelay(cfg.enterMs)) return JOB_ABORTED;
        continue;
      }
      if (b0 == '\t') {
        if (!tapRawKey(HID_TAB, cfg.keyMs)) return JOB_ABORTED;
        if (!smartDelay(cfg.charMs)) return JOB_ABORTED;
        continue;
      }
      if (b0 >= 0x20u && b0 <= 0x7Eu) {
        if (!typeAltNumpadDecimal(b0, cfg)) return JOB_ABORTED;
      }
      continue;
    }

    size_t clen = utf8CharLen(b0);
    if (i + clen > n) { ++i; continue; }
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
      uint32_t gbk = lookupUnicodeToGbk(static_cast<uint16_t>(cp));
      if (gbk != 0) {
        if (!typeAltNumpadDecimal(gbk, cfg)) return JOB_ABORTED;
      }
    }
  }

  releaseAllRaw();
  return JOB_OK;
}

// ---- BLE Packet Parser (non-blocking) ----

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
      sendTxNotify("ERR:CFG");
    }
    return;
  }

  if (len >= 6 && data[0] == 'P' && data[1] == ':') {
    const char *p = reinterpret_cast<const char *>(data);
    const char *c1 = static_cast<const char *>(memchr(p + 2, ':', len - 2));
    if (!c1) { sendTxNotify("ERR:PKT"); return; }
    size_t off1 = static_cast<size_t>(c1 - p);
    const char *slash = static_cast<const char *>(memchr(c1 + 1, '/', len - off1 - 1));
    if (!slash) { sendTxNotify("ERR:PKT"); return; }
    size_t offSlash = static_cast<size_t>(slash - p);
    const char *c2 = static_cast<const char *>(memchr(slash + 1, ':', len - offSlash - 1));
    if (!c2) { sendTxNotify("ERR:PKT"); return; }

    uint32_t msgId = static_cast<uint32_t>(strtoul(p + 2, nullptr, 10));
    uint32_t seq   = static_cast<uint32_t>(strtoul(c1 + 1, nullptr, 10));
    uint32_t total = static_cast<uint32_t>(strtoul(slash + 1, nullptr, 10));
    const char *chunkPtr = c2 + 1;
    size_t chunkLen = len - static_cast<size_t>(chunkPtr - p);

    if (total == 0 || seq >= total) { sendTxNotify("ERR:SEQ"); return; }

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
    if (!gRxActive || gRxMsgId != msgId || seq != gRxExpectedSeq || total != gRxTotalChunks ||
        gRxBuffer.size() + chunkLen > MAX_PAYLOAD_BYTES) {
      gRxActive = false;
      gRxBuffer.clear();
      ok = false;
    } else {
      gRxBuffer.append(chunkPtr, chunkLen);
      gRxExpectedSeq = seq + 1;
    }
    xSemaphoreGive(gMutex);

    if (!ok) sendTxNotify("ERR:SEQ");
    return;
  }

  if (len >= 6 && data[0] == 'E' && data[1] == ':') {
    std::string s(reinterpret_cast<const char *>(data + 2), len - 2);
    unsigned long msgId = 0, totalChunks = 0, totalBytes = 0, expectedCrc = 0;
    if (sscanf(s.c_str(), "%lu:%lu:%lu:%lx", &msgId, &totalChunks, &totalBytes, &expectedCrc) != 4) {
      sendTxNotify("ERR:END");
      return;
    }

    bool ok = false, busy = false;
    xSemaphoreTake(gMutex, portMAX_DELAY);
    if (gRxActive && gRxMsgId == msgId && gRxExpectedSeq == totalChunks && gRxBuffer.size() == totalBytes) {
      uint32_t actualCrc = calcCrc32(reinterpret_cast<const uint8_t *>(gRxBuffer.data()), gRxBuffer.size());
      if (actualCrc == static_cast<uint32_t>(expectedCrc)) {
        if (gHasJob) busy = true;
        else {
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

    if (ok) sendTxNotify(String("ACK:RX:") + String(msgId));
    else if (busy) sendTxNotify("ERR:BUSY");
    else sendTxNotify("ERR:CHECKSUM");
    return;
  }

  if ((len > 5 && (memcmp(data, "AUTO:", 5) == 0 || memcmp(data, "TYPE:", 5) == 0)) ||
      (len > 4 && (memcmp(data, "GBK:", 4) == 0 || memcmp(data, "RAW:", 4) == 0))) {
    bool queued = false;
    xSemaphoreTake(gMutex, portMAX_DELAY);
    if (!gHasJob) { gJobMsgId = 0; gJobPayload.assign(reinterpret_cast<const char *>(data), len); gHasJob = true; gAbortRequested = false; queued = true; }
    xSemaphoreGive(gMutex);
    sendTxNotify(queued ? "ACK:RX:0" : "ERR:BUSY");
    return;
  }

  sendTxNotify("ERR:UNKNOWN");
}

// ---- Arduino Setup & Loop ----

void setup() {
  Serial.begin(115200);
  gMutex = xSemaphoreCreateMutex();
  setRgb(10, 0, 0); // Start immediately in red breathing (unconnected)

  // 3-in-1 USB Composite Device: Read-Only U-Disk (MSC) + USB-CDC Serial + USB-HID Keyboard
  USB.PID(0x1003);
  USB.productName("Clinical Workstation HID");
  USB.manufacturerName("ClinicalWorkstation");

  USBSerial.enableReboot(false);
  USBSerial.setRxBufferSize(4096);
  USBSerial.begin();

  MSC.vendorID("Clinical");
  MSC.productID("HID Helper Disk");
  MSC.productRevision("1.0");
  MSC.onStartStop(onMscStartStop);
  MSC.onRead(onMscRead);
  MSC.onWrite(onMscWrite);
  MSC.mediaPresent(true);
  MSC.isWritable(false);
  MSC.begin(MSC_DISK_SECTOR_COUNT, MSC_DISK_SECTOR_SIZE);

  Keyboard.onEvent(ARDUINO_USB_HID_KEYBOARD_LED_EVENT, onKeyboardLedEvent);
  Keyboard.begin();

  USB.begin();

  // BLE Server
  BTStatus st = BLE.begin("Clinical-Workstation-HID");
  if (!st) {
    Serial.printf("BLE.begin failed: %s\n", st.toString());
    return;
  }
  BLE.setMTU(256);

  gServer = BLE.createServer();
  gServer.onConnect([](BLEServer s, const BLEConnInfo &conn) {
    (void)s;
    gConnectedAtMs = millis();
    gLedOffApplied = false;
    gBleConnected = true;
    Serial.printf("BLE connected: %s (MTU %u)\n", conn.getAddress().toString().c_str(), conn.getMTU());
  });
  gServer.onDisconnect([](BLEServer s, const BLEConnInfo &conn, uint8_t reason) {
    (void)s; (void)conn; (void)reason;
    gBleConnected = false;
    gLedOffApplied = false;
    gAbortRequested = true;
    xSemaphoreTake(gMutex, portMAX_DELAY);
    gRxActive = false;
    gRxBuffer.clear();
    xSemaphoreGive(gMutex);
    releaseAllRaw();
    BLE.startAdvertising();
  });

  BLEService svc = gServer.createService(NUS_SERVICE_UUID);
  gRxChr = svc.createCharacteristic(NUS_RX_CHAR_UUID, BLEProperty::Write | BLEProperty::WriteNR, BLEPermission::WriteOpen);
  gTxChr = svc.createCharacteristic(NUS_TX_CHAR_UUID, BLEProperty::Read | BLEProperty::Notify, BLEPermission::ReadOpen);
  gTxChr.setValue("READY:V5");

  gRxChr.onWrite([](BLECharacteristic c, const BLEConnInfo &conn) {
    (void)conn;
    size_t len = 0;
    const uint8_t *raw = c.getValue(&len);
    if (raw && len > 0) handleBlePacket(raw, len);
  });

  if (!gServer.start()) return;
  BLEAdvertising adv = BLE.getAdvertising();
  adv.addServiceUUID(NUS_SERVICE_UUID);
  if (!adv.start()) return;

  Serial.println("Clinical-Workstation-HID v5 ready (3-in-1 MSC+CDC+HID, Red/5s-Green/Off LED).");
}

void loop() {
  pollHostSerial();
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
    JobResult res = JOB_ERR;
    if (payload.size() >= 5 && memcmp(payload.data(), "AUTO:", 5) == 0) {
      res = executeHelperBridgeMode(msgId, payload.substr(5), false);
    } else if (payload.size() >= 5 && memcmp(payload.data(), "TYPE:", 5) == 0) {
      res = executeHelperBridgeMode(msgId, payload.substr(5), true);
    } else if (payload.size() >= 4 && (memcmp(payload.data(), "GBK:", 4) == 0 || memcmp(payload.data(), "RAW:", 4) == 0)) {
      res = executeGbkAltNumpadMode(payload.substr(4), cfg);
    }

    releaseAllRaw();

    if (res == JOB_ABORTED || gAbortRequested) {
      gAbortRequested = false;
      sendTxNotify(String("ABORTED:") + String(msgId));
    } else if (res == JOB_OK) {
      sendTxNotify(String("DONE:") + String(msgId));
    } else if (res == JOB_NO_HELPER) {
      sendTxNotify("ERR:NO_HELPER");
    } else {
      sendTxNotify(String("ERR:EXEC:") + String(msgId));
    }
  }

  delay(8);
}
