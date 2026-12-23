# Tallyline

Tallyline is a free, open-source election-night tallying tool, built independently of existing products. Create a shared instance, invite volunteers and review results grouped by ballot box.

## Setup

### Public deployment on a Linux VM

The production Docker Compose configuration runs Keycloak with PostgreSQL and keeps both it and Tallyline bound to the VM's loopback interface. A separately managed Caddy server on the VM provides public HTTPS. The local quick start below is not suitable for public deployment.

1. Point two public DNS names, such as `tally.example.com` and `auth.example.com`, to the VM. Allow inbound ports 80 and 443 for Caddy, but do not expose the app, Keycloak or PostgreSQL ports publicly.
2. Copy the example configuration and restrict access to it:
   ```sh
   cp .env.production.example .env.production
   chmod 600 .env.production
   ```
3. Edit `.env.production`. Set `TALLYLINE_PUBLIC_URL` and `KEYCLOAK_PUBLIC_URL` to the **public HTTPS origins** for Tallyline and Keycloak, respectively, with no trailing slash or path. Include the port if using a nonstandard public HTTPS port. Do not use `localhost`: sign-in redirects must be reachable by every user's browser. Set `KEYCLOAK_ADMIN_USER` and use distinct, strong values for `KEYCLOAK_ADMIN_PASSWORD` and `KEYCLOAK_DB_PASSWORD`; for example, run `openssl rand -hex 32` separately for each password. Keep this file and Docker access private.
4. Start the stack:
   ```sh
   docker compose --env-file .env.production -f compose.production.yaml up -d --build
   ```
5. Configure Caddy as described below, then open the public Tallyline URL. Choose **Sign in / sign up** and use **Register** to create an account. Keycloak may take a little time to start on its first run.

To change the loopback ports, set `TALLYLINE_PORT` and `KEYCLOAK_PORT` in `.env.production`, recreate the stack with the same `up -d --build` command, and update the Caddy upstream ports to match. These ports are local to the VM, not the public HTTPS ports. Keep the two container ports and the internal Keycloak URL in the Compose file unchanged.

Docker Compose interpolates `$` in unquoted and double-quoted `.env` values. Use single quotes around a value containing `$`, or generate hexadecimal passwords as suggested above. PostgreSQL applies its initial password only when its data volume is created: changing `KEYCLOAK_DB_PASSWORD` later also requires changing the database user's password in PostgreSQL. Likewise, changing the bootstrap admin password does not update an existing Keycloak administrator.

On SELinux-enabled hosts, Docker relabels the realm import file and theme directory for shared container access; they remain mounted read-only. This changes their host SELinux labels.

#### Caddy

Add site blocks like these to the separately managed Caddy configuration. Replace both hostnames and **replace `203.0.113.42` with your own trusted administrator's public IP address**; add any other trusted IPv4 or IPv6 addresses as needed. Caddy must be directly reachable by clients for this `remote_ip` restriction to identify the administrator correctly. The example uses the default loopback ports:

```caddyfile
tally.example.com {
    reverse_proxy 127.0.0.1:8000
}

auth.example.com {
    @block_admin {
        path /admin /admin/* /realms/master /realms/master/*
        not remote_ip 203.0.113.42
    }
    respond @block_admin 403
    reverse_proxy 127.0.0.1:8081
}
```

Validate and reload your existing Caddy configuration using your usual process. Caddy must be able to obtain and renew certificates for both names. Its standard reverse proxy forwards the original host and HTTPS scheme to Keycloak; retain those settings. If Caddy is behind another proxy, configure trusted proxies and an appropriate client-IP restriction carefully, or restrict administration through a VPN instead. Do not trust arbitrary forwarded headers. The example assumes Caddy runs on the VM host; a Caddy container needs separately configured network access to the services rather than its own loopback interface.

The Keycloak admin console is at `https://auth.example.com/admin/`, accessible only from the allowed address in this example. The extra restriction protects Keycloak administration while leaving account registration and login public. Configure SMTP, enable forgot-password in the realm login settings, and test email delivery and account recovery before relying on them.

#### Data and operational considerations

The named volumes `tallyline_data` and `keycloak_postgres_data` persist across container restarts and ordinary `docker compose down`; `docker compose down -v` deletes them. Regularly back up **both** the SQLite database and PostgreSQL database using consistent, database-aware backups (or stop the services before copying their volumes), protect the backups, and test restoration. Keep Keycloak's data and Tallyline's data together: losing or resetting Keycloak can change account IDs and prevent access to existing counts.

The realm is imported only when first created. Changing `.env.production` later does not update an existing realm's redirect URIs, logout URIs or web origins; update those in Keycloak's `tallyline-web` client when changing the Tallyline URL. Changing Keycloak's public URL also changes its issuer, which identifies count owners, so existing counts may become inaccessible. Choose the final URLs before creating accounts and counts, and plan a migration before changing the Keycloak URL.

