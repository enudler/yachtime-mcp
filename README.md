# YachTime MCP

An [MCP (Model Context Protocol)](https://modelcontextprotocol.io/) server for the **YachTime** sailing club scheduler (`yoman.co.il/YachTime`).

Ask your AI assistant to check open sailings, inspect your upcoming bookings, or book and cancel sailings.

> Unofficial. Not affiliated with YachTime or yoman.co.il. It signs in as you and drives the club's own web pages, so it can break when the site changes. Read [Security](#security) before hosting it.

## Two Ways to Run

This project supports **both** a client-side (local) mode and a hosted (remote) server mode from the same codebase:

| Mode | Best for | Transport & Auth | Where sessions are stored |
| --- | --- | --- | --- |
| **Client-side (Local)** | Claude Desktop, Cursor, Antigravity CLI, local tools | `stdio` — log in via chat with your email + one-time code | `~/.yachtime/session.json` on your computer |
| **Hosted Server (Remote)** | Gemini Connected Apps, Claude Web, ChatGPT, mobile | Streamable HTTP + **OAuth 2.1** — browser login with your YachTime email + one-time code | `/data/oauth.json` in a Docker volume |

---

## Option 1: Client-Side (Local `stdio`)

Runs directly on your machine — no server, domain, or Docker needed.

### Zero-install config (via `npx`)

Add this to your MCP client config (Claude Desktop, Cursor, etc.):

```json
{
  "mcpServers": {
    "yachtime": {
      "command": "npx",
      "args": ["-y", "github:enudler/yachtime-mcp"]
    }
  }
}
```

### Or run from a local clone

```bash
git clone https://github.com/enudler/yachtime-mcp.git
cd yachtime-mcp
npm install
```

```json
{
  "mcpServers": {
    "yachtime": {
      "command": "node",
      "args": ["/absolute/path/to/yachtime-mcp/src/index.js"]
    }
  }
}
```

### Signing in (Local mode)

Ask your assistant to sign in to YachTime:
1. It calls `yachtime_request_login_code` with your club email.
2. YachTime emails you a numeric one-time code.
3. Reply with the code — the assistant calls `yachtime_verify_login_code` and saves your session to `~/.yachtime/session.json`.

To let the assistant book and cancel, add `"env": { "YACHTIME_ALLOW_BOOKING": "1" }` to the config above. Without it the server only reads. See [How booking works](#how-booking-works).

---

## Option 2: Hosted Remote Server (HTTP + OAuth 2.1)

Host it on a server, homelab, or cloud container so web and mobile assistants (like **Gemini Connected Apps**) can connect over HTTPS.

### 1. Start with Docker Compose

```bash
git clone https://github.com/enudler/yachtime-mcp.git
cd yachtime-mcp
cp .env.example .env   # set PUBLIC_URL, and the rest as needed
docker compose up -d --build
```

Compose publishes the server on `127.0.0.1:3000` only (health check at `GET /healthz`). Put it behind HTTPS using your reverse proxy or tunnel (Traefik, Caddy, Nginx, Cloudflare Tunnel, Tailscale Funnel, etc.), and set `CLIENT_IP_HEADER` to the header that proxy fills with the caller's address. Without it every caller shares the proxy's address and one sign-in request limit.

### 2. Connect your AI client

Add your MCP endpoint URL:

```
https://yachtime.example.com/mcp
```

No manual API tokens are required:
1. Your client automatically discovers OAuth 2.1 metadata (`/.well-known/oauth-protected-resource` and `/.well-known/oauth-authorization-server`) and registers via `/register`.
2. A browser window opens `/authorize` with a YachTime sign-in form.
3. Enter your club email → receive YachTime's one-time code → enter the code on the page.
4. Your YachTime session is bound to an OAuth token persisted in `/data/oauth.json`, and you're redirected back to your AI client.

> **Firewall / Geo-blocking note:** If your server sits behind a WAF or country filter, allow requests to `/mcp`, `/register`, `/token`, `/.well-known/oauth-*`, and `/.well-known/openid-configuration*` from your AI provider's servers. `/authorize` is only visited by your own browser.

---

## Example Prompts

- *"What sailing types does YachTime offer?"*
- *"Show me open guided sails next week."*
- *"Which private boats are available on Thursday?"*
- *"What are my bookings this month?"*
- *"Book the 10:00 private sail on Seagull for Thursday."* (you get a preview first; it books only after you agree)
- *"Cancel my Thursday sailing."* (same: preview, then your go-ahead)

---

## Available Tools

| Tool | Description |
| --- | --- |
| `yachtime_list_services` | List sailing types offered by the club (IDs, titles, durations, prices). |
| `yachtime_list_availability` | Show open sailings for a service on/after a `YYYY-MM-DD` date — returns both scheduled group events (`eventId`) and private boat slots (`timeMinutes`, `resourceId`, `boat`). |
| `yachtime_my_bookings` | List your bookings for a given year and month (`1–12`), including each booking's `bookingId`. |
| `yachtime_book_sailing` | **Write.** Book a scheduled group event (`date`, `eventId`) or a private boat slot (`date`, `timeMinutes`, `resourceId`). Needs `YACHTIME_ALLOW_BOOKING=1`. The first call previews and returns a confirmation code; a second call with the code books. |
| `yachtime_cancel_booking` | **Write.** Cancel a booking by `bookingId`. Same switch and the same two calls. |
| `yachtime_auth_status` | Check whether a signed-in session is saved (the site may still have ended it). |
| `yachtime_request_login_code` | Local/manual login step 1: request a one-time email code. |
| `yachtime_verify_login_code` | Local/manual login step 2: verify the numeric code. |
| `yachtime_logout` | Clear the active YachTime session. |
| `yachtime_get_page` | Authenticated `GET` of one of the club's own pages (HTML summarized to text, links, and form field names). Exists only with `YACHTIME_ALLOW_RAW=1`. |
| `yachtime_post` | **Write.** Authenticated form `POST` to any `yoman.co.il` path, with no preview. Exists only with `YACHTIME_ALLOW_RAW=1`. |

### How booking works

Booking and cancelling each take two calls, and both need `YACHTIME_ALLOW_BOOKING=1`.

1. **Preview.** The first call changes nothing. It looks the sailing up on the site and returns what it found (the service, date, time and boat, or your booking's own line for a cancel) with a one-time code. If the sailing is not open, or the booking is not yours in the next 3 months, it fails here.
2. **Confirm.** The second call repeats the same arguments plus the code. The code works once, for 10 minutes, for those exact arguments, and only for the latest preview.

A booking then ends one of three ways: booked (with your club package when you have one), a payment link to finish on the site, or "outcome unknown" when the site stops answering at the last step. On unknown, check `yachtime_my_bookings` before trying again.

---

## Configuration (Environment Variables)

| Variable | Default | Description |
| --- | --- | --- |
| `MCP_TRANSPORT` | `stdio` | Set to `http` to run the remote Streamable HTTP + OAuth 2.1 server. |
| `HOST` | `127.0.0.1` | Address the HTTP server binds to. The Docker image sets `0.0.0.0`; outside Docker, set it yourself only if a proxy on another machine must reach it. |
| `PORT` | `3000` | HTTP port (when `MCP_TRANSPORT=http`). |
| `PUBLIC_URL` | inferred from the request | Public HTTPS base URL advertised in OAuth metadata (e.g. `https://yachtime.example.com`). Always set it when hosting. |
| `YACHTIME_STATE_DIR` | `~/.yachtime` | Directory for persisted sessions and `oauth.json` (`/data` in Docker). |
| `ALLOWED_EMAILS` | *(all club members)* | Optional comma-separated list of emails allowed to sign in, through the browser form or the login tools. |
| `CLIENT_IP_HEADER` | *(none)* | Header your reverse proxy fills with the caller's address, e.g. `cf-connecting-ip` behind Cloudflare. Used to limit sign-in and registration requests per caller. Name only a header the proxy overwrites; a header a caller can send lets them dodge the limit. Unset, the connection's own address is used. |
| `MCP_AUTH_TOKEN` | *(optional)* | Static bearer token (min 16 chars) for clients that don't support OAuth, such as a gateway. Sent as `Authorization: Bearer <token>`, or as the path `/mcp/<token>`. A shorter value is ignored. |
| `YACHTIME_ALLOW_BOOKING` | `0` | Set to `1` to allow `yachtime_book_sailing` and `yachtime_cancel_booking`. |
| `YACHTIME_ALLOW_RAW` | `0` | Set to `1` to add the raw `yachtime_get_page` and `yachtime_post` tools. They reach site addresses directly, without a preview or a code, so leave it off unless you need them. |

---

## Security

- **What it can do.** With booking on, it books and cancels sailings as you, and a booking can use your club package. It never enters card details: when a sailing needs payment, you get the site's payment link.
- **Two calls for every write.** Booking and cancelling return a preview of the real sailing or booking and a one-time code first (10 minutes, single use, bound to the exact arguments). The code passes through the AI model, so also set these two tools to need your approval in your MCP client; they are marked as destructive.
- **Site text is untrusted.** Sailing names, booking notes and pages come from the club's site and reach the model as-is. The raw `yachtime_get_page` and `yachtime_post` tools are off by default for this reason: with `YACHTIME_ALLOW_RAW=1` they skip the preview and the code.
- **Who can sign in.** In hosted mode any club member can sign in with their own email and one-time code, and each gets their own session. Set `ALLOWED_EMAILS` to limit it to yourself. Five wrong codes lock an email for 15 minutes, on the browser form and the login tool alike. Sign-in and registration requests are limited to 30 per caller address per 15 minutes (see `CLIENT_IP_HEADER`).
- **The static token is a shared key.** Everyone who holds `MCP_AUTH_TOKEN` uses the one session saved in `session.json`. Keep it in a secret store and prefer the header form: the path form ends up in proxy logs.
- **What is stored.** Site session cookies and OAuth tokens, in `session.json` and `oauth.json` under `YACHTIME_STATE_DIR` (mode 0600). OAuth tokens are stored as SHA-256 hashes; the site session cookies are plain text, so anyone who can read `session.json` or `oauth.json` can act as you. Access tokens last 30 days, refresh tokens 90. Nothing is sent anywhere except `yoman.co.il`. Logs hold the method, path and status of each request, never emails or tokens.
- **Hosting.** Publish it over HTTPS only, and keep port 3000 off the network: the server binds to `127.0.0.1` unless `HOST` says otherwise, and the compose file publishes the container's port on `127.0.0.1` only.

Found a security problem? Please report it privately through this repository's **Security → Report a vulnerability**.

---

## Development

Requirements: Node.js 22+

```bash
npm install
npm test              # run unit tests (no network)
npm start             # run local stdio server
npm run start:server  # run HTTP + OAuth 2.1 server on 127.0.0.1:3000
```

## License

[MIT](LICENSE)
