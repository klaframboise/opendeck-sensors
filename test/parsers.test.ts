// Parsers and helpers, checked against fixed sample input.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { busChipName, evalCompute, parseSensorsConf, stableChipNames } from '../src/sources/hwmon';
import { parseIwLink, parseNetDev, parseWireless } from '../src/sources/net';
import { nutReadings } from '../src/sources/nut';
import { parseLine } from '../src/sources/nvidia';
import { parseCpuFreq, parseLoadavg, parseMeminfo, parseProcStat } from '../src/sources/system';
import type { Reading } from '../src/sources/types';
import { parseUpower } from '../src/sources/upower';
import { deltaSampler, format, formatBps, formatSize, reading } from '../src/sources/util';

const byId = (readings: Reading[]) => new Map(readings.map((r) => [r.id, r]));

describe('util', () => {
    it('formats numbers, bit rates and sizes', () => {
        assert.equal(format(43.04, 1, '°C'), '43.0 °C');
        assert.equal(format(1.5, 2), '1.50');
        assert.equal(formatBps(850), '850 bps');
        assert.equal(formatBps(8_500), '8.50 Kbps');
        assert.equal(formatBps(85_000_000), '85.0 Mbps');
        assert.equal(formatBps(1_240_000_000), '1.24 Gbps');
        assert.equal(formatSize(50 * 2 ** 30), '50.0 GiB');
        assert.equal(formatSize(244 * 2 ** 30), '244 GiB');
        assert.equal(formatSize(1.5 * 2 ** 40), '1.50 TiB');
    });

    it('builds readings and skips non-numbers', () => {
        assert.deepEqual(reading('x/a', 'A', 2, 'V', 1), { id: 'x/a', label: 'A', value: 2, unit: 'V', text: '2.0 V', aliases: undefined });
        assert.equal(reading('x/a', 'A', NaN, 'V', 1), null);
    });

    it('turns counters into rates and reuses a result sampled too soon', () => {
        const rate = deltaSampler((cur: number, prev: number | null, seconds: number) => (cur - (prev ?? 0)) / seconds);
        assert.equal(rate(100, 10_000, 0), 10); // first call: average since boot (100 in 10 s)
        assert.equal(rate(300, 12_000, 0), 100); // 200 in 2 s
        assert.equal(rate(999, 12_100, 0), 100); // 100 ms later: previous result
        assert.equal(rate(500, 14_000, 0), 100); // 200 in 2 s since the last real sample
    });
});

describe('system', () => {
    it('parses /proc/stat', () => {
        const cpus = parseProcStat('cpu  100 0 50 800 50 0 0 0 0 0\ncpu0 50 0 25 400 25 0 0 0 0 0\nintr 1 2 3\n');
        assert.deepEqual(cpus.get('cpu'), { idle: 850, total: 1000 });
        assert.deepEqual(cpus.get('cpu0'), { idle: 425, total: 500 });
        assert.equal(cpus.size, 2);
    });

    it('computes memory like `free`', () => {
        const r = byId(
            parseMeminfo('MemTotal: 16777216 kB\nMemFree: 1048576 kB\nMemAvailable: 8388608 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n'),
        );
        assert.equal(r.get('system/memory/percent')?.value, 50);
        assert.equal(r.get('system/memory/used')?.text, '8.0 GiB');
        assert.equal(r.has('system/swap/percent'), false); // no swap configured
    });

    it('parses load average and clock speeds', () => {
        assert.deepEqual(
            parseLoadavg('0.52 1.04 2.00 1/500 1234\n').map((r) => r.text),
            ['0.52', '1.04', '2.00'],
        );
        const freq = byId(parseCpuFreq('cpu MHz\t\t: 800.000\ncpu MHz\t\t: 4200.000\n'));
        assert.equal(freq.get('system/cpu/mhz-avg')?.value, 2500);
        assert.equal(freq.get('system/cpu/mhz-max')?.value, 4200);
    });
});

describe('net', () => {
    it('parses /proc/net/dev', () => {
        const text =
            'Inter-|   Receive  |  Transmit\n face |bytes packets errs drop fifo frame compressed multicast|bytes packets errs drop fifo colls carrier compressed\n' +
            '  eth0: 1000 10 1 2 0 0 0 0 2000 20 3 4 0 0 0 0\n';
        assert.deepEqual(parseNetDev(text).get('eth0'), {
            rxBytes: 1000,
            rxPackets: 10,
            rxErrors: 1,
            rxDropped: 2,
            txBytes: 2000,
            txPackets: 20,
            txErrors: 3,
            txDropped: 4,
        });
    });

    it('parses Wi-Fi signal and bitrate', () => {
        const wireless =
            'Inter-| sta-|   Quality        |   Discarded packets\n face | tus | link level noise |  nwid  crypt   frag  retry   misc | beacon | 22\n' +
            'wlp5s0: 0000   58.  -52.  -256        0      0      0      0      0        0\n';
        assert.equal(parseWireless(wireless).get('wlp5s0'), -52);
        const iw = parseIwLink('Connected to aa:bb\n\tsignal: -52 dBm\n\trx bitrate: 866.7 MBit/s VHT-MCS 9\n\ttx bitrate: 650.0 MBit/s\n');
        assert.deepEqual(iw, { signal: -52, rxBitrate: 866.7, txBitrate: 650 });
    });
});