Anyone who can reach the sign-in service can register an account and create their own instances. Consider abuse, capacity, monitoring, updates and access controls before opening registration to the internet. This remains an unaudited prototype, not an official election system.

#### Keycloak theme on an existing deployment

The supplied Tallyline Keycloak theme covers sign-in, registration and account management. New realms select it automatically. To use it with an existing realm, deploy the updated application, Compose file and `keycloak-theme` directory, then rebuild Tallyline and recreate both services without removing their data:

```sh
docker compose --env-file .env.production -f compose.production.yaml up -d --build --no-deps --force-recreate keycloak tallyline
```

Use your actual environment filename if it differs. In the Keycloak admin console, select the **tallyline** realm, open **Realm settings → Themes**, set both **Login theme** and **Account theme** to `tallyline`, and save. For the local Compose setup, use `docker compose up -d --build --no-deps --force-recreate keycloak tallyline` instead. Recreate Keycloak after theme updates and refresh the browser if it has cached older styles. Do not remove the volumes to install the theme.

Opening sign-in or account management from Tallyline passes its selected theme and accent to Keycloak, which remembers them in that browser. Direct Keycloak visits use the last received preference, or the browser's light/dark preference if none has been received. To show the signed-in user's Gravatar in account management, Tallyline passes the email's SHA-256 hash in the URL fragment; it is removed from the address and kept only for the current browser tab. Keycloak can also calculate the hash from the account profile. The email address itself is not passed in the URL. Gravatar receives the hash when the image is requested; if loading fails, Keycloak retains its default avatar.

### Local quick start with Docker

Install Docker with Compose, then run:

```sh
docker compose up --build
```

Open <http://localhost:8000>. Docker starts Tallyline and Keycloak, and imports the supplied realm automatically. The local Keycloak admin console is at <http://localhost:8080/admin> (`admin` / `change-me` by default); these default credentials are for local testing only. To change them, set `KEYCLOAK_ADMIN` and `KEYCLOAK_ADMIN_PASSWORD` in your environment before starting.

Open <http://localhost:8000>, choose **Sign in / sign up**, then use Keycloak's **Register** link to create an account. Public registration is enabled: anyone who can reach Keycloak can create an account, and any account can create and administer its own Tallyline instances.

If you already have a Keycloak data volume from an earlier setup, Keycloak will not overwrite its imported realm. In the admin console, enable **Realm settings → Login → User registration**, set **Authentication → Bindings → Browser flow** to the built-in `browser` flow, and remove the Google identity provider if you no longer want it. Existing Google-linked users are not automatically linked to new username/password accounts, so their existing instances will remain owned by their original accounts.

The Docker setup stores the tally database and Keycloak data in named volumes, so they survive container restarts and `docker compose down`. Back them up regularly; `docker compose down -v` deletes both volumes. This setup uses Keycloak development mode and is for local testing only, not public deployment.

### Manual setup

