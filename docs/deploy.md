# Deploying the backend (EC2 + Docker, Neon, UI on Vercel)

Status: written for ANC-54. Values marked **measured** come from the runs described in [Measured numbers](#measured-numbers); anything marked **TODO** has no real value in the repo yet.

## What runs where

| Piece | Where | How |
| --- | --- | --- |
| Next.js UI | Vercel | Not part of this deployment. Needs `NEXT_PUBLIC_API_URL` only. |
| Database | Neon Postgres (version 18, see below) | `DATABASE_URL`. No Postgres container anywhere. |
| API (`apps/api`) | One EC2 `t3.micro`, Docker | `api` service |
| Tick worker (`apps/worker`) | Same box, own container | `worker` service |
| Migrations | Same box, one-shot container | `migrate` service, runs before `api` and `worker` |
| HTTPS terminator (Caddy) | Same box, opt-in | `tls` profile |

All three Node services come from **one image** built from [`deploy/Dockerfile`](../deploy/Dockerfile). The image holds three bundled entrypoints, shared JavaScript chunks, SQL migrations and the worker health probe. It has no `node_modules`, no pnpm and no build step at runtime, runs as the non-root `node` user, and every Node container has a read-only root filesystem with all capabilities dropped.

### Where the agent loops run

The loops are **not** inside the API process. The API (`apps/api/src/index.ts`) is a Hono server that never imports `IncidentRuntime`; its routes return hard-coded mock data, and `POST /api/events/ingest` validates the event and returns `202` without storing it. The `incident`, `task` and `outbox` ticks therefore run in their own process, the **worker** (`apps/worker`): one sequential loop per tick (`tickIncidents`, `tickTasks`, `tickOutbox`), each on its own interval, with exponential backoff on failure, a heartbeat for the container health check, and a clean stop on `SIGTERM`.

**Open gap (blocks "agent loops run continuously"):** the worker's composition root, `createRuntime()` in [`apps/worker/src/runtime.ts`](../apps/worker/src/runtime.ts), returns `null` today. It needs the Postgres-backed `PipelineWorld` and incident opener that are still unchecked in [`docs/checklist.md`](checklist.md) section 5B (ANC-53). Until that lands, the worker connects to Neon, logs `WARNING: no runtime is wired`, and runs its loops over no-op ticks. When ANC-53 lands, build the runtime in `createRuntime()`; the supervisor, health check, shutdown and this deployment need no change. Two things to carry over then:

- The worker's data files (`data/market-reports/...`, `data/eval/...`) are read relative to the source tree with `import.meta.url`. A bundle has no such tree, so the lead-time specialist will need those files shipped next to the bundle (or their paths made configurable).
- The runtime needs a `workerId` unique per process (for example `hostname:pid`), because leases are recorded under it.

## Security: do not expose the API yet

**ANC-81: the API has no authentication on any route or on the `/ws/incidents` WebSocket.** Until it lands:

- Keep the API bound to loopback. The compose file publishes it on `127.0.0.1:3001` by default (`API_BIND`). Do not set `API_BIND=0.0.0.0`.
- Keep ports 3001, 80 and 443 closed in the EC2 security group. Do not start the `tls` profile.
- Only SSH (22, restricted to your IP) should be open.

To check a running server in the meantime, tunnel instead of opening a port:

```bash
ssh -L 3001:127.0.0.1:3001 <user>@<ec2-host>
curl http://127.0.0.1:3001/health
```

The WebSocket accepts connections from any origin (CORS does not apply to WebSockets), which is part of the same gap.

## One-time setup of the EC2 box (Ubuntu, x86_64)

1. **Docker.** Install Docker Engine and the Compose plugin from [docs.docker.com/engine/install/ubuntu](https://docs.docker.com/engine/install/ubuntu/). Verified with Docker 29.10.1 and Compose 5.8.1. Make sure the service starts on boot (`sudo systemctl enable --now docker`) and add your user to the `docker` group.
2. **Swap.** `t3.micro` has about 1 GB of RAM and no swap. A small swap file keeps a memory spike from becoming an OOM kill of the whole box:

   ```bash
   sudo fallocate -l 1G /swapfile && sudo chmod 600 /swapfile
   sudo mkswap /swapfile && sudo swapon /swapfile
   echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
   ```

3. **Security group.** Inbound: SSH from your IP only. Nothing else until ANC-81 lands (see above).
4. **Disk.** The box has 6.7 GB. The backend image is 235 MiB uncompressed (**measured**). After each update run `docker image prune -f` so old images do not pile up. Container logs are capped at 3 x 10 MB per service.
5. **Server files.** Create a directory (for example `~/pactline`) and put exactly two files in it: `docker-compose.yml` from the repo root and a `.env` (next section). Do **not** copy `docker-compose.override.yml`. It adds image builds, and building on a 1 GB box runs it out of memory.

## Configure `.env`

Copy [`.env.example`](../.env.example) to `.env` on the server and fill it in. Never commit `.env`. Required:

| Variable | Used by | Notes |
| --- | --- | --- |
| `DATABASE_URL` | api, worker, migrate | Neon connection string, pooled host (`-pooler`) is fine. |
| `DATABASE_URL_UNPOOLED` | migrate | Neon direct host. Migrations take a Postgres advisory lock, which a pooled endpoint does not preserve. Falls back to `DATABASE_URL` if unset. |
| `OPENAI_API_KEY` | worker | Key for the OpenAI-compatible endpoint. The API container does not receive it. |
| `WEB_ORIGIN` | api | Browser origins allowed by CORS: comma-separated, exact match, scheme included, **no trailing slash**. |
| `PACTLINE_IMAGE` | all | Image to run, for example `pactline-backend:<tag>`. |

Optional: `OPENAI_BASE_URL` (defaults to `https://api.openai.com/v1`; set it to a Cloudflare AI Gateway or any OpenAI-compatible URL), `MODEL_EXTRACTION`, `MODEL_VISION`, `MODEL_OPERATOR`, `MODEL_PRICES_JSON`, `TICK_INCIDENTS_MS`, `TICK_TASKS_MS`, `TICK_OUTBOX_MS`, `TICK_MAX_BACKOFF_MS`, `API_BIND`, `API_PORT`, `API_DOMAIN`. Set `API_ACCESS_LOG=1` to enable per-request logging for troubleshooting. Startup and error logs are emitted by default.

Neon requirements:

- **Postgres 18.** The first migration uses the built-in `uuidv7()`, which does not exist before Postgres 18 (**verified**: the migrations fail on 17 with `function uuidv7() does not exist`). Create the Neon project on version 18.
- The worker polls, which keeps the Neon compute awake. Check your Neon plan's compute-hour allowance, or raise the `TICK_*_MS` intervals so the compute can scale to zero between ticks. The 5000 ms defaults are placeholders, not tuned values.

### Models, cost and response time

Model names are the defaults in the code (`packages/agent-workers/src/framework/langchain-adapter.ts`): extraction `gpt-4o-mini`, vision `gpt-4o`, operator `gpt-4o`. Override them with `MODEL_*`.

- **TODO:** per-call cost. The repo ships no prices (`MODEL_PRICES_JSON` is empty by design). Fill it in from your provider's pricing page, then report cost from the worker's model-usage records.
- **TODO:** response-time and end-to-end latency estimates. No measured values exist yet, and the LLM-calling path is not wired in the worker (see the open gap above).

The env var names the code reads today are `OPENAI_*` and `MODEL_*`. The checklist (MCP item) plans to standardise on `LLM_*`; if that rename happens, update `.env.example` and `docker-compose.yml` together.

## Build and ship the image

Build off the server, from the repo root. The server is x86_64, so on an Apple-silicon laptop add `--platform linux/amd64`:

```bash
TAG=$(git rev-parse --short HEAD)
docker build --platform linux/amd64 -f deploy/Dockerfile -t pactline-backend:$TAG .
```

Option A, a registry (for example GitHub Container Registry):

```bash
docker tag pactline-backend:$TAG ghcr.io/<owner>/pactline-backend:$TAG
docker push ghcr.io/<owner>/pactline-backend:$TAG
# on the server (after `docker login ghcr.io`):
docker pull ghcr.io/<owner>/pactline-backend:$TAG
```

Option B, no registry, copy over SSH (the compressed image is about 60 MiB, **measured**):

```bash
docker save pactline-backend:$TAG | gzip | ssh <user>@<ec2-host> 'gunzip | docker load'
```

## Start

On the server, in the directory with `docker-compose.yml` and `.env`:

```bash
# .env: PACTLINE_IMAGE=pactline-backend:<tag>   (or the ghcr.io name)
docker compose -f docker-compose.yml up -d
docker compose -f docker-compose.yml ps
curl -fsS http://127.0.0.1:3001/health
docker compose -f docker-compose.yml logs --tail 30 worker
```

`up` runs `migrate` first (it exits when done), then starts `api` and `worker`. Always pass `-f docker-compose.yml` explicitly so a stray override file is never picked up.

Startup, restart and reboot behaviour (**verified** with a kill-and-restart test in Docker; the reboot case relies on Docker's `unless-stopped` policy and the enabled Docker service, and has not been run on the EC2 box):

- `restart: unless-stopped` restarts a crashed or OOM-killed container, and starts the containers again after a reboot.
- `api` is healthy when `GET /health` answers. Each worker loop must settle once (success or failure) to start reporting progress. After that, each loop has until its next scheduled start, including backoff, plus three minutes to settle again. A hung loop eventually makes the worker `unhealthy` even if the other loops keep ticking. Docker shows this status in `docker compose ps`; it only auto-restarts exited containers.
- `docker compose stop` ends both services in under a second (`init: true` forwards `SIGTERM`; the worker finishes its in-flight ticks, with a 20 s limit).

After first start, reboot the box once (`sudo reboot`) and confirm `docker compose ps` shows both services healthy.

## Update and roll back

```bash
# load or pull the new image, then point .env at it:
sed -i 's|^PACTLINE_IMAGE=.*|PACTLINE_IMAGE=pactline-backend:<new-tag>|' .env
docker compose -f docker-compose.yml up -d     # runs migrate, then recreates api and worker
docker image prune -f
```

To roll back, set `PACTLINE_IMAGE` to the previous tag and run `up -d` again. Migrations are forward-only; a rollback does not undo them.

## Logs and status

```bash
docker compose -f docker-compose.yml ps
docker compose -f docker-compose.yml logs -f --tail 100 api worker
docker compose -f docker-compose.yml logs migrate
docker stats --no-stream
```

## Connect the Vercel UI

1. **HTTPS is required.** The UI is served over `https://`, and browsers block calls from it to a plain `http://` API (mixed content), for `fetch` and for `ws://`. The API needs an HTTPS hostname. The compose file includes Caddy for this, opt-in with `--profile tls`: set `API_DOMAIN` (a DNS name that resolves to the box; a free `<ip-with-dashes>.sslip.io` name also works), open ports 80 and 443, and run `docker compose -f docker-compose.yml --profile tls up -d`. Caddy gets and renews the certificate itself and proxies WebSocket upgrades unchanged. **Do this only after ANC-81 lands.**
2. In the Vercel project settings, set `NEXT_PUBLIC_API_URL=https://<API_DOMAIN>` and redeploy (it is inlined at build time). The UI derives the WebSocket URL from it (`wss://<API_DOMAIN>/ws/incidents`).
3. On the server, set `WEB_ORIGIN=https://<your-app>.vercel.app`. CORS is an exact match, so list every origin the UI is served from (production domain, and preview domains if you use them), comma-separated, no trailing slash. Credentials are allowed for the listed origins.

CORS and WebSocket behaviour were checked in a browser against the containers (UI at `http://localhost:3000` calling the API at `http://localhost:3001` with `WEB_ORIGIN=http://localhost:3000`): the preflight and `GET /api/incidents` returned the matching `access-control-allow-origin`, and `/ws/incidents` connected and delivered its `connected` message. A request from an origin not in `WEB_ORIGIN` gets no `access-control-allow-origin` header. The HTTPS path (Caddy plus a public certificate) has not been exercised against a real domain.

## Local run for judges (one command)

A repo checkout merges `docker-compose.override.yml` automatically, which builds the images from source:

```bash
cp .env.example .env     # set DATABASE_URL, OPENAI_API_KEY; WEB_ORIGIN=http://localhost:3000
docker compose up --build                  # API (127.0.0.1:3001) and worker
docker compose --profile ui up --build     # the same, plus the UI on http://localhost:3000
docker compose down
```

The UI image is for this local path only; the production UI is on Vercel. It is built from [`deploy/Dockerfile.ui`](../deploy/Dockerfile.ui) with `NEXT_PUBLIC_API_URL` (default `http://localhost:3001`) inlined, so rebuild with `--build` after changing it.

There is no Postgres container: judges need a Neon `DATABASE_URL` (Postgres 18). **Open decision:** whether to give judges a demo Neon branch, or add a local Postgres 18 profile.

## Memory sizing for a 1 GB box

Limits in `docker-compose.yml` (container memory limit / Node `--max-old-space-size`): `api` 160 MiB / 96, `worker` 192 MiB / 128, `migrate` 160 MiB / 96 (runs alone, before the others start), `caddy` 64 MiB. The persistent services add up to 416 MiB with Caddy and 352 MiB without, which leaves roughly 600 MiB of the box for Ubuntu, the Docker daemon and containerd. The heap caps leave 60 to 70 MiB per container for buffers and native memory. These are sizing choices, not tuned values. The worker's real memory under load will change when the runtime is wired (LangChain, drizzle and the specialists load then), so re-measure and adjust the worker's limit at that point.

### Measured numbers

Measured in a Cloud Agent VM (x86_64, Linux 6.12, Docker 29.10.1, `node:24-alpine`), with the production images and the worker's no-op ticks against a local Postgres 18. **Not measured on the EC2 box.**

| Container | Idle RSS (`/proc`) | of which anonymous | cgroup memory, idle | Notes |
| --- | --- | --- | --- | --- |
| api | 68 MiB | 16 MiB | 18 MiB (peak 23 MiB) | After 3000 requests at 20 concurrent: cgroup peak 44.6 MiB |
| worker | 64 MiB | 14.6 MiB | 16.7 MiB | No-op ticks every 5 s |
| caddy | about 50 MiB | 11.8 MiB | 12.6 MiB (`docker stats`) | Idle, no traffic |

RSS includes about 50 MiB of file-backed pages from the 126 MB `node` binary. Containers from the same image share those pages through the page cache, so they are not paid twice. Docker's own accounting (cgroup memory) counts them only against the first container that touched them, which is why the cgroup column is lower. On the EC2 box, run `docker stats --no-stream` and `free -m` after the stack has been up for a few minutes, and record the numbers here.

Image: 235 MiB uncompressed, about 60 MiB as a gzipped `docker save` (**measured**). The UI image (local path only) is 334 MiB.

The image figures above are from the original deployment build. The packaged JavaScript and migrations dropped from 2.25 MiB to 0.42 MiB after minifying the bundles, sharing common code and excluding migration metadata used only by Drizzle's generator. The Node base image dominates the total image size.

On a local Node 26 benchmark, three runs of 6,000 incident-list requests at 20 concurrent connections produced median throughput of 6,744 requests/s, up from 6,210. API CPU time fell from 1.12 s to 0.96 s. Routine request logs fell from 324,000 bytes per run to zero with the production default; enabling `API_ACCESS_LOG=1` restored them. The benchmark used mock API data over loopback.

## Troubleshooting

- **`migrate` exits non-zero, `api` and `worker` never start.** `docker compose logs migrate`. Common causes: wrong `DATABASE_URL_UNPOOLED`, a Postgres older than 18 (`uuidv7`), or a pooled URL (advisory lock).
- **Worker logs `WARNING: no runtime is wired`.** Expected until ANC-53 (see the open gap): the ticks are no-ops.
- **Browser shows a CORS error.** `WEB_ORIGIN` must contain the exact origin the page is served from, with scheme and without a trailing slash. Check with `curl -si -H 'Origin: https://<app>.vercel.app' http://127.0.0.1:3001/health | grep -i access-control`.
- **Browser blocks the request without a CORS message.** Mixed content: the UI is HTTPS and `NEXT_PUBLIC_API_URL` is HTTP. See [Connect the Vercel UI](#connect-the-vercel-ui).
- **`docker compose up` on the server starts building.** The override file is present. Remove it and use `-f docker-compose.yml`.
- **Container restarting with exit 137.** Out of memory: raise that service's `mem_limit` (and heap cap), or check `free -m` and the swap file.
