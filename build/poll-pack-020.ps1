# Poll HBuilderX cloud pack artifact status until terminal.
$ErrorActionPreference = 'SilentlyContinue'
$cli = 'C:\Apps\HBuilderX\cli.exe'
$proj = 'C:\work\workspace\gourd\Gwork\gourd-work-app'
$ticket = 'bd62de80-f31e-11f1-b3a9-f3a3b214b2c6'
$log = 'C:\work\workspace\gourd\Gwork\build\pack-020-status.log'
$maxPolls = 120
$intervalSec = 60

for ($i = 0; $i -lt $maxPolls; $i++) {
    $ts = Get-Date -Format 'yyyy-MM-ddTHH:mm:ss'
    $out = & $cli pack artifact --project $proj --ticket $ticket --json true 2>$null
    $text = ($out | Out-String)
    Add-Content -Path $log -Value "=== poll $i $ts ==="
    Add-Content -Path $log -Value $text

    $jsonLine = ($text -split "`n" | Where-Object { $_ -match '"protocolVersion"' } | Select-Object -Last 1)
    $terminal = $false
    $result = ''
    $url = ''
    if ($jsonLine) {
        if ($jsonLine -match '"result"\s*:\s*"([^"]+)"') { $result = $Matches[1] }
        if ($jsonLine -match '"terminal"\s*:\s*true') { $terminal = $true }
        if ($jsonLine -match 'https://app\.liuyingyong\.cn/build/download/[0-9a-f-]+') { $url = $Matches[0] }
        if ($jsonLine -match '"display"\s*:\s*"([^"]*)"') { $display = $Matches[1] }
    }
    Write-Output "poll $i : result=$result terminal=$terminal url=$url"
    if ($result -eq 'success' -and $terminal) {
        Write-Output "PACK_SUCCESS URL=$url"
        exit 0
    }
    if ($result -match 'fail|error|cancel' -and $terminal) {
        Write-Output "PACK_FAILED result=$result"
        exit 3
    }
    Start-Sleep -Seconds $intervalSec
}
Write-Output 'POLL_TIMEOUT'
exit 4
