#ifndef CONFIG_H
#define CONFIG_H

#include <Arduino.h>
#include <EEPROM.h>

// EEPROM size allocation
// 0-255: DeviceConfig, 256-: kalibrace all-sky (allsky_cal.h)
#define EEPROM_SIZE 512

// Configuration structure version - increment when changing structure
#define CONFIG_VERSION 2
#define CONFIG_MAGIC 0xA5CA  // Magic number to verify valid config

// Configuration structure stored in EEPROM
struct DeviceConfig {
    uint16_t magic;           // Magic number for validation
    uint8_t version;          // Config structure version
    
    // SQM calibration parameters
    float sqm_offset;         // Offset for SQM calculation (default: 8.5265)
    // Note: sqm_multiplier is always -2.5 (Pogson's ratio) and not configurable
    float sqm_dark_cap;       // Maximum SQM value for dark sky (default: 23.0)
    
    float sqm_offset_base;    // Base offset for TSL2591 algorithm (default: 12.6)
    float sqm_magnitude_const; // Magnitude constant for TSL2591 ln() conversion (default: 1.086)
    // Cloud sensor parameters
    float cloud_threshold;    // Temperature difference threshold for cloud detection (°C)
    
    // Alert/trigger output configuration
    bool alert_enabled;       // Enable/disable alert output
    bool alert_on_cloud;      // Trigger alert on cloud detection
    // Mraky se vyhodnocují z ΔT = medián oblohy v oblasti kolem švu obou
    // MLX90642 − teplota okolí (SHT4x). Mraky jsou teplejší než jasná obloha.
    float alert_cloud_temp_threshold;  // ΔT threshold (°C)
    bool alert_cloud_below;   // true = alert when ΔT < threshold, false = alert when ΔT > threshold
    float alert_cloud_hysteresis;      // °C, ALERT se vypne až po návratu o tuto hodnotu
    uint8_t alert_region_rows;         // řádků z každého senzoru u švu (oblast = 2× tolik)
    uint8_t alert_region_cols;         // sloupců uprostřed švu
    bool alert_on_light;      // Trigger alert on high light (dawn/lights)
    float alert_light_threshold;  // Light threshold in lux for alert
    bool alert_light_above;   // true = alert when lux > threshold, false = alert when lux < threshold
    
    // Measurement intervals (milliseconds)
    uint16_t measurement_interval;  // Default: 2000 ms
    
    // Device identification (optional user-configurable label)
    char device_label[32];    // Custom device label/location
    
    uint16_t checksum;        // Simple checksum for data integrity
};

static_assert(sizeof(DeviceConfig) <= 256, "DeviceConfig nesmí přesáhnout blok kalibrace all-sky na adrese 256");

class ConfigManager {
private:
    DeviceConfig config;
    
    // Calculate simple checksum
    uint16_t calculateChecksum() {
        uint16_t sum = 0;
        uint8_t* data = (uint8_t*)&config;
        // Vše před polem checksum. Ne sizeof - 2: struktura má za ním ještě
        // výplň, součet by zahrnul sám sebe a po načtení by nikdy nesouhlasil.
        for (size_t i = 0; i < offsetof(DeviceConfig, checksum); i++) {
            sum += data[i];
        }
        return sum;
    }
    
