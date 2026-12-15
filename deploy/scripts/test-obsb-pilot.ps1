# Only operate on the already-open synthetic Windows vault. Never launch Obsidian.
[CmdletBinding()]
param([switch]$Reload)
$ErrorActionPreference = 'Stop'
$cli = Join-Path $env:LOCALAPPDATA 'Programs\Obsidian\Obsidian.com'
if (-not (Test-Path -LiteralPath $cli -PathType Leaf)) { throw 'Obsidian CLI not installed' }
function Get-ObsbPilotStatus {
    if (-not (Get-Process -Name Obsidian -ErrorAction SilentlyContinue |
            Where-Object { $_.MainWindowTitle -match ' - OBSB-Pilot - Obsidian' })) {
        throw 'OBSB-Pilot is not open. No action taken.'
    }
    $script = @'
(async()=>{
  if (app.vault.getName()!=='OBSB-Pilot' || app.vault.adapter.getBasePath().replaceAll('\\','/').toLowerCase()!=='d:/obsb-pilot') throw Error('Wrong vault');
  const p=app.plugins.plugins['obsb-chat'];
  const hash=app.loadLocalStorage('obsb-core-installed-v1');
  const busy=app.workspace.getLeavesOfType('obsb-chat').some(l=>!!(l.view.submitting||l.view.active||l.view.input?.value));
  const core=/^[a-f0-9]{64}$/.test(hash)?JSON.parse(require('fs').readFileSync(require('path').join(process.env.LOCALAPPDATA,'OBSB','packages',hash,'manifest.json'),'utf8')):{};
  const online=!!(await p.account.me().catch(()=>null))?.id;
  const checking=online && (!p.account.syncStatus || p.updateStatus?.includes('正在核对'));
  const routing=app.fileManager.getNewFileParent('').path==='InBox' && (await app.fileManager.getAvailablePathForAttachment('OBSB-path-probe.txt','')).startsWith('Assets/');
  return JSON.stringify({pilot:true,busy,online,checking,routing,manager:p.manifest.version,core:core.version,skills:Object.keys(core.sha256??{}).filter(n=>n.endsWith('/SKILL.md')).length,plugins:['obsb-tasks','obsidian-enhancing-mindmap','obsidian-livesync'].map(id=>({id,version:app.plugins.plugins[id]?.manifest.version}))});
})()
'@
    $code = $script -replace '\r?\n',' '
    $out = (& $cli vault=OBSB-Pilot eval "code=$code" | Out-String).Trim()
    if ($out -notmatch '^=> (\{.*\})$') { throw 'Unexpected CLI reply. No further action.' }
    $status = $Matches[1] | ConvertFrom-Json
    if ($status.pilot -ne $true) { throw 'Wrong vault' }
    return $status
}
$status = Get-ObsbPilotStatus
if ($Reload) {
    if ($status.busy) { throw 'Test chat has an active task or draft.' }
    $reply = (& $cli vault=OBSB-Pilot plugin:reload id=obsb-chat | Out-String).Trim()
    if ($reply -notmatch 'Reloaded: obsb-chat') { throw 'Reload failed' }
    $until = (Get-Date).AddSeconds(45)
    do {
        Start-Sleep -Seconds 2
        $status = Get-ObsbPilotStatus
    } while ($status.checking -and (Get-Date) -lt $until)
}
$status | ConvertTo-Json -Depth 4
