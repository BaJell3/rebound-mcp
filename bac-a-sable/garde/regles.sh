#!/bin/sh
# Sortie : Internet oui ; hôte, réseau local, Tailscale, adresses internes non. Le DNS de Docker seul est permis.
set -e
DNS=$(awk '/^nameserver/{print $2; exit}' /etc/resolv.conf)
iptables -P OUTPUT ACCEPT
iptables -F OUTPUT
iptables -A OUTPUT -o lo -j ACCEPT
iptables -A OUTPUT -m state --state ESTABLISHED,RELATED -j ACCEPT
iptables -A OUTPUT -d "$DNS" -p udp --dport 53 -j ACCEPT
iptables -A OUTPUT -d "$DNS" -p tcp --dport 53 -j ACCEPT
for n in 0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 172.16.0.0/12 192.0.0.0/24 192.168.0.0/16 198.18.0.0/15 224.0.0.0/4 240.0.0.0/4; do
  iptables -A OUTPUT -d "$n" -j REJECT
done
# IPv6 : tout refusé sauf la boucle locale (pas besoin d'IPv6 pour Internet ici).
ip6tables -P OUTPUT DROP 2>/dev/null || true
ip6tables -A OUTPUT -o lo -j ACCEPT 2>/dev/null || true
touch /tmp/pret
echo "garde prete (DNS $DNS)"
exec sleep infinity
