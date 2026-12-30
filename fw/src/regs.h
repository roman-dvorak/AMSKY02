// Mapa registrů Modbus AMSKY02, verze 0.2. Popis: fw/MODBUS.md.
// Bez závislosti na Arduinu, aby šla zkoušet i na PC (test/host/test_modbus.cpp).
// Společné registry (0-2, 64, 65, 256-266) a příkazy 0x5A01-0x5A04 jsou stejné
// jako u AMRAIN01.
#pragma once
#include <string.h>
#include "modbus_rtu.h"

static const uint16_t MAP_VERSION = 0x0002, HW_REVISION = 2;  // 2 = AMSKY02B

// ---- Input registry ----
enum {
  I_STATUS = 0, I_FAULTS, I_HEARTBEAT, I_SKY_DELTA, I_SKY_T, I_ENV_T, I_ENV_RH, I_ENV_DEW,
  I_SQM = 8, I_WARNINGS = 10, I_UPTIME = 12, I_ILLUMINANCE = 16, I_LIGHT_RAW = 20,
  I_THERMAL = 32, I_IMAGE_NUMBER = 48, I_IMAGE_AGE, I_COUNT = 50,
  I_PRODUCT = 256, I_MAP = 260, I_FW_RESERVED, I_HW, I_SERIAL, I_BUILD = 267, I_LAST = 268,
  I_IMAGE = 1024
};
static const int LIGHT_RAW_STEP = 4;  // FULL, IR, GAIN, INTEGRATION
static const int THERMAL_STEP = 8;    // CENTER, TL, TR, BL, BR, CHIP, 2x rezerva
static const int IMAGE_PIXELS = 768, IMAGE_SENSORS = 2;
static const int IMAGE_REGS = IMAGE_PIXELS * IMAGE_SENSORS;

enum { ST_CLOUD = 1, ST_CLOSED = 16, ST_NOT_READY = 64, ST_FAULT = 128, ST_SAFE = 256 };
enum { FA_THERMAL1 = 1, FA_THERMAL2 = 2, FA_ENV = 4, FA_STALE = 8 };
enum { WA_LIGHT1 = 1, WA_LIGHT2 = 2, WA_CONFIG = 4, WA_ALERT_OFF = 8, WA_WATCHDOG = 16 };
static const uint16_t NA16 = 0x8000, NAU16 = 0xFFFF;  // údaj není k dispozici

static uint16_t inReg[I_COUNT];
static uint16_t image[IMAGE_REGS];  // zmrazený snímek (příkaz CMD_CAPTURE)
static uint64_t serialNumber = 0;
static uint32_t buildHash = 0;

// Vyhodnocování mraků v hlavní smyčce stojí: stav v registrech už neplatí.
bool regStale();

// ---- Holding registry ----
enum {
  H_ADDRESS = 0, H_BAUD, H_FORMAT,
  H_ALERT_ENABLED = 8, H_ALERT_ON_CLOUD, H_CLOUD_TEMP, H_CLOUD_BELOW, H_CLOUD_HYST, H_REGION_ROWS, H_REGION_COLS,
  H_ALERT_ON_LIGHT = 16, H_LIGHT_LUX, H_LIGHT_ABOVE,
  H_SQM_OFFSET = 24, H_SQM_OFFSET_BASE, H_SQM_MAG_CONST,
  H_LABEL = 32, H_ALLSKY = 48, H_COUNT = 64, H_COMMAND = 64, H_RESULT = 65
};
static const int LABEL_REGS = 16, ALLSKY_REGS = 16;

struct HoldDef { uint8_t addr; const char *name; int32_t min, max, def; };
static const HoldDef HOLD[] = {
  {0, "MODBUS_ADDRESS", 1, 247, 1},
  {1, "BAUD_RATE", 96, 1152, 192},
  {2, "SERIAL_FORMAT", 0, 3, 1},
  {8, "ALERT_ENABLED", 0, 1, 1},
  {9, "ALERT_ON_CLOUD", 0, 1, 1},
  {10, "ALERT_CLOUD_TEMP", -10000, 10000, -1500},
  {11, "ALERT_CLOUD_BELOW", 0, 1, 0},
  {12, "ALERT_CLOUD_HYST", 0, 5000, 100},
  {13, "ALERT_REGION_ROWS", 1, 24, 6},
  {14, "ALERT_REGION_COLS", 1, 32, 8},
  {16, "ALERT_ON_LIGHT", 0, 1, 1},
  {17, "ALERT_LIGHT_LUX", 0, 65535, 100},
  {18, "ALERT_LIGHT_ABOVE", 0, 1, 1},
  {24, "SQM_OFFSET", 0, 65535, 8527},
  {25, "SQM_OFFSET_BASE", 0, 65535, 12600},
  {26, "SQM_MAGNITUDE_CONST", 0, 65535, 1086},
  {48, "ALLSKY_OVERLAP", -18000, 18000, 1800},
  {49, "ALLSKY_NORTH_AZ", 0, 35999, 0},
  {50, "ALLSKY_HALF_X", -18000, 18000, 5450},
  {51, "ALLSKY_HALF_Y", -18000, 18000, 4150},
  {52, "ALLSKY_K_X", -30000, 30000, 850},
  {53, "ALLSKY_K_Y", -30000, 30000, 700},
  {54, "ALLSKY_S1_TILT", -18000, 18000, 0},
  {55, "ALLSKY_S1_CROSS", -18000, 18000, 0},
  {56, "ALLSKY_S1_ROLL", -18000, 18000, 0},
  {57, "ALLSKY_S1_POINT_X", -18000, 18000, 0},
  {58, "ALLSKY_S1_POINT_Y", -18000, 18000, 0},
  {59, "ALLSKY_S2_TILT", -18000, 18000, 0},
  {60, "ALLSKY_S2_CROSS", -18000, 18000, 0},
  {61, "ALLSKY_S2_ROLL", -18000, 18000, 0},
  {62, "ALLSKY_S2_POINT_X", -18000, 18000, 0},
  {63, "ALLSKY_S2_POINT_Y", -18000, 18000, 0},
};

