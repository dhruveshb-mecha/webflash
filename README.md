# WebFlash

This is a WebUSB based Nura flasher. It tries to guess which device is
attached by probing fastboot and shows a dropdown if the result is inconclusive.

The images are fetched from images.nura.eco and decompressed with xzwasm.

## License

This code is licensed as GPL3

It uses the sparse file decoder/encoder from [fastboot.js](https://github.com/kdrag0n/fastboot.js)
and [xzwasm](https://github.com/SteveSanderson/xzwasm) for uncompressing the .xz images.

## Mecha Comet (NXP i.MX8M Plus)

The "Mecha Comet" section flashes a raw Mechanix OS image (as produced by
mecha-make) to the Comet's eMMC. It does the same as
`uuu -b emmc_all flash.bin mechanix-os.raw`:

1. With the boot switch set to USB boot, the i.MX8MP boot ROM shows up as an HID
   device (`1fc9:0146`). `flash.bin` is streamed to it over **WebHID** (SDPS
   stream mode); SPL pulls U-Boot from the same stream via the ROM API.
2. U-Boot detects the USB boot and starts fastboot on its own.
3. Over **WebUSB** fastboot it selects the eMMC (`UCmd:mmc dev ${emmc_dev}`),
   writes the image to the `all` partition (the raw image is converted to
   Android sparse chunks in the browser, like `uuu -raw2sparse`), writes
   `flash.bin` to `bootloader` and enables eMMC boot with `mmc partconf`.

Both files are picked locally; nothing is downloaded. `.raw.xz` images are also
accepted. A Chromium-based browser is required (WebHID + WebUSB).

### Linux permissions

The browser needs access to both the USB device and the boot ROM's hidraw node.
If uuu already works without sudo the USB side is fine; the hidraw node needs an
extra rule, e.g. `/etc/udev/rules.d/70-mecha-comet.rules`:

```
SUBSYSTEM=="usb", ATTRS{idVendor}=="1fc9", TAG+="uaccess"
KERNEL=="hidraw*", ATTRS{idVendor}=="1fc9", TAG+="uaccess"
```

then `sudo udevadm control --reload && sudo udevadm trigger` and replug.

For the Chromium snap also run:

```
sudo snap connect chromium:raw-usb
sudo snap connect chromium:hidraw
```

WebUSB/WebHID only work on `https://` or `http://localhost`, e.g.
`python3 -m http.server 8000` in this directory and open
http://localhost:8000.
