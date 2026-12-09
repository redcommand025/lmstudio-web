// The two faces of the "Press this to stop everything" button (see panic.js).
// PS_SCRIPT: a tiny PowerShell WinForms window (ASCII only, no dependencies). The helper writes it to panic.ps1 and starts it hidden
//            with the port and the per-start token in the environment. It closes by itself when the helper is gone.
// PAGE_HTML: the same thing as a page for http://127.0.0.1:<port>/panic#t=<token> (fallback / non-Windows). The token rides in the
//            URL fragment, so it is never sent to any server and never appears in a log.

export const PS_SCRIPT = String.raw`# LM Studio Web helper: stop-everything window. Started by the helper; closing it does not stop the helper.
$logFile = $env:LMW_PANIC_LOG
try {
function Write-LmwLog($m) { if ($logFile) { try { Add-Content -LiteralPath $logFile -Value ((Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + ' ' + $m) -Encoding UTF8 } catch {} } }
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()
# Hide our own console (the helper no longer passes Node's windowsHide, which also hid this window).
try {
  Add-Type -Namespace Lmw -Name Con -ErrorAction Stop -MemberDefinition @"
[DllImport("kernel32.dll")] public static extern System.IntPtr GetConsoleWindow();
[DllImport("user32.dll")] public static extern bool ShowWindow(System.IntPtr h, int c);
"@
  [void][Lmw.Con]::ShowWindow([Lmw.Con]::GetConsoleWindow(), 0)
} catch {}
$ErrorActionPreference = 'Continue'
function Say-Hello { try { Invoke-RestMethod -Uri ($base + '/panic/hello') -Method Post -Headers $hdr -TimeoutSec 3 | Out-Null } catch { Write-LmwLog ('check-in failed: ' + $_.Exception.Message) } }
$base = 'http://127.0.0.1:' + $env:LMW_PANIC_PORT
$hdr = @{ 'X-Panic-Token' = $env:LMW_PANIC_TOKEN }
$nl = [Environment]::NewLine
$label = 'Press this to stop everything'

$form = New-Object System.Windows.Forms.Form
$form.Text = 'LM Studio Web - stop everything'
$form.ClientSize = New-Object System.Drawing.Size(360, 330)
$form.FormBorderStyle = 'FixedSingle'
$form.MaximizeBox = $false
$form.MinimizeBox = $true
$form.TopMost = $true
$form.StartPosition = 'Manual'
$form.WindowState = 'Normal'
$form.ShowInTaskbar = $true
$wa = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
$x = [Math]::Max($wa.Left, $wa.Right - 380)
$y = [Math]::Max($wa.Top, $wa.Bottom - 370)
$form.Location = New-Object System.Drawing.Point($x, $y)

$list = New-Object System.Windows.Forms.TextBox
$list.Multiline = $true
$list.ReadOnly = $true
$list.ScrollBars = 'Vertical'
$list.Dock = 'Fill'
$list.BackColor = [System.Drawing.Color]::FromArgb(24, 24, 28)
$list.ForeColor = [System.Drawing.Color]::FromArgb(225, 225, 230)
$list.BorderStyle = 'None'
$list.Font = New-Object System.Drawing.Font('Consolas', 9)
$list.Text = 'Pressing the button unloads every model, cancels image jobs, locks the vault, closes LM Studio, ComfyUI and SillyTavern, turns Tailscale off and closes the helper.'

$status = New-Object System.Windows.Forms.Label
$status.Dock = 'Bottom'
$status.Height = 26
$status.TextAlign = 'MiddleLeft'
$status.Padding = New-Object System.Windows.Forms.Padding(8, 0, 0, 0)
$status.ForeColor = [System.Drawing.Color]::FromArgb(60, 60, 60)
$status.Text = 'Helper is running.'

$btn = New-Object System.Windows.Forms.Button
$btn.Dock = 'Top'
$btn.Height = 130
$btn.Text = $label
$btn.Font = New-Object System.Drawing.Font('Segoe UI', 17, [System.Drawing.FontStyle]::Bold)
$btn.FlatStyle = 'Flat'
$btn.FlatAppearance.BorderSize = 0
$btn.BackColor = [System.Drawing.Color]::FromArgb(200, 30, 30)
$btn.ForeColor = [System.Drawing.Color]::White
$btn.Cursor = [System.Windows.Forms.Cursors]::Hand
$form.Controls.Add($list)
$form.Controls.Add($status)
$form.Controls.Add($btn)

$script:fails = 0
$script:doneTicks = 0
$script:lastText = ''

function Render($s) {
  $lines = @()
  foreach ($st in $s.steps) {
    $mark = switch ($st.state) { 'ok' { '[ok]' } 'failed' { '[x] ' } 'skipped' { '[-] ' } 'running' { '[..]' } default { '[  ]' } }
    $lines += ($mark + ' ' + $st.label)
    if ($st.note -and $st.state -ne 'pending' -and $st.state -ne 'running') { $lines += ('       ' + $st.note) }
  }
  $t = [string]::Join($nl, $lines)
  if ($t -ne $script:lastText) { $script:lastText = $t; $list.Text = $t; $list.SelectionStart = $list.Text.Length; $list.ScrollToCaret() }
}

$btn.Add_Click({
  $btn.Enabled = $false
  $btn.Text = 'Stopping...'
  $status.Text = 'Stopping everything...'
  try { Invoke-RestMethod -Uri ($base + '/panic/stop') -Method Post -Headers $hdr -TimeoutSec 5 | Out-Null }
  catch { $status.Text = 'Could not reach the helper. Try again.'; $btn.Enabled = $true; $btn.Text = $label }
})

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 600
$timer.Add_Tick({
  try {
    $s = Invoke-RestMethod -Uri ($base + '/panic/status') -Headers $hdr -TimeoutSec 2
    $script:fails = 0
    if ($s.state -ne 'idle') {
      Render $s
      if ($btn.Enabled) { $btn.Enabled = $false; $btn.Text = 'Stopping...' }
      if ($s.state -eq 'done') { $status.Text = 'Done. Closing...'; $script:doneTicks++; if ($script:doneTicks -ge 8) { $form.Close() } }
      else { $status.Text = 'Stopping everything...' }
    }
  } catch {
    $script:fails++
    if ($script:fails -ge 4) { $form.Close() }
  }
})
$form.Add_Shown({
  $form.WindowState = 'Normal'
  $form.Show()
  $form.Activate()
  $form.BringToFront()
  $form.TopMost = $false
  $form.TopMost = $true
  Say-Hello
  $timer.Start()
})
$form.Add_FormClosed({ $timer.Stop() })
[System.Windows.Forms.Application]::Run($form)
Write-LmwLog 'window closed'
} catch {
  Write-LmwLog ('ERROR: ' + ($_ | Out-String).Trim() + ' (line ' + $_.InvocationInfo.ScriptLineNumber + ')')
  exit 1
}
`;

