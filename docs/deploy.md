# Deploying Pactline (EC2, Neon, and Vercel)

Status: the existing EC2 deployment was read-only checked on 5 Dec 2026: API and worker containers reported healthy on image `pactline-backend:a37e738`, Caddy was up, and the public API health endpoint returned HTTP 200 in about 0.164 seconds. That single health request measures network and health-route response only; it is not an agent or model latency measurement. The ANC-53/54 work in this checkout has not been confirmed deployed. Do not treat the live image as containing those changes until a new image is explicitly built and shipped.

## What runs where

| Piece | Where | How |
| --- | --- | --- |
| Next.js UI | Vercel | Uses `NEXT_PUBLIC_API_URL`; Vercel does not need database or model credentials. |
| Database | Neon Postgres 18 | `DATABASE_URL` for pooled application traffic; `DATABASE_URL_UNPOOLED` for migrations and API incident notifications. |
| API (`apps/api`) | EC2 `t3.micro`, Docker | Hono API; API and WebSocket routes require signed sessions or the configured internal connector token. `/health` is public. |
| Runtime worker (`apps/worker`) | Same EC2 host, separate container | Runs incident, task, and outbox ticks against the Postgres-backed runtime. |
| Migrations | Same EC2 host, one-shot container | Runs before API and worker start. |
| HTTPS terminator | Caddy on EC2 | Public HTTPS proxy to the loopback-bound API. |

The backend services are bundled in one Node 24 image from [`deploy/Dockerfile`](../deploy/Dockerfile). It contains the API, worker and migration entrypoints, shared JavaScript chunks, SQL migrations and worker health probe. It runs as the non-root `node` user, with read-only root filesystems and dropped capabilities.

## Runtime and execution boundaries

The worker opens one Postgres pool with a maximum of two connections. The incident, task and outbox loops run independently, and each waits for its current tick to finish before scheduling the next one. The runtime scheduler uses batch size 4. Set `LLM_API_KEY` (or the older `OPENAI_API_KEY`) to enable the model-backed operator. Without a key, the operator follows its deterministic path. The API receives the model key only for reading receiving nameplate photos; it never runs the operator.

The API also listens on a direct Postgres connection for committed incident changes and forwards them to authenticated `/ws/incidents` clients. Set `DATABASE_URL_UNPOOLED` when the application URL uses a Neon pooler; without a direct URL, the UI stays current through its polling fallback.

External execution remains simulated by `SandboxExternalAdapter`; this deployment does not place supplier credentials or real purchasing authority on the host. If the process restarts after a simulated write whose result is unknown, the adapter cannot recover its in-memory receipt. The runtime must surface that action as uncertain for human reconciliation; it does not guess and retry. Do not describe a simulated write as a real supplier action.

S1 and S2 read recorded source material. S5 can forecast for a recorded centrifugal pump package using known order and need dates, bundled priors, and vendor history when available. An offer duration without a recorded basis stays out of the forecast. Missing evidence remains unknown. Model output does not authorize writes.

The bundled lead-time data is copied into the image next to the worker entrypoint. When changing data paths or bundles, verify that the assets remain present in the final image.

## Authentication and public access

The API uses Pactline's signed HMAC session tokens. New accounts are stored in Neon PostgreSQL (`app_users`) with scrypt password hashes; the deployment migration runs before the API starts. `PACTLINE_AUTH_USERS_JSON` remains an optional source of configured login users and their roles. The API signs one-hour sessions with `PACTLINE_AUTH_SECRET`. Browser requests and the `/ws/incidents` WebSocket must authenticate. The public health route is intentionally unauthenticated. Keep the API published on `127.0.0.1:3001`; Caddy is the public ingress. Do not put the internal connector token in browser configuration.

This deployment guide describes the signed-token auth present in `c73da61` (`main`). The separate `feat/clerk-auth` branch is not part of this deployment unless it is merged and its auth/environment changes are coordinated deliberately.

## One-time EC2 setup

The current host is an Ubuntu x86_64 `t3.micro` in `ap-south-1b`, with about 1 GB RAM and 6.7 GB disk. Use Docker Engine and the Compose plugin, enable Docker at boot, and restrict SSH to administrator addresses. The security group needs 22, 80 and 443; the backend port stays private behind Caddy.

