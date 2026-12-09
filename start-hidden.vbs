' 后台静默启动（无窗口）
Option Explicit
Dim fso, sh, dir, nodeExe
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh  = CreateObject("WScript.Shell")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
nodeExe = sh.ExpandEnvironmentStrings("%NODE_EXE%")
If nodeExe = "%NODE_EXE%" Then nodeExe = "node"
sh.CurrentDirectory = dir
sh.Run """" & nodeExe & """ """ & dir & "\server.mjs""", 0, False
