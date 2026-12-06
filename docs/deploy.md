# Deploying Pactline (EC2, Neon, and Vercel)

Status: the existing EC2 deployment was read-only checked on 5 Dec 2026: API and worker containers reported healthy on image `pactline-backend:a37e738`, Caddy was up, and the public API health endpoint returned HTTP 200 in about 0.164 seconds. That single health request measures network and health-route response only; it is not an agent or model latency measurement. The ANC-53/54 work in this checkout has not been confirmed deployed. Do not treat the live image as containing those changes until a new image is explicitly built and shipped.

## What runs where

| Piece | Where | How |
| --- | --- | --- |
| Next.js UI | Vercel | Uses `NEXT_PUBLIC_API_URL`; Vercel does not need database or model credentials. |
| Database | Neon Postgres 18 | `DATABASE_URL` for application traffic, optionally `DATABASE_URL_UNPOOLED` for migrations. |
| API (`apps/api`) | EC2 `t3.micro`, Docker | Hono API; API and WebSocket routes require signed sessions or the configured internal connector token. `/health` is public. |
| Runtime worker (`apps/worker`) | Same EC2 host, separate container | Runs incident, task, and outbox ticks against the Postgres-backed runtime. |
| Migrations | Same EC2 host, one-shot container | Runs before API and worker start. |
| HTTPS terminator | Caddy on EC2 | Public HTTPS proxy to the loopback-bound API. |

The backend services are bundled in one Node 24 image from [`deploy/Dockerfile`](../deploy/Dockerfile). It contains the API, worker and migration entrypoints, shared JavaScript chunks, SQL migrations and worker health probe. It runs as the non-root `node` user, with read-only root filesystems and dropped capabilities.

## Runtime and execution boundaries

The worker opens one Postgres pool with a maximum of two connections. The incident, task and outbox loops run independently, and each waits for its current tick to finish before scheduling the next one. The runtime scheduler uses batch size 4. Set `OPENAI_API_KEY` to enable the model-backed operator. Without a key, the operator follows its deterministic path. The API receives the model key only for reading receiving nameplate photos; it never runs the operator.

External execution remains simulated by `SandboxExternalAdapter`; this deployment does not place supplier credentials or real purchasing authority on the host. If the process restarts after a simulated write whose result is unknown, the adapter cannot recover its in-memory receipt. The runtime must surface that action as uncertain for human reconciliation; it does not guess and retry. Do not describe a simulated write as a real supplier action.

S1 and S2 read recorded source material. S5 can forecast for a recorded centrifugal pump package using known order and need dates, bundled priors, and vendor history when available. An offer duration without a recorded basis stays out of the forecast. Missing evidence remains unknown. Model output does not authorize writes.

The bundled lead-time data is copied into the image next to the worker entrypoint. When changing data paths or bundles, verify that the assets remain present in the final image.

## Authentication and public access

The deployed API uses Pactline's signed HMAC session tokens from the main branch. Configured users and their roles come from `PACTLINE_AUTH_USERS_JSON`; the API signs one-hour sessions with `PACTLINE_AUTH_SECRET`. Browser requests and the `/ws/incidents` WebSocket must authenticate. The public health route is intentionally unauthenticated. Keep the API published on `127.0.0.1:3001`; Caddy is the public ingress. Do not put the internal connector token in browser configuration.

This deployment guide describes the signed-token auth present in `c73da61` (`main`). The separate `feat/clerk-auth` branch is not part of this deployment unless it is merged and its auth/environment changes are coordinated deliberately.

## One-time EC2 setup

The current host is an Ubuntu x86_64 `t3.micro` in `ap-south-1b`, with about 1 GB RAM and 6.7 GB disk. Use Docker Engine and the Compose plugin, enable Docker at boot, and restrict SSH to administrator addresses. The security group needs 22, 80 and 443; the backend port stays private behind Caddy.

The host has limited memory. A 1 GB swap file is recommended to absorb short spikes. The image is built off-host; do not build on the EC2 instance. Copy only `docker-compose.yml` and the server `.env` into `~/Pactline` (or the chosen deployment directory). Do not copy `docker-compose.override.yml`: it builds images and adds the local UI service.

## Server environment

Create `.env` on the server and keep it out of source control. Required settings:

| Variable | Purpose |
| --- | --- |
| `DATABASE_URL` | Neon pooled connection string for API and worker. |
| `DATABASE_URL_UNPOOLED` | Direct Neon connection for migrations and advisory locks; defaults to `DATABASE_URL` if omitted. |
| `PACTLINE_AUTH_SECRET` | Long random HMAC signing secret for browser sessions. |
| `PACTLINE_AUTH_USERS_JSON` | JSON array of configured login emails, passwords, actor IDs and roles. Use unique production credentials. |
| `WEB_ORIGIN` | Exact browser origin(s) allowed by CORS, including scheme and no trailing slash. |
| `OPENAI_API_KEY` | Optional model key. The worker uses it for the operator; the API uses it only to read receiving nameplate photos (`/api/receiving/verify`). Without it, photos are reported unread. |
| `PACTLINE_IMAGE` | Immutable backend image tag to run. |

