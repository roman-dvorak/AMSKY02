#ifndef MODBUS_TASK_H
#define MODBUS_TASK_H

// Modbus RTU na RS-485: propojení mapy registrů (regs.h) s měřením a nastavením.
// Vkládá se jen do main.cpp, používá jeho globální proměnné.
//
// Sběrnici obsluhuje druhé jádro, takže odpovídá i během měření. Pracuje jen
// s registry (inReg, hold, image) pod reg_mutex. Nastavení, EEPROM, I2C a USB
// patří hlavní smyčce, ta mezi nimi a registry kopíruje v syncSettings()
// a publishRegisters().

auto_init_mutex(reg_mutex);
struct RegLock {
  RegLock() { mutex_enter_blocking(&reg_mutex); }
  ~RegLock() { mutex_exit(&reg_mutex); }
};

static volatile bool bus_ready = false, bus_apply = false;
static volatile uint32_t published_at = 0;
static volatile uint8_t bus_address = 1;  // platná adresa, mění se až příkazem CMD_APPLY
static bool config_was_invalid = false, watchdog_restart = false;
static volatile uint32_t bus_alive = 0;  // roste, dokud druhé jádro běží

// Poslední měření pro registry
static float last_humidity = 0.0f, last_dew_point = 0.0f;
struct LightReading { unsigned long time; uint32_t ulux; uint16_t full, ir, gain, integration; float sqm; bool valid; };
static LightReading last_light[MUX_CHANNEL_COUNT] = {};
struct ThermalReading { float center, corners[4], chip; };
static ThermalReading last_thermal[MUX_CHANNEL_COUNT] = {};
static unsigned long image_time = 0;
static uint16_t image_number = 0;
const unsigned long LIGHT_DATA_MAX_AGE = 15000; // ms, při ladění citlivosti se měření vynechává

bool regStale() { return millis() - published_at > ALERT_DATA_MAX_AGE; }

static uint16_t toI16(float v, float scale) {
  return (uint16_t)(int16_t)constrain(lroundf(v * scale), -32767L, 32767L);
}

// ---- Nastavení ----

static const float ALLSKY_ANGLE_SCALE = 100.0f, ALLSKY_K_SCALE = 10000.0f;
static float allskyScale(int i) { return (i == 4 || i == 5) ? ALLSKY_K_SCALE : ALLSKY_ANGLE_SCALE; }

// Hodnota registru podle současného nastavení, oříznutá na rozsah registru
static uint16_t settingToReg(uint16_t addr) {
  float v = 0;
  if (addr <= H_FORMAT) return modbusSettings.value[addr];
  if (isLabel(addr)) {
    const char *s = configManager.getDeviceLabel() + 2 * (addr - H_LABEL);
    return (uint8_t)s[0] << 8 | (uint8_t)s[1];
  }
  if (addr >= H_ALLSKY) {
    int i = addr - H_ALLSKY;
    v = allskyCal.get(AllSkyCal::regKey(i));
    if (addr == H_ALLSKY + 1) {  // azimut 0-360°
      v = fmodf(v, 360.0f);
      if (v < 0) v += 360.0f;
      return lroundf(v * ALLSKY_ANGLE_SCALE) % 36000;
    }
    v *= allskyScale(i);
  } else switch (addr) {
    case H_ALERT_ENABLED: v = configManager.isAlertEnabled(); break;
    case H_ALERT_ON_CLOUD: v = configManager.isAlertOnCloud(); break;
    case H_CLOUD_TEMP: v = configManager.getAlertCloudTempThreshold() * 100; break;
    case H_CLOUD_BELOW: v = configManager.isAlertCloudBelow(); break;
    case H_CLOUD_HYST: v = configManager.getAlertCloudHysteresis() * 100; break;
    case H_REGION_ROWS: v = configManager.getAlertRegionRows(); break;
    case H_REGION_COLS: v = configManager.getAlertRegionCols(); break;
    case H_ALERT_ON_LIGHT: v = configManager.isAlertOnLight(); break;
    case H_LIGHT_LUX: v = configManager.getAlertLightThreshold() * 10; break;
    case H_LIGHT_ABOVE: v = configManager.isAlertLightAbove(); break;
    case H_SQM_OFFSET: v = configManager.getSqmOffset() * 1000; break;
    case H_SQM_OFFSET_BASE: v = configManager.getSqmOffsetBase() * 1000; break;
    case H_SQM_MAG_CONST: v = configManager.getSqmMagnitudeConst() * 1000; break;
  }
  const HoldDef *d = holdDef(addr);
  return (uint16_t)constrain(lroundf(v), (long)d->min, (long)d->max);
}

