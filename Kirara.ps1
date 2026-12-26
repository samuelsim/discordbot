param(
    [ValidateSet('start', 'status', 'stop', 'check', 'test', 'usage')]
    [string]$Action = 'status'
)

$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot
$runtime = Join-Path $PSScriptRoot '.runtime'
$node = Join-Path $runtime 'node-v24.24.0-win-x64\node.exe'
if (-not (Test-Path -LiteralPath $node -PathType Leaf)) {
    $node = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue |
        Select-Object -First 1 -ExpandProperty Source
    if (-not $node) {
        throw 'Install Node.js 24.17 or newer and reopen the launcher.'
    }
}
if ($Action -eq 'test') {
    & $node --test 'test/*.test.js'
    exit $LASTEXITCODE
}
if ($Action -in 'check', 'usage') {
    & $node index.js "--$Action"
    exit $LASTEXITCODE
}

$state = Join-Path $runtime 'kirara.json'
$log = Join-Path $runtime 'kirara.log'
$errors = Join-Path $runtime 'kirara-error.log'
$bot = $null
if (Test-Path -LiteralPath $state) {
    $saved = Get-Content -LiteralPath $state -Raw | ConvertFrom-Json
    $candidate = Get-Process -Id $saved.id -ErrorAction SilentlyContinue
    # Windows reuses IDs. Match both the executable and the original start time.
    if ($candidate -and $candidate.Path -eq $node -and
        $candidate.StartTime.ToFileTimeUtc().ToString() -eq $saved.started) {
        $bot = $candidate
    }
}

if ($Action -eq 'stop') {
    if ($bot) {
        Stop-Process -InputObject $bot
        Remove-Item -LiteralPath $state
        Write-Output 'Kirara stopped.'
    } else {
        Write-Output 'Kirara is not running locally.'
    }
    exit 0
}

if (-not $bot -and $Action -eq 'start') {
    if (-not (Test-Path -LiteralPath $runtime)) {
        [void](New-Item -ItemType Directory -Path $runtime)
    }
    $bot = Start-Process -FilePath $node -ArgumentList 'index.js' -WorkingDirectory $PSScriptRoot -WindowStyle Hidden -PassThru -RedirectStandardOutput $log -RedirectStandardError $errors
    @{ id = $bot.Id; started = $bot.StartTime.ToFileTimeUtc().ToString() } |
        ConvertTo-Json | Set-Content -LiteralPath $state -Encoding ascii
    for ($i = 0; $i -lt 60; $i++) {
        if ($bot.HasExited -or (Select-String -LiteralPath $log -Pattern 'Kirara is online' -Quiet)) { break }
        Start-Sleep -Milliseconds 250
    }
}

if ($bot -and -not $bot.HasExited) {
    Write-Output ('Kirara is running locally, PID ' + $bot.Id + '.')
    Get-Content -LiteralPath $log -Tail 6
    Get-Content -LiteralPath $errors -Tail 3
} elseif ($Action -eq 'start') {
    Get-Content -LiteralPath $errors -Tail 5
    exit 1
} else {
    Write-Output 'Kirara is not running locally.'
}
