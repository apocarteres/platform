#!/usr/bin/env bash
set -euo pipefail

# CORE-OPS-088: набор verify ядра в сборочном контейнере на машине, чей Docker
# выбран текущим контекстом. Тесты с Testcontainers обращаются к Docker и к
# опубликованным портам изнутри той же машины, а расписка переносится обратно.

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
PREFIX="${PLATFORM_RUNNER_PREFIX:-platform}"
IMAGE="${PREFIX}-verify-runner:bookworm"
CONTAINER="${PREFIX}-verify-runner"
SRC_VOLUME="${PREFIX}-verify-runner-src"
HOME_VOLUME="${PREFIX}-verify-runner-home"

log() {
  printf '[verify-runner] %s\n' "$*"
}

fail() {
  printf '[verify-runner] ERROR: %s\n' "$*" >&2
  exit 1
}

usage() {
  cat <<'USAGE'
Usage:
  mise run verify-runner-prepare              подготовить образ и контейнер
  mise run verify-runner -- [--commit REF]    прогнать verify в контейнере
  mise run verify-runner -- --check           прогнать только check: расписка для отправки
  mise run verify-runner -- --run "<команда>"  прогнать в контейнере только названное; расписки нет

Docker выбирается текущим контекстом: DOCKER_CONTEXT=<контекст> mise run verify-runner
USAGE
}

require_docker() {
  docker version >/dev/null 2>&1 \
    || fail "Docker текущего контекста $(docker context show 2>/dev/null || echo '?') недоступен: выберите машину сборки ключом окружения DOCKER_CONTEXT"
}

prepare() {
  require_docker
  log "контекст Docker: $(docker context show)"
  log "собираю образ $IMAGE"
  docker build -f "$ROOT_DIR/scripts/verify-runner/Dockerfile" -t "$IMAGE" "$ROOT_DIR/scripts/verify-runner"
  local socket_gid
  socket_gid="$(docker run --rm -v /var/run/docker.sock:/var/run/docker.sock debian:bookworm-slim stat -c %g /var/run/docker.sock)"
  for volume in "$SRC_VOLUME" "$HOME_VOLUME"; do
    docker volume inspect "$volume" >/dev/null 2>&1 || docker volume create "$volume" >/dev/null
  done
  docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  # CORE-OPS-110: PID 1 контейнера — sleep, он не собирает осиротевшие процессы
  # docker exec; init делает это за него, и зомби не копятся за сессию.
  docker create \
    --name "$CONTAINER" \
    --init \
    --user 1000:1000 \
    --group-add "$socket_gid" \
    --add-host host.docker.internal:host-gateway \
    -v /var/run/docker.sock:/var/run/docker.sock \
    -e TESTCONTAINERS_HOST_OVERRIDE=host.docker.internal \
    -e HOME=/work/home \
    -e LC_ALL=C.UTF-8 \
    -e LANG=C.UTF-8 \
    -v "$SRC_VOLUME:/work/src" \
    -v "$HOME_VOLUME:/work/home" \
    "$IMAGE" >/dev/null
  docker start "$CONTAINER" >/dev/null
  docker exec --user 0 "$CONTAINER" chown -R 1000:1000 /work/src /work/home
  log "контейнер $CONTAINER готов"
}

require_container() {
  require_docker
  docker container inspect "$CONTAINER" >/dev/null 2>&1 \
    || fail "сборочного контейнера $CONTAINER нет: подготовьте его командой mise run verify-runner-prepare"
  # CORE-OPS-110
  [ "$(docker inspect -f '{{.HostConfig.Init}}' "$CONTAINER")" = "true" ] \
    || fail "сборочный контейнер $CONTAINER создан без init и копит зомби-процессы: пересоздайте его командой mise run verify-runner-prepare"
  [ "$(docker inspect -f '{{.State.Running}}' "$CONTAINER")" = "true" ] || docker start "$CONTAINER" >/dev/null
}

in_container() {
  docker exec -w /work/src "$CONTAINER" bash -lc "$1"
}

verify() {
  local commit="HEAD"
  local only=""
  local check=""
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --commit) commit="${2:?--commit требует значения}"; shift 2 ;;
      --run) only="${2:?--run требует команды}"; shift 2 ;;
      --check) check=1; shift ;;
      -h|--help) usage; exit 0 ;;
      *) usage >&2; fail "неизвестный ключ: $1" ;;
    esac
  done
  commit="$(git -C "$ROOT_DIR" rev-parse "$commit^{commit}")"
  [ -z "$check" ] || [ -z "$only" ] || fail "--check и --run не задаются вместе"
  # REQ-QUALITY-004, REQ-RELEASE-003: имеющаяся расписка о verify не затирается
  # распиской об одном check.
  if [ -n "$check" ] && node "$ROOT_DIR/packages/project-conventions/bin/conventions.mjs" \
    attested --commit "$commit" --checks check --root "$ROOT_DIR" 2>/dev/null; then
    return
  fi
  require_container
  log "контекст Docker: $(docker context show); коммит $commit"
  docker restart "$CONTAINER" >/dev/null
  # CORE-OPS-129: зависимости пакетов и расписки частей переживают прогон —
  # дерево приводится к коммиту, а не создаётся заново.
  git -C "$ROOT_DIR" bundle create - --all | docker exec -i "$CONTAINER" bash -lc 'cat > /tmp/platform.bundle'
  docker exec "$CONTAINER" bash -lc "
    set -eu
    if [ ! -d /work/src/.git ]; then
      find /work/src -mindepth 1 -maxdepth 1 -exec rm -rf {} +
      git clone --quiet --no-checkout /tmp/platform.bundle /work/src
    else
      git -C /work/src fetch --quiet --force /tmp/platform.bundle '+refs/*:refs/bundle/*'
    fi
    git -C /work/src checkout --quiet --force --detach '$commit'
    git -C /work/src clean -fdxq -e node_modules/ -e /target/
    git -C /work/src config user.email verify-runner@localhost
    git -C /work/src config user.name verify-runner
    rm -f /tmp/platform.bundle
  "
  in_container 'mise trust --yes >/dev/null && mise install -y'
  if [ -n "$only" ]; then
    in_container "eval \"\$(mise activate bash --shims)\" && $only"
    log "названное выполнено в контейнере; набор verify не прогонялся, расписки нет"
    return
  fi
  if [ -n "$check" ]; then
    in_container 'eval "$(mise activate bash --shims)" && scripts/web.sh install && node packages/project-conventions/bin/conventions.mjs receipt --checks check -- mise run check'
    mkdir -p "$ROOT_DIR/target/verify"
    docker cp "$CONTAINER:/work/src/target/verify/$commit.json" "$ROOT_DIR/target/verify/$commit.json"
    # REQ-RELEASE-003: полный прогон переносит расписки контейнера все разом
    docker exec "$CONTAINER" rm -f "/work/src/target/verify/$commit.json"
    log "check пройден в контейнере; расписка перенесена: target/verify/$commit.json"
    return
  fi
  in_container 'eval "$(mise activate bash --shims)" && mise run verify'
  mkdir -p "$ROOT_DIR/target/verify"
  docker cp "$CONTAINER:/work/src/target/verify/." "$ROOT_DIR/target/verify/"
  log "набор пройден в контейнере; расписка перенесена: target/verify/$commit.json"
}

case "${1:-}" in
  prepare) shift; prepare "$@" ;;
  verify) shift; verify "$@" ;;
  *) usage >&2; exit 2 ;;
esac
