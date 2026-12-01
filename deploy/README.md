# 部署手册（Route A：全部在 aliyun 单机）

目标：Caddy 在公网 443 终止 TLS；`web`（nginx）和 `relay`（node）由同一个镜像起，只绑 `127.0.0.1`。不引入 homelab/隧道。

## 0. 前置条件

- aliyun 主机已装 Docker + Compose，部署用户在 `docker` 组；系统 Caddy 正常。
- CI 与镜像统一使用 Node 24（当前 LTS；README 要求 22+）。
- 服务器有 `curl`、`rsync`；`jq` 或 `python3` 可选（state.json 解析优先用它们）。
- 公网带宽够用（媒体多时优先确认，避免出口成为瓶颈）。
- `singularity7.fun` 的 ICP 备案已覆盖子域（大陆服务器对外 80/443 通常需要）。

## 1. DNS / TLS

三条 A 记录指向部署主机（不要写进仓库）：

```text
app.game.<base>    A  <DEPLOY_HOST>
play.game.<base>   A  <DEPLOY_HOST>
relay.game.<base>  A  <DEPLOY_HOST>
```

建议这三条记录先 DNS-only；如果走 Cloudflare 代理，Caddy 的 HTTP-01 可能失败，需要改用 DNS-01。

把 `deploy/caddy/singularity.caddy` 追加到系统 `Caddyfile`（先备份）：

```bash
sudo cp /etc/caddy/Caddyfile /etc/caddy/Caddyfile.bak-$(date +%Y%m%d%H%M%S)
sudo cat deploy/caddy/singularity.caddy | sudo tee -a /etc/caddy/Caddyfile >/dev/null
sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl reload caddy
```

现有 `e5log.singularity7.fun` 不受影响。

## 2. 服务器目录

```text
/srv/singularity/
├── deploy/          ← rsync --delete 自仓库 deploy/
├── .env             ← 部署时生成（600）
├── state.json       ← {"current":"<sha>","previous":"<sha>"}
```

服务端口（只绑本机）：

```text
127.0.0.1:18081  host 静态站
127.0.0.1:18082  player 静态站
127.0.0.1:18787  relay + /health
```

## 3. GitHub Environment

仓库 Settings → Environments → `production`，建议 required reviewers。

Variables：

```text
HOST_ORIGIN   = https://app.game.singularity7.fun
PLAYER_ORIGIN = https://play.game.singularity7.fun
SERVER_URL    = wss://relay.game.singularity7.fun
```

Secrets：

```text
DEPLOY_SSH_KEY       专用部署私钥
DEPLOY_KNOWN_HOSTS   ssh-keyscan 核对过的主机指纹
DEPLOY_HOST          部署主机地址
DEPLOY_USER          部署用户（docker 组）
```

`GITHUB_TOKEN` 由 workflow 自动提供；需要包权限 `packages: write`。

## 4. 构建与发布

- CI（`.github/workflows/ci.yml`）：PR/push 到 `feat/peripheral-systems` 时跑 `npm ci → tsc → check:secrets → npm test → build:split → build:server`，不接触 secret。
- Deploy（`.github/workflows/deploy.yml`）：手动触发或打 `v*` tag；构建并推 GHCR → rsync `deploy/` → 远端 `deploy.sh` → runner 侧公网冒烟 → 失败自动回滚。

构建期变量（Docker build-arg）：

```text
VITE_HOST_ORIGIN   = https://app.game.singularity7.fun
VITE_PLAYER_ORIGIN = https://play.game.singularity7.fun
VITE_SERVER_URL    = wss://relay.game.singularity7.fun
```

## 5. 手动部署/回滚

```bash
# 部署（NEW 为镜像 tag，通常是 git sha）
sudo env \
  IMAGE_REPO='ghcr.io/<owner>/singularity-map-editor' \
  NEW='<sha>' \
  PLAYER_ORIGIN_VAR='https://play.game.singularity7.fun' \
  ALLOWED_ORIGINS_VAR='https://app.game.singularity7.fun,https://play.game.singularity7.fun' \
  HOST_ORIGIN_VAR='https://app.game.singularity7.fun' \
  SERVER_URL_VAR='wss://relay.game.singularity7.fun' \
  bash /srv/singularity/deploy/deploy.sh

# 回滚到 state.previous
sudo env \
  IMAGE_REPO='ghcr.io/<owner>/singularity-map-editor' \
  PLAYER_ORIGIN_VAR='https://play.game.singularity7.fun' \
  ALLOWED_ORIGINS_VAR='https://app.game.singularity7.fun,https://play.game.singularity7.fun' \
  HOST_ORIGIN_VAR='https://app.game.singularity7.fun' \
  SERVER_URL_VAR='wss://relay.game.singularity7.fun' \
  bash /srv/singularity/deploy/deploy.sh --rollback
```

状态语义：

- `current`：线上版本，也是自动回滚目标；
- `previous`：再上一版，保留用于手动 `--rollback` 与审计；
- 部署成功后 `previous=旧 current, current=新`；
- 部署失败自动回到部署前的 `current`；首次部署失败执行 `compose down`。

## 6. 探活

- 容器：`docker compose ps` / healthcheck（web 同时探 8081+8082，relay 探 `/health`）。
- 本机：`curl 127.0.0.1:18081 / 18082 / 18787/health`。
- 容器内：`smoke.mjs ws://relay:18787 --origin <player origin>`（room.create → room.created）。
- runner 侧：public wss `smoke.mjs wss://relay... --origin <host origin>` + 两个静态站 200。
- 失败会触发 `deploy.sh --rollback`（仅当远端部署成功、公网冒烟失败）。

## 7. 运维注意

- relay 无持久化；重启会断开所有房间。发布避开跑团时段。
- 镜像保留 current + previous + latest；磁盘不足时检查 `docker images`。
- Caddy 配置变更单独备份/reload，不属于应用发布。
- 应用不保存服务器工程数据；主持端工程仍在浏览器 localStorage，媒体随工程走。
- AI 网关仍只在本地启动器，不出现在公网部署中。
