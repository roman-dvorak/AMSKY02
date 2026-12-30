// Zkouška protokolu a mapy registrů na PC (z adresáře fw):
//   g++ -Wall -o /tmp/test_modbus test/host/test_modbus.cpp && /tmp/test_modbus
#include <stdio.h>
#include <string>
#include "../../src/regs.h"
static int fails = 0;
static bool stale = false;
bool regStale() { return stale; }
static std::string ask(const char *hex, uint8_t self = 1, bool badCrc = false) {
  uint8_t q[300], r[300]; size_t n = 0; unsigned b; int k;
  for (const char *p = hex; sscanf(p, " %2x%n", &b, &k) == 1; p += k) q[n++] = b;
  n = mbFinish(q, n);
  if (badCrc) q[n - 1] ^= 1;
  size_t m = mbHandle(q, n, self, r);
  if (m && mbCrc(r, m) != 0) return "CRC!";
  std::string s; char t[4];
  for (size_t i = 0; m && i < m - 2; i++) { snprintf(t, 4, i ? " %02X" : "%02X", r[i]); s += t; }
  return s;
}
static void eq(const char *name, std::string got, std::string want) {
  bool ok = got == want; fails += !ok;
  printf("%s %s\n", ok ? "ok  " : "FAIL", name);
  if (!ok) printf("   got  %s\n   want %s\n", got.c_str(), want.c_str());
}
static int dirtyCount() { int n = 0; for (bool d : holdDirty) n += d; return n; }
int main() {
  for (const HoldDef &d : HOLD) {
    hold[d.addr] = (uint16_t)d.def;
    if (!holdInRange(d.addr, (uint16_t)d.def)) eq(d.name, "vychozi hodnota mimo rozsah", "");
  }
  // stav a zastaralá data
  inReg[I_STATUS] = ST_SAFE;
  eq("stav", ask("01 04 00 00 00 02"), "01 04 04 01 00 00 00");
  stale = true;
  eq("stojici mereni neni SAFE", ask("01 04 00 00 00 02"), "01 04 04 00 80 00 08");
  inReg[I_STATUS] = ST_CLOSED | ST_SAFE;
  eq("stojici mereni, skutecny stav OUT zustava", ask("01 04 00 00 00 01"), "01 04 02 00 90");
  stale = false;
  // ignorované rámce
  eq("spatne CRC", ask("01 04 00 00 00 01", 1, true), "");
  eq("cizi adresa", ask("02 04 00 00 00 01"), "");
  eq("broadcast", ask("00 06 00 08 00 00"), "");
  // výjimky
  eq("funkce", ask("01 05 00 00 FF 00"), "01 85 01");
  eq("0 registru", ask("01 04 00 00 00 00"), "01 84 03");
  eq("126 registru", ask("01 04 00 00 00 7E"), "01 84 03");
  eq("mezera mapy", ask("01 04 01 0C 00 02"), "01 84 02");
  eq("identifikace", ask("01 04 01 00 00 06"), "01 04 0C 41 4D 53 4B 59 30 32 42 00 02 00 00");
  serialNumber = 0xE465C0164B484A2AULL; buildHash = 0x06104598;
  eq("seriove cislo a sestaveni", ask("01 04 01 06 00 07"), "01 04 0E 00 02 E4 65 C0 16 4B 48 4A 2A 06 10 45 98");
  // snímek
  for (int i = 0; i < IMAGE_REGS; i++) image[i] = i;
  eq("prvni pixel", ask("01 04 04 00 00 01"), "01 04 02 00 00");
  eq("posledni pixel", ask("01 04 09 FF 00 01"), "01 04 02 05 FF");
  eq("za snimkem", ask("01 04 09 FF 00 02"), "01 84 02");
  eq("pred snimkem", ask("01 04 03 FF 00 02"), "01 84 02");
  eq("125 pixelu", std::to_string((ask("01 04 04 00 00 7D").size() + 1) / 3), "253");
  // zápis
  eq("prah -20 C", ask("01 06 00 0A F8 30"), "01 06 00 0A F8 30");
  eq("oznaceno pro hlavni smycku", holdDirty[H_CLOUD_TEMP] && dirtyCount() == 1 ? "1" : "0", "1");
  eq("prah mimo rozsah", ask("01 06 00 0A D8 EF"), "01 86 03");
  eq("radku 25", ask("01 06 00 0D 00 19"), "01 86 03");
  eq("rychlost 100", ask("01 06 00 01 00 64"), "01 86 03");
  eq("rezervovany", ask("01 06 00 03 00 01"), "01 86 02");
  eq("vysledek nejde zapsat", ask("01 06 00 41 00 01"), "01 86 02");
  eq("0x10 jedna spatna, nic se nezmeni", ask("01 10 00 0D 00 02 04 00 05 00 21"), "01 90 03");
  eq("beze zmeny", ask("01 03 00 0D 00 02"), "01 03 04 00 06 00 08");
  eq("nazev", ask("01 10 00 20 00 02 04 53 6B 79 00"), "01 10 00 20 00 02");
  eq("nazev s koncem radku", ask("01 06 00 20 0A 41"), "01 86 03");
  // příkazy
  eq("neznamy prikaz", ask("01 06 00 40 5A 03"), "01 86 03");
  eq("snimek", ask("01 06 00 40 5A 10"), "01 06 00 40 5A 10");
  eq("bezi", ask("01 03 00 41 00 01"), "01 03 02 00 01");
  eq("zapis behem prikazu", ask("01 06 00 08 00 00"), "01 86 06");
  printf("%s, chyb: %d\n", fails ? "SELHALO" : "VSE OK", fails);
  return fails != 0;
}
