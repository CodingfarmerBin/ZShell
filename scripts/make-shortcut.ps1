# Create ZShell.lnk pointing directly at ZShell.exe (no script middleman)
$ws = New-Object -ComObject WScript.Shell
$lnk = $ws.CreateShortcut('D:\Project\ZShell\ZShell.lnk')
$lnk.TargetPath = 'D:\Project\ZShell\node_modules\electron\dist\ZShell.exe'
$lnk.Arguments = '.'
$lnk.WorkingDirectory = 'D:\Project\ZShell'
$lnk.Description = 'ZShell SSH Client'
$lnk.IconLocation = 'D:\Project\ZShell\node_modules\electron\dist\ZShell.exe,0'
$lnk.Save()
Write-Output 'shortcut created'