    // Load default configuration
    void loadDefaults() {
        config.magic = CONFIG_MAGIC;
        config.version = CONFIG_VERSION;
        
        // SQM defaults
        config.sqm_offset = 8.5265;  // Calculated for 10° FOV: 12.58 + 2.5*log10(Omega)
        config.sqm_dark_cap = 23.0;
        
        config.sqm_offset_base = 12.6;   // Base offset constant for TSL2591 algorithm
        config.sqm_magnitude_const = 1.086; // Magnitude constant (ln conversion and error estimation)
        // Cloud sensor defaults
        config.cloud_threshold = 5.0;  // 5°C difference
        
        // Alert defaults
        config.alert_enabled = true;
        config.alert_on_cloud = true;
        // Jasná obloha bývá o 20-30 °C chladnější než okolí, mraky jen o pár °C.
        config.alert_cloud_temp_threshold = -15.0;  // ΔT threshold (°C)
        config.alert_cloud_below = false;  // Alert when ΔT > threshold (warmer = clouds)
        config.alert_cloud_hysteresis = 1.0;
        // Překryv zorných polí obou senzorů je asi 18°. MLX90642BCA má přes
        // šev 75° na 24 řádků (~3,1°/px), takže 6 řádků ≈ 18,75° = celý překryv.
        config.alert_region_rows = 6;
        config.alert_region_cols = 8;
        config.alert_on_light = true;
        config.alert_light_threshold = 10.0;  // Light threshold
        config.alert_light_above = true;   // Alert when light > threshold (dawn/lights)
        
        // Timing defaults
        config.measurement_interval = 2000;
        
        // Device label
        strncpy(config.device_label, "AMSKY01", sizeof(config.device_label));
        
        config.checksum = calculateChecksum();
    }
    
public:
    // Volá se jako první v setup(). V konstruktoru to být nesmí: globální objekt
    // EEPROM se vytváří až po configManager a otevřenou paměť by zase zahodil,
    // takže by se nic neuložilo ani nenačetlo.
    void openStorage() { EEPROM.begin(EEPROM_SIZE); }
    
    // Initialize configuration - load from EEPROM or use defaults
    bool begin() {
        EEPROM.get(0, config);
        
        // Verify magic number and checksum
        if (config.magic != CONFIG_MAGIC || 
            config.version != CONFIG_VERSION ||
            config.checksum != calculateChecksum()) {
            Serial.println("# Config invalid or not found, loading defaults");
            loadDefaults();
            save();  // Save defaults to EEPROM
            return false;
        }
        
        Serial.println("# Config loaded from EEPROM");
        return true;
    }
    
    // Má být ALERT sepnutý už před begin()? Čte jen EEPROM, nic nemění
    // a nevypisuje. Neplatné nastavení = platí výchozí, tedy zapnutý ALERT.
    bool alertWantedAtBoot() {
        ConfigManager saved(*this);
        EEPROM.get(0, saved.config);
        if (saved.config.magic != CONFIG_MAGIC || saved.config.version != CONFIG_VERSION ||
            saved.config.checksum != saved.calculateChecksum()) return true;
        return saved.config.alert_enabled && saved.config.alert_on_cloud;
    }

    // Save configuration to EEPROM
    bool save() {
        config.checksum = calculateChecksum();
        EEPROM.put(0, config);
        bool success = EEPROM.commit();
        if (success) {
            Serial.println("# Config saved to EEPROM");
        } else {
            Serial.println("# Config save failed");
        }
        return success;
    }
    
    // Reset to defaults
    void reset() {
        Serial.println("# Resetting config to defaults");
        loadDefaults();
        save();
    }

    // Výchozí hodnoty jen v RAM (příkaz z Modbusu, uloží se až zvlášť)
    void resetInRam() { loadDefaults(); }
    
    // Getters
    float getSqmOffset() { return config.sqm_offset; }
    float getSqmDarkCap() { return config.sqm_dark_cap; }
    float getSqmOffsetBase() { return config.sqm_offset_base; }
    float getSqmMagnitudeConst() { return config.sqm_magnitude_const; }
    float getCloudThreshold() { return config.cloud_threshold; }
    bool isAlertEnabled() { return config.alert_enabled; }
    bool isAlertOnCloud() { return config.alert_on_cloud; }
    float getAlertCloudTempThreshold() { return config.alert_cloud_temp_threshold; }
    bool isAlertCloudBelow() { return config.alert_cloud_below; }
    float getAlertCloudHysteresis() { return config.alert_cloud_hysteresis; }
    uint8_t getAlertRegionRows() { return config.alert_region_rows; }
    uint8_t getAlertRegionCols() { return config.alert_region_cols; }
    bool isAlertOnLight() { return config.alert_on_light; }
    float getAlertLightThreshold() { return config.alert_light_threshold; }
    bool isAlertLightAbove() { return config.alert_light_above; }
    uint16_t getMeasurementInterval() { return config.measurement_interval; }
    const char* getDeviceLabel() { return config.device_label; }
    
