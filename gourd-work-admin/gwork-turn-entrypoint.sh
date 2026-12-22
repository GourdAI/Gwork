#!/bin/sh
set -eu
# coturn 4.19.2: CLI and DTLS default OFF. Do not enable cli, dtls,
# allow-loopback-peers, verbose, or the removed no-cli/no-dtls options.
umask 077
fail() { printf '%s\n' "gwork-turn-entrypoint: $*" >&2; exit 1; }
is_ipv4() {
  case "$1" in ''|*[!0-9.]*|.*|*.|*..*) return 1 ;; esac
  saved_ifs=$IFS; IFS=.; set -- $1; IFS=$saved_ifs
  [ "$#" -eq 4 ] || return 1
  for octet do
    case "$octet" in ''|*[!0-9]*|0[0-9]*) return 1 ;; esac
    [ "${#octet}" -le 3 ] && [ "$octet" -le 255 ] || return 1
  done
}
uint() {
  case "$1" in ''|*[!0-9]*|0[0-9]*) return 1 ;; esac
  [ "${#1}" -le 9 ]
}

[ -n "${GWORK_TURN_PUBLIC_IP:-}" ] || fail 'GWORK_TURN_PUBLIC_IP must be set'
[ -n "${GWORK_TURN_REALM:-}" ] || fail 'GWORK_TURN_REALM must be set'
[ -n "${GWORK_TURN_SECRET:-}" ] || fail 'GWORK_TURN_SECRET must be set'
public_ip=$GWORK_TURN_PUBLIC_IP
realm=$GWORK_TURN_REALM
secret=$GWORK_TURN_SECRET
case "$secret" in
  replace-*|change-*|changeme|password|secret|*[!A-Za-z0-9_-]*) fail 'GWORK_TURN_SECRET must be a random URL-safe secret, not a placeholder' ;;