The host has limited memory. A 1 GB swap file is recommended to absorb short spikes. The image is built off-host; do not build on the EC2 instance. Copy only `docker-compose.yml` and the server `.env` into `~/Pactline` (or the chosen deployment directory). Do not copy `docker-compose.override.yml`: it builds images and adds the local UI service.

## Server environment

Create `.env` on the server and keep it out of source control. Required settings:

| Variable | Purpose |
| --- | --- |
| `DATABASE_URL` | Neon pooled connection string for API and worker. |
| `DATABASE_URL_UNPOOLED` | Direct Neon connection for migrations and the API's incident `LISTEN` subscription. Set it when `DATABASE_URL` uses a pooler; otherwise live incident pushes stay on the polling fallback. |
| `PACTLINE_AUTH_SECRET` | Long random HMAC signing secret for browser sessions. |
| `PACTLINE_AUTH_USERS_JSON` | Optional JSON array of configured login emails, passwords, actor IDs and roles. Use unique production credentials. New signups are persisted in Neon. |
| `WEB_ORIGIN` | Exact browser origin(s) allowed by CORS, including scheme and no trailing slash. |
| `LLM_API_KEY` | Optional model key (`OPENAI_API_KEY` is read as a fallback). The worker uses it for the operator; the API uses it only to read receiving nameplate photos (`/api/receiving/verify`). Without it, photos are reported unread. |
| `PACTLINE_IMAGE` | Immutable backend image tag to run. The GitHub Actions deploy sets this in the shell for each rollout, which outranks `.env`; it never edits `.env`. |

