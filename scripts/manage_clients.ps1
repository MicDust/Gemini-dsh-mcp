$ErrorActionPreference = "Stop"

& node (Join-Path $PSScriptRoot "manage_clients.mjs") @args
if ($LASTEXITCODE -ne 0) {
  exit $LASTEXITCODE
}
