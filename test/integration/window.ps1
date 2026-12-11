# Window helper for the integration questions suite (T46).
# Acts ONLY on the test VS Code window (Code.exe under .vscode-test), never on
# the user's own VS Code. Brings it to the front, checks that it really is the
# foreground window, then takes a screenshot of it or types keys into it.
# Keys are never sent unless the test window is in front.
# Output: OK | NOWINDOW | NOTFOREGROUND. Exit 0 only on OK.
param(
    [Parameter(Mandatory = $true)][ValidateSet('screenshot', 'keys', 'pasteimage')][string]$Action,
    [string]$Out,
    [string]$Keys
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class TestWin {
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
}
'@
# Real pixel coordinates (otherwise a scaled display crops the capture).
[void][TestWin]::SetProcessDPIAware()

$proc = Get-Process -Name Code -ErrorAction SilentlyContinue |
    Where-Object { $_.Path -like '*\.vscode-test\*' -and $_.MainWindowHandle -ne [IntPtr]::Zero } |
    Select-Object -First 1
if (-not $proc) { Write-Output 'NOWINDOW'; exit 2 }
$hwnd = $proc.MainWindowHandle

[void][TestWin]::ShowWindow($hwnd, 9) # SW_RESTORE
# A tap of a non-printing key lets this process move the foreground window.
[TestWin]::keybd_event(0x87, 0, 0, [UIntPtr]::Zero) # F24 down
[TestWin]::keybd_event(0x87, 0, 2, [UIntPtr]::Zero) # F24 up
[void][TestWin]::SetForegroundWindow($hwnd)
Start-Sleep -Milliseconds 500
if ([TestWin]::GetForegroundWindow() -ne $hwnd) { Write-Output 'NOTFOREGROUND'; exit 3 }

if ($Action -eq 'screenshot') {
    $r = New-Object TestWin+RECT
    [void][TestWin]::GetWindowRect($hwnd, [ref]$r)
    $w = $r.Right - $r.Left
    $h = $r.Bottom - $r.Top
    $bmp = New-Object System.Drawing.Bitmap $w, $h
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.CopyFromScreen($r.Left, $r.Top, 0, 0, $bmp.Size)
    $bmp.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
    $g.Dispose(); $bmp.Dispose()
    Write-Output 'OK'
    exit 0
}

# Check again right before typing: never type into another window.
if ([TestWin]::GetForegroundWindow() -ne $hwnd) { Write-Output 'NOTFOREGROUND'; exit 3 }
if ($Action -eq 'pasteimage') {
    # T51: real Ctrl+V of an image (green left half, orange right half).
    # The clipboard belongs to the user: text, image or files are put back.
    $oldFiles = $null; $oldImage = $null; $oldText = $null
    if ([System.Windows.Forms.Clipboard]::ContainsFileDropList()) { $oldFiles = [System.Windows.Forms.Clipboard]::GetFileDropList() }
    elseif ([System.Windows.Forms.Clipboard]::ContainsText()) { $oldText = [System.Windows.Forms.Clipboard]::GetText() }
    elseif ([System.Windows.Forms.Clipboard]::ContainsImage()) { $oldImage = [System.Windows.Forms.Clipboard]::GetImage() }
    $bmp = New-Object System.Drawing.Bitmap 240, 120
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.Clear([System.Drawing.Color]::DarkOrange)
    $g.FillRectangle([System.Drawing.Brushes]::Green, 0, 0, 120, 120)
    $g.Dispose()
    try {
        [System.Windows.Forms.Clipboard]::SetImage($bmp)
        [System.Windows.Forms.SendKeys]::SendWait('^v')
        Start-Sleep -Milliseconds 1500
    } finally {
        if ($oldFiles) { [System.Windows.Forms.Clipboard]::SetFileDropList($oldFiles) }
        elseif ($oldText) { [System.Windows.Forms.Clipboard]::SetText($oldText) }
        elseif ($oldImage) { [System.Windows.Forms.Clipboard]::SetImage($oldImage) }
        else { [System.Windows.Forms.Clipboard]::Clear() }
        $bmp.Dispose()
    }
    Write-Output 'OK'
    exit 0
}
[System.Windows.Forms.SendKeys]::SendWait($Keys)
Write-Output 'OK'
exit 0
