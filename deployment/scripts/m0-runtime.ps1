param([ValidateSet('start','stop','restart','status')][string]$Action = 'start')
$ErrorActionPreference = 'Stop'
$deploymentRoot = Split-Path $PSScriptRoot -Parent
$localRoot = Join-Path $deploymentRoot '.local/stock'
$envPath = Join-Path $localRoot 'runtime.env'
function New-LocalSecret { ([Convert]::ToBase64String([Security.Cryptography.RandomNumberGenerator]::GetBytes(36))).Replace('+','A').Replace('/','B') }
if (-not (Test-Path -LiteralPath $envPath)) {
  if ($Action -ne 'start') { throw 'No owned M0 runtime has been initialized.' }
  New-Item -ItemType Directory -Force -Path (Join-Path $localRoot 'certificates') | Out-Null
  $sqlPassword = 'M0a!' + (New-LocalSecret)
  $certPassword = New-LocalSecret
  $healthKey = New-LocalSecret
  @("M0_SQL_PASSWORD=$sqlPassword", "M0_CERT_PASSWORD=$certPassword", "M0_HEALTH_APIKEY=$healthKey", "M0_AUTH_SECRET=$(New-LocalSecret)$(New-LocalSecret)") | Set-Content -LiteralPath $envPath -Encoding utf8
  # Export only the existing development certificate; never clean certificate stores.
  & dotnet dev-certs https --export-path (Join-Path $localRoot 'certificates/localhost.pfx') --password $certPassword | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'Certificate export failed.' }
  & dotnet dev-certs https --export-path (Join-Path $localRoot 'certificates/localhost.pem') --format PEM --no-password | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'Public certificate export failed.' }
  Copy-Item -LiteralPath (Join-Path $localRoot 'certificates/localhost.pem') -Destination (Join-Path $localRoot 'certificates/localhost.crt')
}
$composeArgs = @('compose','--project-name','timeline-stock','--env-file',$envPath,'--file',(Join-Path $deploymentRoot 'docker-compose.yml'))
switch ($Action) {
  'start' {
    & docker @composeArgs up -d repository
    if ($LASTEXITCODE -ne 0) { throw 'Stock repository startup failed.' }
    if (Select-String -Quiet -LiteralPath $envPath -Pattern '^M0_AUTH_APIKEY=.+') {
      & docker @composeArgs up -d snauth
    }
  }
  'stop' { & docker @composeArgs stop }
  'restart' { & docker @composeArgs restart repository snauth }
  'status' { & docker @composeArgs ps }
}
if ($LASTEXITCODE -ne 0) { throw 'M0 Docker operation failed. Local secrets are never printed by this script.' }
