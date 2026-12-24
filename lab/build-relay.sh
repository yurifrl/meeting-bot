#!/bin/bash
set -eu
cd "$(dirname "$0")/relay"
unset GOROOT
export GOMODCACHE="$PWD/../../.local/gomod" GOCACHE="$PWD/../../.local/go-cache" GOWORK=off
go build -o ../../.local/relay .
