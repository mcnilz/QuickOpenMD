$ErrorActionPreference = 'Stop'

function Get-Sha256([string]$Path) {
    $stream = [IO.File]::OpenRead((Get-Item -LiteralPath $Path).FullName)
    $algorithm = [Security.Cryptography.SHA256]::Create()
    try {
        return [BitConverter]::ToString($algorithm.ComputeHash($stream)).Replace('-', '').ToLowerInvariant()
    } finally {
        $algorithm.Dispose()
        $stream.Dispose()
    }
}

Push-Location (Split-Path -Parent $PSScriptRoot)
try {
    $version = & node scripts/check-versions.mjs @args
    if ($LASTEXITCODE -ne 0) { throw 'Version verification failed.' }

    $review = Get-Content -LiteralPath 'licenses/review.json' -Raw | ConvertFrom-Json
    & node scripts/check-licenses.mjs
    if ($LASTEXITCODE -ne 0) { throw 'License verification failed.' }

    $rust = & rustc --version --verbose
    if ($LASTEXITCODE -ne 0 -or $rust -notcontains "commit-hash: $($review.rust.commit)" -or
        $rust -notcontains "host: $($review.rust.target)") {
        throw "The Windows release requires the reviewed Rust $($review.rust.version) toolchain for $($review.rust.target)."
    }

    $metadata = & cargo metadata --locked --no-deps --format-version 1 --manifest-path src-tauri/Cargo.toml
    if ($LASTEXITCODE -ne 0) { throw 'Could not resolve the Cargo target directory.' }
    $target = ($metadata | ConvertFrom-Json).target_directory
    $output = Join-Path $target 'distribution'
    $appName = 'QuickOpenMD'
    $executableName = "$appName.exe"
    $sourceCache = New-Item -ItemType Directory -Force -Path '.toolchain/license-sources'
    $sourceFiles = @{}
    foreach ($source in $review.sourceArchives) {
        $path = Join-Path $sourceCache.FullName $source.name
        if (!(Test-Path -LiteralPath $path -PathType Leaf)) {
            $download = "$path.$([Guid]::NewGuid().ToString('N')).download"
            try {
                Invoke-WebRequest -UseBasicParsing -Uri $source.url -OutFile $download
                if ((Get-Sha256 $download) -ne $source.sha256) {
                    throw "Source archive checksum does not match the license review for $($source.name)."
                }
                Move-Item -LiteralPath $download -Destination $path -Force
            } finally {
                if (Test-Path -LiteralPath $download) { Remove-Item -LiteralPath $download }
            }
        }
        if ((Get-Sha256 $path) -ne $source.sha256) {
            throw "Source archive checksum does not match the license review for $($source.name)."
        }
        $sourceFiles["third-party-source/$($source.name)"] = $path
    }

    $builtExecutables = & npm.cmd run tauri -- build -- --locked --message-format=json-render-diagnostics | ForEach-Object {
        if ($_.StartsWith('{"reason":')) {
            $message = $_ | ConvertFrom-Json
            if ($message.reason -eq 'compiler-artifact' -and $message.target.name -eq $appName -and $message.executable) {
                $message.executable
            } elseif ($message.reason -eq 'compiler-message') {
                Write-Host $message.message.rendered
            }
        } else {
            Write-Host $_
        }
    }
    if ($LASTEXITCODE -ne 0) { throw 'Could not build the Windows executable.' }
    $executable = [IO.Path]::GetFullPath((Join-Path $target "release/$executableName"))
    if ($builtExecutables -notcontains $executable) {
        throw 'Cargo did not report the expected native Windows x64 release executable. Check your Cargo build target.'
    }

    $notices = (Get-Item -LiteralPath 'dist/THIRD-PARTY-NOTICES.txt').FullName
    if ((Get-Sha256 $notices) -ne (Get-Sha256 'THIRD-PARTY-NOTICES.txt')) {
        throw 'The frontend notice asset differs from the reviewed notices.'
    }

    New-Item -ItemType Directory -Force -Path $output | Out-Null
    $zip = Join-Path $output "$appName-$version-windows-x64.zip"
    $temporaryZip = "$zip.$([Guid]::NewGuid().ToString('N')).tmp"
    Add-Type -AssemblyName System.IO.Compression
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    try {
        $archive = [IO.Compression.ZipFile]::Open($temporaryZip, [IO.Compression.ZipArchiveMode]::Create)
        try {
            $files = [ordered]@{
                $executableName = $executable
                'LICENSE' = (Get-Item -LiteralPath 'LICENSE').FullName
                'THIRD-PARTY-NOTICES.txt' = $notices
            }
            foreach ($name in ($sourceFiles.Keys | Sort-Object)) { $files[$name] = $sourceFiles[$name] }
            foreach ($file in $files.GetEnumerator()) {
                [IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive, $file.Value, $file.Key) | Out-Null
            }
        } finally {
            $archive.Dispose()
        }
        Move-Item -LiteralPath $temporaryZip -Destination $zip -Force
        Write-Output $zip
    } finally {
        if (Test-Path -LiteralPath $temporaryZip) { Remove-Item -LiteralPath $temporaryZip }
    }
} finally {
    Pop-Location
}
