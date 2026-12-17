# ELRSBuddy

A browser-based tool for flashing ExpressLRS receivers through a flight controller's
serial passthrough. Works in Chrome or Edge on Windows, macOS, Linux and Android, and
installs as an offline app. Nothing is uploaded anywhere: all USB traffic stays in the
browser. Sibling of [STM32Buddy](https://github.com/NOSDracing/STM32Buddy).

| Receiver | Bootloader entry | Flashing | File |
|---|---|---|---|
| ESP32 / ESP32-C3 / ESP32-S3 | CRSF `bl` command → ROM download mode | esptool-js, app at 0x10000 | ELRS `firmware.bin` |
| ESP8285 / ESP8266 | CRSF `bl` command → ROM download mode | esptool-js, full image at 0x0 | ELRS `firmware.bin` (or `.bin.gz`) |
| STM32 | CRSF `bl` command → ELRS serial bootloader | XMODEM-CRC | ELRS app-only `.bin` |

| FC firmware | How passthrough is opened | FC settings changed |
|---|---|---|
| ArduPilot | MAVLink parameters `SERIAL_PASS1/2`, `SERIAL_PASSTIMO` | Yes: saved first, restored and verified after |
| Betaflight / INAV (beta) | CLI `serialpassthrough <port> 420000` | No |

Firmware files are chosen by the user and built or downloaded outside this project
(ExpressLRS Configurator or Web Flasher).

## ArduPilot flow

1. Connect over MAVLink on the FC's USB port. Read `SERIAL1..9_PROTOCOL` and pick the
   port set to RC input (23). Also read its `_BAUD` and `_OPTIONS`, and `SERIAL_PASS1`,
   `SERIAL_PASS2`, `SERIAL_PASSTIMO`.
2. Save the original value of every parameter about to change (browser localStorage,
   downloadable as a session file) **before** changing anything.
3. Free the port from RC input: `SERIALn_PROTOCOL` → MAVLink2 (or None),
   `SERIALn_BAUD` → 420, `SERIAL_PASS1` → 0 (USB), `SERIAL_PASSTIMO` → the timeout
   (default 20 s, minimum 10 s), then reboot so the protocol change takes effect. The app
   reconnects to the same USB device by itself.
4. `SERIAL_PASS2` → n. One second later ArduPilot relays USB ↔ SERIALn. ArduPilot
   4.x copies the USB host's baud and parity to SERIALn, so the app opens USB at 420000.
   The app checks that MAVLink stops on this USB port (proof that passthrough took it).
5. Send ExpressLRS's reboot-to-bootloader frame (`EC 04 32 'b' 'l' crc8`), then flash:
   * ESP: ROM training bytes + frame, then esptool-js with no reset lines, one baud rate
     for the whole session and 2 KB RAM/flash blocks (as ExpressLRS's own passthrough
     flashing does). Chip is checked against the file before writing; MD5 verify after.
     ESP32-C3/S3 are restarted with a watchdog reset, ESP8285 with a soft reset.
   * STM32: wait for the ELRS bootloader prompt, answer `bbbbbb`, wait for `CCC`, send
     the image over XMODEM-CRC (NAKs and timeouts are retried).
6. Go quiet. After `SERIAL_PASSTIMO` seconds without USB data ArduPilot ends passthrough
   by itself and MAVLink comes back.
7. Write the saved values back, read them back to verify, clear the session, reboot.

If anything fails after a parameter has changed, the app waits for MAVLink and restores
automatically. If that is impossible (cable pulled, tab closed), the saved session stays
in the browser. The **Restore** tab puts it back on the next connection, and a session file
can be downloaded or loaded on another device.

## Safety checks

- Refuses to run while the vehicle is armed (heartbeat `SAFETY_ARMED` flag)
- Shows a table of every parameter change (now → during) before starting
- Warns when the chosen port isn't RC input, or is configured half-duplex or inverted
- ESP: image magic, chip ID in the image header vs the chip esptool detects (mismatch =
  nothing written), merged-image detection, size limit, MD5 verify after writing
- STM32: Cortex-M vector table check; images whose reset vector sits at the start of flash
  (i.e. that include a bootloader) are blocked; ELRS config block presence
- Shows the ELRS product name and options (binding UID, UART baud, domain) read from the file
- Logs the target name the receiver reports when it enters its bootloader
- Screen kept awake and page-close warning shown while busy
- Session file loader only accepts `SERIAL*` parameters

## Layout

```
elrsbuddy/
├── index.html
├── sw.js                 service worker (offline / install). Must stay at the root.
├── src/
│   ├── css/style.css
│   ├── js/
│   │   ├── app.js        UI
│   │   ├── serial.js     Web Serial + WebUSB CDC-ACM (SerialPort-shaped, so esptool-js runs on both), Link
│   │   ├── mavlink.js    MAVLink 1/2 parser, params, reboot
│   │   ├── ardupilot.js  scan, passthrough flow, restore
│   │   ├── betaflight.js CLI probe + serialpassthrough (beta)
│   │   ├── journal.js    saved session (original values)
│   │   ├── elrs.js       ELRS bootloader entry (ESP and STM32)
│   │   ├── espflash.js   esptool-js wrapper
│   │   ├── xmodem.js     XMODEM sender
│   │   ├── firmware.js   file detection and checks
│   │   ├── rx.js         picks the ESP or STM32 path
│   │   └── md5.js
│   ├── vendor/esptool-js/  esptool-js 0.6.0 bundle (Apache-2.0, includes pako)
│   ├── fonts/            Michroma + Jost (SIL OFL)
│   ├── icons/
│   └── manifest.webmanifest
└── tests/                Node tests + hardware simulators
```

No build step. Serve the folder as static files.

## Hosting

USB access needs HTTPS (or `localhost`). GitHub Pages works as is. Local testing:

```
cd elrsbuddy
python3 -m http.server 8000      # then open http://localhost:8000
```

When you deploy changes, bump `VERSION` in `sw.js` and `APP_VERSION` in `src/js/app.js`.

## Platform notes

- **Windows / macOS / Linux:** Web Serial, no driver needed for ArduPilot/Betaflight USB.
  On Linux stop ModemManager if the port is grabbed.
- **Android:** Chrome + OTG cable. Uses a built-in WebUSB CDC-ACM driver (the same
  SerialPort interface is handed to esptool-js). After the FC reboots the app finds the
  re-enumerated device itself; if Android shows the USB prompt again, allow it.
- Connect to the FC's first USB serial port (SERIAL0). On H7 boards the second one is SLCAN.

## Tests

```
node tests/run.mjs          # everything
node tests/unit.mjs         # CRCs, MD5, MAVLink framing, firmware detection, session files
node tests/flow_sim.mjs     # ArduPilot flow vs a simulated FC + ELRS STM32 bootloader (Web Serial)
node tests/usb_sim.mjs      # same flow over the WebUSB CDC driver, plus esptool-js on that driver
```

The simulated FC implements ArduPilot's passthrough behaviour (1 s start delay, USB
baud/parity copied to the target port, timeout on USB silence, `SERIAL_PASS2` reset on
reboot). The flow tests cover a corrupted XMODEM block, a dead receiver (automatic
restore), an interrupted session (restore from the saved session) and an armed vehicle.
ESP flashing is not simulated (esptool-js itself is tested by Espressif); the WebUSB test
checks that esptool-js's Transport runs correctly on the WebUSB driver.
