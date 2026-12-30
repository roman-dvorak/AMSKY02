#ifndef ALLSKY_CAL_H
#define ALLSKY_CAL_H

// Kalibrační konstanty geometrie all-sky projekce obou MLX90642.
//
// Ukládají se do vlastního bloku EEPROM (za DeviceConfig), takže je
// nepřepíše config_reset ani změna struktury obecné konfigurace. Firmware
// je sám nepoužívá - jen je drží a posílá hostu ($ALLSKY), viewer z nich
// skládá oba snímky do kruhu oblohy. Význam viz sw/amsky_allsky.py.
//
// Příkazy:
//   allsky_get                 vypíše $ALLSKY
//   allsky_set <key> <value>   změní hodnotu (v RAM), vypíše $ALLSKY
//   allsky_save                uloží do EEPROM
//   allsky_reset               výchozí hodnoty (v RAM), vypíše $ALLSKY
//
// $ALLSKY,<format>,<source>,<key>=<value>,...
//   format = 1, source = eeprom | default | modified

#include <Arduino.h>
#include <EEPROM.h>

#define ALLSKY_CAL_ADDR 256
#define ALLSKY_CAL_MAGIC 0xA55C
#define ALLSKY_CAL_VERSION 1
#define ALLSKY_CAL_FORMAT 1

struct AllSkyCalData {
    uint16_t magic;
    uint8_t version;
    uint8_t reserved;
    float overlap;        // překryv zorných polí u zenitu [°]
    float north_az;       // azimut směru senzoru 2 (kanál 1) od severu [°]
    float half_x;         // úhel dopadu na okraji čipu v ose X (sloupce) [°]
    float half_y;         // úhel dopadu na okraji čipu v ose Y (řádky) [°]
    float k_x;            // polštářovité zkreslení X
    float k_y;            // polštářovité zkreslení Y
    // Per senzor: [0] = senzor 1 (kanál 0), [1] = senzor 2 (kanál 1)
    float tilt[2];        // přídavek k náklonu od zenitu [°]
    float cross[2];       // vychýlení napříč [°]
    float roll[2];        // pootočení kolem optické osy [°]
    float point_x[2];     // chyba zamíření optické osy X [°]
    float point_y[2];     // chyba zamíření optické osy Y [°]
    uint16_t checksum;
};

class AllSkyCal {
private:
    AllSkyCalData cal;
    const char *source = "default";

    uint16_t calculateChecksum() {
        uint16_t sum = 0;
        const uint8_t *data = (const uint8_t *)&cal;
        for (size_t i = 0; i < offsetof(AllSkyCalData, checksum); i++) sum += data[i];
        return sum;
    }

    void loadDefaults() {
        memset(&cal, 0, sizeof(cal));
        cal.magic = ALLSKY_CAL_MAGIC;
        cal.version = ALLSKY_CAL_VERSION;
        cal.overlap = 18.0f;
        cal.north_az = 0.0f;
        // Odhad z bubble diagramu MLX90642BCA (datasheet, Figure 23)
        cal.half_x = 54.5f;
        cal.half_y = 41.5f;
        cal.k_x = 0.085f;
        cal.k_y = 0.07f;
        cal.checksum = calculateChecksum();
    }

    // Ukazatel na hodnotu podle jména klíče (s1_*/s2_* pro jednotlivé senzory)
    float *field(const char *key) {
        if (strcmp(key, "overlap") == 0) return &cal.overlap;
        if (strcmp(key, "north_az") == 0) return &cal.north_az;
        if (strcmp(key, "half_x") == 0) return &cal.half_x;
        if (strcmp(key, "half_y") == 0) return &cal.half_y;
        if (strcmp(key, "k_x") == 0) return &cal.k_x;
        if (strcmp(key, "k_y") == 0) return &cal.k_y;
        if ((key[0] == 's') && (key[1] == '1' || key[1] == '2') && key[2] == '_') {
            int s = key[1] - '1';
            const char *k = key + 3;
            if (strcmp(k, "tilt") == 0) return &cal.tilt[s];
            if (strcmp(k, "cross") == 0) return &cal.cross[s];
            if (strcmp(k, "roll") == 0) return &cal.roll[s];
            if (strcmp(k, "point_x") == 0) return &cal.point_x[s];
            if (strcmp(k, "point_y") == 0) return &cal.point_y[s];
        }
        return nullptr;
    }

    static void printKV(const char *key, float value) {
        Serial.print(",");
        Serial.print(key);
        Serial.print("=");
        Serial.print(value, 3);
    }

public:
    // EEPROM.begin() volá ConfigManager::openStorage() (celá velikost EEPROM_SIZE)
    bool begin() {
        EEPROM.get(ALLSKY_CAL_ADDR, cal);
        if (cal.magic != ALLSKY_CAL_MAGIC || cal.version != ALLSKY_CAL_VERSION ||
            cal.checksum != calculateChecksum()) {
            loadDefaults();
            source = "default";
            return false;
        }
        source = "eeprom";
        return true;
    }

    bool save() {
        cal.checksum = calculateChecksum();
        EEPROM.put(ALLSKY_CAL_ADDR, cal);
        bool ok = EEPROM.commit();
        if (ok) source = "eeprom";
        Serial.println(ok ? "# All-sky calibration saved to EEPROM" : "# All-sky calibration save failed");
        return ok;
    }

    void reset() {
        loadDefaults();
        source = "modified";
    }

    bool set(const char *key, float value) {
        float *f = field(key);
        if (f == nullptr || isnan(value) || isinf(value)) return false;
        *f = value;
        source = "modified";
        return true;
    }

    bool isModified() const { return strcmp(source, "modified") == 0; }

    // Klíče v pořadí registrů Modbus (H_ALLSKY + i)
    static const char *regKey(int i) {
        static const char *const keys[16] = {
            "overlap", "north_az", "half_x", "half_y", "k_x", "k_y",
            "s1_tilt", "s1_cross", "s1_roll", "s1_point_x", "s1_point_y",
            "s2_tilt", "s2_cross", "s2_roll", "s2_point_x", "s2_point_y"};
        return keys[i];
    }
    float get(const char *key) {
        const float *f = field(key);
        return f ? *f : 0.0f;
    }

    void print() {
        Serial.print("$ALLSKY,");
        Serial.print(ALLSKY_CAL_FORMAT);
        Serial.print(",");
        Serial.print(source);
        printKV("overlap", cal.overlap);
        printKV("north_az", cal.north_az);
        printKV("half_x", cal.half_x);
        printKV("half_y", cal.half_y);
        printKV("k_x", cal.k_x);
        printKV("k_y", cal.k_y);
        const char *names[2][5] = {
            {"s1_tilt", "s1_cross", "s1_roll", "s1_point_x", "s1_point_y"},
            {"s2_tilt", "s2_cross", "s2_roll", "s2_point_x", "s2_point_y"},
        };
        for (int s = 0; s < 2; s++) {
            printKV(names[s][0], cal.tilt[s]);
            printKV(names[s][1], cal.cross[s]);
            printKV(names[s][2], cal.roll[s]);
            printKV(names[s][3], cal.point_x[s]);
            printKV(names[s][4], cal.point_y[s]);
        }
        Serial.println();
    }
};

#endif // ALLSKY_CAL_H
