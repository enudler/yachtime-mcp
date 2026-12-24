# YachTime MCP

Lets an AI assistant check open sailings, list your bookings, and book or cancel sailings at a club that uses the YachTime scheduler (`yoman.co.il/YachTime`).
Unofficial. Not affiliated with YachTime or yoman.co.il. It signs in as you and drives the club's own web pages, so it can break when the site changes.

## What it does

- Lists the club's sailing types, with ids, durations and prices.
- Shows open sailings from a date: scheduled group events and private boat slots.
- Lists your bookings for a month.
- Books and cancels sailings, only when you turn it on, and only after a preview you agree to.
- Signs you in with the one-time code YachTime emails you.

Example prompts:
- "What sailing types does YachTime offer?"
- "Show me open guided sails next week."
- "Which private boats are available on Thursday?"
- "What are my bookings this month?"
- "Book the 10:00 private sail on Seagull for Thursday." (you get a preview first; it books only after you agree)
- "Cancel my Thursday sailing." (same: preview, then your go-ahead)

## How it runs

| Mode | Runs on | Transport | Who signs in | Use it when |
|---|---|---|---|---|
| Local | your computer, started by your AI app | stdio | you, through the assistant: email, then the code | one person, one computer |
| Hosted | a server you run (Docker) | Streamable HTTP at `/mcp` | OAuth 2.1: each member on the server's own sign-in page. Or a static bearer token for clients without OAuth | phone, web apps, several apps or people |

Supports both, from the same code.
Local: your YachTime session is saved in `~/.yachtime/session.json` on your computer.
Hosted: each OAuth sign-in's YachTime session and the hashed OAuth tokens are saved in `oauth.json`, and the static-token session in `session.json`, both under `/data` in a Docker volume.

## Install

### Local (stdio)

Requires Node.js 22 or newer.

Claude Code:

    claude mcp add yachtime -- npx -y github:enudler/yachtime-mcp

To allow booking and cancelling:

    claude mcp add yachtime -e YACHTIME_ALLOW_BOOKING=1 -- npx -y github:enudler/yachtime-mcp

Claude Desktop, Cursor and other apps with a JSON config:

```json
{
  "mcpServers": {
    "yachtime": {
      "command": "npx",
      "args": ["-y", "github:enudler/yachtime-mcp"],
      "env": { "YACHTIME_ALLOW_BOOKING": "0" }
    }
  }
}
```

From a clone: `git clone https://github.com/enudler/yachtime-mcp.git`, `npm install`, then use `"command": "node"` and `"args": ["/absolute/path/to/yachtime-mcp/src/index.js"]`.

### Hosted (Docker)

```bash
git clone https://github.com/enudler/yachtime-mcp.git
cd yachtime-mcp
cp .env.example .env   # set PUBLIC_URL, and the rest as needed
docker compose up -d --build
```

The included `docker-compose.yml`:

```yaml
services:
  yachtime-mcp:
    build: .
    restart: unless-stopped
    environment:
      PUBLIC_URL: ${PUBLIC_URL:-}
      MCP_AUTH_TOKEN: ${MCP_AUTH_TOKEN:-}
      ALLOWED_EMAILS: ${ALLOWED_EMAILS:-}
      YACHTIME_ALLOW_BOOKING: ${YACHTIME_ALLOW_BOOKING:-0}
      YACHTIME_ALLOW_RAW: ${YACHTIME_ALLOW_RAW:-0}
      CLIENT_IP_HEADER: ${CLIENT_IP_HEADER:-}
    volumes:
      - yachtime-data:/data
    ports:
      - "127.0.0.1:3000:3000"
volumes:
  yachtime-data:
```

- Set `PUBLIC_URL` to the server's public https address. Without it, OAuth links are built from the request's `Host` header.
- Set `ALLOWED_EMAILS` to your own email unless other club members should use your server.
- The port is published on `127.0.0.1` only. Put HTTPS in front with your reverse proxy or tunnel (Traefik, Caddy, Nginx, Cloudflare Tunnel, Tailscale Funnel), and set `CLIENT_IP_HEADER` to the header it fills with the caller's address. Without it every caller shares the proxy's address and one sign-in limit.
- Health check: `GET /healthz` returns `ok`. The image runs as the `node` user and has a Docker health check on it.

