$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem

function Get-AppService([string]$apk) {
    $z = [System.IO.Compression.ZipFile]::OpenRead($apk)
    try {
        $e = $z.Entries | Where-Object { $_.FullName -like '*app-service.js' } | Select-Object -First 1
        $sr = New-Object System.IO.StreamReader($e.Open())
        try { return $sr.ReadToEnd() } finally { $sr.Dispose() }
    } finally { $z.Dispose() }
}

$old = Get-AppService 'build\GWork-android-0.0.19.apk'
$new = Get-AppService 'build\GWork-android-0.0.20.apk'
Write-Output "OLD_LEN=$($old.Length) NEW_LEN=$($new.Length)"

# Distinctive markers tied to 12/08 changes (paged lazy-load, conv-drawer, text_replace)
$markers = @('conv.load_more', 'loadMore', 'hasMore', 'offset', 'text_replace', 'bg_task_kill_failed', 'S32')
foreach ($m in $markers) {
    $o = [regex]::Matches($old, [regex]::Escape($m)).Count
    $n = [regex]::Matches($new, [regex]::Escape($m)).Count
    Write-Output ("{0,-24} old={1,-5} new={2,-5}" -f $m, $o, $n)
}
