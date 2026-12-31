#!/bin/sh
# Run from the QEMU snapshot controller in the isolated guest runner.
set -eu
test "$(id -u)" -ne 0
test "$(id -u):$(id -g)" = "$SD_QEMU_RUNNER_USER"
work=$(mktemp -d "$SD_OUT/codex-qemu-XXXXXX")
guest="$work/root"
mkdir -p "$guest/usr/bin" "$guest/usr/lib" "$guest/usr/lib64" "$guest/dev" "$guest/proc" "$guest/etc" "$guest/tmp" "$guest/workspace"
for name in bin lib lib64; do
  ln -s "usr/$name" "$guest/$name"
done
cp /bin/busybox "$guest/bin/busybox"
ln -s busybox "$guest/bin/sh"
for path in /usr/bin/ssh /usr/bin/scp /usr/bin/sftp /usr/local/bin/node /usr/bin/bwrap /usr/lib/server-debugger/codex; do
  mkdir -p "$guest$(dirname "$path")"
  cp "$path" "$guest$path"
done
ldd /usr/bin/ssh /usr/bin/scp /usr/bin/sftp /usr/local/bin/node | awk '/=> \/|^[[:space:]]*\/.*ld-linux/ {
  for(i=1;i<=NF;i++) if($i ~ /^\//) {print $i;break}
}' | while IFS= read -r path; do
  mkdir -p "$guest$(dirname "$path")"
  cp -L "$path" "$guest$path"
done
pnpm exec tsc --target ES2024 --module ES2022 --moduleResolution Bundler --lib ES2024 --types node --strict \
  --rootDir . --outDir "$guest/workspace" src/host/codex/runtime.ts tests/fixtures/codex/qemu.ts tests/fixtures/codex/project-command.ts tests/fixtures/codex/profile-mcp.ts
mkdir -p "$guest/workspace/node_modules"
cp -RL node_modules/smol-toml "$guest/workspace/node_modules/"
printf '{"type":"module"}\n' > "$guest/workspace/package.json"
node -e 'import(process.argv[1])' "$guest/workspace/src/host/codex/runtime.js"
printf 'root:x:0:0:root:/:/bin/sh\nnode:x:1000:1000:Node:/home/node:/bin/sh\n' > "$guest/etc/passwd"
printf 'root:x:0:\nnode:x:1000:\n' > "$guest/etc/group"
printf '%s\n' "$CODEX_VERSION" > "$guest/etc/server-debugger-codex-version"
cp docker/codex/codex-qemu-init.sh "$guest/init"
chmod 755 "$guest/init"
(cd "$guest" && find . -print0 | cpio --null --create --format=newc --owner=0:0 --quiet) | gzip -1 > "$work/guest.cpio.gz"
timeout 120 qemu-system-x86_64 -machine pc,accel=tcg -cpu max -m 1536 -smp 2 \
  -no-user-config -nodefaults -nic none -display none -serial stdio -no-reboot \
  -kernel /vmlinuz -initrd "$work/guest.cpio.gz" \
  -append 'console=ttyS0 quiet panic=1 rootfstype=ramfs init=/init' 2>&1 | tee "$work/guest.log"
tr -d '\r' < "$work/guest.log" | grep -Fqx 'T30_GUEST_RESULT=0'
