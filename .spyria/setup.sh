#!/bin/sh
set -eu
[ "$(bun --version 2>/dev/null)" = 1.5.0 ] || npm install --global --allow-scripts=bun --prefix "$HOME/.local" bun@1.5.0
bun install --frozen-lockfile
