$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$root = [System.Windows.Automation.AutomationElement]::RootElement
$here = (Get-Location).Path
while (!(Test-Path 'aba-finished.marker')) {
  try {
    $dirs = @(Get-ChildItem -LiteralPath $env:RUNNER_TEMP -Directory -Filter 'open-science-installer-smoke-updater-*')
    $procs = @(Get-CimInstance Win32_Process)
    $mine = @($procs | Where-Object { $_.ExecutablePath -and ($_.ExecutablePath -like "$here\previous\*" -or $_.ExecutablePath -like "$here\current\*" -or $_.ExecutablePath -like "$env:RUNNER_TEMP\open-science-installer-smoke-updater-*") })
    $ids = @($mine.ProcessId)
    for ($i=0; $i -lt 4; $i++) {
      $children = @($procs | Where-Object { $_.ParentProcessId -in $ids -and $_.ProcessId -notin $ids })
      if (!$children.Count) { break }
      $mine += $children
      $ids += @($children.ProcessId)
    }
    $processes = @($mine | ForEach-Object {
      [ordered]@{ name=$_.Name; id=$_.ProcessId; parent=$_.ParentProcessId; cliInstall=($_.CommandLine -match '--install-cli'); readBytes=$_.ReadTransferCount; writeBytes=$_.WriteTransferCount; cpuTime=([long]$_.KernelModeTime + [long]$_.UserModeTime) }
    })
    $windows = @()
    foreach ($window in $root.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)) {
      if ($window.Current.ProcessId -notin $ids) { continue }
      $texts = @()
      if ($window.Current.ClassName -eq '#32770') {
        $condition = [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::ControlTypeProperty,[System.Windows.Automation.ControlType]::Text)
        $texts = @($window.FindAll([System.Windows.Automation.TreeScope]::Descendants, $condition) | ForEach-Object { $_.Current.Name } | Select-Object -First 12)
      }
      $windows += @{pid=$window.Current.ProcessId;title=$window.Current.Name;class=$window.Current.ClassName;text=$texts}
    }
    $files = foreach ($dir in $dirs) {
      $app = Join-Path $dir.FullName 'app'
      if (Test-Path $app) {
        $list = @(Get-ChildItem -LiteralPath $app -File -Recurse -ErrorAction SilentlyContinue)
        @{name=$dir.Name;count=$list.Count;bytes=($list|Measure-Object -Property Length -Sum).Sum}
      }
    }
    @{time=[DateTimeOffset]::UtcNow;processes=$processes;windows=$windows;files=@($files)} | ConvertTo-Json -Compress -Depth 6 | Add-Content aba-install-observer.jsonl
  } catch {
    @{time=[DateTimeOffset]::UtcNow;observerError=$_.Exception.Message} | ConvertTo-Json -Compress | Add-Content aba-install-observer.jsonl
  }
  Start-Sleep -Seconds 20
}
