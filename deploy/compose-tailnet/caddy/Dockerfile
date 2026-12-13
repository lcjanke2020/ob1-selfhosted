# Build the standard Caddy command with patched net/http and x/net/idna
# (GO-2026-7051). Keep the upstream release build tags and module set.
# The x/net pin also advances x/crypto, x/sync, x/sys, x/term and x/text
# through Go module selection. Use a separate main module so Caddy embeds
# its dependency version.
FROM golang:1.27.5-alpine AS builder
ENV CGO_ENABLED=0 GOTOOLCHAIN=local
WORKDIR /build
RUN go mod init perimeter \
 && go mod edit -require=github.com/caddyserver/caddy/v2@v2.11.9 \
                -require=golang.org/x/net@v0.64.0 \
 && go mod download github.com/caddyserver/caddy/v2 \
 && cp "$(go env GOMODCACHE)/github.com/caddyserver/caddy/v2@v2.11.9/cmd/caddy/main.go" . \
 && go build -mod=mod -tags=nobadger,nomysql,nopgx -trimpath -ldflags="-s -w" \
        -o /out/caddy .

# Retain the official runtime and launcher. Stock 2.11.9-alpine carries
# cap_net_bind_service=p and runs with cap_drop: ALL. We rebuild for the
# patched Go and x/net versions above. Port 9787 needs no file capabilities.
FROM caddy:2.11.9-alpine
COPY --from=builder /out/caddy /usr/bin/caddy
RUN caps="$(getcap /usr/bin/caddy)" && test -z "$caps" \
 && caddy version | grep -F 'v2.11.9 ' \
 && caddy build-info | grep -Fx "$(printf 'go\tgo1.27.5')" \
 && caddy build-info | grep -F "$(printf 'dep\tgolang.org/x/net\tv0.64.0\t')"
