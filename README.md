# AMSKY02: Sky Quality & Cloud Detection Sensor

<p align="center">
  <img width="200" height="200" alt="AstroMeters Logo" src="https://github.com/user-attachments/assets/2135c8e6-5789-47cd-ac9b-e2287eecc98f" />
</p>


[AMSKY02](https://astrometers.eu/products/AMSKY02/) is a specialized sensor for astronomers and observatories. It combines two essential measurements in one device:
- **Sky Quality Meter (SQM)** - measures sky brightness for light pollution assessment
- **Cloud Detector** - uses thermal IR sky temperature measurement to detect cloud coverage

With both USB (CDC serial) and RS485 interfaces, AMSKY02 integrates easily into observatory automation systems, building management systems, or connects directly to computers for monitoring and data logging.

**Product page:** https://astrometers.eu/products/AMSKY02/  
**Documentation:** https://astrometers.eu/docs/AMSKY/  
**Python host software:** [`pip install amsky`](https://pypi.org/project/amsky/)

## Key Features

* **Sky Quality Measurement (SQM)** - Real-time readings in magnitudes per square arcsecond (mag/arcsec²) for objective sky brightness assessment
* **Cloud Coverage Detection** - Thermal IR sky temperature sensor for fast and reliable cloud detection
* **Dual Interface** - USB-C (CDC serial) and RS485 for flexible connectivity
* **Open Protocol** - Documented protocol for custom integration and automation
* **Weatherproof Design** - Rugged enclosure for permanent outdoor installations

## Applications

* Light pollution monitoring and sky quality documentation
* Automated cloud detection for remote and robotic observatories  
* Integration into observatory automation and building management systems via RS485
* Sky monitoring networks for astronomy research
* Citizen science projects

## Where to Get It

To purchase AMSKY02 or for more information, contact us at **info@astrometers.eu**

## Python Control Software

The `sw/` directory contains the host-side tools, also published on PyPI as
[`amsky`](https://pypi.org/project/amsky/). Set up a working directory with its own
virtual environment — the tools write their logs into the directory you run them from,
and on Debian/Ubuntu/Raspberry Pi OS a virtual environment is required anyway, because
those mark the system Python as externally managed.

### Installation via PIP

```bash
mkdir -p ~/amsky && cd ~/amsky         # Switch to your working directory
sudo apt install python3-venv          # Debian/Ubuntu/Raspberry Pi OS
```

```bash
python3 -m venv venv                   # Prepare new venv environment
source venv/bin/activate               # activate venv
pip install amsky                      # stable
```

### Running AMSKY software installed via PIP
```bash
cd ~/amsky
source venv/bin/activate
amsky-viewer --help                   # to show all options
amsky-viewer --port /dev/ttyACM0      # To connect to sensor 
```

Possible options and updates
```bash
pip install --pre --upgrade amsky      # newest development build instead
pip install --upgrade amsky            # update to newest stable
pip install --pre --upgrade amsky      # update to newest development build
pip install --force-reinstall amsky    # go back from a dev build to stable
```

Development builds go out from every push to `main`, versioned against the next
release — `1.0.1.devYYYYMMDDHHMM` while 1.0.0 is current.

| Command | Purpose |
| --- | --- |
| `amsky-viewer` | Real-time GUI viewer — thermal map, SQM, environment; HDF5 logging, HTTP JSON API, `--headless` mode, `--replay` of recorded sessions |
| `amsky-cli` | Terminal (curses) client with CSV logging, works over serial or TCP |
| `amsky-plot` | Plot recorded CSV logs to PNG or an interactive window |
| `amsky-tui` | Terminal dashboard reading the viewer's HTTP JSON API (`amsky-viewer --headless --api`) |

`amsky-viewer --headless` can also upload SQM to [skybrightness.com](https://skybrightness.com)
(`--upload-url`, `--upload-token`), and `systemd/install.sh` sets up the logger and a periodic
rclone upload of the HDF5 logs as systemd services.

See [README_PyPI.md](README_PyPI.md) for full usage, options and the HDF5 layout.

## Communication Protocol

AMSKY02 outputs data via USB CDC serial at 115200 baud in CSV format. All data messages start with `$` prefix. Lines starting with `#` are comments/debug messages for human readability and should be ignored by parsing software.

### Startup Messages

```
# AMSKY02B
# Serial Number: <serial_number>
# FW Version: <version>
# Git Hash: <hash>
# Git Branch: <branch>
#
$HELLO,AMSKY02B,<serial_number>,<fw_version>,<git_hash>,<git_branch>
```

The `$HELLO` message contains structured device identification for automated parsing:
- `serial_number` - Unique 16-character hex ID from RP2040 chip (e.g., `E6614103E7452D2F`)

### Data Output

`$light` is sent every 2 seconds, the other messages about 2 times per second.

**Sky Quality (SQM) Data:**
```
$light,<channel>,<ulux>,<full_raw>,<ir_raw>,<gain>,<integration_time>,<sqm>
```
- `channel` - TSL2591 channel behind the PCA9543A I²C mux (0 or 1)
- `ulux` - Illuminance in microlux (0.000001 lx), integer. For example, `8930185` is 8.93 lx
- `full_raw` - Raw full spectrum sensor reading
- `ir_raw` - Raw infrared sensor reading
- `gain` - Current sensor gain setting
- `integration_time` - Current integration time
- `sqm` - Sky quality in mag/arcsec² (2 decimal places)

**Cloud Detection Data:**
```
$cloud,<sensor_id>,<tl>,<tr>,<bl>,<br>,<center>
```
- `sensor_id` - Which of the two MLX90642 sensors the reading comes from
- `tl`, `tr`, `bl`, `br` - Corner temperatures in °C (top-left, top-right, bottom-left, bottom-right)
- `center` - Center sky temperature in °C

**Environmental Data:**
```
$hygro,<temperature>,<humidity>,<dew_point>
```
- `temperature` - Ambient temperature in °C
- `humidity` - Relative humidity in %
- `dew_point` - Dew point temperature in °C

**Cloud Sensor Metadata:**
```
$cloud_meta,<sensor_id>,<vdd>,<ta>
```
- `sensor_id` - Which of the two MLX90642 sensors
- `vdd` - Sensor supply voltage
- `ta` - Ambient temperature from thermal sensor

### Serial Commands

Send commands via serial (115200 baud) to configure the device:

**Identification:**
- `hello` - Send the `$HELLO` identification message again (it is otherwise sent only once at startup), so a host that connects later can read the model, serial number and firmware version

**Thermal Map:**
- `thrmap_on` - Enable full 32×24 thermal map output
- `thrmap_off` - Disable thermal map output

When enabled, device outputs:
```
$thrmap,<sensor_id>,<pixel0>,<pixel1>,...,<pixel767>
```
768 temperature values in °C (32×24 array), per sensor

**Configuration:**

Configuration is stored persistently in EEPROM and survives power cycles.

- `config_show` - Display current configuration
- `config_save` - Save current configuration to EEPROM
- `config_reset` - Reset configuration to factory defaults

**SQM Calibration:**
- `set sqm_offset <value>` - Set SQM calibration offset (default: 8.5265)
  - This value combines the standard mag zeropoint (12.58) and solid angle correction for the 10° FOV lens
  - Adjust this value to calibrate against a reference SQM meter
  - The calculation uses fixed Pogson's ratio (-2.5) from the magnitude scale

**Alert Configuration:**

The device has a hardware output OUT (open collector, GPIO 27). It is connected to GND only when the sky is clear and the data are valid. Clouds, a fault, start-up, no power and a broken wire all leave it open.

> **Changed meaning:** firmware up to build `bf120f6` worked the other way, OUT was closed when clouds were detected. Check the wiring and the controller settings before you update an installed sensor. The `$alert` message did not change: 1 still means clouds or no valid data.

- `set alert_enabled <0|1>` - Enable (1) or disable (0) the output. A disabled output is always open
- `set alert_cloud_temp <value>` - Threshold of the sky minus ambient temperature in °C (default: -15.0)
- `set alert_cloud_below <0|1>` - Alert when the difference is < threshold (1) or > threshold (0, default). Clouds are warmer than clear sky, so keep 0
- `set alert_light_lux <value>` - Light threshold in lux (default: 10.0)
- `set alert_light_above <0|1>` - Alert when light > threshold (1) or < threshold (0)

**Device Settings:**
- `set device_label <text>` - Set custom device label/location (max 31 chars)

**All-sky calibration constants:**

Geometry of both MLX90642 for the all-sky projection in the viewer (meaning: `sw/amsky_allsky.py`).
Stored in a separate EEPROM block, so `config_reset` does not touch them. The firmware only keeps them
and reports them; it sends them at startup and after `hello`:
```
$ALLSKY,1,<eeprom|default|modified>,overlap=18.000,north_az=0.000,half_x=54.500,half_y=41.500,k_x=0.085,k_y=0.070,s1_tilt=0.000,...
```
- `allsky_get` - Print `$ALLSKY`
- `allsky_set <key> <value>` - Change one constant (RAM only). Keys: `overlap`, `north_az`, `half_x`, `half_y`,
  `k_x`, `k_y`, and per sensor `s1_`/`s2_` + `tilt`, `cross`, `roll`, `point_x`, `point_y` (degrees)
- `allsky_save` - Save to EEPROM
- `allsky_reset` - Restore defaults (RAM only, then `allsky_save`)

The viewer reads and writes them in *All-sky geometry…* (Read from device / Write to device).

**Example Usage:**
```
set alert_enabled 1
set alert_cloud_temp -15.0
set alert_cloud_below 0
config_save
```
This opens the output when the sky is less than 15 °C colder than the ambient air (indicating clouds).

**Modbus RTU (RS-485):**

The same settings, the measured values and the thermal image are available over RS-485, see the [Modbus register map](fw/MODBUS.md).

## Firmware

Pre-built firmware binaries are available:
- **Stable releases**: [Releases page](../../releases)
- **Development builds**: [Actions tab](../../actions)

Firmware files:
- `*.uf2` - For flashing via USB bootloader (drag & drop)
- `*.bin` - Binary for advanced flashing methods
- `*.elf` - Debug symbols
