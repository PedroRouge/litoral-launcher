# Relevo propio de Litoral (sin playit)

El servidor de Minecraft corre en la PC del anfitrión. Lo único que necesita un servidor público es
**reenviar la conexión**: el launcher del anfitrión mantiene una conexión de control abierta al relevo; el
relevo escucha en un puerto público y, por cada visitante, le pide al anfitrión que abra otra conexión de
vuelta y las une (la misma idea que `bore`).

## Cómo se protege

- Para abrir un túnel hace falta un **ticket** que firma el Worker de Litoral (`POST /v1/relay/ticket`, solo
  con una cuenta Litoral iniciada) y que vence a los 2 minutos. El token de la cuenta **nunca** viaja al relevo:
  el relevo solo conoce un secreto compartido (`RELAY_SECRET`) y verifica el ticket sin conectarse a nadie.
- Un túnel por cuenta; límite de túneles totales, de visitantes por túnel y de conexiones sin autenticar.
- Los puertos públicos salen de un rango fijo (por defecto 20000-20999).
- Si el relevo no está configurado en el Worker, o falla, el launcher usa playit.gg como antes.

## Montarlo (resumen)

1. **Servidor**: una VM pequeña con IP pública (Oracle Always Free sirve; cualquier VPS también).
2. **Abrir puertos** (TCP): `7835` (control) y `20000-20999` (visitantes).
   - Oracle: en la VCN, *Security List* → reglas de entrada para esos puertos, y en la VM (Ubuntu) las reglas de
     `iptables` por defecto bloquean todo: `sudo iptables -I INPUT -p tcp --dport 7835 -j ACCEPT`,
     `sudo iptables -I INPUT -p tcp --dport 20000:20999 -j ACCEPT` y `sudo netfilter-persistent save`.
3. **Compilar** (en la misma VM, sirve x86 y ARM):
   ```bash
   curl https://sh.rustup.rs -sSf | sh -s -- -y && . ~/.cargo/env
   git clone https://github.com/PedroRouge/litoral-launcher && cd litoral-launcher
   cargo build --release -p litoral-relay
   sudo install -m 755 target/release/litoral-relay /usr/local/bin/
   ```
4. **Secreto**: generá uno largo y guardalo solo en la VM y en Cloudflare (nunca en el repo):
   ```bash
   sudo useradd -r -s /usr/sbin/nologin litoral-relay
   sudo install -d -m 750 -o root -g litoral-relay /etc/litoral-relay
   openssl rand -hex 32 | sudo tee /etc/litoral-relay/secret >/dev/null
   sudo chmod 640 /etc/litoral-relay/secret && sudo chgrp litoral-relay /etc/litoral-relay/secret
   ```
5. **Servicio**: copiá `deploy/litoral-relay.service`, reemplazá `RELAY_HOSTNAME_OR_IP` por el nombre o IP pública
   y `sudo systemctl enable --now litoral-relay`.
6. **Worker** (desde `server/`): cargá el mismo secreto y la dirección del relevo, y desplegá:
   ```bash
   npx wrangler secret put RELAY_SECRET        # pegá el contenido de /etc/litoral-relay/secret
   # en wrangler.toml, [vars]: RELAY_ADDR = "TU_HOST:7835"
   npx wrangler deploy
   ```
7. Probar: abrí un mundo LAN, "Compartir mi mundo"; en el registro del launcher debe decir
   `(Litoral relay)` y la dirección tendrá la forma `TU_HOST:2xxxx`.

## Pruebas

`cargo test -p litoral-relay` levanta un relevo local, un "servidor de Minecraft" de mentira y un cliente, y
comprueba el reenvío con varios visitantes a la vez, tickets inválidos/vencidos/de otro secreto, un túnel por
cuenta, el límite de capacidad y que basura en el puerto de control no tumba el relevo.
