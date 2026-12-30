// Modbus RTU server: rozbor požadavku a sestavení odpovědi. Bez závislosti na Arduinu,
// aby šel přeložit a zkoušet i na PC (test/host/test_modbus.cpp).
#pragma once
#include <stddef.h>
#include <stdint.h>

enum : uint8_t { MB_OK = 0, MB_BAD_FUNCTION = 1, MB_BAD_ADDRESS = 2, MB_BAD_VALUE = 3, MB_FAILED = 4, MB_BUSY = 6 };

// Mapa registrů (regs.h). Vrací MB_OK nebo kód výjimky.
uint8_t regRead(bool input, uint16_t addr, uint16_t n, uint16_t *out);
uint8_t regWrite(uint16_t addr, uint16_t n, const uint16_t *v);

static uint16_t mbCrc(const uint8_t *d, size_t n) {
  uint16_t c = 0xFFFF;
  while (n--) {
    c ^= *d++;
    for (int i = 0; i < 8; i++) c = c & 1 ? (c >> 1) ^ 0xA001 : c >> 1;
  }
  return c;
}

static size_t mbFinish(uint8_t *r, size_t n) {
  uint16_t c = mbCrc(r, n);
  r[n] = c & 0xFF;
  r[n + 1] = c >> 8;
  return n + 2;
}

// q = přijatý rámec včetně CRC, r = odpověď (nejméně 256 B). Vrací délku odpovědi, 0 = neodpovídat.
static size_t mbHandle(const uint8_t *q, size_t len, uint8_t self, uint8_t *r) {
  if (len < 4 || len > 256 || q[0] != self) return 0;  // cizí adresa a broadcast se ignorují
  if (mbCrc(q, len - 2) != (uint16_t)(q[len - 2] | q[len - 1] << 8)) return 0;
  uint8_t fc = q[1], err = MB_OK;
  size_t out = 0;
  r[0] = self;
  r[1] = fc;
  uint16_t addr = len >= 8 ? q[2] << 8 | q[3] : 0, cnt = len >= 8 ? q[4] << 8 | q[5] : 0;
  uint16_t v[125];

  if (fc == 0x03 || fc == 0x04) {
    if (len != 8 || cnt < 1 || cnt > 125) err = MB_BAD_VALUE;
    else err = regRead(fc == 0x04, addr, cnt, v);
    if (!err) {
      r[2] = cnt * 2;
      for (int i = 0; i < cnt; i++) { r[3 + 2 * i] = v[i] >> 8; r[4 + 2 * i] = v[i] & 0xFF; }
      out = 3 + 2 * cnt;
    }
  } else if (fc == 0x06) {
    if (len != 8) err = MB_BAD_VALUE;
    else err = regWrite(addr, 1, &cnt);
  } else if (fc == 0x10) {
    if (len < 11 || cnt < 1 || cnt > 123 || q[6] != cnt * 2 || len != (size_t)9 + cnt * 2) err = MB_BAD_VALUE;
    else {
      for (int i = 0; i < cnt; i++) v[i] = q[7 + 2 * i] << 8 | q[8 + 2 * i];
      err = regWrite(addr, cnt, v);
    }
  } else {
    err = MB_BAD_FUNCTION;
  }
  if (err) {
    r[1] = fc | 0x80;
    r[2] = err;
    out = 3;
  } else if (fc == 0x06 || fc == 0x10) {
    for (int i = 2; i < 6; i++) r[i] = q[i];
    out = 6;
  }
  return mbFinish(r, out);
}
