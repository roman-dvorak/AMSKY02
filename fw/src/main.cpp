#include <Arduino.h>
#include <Wire.h>
#include <algorithm>
#include <Adafruit_SHT4x.h>
#include "AMS_TSL2591.h"
#include "PCA9543.h"
#include "MLX90641.h"
#include "MLX90642.h"
#include "version.h"
#include "sqm_utils.h"
#include "amsky01_utils.h"
#include "config.h"
#include "allsky_cal.h"
#include "regs.h"
#include "modbus_settings.h"
#include <hardware/uart.h>
#include <hardware/watchdog.h>
#include <pico/mutex.h>

// RP2040 bootloader reset function
extern "C" {
  void reset_usb_boot(uint32_t usb_activity_gpio_mask, uint32_t disable_interface_mask);
}

// Firmware and hardware version info
#define DEVICE_NAME "AMSKY02B"
#define FW_VERSION BUILD_VERSION

// Pin definitions
#define CPU_STATUS_LED 22   // CPU status LED
#define TRIGGER_OUT_LED 27  // Trigger out LED
#define SDA_PIN 18   // I2C1 SDA
#define SCL_PIN 19   // I2C1 SCL
// RS-485 (THVD1330) na UART1; DE a /RE jsou spojené, log. 1 = vysílá
#define RS485_DE_PIN 23
#define RS485_TX_PIN 24
#define RS485_RX_PIN 25

// Initialize SHT45 sensor
Adafruit_SHT4x sht4 = Adafruit_SHT4x();

// I2C mux PCA9543A - kanál 0 a 1, na každém je optický senzor TSL2591
// a (v příští fázi) MLX90642. Oba TSL2591 mají pevnou adresu 0x29,
// proto musí být vždy vybraný jen jeden kanál při komunikaci.
PCA9543 i2cMux;
#define MUX_CHANNEL_COUNT 2

// AMS TSL2591 light sensors - jeden na každém kanálu muxu
AMS_TSL2591 amsSensor[MUX_CHANNEL_COUNT];
bool tsl_available[MUX_CHANNEL_COUNT] = {false, false};

// MLX90641 thermal sensors - stará HW revize (AMSKY01A), přímo na I2C1
// bez muxu. Na AMSKY02B jsou nahrazeny MLX90642 za mux.
#define ENABLE_MLX90641 0
#if ENABLE_MLX90641
MLX90641 mlxSensor1;  // Address 0x33
MLX90641 mlxSensor2;  // Address 0x35
#endif

// MLX90642 thermal sensors - jeden na každém kanálu muxu, stejná adresa
// 0x66 (default SA) jako TSL2591 sdílí adresu 0x29.
#define ENABLE_MLX90642 1
#if ENABLE_MLX90642
MLX90642 mlxSensor[MUX_CHANNEL_COUNT];
bool mlx_available[MUX_CHANNEL_COUNT] = {false, false};
#endif

// Initialize configuration manager
ConfigManager configManager;
AllSkyCal allskyCal;
ModbusSettings modbusSettings;

// ALERT: mraky nebo chybějící platná data (hodnota <state> v $alert).
// Výstup OUT (TRIGGER_OUT_LED) má obrácenou logiku: sepnutý k GND je jen při
// jasné obloze. Mraky, porucha, start, výpadek napájení i přerušený drát tak
// vypadají stejně. Firmware do sestavení bf120f6 spínal naopak při mracích.
bool alert_state = false;
// Výsledek vyhodnocení mraků. Počítá se i při vypnutém ALERTu (pro Modbus).
bool cloud_state = false;
// Data starší než tohle se pro ALERT nepoužijí (jinak se fail-safe hlásí mraky).
// Toleruje občasné selhání čtení jednoho snímku.
const unsigned long ALERT_DATA_MAX_AGE = 5000; // ms
// Platnost se drží zvlášť: NaN se na tomhle buildu chová nespolehlivě
// (Print vypisuje NAN jako "inf"), proto se na něj ALERT nespoléhá.
bool last_ambient_valid = false;
float last_ambient_temp = 0.0f;         // poslední teplota z SHT4x (°C)
unsigned long last_ambient_time = 0;
#if ENABLE_MLX90642
unsigned long mlx_last_frame_time[MUX_CHANNEL_COUNT] = {0, 0};
bool mlx_has_frame[MUX_CHANNEL_COUNT] = {false, false};
#endif

// CPU LED PWM breathing effect
const unsigned long CPU_BREATHING_PERIOD = 2000; // 2 seconds for full cycle
const float MY_PI = 3.14159265359;

