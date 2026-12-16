/*
 * Mecha Comet (NXP i.MX8M Plus) flasher.
 *
 * Browser port of what `uuu -b emmc_all flash.bin image.raw` does:
 *
 *  1. Boot ROM stage (WebHID): the i.MX8MP boot ROM in USB serial download
 *     mode enumerates as an HID device (1fc9:0146) speaking "SDPS" (stream
 *     mode). The whole flash.bin is streamed to it in HID output report 2.
 *     The ROM loads SPL; SPL pulls the rest of flash.bin (the U-Boot FIT)
 *     from the same stream through the ROM API, so there is no second HID
 *     stage on the 8MP.
 *  2. U-Boot detects the USB boot and enters `fastboot 0` by itself.
 *  3. Fastboot stage (WebUSB): same command sequence as uuu's built-in
 *     emmc_all script — select the eMMC, write the raw OS image to the whole
 *     device (converted to Android sparse chunks on the fly, like uuu's
 *     -raw2sparse), write flash.bin to the eMMC boot partition and set the
 *     boot partition config.
 */
'use strict';

(function () {
    const ROM_HID_FILTERS = [
        {vendorId: 0x1fc9, productId: 0x0146}, // i.MX8MP boot ROM (SDPS)
    ];
    const FASTBOOT_FILTER = {classCode: 0xff, subclassCode: 0x42, protocolCode: 0x03};

    const MB = 1024 * 1024;
    const USB_CHUNK = 1 * MB;
    // Upper bound for one fastboot download, regardless of max-download-size
    const MAX_SPLIT = 512 * MB;

    // ------------------------------------------------------------------
    // Small helpers
    // ------------------------------------------------------------------

    function $(id) {
        return document.getElementById(id);
    }

    function sleep(ms) {
        return new Promise(function (resolve) {
            setTimeout(resolve, ms);
        });
    }

    // With ?debuglog in the URL the log is also POSTed to /__log on the
    // serving host (for development with a local log-collecting server).
    const remoteLog = new URLSearchParams(location.search).has('debuglog');

    function log(msg) {
        console.log('[comet]', msg);
        if (remoteLog) {
            fetch('/__log', {method: 'POST', body: new Date().toISOString() + ' ' + msg}).catch(function () {});
        }
        const pre = $('comet-log');
        if (pre) {
            pre.textContent += msg + '\n';
            pre.scrollTop = pre.scrollHeight;
        }
    }

    function hex8(n) {
        return n.toString(16).padStart(8, '0');
    }

    function sizeStr(n) {
        if (n >= MB) {
            return (n / MB).toFixed(1) + ' MiB';
        }
        return (n / 1024).toFixed(1) + ' KiB';
    }

    // ------------------------------------------------------------------
    // Boot ROM: SDPS over WebHID
    // ------------------------------------------------------------------

    // i.MX8M boot images start with an IVT: tag 0xD1, length 0x0020 (BE),
    // version 0x40/0x41.
    function checkBootImage(data) {
        if (data.byteLength < 64 || data[0] !== 0xd1 || data[1] !== 0x00 || data[2] !== 0x20 ||
            (data[3] !== 0x40 && data[3] !== 0x41)) {
            throw new Error('The bootloader file does not look like an i.MX8M flash.bin (no IVT header at offset 0).');
        }
        const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
        const bootDataPtr = dv.getUint32(16, true);
        const selfAddr = dv.getUint32(20, true);
        const bd = bootDataPtr - selfAddr;
        if (bd < 0 || bd + 12 > data.byteLength) {
            return data.byteLength;
        }
        const imageStart = dv.getUint32(bd, true);
        const imageSize = dv.getUint32(bd + 4, true);
        // Size of the SPL part as loaded by the ROM
        return imageSize - (selfAddr - imageStart);
    }

    function hidOutputReportSize(device, reportId) {
        for (const c of device.collections || []) {
            for (const r of c.outputReports || []) {
                if (r.reportId !== reportId) continue;
                let bits = 0;
                for (const it of r.items || []) {
                    bits += it.reportSize * it.reportCount;
                }
                if (bits > 0) return bits / 8;
            }
        }
        return 1024;
    }

    async function getRomDevice() {
        if (navigator.hid === undefined) {
            throw new Error('This browser does not support WebHID, which is needed to talk to the i.MX boot ROM. ' +
                'Use a Chromium based browser (Chrome, Edge, Brave, ...).');
        }
        const known = await navigator.hid.getDevices();
        for (const d of known) {
            if (ROM_HID_FILTERS.some(f => f.vendorId === d.vendorId && f.productId === d.productId)) {
                log('Using already permitted boot ROM device ' + d.productName);
                return d;
            }
        }
        const picked = await navigator.hid.requestDevice({filters: ROM_HID_FILTERS});
        if (picked.length === 0) {
            throw new Error('No boot ROM device selected. Is the Comet in USB boot mode and connected?');
        }
        return picked[0];
    }

    async function sdpsBoot(device, data, splSize, progress) {
        if (!device.opened) {
            try {
                await device.open();
            } catch (err) {
                throw new Error('Could not open the boot ROM HID device: ' + err.message +
                    '<br>On Linux this usually means a missing udev rule for hidraw, see the README.');
            }
        }
        const size = hidOutputReportSize(device, 2);
        log('SDPS: streaming ' + sizeStr(data.byteLength) + ' in ' + size + ' byte reports');
        let sent = 0;
        try {
            while (sent < data.byteLength) {
                const pkt = new Uint8Array(size);
                pkt.set(data.subarray(sent, sent + size));
                await device.sendReport(2, pkt);
                sent += size;
                if ((sent / size) % 16 === 0) {
                    progress(Math.min(1, sent / data.byteLength));
                }
            }
        } catch (err) {
            // Once SPL + FIT have been consumed the device goes away; a failure
            // on the last bits is not fatal. A failure inside SPL is.
            if (sent < splSize) {
                throw new Error('Sending the bootloader to the boot ROM failed after ' + sent + ' bytes: ' + err.message);
            }
            log('SDPS: device stopped accepting data at ' + sent + ' of ' + data.byteLength + ' bytes (' + err.message + '), continuing');
        }
        progress(1);
        try {
            await device.close();
        } catch (err) {
            // device is probably already gone
        }
    }

    // ------------------------------------------------------------------
    // Fastboot over WebUSB
    // ------------------------------------------------------------------

    function findFastbootInterface(config) {
        if (!config) return null;
        for (const intf of config.interfaces) {
            for (const alt of intf.alternates) {
                if (alt.interfaceClass === FASTBOOT_FILTER.classCode &&
                    alt.interfaceSubclass === FASTBOOT_FILTER.subclassCode &&
                    alt.interfaceProtocol === FASTBOOT_FILTER.protocolCode) {
                    return {intf: intf, alt: alt};
                }
            }
        }
        return null;
    }

    function isFastbootDevice(device) {
        for (const c of device.configurations || []) {
            if (findFastbootInterface(c) !== null) return true;
        }
        return false;
    }

    class Fastboot {
        constructor(device) {
            this.device = device;
        }

        async open() {
            const d = this.device;
            if (!d.opened) await d.open();
            if (d.configuration === null) await d.selectConfiguration(1);
            let found = findFastbootInterface(d.configuration);
            if (found === null) {
                for (const c of d.configurations) {
                    if (findFastbootInterface(c) !== null) {
                        await d.selectConfiguration(c.configurationValue);
                        found = findFastbootInterface(d.configuration);
                        break;
                    }
                }
            }
            if (found === null) throw new Error('No fastboot interface on this USB device');
            try {
                await d.claimInterface(found.intf.interfaceNumber);
            } catch (err) {
                if (!found.intf.claimed) throw err;
            }
            if (found.alt.alternateSetting !== 0) {
                await d.selectAlternateInterface(found.intf.interfaceNumber, found.alt.alternateSetting);
            }
            for (const ep of found.alt.endpoints) {
                if (ep.type !== 'bulk') continue;
                if (ep.direction === 'in') this.epIn = ep;
                else this.epOut = ep;
            }
            if (!this.epIn || !this.epOut) throw new Error('Fastboot interface has no bulk endpoints');
        }

        async readResponse() {
            for (; ;) {
                const r = await this.device.transferIn(this.epIn.endpointNumber, Math.max(512, this.epIn.packetSize));
                const text = new TextDecoder().decode(r.data);
                const status = text.substring(0, 4);
                const data = text.substring(4);
                if (status === 'INFO' || status === 'TEXT') {
                    log('  ' + data);
                    continue;
                }
                return {status: status, data: data};
            }
        }

        async command(cmd) {
            log('> ' + cmd);
            await this.device.transferOut(this.epOut.endpointNumber, new TextEncoder().encode(cmd));
            return await this.readResponse();
        }

        async okay(cmd) {
            const r = await this.command(cmd);
            if (r.status !== 'OKAY') {
                throw new Error('Fastboot command "' + cmd + '" failed: ' + r.status + ' ' + r.data);
            }
            return r.data;
        }

        async getvar(name) {
            const r = await this.command('getvar:' + name);
            if (r.status !== 'OKAY') return undefined;
            log('  ' + name + ': ' + r.data);
            return r.data;
        }

        // parts: array of Uint8Array, sent back to back as one download
        async download(parts, total, progress) {
            const r = await this.command('download:' + hex8(total));
            if (r.status !== 'DATA') {
                throw new Error('download rejected: ' + r.status + ' ' + r.data);
            }
            // Coalesce into large, packet-aligned transfers
            const staging = new Uint8Array(Math.min(USB_CHUNK, total));
            let fill = 0;
            let sent = 0;
            const flush = async () => {
                await this.device.transferOut(this.epOut.endpointNumber, staging.subarray(0, fill));
                sent += fill;
                fill = 0;
                if (progress) progress(sent / total);
            };
            for (const p of parts) {
                let off = 0;
                while (off < p.byteLength) {
                    const n = Math.min(staging.byteLength - fill, p.byteLength - off);
                    staging.set(p.subarray(off, off + n), fill);
                    fill += n;
                    off += n;
                    if (fill === staging.byteLength) await flush();
                }
            }
            if (fill > 0) await flush();
            const done = await this.readResponse();
            if (done.status !== 'OKAY') {
                throw new Error('download failed: ' + done.status + ' ' + done.data);
            }
        }
    }

    function waitForFastboot(onNeedPermission) {
        return new Promise(function (resolve) {
            let finished = false;
            const finish = function (dev) {
                if (finished) return;
                finished = true;
                clearInterval(timer);
                navigator.usb.removeEventListener('connect', onConnect);
                resolve(dev);
            };
            const onConnect = function (ev) {
                if (isFastbootDevice(ev.device)) finish(ev.device);
            };
            navigator.usb.addEventListener('connect', onConnect);
            const started = Date.now();
            let asked = false;
            const timer = setInterval(async function () {
                const devs = await navigator.usb.getDevices();
                for (const d of devs) {
                    if (isFastbootDevice(d)) {
                        finish(d);
                        return;
                    }
                }
                if (!asked && Date.now() - started > 4000) {
                    asked = true;
                    onNeedPermission(finish);
                }
            }, 500);
        });
    }

    // ------------------------------------------------------------------
    // Raw image -> Android sparse splits (like uuu -raw2sparse / img2simg)
    // ------------------------------------------------------------------

    const SPARSE_MAGIC = 0xed26ff3a;
    const BLK = 4096;
    const FILE_HDR = 28;
    const CHUNK_HDR = 12;
    const CHUNK_RAW = 0xcac1;
    const CHUNK_FILL = 0xcac2;
    const CHUNK_SKIP = 0xcac3;
    const READ_BUF = 8 * MB;

    function fileHeader(totalBlocks, totalChunks) {
        const b = new Uint8Array(FILE_HDR);
        const v = new DataView(b.buffer);
        v.setUint32(0, SPARSE_MAGIC, true);
        v.setUint16(4, 1, true);
        v.setUint16(6, 0, true);
        v.setUint16(8, FILE_HDR, true);
        v.setUint16(10, CHUNK_HDR, true);
        v.setUint32(12, BLK, true);
        v.setUint32(16, totalBlocks, true);
        v.setUint32(20, totalChunks, true);
        v.setUint32(24, 0, true);
        return b;
    }

    function chunkHeader(type, blocks, dataBytes, fillValue) {
        const b = new Uint8Array(CHUNK_HDR + (type === CHUNK_FILL ? 4 : 0));
        const v = new DataView(b.buffer);
        v.setUint16(0, type, true);
        v.setUint16(2, 0, true);
        v.setUint32(4, blocks, true);
        v.setUint32(8, CHUNK_HDR + dataBytes, true);
        if (type === CHUNK_FILL) v.setUint32(12, fillValue, true);
        return b;
    }

    // Returns the repeated 32-bit value if the block is uniform, else null
    function uniformValue(words, start) {
        const v = words[start];
        const end = start + BLK / 4;
        for (let i = start + 1; i < end; i++) {
            if (words[i] !== v) return null;
        }
        return v;
    }

    function buildSplit(startBlock, chunks) {
        const parts = [];
        let blocks = 0;
        for (const c of chunks) blocks += c.blocks;
        const lead = startBlock > 0 ? 1 : 0;
        parts.push(fileHeader(startBlock + blocks, chunks.length + lead));
        if (lead) parts.push(chunkHeader(CHUNK_SKIP, startBlock, 0));
        for (const c of chunks) {
            if (c.type === CHUNK_FILL) {
                parts.push(chunkHeader(CHUNK_FILL, c.blocks, 4, c.value));
            } else {
                parts.push(chunkHeader(CHUNK_RAW, c.blocks, c.blocks * BLK));
                for (const d of c.data) parts.push(d);
            }
        }
        let bytes = 0;
        for (const p of parts) bytes += p.byteLength;
        return {parts: parts, bytes: bytes, startBlock: startBlock, blocks: blocks};
    }

    /*
     * Reads a byte stream of a raw disk image and yields sparse images, each
     * at most maxBytes long, that together cover the whole image. Each split
     * starts with a skip chunk up to its first block, so they can be flashed
     * one after another to the same partition.
     */
    async function* sparseSplits(stream, maxBytes) {
        const reader = stream.getReader();
        let block = 0;
        let splitStart = 0;
        let chunks = [];
        let cur = null;
        let bytes = FILE_HDR;
        let eof = false;
        let carry = null;

        while (!eof) {
            // Fill an aligned buffer with whole blocks
            const buf = new Uint8Array(READ_BUF);
            let len = 0;
            if (carry !== null) {
                buf.set(carry);
                len = carry.byteLength;
                carry = null;
            }
            while (len < READ_BUF) {
                const {done, value} = await reader.read();
                if (done) {
                    eof = true;
                    break;
                }
                let v = value;
                const room = READ_BUF - len;
                if (v.byteLength > room) {
                    carry = v.slice(room);
                    v = v.subarray(0, room);
                }
                buf.set(v, len);
                len += v.byteLength;
            }
            let usable = len - (len % BLK);
            if (eof && len % BLK !== 0) {
                // Final partial block, zero padded (buf is zero initialised)
                usable = len + (BLK - (len % BLK));
            } else if (len % BLK !== 0) {
                const tail = buf.slice(usable, len);
                carry = carry === null ? tail : concat(tail, carry);
            }
            const words = new Uint32Array(buf.buffer, 0, usable / 4);

            for (let off = 0; off < usable; off += BLK) {
                const fill = uniformValue(words, off / 4);
                let need;
                if (fill !== null) {
                    need = (cur && cur.type === CHUNK_FILL && cur.value === fill) ? 0 : CHUNK_HDR + 4;
                } else {
                    need = (cur && cur.type === CHUNK_RAW) ? BLK : CHUNK_HDR + BLK;
                }
                if (bytes + need > maxBytes && chunks.length > 0) {
                    yield buildSplit(splitStart, chunks);
                    splitStart = block;
                    chunks = [];
                    cur = null;
                    bytes = FILE_HDR + CHUNK_HDR;
                    need = fill !== null ? CHUNK_HDR + 4 : CHUNK_HDR + BLK;
                }
                if (fill !== null) {
                    if (need === 0) {
                        cur.blocks++;
                    } else {
                        cur = {type: CHUNK_FILL, value: fill, blocks: 1};
                        chunks.push(cur);
                    }
                } else {
                    if (need === BLK) {
                        const last = cur.data[cur.data.length - 1];
                        if (last.buffer === buf.buffer && last.byteOffset + last.byteLength === off) {
                            cur.data[cur.data.length - 1] = buf.subarray(last.byteOffset, off + BLK);
                        } else {
                            cur.data.push(buf.subarray(off, off + BLK));
                        }
                        cur.blocks++;
                    } else {
                        cur = {type: CHUNK_RAW, blocks: 1, data: [buf.subarray(off, off + BLK)]};
                        chunks.push(cur);
                    }
                }
                bytes += need;
                block++;
            }
        }
        if (chunks.length > 0) {
            yield buildSplit(splitStart, chunks);
        }
    }

    function concat(a, b) {
        const r = new Uint8Array(a.byteLength + b.byteLength);
        r.set(a);
        r.set(b, a.byteLength);
        return r;
    }

    // Wraps a stream and reports how many bytes passed through it
    function countingStream(stream, onBytes) {
        const reader = stream.getReader();
        let total = 0;
        return new ReadableStream({
            async pull(controller) {
                const {done, value} = await reader.read();
                if (done) {
                    controller.close();
                    return;
                }
                total += value.byteLength;
                onBytes(total);
                controller.enqueue(value);
            }
        });
    }

    // ------------------------------------------------------------------
    // UI / flashing sequence
    // ------------------------------------------------------------------

    function addStep(name, withProgress) {
        const li = document.createElement('LI');
        li.textContent = name;
        li.classList.add('comet-pending');
        let progress = null;
        if (withProgress) {
            progress = document.createElement('PROGRESS');
            progress.max = 1;
            progress.value = 0;
            li.appendChild(document.createElement('BR'));
            li.appendChild(progress);
        }
        $('comet-steps').appendChild(li);
        return {
            li: li,
            progress: function (v) {
                if (progress) progress.value = v;
            },
            note: function (text) {
                let span = li.querySelector('.comet-note');
                if (!span) {
                    span = document.createElement('SPAN');
                    span.classList.add('comet-note');
                    li.insertBefore(span, li.querySelector('br'));
                }
                span.textContent = ' — ' + text;
            },
        };
    }

    async function runStep(step, fn) {
        step.li.classList.remove('comet-pending');
        step.li.classList.add('comet-active');
        try {
            const r = await fn(step);
            step.li.classList.remove('comet-active');
            step.li.classList.add('comet-done');
            step.progress(1);
            return r;
        } catch (err) {
            step.li.classList.remove('comet-active');
            step.li.classList.add('comet-failed');
            throw err;
        }
    }

    function cometError(msg) {
        log('ERROR (shown on page): ' + String(msg).replace(/<[^>]+>/g, ''));
        const div = $('comet-error');
        div.classList.add('error');
        div.innerHTML = msg;
    }

    async function readFile(file) {
        return new Uint8Array(await file.arrayBuffer());
    }

    async function startFlash() {
        const startBtn = $('comet-start');
        const mode = $('comet-mode').value;
        const writeBootloader = $('comet-write-bootloader').checked;
        const blFile = $('comet-bootloader').files[0];
        const imgFile = $('comet-image').files[0];

        $('comet-error').innerHTML = '';
        $('comet-error').classList.remove('error');
        $('comet-done').style.display = 'none';

        if (!imgFile) {
            cometError('Pick an OS image (.raw from mecha-make) first.');
            return;
        }
        if (mode === 'fastboot' && navigator.hid !== undefined) {
            const inRom = (await navigator.hid.getDevices()).some(d =>
                ROM_HID_FILTERS.some(f => f.vendorId === d.vendorId && f.productId === d.productId));
            if (inRom) {
                cometError('The Comet is in USB boot mode (boot ROM), not in fastboot. ' +
                    'Set <i>Device state</i> to <i>USB boot mode (boot switch)</i>.');
                return;
            }
        }
        if ((mode === 'usbboot' || writeBootloader) && !blFile) {
            cometError('Pick the bootloader (flash.bin) first.');
            return;
        }

        startBtn.disabled = true;
        window.cometActive = true;
        $('comet-steps').innerHTML = '';
        $('comet-log').textContent = '';

        const sRom = mode === 'usbboot' ? addStep('Load U-Boot over USB (boot ROM)', true) : null;
        const sFb = addStep(mode === 'usbboot' ? 'Wait for U-Boot fastboot' : 'Connect to U-Boot fastboot', false);
        const sMmc = addStep('Select eMMC', false);
        const sImg = addStep('Flash OS image (' + imgFile.name + ', ' + sizeStr(imgFile.size) + ')', true);
        const sBl = writeBootloader ? addStep('Flash bootloader to eMMC boot partition', true) : null;
        const sCfg = writeBootloader ? addStep('Configure eMMC boot', false) : null;

        log('Mode: ' + mode + ', image: ' + imgFile.name + ' (' + imgFile.size + ' bytes), write bootloader: ' +
            (writeBootloader ? 'yes' : 'no'));

        let usbDevice = null;
        try {
            let bootloader = null;
            let splSize = 0;
            if (blFile) {
                bootloader = await readFile(blFile);
                splSize = checkBootImage(bootloader);
                log('Bootloader ' + blFile.name + ': ' + sizeStr(bootloader.byteLength) + ', SPL ' + sizeStr(splSize));
            }

            if (sRom) {
                // Must run first: may need the user activation from the click
                const rom = (romDevice !== null) ? romDevice : await getRomDevice();
                await runStep(sRom, async function (step) {
                    await sdpsBoot(rom, bootloader, splSize, step.progress);
                });
                romDevice = null;
                setDeviceStatus('booted into U-Boot', true);
            }

            usbDevice = await runStep(sFb, async function (step) {
                const btn = $('comet-fastboot-access');
                const dev = await waitForFastboot(function (resolve) {
                    step.note('if the browser has not seen this device before, click "Give access to fastboot device"');
                    btn.style.display = 'inline-block';
                    btn.onclick = async function () {
                        try {
                            const d = await navigator.usb.requestDevice({filters: [FASTBOOT_FILTER]});
                            resolve(d);
                        } catch (err) {
                            log('No fastboot device picked: ' + err.message);
                        }
                    };
                });
                btn.style.display = 'none';
                const fb = new Fastboot(dev);
                await fb.open();
                await fb.getvar('version');
                await fb.getvar('product');
                step.note(dev.productName || 'connected');
                return fb;
            });
            const fb = usbDevice;

            // U-Boot answers "0x%08x"; other implementations may use decimal
            const rawMax = (await fb.getvar('max-download-size')) || '';
            let maxDl = /^[0-9]+$/.test(rawMax) ? parseInt(rawMax, 10) : parseInt(rawMax, 16);
            if (isNaN(maxDl) || maxDl <= 0) maxDl = 64 * MB;
            log('max-download-size: ' + sizeStr(maxDl));
            // Don't trust the advertised size: mainline U-Boot 2026.07 for the
            // Comet advertises 1 GiB but resets the board after ~930 MiB.
            if (maxDl > MAX_SPLIT) {
                maxDl = MAX_SPLIT;
                log('using ' + sizeStr(maxDl) + ' chunks');
            }

            await runStep(sMmc, async function () {
                await fb.okay('UCmd:setenv fastboot_dev mmc');
                await fb.okay('UCmd:setenv mmcdev ${emmc_dev}');
                await fb.okay('UCmd:mmc dev ${emmc_dev}');
            });

            await runStep(sImg, async function (step) {
                let stream = countingStream(imgFile.stream(), function (n) {
                    step.progress(n / imgFile.size);
                });
                if (imgFile.name.endsWith('.xz')) {
                    stream = new xzwasm.XzReadableStream(stream);
                }
                let n = 0;
                for await (const split of sparseSplits(stream, maxDl)) {
                    n++;
                    step.note('chunk ' + n + ' (' + sizeStr(split.bytes) + ', blocks ' + split.startBlock + '+' + split.blocks + ')');
                    await fb.download(split.parts, split.bytes, null);
                    await fb.okay('flash:all');
                }
                step.note(n + ' chunks written');
            });

            if (sBl) {
                await runStep(sBl, async function (step) {
                    await fb.download([bootloader], bootloader.byteLength, step.progress);
                    await fb.okay('flash:bootloader');
                });
                await runStep(sCfg, async function () {
                    // Verbatim from uuu's built-in emmc_all script (uuu 1.4/1.5,
                    // `uuu -bshow emmc_all`): enable boot from the eMMC boot
                    // partition. Newer uuu also runs `mmc bootbus ... 2 2 1`,
                    // which the Comet's eMMC rejects, so it is not done here.
                    await fb.okay('UCmd:if env exists emmc_ack; then ; else setenv emmc_ack 0; fi;');
                    await fb.okay('UCmd:mmc partconf ${emmc_dev} ${emmc_ack} 1 0');
                });
            }

            log('Done.');
            $('comet-done').style.display = 'block';
        } catch (err) {
            console.error(err);
            log('ERROR: ' + (err && err.message));
            cometError((err && err.message) || String(err));
        } finally {
            $('comet-fastboot-access').style.display = 'none';
            startBtn.disabled = false;
            window.cometActive = false;
        }
    }

    let romDevice = null;

    function setDeviceStatus(text, ok) {
        const el = $('comet-device-status');
        el.textContent = text;
        el.classList.toggle('ok', !!ok);
    }

    async function connectDevice() {
        $('comet-error').innerHTML = '';
        $('comet-error').classList.remove('error');
        try {
            if ($('comet-mode').value === 'usbboot') {
                if (navigator.hid === undefined) {
                    throw new Error('This browser has no WebHID support. Use Google Chrome or another Chromium based browser.');
                }
                const picked = await navigator.hid.requestDevice({filters: ROM_HID_FILTERS});
                if (picked.length === 0) {
                    setDeviceStatus('not connected — no device selected. Is the Comet powered on in USB boot mode?');
                    return;
                }
                romDevice = picked[0];
                log('Selected boot ROM device: ' + romDevice.productName);
                setDeviceStatus('connected: ' + (romDevice.productName || 'i.MX boot ROM') + ' (USB boot mode)', true);
            } else {
                const dev = await navigator.usb.requestDevice({filters: [FASTBOOT_FILTER]});
                log('Selected fastboot device: ' + dev.productName);
                setDeviceStatus('connected: ' + (dev.productName || 'fastboot device') + ' (fastboot)', true);
            }
        } catch (err) {
            log('Connect: ' + err.message);
            setDeviceStatus('not connected (' + err.message + ')');
        }
    }

    async function refreshDeviceStatus() {
        if ($('comet-mode').value === 'usbboot' && navigator.hid !== undefined) {
            const known = await navigator.hid.getDevices();
            romDevice = known.find(d => ROM_HID_FILTERS.some(f => f.vendorId === d.vendorId && f.productId === d.productId)) || null;
            if (romDevice !== null) {
                setDeviceStatus('connected: ' + (romDevice.productName || 'i.MX boot ROM') + ' (USB boot mode)', true);
            } else {
                setDeviceStatus('not connected');
            }
        } else if (navigator.usb !== undefined) {
            const known = await navigator.usb.getDevices();
            const fb = known.find(isFastbootDevice);
            setDeviceStatus(fb ? 'connected: ' + (fb.productName || 'fastboot device') + ' (fastboot)' : 'not connected', !!fb);
        }
    }

    function updateMode() {
        refreshDeviceStatus();
        const usbboot = $('comet-mode').value === 'usbboot';
        $('comet-howto-usbboot').style.display = usbboot ? '' : 'none';
        $('comet-howto-fastboot').style.display = usbboot ? 'none' : '';
    }

    document.addEventListener('DOMContentLoaded', function () {
        if (!$('comet')) return;
        log('Page loaded (' + navigator.userAgent.replace(/^.*(Chrome\/[0-9.]+).*$/, '$1') +
            ', WebUSB: ' + (navigator.usb !== undefined) + ', WebHID: ' + (navigator.hid !== undefined) + ')');
        if (navigator.usb === undefined) {
            $('nosupport').style.display = 'block';
            return;
        }
        $('comet').style.display = 'block';
        if (navigator.hid === undefined) {
            $('comet-nohid').style.display = 'block';
            $('comet-mode').value = 'fastboot';
        }
        $('comet-mode').addEventListener('change', updateMode);
        updateMode();
        $('comet-start').addEventListener('click', startFlash);
        $('comet-connect').addEventListener('click', connectDevice);
        if (navigator.hid !== undefined) {
            navigator.hid.addEventListener('connect', refreshDeviceStatus);
            navigator.hid.addEventListener('disconnect', function () {
                if (!window.cometActive) refreshDeviceStatus();
            });
        }
    });

    // Exposed for testing in the console / node
    window.cometFlasher = {sparseSplits: sparseSplits, checkBootImage: checkBootImage};
})();
