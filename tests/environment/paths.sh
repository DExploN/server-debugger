#!/bin/sh
set -eu

case "${1-}" in
    prepare-pages)
        test "$(id -un)" = tester
        cd /home/tester/work
        mkdir -- pages listing listing/nested listing/noread
        chmod 000 -- listing/noread
        /usr/bin/perl -e 'print "first\n", "x" x 131071, "\xCE\xBB\nlast\n"' > 'pages/line ; sample'
        /usr/bin/perl -e 'print "\x00\xFF" x 65536, "Z"' > pages/binary
        /usr/bin/perl -e 'for (0..500) { open my $fh, ">", sprintf("listing/a%03d", $_) or die $!; }'
        /usr/bin/perl -e 'for (0..449) { open my $fh, ">", sprintf("listing/long%03d", $_) . ("x" x 240) or die $!; }'
        touch listing/.hidden "listing/$(printf 'name\nwith-break')"
        touch listing/nested/child
        ln -s -- nested listing/link
        exit 0
        ;;
    change-pages)
        chmod 700 -- /home/tester/work/listing/noread
        printf '%s\n' 'new file contents' >> '/home/tester/work/pages/line ; sample'
        touch /home/tester/work/listing/a501
        exit 0
        ;;
    prepare-rotation)
        test "$(id -un)" = tester
        cd /home/tester/work
        mkdir -- current
        printf '%s\n' 'log before rotation' > current/rotation.log
        exit 0
        ;;
    rotate)
        test "$(id -un)" = tester
        cd /home/tester/work
        mv -nT -- current previous
        mkdir -- current
        printf '%s\n' 'log after rotation' > current/rotation.log
        exit 0
        ;;
esac

for directory in / /var /var/log /var/log/nginx; do
    test ! -L "$directory"
    test "$(stat -c %u -- "$directory")" = 0
    mode=$(stat -c %a -- "$directory")
    test "$((0$mode & 0022))" -eq 0
done

link=/var/log/nginx/hard-link.log
test -f "$link"
test ! -L "$link"
test "$(stat -c %h -- "$link")" = 2

log=/var/log/nginx/root-only.log
test -f "$log"
test "$(stat -c %a -- "$log")" = 0
test ! -r "$log"
if cat -- "$log" >/dev/null 2>&1; then
    printf '%s\n' 'Expected tester to be denied access to the protected log' >&2
    exit 1
fi
