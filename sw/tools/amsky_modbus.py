#!/usr/bin/env python3
"""Read and set AMSKY02 over Modbus RTU (RS-485), or test the same registers over USB.

  amsky_modbus.py -p /dev/ttyUSB0 status
  amsky_modbus.py -p /dev/ttyUSB0 image sky.csv
  amsky_modbus.py -p /dev/ttyUSB0 set ALERT_CLOUD_TEMP -1500
  amsky_modbus.py -p /dev/ttyUSB0 save
  amsky_modbus.py -p /dev/ttyACM0 --usb status

Registers are described in fw/MODBUS.md. Needs pyserial.
"""
import argparse
import csv
import sys
import time

import serial

# name: (address, type, scale, unit); types: u16, i16, u32
INPUT = {
    "STATUS": (0, "u16", 1, ""), "FAULTS": (1, "u16", 1, ""), "HEARTBEAT": (2, "u16", 1, ""),
    "SKY_AMBIENT_DELTA": (3, "i16", 100, "°C"), "SKY_TEMPERATURE": (4, "i16", 100, "°C"),
    "ENV_TEMPERATURE": (5, "i16", 100, "°C"), "ENV_HUMIDITY": (6, "u16", 100, "%"),
    "ENV_DEW_POINT": (7, "i16", 100, "°C"), "SQM1": (8, "i16", 100, "mag/arcsec²"),
    "SQM2": (9, "i16", 100, "mag/arcsec²"), "WARNINGS": (10, "u16", 1, ""), "UPTIME": (12, "u32", 1, "s"),
    "LIGHT1_ILLUMINANCE": (16, "u32", 1e6, "lx"), "LIGHT2_ILLUMINANCE": (18, "u32", 1e6, "lx"),
    "THERMAL1_CENTER": (32, "i16", 100, "°C"), "THERMAL2_CENTER": (40, "i16", 100, "°C"),
    "IMAGE_NUMBER": (48, "u16", 1, ""), "IMAGE_AGE": (49, "u16", 1, "s"),
}
STATUS = {0: "CLOUD", 4: "OUTPUT_CLOSED", 6: "NOT_READY", 7: "FAULT", 8: "SAFE"}
HOLDING = {
    "MODBUS_ADDRESS": 0, "BAUD_RATE": 1, "SERIAL_FORMAT": 2, "ALERT_ENABLED": 8, "ALERT_ON_CLOUD": 9,
    "ALERT_CLOUD_TEMP": 10, "ALERT_CLOUD_BELOW": 11, "ALERT_CLOUD_HYST": 12, "ALERT_REGION_ROWS": 13,
    "ALERT_REGION_COLS": 14, "ALERT_ON_LIGHT": 16, "ALERT_LIGHT_LUX": 17, "ALERT_LIGHT_ABOVE": 18,
    "SQM_OFFSET": 24, "SQM_OFFSET_BASE": 25, "SQM_MAGNITUDE_CONST": 26,
    "ALLSKY_OVERLAP": 48, "ALLSKY_NORTH_AZ": 49, "ALLSKY_HALF_X": 50, "ALLSKY_HALF_Y": 51,
    "ALLSKY_K_X": 52, "ALLSKY_K_Y": 53,
    **{f"ALLSKY_S{s + 1}_{k}": 54 + 5 * s + i
       for s in (0, 1) for i, k in enumerate(("TILT", "CROSS", "ROLL", "POINT_X", "POINT_Y"))},
}
UNSIGNED = {"ALLSKY_NORTH_AZ", "ALERT_LIGHT_LUX", "SQM_OFFSET", "SQM_OFFSET_BASE", "SQM_MAGNITUDE_CONST"}
SAVE, APPLY, FACTORY, CAPTURE, ALLSKY_DEFAULTS = 0x5A01, 0x5A02, 0x5A04, 0x5A10, 0x5A11
IMAGE, ROWS, COLS = 1024, 24, 32
EXCEPTIONS = {1: "function not supported", 2: "register does not exist", 3: "value out of range", 6: "busy"}


class ModbusError(Exception):
    pass


def crc(data):
    c = 0xFFFF
    for b in data:
        c ^= b
        for _ in range(8):
            c = (c >> 1) ^ 0xA001 if c & 1 else c >> 1
    return bytes([c & 0xFF, c >> 8])