describe('nvidia', () => {
    const line =
        '0, GPU-1234, NVIDIA GeForce RTX 3080, 45, N/A, 7, 3, 0, 0, 2048, 8192, 10240, 35.50, 320.00, 30, 210, 210, 405, [Not Supported]';

    it('uses the GPU UUID for ids, with the index as an alias', () => {
        const r = byId(parseLine(line));
        assert.equal(r.get('nvidia-smi/GPU-1234/temperature.gpu')?.text, '45 °C');
        assert.deepEqual(r.get('nvidia-smi/GPU-1234/power.draw')?.aliases, ['nvidia-smi/0/power.draw']);
        assert.equal(r.get('nvidia-smi/GPU-1234/memory.percent')?.value, 20);
    });

    it('skips unsupported fields and malformed lines', () => {
        const ids = parseLine(line).map((x) => x.id);
        assert.ok(!ids.includes('nvidia-smi/GPU-1234/temperature.memory'));
        assert.ok(!ids.includes('nvidia-smi/GPU-1234/clocks.video'));
        assert.deepEqual(parseLine('garbage'), []);
    });
});

describe('nut', () => {
    it('converts units, derives watts and maps status', () => {
        const r = byId(
            nutReadings('ups', {
                'ups.model': 'Back-UPS 1500',
                'battery.charge': '100',
                'battery.runtime': '1800',
                'ups.load': '25',
                'ups.realpower.nominal': '900',
                'ups.status': 'OL CHRG',
            }),
        );
        assert.equal(r.get('nut/ups/battery.runtime')?.text, '30 min');
        assert.equal(r.get('nut/ups/ups.realpower')?.value, 225);
        assert.equal(r.get('nut/ups/ups.status')?.text, 'Charging');
        assert.equal(r.get('nut/ups/battery.charge')?.label, 'Back-UPS 1500 / Battery Charge');
    });

    it('shows the most important status flag', () => {
        const r = byId(nutReadings('ups', { 'ups.status': 'OL OB LB' }));
        assert.equal(r.get('nut/ups/ups.status')?.text, 'Low battery');
        assert.equal(r.get('nut/ups/ups.status')?.value, 1);
    });
});

describe('upower', () => {
    it('uses the serial number for ids and skips the aggregate device', () => {
        const dump = [
            'Device: /org/freedesktop/UPower/devices/ups_hiddev2',
            '  native-path:          hiddev2',
            '  vendor:               American Power Conversion',
            '  model:                Back-UPS XS 1500G',
            '  serial:               3B1234X56789',
            '  ups',
            '    present:             yes',
            '    state:               fully-charged',
            '    percentage:          100%',
            '    time to empty:       52.3 minutes',
            '',
            'Device: /org/freedesktop/UPower/devices/DisplayDevice',
            '  battery',
            '    percentage:          100%',
            '',
        ].join('\n');
        const r = byId(parseUpower(dump));
        assert.equal(r.size, 3);
        assert.equal(r.get('upower/ups:3B1234X56789/percentage')?.value, 100);
        assert.equal(r.get('upower/ups:3B1234X56789/time-to-empty')?.text, '52 min');
        assert.equal(r.get('upower/ups:3B1234X56789/state')?.text, 'Charged');
        assert.deepEqual(r.get('upower/ups:3B1234X56789/percentage')?.aliases, ['upower/ups_hiddev2/percentage']);
    });
});

describe('hwmon', () => {
    it('names chips like libsensors', () => {
        assert.equal(busChipName('nvme', 'pci', '0000:01:00.0'), 'nvme-pci-0100');
        assert.equal(busChipName('amdgpu', 'pci', '0000:0b:00.0'), 'amdgpu-pci-0b00');
        assert.equal(busChipName('spd5118', 'i2c', '7-0053'), 'spd5118-i2c-7-53');
        assert.equal(busChipName('nct6798', 'platform', 'nct6775.672'), 'nct6798-isa-02a0');
        assert.equal(busChipName('coretemp', 'platform', 'coretemp.0'), 'coretemp-isa-0000');
        assert.equal(busChipName('acpitz', 'acpi', 'LNXTHERM:00'), 'acpitz-acpi-0');
        assert.equal(busChipName('x53', 'hid', '0003:1E71:2007.000A'), 'x53-hid-3-a');
        assert.equal(busChipName('drivetemp', 'scsi', '2:0:0:0'), 'drivetemp-scsi-2-0');
        assert.equal(busChipName('nvme', 'pci', 'not-an-address'), null); // keep walking up
        assert.equal(busChipName('x', 'usb', '1-2'), null);
    });

    it('removes runtime-assigned parts of chip names', () => {
        assert.deepEqual(stableChipNames(['coretemp-isa-0000', 'spd5118-i2c-7-53', 'x53-hid-3-a', 'x53-hid-3-b']), [
            'coretemp-isa-0000',
            'spd5118-i2c-53',
            'x53-hid',
            'x53-hid#2',
        ]);
    });

    it('evaluates sensors.conf compute expressions', () => {
        assert.equal(evalCompute('@*(1+120/56)', 1), 1 + 120 / 56);
        assert.equal(evalCompute('-@ + 2', 1), 1);
        assert.ok(Number.isNaN(evalCompute('@*in1', 1))); // other features: unsupported
    });

    it('parses label, compute and ignore statements', () => {
        const [block] = parseSensorsConf('chip "nct6775-*"  # board\n  label in0 "Vcore"\n  compute in1 @*2, @/2\n  ignore fan5\n');
        assert.ok(block.patterns[0].test('nct6775-isa-0290'));
        assert.equal(block.labels.in0, 'Vcore');
        assert.equal(block.computes.in1, '@*2');
        assert.ok(block.ignores.has('fan5'));
    });
});