Optional settings include `LLM_BASE_URL` (defaults to OpenAI; NVIDIA's compatible endpoint is `https://integrate.api.nvidia.com/v1`), `LLM_MODEL_OPERATOR`, `LLM_MODEL_VISION` (nameplate reading, API and worker), `LLM_MODEL_EXTRACTION`, `MODEL_PRICES_JSON`, the `TICK_*_MS` intervals, `API_BIND`, `API_PORT`, `API_DOMAIN`, and `PACTLINE_INTERNAL_TOKEN`. Each `LLM_*` name falls back to the older `OPENAI_BASE_URL` and `MODEL_<ROLE>` names when unset. If no key is set, the operator follows deterministic behavior. Keep credentials out of shell history and logs.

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

The GitHub Actions workflow below does this for you. To ship by hand instead, push to a registry and pull on EC2, or transfer the image over SSH:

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

## Deploy from GitHub Actions

[`.github/workflows/deploy-backend.yml`](../.github/workflows/deploy-backend.yml) ships a commit to the EC2 host. It is manual only (`workflow_dispatch`); it has no push, pull request or schedule trigger. It does not touch Vercel or Neon, except that the one-shot `migrate` container applies pending migrations to Neon as part of the rollout.

### What it does

1. **Check caller** (`authorize` job): fails unless the repository is `Anchal-T/Pactline`, the workflow was started from `main`, and `github.actor` and `github.triggering_actor` have `write` or `admin` permission (checked through the collaborators API).
2. **Build and push** (`build` job, on a GitHub runner): resolves the `ref` input (default `main`; a branch, tag or SHA) to a full commit SHA, builds `deploy/Dockerfile` with Buildx (`linux/amd64`, GitHub Actions layer cache) and pushes `ghcr.io/anchal-t/pactline-backend:<full-sha>`. If that tag already exists, the build is skipped. It then fails if the package is anonymously readable. This job has no access to the SSH secrets.
3. **Deploy** (`deploy` job, `production` environment): waits for the environment's protection rules, opens SSH with a pinned host key, uploads `docker-compose.yml` (from the deployed commit) and `deploy/remote-deploy.sh` (from `main`) to `~/Pactline/.pactline-deploy/`, then runs the script on the host:
   - frees dangling images and requires 600 MiB free on `/`;
   - logs in to `ghcr.io` with the job's `GITHUB_TOKEN` (`packages: read`, valid until the job ends), using a temporary Docker config directory that is deleted afterwards. The token travels over SSH on stdin, so it is not in the process list, the logs or `~/.docker/config.json`;
   - pulls the SHA tag, then runs `docker compose up -d --no-build --pull never api worker` with `PACTLINE_IMAGE` set. The `migrate` one-shot container runs first and must exit 0, as in the manual flow. Caddy is not touched. `.env` is read by Compose and never modified;
   - waits for `api` and `worker` to be healthy on the expected image, then calls `/health` on the loopback port;
   - records the image as last known good, then removes backend images other than the new and the previous one, and dangling images;
   - the job finally calls the public health URL from the runner and fails if it does not return 2xx.

Deploys are serialized by the `pactline-production-deploy` concurrency group. A second run waits; it never cancels a rollout in progress.

Compose on the host runs only the image tag. It never builds, because the workflow uploads `docker-compose.yml` without `docker-compose.override.yml`. The host needs no git checkout and no GitHub credentials. If `~/Pactline` is a git clone, the workflow leaves it alone and only adds the hidden `.pactline-deploy/` directory.

### Why build in Actions and pull from GHCR

The `t3.micro` has about 1 GB RAM and little disk. A pnpm install plus bundling there risks the out-of-memory killer taking down the running API and worker, and a build leaves layers and cache on a disk that is already tight. A GitHub runner has the memory and a layer cache; the host only downloads about 60 MiB and keeps two image versions. The cost is a registry dependency: the host needs a short-lived pull credential, and a rollback to an image that is no longer on the host needs one too. The workflow supplies it on every run.

A dedicated read-only personal access token stored on the server was considered and rejected. It would be long-lived, tied to a person's account, and readable by anyone with docker-group access on the host. The job token expires with the job and is scoped to this repository. A PAT is only worth adding if you want to pull by hand on the server without the workflow.

### Who can run it, and what each layer stops

| Layer | Stops |
| --- | --- |
| `on: workflow_dispatch` only | Automatic or accidental deploys from pushes, PRs or schedules. No pull request code runs with these secrets, and fork PRs never receive secrets. |
| GitHub: only users with write access can dispatch a workflow | Anyone without repository write access, including readers and forks. |
| `authorize` job: API permission check on `github.actor` and `github.triggering_actor`, plus repository and `main` checks | A future change to who can dispatch, a re-run by someone whose access was reduced, and a copy of the workflow running in a fork (which also has no secrets). |
| `production` environment with required reviewers | A write collaborator deploying alone, or a compromised collaborator account. The job pauses until a reviewer approves the exact commit shown by the `build` job. |
| `production` environment deployment branches limited to `main`, with the SSH values stored as **environment** secrets | A collaborator who pushes a branch with an edited workflow that prints the secrets. The `authorize` job lives in the same file, so a modified copy can delete it. Only the environment's branch rule keeps the secrets away from that branch. |
| Forced restrictions on the deploy key (`restrict`) and a key used for nothing else | Reuse of the key for port forwarding or an interactive shell, and blast radius if the key leaks. The `docker` group is effectively root on the host, so treat the key as a root credential. |

Required reviewers on environments are free only for public repositories on GitHub Free. Private repositories need a paid plan. The package visibility check and the branch rule work on any plan.

### One-time setup (owner)

1. **Create a dedicated deploy key** on your own machine. Do not reuse a personal key:

   ```bash
   ssh-keygen -t ed25519 -N '' -C 'pactline-github-deploy' -f ./pactline-deploy-key
   ```

2. **Authorize it on the server.** As `anchal` on the EC2 host, append the public key with the `restrict` option (no port, agent or X11 forwarding, no pty):

   ```bash
   echo 'restrict <contents of pactline-deploy-key.pub>' >> ~/.ssh/authorized_keys
   ```

   Then delete the local private key after adding it to GitHub (step 5).

3. **Let GitHub reach port 22.** GitHub-hosted runners connect from changing Azure addresses. If the security group only allows administrator addresses on port 22, the deploy cannot connect. Either open 22 to `0.0.0.0/0` (the host should be key-only; check `PasswordAuthentication no` in sshd) or use a self-hosted runner. Do not leave the group open without key-only auth.

4. **Pin the host key.** Run this from a trusted machine and compare the fingerprint with the one printed on the server by `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`:

   ```bash
   ssh-keyscan -t ed25519 13.201.190.82 > known_hosts.txt
   ssh-keygen -lf known_hosts.txt
   ```

5. **Create the `production` environment.** In GitHub, open Settings, Environments, New environment, name it `production`, then:
   - **Required reviewers:** add yourself and any other approver (see the table for plan limits).
   - **Deployment branches and tags:** select *Selected branches and tags* and allow only `main`.
   - **Environment secrets** (not repository secrets):

     | Secret | Value |
     | --- | --- |
     | `EC2_HOST` | `13.201.190.82` (must match the host in the known_hosts entry) |
     | `EC2_USER` | `anchal` |
     | `EC2_SSH_KEY` | Full contents of `pactline-deploy-key` (the private key) |
     | `EC2_KNOWN_HOSTS` | Contents of `known_hosts.txt` |

   - **Environment variables** (optional): `API_HEALTH_URL` (default `https://13-201-190-82.sslip.io/health`) and `EC2_DEPLOY_DIR` (default `Pactline`, relative to the SSH user's home).

6. **Check Actions and package settings.**
   - Settings, Actions, General: workflow permissions can stay read-only; the workflow requests what it needs per job. Keep "Require approval for outside collaborators" on.
   - After the first run, open the package `pactline-backend` under your profile's Packages. Confirm visibility is **Private** (the workflow fails the run if it is public), and that the repository is linked under "Manage Actions access" with at least read access so the job token can pull it.

7. **Run it.** Actions, *Deploy backend*, Run workflow, keep the branch on `main`, leave `ref` as `main` (or enter a branch, tag or SHA), approve the deployment when prompted, and watch the `deploy` job. The first run replaces the image you built by hand; the old local image stays on the host as the rollback target until the next successful deploy prunes it.

### Rollback

Every deploy records the image it replaced, and the host keeps exactly two backend images: the current and the previous.

- **Through the workflow (preferred):** run it again with `ref` set to the previous commit SHA. If that SHA was deployed by the workflow before, the image is reused from GHCR without a rebuild. A failed run prints the last known good image.
- **On the host, without GitHub:** the previous image is still on disk, so no registry login is needed.

  ```bash
  cd ~/Pactline
  cat .pactline-deploy/.deploy-image.previous
  PACTLINE_IMAGE=$(cat .pactline-deploy/.deploy-image.previous) docker compose \
    --project-directory . --env-file .env -f .pactline-deploy/docker-compose.yml up -d --pull never api worker
  ```

  This does not update `.deploy-image`; the next workflow run still records the real state.

Rollback does not reverse database migrations (they are forward-only, see above). Only roll back across a commit that added a migration if the older code still works with the newer schema.

### Limits

- The workflow checks the loopback and public `/health` routes, not authenticated flows. Check sign-in and the WebSocket from the UI after a release.
- Pruning only removes images named `pactline-backend` (local or on GHCR). It does not touch Caddy, volumes or other images.
- A first-time host with no state file reads the running `api` image as the rollback target.

## Connect the Vercel UI

Set `NEXT_PUBLIC_API_URL=https://<API_DOMAIN>` in Vercel and redeploy the frontend. On EC2, set `API_DOMAIN` and `WEB_ORIGIN=https://<your-app>.vercel.app`. The browser derives `wss://<API_DOMAIN>/ws/incidents` from the API URL. CORS uses exact origins. Caddy obtains/renews HTTPS certificates and proxies WebSocket upgrades; it needs DNS resolving to the EC2 host and inbound ports 80 and 443.

The public endpoint was checked on 5 Dec 2026: `GET https://13-201-190-82.sslip.io/health` returned HTTP 200. Local browser checks previously confirmed CORS and WebSocket behavior against containers. Recheck authenticated browser flows after a frontend/API release.

## Local judge demo

Use the local UI profile with a disposable PostgreSQL 18 database. Copy `.env.example` to `.env`, set `DATABASE_URL` and `DATABASE_URL_UNPOOLED` to that database, configure a local `PACTLINE_AUTH_SECRET`, and optionally set `PACTLINE_AUTH_USERS_JSON` for a configured demo login. New signups are stored in PostgreSQL. The profile builds the API, worker and UI. Leave the model key empty for deterministic playback.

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
