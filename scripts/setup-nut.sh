#!/usr/bin/env bash
# Set up NUT (Network UPS Tools) in standalone mode for a USB UPS, so `upsc`
# can report load, wattage and voltages. Run with sudo.
#
# - Backs up any existing /etc/nut/*.conf to *.bak-<timestamp>
# - Configures one UPS named "ups" using the usbhid-ups driver (APC, CyberPower, Eaton, ...)
# - Starts the driver, upsd (listening on localhost only) and upsmon, which shuts the
#   machine down when the UPS reports a low battery while on battery power.
set -euo pipefail

if [[ $EUID -ne 0 ]]; then
    echo "Run as root: sudo $0" >&2
    exit 1
fi

UPS_NAME=ups

apt-get install -y nut-server nut-client

stamp=$(date +%Y%m%d-%H%M%S)
for f in nut.conf ups.conf upsd.conf upsd.users upsmon.conf; do
    [[ -f /etc/nut/$f ]] && cp -a "/etc/nut/$f" "/etc/nut/$f.bak-$stamp"
done

password=$(head -c 18 /dev/urandom | base64 | tr -dc 'A-Za-z0-9')

cat > /etc/nut/nut.conf <<EOF
MODE=standalone
EOF

cat > /etc/nut/ups.conf <<EOF
maxretry = 3

[$UPS_NAME]
    driver = usbhid-ups
    port = auto
    desc = "USB UPS"
EOF

cat > /etc/nut/upsd.conf <<EOF
LISTEN 127.0.0.1 3493
LISTEN ::1 3493
EOF

cat > /etc/nut/upsd.users <<EOF
[upsmon]
    password = $password
    upsmon primary
EOF

cat > /etc/nut/upsmon.conf <<EOF
MONITOR $UPS_NAME@localhost 1 upsmon $password primary
MINSUPPLIES 1
SHUTDOWNCMD "/sbin/shutdown -h +0"
POWERDOWNFLAG /etc/killpower
EOF

chown root:nut /etc/nut/*.conf /etc/nut/upsd.users
chmod 640 /etc/nut/*.conf /etc/nut/upsd.users

# Let the driver (running as user "nut") open the USB device without replugging it.
udevadm control --reload-rules
udevadm trigger --subsystem-match=usb --action=add

systemctl enable nut-driver-enumerator.service nut-server.service nut-monitor.service
# The package starts these with its empty default config during install; they fail
# several times and systemd then refuses restarts. Clear that before starting for real.
systemctl reset-failed nut-server.service nut-monitor.service 'nut-driver@*' 2>/dev/null || true
systemctl restart nut-driver-enumerator.service
sleep 2
systemctl restart nut-server.service nut-monitor.service
sleep 3

echo
echo "---- upsc $UPS_NAME@localhost ----"
upsc "$UPS_NAME@localhost" 2>/dev/null || {
    echo "upsc failed; driver log:" >&2
    journalctl -u "nut-driver@$UPS_NAME" -n 30 --no-pager >&2
    exit 1
}
