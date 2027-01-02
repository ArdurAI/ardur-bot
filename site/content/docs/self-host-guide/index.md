---
title: "Self-hosting"
description: "The signed-in product is a long-running API, a Graphile Worker, and Postgres. It uses the computer it is installed on by default. Docker, Podman, Kubernetes, and SSH are optional…"
source_path: "docs/self-host.md"
---

> [Source: docs/self-host.md](https://github.com/ArdurAI/ardur-bot/blob/__ARDUR_BOT_SOURCE_REF__/docs/self-host.md). Edit the source file, then run `python3 site/scripts/sync_docs.py` to refresh this page.

The signed-in product is a long-running API, a Graphile Worker, and Postgres. It uses the computer it is installed on by default. Docker, Podman, Kubernetes, and SSH are optional added computers. It is not a static site.

## Local (source checkout)

Same as the README quick start: `.env` from `.env.example`, Postgres via embedded binary, `pnpm dev`, then [http://127.0.0.1:5173](http://127.0.0.1:5173) (or `http://localhost:5173` — both loopback hosts are trusted). Electron during source development: `pnpm --filter @ardurbot/desktop dev` while that stack is up, choosing **Existing instance** with that address.

The installed desktop app's **This computer** choice does not use Compose. It starts an embedded Postgres on a loopback port, applies the database migrations, and runs the API and worker on this computer. See [What commands can do on this computer](#what-commands-can-do-on-this-computer) and [Local mode data](#local-mode-data) for what it keeps and how to reset it. A data folder that already contains `stack/.env` keeps the Docker Compose stack, including its remembered web port (45173 unless that port was taken). **Existing instance** is unchanged. Compose below remains the way to run a server or to add Docker.

For source development in WSL, keep the checkout and `data` directory in the Linux filesystem (for example, `~/ardurbot`), and run `pnpm dev` as your normal user. The host-run supervisor matches bot container UID/GID to that user. If Docker Desktop container IPs are unreachable, set `SANDBOX_CONTROL_VIA_LOOPBACK=true` in `.env`; this publishes the token-protected control service on a random loopback port. Leave this unset for the Compose-hosted supervisor.

Compose bot homes mount only their own subdirectory of the application volume using Docker volume semantics. Docker's internal volume paths are never used as host bind mounts.

### What commands can do on this computer

On this computer, commands start in the bot's own folder or a folder you add, and file tools stay inside those folders; the approvals you require are what keep a command away from other files. Known secrets are hidden from command output. Disk and CPU use are not capped; a command stops after five minutes.

### Local mode data

**This computer** keeps everything in the app's data folder:

- `postgres/`: the database cluster, listening on 127.0.0.1 only, on the port in `postgres.port`.
- `data/`: files bots create, and `tool-programs/`, the folder where your local MCP programs start.
  `logs/`: `postgres.log`, `api.log`, `worker.log`, and
  `local-mode.log`, which holds the details a setup message leaves out.
- `secrets.env` (readable only by you): `POSTGRES_PASSWORD` for the cluster's superuser,
  `APP_DATABASE_PASSWORD` for the application role, and the services' keys.

The superuser `ardurbot` is only used to create the application database and its role at each
start, and for your own maintenance. The database `ardurbot` belongs to the login role
`ardurbot_app`, which cannot create roles or databases, replicate, or bypass row security;
migrations, the API and the worker connect as it. Its password is set on the role at every start,
so removing `APP_DATABASE_PASSWORD` from `secrets.env` replaces it. Removing `POSTGRES_PASSWORD` or
`ENCRYPTION_KEY` does not: without them the database cannot be opened. On the first start, the
password file that initdb reads is written to a private folder inside the data folder, never the
shared temp folder, and removed afterwards. For maintenance while the app runs, connect as the
superuser, for example `psql "postgres://ardurbot:<POSTGRES_PASSWORD>@127.0.0.1:<port>/ardurbot"`.

**Reset local data** (in Settings, System, and beside the message when only a reset fixes a failed
start) stops the database, the services and any bot command they started, and moves `postgres/`,
`data/` and `secrets.env` together into `backups/local-data-<time>/` before starting fresh. If one
of them cannot move because a file is in use, nothing moves and the app says so. To undo a reset,
quit the app from its menu or its tray icon, move the new `postgres/`, `data/` and `secrets.env` out
of the data folder, and move the three from the backup into their place. Then start the app and sign
in again.

### Back up, move or remove the desktop app

The data folder with everything above is here:

| System | Data folder |
| --- | --- |
| macOS | `~/Library/Application Support/Ardur Bot` |
| Linux | `~/.config/Ardur Bot` |
| Windows | `%APPDATA%\Ardur Bot` |

**Back up.** Quit the app from its menu or its tray icon; closing the window can leave it running. Wait
until its icon is gone, because the database stops last. Then pack the whole folder into one archive:
**Compress** in the Finder, or on Linux
`(umask 077; tar -czf ardur-backup.tgz -C ~/.config "Ardur Bot")`. Do not copy the loose files to a USB stick: many
sticks lose the file permissions, and the database then refuses to start. The archive contains your keys
(`secrets.env`), so keep it as safe as a password. Folders of your own that a bot works in are elsewhere
and need their own backup.

**Restore, or move to another computer.** The new computer needs the same system, the same processor
type, and the same or a newer version of the app.

1. Install the app on the new computer. If you opened it already, quit it and move its data folder aside.
2. Unpack the archive so that the folder is in the place shown above, under the same name.
3. Start the app. Your bots, chats and files are there. The app can ask you to sign in again.
   On Linux, the app can name a system language
   that its database needs: version 0.1.0-alpha.2 and older tied the database to it. Add that language
   and press **Retry**. For German that is `sudo locale-gen de_DE.UTF-8` on Ubuntu,
   `sudo dpkg-reconfigure locales` on Debian and `sudo dnf install glibc-langpack-de` on Fedora.
4. If you had extensions, open **Settings > Extensions**, press **Start over** and install them again. The
   password store of the old computer protects their settings, so these cannot move along. Under another
   user name, uninstall your plugins too and install them again.
5. Codex, Claude Code and Ollama are not part of the data folder. Install them and sign in again if a bot
   uses them. Choose the folders of your own again if they are in another place now.
6. If this computer was connected to a server, connect it again. If an added computer says that its saved
   key is missing, edit it and enter its key and certificate files again.

Do not run the old and the new copy at the same time: both would run the same routines and answer the same
messages.

**Remove.** Turn off **Run on startup** under Settings, System (macOS and Windows) and quit the app. Then
remove it the way you installed it: move it to the Trash, `brew uninstall --cask ardur`,
`sudo apt remove ardur`, delete the AppImage file, or uninstall it in the Windows settings. Your data
stays. To delete the data too, delete the data folder; this cannot be undone. On a Mac, you can also
delete the entry "Ardur Bot Safe Storage" in Keychain Access. If you added other computers with a key or
certificates, delete the folder `~/.ardurbot/host` as well.

If the data folder contains `stack/.env`, the app runs its services in Docker, and chats and files are in
Docker volumes. Open a terminal in the `stack` folder for the commands below and run these two lines first,
with the version of the app in place of `1.2.3`. The app keeps both values out of `.env`; without them the
commands could change another installation on the same computer.

```bash
export COMPOSE_PROJECT_NAME=ardurbot-desktop
export ARDURBOT_IMAGE_TAG=v1.2.3
```

- **Back up** in this order: while the app is open, run the backup for published images under
  [Backup](#backup). It writes into `stack/backups`. Then quit the app and pack the data folder, so that
  the archive contains both.
- **Restore:** put the data folder in place before the first start, run the commands under
  [Restore](#restore) without the last `ardur up -d --wait`, and open the app.
- **Remove everything:** see [Remove an installation](#remove-an-installation), with
  `name=ardurbot-desktop`.

Where a command names the volume `ardurbot_appdata`, write `ardurbot-desktop_appdata`.

## Published images (no checkout)

Pull Postgres and `ghcr.io/ardurai/ardur-bot/app` into any empty folder. No clone or image build.
Requires Docker Engine 26+ (API 1.45+ for bot home volume subpaths), the Compose plugin, curl, and OpenSSL.

```bash
mkdir -p ardurbot && cd ardurbot &&
curl -fsSLO https://raw.githubusercontent.com/ardurai/ardur-bot/main/infra/compose/install-images.sh &&
bash install-images.sh
```

The installer downloads `docker-compose.images.yml` and `.env.images.example`, creates `.env` with
random secrets, then pulls and starts the images. It preserves an existing `.env` when rerun. For
the installer secret list, non-reuse rules, and recovery, see
[Self-host secrets checklist](/docs/self-host-secrets/). To customize the public URL, image tag, or
optional providers before startup, run `bash install-images.sh --prepare-only`, edit `.env`, then
run `bash install-images.sh`. Flags may be combined in either order: `--prepare-only`, `--local`.

`SANDBOX_PROVIDER` defaults to `docker`. The images Compose file runs a sandbox supervisor
(from the app image, on the internal network only). It downloads the computer image when a Docker bot first needs it.
Signup and local Docker computers work without an E2B account. Optional remote providers: set
`SANDBOX_PROVIDER` to `e2b`, `daytona`, or `box` and add the matching API key. The published-images
Compose stack requires `SANDBOX_SUPERVISOR_TOKEN` for every provider; leave it empty and `compose up` fails closed.

Optional: set `OPENROUTER_API_KEY` or connect a model in the UI after signup.
Auto Review uses that LLM checker by default. To use TypeSafe Jev instead, set
`ARDURBOT_AUTO_REVIEW_PROVIDER=jev` and `TYPESAFE_API_KEY`. Core still runs with neither.

The example defaults to `edge` (main builds). Every publish is multi-arch (`amd64` + `arm64`), so
arm64 hosts need no special tag. Do not assume `latest` is present until a stable release exists.

Open [http://127.0.0.1:5173](http://127.0.0.1:5173). The first registered user becomes the
deployment owner. Put TLS in front of `:5173` for a public host and set the three public origins to
that HTTPS URL.

Images Compose binds web to loopback (`127.0.0.1:5173`). Terminate TLS on the host and proxy
there. Vite preview same-origin-proxies `/api` and `/rpc`, so do not expose `:3100`. Set
`BETTER_AUTH_URL`, `WEB_ORIGIN`, and `API_URL` to that same HTTPS origin. The web app answers to the
host name of `WEB_ORIGIN`; set `ARDURBOT_HOST` only for one more name.

```Caddyfile
app.example.com {
	reverse_proxy 127.0.0.1:5173
}
```

Open **Workspace pane** on a bot, or send a message that uses the desktop, to see
the local Docker computer. For in-stack Caddy plus remote E2B computers, use the
[production Compose](#public-single-vm-deployment) path and `infra/compose/Caddyfile.prod`
instead of this host proxy.

### Restricted networks / mirror downloads

If the installer, Compose downloads, or image pulls are blocked, use the
[restricted-network guide](/docs/self-host-restricted-network/) for mirror settings and local files.

### Bot computer resource ceilings

Each Docker computer runs Xvfb, a window manager and a full Chromium driven by an agent that
decides for itself what to open, so it is capped. These defaults provide a starting point for the
Docker computer topology:

| Variable | Default | Accepts |
| --- | --- | --- |
| `ARDURBOT_COMPUTER_MEMORY` | `2g` | `2g`, `1536m`, a byte count. Minimum `6m`, Docker's own floor. Also caps swap, so the ceiling holds. |
| `ARDURBOT_COMPUTER_CPUS` | `2` | Whole or fractional cores, e.g. `1.5` |
| `ARDURBOT_COMPUTER_PIDS_LIMIT` | `2048` | A positive integer |

Set any of them to `0`, `none` or `unlimited` to remove that ceiling. A malformed value fails the
supervisor at startup naming the variable, rather than surfacing later as a failed bot.

## Docker Compose (single machine)

1. Copy `.env.example` to `.env` and set `POSTGRES_PASSWORD` (`openssl rand -hex 16`), plus `BETTER_AUTH_SECRET`, `ENCRYPTION_KEY`, `SCREEN_PROXY_SECRET`, and `SANDBOX_SUPERVISOR_TOKEN` to independent long random strings (32+ characters; 64 hex for `ENCRYPTION_KEY`; for example `openssl rand -hex 32` for each). All four are required: a service that still has an example value stops at startup and names the variable in its log (`docker compose logs api`). Keep existing `ENCRYPTION_KEY` values so stored credentials stay decryptable.
2. Optional: set `OPENROUTER_API_KEY` (and `COMPOSIO_API_KEY` if you want Plugins). You can also add model accounts in the app after signing up.
3. `docker compose --env-file .env -f infra/compose/docker-compose.yml up --build`. This also builds the computer image, through the `computer` service. The services start again by themselves after a crash, and after a reboot as soon as Docker runs; the same command with `stop` instead of `up --build` keeps them stopped.
4. Open the web origin (`http://127.0.0.1:5173` by default). The first registered user becomes the deployment owner; see [Change the owner](#change-the-owner).

On Windows, if an older clone with `core.autocrlf=true` leaves the computer pane hung on boot (`bash\r` in sandbox logs): from a clean worktree, set `git config core.autocrlf false`, run `git add --renormalize . && git checkout -- .`, then rebuild with `pnpm sandbox:build`.

Compose runs Postgres, the sandbox supervisor (Docker socket), API, worker, and a Vite preview of the web app. Bot computers are sibling containers on separate per-bot networks; only the supervisor and screen proxy join each one. A local `pnpm build:computers` build provides `ardurbot/computer:local`; otherwise the supervisor pulls `ghcr.io/ardurai/ardur-bot/computer:dev` for a prerelease version or the matching version tag for a stable version on first use. The API process does not get an unrestricted Docker socket; the supervisor owns the lifecycle.

Postgres stays on the Compose network only (not published on the host), matching the images
compose. Credentials come from `.env` (`POSTGRES_PASSWORD` is required). Prefer a URI-safe value
(`openssl rand -hex 16`); characters such as `@ : / ? # %` break the interpolated `DATABASE_URL`
inside Compose. Official Postgres images set user, password, and database only on first volume
init, so an existing `pgdata` volume keeps its original identity: keep those values in `.env`, or
change them in place with `ALTER ROLE` / rename. Recreate the volume only after a backup (or when
the data is disposable); `docker compose down -v` deletes all Postgres state. For host-side clients
(`pnpm db:migrate`, GUI tools),
add `infra/compose/docker-compose.postgres-host.yml` so Postgres is published on loopback
`127.0.0.1:5433`, or use
`docker compose --env-file .env -f infra/compose/docker-compose.yml exec postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB"'`.
Do not publish Postgres on a public interface.

The Docker supervisor is not published as its own image and is not exposed on the host. It runs from
the app image, stays on the internal Compose network, and holds the Docker socket because access to
it is equivalent to control of the Docker host. Docker sandboxes require `SANDBOX_SUPERVISOR_TOKEN`
(API, worker, supervisor). `SCREEN_PROXY_SECRET` signs browser-screen capabilities (API and web
proxy). Keep both distinct from `BETTER_AUTH_SECRET`.

New credentials use versioned AES-GCM with per-record salt and row-bound AAD. Legacy ciphertext stays readable.

On a VPS, put TLS in front of `:5173` (or serve the web build behind your proxy) and set:

```env
BETTER_AUTH_URL=https://app.example.com
WEB_ORIGIN=https://app.example.com
API_URL=https://app.example.com
```

A few quick wrong passwords from one address are refused for some seconds. Your proxy must therefore set
`X-Forwarded-For` to the address the connection comes from, and not pass on what a visitor sent. Caddy does
this by itself. Without the header, all visitors share one count. Behind Cloudflare, use the
[example for it](#public-single-vm-deployment) and leave "Remove visitor IP headers" off.

A server with a public address does not start without secrets of its own, whatever `NODE_ENV` says. If it
used the built-in development `ENCRYPTION_KEY` before, saved keys and sign-ins have to be entered again.

Cookies and CORS follow those origins. `SIGNUPS_ENABLED` / `SIGNUP_ALLOWLIST` seed the signup
policy when the API starts for the first time. They are not reapplied on restart, so configure them
before that first start.

With a nonempty signup allowlist, users—including existing accounts—must verify their email to sign
in. Configure SMTP below before enabling an allowlist or upgrading an allowlisted deployment.

For a public deployment, configure SMTP and an allowlist before the API's first start.
Keep an installation without email on a trusted local network.

### Verification and password recovery email

Password changes for signed-in users require no email configuration. Forgotten-password recovery
appears on sign-in only when a transactional email provider is available. Ardur uses a
provider-neutral contract and ships an SMTP adapter, so Amazon SES, Resend, and self-hosted SMTP
servers use the same configuration:

```env
SMTP_URL=smtps://smtp-user:replace-with-password@smtp.example.com:465
EMAIL_FROM=Ardur <no-reply@example.com>
```

For Resend, use `smtp.resend.com`, username `resend`, and an API key as the password. For Amazon
SES, use the regional SMTP endpoint and SES SMTP credentials; these are different from ordinary AWS
access keys. Verify the sender/domain with the provider before testing delivery. Keep credentials in
`.env`, never in tracked files. `smtps://` uses implicit TLS; `smtp://` is also supported but requires
STARTTLS. Ardur rejects configuration that disables TLS or certificate verification.

Local source development can use the offline email emulator instead. It captures email without
contacting a provider:

```env
EMAIL_EMULATOR=true
```

The emulator is forcibly disabled when `NODE_ENV=production`, requires the API to bind to a
loopback host, and does not start on a server with a public address. In `NODE_ENV=development`, captured messages are available from
`http://127.0.0.1:3100/api/dev/emails` with cache disabled; the API logs only delivery
metadata, never reset tokens. The inbox route is not registered in test, staging, or production.

### A forgotten password without email

A server without an email provider cannot send a reset link. The person who runs the server makes one:

```bash
docker compose --env-file .env -f infra/compose/docker-compose.prod.yml exec api \
  pnpm password:reset person@example.com
```

For another installation, use its own Compose file. In a source checkout without Docker, run
`pnpm password:reset person@example.com`. The link works once, within an hour, and ends the other
sign-ins of this account. Whoever opens it can take over the account, so give it only to its owner.
Paired devices keep their access; the owner of the server can remove them in Settings, under Devices.

### Logging

Backend services write structured logs to stdout. `LOG_LEVEL` is `debug`, `info`, `warn`, `error`,
or `off` (default `info`). Production defaults to `LOG_FORMAT=json`; development defaults to pretty
unless you set `json` or `pretty`.

Axiom is optional. Set both `AXIOM_TOKEN` and `AXIOM_DATASET` for ingest to one shared dataset.
Services set `service.name` (`ardurbot-api`, `ardurbot-worker`, `ardurbot-sandbox-supervisor`,
`ardurbot-updater`). A partial Axiom config logs a one-time warning and stays off. `AXIOM_EDGE` is a
regional hostname; `AXIOM_EDGE_URL` must be https and wins when both are set.

Compose passes these into the API, worker, supervisor, and updater. Computer containers and updater
child commands do not receive them.

Optional:

```env
SIGNUPS_ENABLED=true
SIGNUP_ALLOWLIST=you@example.com,@company.com
SANDBOX_PROVIDER=docker   # or none, e2b, daytona, box. Keep fake only for pnpm test.
AGENT_RUNTIME=pi          # Keep scripted only for pnpm test.
WAKEUP_DRIVER=graphile
SANDBOX_IDLE_MS=600000    # pause the bot computer after 10 minutes idle
SANDBOX_COMMAND_TIMEOUT_MS=300000 # stop a shell command after 5 minutes
MAX_TOOL_CALLS_PER_TURN=  # optional Pi turn tool-call fuse; unset/0 = unlimited
E2B_API_KEY=              # when SANDBOX_PROVIDER=e2b
DAYTONA_API_KEY=          # when SANDBOX_PROVIDER=daytona
BOX_API_KEY=              # when SANDBOX_PROVIDER=box
```

### Ollama

Open **Settings → Models → Ollama**, then **Test**. The result shows the server version and
installed models. **Save** stores a keyless connection. Choose an installed model and use it as
the space default, or select it under **Local** in a bot's model settings to pin that bot.
No Ardur environment variables or hand-entered model list are required.

The desktop app and a source checkout without containers suggest `http://127.0.0.1:11434`. The
published Compose file and the source file `infra/compose/docker-compose.yml` suggest
`http://host.docker.internal:11434`, because the API and worker run in containers. Both files add
`extra_hosts: ["host.docker.internal:host-gateway"]` to both services. Docker Desktop resolves
that host name on macOS and Windows; Docker Engine uses the gateway mapping on Linux. On Linux,
Ollama must listen on an interface reachable from the container gateway, with access restricted
to the intended clients. The mapping alone cannot reach a service bound only to host loopback.
See Docker's [host access documentation](https://docs.docker.com/reference/cli/docker/container/run/#add-entries-to-container-hosts-file---add-host)
and [Compose extra_hosts reference](https://docs.docker.com/reference/compose-file/services/#extra_hosts).

The deployment owner can open **Pull model**, enter a name or choose `qwen3:0.6b` or
`llama3.2:1b`, and watch download progress. **Cancel** closes the pull request. Ollama retains
partial layers for a later retry; cancelling is not model deletion. These IDs are listed in the
[Qwen3 library](https://ollama.com/library/qwen3:0.6b) and
[Llama 3.2 library](https://ollama.com/library/llama3.2:1b). Pulls use network bandwidth and local
disk space. Mobile displays the connection and installed models without connection or pull controls.

Discovery uses the native API's [List Local Models](https://github.com/ollama/ollama/blob/main/docs/api.md#list-local-models),
[Show Model Information](https://github.com/ollama/ollama/blob/main/docs/api.md#show-model-information),
and [Version](https://github.com/ollama/ollama/blob/main/docs/api.md#version) sections. Model names
and optional parameter sizes come from `models[].name` and `models[].details.parameter_size`.
Image and thinking support come from `capabilities`; the context limit comes from the model's
`model_info` family `context_length`. Missing capabilities remain disabled. Missing or ambiguous
context metadata prevents a pin from running; the legacy local environment fallback is not used.

Ollama gives a model less room than the model supports: 4,096 tokens by default on a computer
with less than 24 GB of graphics memory. A bot's instructions and tools alone need about 8,000,
and Ollama cuts off what does not fit without an error. Before a run, Ardur loads the model, reads
the real size from `/api/ps`, and works with that number. Below 16,384 tokens the bot does not
start and says why. Raise the context length in the Ollama app's settings, or start the server with
`OLLAMA_CONTEXT_LENGTH=32768`; more is better if the memory allows it. See Ollama's
[context length guide](https://docs.ollama.com/context-length).
[Pull a Model](https://github.com/ollama/ollama/blob/main/docs/api.md#pull-a-model) documents the
streamed `status`, optional `digest`, `completed`, and `total` fields.

Inference reuses the guarded OpenAI-compatible transport at `/v1`. Ollama's native
[`think` field](https://github.com/ollama/ollama/blob/main/docs/api.md#generate-a-chat-completion)
and [thinking controls](https://docs.ollama.com/capabilities/thinking) vary by model; Qwen3 and
DeepSeek R1 are documented thinking examples, while some newer models expose named levels.
This adapter offers **On** and **Off**, not named effort levels. Pin effort `none` maps to
`reasoning_effort: "none"` (thinking off), and `low`, `medium`, and `high` all map to
`reasoning_effort: "medium"` (thinking on) through Ollama's
[OpenAI compatibility mapping](https://docs.ollama.com/api/openai-compatibility#v1chatcompletions).
When `/api/show` includes `thinking.values`, Off is offered only if it includes `false`.
The existing bot field stores Off as `off`; the Ollama runtime snapshot records `none`.
Models without the `thinking` capability store null effort and display **Effort: not applicable**.

The credential store contains the URL and no API key. Its historical `hasKey` flag means the
connection is configured; the inference adapter supplies the same non-secret `local` placeholder as
other keyless transports so Pi does not hide the provider. Each run rechecks its installed model
and capabilities. A missing model stops with **Change model** and cannot select a hosted model.

### OpenAI-compatible server

To use the legacy deployment-configured provider for an operator-controlled OpenAI-compatible
server such as LM Studio, llama.cpp, or MLX, list its model IDs and an endpoint that both the
API and worker processes can reach:

```env
ARDURBOT_LOCAL_MODELS=qwen3:4b,llama3.1:8b,qwen3-vl
ARDURBOT_LOCAL_MODELS_URL=http://127.0.0.1:11434/v1
ARDURBOT_LOCAL_CONTEXT_WINDOW=32768
ARDURBOT_LOCAL_MAX_TOKENS=4096
# Optional: model ids on this endpoint that accept images (screenshot computer tools).
ARDURBOT_LOCAL_VISION_MODELS=qwen3-vl
```

The loopback default is suitable when running Ardur from a source checkout. From containers,
prefer a stable LAN RFC1918 address (not Compose service DNS alone). On Docker Desktop,
`host.docker.internal` also works.
On Docker Desktop, a bot computer shell can often reach services bound to host `127.0.0.1`
through that same hostname. Do not run sensitive unauthenticated services on loopback while
bots run, or firewall / block that path. Linux does not get `host.docker.internal` the same
way by default.
Only configure an endpoint you control: prompts, attachments, and tool results sent to that model
leave Ardur through this URL. Leave `ARDURBOT_LOCAL_MODELS` blank to disable the provider.

Each user can also connect their own OpenAI-compatible endpoint from **Connect a model** /
**Settings → Models** on web and mobile. Choose **OpenAI-compatible**, enter the server base URL
(for example `http://127.0.0.1:8000/v1`), the exact model id, and an optional API key.
Public hosts and ordinary hostnames need `ARDURBOT_OPENAI_COMPAT_ALLOW_PUBLIC=1` and HTTPS.
Literal private IP, loopback, and `host.docker.internal` targets do not. A model at one of those
addresses may stay silent for 10 minutes before the run counts as hung, any other model for 2
minutes, so use the IP address for a slow model of your own. If that endpoint's model
accepts images, enable **Supports images** under **Advanced** when connecting so attachments and
screenshot computer tools stay available. Existing connections default to disabled. For centrally
managed endpoints, the deployment-wide fallback remains
`ARDURBOT_OPENAI_COMPATIBLE_VISION_MODELS=gpt4o-vision,llava`.

For servers that accept standard `reasoning_effort`, enable **Supports thinking** under
**Advanced** when connecting. The setting is saved on the connection (no env var or restart).
Existing connections default to disabled. Reconnect former Qwen-list or deployment-local models
via **Settings → Models** and turn it on; the old environment list is no longer read.

Enabled connections default to medium thinking. Web and desktop expose **Thinking** in a bot's
advanced settings; mobile inherits the same backend policy. Ardur sends standard
`reasoning_effort` (`minimal`, `low`, `medium`, `high`, or `none` when off); the server owns
model-specific translation. Leave **Supports thinking** off when the server lacks standard effort
support. Existing token limits still apply; effort is not a separate reasoning-token budget.

Do not commit `.env`. Never put `COMPOSIO_API_KEY`, OpenRouter keys, or provider tokens in git, logs, or chat.

Optional messaging platforms (iMessage, Slack, WhatsApp, Telegram, Feishu/Lark) mount when their env credentials are set — see `.env.example`. Point a Feishu/Lark bot event subscription at `/api/v1/messaging/webhook/lark` (webhook/HTTP inbound only; do not enable long connection). Personal bots join groups only on iMessage. In Slack they answer direct messages; to have a bot in Slack channels, set `TEAM_CHAT_BOT_ID` to the ID of the bot that serves the whole team. [Use a bot in Slack](/docs/slack/) has the steps.

## Where bots run

The installed desktop app runs bots' work on the computer it is installed on. Docker, Podman,
Kubernetes and SSH machines are computers you add in **Settings → Computers**. Where a new
computer starts depends on how Ardur was installed:

- **The installed desktop app** runs its own database and services, and new computers start on
  this computer. It never asks where bots should run. **Settings → Computers** shows this
  computer with its free memory, CPU and disk, and the folders you added.
- **A desktop app that already runs a Docker Compose stack** (its data folder has `stack/.env`)
  keeps that stack and never asks where bots run. New computers start on Docker until you connect
  the host service with **Set up** in **Settings → Computers → This computer**. After that, a new
  bot on the built-in Ardur runtime still starts on Docker, where the computer is isolated from
  the host; only a bot pinned to a host-only native runtime (Claude Code, Codex, Antigravity,
  Hermes) starts on this computer. **Disconnect this computer** returns new computers to Docker.
  Computers already on Docker stay on Docker, and an owner who chose Docker earlier keeps Docker
  for new computers.
- **A server** (published images, production Compose, or a source checkout) keeps Docker as the
  default, because a shared server is not your own computer. An Electron app connected to it
  asks the owner once whether to keep Docker or run bots on the host, with a warning against the
  host on shared or public servers. The services of a Compose stack run in containers and reach your
  computer only through the connected app, which the published images support. The production and
  source Compose files do not: there the app does not ask, and bots always use the server's engine.
  Claude Code, Codex, Antigravity and Hermes need your computer, so they are not available there.
  Tool programs on the connected computer still work.

The Board runs the [Beads](https://github.com/gastownhall/beads) program (`bd`), and where it runs
depends on the server. With the published images it runs on the owner's own computer, through the
desktop app connected to the server, so `bd` must be installed there. Without that app, the Board
page says **Open the desktop app to use this board.**, and installing `bd` inside the containers
does not change it. Without `ARDURBOT_HOST_BRIDGE=api`, the server runs `bd` itself. The image that
Compose builds contains it. If you run the services without containers, install it where the API and
the worker run. See [Board](/docs/board/).

A computer keeps the engine it was created on. Moving an existing computer onto this computer is
not available until verified migration lands; see [Fleet](/docs/fleet/).

### Tool servers that are local programs

An MCP server can be a web address or a program. In the installed desktop app the owner adds
programs in **Settings → MCP → Edit config**. Copy the entry from the README of the tool server
next to the ones that are there, press **Review changes**, then **Apply**:

```json
{
  "mcpServers": {
    "tea": { "command": "/usr/local/bin/tea-tools", "args": ["--list", "green"] }
  }
}
```

A server that is not in the list any more is removed. Then **Review tools** opens for each new server.
It starts the program and lets you choose what the bots may use. The button on the server's card opens
it again.

On a server installation, programs are off, because they would run inside the
API and worker, next to the server's own secrets. To allow single programs anyway, set both of
these for the API **and** the worker, then restart them:

- `MCP_STDIO_ENABLED=true`
- `MCP_STDIO_ALLOWED_COMMANDS`: the exact commands, separated by commas, for example
  `/usr/local/bin/tea-tools`. A command that can start anything, such as `npx` or `sh`, allows
  everything.

With the published images and the production Compose file, both services read them from the `.env`
of the installation.

## Choosing a computer provider

The Electron desktop app is a client of the same API; [where bots run](#where-bots-run) says what each way of installing starts new computers on. `SANDBOX_PROVIDER=desktop` is a separate, explicit provider that always runs commands on the service host. The installed app's **This computer** path runs its API and worker with that provider and a folder list of its own.

- **Published images** (`docker-compose.images.yml`) default to `SANDBOX_PROVIDER=docker` with a
  local supervisor and published `ghcr.io/ardurai/ardur-bot/computer` image. No E2B account required.
  Optional: set `e2b`, `daytona`, or `box` plus the matching API key for remote computers.
- **Docker** is the quick-start default for published images and for a source checkout / full local
  Compose stack. Workspace bots share a persistent Team Computer by default; Private computers are
  optional. Keep the supervisor private, as the included Compose files do. The Compose file for a
  public server, `docker-compose.prod.yml`, has no supervisor: with it, choose E2B, Daytona or Box.
- **E2B** runs bot computers away from the Ardur host and is a good choice for public or multi-user
  production deployments. Ardur checkpoints the portable workspace and browser-profile directory to
  `DATA_DIR`; the E2B disk is a runtime cache, not the durable source of truth.
- **Daytona** provides the same remote-computer contract through Daytona sandboxes. Configure
  `DAYTONA_API_KEY` and optionally `DAYTONA_API_URL` / `DAYTONA_TARGET`.
- **Box by ASCII** provides a managed Linux desktop through `BOX_API_KEY` and optionally
  `BOX_API_URL`. Ardur always creates or resumes boxes with `noEnv: true`, keeps the portable
  workspace under `/home/user/ardurbot-home`, and refreshes a two-hour TTL. Box uses the shared Linux
  desktop runtime and protected port routes for concurrent bot desktops. Each bot has its own
  persistent Chrome profile; logins are not shared between bots.
- **Desktop provider** / **This Mac** runs commands on the API/worker host. On a server Docker stays
  the default, and an Electron app asks its owner once; if they choose This Mac, bots can use
  working directories under the home folder. Do not enable it on a public or shared service. macOS does not show its own permission
  dialog for this.
- **This computer** in the installed app uses the desktop provider with the app's own folder list.
  The API and worker run on that machine; see [What commands can do on this computer](#what-commands-can-do-on-this-computer).
  A folder you added that is missing (an unplugged drive, a renamed folder) is skipped until it returns,
  and Settings marks it. Do not point a public or shared service at this provider. macOS does not show its own permission dialog for these commands.
  On Windows, stopping the embedded database uses the library's forced process-tree kill; the next
  start uses Postgres crash recovery. Compose stays the way to run a server, and a setup that
  already has a Compose environment file keeps its stack.
- **Fake** is only an emulator for verification.
- **None** boots the product without a computer host (fallback when Docker/supervisor is not
  configured, or when a remote provider is selected without its API key).

For provider configuration and health checks, see the [provider setup guide](/docs/self-host-sandbox-providers/).

## Backup

Keep a copy of `.env` with every backup, in a safe place. Saved model keys and sign-ins are encrypted
with its `ENCRYPTION_KEY`. Without that key they cannot be read again.

### Published images

Run this in the folder with `.env` and `docker-compose.images.yml`. The app can keep running, but a file
that a bot is writing at that moment can end up half written in the backup. For an exact copy, stop the
app and the bots' computers first, and start the app again afterwards with
`docker compose --env-file .env -f docker-compose.images.yml up -d`:

```bash
docker compose --env-file .env -f docker-compose.images.yml stop api worker
docker ps -q --filter label=ardurbot.managed=true --filter volume=ardurbot_appdata | xargs -r docker stop
```

The backup:

```bash
(
  set -e
  umask 077
  out="backups/$(date +%Y%m%d-%H%M%S)"
  mkdir -p "$out"
  cp .env "$out/env"
  cp docker-compose.images.yml "$out/"
  docker compose --env-file .env -f docker-compose.images.yml exec -T postgres sh -c \
    'pg_dump --format=custom --no-owner --no-privileges -U "$POSTGRES_USER" "$POSTGRES_DB"' \
    > "$out/ardurbot.dump"
  docker compose --env-file .env -f docker-compose.images.yml run --rm -T --no-deps data-init \
    tar -czf - -C /data . > "$out/appdata.tgz"
  echo "Backup written to $out"
)
```

`ardurbot.dump` holds chats, settings and accounts. `appdata.tgz` holds the bots' files, uploads, boards
and shared memory. The copy of `.env` opens the saved keys in them, so store the folder where only you can
read it, and not only on this machine. If a command fails, delete that folder and run it again; if it keeps
failing, stop the app first. For a remote computer (E2B, Daytona or Box) the backup holds the bot's files as
Ardur last saved them, not later changes.

- Your account needs `sudo` for Docker: write `sudo docker` in place of every `docker`, here and below.
- You started the stack with another project name: add `-p <name>` after every `docker compose`, and use
  `<name>_appdata` where the bots' computers are stopped.

### Source checkout

```bash
./scripts/backup.sh
```

This dumps Postgres (`pg_dump`) and archives `data/` into `backups/<stamp>/`. A missing
`data/` produces an empty archive; database or archive errors fail the backup. Discard the
output directory of any failed run.

### Public server

Once the [nightly backup](#public-single-vm-deployment) is installed, this makes one right away:

```bash
sudo systemctl start ardurbot-backup.service
```

It prints nothing when it worked; then the newest folder in `/var/backups/ardurbot` is the backup. Only
root can read it. Folders older than a week are deleted with every backup, so copy one you want to keep
to another place (`sudo cp -a`), for example the one from before an update. `.env` is not in it: keep
your own copy.

## Public single-VM deployment

`infra/compose/docker-compose.prod.yml` runs the hosted product with Postgres, the API, worker, web app,
and automatic HTTPS through Caddy. It uses E2B for bot computers, so the VM never exposes a Docker
supervisor or browser containers. The root-equivalent updater sidecar is an explicit opt-in profile.

Before deploying to a new Ubuntu host, create and verify a key-only `deploy` account, then apply the
idempotent host-hardening baseline. It disables SSH passwords and root login, rate-limits SSH, allows
only SSH/HTTP/HTTPS through UFW, enables fail2ban, unattended security updates, AppArmor, audit rules,
and conservative kernel/network protections. Keep the provider console open until a fresh SSH login
succeeds after the script reloads SSH.

```bash
sudo DEPLOY_USER=deploy bash infra/compose/harden-host.sh
```

The production host also uses `infra/compose/docker-daemon.json` to enable live restore, bounded local
container logs, default no-new-privileges, and the kernel NAT path instead of Docker's userland proxy.

1. Point an `A`/`AAAA` record such as `app.example.com` at the VM and allow inbound TCP 80/443 and
   UDP 443. If you use Cloudflare, enable the proxy with **Full (strict)** TLS and copy
   `Caddyfile.cloudflare.example` to an operator-controlled path outside the public checkout. Set
   `CADDYFILE_PATH` to that absolute path. The example drops application requests that do not come
   from Cloudflare's [published IP ranges](https://www.cloudflare.com/ips/); reconcile those ranges
   whenever Cloudflare publishes a change. It also passes on each visitor's address, so that one
   person's failed sign-ins do not slow down others. A Cloudflare Tunnel can replace the public web listeners.
2. Clone the repository on the VM and create a root `.env` with production-only values. At minimum set
   `POSTGRES_PASSWORD`, `BETTER_AUTH_SECRET`, `ENCRYPTION_KEY`, `SCREEN_PROXY_SECRET`,
   `OPENROUTER_API_KEY`, the API key for your selected sandbox provider,
   `ARDURBOT_HOST`, the three public origins, and `SMTP_URL` and `EMAIL_FROM` for
   [email](#verification-and-password-recovery-email). Set `ARDURBOT_DEPLOY_DIR` when the checkout is not at
   the supported Linux default, `/srv/ardurbot`. Use URL-safe random values for database credentials.
   If you enable the `updater` profile, also set a dedicated `ARDURBOT_UPDATER_TOKEN` (at least 32
   characters) that differs from `BETTER_AUTH_SECRET`, `SANDBOX_SUPERVISOR_TOKEN`, and
   `SCREEN_PROXY_SECRET`.
3. Keep registration allowlisted while the service is private. With this list everyone confirms their
   address by email before the first sign-in, you too, so without the two email values nobody can
   register:

```env
NODE_ENV=production
ARDURBOT_HOST=app.example.com
# Optional operator-owned override, for example the Cloudflare allowlist file:
# CADDYFILE_PATH=/etc/ardurbot/Caddyfile.prod
BETTER_AUTH_URL=https://app.example.com
WEB_ORIGIN=https://app.example.com
API_URL=https://app.example.com
SIGNUPS_ENABLED=true
SIGNUP_ALLOWLIST=owner@example.com,reviewer@example.com
SMTP_URL=smtps://smtp-user:replace-with-password@smtp.example.com:465
EMAIL_FROM=Ardur <no-reply@example.com>
# e2b, daytona, or box, and its key. Without the key nobody can create a bot. The other two names
# are DAYTONA_API_KEY and BOX_API_KEY.
SANDBOX_PROVIDER=e2b
E2B_API_KEY=replace-with-the-key
AGENT_RUNTIME=pi
WAKEUP_DRIVER=graphile
DATA_DIR=/data
# Absolute path of this checkout as the Docker daemon sees it. /srv/ardurbot is the Linux default;
# set this explicitly for every other layout. See "The deploy directory must be one path" below.
ARDURBOT_DEPLOY_DIR=/srv/ardurbot
ARDURBOT_IMAGE_TAG=local
# Optional: required only with `--profile updater`.
# ARDURBOT_UPDATER_TOKEN=replace-with-32-plus-character-updater-token
```

4. Build the images from your checkout and start the stack, then verify its public health endpoint:

```bash
docker compose --env-file .env -f infra/compose/docker-compose.prod.yml \
  build --build-arg GIT_SHA=$(git rev-parse HEAD)
docker compose --env-file .env -f infra/compose/docker-compose.prod.yml up -d --wait
curl --fail https://app.example.com/health
```

**Build, do not pull, for a first deployment.** `ARDURBOT_IMAGE_TAG` ships as `local`, a tag no
registry serves, so the commands above build `api`, `worker`, and `web` from the checkout you just
cloned. The first start downloads only Postgres and Caddy. The opt-in command under
[Updater sidecar](#updater-sidecar) builds `updater` when needed.

Passing `GIT_SHA` is what makes `GET /health` report a `"revision"`; a locally built image has no
other way to know its commit. Prebuilt images from the registry bake it in at publish time, so when
you switch to a release tag you should leave `GIT_SHA` unset — a value in `.env` would override what
the image already knows.

Once a release has been published you can switch this host to prebuilt images by setting
`ARDURBOT_IMAGE_TAG` to that release tag and running `pull` followed by `up -d --wait --pull never`.
See [Published images and tags](#published-images-and-tags) for the tag contract.

The root `.env` is excluded from both Git and the Docker build context. The database, application data,
and Caddy certificates live in named Docker volumes.

The production Compose file pins Postgres and Caddy to multi-architecture manifest digests, and the
published application/updater builds pin their base-image digests. Refresh those pins deliberately
when taking upstream security updates; changing only the visible major tag does not change the
content while a digest is present.

For the single-VM production layout, install `infra/compose/backup-prod.sh` as
`/usr/local/sbin/ardurbot-backup` and enable the supplied `ardurbot-backup.timer`. It creates a verified
Postgres custom-format dump plus an application-data archive under `/var/backups/ardurbot`, with mode
`0600` and seven-day rotation. These local snapshots help with operator mistakes but are not a
substitute for an encrypted off-host backup or provider snapshot.

The scheduled backup uses `/srv/ardurbot` by default. For another deployment directory, set
`ARDURBOT_DEPLOY_DIR=/absolute/path/to/checkout` in a root-owned `/etc/ardurbot/backup.env`
(mode `0600`). The service reads this optional file on each run; the script uses the selected
checkout's `.env` and production Compose file. If the stack was started with a custom `-p`,
set the same `COMPOSE_PROJECT_NAME` in that file. For a manual run, export these variables instead.
When updating an existing backup installation, reinstall both the script and service unit,
then run `systemctl daemon-reload`.

## Restore

### Published images

Restore into an empty installation: on another machine, or on this one after the old installation is
[removed](#remove-an-installation). A new folder on the same machine is not enough, because it uses the same volumes. Use the same
version or a newer one. Put `docker-compose.images.yml` in a folder and the saved `env` next to it as
`.env`, then set `from` to the folder with the backup:

```bash
(
  set -e
  from="backups/<stamp>"
  ardur() { docker compose --env-file .env -f docker-compose.images.yml "$@"; }
  ardur create
  ardur up -d --wait postgres
  ardur exec -T postgres sh -c \
    'pg_restore --single-transaction --no-owner --no-privileges -U "$POSTGRES_USER" -d "$POSTGRES_DB"' \
    < "$from/ardurbot.dump"
  ardur run --rm -T --no-deps data-init tar -xzf - -C /data < "$from/appdata.tgz"
  ardur up -d --wait
)
```

If the database is not empty, the import stops at the first conflict and changes nothing. Bots get a new
computer with their files on the next message.

If a step after the import fails, running it all again stops at the data that is already there. In a new
installation that holds nothing else, [remove it](#remove-an-installation) and start over. **This deletes
everything in that installation**, so check first that it is the new one.

### Production snapshots

Snapshots of `backup-prod.sh` have the same two files; the script does not copy `.env`. They are in a
folder only root can read, so work in a root shell (`sudo -i`). Use the commands
above in the checkout, with `-f infra/compose/docker-compose.prod.yml`, and start with
`up -d --wait --pull never` when you build the images yourself. That file has no `data-init`, so bring
the files back with this line instead:

```bash
docker run --rm -i -v ardurbot-prod_appdata:/data busybox:1 tar -xzf - -C /data < "$from/appdata.tgz"
```

With another project name, use `<name>_appdata` there. Otherwise the files go into a new, unused volume
without an error.

### Source checkout

For backups created by `scripts/backup.sh`, use an empty database in the development
Compose stack, with application services stopped. The SQL import runs in one transaction and
stops on the first error, including conflicts with existing tables. Files are restored and
application services started only after the import succeeds. This script does not read `ardurbot.dump`
or `appdata.tgz`.

```bash
./scripts/restore.sh backups/<stamp>
```

## Remove an installation

**This deletes all chats, accounts, files and saved keys for good.** Make a [backup](#backup) first if you
may need them, and delete the bots in the app: this also removes their own computers, including those at a
remote provider (E2B, Daytona or Box). A Team Computer is not removed with its bots: if it is at a remote
provider, delete it there.

`docker compose ls -a` shows the installations on this machine. Put the name of the one you want to remove
into the first line, then run this in the folder with `.env` and `docker-compose.images.yml`:

```bash
name=ardurbot
docker compose -p "$name" --env-file .env -f docker-compose.images.yml --profile updater stop
docker ps -aq --filter label=ardurbot.managed=true --filter "volume=${name}_appdata" | xargs -r docker rm -f
docker compose -p "$name" --env-file .env -f docker-compose.images.yml --profile updater down -v
```

The third line is needed because the bots' computers are not part of the Compose file: as long as one exists,
`down -v` leaves the volume with the bots' files behind. `docker volume ls --filter "name=${name}_"` then
lists nothing.

For the production deployment, run the commands in the repository root with `name=ardurbot-prod` and
`-f infra/compose/docker-compose.prod.yml`.

## Upgrade

Update when no bot is busy: work that is running is interrupted. Make a [backup](#backup) first,
because the new version changes the database at its first start. Keep the `ENCRYPTION_KEY` in `.env`:
with another one, saved keys and sign-ins have to be entered again.

Bots can get a new computer with the update. Their files stay. Programs that a bot installed outside
its home folder are gone.

An older version does not work with a database that a newer one has changed. To go back,
[remove the installation](#remove-an-installation) and [restore](#restore) the backup with the version
that was running before. What happened after the backup is lost. If you run from a checkout, note that
version before the update: `git rev-parse HEAD` prints it.

Images of the old version stay on the disk until you remove them with `docker image rm`.

### Upgrade published images

Run this in the folder with `.env`:

1. Set `ARDURBOT_IMAGE_TAG` in `.env` to the tag of the new release with its `v`, for example `v1.2.3`,
   and leave `ARDURBOT_COMPUTER_IMAGE_REF` empty. With `edge`, leave the tag as it is. If you set
   `ARDURBOT_COMPUTER_IMAGE`, for example to a mirror, change it to the new version too.
2. Run the install script again:

```bash
curl -fsSLO https://raw.githubusercontent.com/ardurai/ardur-bot/main/infra/compose/install-images.sh &&
bash install-images.sh
```

The script keeps your `.env`. It downloads the new `docker-compose.images.yml`, so changes you made in
that file are lost. Then it pulls the images and starts the new version in place of the old one. The
bots' computers get their new image at the next message, which can take some minutes. The backup has
the old `.env` and the old `docker-compose.images.yml`: use both to go back.

### Upgrade Docker Compose on a single machine

Get the new version first, because its backup script also works where an older one did not:

```bash
git pull &&
./scripts/backup.sh &&
docker compose --env-file .env -f infra/compose/docker-compose.yml pull postgres &&
docker compose --env-file .env -f infra/compose/docker-compose.yml up -d --build
```

If you checked out a release tag, use `git fetch --tags && git checkout <new tag>` in place of
`git pull`.

To go back, run this in the checkout. **It deletes everything that came after the backup.** It also
removes the bots' computers of other Ardur installations on this machine; they get new ones with their
files on the next message.

```bash
test -s backups/<stamp>/ardurbot.sql &&
git checkout <old version> &&
docker compose --env-file .env -f infra/compose/docker-compose.yml build &&
docker compose --env-file .env -f infra/compose/docker-compose.yml stop &&
docker ps -aq --filter label=ardurbot.managed=true | xargs -r docker rm -f &&
docker compose --env-file .env -f infra/compose/docker-compose.yml down -v &&
sudo rm -rf data &&
./scripts/restore.sh backups/<stamp>
```

If the last line stops with a database error, run that line again: an old version can start to restore
before the new database is ready. Before the next update, go back to your branch with `git checkout`.

### Upgrade a public single-VM deployment

A Compose deployment on a published release tag upgrades by moving that tag:

```bash
docker compose --env-file .env -f infra/compose/docker-compose.prod.yml \
  pull postgres caddy api worker web
docker compose --env-file .env -f infra/compose/docker-compose.prod.yml \
  up -d --wait --pull never postgres caddy api worker web
```

These commands and the **Update** button for official releases keep your Compose file, and with it the
versions of Postgres and Caddy. When the release notes ask for the new one, get it with
`git fetch --tags && git checkout <new tag>` first.

A deployment on the default `local` tag has no registry to pull from, so it upgrades by rebuilding
the checkout instead:

```bash
git pull
docker compose --env-file .env -f infra/compose/docker-compose.prod.yml pull postgres caddy
GIT_SHA=$(git rev-parse HEAD) docker compose --env-file .env -f infra/compose/docker-compose.prod.yml \
  up -d --wait --pull never --build postgres caddy api worker web
```

`up --wait` does not report success until the new API is healthy and the worker and web containers
are running. The API applies database changes before it serves, so a change that fails keeps health
red. Each change is applied completely or not at all. A failed CLI recreate does not auto-roll back.
If it failed before the database was changed, recover with the previous `ARDURBOT_IMAGE_TAG` (or
rebuild `local`) and `up -d --wait --pull never`; otherwise go back as described [above](#upgrade).

The updater sidecar has its own image and tag so an update never recreates the process performing
it. Move it deliberately by setting `ARDURBOT_UPDATER_IMAGE_TAG` to the full `sha-<commit>` tag, then
running `docker compose … pull updater && docker compose … up -d --wait --pull never updater`.
Sidecar `/apply` and `/rollback` recover a failed recreate by redeploying the previously cached
image when possible; if that also fails, they report a possible mixed-version runtime.

Source checkouts (not Compose) still upgrade the old way: pull, rebuild with
`GIT_SHA=$(git rev-parse HEAD)`, run `pnpm --filter @ardurbot/db migrate`, then restart API and worker.
Product contracts stay compatible across cloud and self-hosted.

### Space privacy-boundary migration

Before upgrading across migration `20260830200000_space_scope_names_and_user_credentials`, check
that every existing model and voice credential still belongs to a member of its Space. This query
uses the pre-migration `workspaceId` column name and must return no rows:

```sql
SELECT 'model' AS credential_type, credential."id", credential."userId",
       credential."workspaceId" AS "spaceId"
FROM "user_model_credentials" AS credential
LEFT JOIN "space_members" AS membership
  ON membership."spaceId" = credential."workspaceId"
 AND membership."userId" = credential."userId"
WHERE membership."id" IS NULL
UNION ALL
SELECT 'voice', credential."id", credential."userId", credential."workspaceId"
FROM "user_voice_credentials" AS credential
LEFT JOIN "space_members" AS membership
  ON membership."spaceId" = credential."workspaceId"
 AND membership."userId" = credential."userId"
WHERE membership."id" IS NULL;
```

The migration renames columns used by the API and worker and is therefore a coordinated cutover,
not an online rolling migration. Stop the old API and worker, apply the migration, and start the new
versions together. Its lock waits are bounded so contention fails the migration instead of leaving
application traffic queued indefinitely.

### Published images and tags

`.github/workflows/publish-server-image.yml` publishes to `ghcr.io/<owner>/<repo>/…`, derived from
`${{ github.repository }}` and lowercased rather than hardcoded, so a fork's CI fills the fork's own namespace. For
this repository that is:

| Image | Contents |
| --- | --- |
| `ghcr.io/ardurai/ardur-bot/app` | api, worker, web, and sandbox supervisor — one image, multiple commands |
| `ghcr.io/ardurai/ardur-bot/computer` | Linux desktop used as each bot computer; Developer profile tags end in `-developer` |
| `ghcr.io/ardurai/ardur-bot/updater` | the updater sidecar, plus the Docker CLI |

`infra/compose/docker-compose.images.yml` is the no-checkout path for the app image plus Postgres;
the computer image is pulled on first use. The supervisor runs from the app image on the internal network only (not a separate
published supervisor image, and no host port). Production Compose (`docker-compose.prod.yml`) can
also pull the same app tags once `ARDURBOT_IMAGE_TAG` is set to a published value.

The installer and desktop launcher render `docker compose config` to resolve the selected computer
image from the app version and stack settings before startup. For a direct `docker compose`
invocation, set `ARDURBOT_COMPUTER_IMAGE_REF` to the image selected for the
running app: the exact version tag for a published release (for example,
`ghcr.io/ardurai/ardur-bot/computer:1.2.3`), or `ghcr.io/ardurai/ardur-bot/computer:dev` for
`edge` while the app has a prerelease version. If you set
`ARDURBOT_COMPUTER_IMAGE` to an explicit image reference, Compose uses that instead; the optional
legacy `ARDURBOT_COMPUTER_IMAGE_TAG` appends a tag to an untagged image name.

The organization owner must set the `computer` GHCR package visibility to **public** after its first
publish so Docker can pull it anonymously. The workflow cannot make that org setting. The Docker
supervisor prefers `ARDURBOT_COMPUTER_IMAGE` when set, then a locally built
`ardurbot/computer:local`, then `ghcr.io/ardurai/ardur-bot/computer:<app version>` for a release,
also a prerelease if `ARDURBOT_IMAGE_TAG` is its tag, or `:dev` for other prerelease builds. Set
`ARDURBOT_COMPUTER_CHANNEL=dev|release` to select the channel explicitly. On a missing image, the first bot waits for one shared pull and shows download progress.
You can pre-pull the resolved name into Docker or Podman. Developer computers use the same tag
with `-developer`, and Kubernetes pods and added engines resolve names the same way; see
[compute profiles](/docs/compute-profiles/#decisions-and-boundaries).

If you deploy from your own fork, set `ARDURBOT_IMAGE`, `ARDURBOT_UPDATER_IMAGE`, and
`ARDURBOT_COMPUTER_IMAGE` to your namespace — your CI cannot publish into someone else's. The
Developer computer profile ignores the image override by design; if bots use Developer, retag your
fork's developer image to match upstream's so the local engine finds it without pulling.

| Tag | Published on | Moves? |
| --- | --- | --- |
| `local` | nothing — built locally by `up --build` | rebuilt in place |
| `local-<full-commit>` | nothing — built on the server by a fork update | never |
| `vX.Y.Z`, `vX.Y` | release tags | conventionally no / on patch releases |
| `X.Y.Z` | release tags, computer image only | conventionally no; matches the running app version |
| `latest` | stable `vX.Y.Z` tags only (not prereleases) | yes, to the newest stable release |
| `sha-<full-commit>` | release tags and manual runs for all images; dev pushes for computer only | source-addressed; used by the updater sidecar |
| `dev` | pushes to dev, computer image only | yes, to the newest dev build |
| `<tag>-developer` | wherever a computer tag above is, for the Developer profile | as its Standard tag |
| `edge` | manual runs on main | yes, to the newest manual main build |

Every publish is multi-arch (`amd64` + `arm64`): each
architecture builds natively on its own runner and one manifest is assembled per image. Until a
stable `vX.Y.Z` has been published, GHCR may only have `dev` and `sha-*` computer tags; do not pin
`latest` unless that tag exists in the registry.

Building the images yourself does not need QEMU. `docker compose up --build` builds for the host's
own architecture, and a fork publishing multi-arch images should do what `publish-server-image.yml`
does: build each architecture on a native runner (GitHub Actions provides `ubuntu-24.04-arm` for
public repositories) and merge the digests into one manifest. QEMU emulation
(`docker/setup-qemu-action`, `binfmt`) still works if you have no native arm64 machine, but it is
many times slower, hours rather than minutes for the `computer` image.

The updater resolves the newest stable `vX.Y.Z` source tag but deploys its `sha-<full-commit>` image,
not `latest` or a moving minor tag. A registry tag is not an OCI digest and GHCR package writers can
replace it, so the trust boundary remains this repository's publishing credentials. The workflow
reduces that boundary by using SHA-pinned actions, read-only pull-request jobs, digest-pinned base
images, SBOM/provenance output, and a GitHub build attestation. Operators who require registry-level
content addressing can pin `ARDURBOT_IMAGE` outside the automatic updater to a verified digest.

Rollback never contacts the registry: it redeploys the previous tag from the local Docker cache,
so a later tag move cannot change rollback content. Do not prune the previous application image
until the next update has been accepted. If it is missing, rollback fails closed instead of pulling
new content under an old tag.

To populate the registry the first time, run the workflow manually (`workflow_dispatch`) or push a
`v*` tag. A manual run produces `sha-<full-commit>`; only a stable `vX.Y.Z` tag (no prerelease
suffix) produces `latest`, and any `v*` tag produces semver tags. The updater ignores prereleases
and refuses the official path until a stable `vX.Y.Z` exists.

### Updater sidecar

Compose production deployments offer an opt-in `updater` profile on a private `control` network.
Normal deployments do not start it or require its credential. To enable it, set a dedicated
`ARDURBOT_UPDATER_TOKEN` and explicitly start the profile:

```bash
docker compose --env-file .env -f infra/compose/docker-compose.prod.yml \
  --profile updater up -d --build updater
```

If the server is already running, restart its API as well, because it reads the credential when it starts:

```bash
docker compose --env-file .env -f infra/compose/docker-compose.prod.yml \
  up -d --wait --no-deps --no-build --pull never api
```

The server's owner then finds **Check for updates** and **Update** in **Settings → Updates**. Make a
[backup](#public-server) before you press **Update**: the updater does not make one. The page waits while the
server restarts and says how the update ended. When the updater refuses to start, the page says why.
When an update that started fails, the reason is in the updater's log:

```bash
docker compose --env-file .env -f infra/compose/docker-compose.prod.yml \
  --profile updater logs updater
```

The button renews only Ardur's own services. For security updates of Postgres and Caddy, make a backup,
wait until no bot is working, get the new Compose file with `git fetch --tags && git checkout <new tag>`
(with `git pull` for a repository of your own) and run this. The server is away for a moment:

```bash
docker compose --env-file .env -f infra/compose/docker-compose.prod.yml \
  up -d --wait --no-deps postgres caddy
```

If your `.env` sets `POSTGRES_IMAGE` or `CADDY_IMAGE`, change them to the new versions first.

### Go back with the updater

The updater can start the version from before the last update with the button again, from the image that
is still on this machine. When the update changed the database, it refuses: then restore a backup, as
described [above](#upgrade). Do not use it after an update by hand. Run this in the checkout:

```bash
docker compose --env-file .env -f infra/compose/docker-compose.prod.yml \
  --profile updater exec -T updater node -e '
    const headers = { authorization: `Bearer ${process.env.ARDURBOT_UPDATER_TOKEN}` };
    fetch("http://127.0.0.1:7092/rollback", { method: "POST", headers })
      .then((answer) => answer.json())
      .then((run) => console.log([run.error, run.restartAdvice].filter(Boolean).join(" ")));'
```

It prints which version runs now, or why it did not go back. Run it only once: a second time starts the
newer version again. If you update from a repository of your own, the checkout stays at the newer
version.

### How the updater works

The updater also exposes `/health`, `/state`, `/plan`, `/apply`, and `/rollback` at `http://updater:7092` with
`ARDURBOT_UPDATER_TOKEN`. Operator CLI upgrades above do not need it; the sidecar is for automated
apply/rollback over that private HTTP API.

The API cannot update itself — its image has no `.git`, and nothing inside the container would
restart it — so the work happens in a separate `updater` container that outlives the recreate:

- *Official repository:* resolves the newest stable release and its source commit with
  `git ls-remote --tags`, pins the corresponding full `sha-<commit>` image tag in `.env`, keeps the
  outgoing tag in `ARDURBOT_IMAGE_TAG_PREVIOUS`, explicitly pulls the new image, then runs
  `up -d --wait --pull never`. No build runs on the server.
- *Fork (Advanced):* a fork has no published images, so the sidecar fast-forwards the checkout in
  `ARDURBOT_DEPLOY_DIR`, runs `build` and then `up -d`. This builds on the server and takes minutes
  rather than seconds. Bots keep working during the build and pause only while the services are
  replaced. Point it only at a fork you control and have reviewed — the sidecar runs that
  Compose file through a root-equivalent Docker socket.

Updates and rollbacks run one at a time. A failed pull or build leaves running services alone; a failed recreate restores the previous environment
pin and attempts to redeploy the cached previous image. A failed fork build also restores the
pre-update branch and commit (including when checkout succeeded but merge did not) so a later
manual `--build` cannot deploy the rejected or unintended revision. Database migrations are not
reversed. The sidecar never recreates itself, never touches Postgres or Caddy, and never runs
migrations — that ordering belongs to the API start command.

Use an `https://` address for the checkout's `origin`. As it is set up here, the updater has no SSH key
and no password, so it can read only a repository that is open to everybody. Update a private one by
hand. Merges are fast-forward only. A dirty or
untracked source tree fails closed before anything runs (the application Dockerfile uses `COPY . .`).

### The deploy directory must be one path

`ARDURBOT_DEPLOY_DIR` is bind-mounted into the updater at the same path it is read from
(`${ARDURBOT_DEPLOY_DIR}:${ARDURBOT_DEPLOY_DIR}`), and that is load-bearing rather than tidy. Production
Compose defaults both sides to `/srv/ardurbot`; set the variable for any other layout. When the
updater runs `docker compose -p <project> --file $ARDURBOT_DEPLOY_DIR/infra/compose/docker-compose.prod.yml up -d`,
the Compose CLI *inside* the container expands this file's relative bind mounts — `../../.env`,
`./Caddyfile.prod` — against that path and hands the results to the daemon. The daemon has to be
able to resolve the same strings, or it silently creates empty directories where your `.env` and
Caddyfile should be. Compose makes the effective `-p` value available for interpolation but does
not automatically put it in a container's environment, so the production file explicitly assigns
`COMPOSE_PROJECT_NAME` to the updater. A standalone sidecar can instead set
`ARDURBOT_COMPOSE_PROJECT_NAME`; the final fallback is `ardurbot-prod`. Without that propagation, a
stack started with `-p something-else` would be left alone while a second project with a new empty
Postgres volume came up beside it.

### Deployments that layer a Compose overlay

`ARDURBOT_COMPOSE_FILE` takes a list, separated the way Compose's own `COMPOSE_FILE` is
(`:` by default, or whatever `COMPOSE_PATH_SEPARATOR` says). Each entry becomes its own `--file`,
in the order given, so the updater reconciles the same stack the operator runs by hand:

```
ARDURBOT_COMPOSE_FILE=infra/compose/docker-compose.prod.yml:ops/compose/overlay.yml
```

Every entry is validated separately and must stay inside `ARDURBOT_DEPLOY_DIR`.

If the overlay adds a service built from the application image, name it in
`ARDURBOT_UPDATE_SERVICES` (comma separated) so it is pulled, recreated and rolled back with the
rest. Otherwise an update leaves that service running the previous code:

```
ARDURBOT_UPDATE_SERVICES=supervisor
```

These names are appended to the built-in `api`, `worker`, `web`, never substituted for them, so no
value here can drop a core service from an update.

The value therefore has to be the path **the daemon** sees, which is not always the path your shell
sees:

- **Linux.** The daemon shares the host filesystem, so the checkout path is the answer:
  `/srv/ardurbot` is the default and supported production layout. Set `ARDURBOT_DEPLOY_DIR` explicitly
  when the checkout is elsewhere.
- **Docker Desktop (Windows/macOS).** The daemon runs in a VM that mounts your drive somewhere else.
  On Windows, `C:` appears at `/run/desktop/mnt/host/c`, so a checkout at `C:\Users\you\ardurbot` is
  `ARDURBOT_DEPLOY_DIR=/run/desktop/mnt/host/c/Users/you/ardurbot`. Host Git may use `core.autocrlf=true`; the updater ignores CR-only diffs so that does not block `/apply`. Verify the mount before deploying:

```bash
docker compose --env-file .env -f infra/compose/docker-compose.prod.yml \
  --profile updater run --rm updater git -C "$ARDURBOT_DEPLOY_DIR" log --oneline -1
```

  That must print your checkout's HEAD. The two tempting wrong answers both fail: a native Windows
  path is rejected by the daemon (`mount denied: … too many colons`, because the drive letter's
  colon collides with the bind-mount separator), and `/mnt/c/...` fails *silently* — the container
  starts, the mount is an empty directory, and the updater simply reports no checkout.

### The updater's privileges

The updater holds the Docker socket, which is root-equivalent on the host. It is scoped as narrowly
as that allows:

- No `ports`, so nothing is published on the host.
- Only on the dedicated `control` network shared with the API. Caddy is not attached, so the
  reverse proxy has no route to the updater.
- Every route except `/health` requires the shared bearer token, compared in constant time.
- The process environment carries only updater settings (`ARDURBOT_UPDATER_TOKEN`, deploy path,
  image name, project name). Application secrets stay in the bind-mounted `.env` that Compose
  reads for interpolation; they are not loaded into this container.
- The Docker CLI lives only in the updater image. The api, worker, and web containers keep
  `cap_drop: ALL` and no socket.

Enabling the `updater` profile requires `ARDURBOT_UPDATER_TOKEN` to be a dedicated random value (at
least 32 characters in production). It must differ from `BETTER_AUTH_SECRET`,
`SANDBOX_SUPERVISOR_TOKEN`, and `SCREEN_PROXY_SECRET`. Leave the profile disabled if you would
rather not grant the capability.

## Change the owner

One person owns a server. Only they can update it, connect computers and use boards. The first person
to register becomes the owner. When the owner deletes their account, nobody takes over by registering
as long as somebody else has an account; on an empty server, the next person to register is the owner
again. Before an owner leaves, choose the next one by the email address of an existing account.
In a checkout with the production Compose file:

```bash
docker compose --env-file .env -f infra/compose/docker-compose.prod.yml exec -T postgres \
  sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v email="$1"' sh new-owner@example.com <<'SQL'
UPDATE deployment_settings
SET "ownerUserId" = (SELECT id FROM "user" WHERE email = lower(:'email'))
WHERE EXISTS (SELECT 1 FROM "user" WHERE email = lower(:'email'));
SQL
```

`UPDATE 1` means that it worked, and `UPDATE 0` that no account has this address. For another
installation, use its own Compose file. The new owner reloads the page or opens the phone app again,
pairs their computer and sets up their own board.

## Other deployment layouts

API and worker need always-on processes; serverless request handlers are not sufficient. Use a
Node.js version supported by the root `package.json`, Postgres 16 and a persistent `DATA_DIR` volume shared by API and worker, with encrypted off-host
backups. The current home store uses a local filesystem, so deployments on separate hosts need a
shared filesystem; an object-storage adapter is not available yet.

Use the same HTTPS origin for the web app, `/api`, and `/rpc`. Preserve the authenticated screen
proxy routes. Choose a [computer provider](#choosing-a-computer-provider) appropriate to the
service's trust boundary, and configure `SIGNUPS_ENABLED` and `SIGNUP_ALLOWLIST` before the API's
first start.

## Connect mobile clients

The iOS and Android app can also point at a self-hosted origin at runtime. On the sign-in screen, tap **Use a custom server** and enter the same HTTPS origin as `WEB_ORIGIN` (for example `https://app.example.com`). Store builds still default to `EXPO_PUBLIC_API_URL`; the in-app setting is an override for people running their own API. Changing the server signs the device out of any previous session.

The GitHub integration connects with a [fine-grained token](https://github.com/settings/personal-access-tokens/new) by default; grant only the repositories and permissions this bot needs. To also offer **Sign in with GitHub**, register your own OAuth App, set its callback to your public web origin followed by `/mcp/oauth/callback`, and set both `GITHUB_MCP_CLIENT_ID` and `GITHUB_MCP_CLIENT_SECRET` in the API deployment environment. Restart the API after changing them. These values stay on the server; the browser receives only whether sign-in is available. The existing MCP OAuth broker supplies the registered client credentials to the discovered authorization server; no scopes are hardcoded. See [GitHub's MCP setup documentation](https://docs.github.com/en/copilot/how-tos/provide-context/use-mcp-in-your-ide/set-up-the-github-mcp-server).

## Pair a phone or command-line device with a server

The server device listener is off by default. To enable it for a source API process,
set these operator variables before starting it:

```sh
export ARDURBOT_DEVICE_LISTENER_ENABLED=true
export ARDURBOT_DEVICE_LISTENER_ORIGIN=https://127.0.0.1:43119
# Defaults, shown explicitly:
export ARDURBOT_DEVICE_LISTENER_BIND=127.0.0.1
export ARDURBOT_DEVICE_LISTENER_PORT=43119
```

These variables apply to both `pnpm dev` and the API entrypoint. They are passed
through the development command's environment filter. With the enable switch
missing or false, the API opens no device socket and advertises no source device
address. A port conflict stops startup with a device listener error that names the
occupied address and port. Choose a free port and update the origin to match.

Open **Settings → Devices** as the deployment owner and choose **Pair device**.
The first link in the pairing code is the configured device origin, not `WEB_ORIGIN`.
A desktop connected to this server uses the same server listener; it does not need
an app-managed home. The phone and CLI keep the same certificate pin, signed
requests, scopes and revocation. See [Command line](/docs/cli/) for the CLI pairing steps.

Loopback is suitable for a CLI on the server itself. For a phone or another computer,
explicitly bind the device listener to the server's private network address, for example
`ARDURBOT_DEVICE_LISTENER_BIND=10.0.0.10` and
`ARDURBOT_DEVICE_LISTENER_ORIGIN=https://10.0.0.10:43119`.
Only allow trusted private-network clients through the firewall. No device port is
published automatically. The API must remain reachable on loopback: `API_HOST` can
be `127.0.0.1`, `localhost`, `::1`, `0.0.0.0` or `::`; the listener always forwards to
that local API port, never to `API_URL` or an operator-supplied proxy target.

For a Compose deployment, add an explicit override to the API service and include
that file in the Compose command you use to start the server:

```yaml
services:
  api:
    environment:
      ARDURBOT_DEVICE_LISTENER_ENABLED: "true"
      ARDURBOT_DEVICE_LISTENER_BIND: "0.0.0.0"
      ARDURBOT_DEVICE_LISTENER_PORT: "43119"
      ARDURBOT_DEVICE_LISTENER_ORIGIN: "https://10.0.0.10:43119"
    ports:
      - "10.0.0.10:43119:43119"
```

Replace the example private address with the server's actual private address and
restrict the published port with the host/network firewall. The existing web port
and authentication setup remain separate. A private DNS name can be advertised
instead, and explicit port forwarding may use a different advertised port.

`install-images.sh` starts the server with its own file only, also in an update. After it, start the
server with both files again. Until then paired devices cannot reach it.

The listener exposes only the five POST device routes, over TLS 1.2 or newer. It
forwards no cookies, authorization headers, general RPC or private key material.
The allowed paths are `/device/pair`, `/device/code`, `/device/claim`,
`/device/nonce` and `/device/request`. Every other path or method gets 404, and
WebSocket upgrades are closed. The API closes the listener and its open sockets
when it shuts down.
The durable home certificate and encrypted private key live in the application
database. Keep that database and `ENCRYPTION_KEY` across restarts and restores.
Restarting does not rotate the identity. Missing key material, an expired certificate,
a wrong certificate pin, invalid enabled settings or a failed bind stops API startup
with an error; there is no insecure fallback. Changing the certificate requires
fresh pairing. Disabling the listener does not revoke existing grants; revoke them
in Devices when removing access permanently.

A TLS-terminating reverse proxy that presents a different certificate cannot satisfy
the existing pin. Reach the device port directly or use TCP/TLS passthrough that
preserves the home certificate. Do not use the ordinary web HTTPS origin as a
substitute. This adds no hosted dependency or per-request service fee.
