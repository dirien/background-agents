#!/usr/bin/env bash
# Delete a Modal volume
# Required environment variables:
#   MODAL_TOKEN_ID - Modal API token ID
#   MODAL_TOKEN_SECRET - Modal API token secret
#   VOLUME_NAME - Name of the Modal volume to delete

set -euo pipefail

echo "Deleting Modal volume: ${VOLUME_NAME}"

if modal volume delete "${VOLUME_NAME}" --yes --allow-missing; then
    echo "Modal volume ${VOLUME_NAME} deleted successfully"
else
    echo "Warning: Failed to delete Modal volume ${VOLUME_NAME} (may not exist)"
fi