// Variables for sensors
bool sht4_available = false;
unsigned long last_measurement = 0;
const unsigned long MEASUREMENT_INTERVAL = 500; // 500 ms (2 Hz)
unsigned long last_tsl_measurement = 0;
const unsigned long TSL_MEASUREMENT_INTERVAL = 2000; // 2 s

// Režim posílání celé IR mapy po UARTu
bool thrmap_streaming = false;

// Enter UF2 bootloader mode
static void enterUf2Bootloader() {
  Serial.println("# Entering UF2 bootloader mode...");
  Serial.flush();
  delay(100);
  reset_usb_boot(0, 0);  // Reset to UF2 bootloader in ROM
}

// Send structured HELLO message with device identification
// Format: $HELLO,<device_name>,<serial_number>,<fw_version>,<git_hash>,<git_branch>
// Sent once at startup and again on the "hello" command, so a host that
// connects later can still identify the device.
static void sendHello() {
  Serial.print("$HELLO,");
  Serial.print(DEVICE_NAME);
  Serial.print(",");
  Serial.print(getDeviceSerialNumber());
  Serial.print(",");
  Serial.print(FW_VERSION);
  Serial.print(",");
  Serial.print(GIT_HASH);
  Serial.print(",");
  Serial.print(GIT_BRANCH);
  Serial.println();
}

#include "modbus_task.h"

// Vyhodnocení ALERT výstupu (mraky) z oblasti kolem švu obou MLX90642.
//
// Viewery každý snímek otočí o 90° doleva a senzory položí vedle sebe,
// šev (překryv zorných polí) je tedy mezi posledními řádky senzoru na
// kanálu 0 a prvními řádky senzoru na kanálu 1. Oblast = `rows` řádků
// z každého senzoru u švu × `cols` sloupců uprostřed (sloupec snímku je
// po otočení řádek obrazu, u obou senzorů stejný). Výchozích 6 řádků
// odpovídá překryvu ~18° - obě poloviny oblasti vidí stejný kus oblohy.
//
// ΔT = medián teploty oblohy v oblasti − teplota okolí z SHT4x. Bez
// platných dat (MLX nebo SHT4x) se fail-safe hlásí mraky.
//
// Výsledek jde vždy do registrů Modbus; výstup a $alert jen při zapnutém
// ALERTu. Při vypnutém ALERTu je OUT trvale rozepnutý.
//
// Výstup: $alert,<state>,<dT>,<sky_median>,<ambient>,<status>
static void evaluateCloudAlert(unsigned long now)
{
  const char *status = "ok";
  bool sky_ok = false;
  float sky = 0.0f;
  float dT = 0.0f;

#if ENABLE_MLX90642
  bool ambient_ok = last_ambient_valid && (now - last_ambient_time <= ALERT_DATA_MAX_AGE);
  const float *map0 = mlxSensor[0].getTemperatureMap();
  const float *map1 = mlxSensor[1].getTemperatureMap();

  if (!mlx_has_frame[0] || map0 == nullptr || now - mlx_last_frame_time[0] > ALERT_DATA_MAX_AGE) {
    status = "no_mlx0";
  } else if (!mlx_has_frame[1] || map1 == nullptr || now - mlx_last_frame_time[1] > ALERT_DATA_MAX_AGE) {
    status = "no_mlx1";
  } else {
    // Medián oblohy se počítá i bez teploty okolí (kvůli diagnostice)
    const int rows = configManager.getAlertRegionRows();
    const int cols = configManager.getAlertRegionCols();
    const int c0 = (MLX90642_COLS - cols) / 2;
    static float region[2 * MLX90642_PIXEL_COUNT];
    int n = 0;
    for (int r = 0; r < rows; ++r) {
      for (int c = c0; c < c0 + cols; ++c) {
        region[n++] = map0[(MLX90642_ROWS - 1 - r) * MLX90642_COLS + c]; // senzor 0 od posledního řádku
        region[n++] = map1[r * MLX90642_COLS + c];                       // senzor 1 od prvního řádku
      }
    }
    {
      // Medián: odolný proti vadnému pixelu nebo letadlu v oblasti
      float *mid = region + n / 2;
      std::nth_element(region, mid, region + n);
      sky = *mid;
      if (n % 2 == 0) {
        sky = (sky + *std::max_element(region, mid)) / 2.0f;
      }
      sky_ok = true;
    }
    if (!ambient_ok) {
      status = "no_ambient";
    } else {
      dT = sky - last_ambient_temp;
    }
  }
#else
  status = "no_mlx0";
#endif

  const bool data_ok = (strcmp(status, "ok") == 0);
  if (!data_ok) {
    cloud_state = true; // fail-safe: bez dat se hlásí jako mraky
  } else {
    // Hystereze: ALERT se vypne až po návratu o `hyst` za threshold
    const float thr = configManager.getAlertCloudTempThreshold();
    const float hyst = configManager.getAlertCloudHysteresis();
    if (configManager.isAlertCloudBelow()) {
      cloud_state = cloud_state ? (dT < thr + hyst) : (dT < thr);
    } else {
      cloud_state = cloud_state ? (dT > thr - hyst) : (dT > thr);
    }
  }

  const bool alert_on = configManager.isAlertEnabled() && configManager.isAlertOnCloud();
  alert_state = alert_on && cloud_state;
  digitalWrite(TRIGGER_OUT_LED, alert_on && !cloud_state ? HIGH : LOW);
  publishRegisters(now, data_ok, sky_ok, dT, sky);
  if (!alert_on) return;

  Serial.print("$alert,");
  Serial.print(alert_state ? 1 : 0); Serial.print(",");
  // Chybějící hodnoty jako "nan" - shodně s ostatními parsery
  if (data_ok) Serial.print(dT, 2); else Serial.print("nan");
  Serial.print(",");
  if (sky_ok) Serial.print(sky, 2); else Serial.print("nan");
  Serial.print(",");
  if (last_ambient_valid) Serial.print(last_ambient_temp, 2); else Serial.print("nan");
  Serial.print(",");
  Serial.println(status);
}