// hold[] je obraz nastavení (config.h, allsky_cal.h, modbus_settings.h). Zápis
// z Modbusu označí registr v holdDirty[], do nastavení ho přenese hlavní smyčka.
static uint16_t hold[H_COUNT];
static bool holdDirty[H_COUNT];

enum { CMD_SAVE = 0x5A01, CMD_APPLY = 0x5A02, CMD_FACTORY = 0x5A04, CMD_CAPTURE = 0x5A10, CMD_ALLSKY_DEFAULTS = 0x5A11 };
static volatile uint16_t cmdPending = 0;  // vykoná hlavní smyčka
static volatile uint16_t cmdResult = 0;   // 0 hotovo, 1 běží, 2 selhalo

static const HoldDef *holdDef(uint16_t addr) {
  for (const HoldDef &d : HOLD)
    if (d.addr == addr) return &d;
  return nullptr;
}

static bool isLabel(uint16_t addr) { return addr >= H_LABEL && addr < H_LABEL + LABEL_REGS; }

static bool holdInRange(uint16_t addr, uint16_t raw) {
  if (isLabel(addr)) {  // tisknutelné ASCII nebo 0, aby název nerozbil řádky na USB
    for (uint8_t c : {(uint8_t)(raw >> 8), (uint8_t)raw})
      if (c && (c < 0x20 || c > 0x7E)) return false;
    return true;
  }
  const HoldDef *d = holdDef(addr);
  if (!d) return false;
  if (addr == H_BAUD) return raw == 96 || raw == 192 || raw == 384 || raw == 576 || raw == 1152;
  int32_t v = d->min < 0 ? (int16_t)raw : raw;
  return v >= d->min && v <= d->max;
}

uint8_t regRead(bool input, uint16_t addr, uint16_t n, uint16_t *out) {
  static const char PRODUCT[] = "AMSKY02B";
  uint32_t end = (uint32_t)addr + n;
  if (input && addr >= I_IMAGE) {
    if (end > (uint32_t)I_IMAGE + IMAGE_REGS) return MB_BAD_ADDRESS;
    memcpy(out, image + (addr - I_IMAGE), n * sizeof(uint16_t));
    return MB_OK;
  }
  if (end > (input ? (uint32_t)I_LAST : (uint32_t)H_RESULT) + 1) return MB_BAD_ADDRESS;
  const bool stale = input && regStale();
  for (uint16_t i = 0; i < n; i++) {
    uint16_t a = addr + i, v = 0;  // rezervované registry se čtou jako 0
    if (!input) v = a < H_COUNT ? hold[a] : a == H_RESULT ? cmdResult : 0;
    else if (a < I_COUNT) {
      v = inReg[a];
      if (stale && a == I_STATUS) v = (v & ST_CLOSED) | ST_FAULT;
      if (stale && a == I_FAULTS) v |= FA_STALE;
    }
    else if (a >= I_PRODUCT && a < I_PRODUCT + 4) v = PRODUCT[2 * (a - I_PRODUCT)] << 8 | PRODUCT[2 * (a - I_PRODUCT) + 1];
    else if (a == I_MAP) v = MAP_VERSION;
    else if (a == I_HW) v = HW_REVISION;
    else if (a >= I_SERIAL && a < I_SERIAL + 4) v = serialNumber >> (48 - 16 * (a - I_SERIAL));
    else if (a >= I_BUILD) v = buildHash >> (16 - 16 * (a - I_BUILD));
    out[i] = v;
  }
  return MB_OK;
}

uint8_t regWrite(uint16_t addr, uint16_t n, const uint16_t *v) {
  if (addr == H_COMMAND && n == 1) {
    if (*v != CMD_SAVE && *v != CMD_APPLY && *v != CMD_FACTORY && *v != CMD_CAPTURE && *v != CMD_ALLSKY_DEFAULTS)
      return MB_BAD_VALUE;
    if (cmdPending) return MB_BUSY;
    cmdResult = 1;
    cmdPending = *v;
    return MB_OK;
  }
  for (uint16_t i = 0; i < n; i++)
    if (!holdDef(addr + i) && !isLabel(addr + i)) return MB_BAD_ADDRESS;
  for (uint16_t i = 0; i < n; i++)
    if (!holdInRange(addr + i, v[i])) return MB_BAD_VALUE;
  if (cmdPending) return MB_BUSY;
  for (uint16_t i = 0; i < n; i++) {  // až po kontrole všech hodnot
    hold[addr + i] = v[i];
    holdDirty[addr + i] = true;
  }
  return MB_OK;
}
