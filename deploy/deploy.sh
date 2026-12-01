#!/usr/bin/env bash
# 部署状态机：拉镜像 → 起新版本 → 探活 → 状态推进；失败回滚到部署前的 current。
# 由 GitHub Actions 通过 ssh 调用；也可手动执行：
#   sudo env IMAGE_REPO=... NEW=... PLAYER_ORIGIN_VAR=... ALLOWED_ORIGINS_VAR=... \
#     HOST_ORIGIN_VAR=... SERVER_URL_VAR=... bash deploy/deploy.sh
# 回滚：
#   sudo env IMAGE_REPO=... PLAYER_ORIGIN_VAR=... ALLOWED_ORIGINS_VAR=... \
#     HOST_ORIGIN_VAR=... SERVER_URL_VAR=... bash deploy/deploy.sh --rollback
set -euo pipefail
umask 077
cd /srv/singularity

: "${IMAGE_REPO:?IMAGE_REPO required}"
: "${PLAYER_ORIGIN_VAR:?PLAYER_ORIGIN_VAR required}"
: "${ALLOWED_ORIGINS_VAR:?ALLOWED_ORIGINS_VAR required}"
: "${HOST_ORIGIN_VAR:?HOST_ORIGIN_VAR required}"
: "${SERVER_URL_VAR:?SERVER_URL_VAR required}"

command -v docker >/dev/null 2>&1 || { echo "docker required" >&2; exit 2; }
command -v curl >/dev/null 2>&1 || { echo "curl required" >&2; exit 2; }

COMPOSE=(docker compose -f /srv/singularity/deploy/compose.yml \
  --project-directory /srv/singularity --env-file /srv/singularity/.env)

state_get() {
  local k=$1 v=""
  if command -v jq >/dev/null 2>&1; then
    v=$(jq -r --arg k "$k" '.[$k] // ""' state.json 2>/dev/null || true)
  elif command -v python3 >/dev/null 2>&1; then
    v=$(python3 -c 'import json,sys;print(json.load(open("state.json")).get(sys.argv[1],"") or "")' "$k" 2>/dev/null || true)
  fi
  if [ -z "$v" ] && [ -f state.json ]; then
    v=$(sed -n "s/.*\"${k}\":\"\([^\"]*\)\".*/\1/p" state.json 2>/dev/null | head -n1 || true)
  fi
  printf '%s' "$v"
}

valid_tag() {
  [[ "$1" =~ ^[0-9a-f]{7,64}$ ]]
}

state_write() {
  local c=$1 p=$2
  valid_tag "$c" || { echo "state_write: bad current '$c'" >&2; return 1; }
  if [ -n "$p" ]; then
    valid_tag "$p" || { echo "state_write: bad previous '$p'" >&2; return 1; }
  fi
  printf '{"current":"%s","previous":"%s"}\n' "$c" "$p" > state.json.tmp
  mv state.json.tmp state.json
}

running_tag() {
  local svc=$1 id t
  id=$("${COMPOSE[@]}" ps -q "$svc" 2>/dev/null | head -n1 || true)
  [ -n "$id" ] || return 0
  t=$(docker inspect --format '{{if .Config.Labels}}{{if index .Config.Labels "org.opencontainers.image.revision"}}{{index .Config.Labels "org.opencontainers.image.revision"}}{{end}}{{end}}' "$id" 2>/dev/null || true)
  if [ -z "$t" ] || [ "$t" = "<no value>" ]; then
    t=$(docker inspect --format '{{.Config.Image}}' "$id" 2>/dev/null | sed 's/.*://' || true)
  fi
  printf '%s' "$t"
}

# 对账：以实际运行容器为准；state 与运行不一致时以运行为准。
reconcile() {
  local cur prev rw rr running
  cur=$(state_get current)
  prev=$(state_get previous)
  rw=$(running_tag web)
  rr=$(running_tag relay)
  running=""
  if [ -n "$rr" ] && valid_tag "$rr"; then running=$rr; fi
  if [ -n "$rw" ] && [ "$rw" != "$rr" ]; then
    echo "drift: web=$rw relay=$rr (using relay)" >&2
  fi
  if [ -n "$running" ] && [ "$running" != "$cur" ]; then
    echo "reconcile: state.current '$cur' -> running '$running'" >&2
    if [ -n "$cur" ] && valid_tag "$cur"; then prev=$cur; else prev=""; fi
    cur=$running
    state_write "$cur" "$prev" || true
  fi
  printf '%s %s\n' "$cur" "$prev"
}

retry() {
  local n=$1 s=$2
  shift 2
  local i=0
  until "$@"; do
    i=$((i + 1))
    if [ "$i" -ge "$n" ]; then return 1; fi
    sleep "$s"
  done
}

