param(
    [Parameter(Mandatory)][string]$ZipPath,
    [Parameter(Mandatory)][string]$ExecutablePath
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$executable = (Get-Item -LiteralPath $ExecutablePath).FullName
$review = Get-Content -Raw -LiteralPath (Join-Path $root 'licenses/review.json') | ConvertFrom-Json
$expected = @{
    'QuickOpenMD.exe' = (Get-FileHash -LiteralPath $executable).Hash
    'LICENSE' = (Get-FileHash -LiteralPath (Join-Path $root 'LICENSE')).Hash
    'THIRD-PARTY-NOTICES.txt' = (Get-FileHash -LiteralPath (Join-Path $root 'THIRD-PARTY-NOTICES.txt')).Hash
}
foreach ($source in $review.sourceArchives) {
    $expected["third-party-source/$($source.name)"] = $source.sha256
}

Add-Type -AssemblyName System.IO.Compression.FileSystem
$archive = [IO.Compression.ZipFile]::OpenRead((Get-Item -LiteralPath $ZipPath).FullName)
try {
    if ($archive.Entries.Count -ne $expected.Count) { throw 'Unexpected release ZIP entry count.' }
    foreach ($name in $expected.Keys) {
        $entry = $archive.GetEntry($name)
        if (!$entry) { throw "Missing release ZIP entry $name." }
        $stream = $entry.Open()
        try {
            if ((Get-FileHash -InputStream $stream).Hash -ne $expected[$name]) {
                throw "Checksum mismatch for release ZIP entry $name."
            }
        } finally {
            $stream.Dispose()
        }
    }
} finally {
    $archive.Dispose()
}
Write-Host "Verified all $($expected.Count) release ZIP entries."

& node (Join-Path $PSScriptRoot 'check-packaged-licenses.mjs') $executable
if ($LASTEXITCODE -ne 0) { throw 'The packaged license dialog check failed.' }