static void regToSetting(uint16_t addr, uint16_t raw) {
  const float s = (int16_t)raw;
  if (addr <= H_FORMAT) modbusSettings.value[addr] = raw;
  else if (addr >= H_ALLSKY)
    allskyCal.set(AllSkyCal::regKey(addr - H_ALLSKY),
                  (addr == H_ALLSKY + 1 ? (float)raw : s) / allskyScale(addr - H_ALLSKY));
  else switch (addr) {
    case H_ALERT_ENABLED: configManager.setAlertEnabled(raw); break;
    case H_ALERT_ON_CLOUD: configManager.setAlertOnCloud(raw); break;
    case H_CLOUD_TEMP: configManager.setAlertCloudTempThreshold(s / 100); break;
    case H_CLOUD_BELOW: configManager.setAlertCloudBelow(raw); break;
    case H_CLOUD_HYST: configManager.setAlertCloudHysteresis(raw / 100.0f); break;
    case H_REGION_ROWS: configManager.setAlertRegionRows(raw); break;
    case H_REGION_COLS: configManager.setAlertRegionCols(raw); break;
    case H_ALERT_ON_LIGHT: configManager.setAlertOnLight(raw); break;
    case H_LIGHT_LUX: configManager.setAlertLightThreshold(raw / 10.0f); break;
    case H_LIGHT_ABOVE: configManager.setAlertLightAbove(raw); break;
    case H_SQM_OFFSET: configManager.setSqmOffset(raw / 1000.0f); break;
    case H_SQM_OFFSET_BASE: configManager.setSqmOffsetBase(raw / 1000.0f); break;
    case H_SQM_MAG_CONST: configManager.setSqmMagnitudeConst(raw / 1000.0f); break;
  }
}

// Zápisy z Modbusu do nastavení a nastavení zpět do registrů. Registr, jehož
// hodnota se zápisem nezměnila, nechá v nastavení přesné desetinné číslo.
static void syncSettings() {
  RegLock lock;
  bool label = false;
  for (uint16_t a = 0; a < H_COUNT; a++) {
    if (!holdDirty[a]) continue;
    holdDirty[a] = false;
    if (isLabel(a)) label = true;
    else if (hold[a] != settingToReg(a)) regToSetting(a, hold[a]);
  }
  if (label) {
    char s[2 * LABEL_REGS + 1] = {0};
    for (int i = 0; i < LABEL_REGS; i++) {
      s[2 * i] = hold[H_LABEL + i] >> 8;
      s[2 * i + 1] = hold[H_LABEL + i] & 0xFF;
    }
    configManager.setDeviceLabel(s);
  }
  for (uint16_t a = 0; a < H_COUNT; a++)
    if (isLabel(a) || holdDef(a)) hold[a] = settingToReg(a);
}

// "set <NÁZEV_REGISTRU> <hodnota>" přes USB, hodnota v jednotkách registru
static bool setByRegisterName(const char *name, const char *value) {
  for (const HoldDef &d : HOLD) {
    if (strcmp(name, d.name) != 0) continue;
    char *end;
    long v = strtol(value, &end, 10);
    uint8_t err = MB_BAD_VALUE;
    if (end != value && *end == '\0' && v >= d.min && v <= d.max) {
      uint16_t raw = (uint16_t)v;
      RegLock lock;
      err = regWrite(d.addr, 1, &raw);
    }
    Serial.print(err ? "# Invalid value for " : "# Set ");
    Serial.print(name);
    Serial.print(err ? ": " : " = ");
    Serial.println(value);
    return true;
  }
  return false;
}

static void printHolding() {
  for (const HoldDef &d : HOLD) {
    Serial.print("# reg "); Serial.print(d.addr);
    Serial.print(" "); Serial.print(d.name);
    Serial.print(" = "); Serial.print(d.min < 0 ? (long)(int16_t)hold[d.addr] : (long)hold[d.addr]);
    Serial.print(" ("); Serial.print((long)d.min);
    Serial.print(".."); Serial.print((long)d.max);
    Serial.println(")");
  }
}

// ---- Měření ----

