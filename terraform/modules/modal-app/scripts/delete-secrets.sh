#!/usr/bin/env bash
# Delete Modal secrets
# Required environment variables:
#   MODAL_TOKEN_ID - Modal API token ID
#   MODAL_TOKEN_SECRET - Modal API token secret
#   SECRETS_JSON - JSON array of secrets with format:
#     [{"name": "secret-name", "values": {"KEY1": "value1"}}]

set -euo pipefail

echo "Deleting Modal secrets..."

# Validate SECRETS_JSON is valid JSON
if ! echo "${SECRETS_JSON}" | jq empty 2>/dev/null; then
    echo "Error: SECRETS_JSON is not valid JSON"
    exit 1
fi

# Process each secret
echo "${SECRETS_JSON}" | jq -r '.[].name' | while IFS= read -r secret_name; do
    echo "Deleting secret: ${secret_name}"
    if modal secret delete "${secret_name}" --yes --allow-missing; then
        echo "Secret ${secret_name} deleted successfully"
    else
        echo "Warning: Failed to delete secret ${secret_name} (may not exist)"
    fi
done

echo "All Modal secrets deletion processed"
