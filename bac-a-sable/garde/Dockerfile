# Sandbox network guard: only container with NET_ADMIN; the work container shares its network namespace.
FROM alpine:3.20
RUN apk add --no-cache iptables ip6tables
COPY regles.sh /regles.sh
# Strip CR: a Windows checkout or ZIP download can turn regles.sh into CRLF, which makes sh abort.
RUN sed -i 's/\r$//' /regles.sh
ENTRYPOINT ["sh", "/regles.sh"]