// Volá se po každém vyhodnocení mraků (2 Hz)
static void publishRegisters(unsigned long now, bool data_ok, bool sky_ok, float dT, float sky) {
  uint16_t r[I_COUNT] = {0};
  auto put32 = [&](int a, uint32_t v) { r[a] = v >> 16; r[a + 1] = v & 0xFFFF; };
  static uint16_t heartbeat = 0;

  const bool env = last_ambient_valid && now - last_ambient_time <= ALERT_DATA_MAX_AGE;
  if (!env) r[I_FAULTS] |= FA_ENV;
  if (config_was_invalid) r[I_WARNINGS] |= WA_CONFIG;
  if (!configManager.isAlertEnabled() || !configManager.isAlertOnCloud()) r[I_WARNINGS] |= WA_ALERT_OFF;

  if (watchdog_restart) r[I_WARNINGS] |= WA_WATCHDOG;

  for (int ch = 0; ch < MUX_CHANNEL_COUNT; ch++) {
    const ThermalReading &t = last_thermal[ch];
    const bool ok = mlx_has_frame[ch] && now - mlx_last_frame_time[ch] <= ALERT_DATA_MAX_AGE;
    if (!ok) r[I_FAULTS] |= FA_THERMAL1 << ch;
    uint16_t *q = r + I_THERMAL + THERMAL_STEP * ch;
    q[0] = ok ? toI16(t.center, 100) : NA16;
    for (int i = 0; i < 4; i++) q[1 + i] = ok ? toI16(t.corners[i], 100) : NA16;
    q[5] = ok ? toI16(t.chip, 100) : NA16;

    const LightReading &l = last_light[ch];
    const bool lok = l.valid && now - l.time <= LIGHT_DATA_MAX_AGE;
    if (!lok) r[I_WARNINGS] |= WA_LIGHT1 << ch;
    r[I_SQM + ch] = lok ? toI16(l.sqm, 100) : NA16;
    put32(I_ILLUMINANCE + 2 * ch, lok ? min(l.ulux, (uint32_t)0xFFFFFFFE) : 0xFFFFFFFF);
    uint16_t *w = r + I_LIGHT_RAW + LIGHT_RAW_STEP * ch;
    if (lok) { w[0] = l.full; w[1] = l.ir; w[2] = l.gain; w[3] = l.integration; }
  }

  r[I_STATUS] = (digitalRead(TRIGGER_OUT_LED) ? ST_CLOSED : 0) | (r[I_FAULTS] ? ST_FAULT : 0);
  if (data_ok) r[I_STATUS] |= cloud_state ? ST_CLOUD : ST_SAFE;
  r[I_HEARTBEAT] = ++heartbeat;
  r[I_SKY_DELTA] = data_ok ? toI16(dT, 100) : NA16;
  r[I_SKY_T] = sky_ok ? toI16(sky, 100) : NA16;
  r[I_ENV_T] = env ? toI16(last_ambient_temp, 100) : NA16;
  r[I_ENV_RH] = env ? (uint16_t)constrain(lroundf(last_humidity * 100), 0L, 10000L) : NAU16;
  r[I_ENV_DEW] = env ? toI16(last_dew_point, 100) : NA16;
  put32(I_UPTIME, (uint32_t)(time_us_64() / 1000000));
  r[I_IMAGE_NUMBER] = image_number;
  r[I_IMAGE_AGE] = image_number ? min((millis() - image_time) / 1000, 65534UL) : NAU16;

  RegLock lock;
  memcpy(inReg, r, sizeof(inReg));
  published_at = millis();
}

// Zmrazí poslední snímek obou čidel. Pixely čidla bez čerstvých dat = NA16.
static bool captureImage() {
  static uint16_t next[IMAGE_REGS];
  const unsigned long now = millis();
  bool any = false;
  for (int ch = 0; ch < IMAGE_SENSORS; ch++) {
    const float *map = mlxSensor[ch].getTemperatureMap();
    const bool ok = map && mlx_has_frame[ch] && now - mlx_last_frame_time[ch] <= ALERT_DATA_MAX_AGE;
    any |= ok;
    for (int i = 0; i < IMAGE_PIXELS; i++) next[ch * IMAGE_PIXELS + i] = ok ? toI16(map[i], 100) : NA16;
  }
  if (!any) return false;
  RegLock lock;
  memcpy(image, next, sizeof(image));
  image_time = now;
  if (++image_number == 0) image_number = 1;  // 0 = ještě žádný snímek
  inReg[I_IMAGE_NUMBER] = image_number;
  inReg[I_IMAGE_AGE] = 0;
  return true;
}

// ---- Příkazy z registru COMMAND a hlavní smyčka ----

static void modbusBegin() {
  modbusSettings.begin();
  pico_unique_board_id_t uid;
  pico_get_unique_board_id(&uid);
  for (uint8_t b : uid.id) serialNumber = serialNumber << 8 | b;
  buildHash = strtoul(GIT_HASH, nullptr, 16);
  inReg[I_STATUS] = ST_NOT_READY;  // do prvního vyhodnocení
  published_at = millis();
  syncSettings();
  bus_ready = true;
}

