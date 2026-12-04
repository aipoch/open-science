$ErrorActionPreference = 'Stop'
try {
  & node scripts/windows-updater-certification.mjs --current-dir current --previous-dir previous --rollback --output aba.json 1> cert.stdout 2> cert.stderr
  $status = $LASTEXITCODE
} catch {
  $_.Exception.Message | Add-Content cert.stderr
  $status = 1
} finally {
  $status | Set-Content cert.exit
  New-Item aba-finished.marker -ItemType File -Force | Out-Null
}
exit $status