Optional settings include `OPENAI_BASE_URL` (defaults to OpenAI; NVIDIA's compatible endpoint is `https://integrate.api.nvidia.com/v1`), `MODEL_OPERATOR`, `MODEL_VISION` (nameplate reading, API and worker), `MODEL_PRICES_JSON`, the `TICK_*_MS` intervals, `API_BIND`, `API_PORT`, `API_DOMAIN`, and `PACTLINE_INTERNAL_TOKEN`. If `OPENAI_API_KEY` is omitted, the operator follows deterministic behavior. Keep credentials out of shell history and logs.

Neon must run PostgreSQL 18 because the migrations use `uuidv7()`. Use the pooled host for application connections and the direct host for migrations where available. Worker polling can keep Neon compute active; tune tick intervals against the selected Neon plan.

### Postgres timeouts

Every pool the API, worker and scripts create has timeouts, so a stalled connection fails instead of waiting forever. Set each in milliseconds; `0` turns it off.

| Variable | Default | Applies to |
| --- | --- | --- |
| `PG_CONNECT_TIMEOUT_MS` | 10000 | Opening a connection, including the wait for a free pool slot. |
| `PG_QUERY_TIMEOUT_MS` | 60000 | Client-side limit on each query's reply. It also catches a dead socket, which the server cannot cancel. A client whose query timed out is closed rather than returned to the pool. |
| `PG_STATEMENT_TIMEOUT_MS` | 30000 | Server-side `statement_timeout`. Direct hosts only. |
| `PG_IDLE_IN_TRANSACTION_TIMEOUT_MS` | 60000 | Server-side `idle_in_transaction_session_timeout`. Direct hosts only. |

TCP keepalive starts probing an idle socket after 10 seconds. Neon's pooled (`-pooler`) host rejects `statement_timeout` and `idle_in_transaction_session_timeout` as startup parameters, so the two server-side limits are sent only to direct hosts. Through the pooler, the client-side query timeout is the limit. Keep `PG_QUERY_TIMEOUT_MS` above `PG_STATEMENT_TIMEOUT_MS`, so on a direct host the server cancels a slow statement first. Migrations lift the query, statement and idle-in-transaction limits for their own session, because DDL and the advisory-lock wait can take longer.

A worker tick that hits a timeout logs one line naming the loop, for example `[worker] tickIncidents timed out waiting for Postgres (Query read timeout); retrying in 10000ms`, and runs again after the usual failure backoff with a fresh connection. A timed-out tick has not finished its work; leases and idempotency keys make the retry safe.

## Models, cost, and response time

The configured operator model is `nvidia/nemotron-3.5-super-vl-120b-a12b` when using NVIDIA's hosted endpoint. NVIDIA labels that endpoint free for prototyping, but does not publish a token price or numeric per-account request quota on the model page. The API can return 429 when rate limited; apply bounded backoff and surface exhaustion rather than assuming unlimited capacity. NVIDIA's Developer Program endpoint is for prototyping, research, development and testing. NVIDIA says production NIM use requires an AI Enterprise license, starting at $4,500 per GPU per year or about $1 per GPU-hour in cloud. This is license/GPU pricing, not a per-token inference price. See NVIDIA's [model endpoint](https://build.nvidia.com/nvidia/nemotron-3.5-super-vl-120b-a12b/build) and [NIM FAQ](https://docs.api.nvidia.com/nim/docs/product).

`MODEL_PRICES_JSON` is intentionally unconfigured because no official NVIDIA-hosted per-token price is published. Do not enter prices listed for alternate providers as NVIDIA's price. Model usage records capture model, elapsed call time and token counts where returned; report token cost only after a supported price source is configured.

With the default settings, an idle worker polls each queue every 5 seconds. A due review can wait up to roughly 5 seconds for its first poll, plus database and decision time. A busy or retrying queue can take longer. In a local smoke test with 200 ms polls and the model disabled, a synthetic delay reached its first persisted review in about 150 ms. The model timeout is 20 seconds per attempt, with up to one retry. Live model latency has not been measured.

## Build and ship an image

Build on an x86_64 host, or specify `--platform linux/amd64` on Apple silicon. Tag the image with the exact commit being deployed:

```bash
TAG=$(git rev-parse --short HEAD)
docker build --platform linux/amd64 -f deploy/Dockerfile -t pactline-backend:$TAG .
```

Push to a registry and pull on EC2, or transfer the image over SSH:

```bash
docker save pactline-backend:$TAG | gzip | ssh anchal@<ec2-host> 'gunzip | docker load'
```

Before any rollout, confirm the intended commit is merged and its image was built. Do not replace the currently running image as part of documentation or readiness checks.

## Start or update on EC2

In the deployment directory, set `PACTLINE_IMAGE` to the exact image tag, then run Compose with the production file explicitly:

```bash
docker compose -f docker-compose.yml up -d
docker compose -f docker-compose.yml ps
curl -fsS http://127.0.0.1:3001/health
docker compose -f docker-compose.yml logs --tail 50 api worker migrate
docker stats --no-stream
```

The one-shot `migrate` service completes before API and worker start. Check its logs and exit status before judging application health. Verify API and worker containers are healthy, the public HTTPS health route returns 200, and authenticated API and WebSocket access works from the UI origin. Check memory after startup; do not infer worker capacity from its no-op-era measurements.

For a planned update, preserve the previous image tag for rollback, deploy only the reviewed image, and inspect migration results before moving the API/worker. Database migrations are forward-only; changing the image back does not reverse a migration. Do not blindly retry an uncertain external action.

## Connect the Vercel UI

Set `NEXT_PUBLIC_API_URL=https://<API_DOMAIN>` in Vercel and redeploy the frontend. On EC2, set `API_DOMAIN` and `WEB_ORIGIN=https://<your-app>.vercel.app`. The browser derives `wss://<API_DOMAIN>/ws/incidents` from the API URL. CORS uses exact origins. Caddy obtains/renews HTTPS certificates and proxies WebSocket upgrades; it needs DNS resolving to the EC2 host and inbound ports 80 and 443.

The public endpoint was checked on 5 Dec 2026: `GET https://13-201-190-82.sslip.io/health` returned HTTP 200. Local browser checks previously confirmed CORS and WebSocket behavior against containers. Recheck authenticated browser flows after a frontend/API release.

## Local judge demo

Use the local UI profile with a disposable PostgreSQL 18 database. Copy `.env.example` to `.env`, set `DATABASE_URL` and `DATABASE_URL_UNPOOLED` to that database, and configure a local `PACTLINE_AUTH_SECRET` and `PACTLINE_AUTH_USERS_JSON`. The profile builds the API, worker and UI. Leave the model key empty for deterministic playback.

```bash
docker compose --profile ui up --build
```

Open `http://localhost:3000`, sign in with the demo account you configured, and visit `/demo`. The authenticated demo offers six timed fixture playback paths. Playback can be paused, stepped, reset and replayed. Each frame shows its observed ingress result beside the fixture annotation describing intended behavior. The browser replays an isolated in-memory run. Stop the stack with `Ctrl-C` or `docker compose down`.

## Resource sizing and measured numbers

Container limits in `docker-compose.yml` are starting points for a 1 GB host: API 160 MiB, worker 192 MiB, migration 160 MiB (runs before the persistent services), and Caddy 64 MiB. The worker uses a two-connection Postgres pool. Re-measure with the runtime and real specialist workload active; the historical idle values below came from an earlier image with no-op ticks and are not a capacity guarantee.

Historical measurements from a Cloud Agent VM (x86_64, Linux 6.12, Docker 29.10.1, `node:24-alpine`, local PostgreSQL 18):

| Container | Idle RSS | Anonymous RSS | Idle cgroup memory | Notes |
| --- | ---: | ---: | ---: | --- |
| API | 68 MiB | 16 MiB | 18 MiB (23 MiB peak) | 3,000 mock requests at 20 concurrent: cgroup peak 44.6 MiB |
| Worker | 64 MiB | 14.6 MiB | 16.7 MiB | No-op ticks every 5 seconds; predates Postgres runtime wiring |
| Caddy | about 50 MiB | 11.8 MiB | 12.6 MiB | Idle, no traffic |

The backend image measured 235 MiB uncompressed and about 60 MiB as a gzipped `docker save`; these are from the earlier deployment build. A historical local Node 26 benchmark of mock incident-list routes measured median 6,744 requests/second over three runs of 6,000 requests at 20 concurrent connections. API CPU time was 0.96 seconds per run. These measurements do not include Neon, real specialist work, or LLM calls and should not be presented as end-to-end performance.

## Troubleshooting

- **Migration fails:** inspect `docker compose -f docker-compose.yml logs migrate`; check Postgres 18 and the direct migration URL/advisory lock support.
- **Worker unhealthy:** inspect worker logs and heartbeat; verify Neon reachability, bundled assets, and runtime initialization.
- **Operator model unavailable:** without a key, deterministic mode is expected. With NVIDIA, verify the endpoint/key; treat 429 as rate limiting and avoid tight retry loops.
- **Browser CORS or mixed-content error:** use HTTPS `NEXT_PUBLIC_API_URL` and exact `WEB_ORIGIN` values with scheme and no trailing slash.
- **Unexpected local build on EC2:** check that the `docker-compose.override.yml` was not copied; use `-f docker-compose.yml` explicitly.
- **Container exits 137:** inspect `docker stats --no-stream` and host memory; adjust limits only after measuring the wired runtime.
