param([Parameter(Mandatory=$true)][int]$Owner)
$ErrorActionPreference = 'Stop'
$p = Get-Process -Id $Owner
if (!$env:MOMO_E2E_APP -or $p.Path -ne $env:MOMO_E2E_APP -or $p.MainWindowHandle -eq [IntPtr]::Zero) {throw 'Missing test window'}
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Collections.Generic;
public class MomoWindowTest {
    private delegate bool Visit(IntPtr hwnd, IntPtr unused);
    [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr root, Visit visit, IntPtr args);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr hwnd,StringBuilder result,int size);
    [DllImport("user32.dll")] static extern bool PostMessage(IntPtr hwnd, uint id, IntPtr key, IntPtr flags);
    public static void F11(IntPtr window, uint owner) {
        List<IntPtr> views = new List<IntPtr>();
        EnumChildWindows(window, delegate(IntPtr candidate, IntPtr unused) {
            var name = new StringBuilder(256);
            GetClassName(candidate,name,name.Capacity);
            if (name.ToString()=="Chrome_RenderWidgetHostHWND" && IsWindowVisible(candidate)) views.Add(candidate);
            return true;
        },IntPtr.Zero);
        uint pid;
        GetWindowThreadProcessId(window,out pid);
        if (pid!=owner || views.Count!=1 || GetAncestor(views[0],2)!=window) throw new InvalidOperationException("Expected one visible WebView2 child, found "+views.Count);
        if (!PostMessage(views[0],0x100,(IntPtr)0x7A,(IntPtr)0x00570001) ||
            !PostMessage(views[0],0x101,(IntPtr)0x7A,(IntPtr)unchecked((int)0xC0570001))) throw new InvalidOperationException("Could not post F11");
    }
}
'@
[MomoWindowTest]::F11($p.MainWindowHandle,$Owner)
