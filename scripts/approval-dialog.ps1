$ErrorActionPreference = 'Stop'

# Decode Base64-encoded UTF-8 JSON prompt payload from GEMINI_MCP_PROMPT_B64
$b64 = $env:GEMINI_MCP_PROMPT_B64
if ([string]::IsNullOrWhiteSpace($b64)) {
    Write-Output '{"decision":"error","reason":"missing_payload"}'
    exit 1
}

$jsonText = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($b64))
$payload = $jsonText | ConvertFrom-Json

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public static class GeminiMcpWin32 {
    [DllImport("user32.dll")]
    public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

    [DllImport("user32.dll")]
    public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

    [DllImport("user32.dll")]
    public static extern bool SetForegroundWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern bool BringWindowToTop(IntPtr hWnd);
}
"@
[System.Windows.Forms.Application]::EnableVisualStyles()

function Get-CountdownLabel {
    param([int]$Remaining, [int]$Limit)
    # Localized template arrives from the payload ({remaining}/{limit} tokens); zh-CN default keeps old behaviour.
    $format = if ($payload.countdownFormat) { [string]$payload.countdownFormat } else { '审批等待剩余 {remaining} 秒（上限 {limit} 秒），超时自动拒绝且不留授权' }
    return $format.Replace('{remaining}', [string]$Remaining).Replace('{limit}', [string]$Limit)
}

$timeoutSec = if ($payload.timeoutSeconds -and [int]$payload.timeoutSeconds -gt 0) {
    [int]$payload.timeoutSeconds
} else {
    15
}
$buttons = @()
if ($payload.buttons) {
    $buttons = @($payload.buttons)
}
if ($buttons.Count -eq 0) {
    $denyLabel = if ($payload.denyButtonFallback) { [string]$payload.denyButtonFallback } else { '拒绝' }
    $buttons = @(@{ id = 'deny'; label = $denyLabel; tone = 'neutral' })
}

$script:decision = 'timeout'
$script:remaining = $timeoutSec

$workArea = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
$formHeight = [Math]::Min(680, $workArea.Height - 30)

$form = New-Object System.Windows.Forms.Form
$form.Text = if ($payload.title) { [string]$payload.title } elseif ($payload.windowTitleFallback) { [string]$payload.windowTitleFallback } else { 'Gemini Web MCP 权限请求' }
$form.Size = New-Object System.Drawing.Size(640, $formHeight)
$form.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::FixedDialog
$form.MaximizeBox = $false
$form.MinimizeBox = $false
$form.ShowInTaskbar = $true
$form.WindowState = [System.Windows.Forms.FormWindowState]::Normal
$form.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen
$form.TopMost = $true
$form.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 9)
$form.BackColor = [System.Drawing.Color]::White

$layout = New-Object System.Windows.Forms.TableLayoutPanel
$layout.Dock = [System.Windows.Forms.DockStyle]::Fill
$layout.Padding = New-Object System.Windows.Forms.Padding(16, 12, 16, 12)
$layout.ColumnCount = 1
$layout.RowCount = 5
[void]$layout.RowStyles.Add((New-Object System.Windows.Forms.RowStyle([System.Windows.Forms.SizeType]::AutoSize)))
[void]$layout.RowStyles.Add((New-Object System.Windows.Forms.RowStyle([System.Windows.Forms.SizeType]::AutoSize)))
[void]$layout.RowStyles.Add((New-Object System.Windows.Forms.RowStyle([System.Windows.Forms.SizeType]::Percent, 100)))
[void]$layout.RowStyles.Add((New-Object System.Windows.Forms.RowStyle([System.Windows.Forms.SizeType]::AutoSize)))
[void]$layout.RowStyles.Add((New-Object System.Windows.Forms.RowStyle([System.Windows.Forms.SizeType]::AutoSize)))
$form.Controls.Add($layout)

$lblAction = New-Object System.Windows.Forms.Label
$lblAction.AutoSize = $true
$lblAction.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 10.5, [System.Drawing.FontStyle]::Bold)
$lblAction.Margin = New-Object System.Windows.Forms.Padding(0, 0, 0, 8)
$lblAction.Text = [string]$payload.actionLabel
$layout.Controls.Add($lblAction, 0, 0)

$txtPath = New-Object System.Windows.Forms.TextBox
$txtPath.Dock = [System.Windows.Forms.DockStyle]::Top
$txtPath.ReadOnly = $true
$txtPath.BackColor = [System.Drawing.Color]::FromArgb(245, 246, 248)
$txtPath.Font = New-Object System.Drawing.Font('Consolas', 9.5)
$txtPath.Text = [string]$payload.targetPath
$txtPath.Margin = New-Object System.Windows.Forms.Padding(0, 0, 0, 8)
$layout.Controls.Add($txtPath, 0, 1)