Tallyline requires Python 3.9+, Node.js/npm for the browser adapter, and a separately hosted [Keycloak](https://www.keycloak.org/) server.

1. Install the application dependencies:
   ```sh
   python3 -m venv .venv
   .venv/bin/python -m pip install -r requirements.txt
   npm ci
   ```
2. Set up Keycloak with a persistent database. Follow the [Keycloak setup guides](https://www.keycloak.org/guides); its development mode is for local testing only. Install [keycloak-theme](./keycloak-theme) as the `tallyline` theme in Keycloak's themes directory; the theme is designed for Keycloak 26.2.5. In the Keycloak admin console, create a realm by importing [keycloak-realm.json](./keycloak-realm.json). The `tallyline` realm enables public registration and uses Keycloak's standard username/password login flow. It also creates the `tallyline-web` client with PKCE and the `tallyline-api` audience.
3. The imported client permits `http://localhost:8000` and `http://127.0.0.1:8000` for local testing. For another address, update the client's **Valid redirect URIs**, **Valid post logout redirect URIs**, and **Web origins** to the exact Tallyline HTTPS address. Do not use wildcard origins.
4. Start Tallyline:
   ```sh
   .venv/bin/python server.py
   ```
   Open <http://localhost:8000>, select **Sign in / sign up**, and choose **Register** on the Keycloak login page to create an account. The default Keycloak address is `http://localhost:8080`. If it differs, set `TALLYLINE_KEYCLOAK_URL` to Keycloak's public base URL before starting Tallyline; both Tallyline's server and the browser must be able to reach it. HTTPS is required for Keycloak except on localhost. Optional settings are `TALLYLINE_KEYCLOAK_REALM` (default `tallyline`), `TALLYLINE_KEYCLOAK_CLIENT` (default `tallyline-web`) and `TALLYLINE_KEYCLOAK_AUDIENCE` (default `tallyline-api`); these must match Keycloak's configuration.

To restore an existing admin session without leaving the page, the client must also allow the exact redirect URI `TALLYLINE_URL/silent-check-sso.html`. If browser privacy settings block silent sign-in, sign in again using the account menu.

### Custom ports

For local Docker testing, edit the following entries in [compose.yaml](./compose.yaml), for example to use port `9000` for Tallyline and `8180` for Keycloak:

```yaml
services:
  keycloak:
    ports:
      - "8180:8080"
  tallyline:
    environment:
      TALLYLINE_KEYCLOAK_URL: http://localhost:8180
      TALLYLINE_KEYCLOAK_INTERNAL_URL: http://keycloak:8080
    ports:
      - "9000:8000"
```

Change only these entries, keeping the other service settings. The number before the colon is the host port; leave the container ports (`8000` and `8080`) and the internal Keycloak URL unchanged. Run `docker compose up -d` to recreate the services, then open <http://localhost:8180/admin> and, in the `tallyline` realm's `tallyline-web` client, add:

- **Valid redirect URIs:** `http://localhost:9000/` and `http://localhost:9000/silent-check-sso.html`
- **Valid post logout redirect URIs:** `http://localhost:9000/`
- **Web origins:** `http://localhost:9000`

Save the client settings and open <http://localhost:9000>. If using `127.0.0.1` instead of `localhost`, add the equivalent entries for that exact address. Existing realm settings persist in the Keycloak volume and are not overwritten by editing the import file.

For a manual installation, use `.venv/bin/python server.py --port 9000` and configure the same client URLs. If Keycloak uses a different port, set its public URL too, for example `TALLYLINE_KEYCLOAK_URL=http://localhost:8180 .venv/bin/python server.py --port 9000`.

**Existing counts:** Changing Keycloak's public URL, including its port, changes the account issuer used to identify count owners. Existing accounts will not automatically see counts created under the old issuer. Keep the existing public Keycloak URL if you need continued access, and back up both databases before changing it.

For use from other devices, put both services behind appropriately configured HTTPS endpoints on a trusted network. Preserve the original `Host` header when proxying Tallyline. Open Tallyline using its network-reachable address before sharing: `localhost` and `127.0.0.1` refer to each device itself, so a QR code containing either address will not work on another device.

The SQLite database is stored at `data/tallyline.sqlite3`; set `TALLYLINE_DB` to choose another path. Account-based counts use a new database format and do not import the previous password-based instances. Back up both the Tallyline database and Keycloak's persistent database: resetting Keycloak's realm can change account IDs and prevent access to existing counts. Protect backups because they include tally data and access credentials.

## Using an instance

1. Sign in or create a Keycloak account, create an instance, and choose the parties or add candidates. The party list is a convenience preset, not a list of candidates confirmed as standing in your contest.
2. Your account owns the instances you create; sign in with the same account to administer them. Other accounts cannot administer them.
3. Share the volunteer link or QR code with trusted volunteers. Anyone with it can see and record tallies without an account. The admin can replace the link to revoke the old link and QR code.
4. Choose **Record tallies**, enter a volunteer name and a box number, then tap the relevant party for each observed vote. Multiple people can open the same box and tally at the same time; totals are shared. Assign different ballot papers to each person to avoid counting the same vote twice. Undo affects only the last tap made in that browser's current tally session. Check with every counter before marking the box counted: this stops new tallies for everyone until an admin reopens it.
5. The dashboard refreshes every few seconds and groups results by box. CSV export includes the box breakdown.

Admins can use **Rearrange parties** on any instance, including ward counts. Drag the handles, or focus a handle and use the up and down keys, then save. The saved order is shared across the dashboard, exports and tally screens. To prevent buttons moving while someone is counting, counters already in a box keep their current order until they open a box again.

The theme follows your browser's light/dark preference by default. Open **Settings** to choose Catppuccin Latte or Frappé explicitly, return to automatic detection, set a browser-local accent colour, or manage your signed-in Keycloak account.
When signed in with an email address, the account menu requests its avatar from Gravatar using a SHA-256 email hash; it falls back to initials if no avatar is available.

Data from the earlier browser-only prototype is not automatically transferred. If it is present in the browser, the home page offers a JSON backup; the old data is not deleted.

## Security and limitations

This is a self-hosted prototype, not an official election system. It records observations, not ballots, and its totals are not official results or turnout-weighted forecasts. There is no independent audit or volunteer identity verification. Volunteers sharing a link can view and change the same tally; do not share links or QR codes publicly. QR codes are generated locally, without sending links to a third-party service.

The built-in server uses plain HTTP and must not be exposed directly to the public internet. Protect Tallyline and Keycloak with HTTPS and appropriate network access controls; the QR code and volunteer link are bearer credentials. Public Keycloak registration means anyone who can reach the sign-in service can create an account and administer their own instances. Protect Keycloak's client settings, signing keys and admin console. The server validates Keycloak access tokens locally; a token issued before sign-out may remain usable until it expires (the supplied realm sets a five-minute lifetime).

## License

MIT. See [LICENSE](./LICENSE).