static void modbusTask() {
  syncSettings();
  const uint16_t c = cmdPending;
  if (!c) return;
  bool ok = true;
  switch (c) {
    case CMD_SAVE:
      modbusSettings.put();
      ok = configManager.save();
      if (allskyCal.isModified()) ok = allskyCal.save() && ok;
      break;
    case CMD_APPLY: bus_apply = true; break;  // odpověď ještě odejde starou rychlostí
    case CMD_FACTORY:
      configManager.resetInRam();
      modbusSettings.loadDefaults();
      break;
    case CMD_ALLSKY_DEFAULTS: allskyCal.reset(); break;
    case CMD_CAPTURE: ok = captureImage(); break;
  }
  syncSettings();
  RegLock lock;
  cmdResult = ok ? 0 : 2;
  cmdPending = 0;
}

// Watchdog krmí jen hlavní smyčka, a jen když mezitím běželo i druhé jádro.
// Zaseknutí kteréhokoli z nich tak vede k restartu.
static void feedWatchdog() {
  static uint32_t seen = 0;
  if (bus_alive == seen) return;
  seen = bus_alive;
  rp2040.wdt_reset();
}

// "mb <hex bez CRC>": rámec přes USB, zpracovaný stejně jako ze sběrnice
static void modbusOverUsb(const char *p) {
  static uint8_t q[256], r[256];
  size_t n = 0, m;
  unsigned b;
  for (int k; n < sizeof(q) - 2 && sscanf(p, " %2x%n", &b, &k) == 1; p += k) q[n++] = b;
  if (n < 2) { Serial.println("# Use: mb <hex without CRC>"); return; }
  n = mbFinish(q, n);
  {
    RegLock lock;
    m = mbHandle(q, n, bus_address, r);
  }
  Serial.print("# mb");
  if (!m) Serial.print(" no reply");
  for (size_t i = 0; i < m; i++) {
    Serial.print(r[i] < 0x10 ? " 0" : " ");
    Serial.print(r[i], HEX);
  }
  Serial.println();
}

// ---- Druhé jádro: RS-485 ----

static void busStart(uint8_t &self, uint32_t &gap_us) {
  uint16_t baud, fmt;
  {
    RegLock lock;
    self = bus_address = hold[H_ADDRESS];
    baud = hold[H_BAUD];
    fmt = hold[H_FORMAT];
  }
  uart_init(uart1, baud * 100UL);
  uart_set_format(uart1, 8, fmt == 3 ? 2 : 1, fmt == 1 ? UART_PARITY_EVEN : fmt == 2 ? UART_PARITY_ODD : UART_PARITY_NONE);
  gap_us = baud <= 192 ? 3.5f * 11 * 10000 / baud : 1750;  // 3,5 znaku
}

void setup1() {
  gpio_init(RS485_DE_PIN);
  gpio_put(RS485_DE_PIN, 0);
  gpio_set_dir(RS485_DE_PIN, GPIO_OUT);
  while (!bus_ready) delay(1);  // až bude načtené nastavení
  gpio_set_function(RS485_TX_PIN, GPIO_FUNC_UART);
  gpio_set_function(RS485_RX_PIN, GPIO_FUNC_UART);
  gpio_pull_up(RS485_RX_PIN);  // při vysílání je výstup přijímače odpojený
}

void loop1() {
  static uint8_t self = 0, q[256], r[256];
  static uint32_t gap_us = 0, last = 0;
  static size_t n = 0;
  static bool bad = false;
  bus_alive = bus_alive + 1;
  if (!self || bus_apply) {
    bus_apply = false;
    busStart(self, gap_us);
    n = 0;
    bad = false;
  }
  while (uart_is_readable(uart1)) {
    uint32_t d = uart_get_hw(uart1)->dr;
    if (d & 0xF00 || n >= sizeof(q)) bad = true;  // parita, rámec, přetečení
    else q[n++] = d & 0xFF;
    last = time_us_32();
  }
  if ((!n && !bad) || time_us_32() - last < gap_us) {
    sleep_us(100);  // jádro spí, aby zbytečně nehřálo SHT4x; FIFO vystačí na 2,7 ms
    return;
  }
  size_t m = 0;
  if (!bad) {
    RegLock lock;
    m = mbHandle(q, n, self, r);
  }
  n = 0;
  bad = false;
  if (!m) return;
  gpio_put(RS485_DE_PIN, 1);
  delayMicroseconds(10);
  uart_write_blocking(uart1, r, m);
  uart_tx_wait_blocking(uart1);
  gpio_put(RS485_DE_PIN, 0);
  while (uart_is_readable(uart1)) (void)uart_get_hw(uart1)->dr;
}

#endif // MODBUS_TASK_H
