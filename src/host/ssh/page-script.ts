export const resourcePageBytes = 128 * 1024;
export const resourcePageEntries = 500;

export const pageScript = String.raw`
use strict;
use warnings;
use Digest::SHA ();
use Encode qw(decode FB_CROAK);
use Fcntl qw(S_ISDIR S_ISREG S_ISLNK);
use JSON::PP ();
use MIME::Base64 qw(encode_base64);
use Time::HiRes ();

my ($path, $version, $offset, $mask) = @ARGV;
opendir(my $input, $path) or exit 1;
my $fd_path = '/proc/self/fd/' . fileno($input);

sub metadata {
    my @s = Time::HiRes::stat($_[0]);
    return @s ? join(':', @s[0, 1, 2, 3, 4, 7, 9, 10]) : '';
}

my $before = metadata($fd_path);
exit 41 unless length($before) && metadata($path) eq $before;
my $namespace = readlink('/proc/self/ns/mnt');
open(my $boot, '<', '/proc/sys/kernel/random/boot_id') or exit 1;
my $hash = Digest::SHA->new(256)->add(<$boot>, $namespace // '', "\0", $before);
my $regex = quotemeta($mask);
$regex =~ s/\\\*/.*/g;
$regex =~ s/\\\?/./g;
my $json = JSON::PP->new->ascii->canonical;
my $text_or_base64 = sub {
    my ($bytes) = @_;
    my $decoded = eval { decode('UTF-8', $bytes, FB_CROAK | Encode::LEAVE_SRC) };
    return $@ ? { base64 => encode_base64($bytes, '') } : $decoded;
};
my @names = sort grep { $_ ne '.' && $_ ne '..' && /\A$regex\z/s } readdir($input);
my @page;
my $size = 2;
my $next = 0;
my $more;
for my $name (@names) {
    my $entry = $fd_path . '/' . $name;
    my @s = Time::HiRes::lstat($entry);
    exit 41 unless @s;
    my $type = S_ISDIR($s[2]) ? 'directory' : S_ISREG($s[2]) ? 'file' :
        S_ISLNK($s[2]) ? 'symlink' : 'other';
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
my $data = '[' . join(',', @page) . ']';
$offset += @page;

exit 41 unless metadata($fd_path) eq $before && metadata($path) eq $before;
my $stamp = $hash->hexdigest();
exit 41 if length($version) && $stamp ne $version;
printf "%s %s %d\n%s", $stamp, $offset, $more ? 1 : 0, encode_base64($data, '');
`
  .replaceAll("PAGE_BYTES", String(resourcePageBytes))
  .replaceAll("PAGE_ENTRIES", String(resourcePageEntries));
