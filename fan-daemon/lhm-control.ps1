<#
.SYNOPSIS
    Read and drive LibreHardwareMonitor fan channels from the command line.

.DESCRIPTION
    The Windows counterpart of `gpu_fan_control.py`. It talks to
    LibreHardwareMonitor's HTTP server (Options -> Web Server -> Run) instead of
    writing Super I/O registers itself, so it needs no administrator shell: LHM
    already holds the kernel driver.

    Use -List first to see which `Fan #N` drives which fan, -Probe to find the
    chassis header by ear, and -Set only after that.

.EXAMPLE
    ./lhm-control.ps1 -List

.EXAMPLE
    ./lhm-control.ps1 -Probe -Seconds 5

.EXAMPLE
    ./lhm-control.ps1 -Set 3 -Value 60
    ./lhm-control.ps1 -HandBack
#>
[CmdletBinding()]
param(
    [string]$Base = 'http://127.0.0.1:8085',
    [switch]$List,
    [switch]$Probe,
    [int]$Set = -1,
    [double]$Value = 0,
    [switch]$HandBack,
    [int]$Seconds = 5
)

$ErrorActionPreference = 'Stop'
$base = $Base.TrimEnd('/')

function Invoke-Lhm {
    param([string]$Url, [string]$Method = 'Get')
    Write-Verbose "$Method $Url"
    # http.sys occasionally stalls a request on a reused keep-alive connection,
    # so a retry is worth more here than a longer timeout.
    for ($attempt = 1; $attempt -le 3; $attempt++) {
        try {
            return Invoke-RestMethod -Uri $Url -Method $Method -TimeoutSec 10 -NoProxy `
                -Headers @{ accept = 'application/json' }
        } catch {
            if ($attempt -eq 3) { throw }
            Start-Sleep -Milliseconds 300
        }
    }
}

function Get-Sensors {
    $tree = (Invoke-Lhm "$base/data.json").Children
    $found = [System.Collections.Generic.List[object]]::new()
    $walk = {
        param($node)
        if ($null -eq $node) { return }
        $props = $node.PSObject.Properties.Name
        if ($props -contains 'SensorId' -and $props -contains 'Type') {
            # Only the motherboard's Super I/O channels: an AMD or NVIDIA card in
            # the same tree also exposes Control/Fan sensors under /gpu-*.
            $match = [regex]::Match($node.SensorId, '^/lpc/.*/(control|fan)/(\d+)$')
            if ($match.Success) {
                $found.Add([pscustomobject]@{
                    Kind  = $node.Type
                    Index = [int]$match.Groups[2].Value
                    Name  = $node.Text
                    Id    = $node.SensorId
                    Text  = $node.RawValue
                })
            }
        }
        if ($props -contains 'Children') { foreach ($child in @($node.Children)) { & $walk $child } }
    }
    foreach ($node in @($tree)) { & $walk $node }
    return $found
}

function Get-Percent {
    param([object]$Sensor)
    $url = "$base/Sensor?action=Get&id=$([uri]::EscapeDataString($Sensor.Id))"
    $reply = Invoke-Lhm -Url $url
    return [double]$reply.value
}

function Set-Duty {
    param([object]$Sensor, [string]$RawValue)
    $url = "$base/Sensor?action=Set&id=$([uri]::EscapeDataString($Sensor.Id))&value=$RawValue"
    $reply = Invoke-Lhm -Url $url -Method 'Post'
    if ($reply.result -ne 'ok') { throw "LHM refused $($Sensor.Id): $($reply.message)" }
}

try {
    $sensors = Get-Sensors
} catch {
    Write-Error "cannot reach LibreHardwareMonitor at $base — start it, then Options -> Web Server -> Run. ($($_.Exception.Message))"
    exit 1
}

$controls = @($sensors | Where-Object Kind -eq 'Control' | Sort-Object Index)
$fans = @($sensors | Where-Object Kind -eq 'Fan')

if ($controls.Count -eq 0) {
    Write-Error 'LHM answered, but it exposes no Super I/O fan control. Check that it runs elevated and recognises the motherboard.'
    exit 1
}

function Get-Tach {
    param([int]$Index)
    $fan = $fans | Where-Object Index -eq $Index | Select-Object -First 1
    if ($fan) { return Get-Percent $fan }
    return $null
}

if ($Probe) {
    Write-Host "Ramping each channel to 100% for $Seconds s and comparing tachometer readings." -ForegroundColor Yellow
    Write-Host 'Listen for the fan that changes; that channel is the one to configure.' -ForegroundColor Yellow
    foreach ($control in $controls) {
        $before = Get-Tach $control.Index
        Set-Duty -Sensor $control -RawValue '100'
        Start-Sleep -Seconds $Seconds
        $after = Get-Tach $control.Index
        Set-Duty -Sensor $control -RawValue 'null'
        $delta = if ($null -ne $before -and $null -ne $after) { [math]::Round($after - $before) } else { '?' }
        Write-Host ("  {0}: {1} -> {2} RPM (delta {3})" -f $control.Name, $before, $after, $delta)
    }
    Write-Host 'All channels handed back to the firmware.' -ForegroundColor Green
    exit 0
}

if ($Set -ge 0) {
    $control = $controls | Where-Object Index -eq $Set
    if (-not $control) { Write-Error "no channel indexed $Set; see -List"; exit 1 }
    $raw = ([math]::Round($Value, 1)).ToString([System.Globalization.CultureInfo]::InvariantCulture)
    Set-Duty -Sensor $control -RawValue $raw
    Write-Host ("{0} set to {1}% (manual until -HandBack or LHM exits)" -f $control.Name, $raw) -ForegroundColor Green
    exit 0
}

if ($HandBack) {
    foreach ($control in $controls) { Set-Duty -Sensor $control -RawValue 'null' }
    Write-Host 'Every channel handed back to the firmware.' -ForegroundColor Green
    exit 0
}

Write-Host "LibreHardwareMonitor at $base" -ForegroundColor Cyan
foreach ($control in $controls) {
    $rpm = Get-Tach $control.Index
    $duty = Get-Percent $control
    Write-Host ("  {0,-8} {1,6:N0} RPM  {2,5:N1}%   {3}" -f $control.Name, $rpm, $duty, $control.Id)
}
Write-Host ''
Write-Host 'LHM cannot report the chip mode, so a channel driven from the panel stays manual until' -ForegroundColor DarkGray
Write-Host 'the panel default button, -HandBack, or LHM exits.' -ForegroundColor DarkGray