Connect a client:
- Claude (web, desktop, mobile): add a custom connector with the URL `https://yachtime.example.com/mcp`. The client registers itself and opens the sign-in page.
- Claude Code: `claude mcp add --transport http yachtime https://yachtime.example.com/mcp`
- A client without OAuth: set `MCP_AUTH_TOKEN` and send `Authorization: Bearer <token>`, e.g. `claude mcp add --transport http yachtime https://yachtime.example.com/mcp --header "Authorization: Bearer <token>"`. The path form `/mcp/<token>` also works, but ends up in proxy logs.

If a WAF or country filter sits in front, allow `/mcp`, `/register`, `/token`, `/.well-known/oauth-*` and `/.well-known/openid-configuration*` from your AI provider's servers. Only your own browser visits `/authorize`.

## Sign in

There is no password. YachTime emails you a numeric one-time code.

- Local, and hosted with the static token: ask the assistant to sign in. It calls `yachtime_request_login_code` with your club email, and you tell it the code; it calls `yachtime_verify_login_code`. The code passes through the chat and your AI provider. It works once.
- Hosted with OAuth: when you connect, a browser page on your server asks for your email and then the code. The code never enters the chat. Your YachTime session is then bound to the OAuth token your app gets.

Where the session is stored: `session.json` (local, or the static-token session) or `oauth.json` (OAuth sign-ins), under `YACHTIME_STATE_DIR`, mode 0600.

How long it lasts: until YachTime ends the site session, or you sign out. OAuth access tokens last 30 days and refresh tokens 90 days; after that, connect again.

Sign out: `yachtime_logout` deletes the saved site session. In hosted mode the OAuth token stays valid but can do nothing until someone signs in again with a code. To cut off every hosted client, stop the server and delete `oauth.json`.

Five wrong codes lock that email for up to 15 minutes, on the sign-in page and the login tool alike.

## Configuration