export const PAGE_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Stop everything</title>
<style>
body{margin:0;font:14px system-ui,sans-serif;background:#16161a;color:#e6e6ea;display:flex;flex-direction:column;min-height:100vh}
button{margin:12px;padding:0;height:140px;border:0;border-radius:14px;background:#c81e1e;color:#fff;font:700 24px system-ui,sans-serif;cursor:pointer}
button:hover{background:#dc2626}button:disabled{background:#6b2a2a;cursor:default}
#log{flex:1;margin:0 12px;padding:10px;background:#101014;border-radius:10px;white-space:pre-wrap;font:12px ui-monospace,Consolas,monospace;overflow:auto}
#st{padding:10px 14px;color:#9a9aa3}
</style></head><body>
<button id="b">Press this to stop everything</button>
<div id="log">Pressing the button unloads every model, cancels image jobs, locks the vault, closes LM Studio, ComfyUI and SillyTavern, turns Tailscale off and closes the helper.</div>
<div id="st">Helper is running.</div>
<script>
var tok=(location.hash.match(/t=([\\w-]+)/)||[])[1]||"";try{history.replaceState(null,"",location.pathname)}catch(e){}
var b=document.getElementById("b"),lg=document.getElementById("log"),st=document.getElementById("st"),fails=0,done=0;
var H={"X-Panic-Token":tok},M={ok:"[ok]",failed:"[x] ",skipped:"[-] ",running:"[..]",pending:"[  ]"};
function render(s){var o=[];s.steps.forEach(function(x){o.push((M[x.state]||"[  ]")+" "+x.label);if(x.note&&x.state!=="pending"&&x.state!=="running")o.push("       "+x.note)});lg.textContent=o.join("\\n")}
b.onclick=function(){b.disabled=true;b.textContent="Stopping...";st.textContent="Stopping everything...";
fetch("/panic/stop",{method:"POST",headers:H}).then(function(r){if(!r.ok)throw 0}).catch(function(){st.textContent="Could not reach the helper. Try again.";b.disabled=false;b.textContent="Press this to stop everything"})};
setInterval(function(){fetch("/panic/status",{headers:H,cache:"no-store"}).then(function(r){if(!r.ok)throw 0;return r.json()}).then(function(s){fails=0;
if(s.state!=="idle"){render(s);b.disabled=true;b.textContent="Stopping...";st.textContent=s.state==="done"?"Done. You can close this tab.":"Stopping everything...";if(s.state==="done"){done++;if(done>8){try{window.close()}catch(e){}}}}})
.catch(function(){fails++;if(fails>=4){st.textContent="The helper is not running.";b.disabled=true}})},600);
</script></body></html>`;
