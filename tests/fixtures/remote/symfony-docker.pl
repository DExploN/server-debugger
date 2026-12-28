#!/usr/bin/perl
use strict;
use warnings;
use JSON::PP qw(encode_json);

my $old_php = 'a' x 64;
my $new_php = 'b' x 64;
my $worker = 'c' x 64;
my $state = '/home/tester/fixtures/php-recreated';
my $php = -e $state ? $new_php : $old_php;
my $app = "/srv/Symfony's app";
my $log = "$app/var/log/prod.log";

sub accepts {
    return join("\0", @ARGV) eq join("\0", '--host=unix:///var/run/docker.sock', @_);
}

if (accepts('ps', '-a')) {
    printf "CONTAINER ID\tIMAGE\tSTATUS\tNAMES\n%.12s\tsymfony-php\tUp\tphp\n%.12s\tsymfony-worker\tExited (1)\tworker\n", $php, $worker;
} elsif (accepts('container', 'inspect', '--', 'php') || accepts('container', 'inspect', '--', 'worker')) {
    my $is_php = $ARGV[-1] eq 'php';
    print encode_json([{
        Id => $is_php ? $php : $worker,
        Config => { WorkingDir => $app, Env => ['APP_SECRET=synthetic-dk03'] },
        State => { Status => $is_php ? 'running' : 'exited', ExitCode => $is_php ? 0 : 1 },
    }]), "\n";
} elsif (accepts('logs', '--since=24h', '--tail=500', '--', $old_php)) {
    if ($php ne $old_php) {
        print STDERR "Error response from daemon: No such container: $old_php\n";
        exit 1;
    }
    open(my $marker, '>', $state) or die "create rotation marker: $!";
    close($marker) or die "close rotation marker: $!";
    print STDERR "Symfony PHP: synthetic checkout failure\n";
} elsif ($php eq $new_php && accepts('logs', '--since=24h', '--tail=500', '--', $new_php)) {
    print "Symfony PHP: replacement ready\n";
} elsif (accepts('logs', '--since=24h', '--tail=500', '--', $worker)) {
    print STDERR "Symfony worker: synthetic queue failure\n", "x" x (128 * 1024), "\n";
} elsif (accepts('exec', '--', $php, 'ls', '-1', '--', "$app/var/log")) {
    print "prod.log\n";
} elsif (accepts('exec', '--', $php, 'cat', '--', $log)) {
    print "request | checkout: ERROR old\nrequest | checkout: INFO ready\n",
        "request | checkout: ERROR latest\n";
} elsif (accepts('exec', '--', $php, 'head', '-n', '1', '--', $log)) {
    print STDERR "OCI runtime exec failed: exec: \"head\": executable file not found in \$PATH\n";
    exit 127;
} else {
    print STDERR "Unexpected Docker CLI arguments in the Symfony fixture\n";
    exit 64;
}