static void processSerialCommand(const char *cmd)
{
  if (strcmp(cmd, "hello") == 0)
  {
    sendHello();
    allskyCal.print();
  }
  else if (strcmp(cmd, "i2c_scan") == 0 || strcmp(cmd, "i2c_scan_slow") == 0 ||
           strcmp(cmd, "i2c_scan_full") == 0)
  {
    bool slow = (strcmp(cmd, "i2c_scan_slow") == 0);
    // Plný sken: 100 kHz, celý 7bit rozsah včetně rezervovaných adres
    // 0x00-0x07 (0x00 = general call) a 0x78-0x7F - najde i senzor
    // s omylem přeprogramovanou adresou mimo běžný rozsah.
    bool full = (strcmp(cmd, "i2c_scan_full") == 0);
    uint8_t addr_lo = full ? 0x00 : 0x08;
    uint8_t addr_hi = full ? 0x80 : 0x78;
    // PCA9543A podporuje max. 400 kHz - na 1 MHz (FM+) by neodpovídal.
    // Pomalý sken (100 kHz + delay + výpis chybových kódů) pro diagnostiku.
    Wire1.setClock((slow || full) ? 100000 : 400000);

    // ch == -1: kořen sběrnice (mux bez vybraného kanálu)
    for (int ch = -1; ch < MUX_CHANNEL_COUNT; ch++) {
      if (ch < 0) {
        Serial.println("# I2C1 scan (bus root, mux not selected):");
      } else {
        i2cMux.selectChannel(ch);
        if (slow) delay(5);
        Serial.print("# I2C1 scan (mux channel "); Serial.print(ch); Serial.println("):");
      }
      for (uint8_t addr = addr_lo; addr < addr_hi; addr++) {
        rp2040.wdt_reset();  // pomalý sken trvá i přes 8 s
        Wire1.beginTransmission(addr);
        uint8_t err = Wire1.endTransmission();
        if (err == 0) {
          Serial.print("#   found device at 0x");
          if (addr < 0x10) Serial.print("0");
          Serial.print(addr, HEX);
          if (addr == 0x00) Serial.print(" (general call ACK)");
          else if (addr < 0x08 || addr >= 0x78) Serial.print(" (reserved address)");
          Serial.println();
        } else if (slow) {
          Serial.print("#   0x"); if (addr < 0x10) Serial.print("0");
          Serial.print(addr, HEX); Serial.print(" -> err "); Serial.println(err);
        }
        if (slow) delay(20);
      }
    }
    i2cMux.disableAll();
    Wire1.setClock(1000000); // zpět na 1 MHz
    Serial.println("# scan done");
  }
  else if (strcmp(cmd, "i2c_diag") == 0)
  {
    // Diagnostika HW: stav linek SDA/SCL (zaseknutá linka, chybějící
    // pull-up), zpětné čtení registru muxu a přímé čtení z MLX90642/SHT4x
    // (ne jen prázdný zápis jako u skenu).
    Wire1.setClock(100000);
    for (int ch = -1; ch < MUX_CHANNEL_COUNT; ch++) {
      bool sel_ok = (ch < 0) ? i2cMux.disableAll() : i2cMux.selectChannel(ch);
      Serial.print("# i2c_diag ");
      if (ch < 0) Serial.print("root"); else { Serial.print("ch"); Serial.print(ch); }
      Serial.print(": mux_select="); Serial.print(sel_ok ? "ok" : "FAIL");

      // Zpětné čtení control registru PCA9543A (bity 0-1 = kanály, 4-5 = INT)
      uint8_t n = Wire1.requestFrom((uint8_t)0x70, (uint8_t)1);
      Serial.print(" mux_reg=");
      if (n == 1) { Serial.print("0x"); Serial.print(Wire1.read(), HEX); }
      else Serial.print("none");

      // Stav linek: periferii odpojíme, piny čteme jako vstup s interním
      // pull-down (~50k). Vnější pull-up (jednotky kΩ) linku i tak drží
      // v H; L znamená chybějící pull-up nebo zkrat na GND.
      Wire1.end();
      pinMode(SDA_PIN, INPUT_PULLDOWN);
      pinMode(SCL_PIN, INPUT_PULLDOWN);
      delayMicroseconds(200);
      int sda_pd = digitalRead(SDA_PIN), scl_pd = digitalRead(SCL_PIN);
      pinMode(SDA_PIN, INPUT);
      pinMode(SCL_PIN, INPUT);
      Wire1.setSDA(SDA_PIN);
      Wire1.setSCL(SCL_PIN);
      Wire1.begin();
      Wire1.setClock(100000);
      Serial.print(" SDA="); Serial.print(sda_pd ? "H" : "L");
      Serial.print(" SCL="); Serial.print(scl_pd ? "H" : "L");

      // MLX90642: čtení 2 B bez nastavení adresy registru
      n = Wire1.requestFrom((uint8_t)MLX90642_I2C_ADDR_DEFAULT, (uint8_t)2);
      Serial.print(" mlx66_read="); Serial.print(n);
      while (Wire1.available()) Wire1.read();

      // SHT4x: měření s nízkou přesností (0xE0), po 2 ms čtení 6 B
      Wire1.beginTransmission(0x44);
      Wire1.write(0xE0);
      uint8_t err = Wire1.endTransmission();
      delay(3);
      n = Wire1.requestFrom((uint8_t)0x44, (uint8_t)6);
      Serial.print(" sht44_cmd_err="); Serial.print(err);
      Serial.print(" sht44_read="); Serial.print(n);
      while (Wire1.available()) Wire1.read();
      Serial.println();
    }
    i2cMux.disableAll();
    Wire1.setClock(1000000);
    Serial.println("# i2c_diag done");
  }
  else if (strcmp(cmd, "thrmap_on") == 0)
  {
    thrmap_streaming = true;
    Serial.println("# thrmap streaming ON");
  }
  else if (strcmp(cmd, "thrmap_off") == 0)
  {
    thrmap_streaming = false;
    Serial.println("# thrmap streaming OFF");
  }
  else if (strcmp(cmd, "config_show") == 0)
  {
    configManager.printConfig();
  }
  else if (strcmp(cmd, "config_save") == 0)
  {
    modbusSettings.put();
    configManager.save();
  }
  else if (strcmp(cmd, "config_reset") == 0)
  {
    modbusSettings.loadDefaults();
    modbusSettings.put();
    configManager.reset();
  }
  else if (strcmp(cmd, "regs") == 0)
  {
    printHolding();
  }
  else if (strcmp(cmd, "apply") == 0)
  {
    bus_apply = true;
    Serial.println("# Modbus communication settings applied");
  }
  else if (strncmp(cmd, "mb ", 3) == 0)
  {
    modbusOverUsb(cmd + 3);
  }
  else if (strcmp(cmd, "allsky_get") == 0)
  {
    allskyCal.print();
  }
  else if (strcmp(cmd, "allsky_save") == 0)
  {
    allskyCal.save();
    allskyCal.print();
  }
  else if (strcmp(cmd, "allsky_reset") == 0)
  {
    allskyCal.reset();
    allskyCal.print();
  }
  else if (strncmp(cmd, "allsky_set ", 11) == 0)
  {
    char key[24];
    char value[24];
    char *end = nullptr;
    if (sscanf(cmd + 11, "%23s %23s", key, value) == 2) {
      float v = strtof(value, &end);
      if (end != value && *end == '\0' && allskyCal.set(key, v)) {
        allskyCal.print();
      } else {
        Serial.print("# allsky_set: invalid key or value: "); Serial.println(cmd + 11);
      }
    } else {
      Serial.println("# Use: allsky_set <key> <value>");
    }
  }
  else if (strcmp(cmd, "bootloader") == 0)
  {
    enterUf2Bootloader();
  }
  else if (strncmp(cmd, "set ", 4) == 0)
  {
    // Parse "set <param> <value>" commands
    const char* params = cmd + 4;
    char param[32];
    char value[32];
    
    if (sscanf(params, "%31s %31s", param, value) == 2)
    {
      if (strcmp(param, "sqm_offset") == 0) {
        configManager.setSqmOffset(atof(value));
        Serial.print("# Set sqm_offset = "); Serial.println(value);
      }
      else if (strcmp(param, "alert_enabled") == 0) {
        configManager.setAlertEnabled(atoi(value));
        Serial.print("# Set alert_enabled = "); Serial.println(value);
      }
      else if (strcmp(param, "alert_cloud_temp") == 0) {
        configManager.setAlertCloudTempThreshold(atof(value));
        Serial.print("# Set alert_cloud_temp = "); Serial.println(value);
      }
      else if (strcmp(param, "alert_cloud_below") == 0) {
        configManager.setAlertCloudBelow(atoi(value));
        Serial.print("# Set alert_cloud_below = "); Serial.println(value);
      }
      else if (strcmp(param, "alert_cloud_hyst") == 0) {
        configManager.setAlertCloudHysteresis(atof(value));
        Serial.print("# Set alert_cloud_hyst = "); Serial.println(configManager.getAlertCloudHysteresis(), 2);
      }
      else if (strcmp(param, "alert_region_rows") == 0) {
        configManager.setAlertRegionRows(atoi(value));
        Serial.print("# Set alert_region_rows = "); Serial.println(configManager.getAlertRegionRows());
      }
      else if (strcmp(param, "alert_region_cols") == 0) {
        configManager.setAlertRegionCols(atoi(value));
        Serial.print("# Set alert_region_cols = "); Serial.println(configManager.getAlertRegionCols());
      }
      else if (strcmp(param, "alert_light_lux") == 0) {
        configManager.setAlertLightThreshold(atof(value));
        Serial.print("# Set alert_light_lux = "); Serial.println(value);
      }
      else if (strcmp(param, "alert_light_above") == 0) {
        configManager.setAlertLightAbove(atoi(value));
        Serial.print("# Set alert_light_above = "); Serial.println(value);
      }
      else if (strcmp(param, "device_label") == 0) {
        configManager.setDeviceLabel(value);
        Serial.print("# Set device_label = "); Serial.println(value);
      }
      else if (setByRegisterName(param, value)) {
        // vypsáno uvnitř
      }
      else {
        Serial.print("# Unknown parameter: "); Serial.println(param);
      }
    }
    else {
      Serial.println("# Invalid set command format. Use: set <param> <value>");
    }
  }
  else
  {
    Serial.print("# Unknown command: "); Serial.println(cmd);
  }
}