$txtDetail = New-Object System.Windows.Forms.TextBox
$txtDetail.Dock = [System.Windows.Forms.DockStyle]::Fill
$txtDetail.Multiline = $true
$txtDetail.ReadOnly = $true
$txtDetail.ScrollBars = [System.Windows.Forms.ScrollBars]::Vertical
$txtDetail.TabStop = $false
$txtDetail.BackColor = [System.Drawing.Color]::FromArgb(250, 251, 252)
$txtDetail.ForeColor = [System.Drawing.Color]::FromArgb(45, 50, 58)
$txtDetail.Text = [string]$payload.detail
$txtDetail.Margin = New-Object System.Windows.Forms.Padding(0, 0, 0, 8)
$layout.Controls.Add($txtDetail, 0, 2)

$lblTimer = New-Object System.Windows.Forms.Label
$lblTimer.AutoSize = $true
$lblTimer.ForeColor = [System.Drawing.Color]::FromArgb(180, 83, 9)
$lblTimer.Margin = New-Object System.Windows.Forms.Padding(0, 0, 0, 8)
$lblTimer.Text = Get-CountdownLabel -Remaining $script:remaining -Limit $timeoutSec
$layout.Controls.Add($lblTimer, 0, 3)

$panelButtons = New-Object System.Windows.Forms.FlowLayoutPanel
$panelButtons.Dock = [System.Windows.Forms.DockStyle]::Top
$panelButtons.AutoSize = $true
$panelButtons.FlowDirection = [System.Windows.Forms.FlowDirection]::LeftToRight
$panelButtons.WrapContents = $true
$panelButtons.Margin = New-Object System.Windows.Forms.Padding(0)
$layout.Controls.Add($panelButtons, 0, 4)

foreach ($item in $buttons) {
    $btn = New-Object System.Windows.Forms.Button
    $btn.Text = [string]$item.label
    $btn.Tag = [string]$item.id
    $btn.AutoSize = $true
    $btn.MinimumSize = New-Object System.Drawing.Size(110, 36)
    $btn.Padding = New-Object System.Windows.Forms.Padding(8, 0, 8, 0)
    $btn.Margin = New-Object System.Windows.Forms.Padding(0, 0, 8, 6)
    $btn.FlatStyle = [System.Windows.Forms.FlatStyle]::Flat
    $tone = if ($item.tone) { [string]$item.tone } else { 'neutral' }
    if ($item.id -eq 'deny') {
        $btn.BackColor = [System.Drawing.Color]::White
        $btn.ForeColor = [System.Drawing.Color]::FromArgb(40, 44, 52)
        $form.CancelButton = $btn
    } elseif ($tone -eq 'primary') {
        $btn.BackColor = [System.Drawing.Color]::FromArgb(26, 115, 232)
        $btn.ForeColor = [System.Drawing.Color]::White
    } elseif ($tone -eq 'amber') {
        $btn.BackColor = [System.Drawing.Color]::FromArgb(217, 119, 6)
        $btn.ForeColor = [System.Drawing.Color]::White
    }
    $btn.Add_Click({
        $script:decision = [string]$this.Tag
        $form.Close()
    })
    $panelButtons.Controls.Add($btn)
}

# Close manually with window X counts as deny
$form.Add_FormClosing({
    param($sender, $e)
    if ($script:decision -eq 'timeout' -and $script:remaining -gt 0 -and $e.CloseReason -eq [System.Windows.Forms.CloseReason]::UserClosing) {
        $script:decision = 'deny'
    }
})

# Explicitly reveal and promote the form above browser windows even under hidden STARTUPINFO
$revealForm = {
    if ($form.Handle -ne [IntPtr]::Zero) {
        [void][GeminiMcpWin32]::ShowWindow($form.Handle, 5)
        [void][GeminiMcpWin32]::ShowWindow($form.Handle, 9)
        [void][GeminiMcpWin32]::SetWindowPos($form.Handle, [IntPtr](-1), 0, 0, 0, 0, 0x0043)
        [void][GeminiMcpWin32]::BringWindowToTop($form.Handle)
        [void][GeminiMcpWin32]::SetForegroundWindow($form.Handle)
    }
    $form.Activate()
}

$revealTimer = New-Object System.Windows.Forms.Timer
$revealTimer.Interval = 120
$revealTimer.Add_Tick({
    $revealTimer.Stop()
    & $revealForm
    [System.Media.SystemSounds]::Exclamation.Play()
})

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 1000
$timer.Add_Tick({
    $script:remaining--
    if ($script:remaining -le 0) {
        $timer.Stop()
        $script:decision = 'timeout'
        $form.Close()
    } else {
        $lblTimer.Text = Get-CountdownLabel -Remaining $script:remaining -Limit $timeoutSec
    }
})

$form.Add_Load({
    & $revealForm
    $revealTimer.Start()
})

$form.Add_Shown({
    & $revealForm
    $timer.Start()
})

[void]$form.ShowDialog()
$revealTimer.Stop()
$revealTimer.Dispose()
$timer.Stop()
$timer.Dispose()
$form.Dispose()

$result = @{ decision = $script:decision } | ConvertTo-Json -Compress
Write-Output $result
