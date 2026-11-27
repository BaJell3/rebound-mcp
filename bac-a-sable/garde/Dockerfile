# Garde réseau du bac à sable : seul conteneur avec NET_ADMIN ; le conteneur de travail partage son espace réseau.
FROM alpine:3.20
RUN apk add --no-cache iptables ip6tables
COPY regles.sh /regles.sh
ENTRYPOINT ["sh", "/regles.sh"]