    // Setters
    void setSqmOffset(float value) { config.sqm_offset = value; }
    void setSqmDarkCap(float value) { config.sqm_dark_cap = value; }
    void setSqmOffsetBase(float value) { config.sqm_offset_base = value; }
    void setSqmMagnitudeConst(float value) { config.sqm_magnitude_const = value; }
    void setCloudThreshold(float value) { config.cloud_threshold = value; }
    void setAlertEnabled(bool value) { config.alert_enabled = value; }
    void setAlertOnCloud(bool value) { config.alert_on_cloud = value; }
    void setAlertCloudTempThreshold(float value) { config.alert_cloud_temp_threshold = value; }
    void setAlertCloudBelow(bool value) { config.alert_cloud_below = value; }
    void setAlertCloudHysteresis(float value) { config.alert_cloud_hysteresis = value < 0 ? 0 : value; }
    // Meze podle rozměru MLX90642 (24 řádků, 32 sloupců)
    void setAlertRegionRows(int value) { config.alert_region_rows = constrain(value, 1, 24); }
    void setAlertRegionCols(int value) { config.alert_region_cols = constrain(value, 1, 32); }
    void setAlertOnLight(bool value) { config.alert_on_light = value; }
    void setAlertLightThreshold(float value) { config.alert_light_threshold = value; }
    void setAlertLightAbove(bool value) { config.alert_light_above = value; }
    void setMeasurementInterval(uint16_t value) { config.measurement_interval = value; }
    void setDeviceLabel(const char* label) { 
        strncpy(config.device_label, label, sizeof(config.device_label) - 1);
        config.device_label[sizeof(config.device_label) - 1] = '\0';
    }
    
    // Print current configuration
    void printConfig() {
        Serial.println("# === Current Configuration ===");
        Serial.print("# SQM Offset: "); Serial.println(config.sqm_offset, 4);
        Serial.print("# SQM Dark Cap: "); Serial.println(config.sqm_dark_cap, 2);
        Serial.print("# Cloud Threshold: "); Serial.println(config.cloud_threshold, 2);
        Serial.print("# SQM Offset Base: "); Serial.println(config.sqm_offset_base, 4);
        Serial.print("# SQM Magnitude Const: "); Serial.println(config.sqm_magnitude_const, 4);
        Serial.print("# Alert Enabled: "); Serial.println(config.alert_enabled ? "YES" : "NO");
        Serial.print("# Alert on Cloud: "); Serial.println(config.alert_on_cloud ? "YES" : "NO");
        Serial.print("# Alert Cloud dT Threshold: "); Serial.print(config.alert_cloud_temp_threshold, 2); Serial.print(" °C "); Serial.println(config.alert_cloud_below ? "(below)" : "(above)");
        Serial.print("# Alert Cloud Hysteresis: "); Serial.print(config.alert_cloud_hysteresis, 2); Serial.println(" °C");
        Serial.print("# Alert Region: "); Serial.print(config.alert_region_rows); Serial.print(" rows/sensor x ");
        Serial.print(config.alert_region_cols); Serial.println(" cols");
        Serial.print("# Alert on Light: "); Serial.println(config.alert_on_light ? "YES" : "NO");
        Serial.print("# Alert Light Threshold: "); Serial.print(config.alert_light_threshold, 2); Serial.print(" lux "); Serial.println(config.alert_light_above ? "(above)" : "(below)");
        Serial.print("# Measurement Interval: "); Serial.print(config.measurement_interval); Serial.println(" ms");
        Serial.print("# Device Label: "); Serial.println(config.device_label);
        Serial.println("# ============================");
    }
};

#endif // CONFIG_H
