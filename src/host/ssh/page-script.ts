export const resourcePageBytes = 128 * 1024;
export const resourcePageEntries = 500;

export const pageScript = String.raw`
use Digest::SHA ();
use Encode qw(decode FB_CROAK);
use JSON::PP ();
use MIME::Base64 qw(encode_base64);
use Time::HiRes ();

my (undef, undef, undef, undef, undef, $kind, $version, $offset, $line, $last, $mask) = @ARGV;
my ($identity, $object, $mount, $dev, $ino, $held_dirs) = walk_path();
exit 41 unless $identity eq $expected;
my $dir = $kind eq 'directory';
sysopen(my $input, fd_path($object), O_RDONLY | O_NONBLOCK | ($dir ? O_DIRECTORY : 0)) or exit 1;
my @opened = stat($input);
exit 41 unless @opened && $opened[0] == $dev && $opened[1] == $ino &&
    mount_id($input) eq $mount && ($dir || $opened[3] == 1);
my ($current) = walk_path();
exit 41 unless $current eq $identity;

sub metadata {
    my @s = Time::HiRes::stat($input);
    exit 1 unless @s;
    return join(':', @s[0, 1, 2, 3, 4, 7, 9, 10]);
}

my $before = metadata();
my $hash = Digest::SHA->new(256)->add($identity, "\0", $before);
my ($data, $more);

if ($dir) {
    my $regex = quotemeta($mask);
    $regex =~ s/\\\*/.*/g;
    $regex =~ s/\\\?/./g;
    my $json = JSON::PP->new->ascii->canonical;
    my $text_or_base64 = sub {
        my ($bytes) = @_;
        my $decoded = eval { decode('UTF-8', $bytes, FB_CROAK | Encode::LEAVE_SRC) };
        return $@ ? { base64 => encode_base64($bytes, '') } : $decoded;
    };
    opendir(my $directory, fd_path($input)) or exit 1;
    my @names = sort grep { $_ ne '.' && $_ ne '..' && /\A$regex\z/s } readdir($directory);
    my @page;
    my $size = 2;
    my $next = 0;
    for my $name (@names) {
        my $entry = fd_path($input) . '/' . $name;
        my @s = Time::HiRes::lstat($entry);
        exit 41 unless @s;
        my $type = S_ISDIR($s[2]) ? 'directory' : S_ISREG($s[2]) ? 'file' :
            Fcntl::S_ISLNK($s[2]) ? 'symlink' : 'other';
        my %fields = (
            name => $text_or_base64->($name), type => $type, size => $s[7],
            mode => sprintf('%04o', $s[2] & 07777), owner => $s[4], modified => $s[9],
        );
        if ($type eq 'symlink') {
            my $link = readlink($entry);
            exit 41 unless defined $link;
            $fields{link} = $text_or_base64->($link);
        }
        my $encoded = $json->encode(\%fields);
        $hash->add($encoded, "\0");
        next if $next++ < $offset;
        if (!$more && @page < PAGE_ENTRIES && $size + length($encoded) + @page <= PAGE_BYTES) {
            $size += length($encoded) + (@page ? 1 : 0);
            push @page, $encoded;
        } else {
            $more = 1;
        }
    }
    exit 41 if $offset > $next;
    $data = '[' . join(',', @page) . ']';
    $offset += @page;
} else {
    my $position = sysseek($input, $offset, 0);
    exit 41 unless defined $position;
    # The first read locates the requested line without buffering long lines.
    if (!$offset && $line > 1) {
        my $remaining = $line - 1;
        while ($remaining) {
            my $count = sysread($input, my $chunk, 65536);
            exit 1 unless defined $count;
            last unless $count;
            my $index = -1;
            while (($index = index($chunk, "\n", $index + 1)) >= 0) {
                last unless --$remaining;
            }
            $offset += $remaining ? $count : $index + 1;
        }
        exit 1 unless defined sysseek($input, $offset, 0);
    }
    $data = '';
    while (length($data) < PAGE_BYTES + 1) {
        my $count = sysread($input, my $chunk, PAGE_BYTES + 1 - length($data));
        exit 1 unless defined $count;
        last unless $count;
        $data .= $chunk;
    }
    my $index = -1;
    while (($index = index($data, "\n", $index + 1)) >= 0 && $line < $last) {
        $line++;
    }
    if ($index >= 0 && $index < PAGE_BYTES) {
        $data = substr($data, 0, $index + 1);
    } else {
        $more = length($data) > PAGE_BYTES;
        $data = substr($data, 0, PAGE_BYTES);
    }
}

exit 41 unless metadata() eq $before;
my ($after) = walk_path();
exit 41 unless $after eq $identity;
my $stamp = $hash->hexdigest();
exit 41 if length($version) && $stamp ne $version;
printf "%s %s %d\n%s", $stamp, $offset, $more ? 1 : 0, encode_base64($data, '');
`
  .replaceAll("PAGE_BYTES", String(resourcePageBytes))
  .replaceAll("PAGE_ENTRIES", String(resourcePageEntries));
