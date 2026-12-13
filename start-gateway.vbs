' 后台静默启动 QwenWork -> OpenAI 网关（无窗口）
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
sh.CurrentDirectory = fso.GetParentFolderName(WScript.ScriptFullName)
sh.Run "node """ & sh.CurrentDirectory & "\server.mjs""", 0, False