http_probe() {
  local url=$1 label=$2 code
  code=$(curl -sS --connect-timeout 5 --max-time 10 -o /dev/null -w '%{http_code}' "$url" 2>/dev/null) || code=000
  if [ "$code" = "200" ]; then return 0; fi
  if [ "$code" = "000" ]; then
    echo "[probe] $label: no HTTP/TLS response (cert/DNS?)" >&2
  else
    echo "[probe] $label: HTTP $code" >&2
  fi
  return 1
}

probes_ok() {
  http_probe http://127.0.0.1:18081/ host-local || return 1
  http_probe http://127.0.0.1:18082/ player-local || return 1
  http_probe http://127.0.0.1:18787/health relay-local || return 1
  "${COMPOSE[@]}" exec -T web node /app/smoke.mjs ws://relay:18787 --origin "$PLAYER_ORIGIN_VAR" || return 1
  retry 12 5 http_probe "${HOST_ORIGIN_VAR}/" host-public || return 1
  retry 12 5 http_probe "${PLAYER_ORIGIN_VAR}/" player-public || return 1
  return 0
}

# 只保留 current + previous + latest；失败不阻塞部署。
retention() {
  local c p pat
  local -a keep=()
  c=$(state_get current)
  p=$(state_get previous)
  if [ -n "$c" ] && valid_tag "$c"; then keep+=("$c"); fi
  if [ -n "$p" ] && valid_tag "$p"; then keep+=("$p"); fi
  pat=$({ if [ ${#keep[@]} -gt 0 ]; then printf '%s\n' "${keep[@]}"; fi; echo latest; } | paste -sd'|' -)
  docker images --format '{{.Tag}}' "$IMAGE_REPO" \
    | grep -vxE "$pat" | while read -r t; do
        if [ "$t" = "<none>" ]; then continue; fi
        docker rmi "$IMAGE_REPO:$t" || echo "retention: remove failed: $t" >&2
      done
  docker image prune -f >/dev/null 2>&1 || true
}

write_env() {
  local tag=$1
  {
    echo "IMAGE_REPO=${IMAGE_REPO}"
    echo "IMAGE_TAG=${tag}"
    echo "PLAYER_ORIGIN=${PLAYER_ORIGIN_VAR}"
    echo "ALLOWED_ORIGINS=${ALLOWED_ORIGINS_VAR}"
  } > .env.tmp
  mv .env.tmp .env
}

do_rollback() {
  local cur prev target
  read -r cur prev < <(reconcile)
  target=$prev
  if [ -z "$target" ] || ! valid_tag "$target"; then
    echo "rollback: no valid previous tag (current=${cur:-none}); taking service down" >&2
    "${COMPOSE[@]}" down || true
    return 1
  fi
  write_env "$target"
  docker pull "${IMAGE_REPO}:${target}" >/dev/null 2>&1 || true
  "${COMPOSE[@]}" up -d --remove-orphans --wait --wait-timeout 120
  if probes_ok; then
    state_write "$target" "$cur" || true
    echo "rolled back ${cur:-none} -> ${target}" >&2
    return 0
  fi
  echo "rollback failed" >&2
  return 1
}

if [ "${1:-}" = "--rollback" ]; then
  do_rollback
  exit $?
fi

: "${NEW:?NEW required}"
read -r CUR PREV < <(reconcile)
if [ -n "$CUR" ] && ! valid_tag "$CUR"; then
  echo "state: ignoring invalid current '$CUR'" >&2
  CUR=""
fi
if [ -n "$PREV" ] && ! valid_tag "$PREV"; then
  echo "state: ignoring invalid previous '$PREV'" >&2
  PREV=""
fi

docker pull "${IMAGE_REPO}:${NEW}"
write_env "$NEW"

if "${COMPOSE[@]}" up -d --remove-orphans --wait --wait-timeout 120 && probes_ok; then
  state_write "$NEW" "$CUR"
  retention || echo "retention failed (non-blocking)" >&2
  echo "deploy ok: ${CUR:-none} -> ${NEW}" >&2
  exit 0
fi

if [ -n "$CUR" ]; then
  write_env "$CUR"
  docker pull "${IMAGE_REPO}:${CUR}" >/dev/null 2>&1 || true
  "${COMPOSE[@]}" up -d --remove-orphans --wait --wait-timeout 120 || true
  if probes_ok; then
    echo "rolled back to ${CUR}" >&2
  else
    echo "ROLLBACK FAILED" >&2
  fi
else
  "${COMPOSE[@]}" down || true
fi
exit 1
