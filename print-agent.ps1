# Savita Jan Seva Kendra - Print Agent (Windows)
# Queue poll karke pending document download karta hai aur default printer par print bhejta hai.
# Suraksha: sirf apni site (savita-qr-print.vercel.app) se download, print ke baad local file delete, log file.
$ErrorActionPreference = 'Continue'
$SiteUrl = 'https://savita-qr-print.vercel.app'
$AllowedHost = 'savita-qr-print.vercel.app'
$AppDir = Join-Path $env:APPDATA 'SavitaPrintAgent'
$ConfigPath = Join-Path $AppDir 'config.json'
$LogPath = Join-Path $AppDir 'agent.log'
$TempDir = Join-Path $AppDir 'temp'
New-Item -ItemType Directory -Force -Path $AppDir, $TempDir | Out-Null

function Write-Log($msg) {
    $line = "[{0}] {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $msg
    Write-Host $line
    Add-Content -Path $LogPath -Value $line -Encoding UTF8
}

# --- Agent key: pehli baar poochho, phir config me rakho (admin password kabhi nahi) ---
$config = $null
if (Test-Path $ConfigPath) { try { $config = Get-Content $ConfigPath -Raw | ConvertFrom-Json } catch {} }
if (-not $config -or -not $config.agent_key) {
    Write-Host 'Savita Print Agent - pehli baar setup'
    Write-Host 'Dashboard (https://savita-qr-print.vercel.app/#admin) se Agent Key banakar yahan paste karein.'
    $key = Read-Host 'Agent Key'
    if (-not $key) { Write-Host 'Key nahi mili, band ho raha hai.'; exit 1 }
    $config = [pscustomobject]@{ agent_key = $key.Trim(); site_url = $SiteUrl }
    $config | ConvertTo-Json | Set-Content -Path $ConfigPath -Encoding UTF8
    Write-Log 'Agent key save ho gayi.'
}
if ($config.site_url) {
    $uri = [Uri]$config.site_url
    if ($uri.Scheme -ne 'https' -or $uri.Host -ne $AllowedHost) {
        Write-Log "Site URL surakshit nahi hai ($($config.site_url)), band ho raha hai."
        exit 1
    }
    $SiteUrl = $config.site_url.TrimEnd('/')
}

function Invoke-Api($body) {
    $body.agent_key = $config.agent_key
    $json = $body | ConvertTo-Json -Compress
    return Invoke-RestMethod -Uri "$SiteUrl/api" -Method Post -ContentType 'application/json' -Body $json -TimeoutSec 60
}

function Find-Sumatra {
    $candidates = @(
        (Join-Path $PSScriptRoot 'SumatraPDF.exe'),
        (Join-Path $env:ProgramFiles 'SumatraPDF\SumatraPDF.exe'),
        (Join-Path ${env:ProgramFiles(x86)} 'SumatraPDF\SumatraPDF.exe'),
        (Join-Path $env:LOCALAPPDATA 'SumatraPDF\SumatraPDF.exe')
    )
    foreach ($c in $candidates) { if ($c -and (Test-Path $c)) { return $c } }
    return $null
}

function Print-File($path, $mime, $copies) {
    $sumatra = Find-Sumatra
    for ($i = 1; $i -le [Math]::Max(1, $copies); $i++) {
        if ($mime -eq 'application/pdf' -and $sumatra) {
            # Sabse bharosemand tarika: SumatraPDF chup-chaap default printer par bhejta hai
            $p = Start-Process -FilePath $sumatra -ArgumentList @('-print-to-default', '-silent', "`"$path`"") -Wait -PassThru -WindowStyle Hidden
            if ($p.ExitCode -ne 0) { throw "SumatraPDF print fail (code $($p.ExitCode))" }
        } elseif ($mime -like 'image/*') {
            $p = Start-Process -FilePath 'mspaint.exe' -ArgumentList @('/pt', "`"$path`"") -Wait -PassThru -WindowStyle Hidden
            if ($p.ExitCode -ne 0) { throw "Photo print fail (code $($p.ExitCode))" }
        } else {
            # PDF reader ka Print verb; kuch reader me dialog khul sakta hai.
            # Behtar: SumatraPDF (muft) isi folder me rakh dein, guide dekhein.
            Start-Process -FilePath $path -Verb Print -Wait
        }
        Start-Sleep -Seconds 2
    }
}

Write-Log "Print Agent chalu hai. Site: $SiteUrl | Band karne ke liye ye window band karein."
while ($true) {
    try {
        $res = Invoke-Api @{ action = 'agent_pending' }
        foreach ($job in @($res.jobs)) {
            if (-not $job.print_allowed) {
                Write-Log "Token $($job.token): payment verification baaki hai, print ruka hai."
                continue
            }
            Write-Log "Token $($job.token): download ho raha hai ($($job.file_name), $($job.copies) copy, $($job.color))..."
            $dl = Invoke-Api @{ action = 'agent_download'; id = $job.id }
            $ext = [IO.Path]::GetExtension($dl.job.file_name)
            if (-not $ext) { $ext = if ($dl.job.mime -eq 'application/pdf') { '.pdf' } else { '.jpg' } }
            $tmp = Join-Path $TempDir ("job-$($job.id)$ext")
            [IO.File]::WriteAllBytes($tmp, [Convert]::FromBase64String($dl.data_base64))
            try {
                Print-File $tmp $dl.job.mime $dl.job.copies
                Invoke-Api @{ action = 'agent_done'; id = $job.id } | Out-Null
                Write-Log "Token $($job.token): print bhej diya gaya."
            } catch {
                $err = $_.Exception.Message
                Write-Log "Token $($job.token): print fail - $err"
                try { Invoke-Api @{ action = 'agent_fail'; id = $job.id; error = $err } | Out-Null } catch {}
                Start-Sleep -Seconds 30
            } finally {
                if (Test-Path $tmp) { Remove-Item $tmp -Force -ErrorAction SilentlyContinue }
            }
        }
    } catch {
        Write-Log "Server se sampark nahi ho paya: $($_.Exception.Message). 30 second baad dobara koshish."
        Start-Sleep -Seconds 30
    }
    Start-Sleep -Seconds 10
}
