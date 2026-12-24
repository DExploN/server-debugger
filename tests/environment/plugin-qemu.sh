#!/bin/sh
# Run in the offline T26 image derived from the T30 QEMU probe.
set -eu
test "$(id -u)" -ne 0
test "$(id -u):$(id -g)" = "$(stat -c '%u:%g' "$SD_OUT")"
work=$(mktemp -d "$SD_OUT/plugin-qemu-XXXXXX")
guest="$work/root"
mkdir -p "$guest/bin" "$guest/dev" "$guest/proc" "$guest/etc" "$guest/tmp" "$guest/workspace"
cp /bin/busybox "$guest/bin/busybox"
ln -s busybox "$guest/bin/sh"
mkdir -p "$guest/usr/local/bin"
cp /usr/local/bin/node "$guest/usr/local/bin/node"
ldd /usr/local/bin/node | awk '/=> \/|^[[:space:]]*\/.*ld-linux/ {
  for(i=1;i<=NF;i++) if($i ~ /^\//) {print $i;break}
}' | while IFS= read -r path; do
  mkdir -p "$guest$(dirname "$path")"
  cp -L "$path" "$guest$path"
done
for path in src/host/plugins/runtime.ts src/contracts/plugin-runtime.ts tests/fixtures/plugins/qemu.ts; do
  mkdir -p "$guest/workspace/$(dirname "$path")"
  cp "$path" "$guest/workspace/$path"
done
mkdir -p "$guest/workspace/dist/workers"
cp "$SD_OUT/dist/workers/index.cjs" "$SD_OUT/dist/workers/sandbox.node" \
  "$SD_OUT/dist/workers/plugin-launcher" "$guest/workspace/dist/workers/"
printf '{"type":"module"}\n' > "$guest/workspace/package.json"
printf 'root:x:0:0:root:/:/bin/sh\nnode:x:1000:1000:Node:/home/node:/bin/sh\n' > "$guest/etc/passwd"
printf 'root:x:0:\nnode:x:1000:\n' > "$guest/etc/group"
sed -e 's@tests/fixtures/codex/qemu.js@--experimental-transform-types", "tests/fixtures/plugins/qemu.ts@' \
    -e 's/T30_GUEST_RESULT/T26_GUEST_RESULT/' \
    tests/environment/codex-qemu-init.sh > "$guest/init"
chmod 755 "$guest/init"
(cd "$guest" && find . -print0 | cpio --null --create --format=newc --owner=0:0 --quiet) | gzip -1 > "$work/guest.cpio.gz"
timeout 120 qemu-system-x86_64 -machine pc,accel=tcg -cpu max -m 1024 -smp 2 \
  -no-user-config -nodefaults -nic none -display none -serial stdio -no-reboot \
  -kernel /vmlinuz -initrd "$work/guest.cpio.gz" \
  -append 'console=ttyS0 quiet panic=1 rootfstype=ramfs init=/init' 2>&1 | tee "$work/guest.log"
tr -d '\r' < "$work/guest.log" | grep -Fx 'T26_GUEST_RESULT=0'
