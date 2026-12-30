# AMSKY02 Modbus Register Map

Register map version 0.2, draft. It can change before the first release.

## Communication

- **Protocol:** Modbus RTU on RS-485. The sensor is a server (slave).
- **Factory settings:** address 1, 19200 Bd, 8 data bits, even parity, 1 stop bit (8E1).
- **Function codes:** 0x03 read holding registers, 0x04 read input registers, 0x06 write one register, 0x10 write more registers.
- **Addresses** on this page start at 0, as they are sent on the bus. Some programs add 1.
- **32-bit and 64-bit values** have the highest word first.
- **Not available:** int16 -32768 (0x8000), uint16 65535, uint32 0xFFFFFFFF, where the description says so.
- **Reserved registers** between the listed ones read as 0 and cannot be written.
- **Broadcast** (address 0) is ignored.
- One RS-485 reply always holds values from the same moment. The bus is served by the second processor core, so the sensor also answers during measurement.

| Exception | Meaning |
|---|---|
| 01 | Function code is not supported |
| 02 | Register does not exist or cannot be written |
| 03 | Value is out of range. Nothing is changed |
| 06 | The sensor is busy with another command |

## Input registers

Read with function code 0x04. For normal operation read registers 0 to 10.

| Address | Name | Type | Unit | Description |
|---|---|---|---|---|
| 0 | `STATUS` | bits | | See below |
| 1 | `FAULTS` | bits | | See below |
| 2 | `HEARTBEAT` | uint16 | | Goes up by 1 after every cloud evaluation (about 2 times per second), then wraps to 0 |
| 3 | `SKY_AMBIENT_DELTA` | int16 | 0.01 °C | Sky temperature minus ambient temperature, the value compared with the cloud threshold |
| 4 | `SKY_TEMPERATURE` | int16 | 0.01 °C | Median of the evaluated region |
| 5 | `ENV_TEMPERATURE` | int16 | 0.01 °C | Ambient temperature, SHT4x |
| 6 | `ENV_HUMIDITY` | uint16 | 0.01 % | Relative humidity, SHT4x. 65535: not available |
| 7 | `ENV_DEW_POINT` | int16 | 0.01 °C | Dew point |
| 8, 9 | `SQM1`, `SQM2` | int16 | 0.01 mag/arcsec² | Sky brightness, light sensor 1 and 2 |
| 10 | `WARNINGS` | bits | | See below |
| 12–13 | `UPTIME` | uint32 | s | Time since start |
| 16–17, 18–19 | `LIGHT1_ILLUMINANCE`, `LIGHT2_ILLUMINANCE` | uint32 | 0.000001 lx | Stops at 4294.97 lx |
| 20–23 | `LIGHT1_FULL`, `LIGHT1_IR`, `LIGHT1_GAIN`, `LIGHT1_INTEGRATION` | uint16 | counts, counts, x, ms | Raw values of light sensor 1. Valid only if `LIGHT1_ILLUMINANCE` is available |
| 24–27 | `LIGHT2_…` | uint16 | | Light sensor 2, same |
| 32–37 | `THERMAL1_CENTER`, `_TL`, `_TR`, `_BL`, `_BR`, `_CHIP` | int16 | 0.01 °C | Thermal sensor 1: average of 4×4 pixels in the center and in the corners, chip temperature |
| 40–45 | `THERMAL2_…` | int16 | 0.01 °C | Thermal sensor 2, same |
| 48 | `IMAGE_NUMBER` | uint16 | | Number of the stored thermal image. 0: no image yet |
| 49 | `IMAGE_AGE` | uint16 | s | Age of the stored image. 65535: no image yet |
| 256–259 | `PRODUCT_CODE` | ASCII | | `AMSKY02B` |
| 260 | `MAP_VERSION` | uint16 | | High byte: major, low byte: minor |
| 262 | `HARDWARE_REVISION` | uint16 | | 2: AMSKY02B |
| 263–266 | `SERIAL_NUMBER` | uint64 | | Same as in `$HELLO` |
| 267–268 | `FIRMWARE_BUILD` | uint32 | | Git hash of the firmware, for example 0x06104598 for `6104598` |
| 1024–1791 | `IMAGE1` | int16 | 0.01 °C | Thermal image of sensor 1, see [Thermal image](#thermal-image) |
| 1792–2559 | `IMAGE2` | int16 | 0.01 °C | Thermal image of sensor 2 |

### STATUS bits

| Bit | Meaning |
|---|---|
| 0 | CLOUD: clouds are detected from valid data |
| 4 | OUTPUT_CLOSED: OUT is connected to GND, see [Alert output](#alert-output) |
| 6 | NOT_READY: no evaluation since start |
| 7 | FAULT: at least one bit in FAULTS is set |
| 8 | SAFE: valid data and no clouds. Does not depend on the alert settings |

### FAULTS bits

With any fault the state is not safe and the output is open. With fault bit 3 the output keeps its last state until the watchdog restarts the sensor.

| Bit | Meaning |
|---|---|
| 0, 1 | Thermal sensor 1, 2: no data for 5 s |
| 2 | Ambient sensor (SHT4x): no data for 5 s |
| 3 | The measurement does not run for more than 5 s. The other input registers are old |

### WARNINGS bits

| Bit | Meaning |
|---|---|
| 0, 1 | Light sensor 1, 2: no data for 15 s |
| 2 | The saved settings were not valid at start, factory settings are used |
| 3 | The alert output is disabled in the settings |
| 4 | The last restart was made by the watchdog |

## Thermal image

1. Write command 0x5A10 to register 64. The sensor stores one image of both thermal sensors.
2. Read register 65 until it is 0. This can take up to about 2 s, because the sensor first finishes the current measurement.
3. Read registers 1024 to 2559, at most 125 in one request (13 requests).

The stored image does not change until the next command, so all parts belong together. The measurement and the cloud evaluation continue. If there are more masters, compare `IMAGE_NUMBER` before and after the reading.

Each image has 24 rows with 32 pixels, row by row, in the same order as `$thrmap` on USB. A pixel is at address `1024 + 768 * (sensor - 1) + 32 * row + column`. Pixels of a sensor without data are 0x8000.

The reading takes about 2 s at 19200 Bd.

## Holding registers

Read with function code 0x03, write with 0x06 or 0x10. A new value works at once, except registers 0 to 2, which need command 0x5A02. After a restart the sensor uses the last saved settings, so save them with command 0x5A01.

| Address | Name | Range | Default | Unit | Description |
|---|---|---|---|---|---|
| 0 | `MODBUS_ADDRESS` | 1–247 | 1 | | Address of the sensor |
| 1 | `BAUD_RATE` | | 192 | 100 Bd | 96, 192, 384, 576 or 1152 |
| 2 | `SERIAL_FORMAT` | 0–3 | 1 | | 0: 8N1, 1: 8E1, 2: 8O1, 3: 8N2 |
| 8 | `ALERT_ENABLED` | 0–1 | 1 | | 0: the output is always open |
| 9 | `ALERT_ON_CLOUD` | 0–1 | 1 | | 0: the output is always open |
| 10 | `ALERT_CLOUD_TEMP` | -10000–10000 | -1500 | 0.01 °C | int16, threshold of `SKY_AMBIENT_DELTA` |
| 11 | `ALERT_CLOUD_BELOW` | 0–1 | 0 | | 0: a value above the threshold means clouds, 1: below. Clouds are warmer than clear sky, so keep 0 |
| 12 | `ALERT_CLOUD_HYST` | 0–5000 | 100 | 0.01 °C | Hysteresis |
| 13 | `ALERT_REGION_ROWS` | 1–24 | 6 | | Rows of each sensor used for the evaluation |
| 14 | `ALERT_REGION_COLS` | 1–32 | 8 | | Columns used for the evaluation |
| 16 | `ALERT_ON_LIGHT` | 0–1 | 1 | | No effect in the current firmware |
| 17 | `ALERT_LIGHT_LUX` | 0–65535 | 100 | 0.1 lx | No effect in the current firmware |
| 18 | `ALERT_LIGHT_ABOVE` | 0–1 | 1 | | No effect in the current firmware |
| 24 | `SQM_OFFSET` | 0–65535 | 8527 | 0.001 | No effect in the current firmware |
| 25 | `SQM_OFFSET_BASE` | 0–65535 | 12600 | 0.001 | Zero point of the sky brightness calculation |
| 26 | `SQM_MAGNITUDE_CONST` | 0–65535 | 1086 | 0.001 | Magnitude constant of the calculation |
| 32–47 | `DEVICE_LABEL` | ASCII | | | Name of the device, two characters per register, up to 31 characters, ends with 0 |

Constants of the all-sky projection. The firmware only stores them, the viewer uses them. Angles are in 0.01°, `K_X` and `K_Y` in 0.0001.

| Address | Name | Default |
|---|---|---|
| 48 | `ALLSKY_OVERLAP` | 1800 |
| 49 | `ALLSKY_NORTH_AZ` (uint16, 0–35999) | 0 |
| 50, 51 | `ALLSKY_HALF_X`, `ALLSKY_HALF_Y` | 5450, 4150 |
| 52, 53 | `ALLSKY_K_X`, `ALLSKY_K_Y` | 850, 700 |
| 54–58 | `ALLSKY_S1_TILT`, `_CROSS`, `_ROLL`, `_POINT_X`, `_POINT_Y` | 0 |
| 59–63 | `ALLSKY_S2_…`, same | 0 |

### Commands

Write a command to register 64 `COMMAND`, then read register 65 `COMMAND_RESULT`: 0 is done, 1 is running, 2 is failed.

| Value | Command |
|---|---|
| 0x5A01 | Save all settings |
| 0x5A02 | Apply registers 0 to 2, after the reply is sent |
| 0x5A04 | Load factory settings, except registers 48 to 63. Registers 0 to 2 change after command 0x5A02 |
| 0x5A10 | Store a new thermal image |
| 0x5A11 | Load default constants of the all-sky projection (registers 48 to 63) |

## The same over USB

- `regs` prints all holding registers except `DEVICE_LABEL`.
- `set <REGISTER_NAME> <value>` writes a register, in the units of the table. The older names, such as `set alert_cloud_temp -15.0`, work too and use °C.
- `apply` applies registers 0 to 2, `config_save` saves registers 0 to 47, `allsky_save` saves registers 48 to 63.
- `mb <hex without CRC>` handles a Modbus request in the same way as the bus and prints the reply.

## Alert output

| Situation | OUT |
|---|---|
| Clear sky, valid data | Closed (connected to GND) |
| Clouds | Open |
| Fault or no valid data | Open |
| Start, no power, broken wire | Open |
| Output disabled (`ALERT_ENABLED` or `ALERT_ON_CLOUD` is 0) | Open |

**Changed meaning:** firmware up to build `bf120f6` worked the other way, OUT was closed when clouds were detected. Check the wiring and the controller settings before you update an installed sensor. The `$alert` message on USB did not change: 1 still means clouds or no valid data.

## Safe use

A controller must treat the state as unsafe when the `SAFE` bit is 0, when the sensor does not reply several times in a row, or when `HEARTBEAT` does not change for several seconds.

The watchdog restarts the sensor in about 8 s if one of the processor cores stops. The output is open from the start until the first valid evaluation.

## Script

`sw/tools/amsky_modbus.py` reads the values and the thermal image and changes the settings:

```bash
python3 sw/tools/amsky_modbus.py -p /dev/ttyUSB0 status
python3 sw/tools/amsky_modbus.py -p /dev/ttyUSB0 image sky.csv
```