| Variable | Default | What it does |
|---|---|---|
| `MCP_TRANSPORT` | `stdio` | `http` runs the hosted Streamable HTTP + OAuth 2.1 server. The Docker image sets `http`. |
| `HOST` | `127.0.0.1` | Address the HTTP server binds to. The Docker image sets `0.0.0.0`. |
| `PORT` | `3000` | HTTP port. |
| `PUBLIC_URL` | taken from the request | Public https base URL used in OAuth metadata and links, e.g. `https://yachtime.example.com`. Always set it when hosting. |
| `YACHTIME_STATE_DIR` | `~/.yachtime` | Folder for `session.json` and `oauth.json`. The Docker image sets `/data`. |
| `ALLOWED_EMAILS` | empty (any club member) | Comma-separated emails allowed to sign in, on the sign-in page and through the login tools. |
| `CLIENT_IP_HEADER` | empty (the connection's address) | Header your reverse proxy fills with the caller's address, e.g. `cf-connecting-ip` behind Cloudflare. Used for the per-caller sign-in and registration limit. Name only a header the proxy overwrites; one a caller can set lets them dodge the limit. |
| `MCP_AUTH_TOKEN` | empty (off) | Static bearer token, at least 16 characters, for clients without OAuth. A shorter value is ignored. |
| `YACHTIME_ALLOW_BOOKING` | `0` | `1` allows `yachtime_book_sailing` and `yachtime_cancel_booking`. |
| `YACHTIME_ALLOW_RAW` | `0` | `1` adds the raw `yachtime_get_page` and `yachtime_post` tools. |

Risky switches, both off by default:
- `YACHTIME_ALLOW_BOOKING=1`: booking and cancelling real sailings. Each still needs a preview and a one-time confirmation code. A booking can use your club package.
- `YACHTIME_ALLOW_RAW=1`: `yachtime_post` sends any form to any `yoman.co.il` address as you, with no preview and no code. `yachtime_get_page` reads any page under the club's own pages. Leave it off unless you need them.

## Tools

| Tool | What it does | Changes anything? |
|---|---|---|
| `yachtime_list_services` | Lists sailing types: ids, titles, durations, prices. | No |
| `yachtime_list_availability` | Open sailings for a service on or after a `YYYY-MM-DD` date: group events (`eventId`) and private boat slots (`timeMinutes`, `resourceId`, `boat`), plus other dates with openings. | No |
| `yachtime_my_bookings` | Your bookings for a year and month (1–12), each with its `bookingId`. | No |
| `yachtime_book_sailing` | Books a group event (`date`, `eventId`) or a private boat slot (`date`, `timeMinutes`, `resourceId`). First call previews; second call with the code books. | Books a sailing, may use your club package; off unless `YACHTIME_ALLOW_BOOKING=1` |
| `yachtime_cancel_booking` | Cancels one of your bookings by `bookingId` (optional `year` and `month` of the sailing, for one more than two months ahead). First call previews; second call with the code cancels. | Cancels a booking; off unless `YACHTIME_ALLOW_BOOKING=1` |
| `yachtime_auth_status` | Says whether a signed-in session is saved (the site may still have ended it). | No |
| `yachtime_request_login_code` | Sign-in step 1: asks YachTime to email a code. | Sends you an email; starts a sign-in |
| `yachtime_verify_login_code` | Sign-in step 2: checks the code. | Saves the signed-in session |
| `yachtime_logout` | Deletes the saved session. | Deletes the session |
| `yachtime_get_page` | GET of one of the club's own pages, summarised to text, links and form field names. | No; exists only with `YACHTIME_ALLOW_RAW=1` |
| `yachtime_post` | Form POST to any `yoman.co.il` path, with no preview. | Anything the member can do; exists only with `YACHTIME_ALLOW_RAW=1` |

Booking and cancelling take two calls:
1. Preview. The first call changes nothing. It looks the sailing up on the site and returns what it found (service, date, time, boat, or your booking's own line for a cancel) and a one-time code. If the sailing is not open, or the booking is not among yours, it fails here. A cancel looks in the `year` and `month` you give (both or neither), then in the current month in Israel and the next two.
2. Confirm. The second call repeats the same arguments plus the code. The code works once, for 10 minutes, for those exact arguments, for the member signed in at the preview, and only for the latest preview.

A booking ends one of four ways: booked (with your club package when you have one); a payment link to finish on the site (the slot stays held); refused (the hold is released); or "outcome unknown" when the site gives no clear answer at the booking or pay step. On unknown, check `yachtime_my_bookings` before trying again.

After a cancel the server reads that month's bookings again, and the request is never repeated. A cancel ends one of three ways: cancelled (the booking is gone from a list that could be read); "outcome unknown" (it is still listed, or the list cannot be read), so check `yachtime_my_bookings`; or signed out, so sign in again and check `yachtime_my_bookings`.

## Security and privacy

- Data: the server reads your bookings, the club's sailings, and your name, email and mobile from the booking form. It stores only the site session cookies, your email, and OAuth records. It talks only to `yoman.co.il`.
- Storage: `session.json` and `oauth.json` under `YACHTIME_STATE_DIR`, mode 0600. OAuth access and refresh tokens are stored as SHA-256 hashes. The site session cookies and OAuth client secrets are plain text, so anyone who can read these files can act as you.
- Writes: booking and cancelling are off by default (`YACHTIME_ALLOW_BOOKING`), each needs a preview and a one-time code, and both tools are marked destructive. The code passes through the AI model, so also set these tools to need your approval in your MCP client.
- Site text is untrusted: sailing names, booking notes and pages come from the club's site and reach the model as-is. That is one reason the raw tools are off by default.
- Hosted clients: every `/mcp` call needs an OAuth token or the static token. OAuth uses dynamic client registration, exact `redirect_uri` match, PKCE S256 (required), and single-use auth codes that last 5 minutes. Registration and sign-in requests are limited to 30 per caller address per 15 minutes; at most 200 clients are kept, and the oldest unused one is dropped first. The sign-in page shows which app and which site you are connecting.
- Who can sign in: without `ALLOWED_EMAILS`, any club member can sign in to your server and gets their own session. Everyone who holds `MCP_AUTH_TOKEN` shares one session.
- Logs: method, path and status of each request. Never emails, codes or tokens; a token in the `/mcp/<token>` path is logged as `[redacted]`.
- Hosting: serve it over HTTPS only and keep port 3000 off the network. The server binds to `127.0.0.1` unless `HOST` says otherwise, and compose publishes it on `127.0.0.1` only.
- It never enters card details: a sailing that needs payment returns the site's payment link. It keeps no passwords (there are none) and sends nothing to third parties.

Found a security problem? Report it privately through this repository's Security → Report a vulnerability.

## Development

    npm install
    npm test              # unit tests, no network
    npm start             # local stdio server
    npm run start:server  # HTTP + OAuth 2.1 server on 127.0.0.1:3000

## License

MIT. Unofficial: not affiliated with YachTime or yoman.co.il.
