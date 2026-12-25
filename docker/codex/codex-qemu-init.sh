#!/bin/sh
if [ "${SD_QEMU_SWITCHED_ROOT:-}" != "1" ]; then
  /bin/busybox mount -t devtmpfs devtmpfs /dev
  exec </dev/console >/dev/console 2>&1
  set -eu
  /bin/busybox mkdir /newroot
  /bin/busybox mount -t tmpfs tmpfs /newroot
  /bin/busybox cp -a /bin /etc /lib /lib64 /usr /workspace /init /newroot/
  /bin/busybox mkdir -p /newroot/dev /newroot/proc /newroot/tmp
  /bin/busybox mount --move /dev /newroot/dev
  export SD_QEMU_SWITCHED_ROOT=1
  exec /bin/busybox switch_root /newroot /init
fi
exec </dev/console >/dev/console 2>&1
set -eu
/bin/busybox mount -t proc proc /proc
/bin/busybox mkdir -p /home/node/out
/bin/busybox chown -R 1000:1000 /home/node
/bin/busybox chmod 1777 /tmp
/bin/busybox ip link set lo up
export HOME=/home/node SD_OUT=/home/node/out TMPDIR=/tmp
if [ -f /etc/server-debugger-codex-version ]; then
  CODEX_VERSION=$(/bin/busybox cat /etc/server-debugger-codex-version)
  export CODEX_VERSION
fi
cd /workspace
result=0
/bin/busybox timeout 65 /usr/local/bin/node -e '
  process.setgroups([1000]);
  process.setgid(1000);
  process.setuid(1000);
  process.execve(process.execPath, [process.execPath, "tests/fixtures/codex/qemu.js"], process.env);
' || result=$?
printf '\nT30_GUEST_RESULT=%s\n' "$result"
/bin/busybox poweroff -f
