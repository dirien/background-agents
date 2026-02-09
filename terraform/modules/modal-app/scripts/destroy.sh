#!/usr/bin/env bash
# Destroy (stop) a Modal app
# Required environment variables:
#   MODAL_TOKEN_ID - Modal API token ID
#   MODAL_TOKEN_SECRET - Modal API token secret
#   APP_NAME - Name of the Modal app to stop

set -euo pipefail

echo "Stopping Modal app: ${APP_NAME}"

if modal app stop "${APP_NAME}" 2>/dev/null; then
    echo "Modal app ${APP_NAME} stopped successfully"
else
    echo "Warning: Failed to stop Modal app ${APP_NAME} (may not exist)"
fi