class Sensor:
    def __init__(self, port, address=1, baud=19200, parity="E", stop=1, usb=False):
        self.address, self.usb = address, usb
        self.ser = serial.Serial(port, 115200 if usb else baud, timeout=1,
                                 parity="N" if usb else parity, stopbits=1 if usb else stop)

    def _frame(self, body, length):
        if self.usb:  # firmware command "mb", the same handler as the bus
            self.ser.reset_input_buffer()
            self.ser.write(b"mb " + body.hex(" ").encode() + b"\n")
            end = time.time() + 4
            while time.time() < end:
                line = self.ser.readline().decode("ascii", "replace").strip()
                if line.startswith("# mb"):
                    if "reply" in line:
                        raise ModbusError("no reply")
                    return bytes.fromhex(line[4:])
            raise ModbusError("no reply")
        self.ser.reset_input_buffer()
        self.ser.write(body + crc(body))
        reply = self.ser.read(5)
        if len(reply) == 5 and not reply[1] & 0x80:
            reply += self.ser.read(length - 5)
        return reply

    def request(self, function, payload, length):
        body = bytes([self.address, function]) + payload
        error = None
        for _ in range(3):
            try:
                r = self._frame(body, length)
            except (ModbusError, ValueError) as e:
                error = e
                continue
            if len(r) < 5 or crc(r[:-2]) != r[-2:] or r[0] != self.address or r[1] & 0x7F != function:
                error = ModbusError("no reply or damaged reply")
                continue
            if r[1] & 0x80:
                raise ModbusError(EXCEPTIONS.get(r[2], f"exception {r[2]}"))
            return r[2:-2]
        raise error

    def read(self, address, count, holding=False):
        data = self.request(3 if holding else 4, address.to_bytes(2, "big") + count.to_bytes(2, "big"),
                            5 + 2 * count)[1:]
        return [data[i] << 8 | data[i + 1] for i in range(0, 2 * count, 2)]

    def write(self, address, value):
        self.request(6, address.to_bytes(2, "big") + (value & 0xFFFF).to_bytes(2, "big"), 8)

    def command(self, code):
        self.write(64, code)
        end = time.time() + 5
        while time.time() < end:
            result = self.read(65, 1, holding=True)[0]
            if result != 1:
                if result:
                    raise ModbusError("the sensor reports that the command failed")
                return
            time.sleep(0.05)
        raise ModbusError("the command did not finish")

    def image(self):
        """Freeze one image and return (number, [sensor 1, sensor 2]); pixels in °C or None."""
        self.command(CAPTURE)
        number = self.read(48, 1)[0]
        regs = []
        while len(regs) < 2 * ROWS * COLS:
            regs += self.read(IMAGE + len(regs), min(125, 2 * ROWS * COLS - len(regs)))
        if self.read(48, 1)[0] != number:
            raise ModbusError("another master took a new image during the reading")
        px = [None if v == 0x8000 else signed(v) / 100 for v in regs]
        return number, [px[:ROWS * COLS], px[ROWS * COLS:]]


def signed(v):
    return v - 0x10000 if v & 0x8000 else v


def show_status(s):
    regs = s.read(0, 50)
    for name, (a, t, scale, unit) in INPUT.items():
        if t == "u32":
            v = regs[a] << 16 | regs[a + 1]
            na = v == 0xFFFFFFFF
        else:
            v = signed(regs[a]) if t == "i16" else regs[a]
            na = (t == "i16" and v == -32768) or (name in ("ENV_HUMIDITY", "IMAGE_AGE") and v == 0xFFFF)
        text = "not available" if na else f"{v / scale:g} {unit}".strip() if scale != 1 else f"{v} {unit}".strip()
        if name == "STATUS":
            text = " ".join(n for b, n in STATUS.items() if v >> b & 1) or "0"
        elif name in ("FAULTS", "WARNINGS"):
            text = f"0x{v:04X}"
        print(f"{name:20s} {text}")


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("-p", "--port", required=True)
    p.add_argument("-a", "--address", type=int, default=1)
    p.add_argument("-b", "--baud", type=int, default=19200)
    p.add_argument("--format", choices=("8N1", "8E1", "8O1", "8N2"), default="8E1")
    p.add_argument("--usb", action="store_true", help="use the USB port of the sensor instead of RS-485")
    p.add_argument("command", choices=("status", "settings", "image", "set", "save", "apply", "factory"))
    p.add_argument("args", nargs="*")
    a = p.parse_args()
    s = Sensor(a.port, a.address, a.baud, a.format[1], int(a.format[2]), a.usb)
    if a.command == "status":
        show_status(s)
    elif a.command == "settings":
        regs = s.read(0, 64, holding=True)
        for name, addr in HOLDING.items():
            print(f"{addr:3d} {name:22s} {regs[addr] if name in UNSIGNED else signed(regs[addr])}")
    elif a.command == "image":
        t = time.time()
        number, sensors = s.image()
        print(f"image {number}, read in {time.time() - t:.2f} s", file=sys.stderr)
        out = open(a.args[0], "w", newline="") if a.args else sys.stdout
        w = csv.writer(out)
        w.writerow(["sensor", "row"] + [f"c{c}" for c in range(COLS)])
        for i, px in enumerate(sensors):
            for r in range(ROWS):
                w.writerow([i + 1, r] + ["" if v is None else f"{v:.2f}" for v in px[r * COLS:(r + 1) * COLS]])
    elif a.command == "set":
        if len(a.args) != 2 or a.args[0] not in HOLDING:
            p.error("use: set <REGISTER_NAME> <value>")
        s.write(HOLDING[a.args[0]], int(a.args[1]))
    else:
        s.command({"save": SAVE, "apply": APPLY, "factory": FACTORY}[a.command])


if __name__ == "__main__":
    try:
        main()
    except ModbusError as e:
        sys.exit(f"Error: {e}")