static void handleSerialCommands()
{
  static char buf[260];
  static uint16_t pos = 0;

  while (Serial.available() > 0)
  {
    char c = Serial.read();
    if (c == '\n' || c == '\r')
    {
      if (pos > 0)
      {
        buf[pos] = '\0';
        syncSettings();  // dřívější zápisy z Modbusu mají přednost před příkazem
        processSerialCommand(buf);
        syncSettings();
        pos = 0;
      }
    }
    else if (pos < sizeof(buf) - 1)
    {
      buf[pos++] = c;
    }
  }
}

void setup() {
  configManager.openStorage();

  // OUT je rozepnutý (nehlásí jasno), než proběhne první platné vyhodnocení.
  pinMode(TRIGGER_OUT_LED, OUTPUT);
  digitalWrite(TRIGGER_OUT_LED, LOW);
  watchdog_restart = watchdog_enable_caused_reboot();
  rp2040.wdt_begin(8000);

  // Initialize serial communication
  Serial.begin(115200);
  delay(2000);
  
  // Initialize GPIO pins
  pinMode(CPU_STATUS_LED, OUTPUT);
  digitalWrite(CPU_STATUS_LED, LOW);
  
  // Get device serial number
  String serial_number = getDeviceSerialNumber();
  
  // Print device information
  Serial.print("# ");
  Serial.println(DEVICE_NAME);
  Serial.print("# Serial Number: ");
  Serial.println(serial_number);
  Serial.print("# FW Version: ");
  Serial.println(FW_VERSION);
  Serial.print("# Git Hash: ");
  Serial.println(GIT_HASH);
  Serial.print("# Git Branch: ");
  Serial.println(GIT_BRANCH);
  if (watchdog_restart) Serial.println("# Restarted by watchdog");
  Serial.println("#");
  
  // Send structured HELLO message with device identification
  sendHello();
  
  // Initialize I2C1 with specific pins (GPIO 18=SDA, GPIO 19=SCL)
  Wire1.setSDA(SDA_PIN);
  Wire1.setSCL(SCL_PIN);
  Wire1.begin();
  Wire1.setClock(1000000); // 1 MHz Fast Mode Plus
  delay(100);
  
  // Initialize SHT45 sensor on I2C1
  if (sht4.begin(&Wire1)) {
    sht4_available = true;
    
    // Set precision and heater
    sht4.setPrecision(SHT4X_HIGH_PRECISION);
    sht4.setHeater(SHT4X_NO_HEATER);
    Serial.println("# SHT4x sensor initialized successfully");
  } else {
    sht4_available = false;
    Serial.println("# SHT4x sensor initialization failed");
  }
  
  // Initialize I2C mux PCA9543A (max. 400 kHz dle datasheetu)
  Wire1.setClock(400000);
  if (i2cMux.begin(&Wire1)) {
    Serial.println("# PCA9543A I2C mux initialized successfully");
  } else {
    Serial.println("# PCA9543A I2C mux initialization failed - check wiring/address");
  }

  // Initialize AMS TSL2591 light sensors - jeden na každém kanálu muxu
  for (uint8_t ch = 0; ch < MUX_CHANNEL_COUNT; ch++) {
    rp2040.wdt_reset();
    i2cMux.selectChannel(ch);
    if (amsSensor[ch].begin(&Wire1)) {
      tsl_available[ch] = true;
      Serial.print("# TSL2591 channel "); Serial.print(ch); Serial.println(" initialized successfully");
    } else {
      tsl_available[ch] = false;
      Serial.print("# TSL2591 channel "); Serial.print(ch); Serial.println(" initialization failed");
    }

#if ENABLE_MLX90642
    if (mlxSensor[ch].begin(&Wire1)) {
      mlx_available[ch] = true;
      Serial.print("# MLX90642 channel "); Serial.print(ch); Serial.println(" initialized successfully");
    } else {
      mlx_available[ch] = false;
      Serial.print("# MLX90642 channel "); Serial.print(ch); Serial.println(" initialization failed");
    }
#endif
  }
  i2cMux.disableAll();
  Wire1.setClock(1000000); // zpět na 1 MHz

#if ENABLE_MLX90641
  // Initialize MLX90641 thermal sensors on I2C1
  if (mlxSensor1.begin(&Wire1, 0x33)) {
    // MLX sensor 1 is available
  } else {
    // MLX sensor 1 is not available
  }

  if (mlxSensor2.begin(&Wire1, 0x35)) {
    // MLX sensor 2 is available
  } else {
    // MLX sensor 2 is not available
  }
#endif

  // Initialize configuration manager
  config_was_invalid = !configManager.begin();
  configManager.printConfig();

  // Kalibrace geometrie all-sky (vlastní blok EEPROM)
  allskyCal.begin();
  allskyCal.print();

  modbusBegin();
  rp2040.wdt_reset();
}

