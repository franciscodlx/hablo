# Deploying Hablo

Hablo runs as one Docker image behind any HTTPS reverse proxy that passes WebSockets. The reference
deployment is a homelab behind Cloudflare Tunnel (ADR 0016). Toll-fraud guards: ADR 0017.

## 1. Prove the image

```bash
pnpm container:smoke   # build, refuse unsafe settings, run hardened, whole text-call mission, drain
```

## 2. Publish it

Hablo owns its public entrance (ADR 0018): a Cloudflare Tunnel, its route and its DNS record, declared in
`deploy/infra`. Once:

```bash
cp deploy/infra/terraform.tfvars.example deploy/infra/terraform.tfvars   # your Cloudflare account ID
export CLOUDFLARE_API_TOKEN=…    # a token with Account › Cloudflare Tunnel › Edit and Zone › DNS › Edit
pnpm infra:plan                  # what it will create: tunnel "hablo", its route, CNAME hablo
pnpm infra:apply
pnpm deploy:homelab --tunnel     # hands the tunnel token to the server and starts the connector
```

Every later deploy:

```bash
pnpm deploy:homelab              # copies the sources, builds on the server, waits for /healthz
SMOKE_URL=https://hablo.franciscodlx.dev pnpm smoke   # read-only checks of the public origin
pnpm preflight [--mode=demo] [--muse]                 # deployment + server settings + Twilio account (ADR 0024)
```

The first deploy writes a **showcase** `.env` on the server: `OUTBOUND_MODE=simulated` (web text calls,
no telephony costs) with a random `LIVE_SECRET` and `PRESENTER_KEY`. The `tunnel` service delivers
`hablo.franciscodlx.dev` → `http://app:7310`.

## 3. Connect Twilio

1. Upgrade the Twilio account (trial accounts can't use ConversationRelay) and buy a voice number. For
   `demo` mode, buy a second one: the demo clinic.
2. Put the credentials in your local `.env` (never in git): `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`,
   `TWILIO_PHONE_NUMBER`, `DEMO_RECEPTIONIST_NUMBER`, `MUSE_API_KEY`, and `OUTBOUND_MODE=demo`. Keep
   `LIVE_SECRET` and `PRESENTER_KEY` (32+ and 16+ characters): `deploy --sync-env` refuses an `.env`
   the production container would not boot with (ADR 0024), and copying one without them used to take
   the site down.
3. Point the account at the deployment:

   ```bash
   pnpm twilio:setup            # dry run: what would change, and the dialing permissions
   pnpm twilio:setup --apply    # numbers → /twilio/voice (+ texts → /twilio/sms) and /twilio/receptionist; creates the TwiML App
   ```

4. For calls from the browser, create an **API key** in the Console (Account → API keys) and put
   `TWILIO_API_KEY_SID`, `TWILIO_API_KEY_SECRET` and the TwiML App SID (`TWILIO_TWIML_APP_SID`) in `.env`.
5. For "call me", set `CALL_ME_CODE` (6+ characters) and share it with the judges.
6. Send the `.env` and restart: `pnpm deploy:homelab --sync-env`. Call the number.

In the Console, under **Voice → Settings → Geo permissions**, enable only the countries you need and keep
high-risk special and toll-fraud ranges off (`pnpm twilio:setup` reports them).

## Profiles

| `OUTBOUND_MODE` | Who Hablo calls                                    | Needs                                          |
| --------------- | -------------------------------------------------- | ---------------------------------------------- |
| `simulated`     | The simulated network (the web page answers)       | nothing; rule brain allowed                    |
| `demo`          | Every mission → the demo clinic; you for callbacks | Twilio, two numbers, Muse                      |
| `live`          | The real target, for `LIVE_TRUSTED_CALLERS` only   | Twilio, Muse, trusted callers, geo permissions |

The image refuses to start in production with signatures off, without `LIVE_SECRET`, with real callers on
the rule brain, or with `live` calls for anyone.

## Operations

- **Deploys drain**: new callers hear "busy" and `/healthz` answers 503 while calls in progress get 50 s.
- **Logs**: `docker compose -f ~/hablo/src/deploy/compose.yaml logs -f app` on the server. Phone numbers
  are masked; signatures and tokens are redacted.
- **Data**: missions live in the `hablo_data` volume (`/data/hablo.db`).
- **Relay signature behind the proxy**: a rejected relay handshake logs the host and path it received,
  to compare with the `wss://…/relay` URL Twilio signed.
