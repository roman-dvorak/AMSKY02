#ifndef MODBUS_SETTINGS_H
#define MODBUS_SETTINGS_H

// Nastavení sběrnice (adresa, rychlost, formát). Má vlastní blok EEPROM za
// kalibrací all-sky, takže se nemění struktura DeviceConfig a dříve uložené
// nastavení zůstane po nahrání nového firmwaru platné.

#include <Arduino.h>
#include <EEPROM.h>
#include "allsky_cal.h"
#include "regs.h"

#define MODBUS_SETTINGS_ADDR 384
#define MODBUS_SETTINGS_MAGIC 0xA5B5
#define MODBUS_SETTINGS_VERSION 1

static_assert(ALLSKY_CAL_ADDR + sizeof(AllSkyCalData) <= MODBUS_SETTINGS_ADDR, "překryv bloků EEPROM");

struct ModbusSettings {
    uint16_t magic, version;
    uint16_t value[3];  // registry H_ADDRESS, H_BAUD, H_FORMAT
    uint16_t checksum;

    uint16_t sum() const {
        uint16_t s = magic ^ version;
        for (uint16_t v : value) s = s * 31 + v;
        return s;
    }
    void loadDefaults() {
        magic = MODBUS_SETTINGS_MAGIC;
        version = MODBUS_SETTINGS_VERSION;
        for (int i = 0; i < 3; i++) value[i] = holdDef(i)->def;
    }
    void begin() {
        EEPROM.get(MODBUS_SETTINGS_ADDR, *this);
        bool ok = magic == MODBUS_SETTINGS_MAGIC && version == MODBUS_SETTINGS_VERSION && checksum == sum();
        for (int i = 0; ok && i < 3; i++) ok = holdInRange(i, value[i]);
        if (!ok) loadDefaults();
    }
    // Jen připraví data; zapíše je následující EEPROM.commit()
    void put() {
        checksum = sum();
        EEPROM.put(MODBUS_SETTINGS_ADDR, *this);
    }
};

#endif // MODBUS_SETTINGS_H
