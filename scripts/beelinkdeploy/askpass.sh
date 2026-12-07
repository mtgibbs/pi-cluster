#!/bin/sh
# GIT_ASKPASS helper: the GitHub token comes from a mounted file, never from a URL or argv.
case "$1" in
  Username*) echo "x-access-token" ;;
  *) cat "${BEELINK_DEPLOY_TOKEN_FILE:?}" ;;
esac
