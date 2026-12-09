$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem

function Get-ZipEntries([string]$apk) {
    $z = [System.IO.Compression.ZipFile]::OpenRead($apk)
    try {
        $map = @{}
        foreach ($e in $z.Entries) {
            if ($e.Length -eq 0) { continue }
            if ($e.FullName -match '\.(kt|cpp|style|js)$') {
                $map[$e.FullName] = $e.Length
            }
        }
        return $map
    } finally { $z.Dispose() }
}

$old = Get-ZipEntries 'build\GWork-android-0.0.19.apk'
$new = Get-ZipEntries 'build\GWork-android-0.0.20.apk'
Write-Output "OLD_ENTRIES=$($old.Count) NEW_ENTRIES=$($new.Count)"

$added = @($new.Keys | Where-Object { -not $old.ContainsKey($_) })
$removed = @($old.Keys | Where-Object { -not $new.ContainsKey($_) })
$changed = @($new.Keys | Where-Object { $old.ContainsKey($_) -and $old[$_] -ne $new[$_] })

Write-Output "--- ADDED ($($added.Count)) ---"
$added | Sort-Object | ForEach-Object { "{0}  len={1}" -f $_, $new[$_] }
Write-Output "--- REMOVED ($($removed.Count)) ---"
$removed | Sort-Object | ForEach-Object { "{0}  len={1}" -f $_, $old[$_] }
Write-Output "--- CHANGED ($($changed.Count)) ---"
$changed | Sort-Object | ForEach-Object { "{0}  {1} -> {2}" -f $_, $old[$_], $new[$_] }