void loop() {
  // Zpracuj případné příkazy z UARTu (thrmap_on/thrmap_off)
  feedWatchdog();
  handleSerialCommands();
  modbusTask();

  // Handle CPU status LED PWM breathing effect
  unsigned long current_time = millis();
  float phase = (current_time % CPU_BREATHING_PERIOD) / (float)CPU_BREATHING_PERIOD;
  float sine_wave = sin(phase * 2 * MY_PI);
  
  // Convert sine wave (-1 to 1) to PWM duty cycle (0 to 64) - reduced brightness
  // Use absolute value to make it always positive, then scale to 25% of original brightness
  int pwm_value = (int)(32 + 32 * sine_wave);
  
  analogWrite(CPU_STATUS_LED, pwm_value);
  
  // ALERT výstup - vlastní časovač, nezávislý na tom, které senzory jsou
  // dostupné (bez dat se musí fail-safe sepnout i když žádný MLX není).
  static unsigned long last_alert_eval = 0;
  if (current_time - last_alert_eval >= MEASUREMENT_INTERVAL) {
    evaluateCloudAlert(current_time);
    last_alert_eval = current_time;
  }

// Read sensor data at 2 Hz (500 ms)
  bool any_tsl_available = tsl_available[0] || tsl_available[1];
#if ENABLE_MLX90641
  bool any_mlx_available = mlxSensor1.isAvailable() || mlxSensor2.isAvailable();
#elif ENABLE_MLX90642
  bool any_mlx_available = mlx_available[0] || mlx_available[1];
#else
  bool any_mlx_available = false;
#endif
  if ((sht4_available || any_tsl_available || any_mlx_available) && (current_time - last_measurement >= MEASUREMENT_INTERVAL)) {
    if (sht4_available) {
      sensors_event_t humidity, temp;
      
      if (sht4.getEvent(&humidity, &temp)) {
        // Calculate dew point using Magnus formula
        // Td = (b * alpha) / (a - alpha)
        // where alpha = (a * T) / (b + T) + ln(RH/100)
        // a = 17.27, b = 237.7 for temperatures above 0°C
        float T = temp.temperature;
        float RH = humidity.relative_humidity;
        const float a = 17.27;
        const float b = 237.7;
        float alpha = ((a * T) / (b + T)) + log(RH / 100.0);
        float dew_point = (b * alpha) / (a - alpha);

        last_ambient_temp = T;
        last_ambient_time = current_time;
        last_ambient_valid = true;
        last_humidity = RH;
        last_dew_point = dew_point;

        // Output in CSV format: hygro,<temp>,<humid>,<dew_point>
        Serial.print("$hygro,");
        Serial.print(temp.temperature, 2);
        Serial.print(",");
        Serial.print(humidity.relative_humidity, 2);
        Serial.print(",");
        Serial.print(dew_point, 2);
        Serial.println();
      } else {
        Serial.println("$hygro,-999,-999,-999");
      }
    }
    
    if (any_tsl_available && (current_time - last_tsl_measurement >= TSL_MEASUREMENT_INTERVAL)) {
      Wire1.setClock(400000); // TSL2591 max. 400 kHz
      bool settings_adjusted = false;

      for (uint8_t ch = 0; ch < MUX_CHANNEL_COUNT; ch++) {
        if (!tsl_available[ch] || !amsSensor[ch].isAvailable()) continue;

        i2cMux.selectChannel(ch);

        uint32_t ulux;
        uint16_t full_raw, ir_raw;
        const char* gain_str;
        const char* integration_time_str;

        if (amsSensor[ch].readLightData(ulux, full_raw, ir_raw, gain_str, integration_time_str)) {
          // Calculate SQM using new TSL2591 algorithm from raw sensor data
          float gain_value = amsSensor[ch].getGainValueCurrent();
          float integration_ms = amsSensor[ch].getIntegrationTimeMsCurrent();

          SQMResult sqm_result = calculate_sqm_from_raw(
              ir_raw,
              full_raw,
              gain_value,
              integration_ms,
              1,
              configManager.getSqmOffsetBase(),
              configManager.getSqmMagnitudeConst(),
              0.0
          );

          double sqm_value;
          if (sqm_result.valid) {
              sqm_value = (double)sqm_result.mpsas;
          } else {
              double lux_double = (double)ulux / 1000000.0;
              sqm_value = convert_lux_to_sqm(lux_double);
          }

          last_light[ch] = {current_time, ulux, full_raw, ir_raw, (uint16_t)gain_value,
                            (uint16_t)integration_ms, (float)sqm_value, true};

          Serial.print("$light,");
          Serial.print(ch);          // Kanál muxu (0 nebo 1)
          Serial.print(",");
          Serial.print(ulux);  // Lux value in microlux value with 2 decimal places
          Serial.print(",");
          Serial.print(full_raw);    // Raw full spectrum value
          Serial.print(",");
          Serial.print(ir_raw);      // Raw IR value
          Serial.print(",");
          Serial.print(gain_str); // Current gain setting
          Serial.print(",");
          Serial.print(integration_time_str); // Current integration time setting
          Serial.print(",");
          Serial.print(sqm_value, 2); // SQM value in mag/arcsec2 with 2 decimal places
          Serial.println();
        } else {
          // Settings were adjusted, skip this measurement for this channel
          settings_adjusted = true;
        }
      }

      i2cMux.disableAll();
      Wire1.setClock(1000000); // zpět na 1 MHz
      last_tsl_measurement = current_time;

      if (settings_adjusted) {
        last_measurement = current_time;
        return;
      }
    }

#if ENABLE_MLX90642
    // MLX90642 - jeden na každém kanálu muxu (FM+, až 1 MHz dle datasheetu)
    for (uint8_t ch = 0; ch < MUX_CHANNEL_COUNT; ch++) {
      if (!mlx_available[ch] || !mlxSensor[ch].isAvailable()) continue;

      i2cMux.selectChannel(ch);

      float vdd, ta, center;
      float corners[4];

      if (mlxSensor[ch].readThermalData(vdd, ta, corners, center)) {
        uint8_t msg_ch = ch + 1; // zachování číslování zpráv 1/2 jako u staré HW revize
        mlx_has_frame[ch] = true;
        mlx_last_frame_time[ch] = current_time;
        last_thermal[ch] = {center, {corners[0], corners[1], corners[2], corners[3]}, ta};

        Serial.print("$cloud_meta,"); Serial.print(msg_ch); Serial.print(",");
        Serial.print(vdd, 3);
        Serial.print(",");
        Serial.print(ta, 3);
        Serial.println();

        Serial.print("$cloud,"); Serial.print(msg_ch); Serial.print(",");
        Serial.print(corners[0], 2); Serial.print(","); // TL
        Serial.print(corners[1], 2); Serial.print(","); // TR
        Serial.print(corners[2], 2); Serial.print(","); // BL
        Serial.print(corners[3], 2); Serial.print(","); // BR
        Serial.print(center, 2);                         // CTR
        Serial.println();

        if (thrmap_streaming) {
          const float *map = mlxSensor[ch].getTemperatureMap();
          if (map != nullptr) {
            Serial.print("$thrmap,"); Serial.print(msg_ch);
            for (int i = 0; i < MLX90642_PIXEL_COUNT; ++i) {
              Serial.print(",");
              Serial.print(map[i], 2);
            }
            Serial.println();
          }
        }
      }
    }
    i2cMux.disableAll();
#endif

#if ENABLE_MLX90641
    // Čtení prvního MLX senzoru (0x33)
    if (mlxSensor1.isAvailable()) {
      float vdd, ta, center;
      float corners[4];
      
      if (mlxSensor1.readThermalData(vdd, ta, corners, center)) {
        // Output parameters
        Serial.print("$cloud_meta,1,");
        Serial.print(vdd, 3);
        Serial.print(",");
        Serial.print(ta, 3);
        Serial.println();
        
        // Output corner and center data
        Serial.print("$cloud,1,");
        Serial.print(corners[0], 2); Serial.print(","); // TL
        Serial.print(corners[1], 2); Serial.print(","); // TR
        Serial.print(corners[2], 2); Serial.print(","); // BL
        Serial.print(corners[3], 2); Serial.print(","); // BR
        Serial.print(center, 2);                         // CTR
        Serial.println();

        // Volné: celá teplotní mapa (16x12 = 192 hodnot) v °C
        if (thrmap_streaming) {
          const float *map = mlxSensor1.getTemperatureMap();
          if (map != nullptr) {
            Serial.print("$thrmap,1");
            for (int i = 0; i < MLX90641_PIXEL_COUNT; ++i) {
              Serial.print(",");
              Serial.print(map[i], 2);
            }
            Serial.println();
          }
        }
      }
    }
    
    // Čtení druhého MLX senzoru (0x35)
    if (mlxSensor2.isAvailable()) {
      float vdd, ta, center;
      float corners[4];
      
      if (mlxSensor2.readThermalData(vdd, ta, corners, center)) {
        // Output parameters
        Serial.print("$cloud_meta,2,");
        Serial.print(vdd, 3);
        Serial.print(",");
        Serial.print(ta, 3);
        Serial.println();
        
        // Output corner and center data
        Serial.print("$cloud,2,");
        Serial.print(corners[0], 2); Serial.print(","); // TL
        Serial.print(corners[1], 2); Serial.print(","); // TR
        Serial.print(corners[2], 2); Serial.print(","); // BL
        Serial.print(corners[3], 2); Serial.print(","); // BR
        Serial.print(center, 2);                         // CTR
        Serial.println();

        // Volné: celá teplotní mapa (16x12 = 192 hodnot) v °C
        if (thrmap_streaming) {
          const float *map = mlxSensor2.getTemperatureMap();
          if (map != nullptr) {
            Serial.print("$thrmap,2");
            for (int i = 0; i < MLX90641_PIXEL_COUNT; ++i) {
              Serial.print(",");
              Serial.print(map[i], 2);
            }
            Serial.println();
          }
        }
      }
    }
#endif

    last_measurement = current_time;
  }

  delay(10); // Small delay to prevent busy waiting
}

