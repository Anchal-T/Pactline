#!/bin/sh
set -eu

prefix=${WORKER_HEARTBEAT_FILE:-/tmp/pactline-worker.heartbeat}
now=$(date +%s)
for loop in tickIncidents tickTasks tickOutbox; do
    read -r deadline < "${prefix}.${loop}" || exit 1
    [ "$deadline" -ge "$now" ] || exit 1
done
