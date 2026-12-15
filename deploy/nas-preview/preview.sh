#!/bin/sh
# All persistent and runtime names belong to this test build only.
set -eu
cd "$(dirname "$0")"
PATH=/var/packages/ContainerManager/target/usr/bin:$PATH
export PATH
project=obsb-nas-@BUILD@
manager=$project:manager
volume=$project-data
network=$project-egress
container=$project-server
label=org.obsb.pilot
uid=1026
gid=100
fail() { echo "$*" >&2; exit 1; }
[ "$(uname -m)" = x86_64 ] || fail "Expected x86_64"
[ -S /var/run/docker.sock ] || fail "Missing local Docker socket"
unset DOCKER_CONTEXT DOCKER_TLS_VERIFY DOCKER_CERT_PATH
export DOCKER_HOST=unix:///var/run/docker.sock
socketgid=$(stat -c %g /var/run/docker.sock)
if [ "${1:-}" = install ]; then
  sha256sum -c SHA256SUMS
  docker load -i images.tar.gz
  if ! docker volume inspect "$volume" >/dev/null 2>&1; then
    docker volume create --label "$label=$project" "$volume"
  fi
fi
[ "$(docker volume inspect -f '{{index .Labels "org.obsb.pilot"}}' "$volume")" = "$project" ] || fail 'Run install first'
root=$(docker volume inspect --format '{{.Mountpoint}}' "$volume")
case "$root" in /*/"$volume"/_data) ;; *) fail 'Unexpected volume path' ;; esac
[ "$(docker image inspect -f '{{index .Config.Labels "org.obsb.service"}}' "$manager")" = nas-preview ] || fail 'Wrong manager'
if [ "$1" = install ]; then
  # The only root container initializes the private volume. It has no socket.
  docker run --rm --network none --user 0:0 --read-only --mount "type=volume,src=$volume,dst=/data" \
    --entrypoint sh "$manager" -ec 'chmod 700 /data; chown "$1:$2" /data' sh "$uid" "$gid"
  # Only a full build has a verified cache. Never replace a previous installation.
  docker run --rm --network none --user "$uid:$gid" --read-only --cap-drop ALL \
    --mount "type=volume,src=$volume,dst=/data" --entrypoint sh "$manager" -ec '
      if [ -d server/releases ] && [ ! -e /data/server/releases ]; then
        umask 077
        mkdir -p /data/server
        tmp=$(mktemp -d /data/server/.seed.XXXXXXXX)
        cp server/releases/*.json "$tmp/"
        mv -T "$tmp" /data/server/releases
      fi'
  echo "Installed $project"
  exit 0
fi
egress=none
online() {
  if ! docker network inspect "$network" >/dev/null 2>&1; then
    docker network create --label "$label=$project" --driver bridge \
      --opt com.docker.network.bridge.enable_icc=false "$network" >/dev/null
  fi
  [ "$(docker network inspect -f '{{index .Labels "org.obsb.pilot"}}' "$network")" = "$project" ] || fail 'Wrong test network'
  egress=$network
}
run() {
  flags=$1
  shift
  sync_host=
  sync_port=
  if [ "$(docker inspect -f '{{index .Config.Labels "org.obsb.pilot"}}' "$project-couch" 2>/dev/null || true)" = "$project" ]; then
    sync_host=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$project-couch")
    echo "$sync_host" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$' || fail 'Expected private CouchDB address'
    sync_port=5984
  fi
  # The manager (never the agent) must talk to the local Docker daemon.
  # Same absolute data path inside the manager and on the Docker host.
  docker run --rm --init --read-only --cap-drop ALL --security-opt no-new-privileges \
    --user "$uid:$gid" --group-add "$socketgid" --log-driver none \
    --tmpfs /tmp:rw,nosuid,nodev,size=128m --label "$label=$project" \
    --mount "type=volume,src=$volume,dst=$root" \
    --mount type=bind,src=/var/run/docker.sock,dst=/var/run/docker.sock \
    -e "OBSB_ROOT=$root" -e "OBSB_AGENT_IMAGE=nas-cli:1" -e "OBSB_TASK_DIR=$PWD/task" -e "OBSB_AGENT_NETWORK=$egress" \
    -e "OBSB_TEST_IMAGES=$project" -e "TMPDIR=$root" -e OBSB_PORT=14160 \
    -e "OBSB_SYNC_HOST=$sync_host" -e "OBSB_SYNC_PORT=$sync_port" \
    $flags "$manager" "$@"
}
health() {
  docker exec "$container" node -e 'fetch("http://127.0.0.1:14160/v1/me",{signal:AbortSignal.timeout(2000)}).then(r=>process.exit(r.status===401?0:1)).catch(()=>process.exit(1))'
}
case "$1" in
  test) run '--network none -e OBSB_CODEX_TEST=1 -e OBSB_DOCKER_TEST=1' --test server/tests/api.test.mjs server/tests/livesync.test.mjs server/tests/releases.test.mjs server/tests/nightly.test.mjs ;;
  seed|refresh|releases|rollback-manager)
    [ "$(docker inspect -f '{{index .Config.Labels "org.obsb.pilot"}}' "$container")" = "$project" ] || fail 'Wrong container'
    action=$1
    if [ "$action" = releases ]; then action=status; fi
    docker exec "$container" node server/releases.mjs "$action" server/bootstrap core ;;
  add) run '--network none' server/main.mjs add "${2:?OBSB username}" ;;
  usage) run '--network none' server/main.mjs usage "${2:?OBSB username}" ;;
  backup|verify-backup) run '--network none' server/main.mjs "$1" "${2:?OBSB username}" "${3:?backup name}" ;;
  restore-backup) run '--network none' server/main.mjs "$1" "${2:?source}" "${3:?backup name}" "${4:?new account}" ;;
  developer|admin) run '--network none' server/main.mjs "$1" "${2:?OBSB username}" "${3:?on or off}" ;;
  login|status) fail 'Use the independent nas-cli login or nas-cli status command' ;;
  offline) run '--network none' server/tests/pilot.mjs "${2:?OBSB username}" "${3:?CLI}" --offline ;;
  verify) online; run '--network none' server/tests/pilot.mjs "${2:?OBSB username}" "${3:?CLI}" --subscription ;;
  verify-nightly) online; run '--network none' server/tests/nightly-pilot.mjs "${2:?OBSB username}" "${3:?CLI}" ;;
  test-restore) run '--network none --entrypoint python3' -I -B -m unittest discover -s tests -p test_account_archive.py ;;
  start|start-offline)
    releases=0
    if [ "$1" = start ]; then online; releases=1; fi
    run "--network host --name $container -d -e OBSB_RELEASES=$releases -e OBSB_SYNC_PROJECT=$project" server/main.mjs serve
    if [ -n "$sync_port" ]; then
      # Grant the manager only an ephemeral copy. Never place the secret in
      # Docker arguments, environment, task containers or the installation ZIP.
      sed -n 's/^COUCHDB_PASSWORD=//p' sync-state/admin.env | docker exec -i "$container" node -e '
        const fs = require("node:fs");
        const s = fs.readFileSync(0, "utf8").trim();
        if (!/^[a-f0-9]{64}$/.test(s)) process.exit(1);
        fs.writeFileSync("/tmp/obsb-couch-admin", s, { flag:"wx", mode:0o600 });
      ' || { docker stop "$container" >/dev/null; fail 'Missing CouchDB credentials'; }
    fi
    n=0
    until health 2>/dev/null; do
      n=$((n+1))
      [ "$n" -lt 30 ] || fail 'Manager did not become ready'
      docker inspect "$container" >/dev/null 2>&1 || fail 'Manager exited. Check port 14160 and run test.'
      sleep 1
    done
    echo "OBSB $project on 127.0.0.1:14160 ($egress)" ;;
  health) health && echo 'Ready' || fail 'Manager unavailable' ;;
  stop)
    [ "$(docker inspect -f '{{index .Config.Labels "org.obsb.pilot"}}' "$container")" = "$project" ] || fail 'Wrong container'
    docker stop -t 30 "$container"
    # Docker can return before --rm releases the name for the next start.
    n=0
    while docker container inspect "$container" >/dev/null 2>&1; do
      n=$((n+1))
      [ "$n" -lt 30 ] || fail 'Waiting for manager removal timed out'
      sleep 1
    done ;;
  *) fail 'Use install, test, add, admin, developer, offline, verify, start-offline, start, health, seed, refresh, releases or stop' ;;
esac