esac
[ "${#secret}" -ge 32 ] || fail 'GWORK_TURN_SECRET must contain at least 32 random URL-safe characters'
case "$realm" in *[!A-Za-z0-9._-]*) fail 'GWORK_TURN_REALM must be a domain-style name' ;; esac
relay_ip=${GWORK_TURN_RELAY_IP:-}
case "$public_ip" in
  */*)
    [ -z "$relay_ip" ] || fail 'use either PUBLIC_IP/CONTAINER_IP or GWORK_TURN_RELAY_IP, not both'
    relay_ip=${public_ip#*/}
    public_ip=${public_ip%%/*}
    ;;
esac
is_ipv4 "$public_ip" || fail 'GWORK_TURN_PUBLIC_IP must contain a valid public IPv4 address'
# The isolated bridge has one IPv4. Regenerate its mapping on every start so
# container recreation never leaves an obsolete external-ip private address.
local_ips=$(hostname -i) || fail 'cannot discover the container IPv4 address'
if [ -z "$relay_ip" ]; then
  for address in $local_ips; do
    if is_ipv4 "$address"; then
      # loopback / 链路本地地址不能当 relay 出口：coturn 会把 relay 绑定到它，
      # 外部 peer 永远收不到包。/etc/hosts 里同时写了 127.0.0.1 的机器上，
      # 不跳过就会直接触发下面「多个 IPv4」的失败。
      case "$address" in
        127.*|169.254.*) continue ;;
      esac
      [ -z "$relay_ip" ] || fail 'multiple container IPv4 addresses; set GWORK_TURN_RELAY_IP explicitly'
      relay_ip=$address
    fi
  done
  [ -n "$relay_ip" ] || fail 'no routable container IPv4 address found; set GWORK_TURN_RELAY_IP explicitly'
fi
is_ipv4 "$relay_ip" || fail 'GWORK_TURN_RELAY_IP must be a valid container IPv4 address'
found=false
for address in $local_ips; do [ "$address" != "$relay_ip" ] || found=true; done
[ "$found" = true ] || fail 'relay/private mapping address is not assigned to this container'
listen_ip=${GWORK_TURN_LISTEN_IP:-0.0.0.0}
is_ipv4 "$listen_ip" || fail 'GWORK_TURN_LISTEN_IP must be a valid IPv4 address'
[ "$listen_ip" = 0.0.0.0 ] || [ "$listen_ip" = "$relay_ip" ] || fail 'listen IP must be 0.0.0.0 or the container relay IP'
relay_min=${GWORK_TURN_RELAY_MIN_PORT:-49160}
relay_max=${GWORK_TURN_RELAY_MAX_PORT:-49200}
user_quota=${GWORK_TURN_USER_QUOTA:-8}
total_quota=${GWORK_TURN_TOTAL_QUOTA:-32}
max_bps=${GWORK_TURN_BANDWIDTH_BPS:-1048576}
total_bps=${GWORK_TURN_TOTAL_BANDWIDTH_BPS:-16777216}
for number in "$relay_min" "$relay_max" "$user_quota" "$total_quota" "$max_bps" "$total_bps"; do
  uint "$number" || fail 'port, quota and bandwidth values must be canonical unsigned integers'
done
[ "$relay_min" -ge 1024 ] && [ "$relay_max" -le 65535 ] && [ "$relay_min" -le "$relay_max" ] || fail 'relay range must be within 1024-65535'
[ "$relay_max" -lt 3478 ] || [ "$relay_min" -gt 3478 ] || fail 'relay range overlaps listener 3478'
[ "$relay_max" -lt 5349 ] || [ "$relay_min" -gt 5349 ] || fail 'relay range overlaps TLS listener 5349'
[ "$user_quota" -gt 0 ] && [ "$total_quota" -ge "$user_quota" ] || fail 'quotas must be positive and total quota >= user quota'
[ "$max_bps" -gt 0 ] && [ "$total_bps" -ge "$max_bps" ] || fail 'bandwidth limits must be positive and total >= per-session'
tls_enabled=${GWORK_TURN_TLS_ENABLED:-false}
tls_cert=${GWORK_TURN_TLS_CERT_FILE:-}
tls_key=${GWORK_TURN_TLS_KEY_FILE:-}
case "$tls_enabled" in true|false) ;; *) fail 'GWORK_TURN_TLS_ENABLED must be true or false' ;; esac
if [ "$tls_enabled" = true ]; then
  for path in "$tls_cert" "$tls_key"; do
    case "$path" in /*) ;; *) fail 'TLS certificate/key paths must be absolute container paths' ;; esac
    case "$path" in *[!A-Za-z0-9/._-]*) fail 'TLS paths contain unsupported characters' ;; esac
    [ -f "$path" ] && [ -r "$path" ] || fail 'TLS certificate/key must be readable regular files for the coturn user'
  done
else
  [ -z "$tls_cert" ] && [ -z "$tls_key" ] || fail 'enable TLS before setting certificate/key paths'
fi

# Fresh private directory and 0600 file on the Compose tmpfs. No eval, xtrace,
# secret argv, configuration dump, or persistent config/credential volume.
config_dir=$(mktemp -d /tmp/gwork-coturn.XXXXXX)
config_file=$config_dir/turnserver.conf
cleanup() { rm -f "$config_file"; rmdir "$config_dir" 2>/dev/null || :; }
trap cleanup 0
trap 'exit 1' 1 2 15
{
  printf '%s\n' \
    "listening-ip=$listen_ip" 'listening-port=3478' \
    "relay-ip=$relay_ip" "external-ip=$public_ip/$relay_ip" \
    'fingerprint' 'use-auth-secret' "static-auth-secret=$secret" "realm=$realm" \
    'allocation-default-address-family=ipv4' 'no-multicast-peers' 'no-tcp-relay' \
    'stale-nonce=600' "user-quota=$user_quota" "total-quota=$total_quota" \
    "max-bps=$max_bps" "bps-capacity=$total_bps" "min-port=$relay_min" "max-port=$relay_max"
  printf '%s\n' \
    'denied-peer-ip=0.0.0.0-0.255.255.255' \
    'denied-peer-ip=10.0.0.0-10.255.255.255' \
    'denied-peer-ip=100.64.0.0-100.127.255.255' \
    'denied-peer-ip=127.0.0.0-127.255.255.255' \
    'denied-peer-ip=169.254.0.0-169.254.255.255' \
    'denied-peer-ip=172.16.0.0-172.31.255.255' \
    'denied-peer-ip=192.0.0.0-192.0.0.255' \
    'denied-peer-ip=192.0.2.0-192.0.2.255' \
    'denied-peer-ip=192.88.99.0-192.88.99.255' \
    'denied-peer-ip=192.168.0.0-192.168.255.255' \
    'denied-peer-ip=198.18.0.0-198.19.255.255' \
    'denied-peer-ip=198.51.100.0-198.51.100.255' \
    'denied-peer-ip=203.0.113.0-203.0.113.255' \
    'denied-peer-ip=224.0.0.0-255.255.255.255' \
    "denied-peer-ip=$public_ip"
  if [ "$tls_enabled" = true ]; then
    printf '%s\n' 'tls-listening-port=5349' "cert=$tls_cert" "pkey=$tls_key"
  else
    printf '%s\n' 'no-tls'
  fi
} > "$config_file"
chmod 600 "$config_file"
unset GWORK_TURN_SECRET secret
# Do not forward the upstream image CMD or arbitrary arguments.
exec turnserver -c "$config_file" --log-file=stdout
