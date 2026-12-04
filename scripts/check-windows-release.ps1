param([Parameter(Mandatory)][string]$ZipPath)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$review = Get-Content -Raw -LiteralPath (Join-Path $root 'licenses/review.json') | ConvertFrom-Json
$expected = @{
    'LICENSE' = (Get-FileHash -LiteralPath (Join-Path $root 'LICENSE')).Hash
    'THIRD-PARTY-NOTICES.txt' = (Get-FileHash -LiteralPath (Join-Path $root 'THIRD-PARTY-NOTICES.txt')).Hash
}
foreach ($source in $review.sourceArchives) {
    $expected["third-party-source/$($source.name)"] = $source.sha256
}

Add-Type -AssemblyName System.IO.Compression.FileSystem
$staging = [IO.Directory]::CreateTempSubdirectory('quick-open-md-release-')
$executable = Join-Path $staging.FullName 'QuickOpenMD.exe'
try {
    $archive = [IO.Compression.ZipFile]::OpenRead((Get-Item -LiteralPath $ZipPath).FullName)
    try {
        $application = $archive.GetEntry('QuickOpenMD.exe')
        if (!$application) { throw 'Missing release ZIP entry QuickOpenMD.exe.' }
        if ($archive.Entries.Count -ne ($expected.Count + 1)) { throw 'Unexpected release ZIP entry count.' }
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
        [IO.Compression.ZipFileExtensions]::ExtractToFile($application, $executable)
    } finally {
        $archive.Dispose()
    }

    Write-Host "Verified all $($expected.Count + 1) release ZIP entries."
    & node (Join-Path $PSScriptRoot 'check-packaged-licenses.mjs') $executable
    if ($LASTEXITCODE -ne 0) { throw 'The packaged license dialog check failed.' }
} finally {
    if (Test-Path -LiteralPath $executable) { Remove-Item -LiteralPath $executable }
    Remove-Item -LiteralPath $staging.FullName
}
