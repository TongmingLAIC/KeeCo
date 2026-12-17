using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Json = System.Collections.Generic.Dictionary<string, object>;

internal sealed class Refusal : Exception
{
    internal Refusal(string code) : base(code) { }
}

internal sealed partial class Desktop
{
    [StructLayout(LayoutKind.Sequential)]
    private struct Rect { internal int Left, Top, Right, Bottom; }

    [DllImport("user32.dll")] private static extern bool SetProcessDpiAwarenessContext(IntPtr mode);
    [DllImport("user32.dll")] private static extern IntPtr OpenInputDesktop(int flags, bool inherit, int access);
    [DllImport("user32.dll")] private static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern bool GetUserObjectInformation(IntPtr obj, int index, StringBuilder text, int size, out int needed);
    [DllImport("wtsapi32.dll")] private static extern bool WTSQuerySessionInformation(
        IntPtr server, int session, int infoClass, out IntPtr info, out int size);
    [DllImport("wtsapi32.dll")] private static extern void WTSFreeMemory(IntPtr info);
    [DllImport("kernel32.dll")] private static extern bool ProcessIdToSessionId(int pid, out int session);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window, out int pid);
    [DllImport("user32.dll")] private static extern bool GetWindowRect(IntPtr window, out Rect bounds);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] private static extern bool IsIconic(IntPtr window);
    [DllImport("user32.dll")] private static extern bool IsWindowEnabled(IntPtr window);
    [DllImport("dwmapi.dll")] private static extern int DwmGetWindowAttribute(IntPtr window, int attr, out int value, int size);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int size);
    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32.dll")] private static extern bool ShowWindowAsync(IntPtr window, int command);
    private delegate bool WindowVisitor(IntPtr window, IntPtr context);
    [DllImport("user32.dll")] private static extern bool EnumWindows(WindowVisitor visitor, IntPtr context);

    private sealed class Surface
    {
        internal IntPtr Handle;
        internal int Pid;
        internal string Display;
        internal string Label;
        internal bool Minimized;
        internal Rectangle Bounds;
        internal bool IsDisplay { get { return Handle == IntPtr.Zero; } }
        internal string Token;
    }

    private static readonly int Session = Process.GetCurrentProcess().SessionId;
    private static readonly int Self = Process.GetCurrentProcess().Id;
    private readonly int controller;
    private readonly string id;
    private readonly Dictionary<string, Surface> choices = new Dictionary<string, Surface>();
    private Surface selected;
    private long sequence;

    private Desktop(int controller, string id)
    {
        this.controller = controller;
        this.id = id;
        selected = Monitor(Screen.PrimaryScreen);
    }

    private static string Text(Json args, string key)
    {
        object value;
        return args.TryGetValue(key, out value) ? value as string : null;
    }

    private static bool Flag(Json args, string key, bool fallback = false)
    {
        object value;
        return args.TryGetValue(key, out value) ? true.Equals(value) : fallback;
    }

    private static int Number(Json args, string key, int fallback = -1)
    {
        object value;
        return args.TryGetValue(key, out value) && value is int ? (int)value : fallback;
    }

    private static string Clip(string value, int limit)
    {
        if (String.IsNullOrEmpty(value)) return "";
        return value.Length <= limit ? value : value.Substring(0, Char.IsHighSurrogate(value[limit-1]) ? limit-1 : limit);
    }

    private static object Box(Rectangle rect)
    {
        return new { x = rect.X, y = rect.Y, width = rect.Width, height = rect.Height };
    }

    private static bool Available()
    {
        if (!Environment.UserInteractive || Session == 0) return false;
        IntPtr data;
        int size;
        // WTSConnectState must be WTSActive, including for a reconnected remote session.
        if (!WTSQuerySessionInformation(IntPtr.Zero, Session, 8, out data, out size)) return false;
        try { if (size < 4 || Marshal.ReadInt32(data) != 0) return false; }
        finally { WTSFreeMemory(data); }
        var desktop = OpenInputDesktop(0, false, 1);
        if (desktop == IntPtr.Zero) return false;
        try
        {
            var name = new StringBuilder(128);
            return GetUserObjectInformation(desktop, 2, name, name.Capacity * 2, out size) &&
                String.Equals(name.ToString(), "Default", StringComparison.OrdinalIgnoreCase);
        }
        finally { CloseDesktop(desktop); }
    }

    private bool RequireDesktop(Json args)
    {
        var ready = Available();
        if (!ready) Interrupt();
        var realtime = Realtime(args);
        if (!ready) throw new Refusal("session_locked");
        return realtime;
    }

    private static Surface Monitor(Screen screen)
    {
        if (screen == null) throw new Refusal("display_closed");
        return new Surface { Display = screen.DeviceName, Bounds = screen.Bounds,
            Token = "view-display-" + String.Concat(screen.DeviceName.Where(Char.IsLetterOrDigit)) };
    }

    private Surface Window(IntPtr hwnd, bool title)
    {
        int pid, session, cloaked;
        Rect rect;
        if (hwnd == IntPtr.Zero || !IsWindowVisible(hwnd) ||
            GetWindowThreadProcessId(hwnd, out pid) == 0 || pid <= 0 || pid == Self || pid == controller ||
            !ProcessIdToSessionId(pid, out session) || session != Session ||
            (DwmGetWindowAttribute(hwnd, 14, out cloaked, 4) == 0 && cloaked != 0) ||
            !GetWindowRect(hwnd, out rect)) return null;
        string label = null;
        if (title)
        {
            var text = new StringBuilder(256);
            if (GetWindowText(hwnd, text, text.Capacity) == 0) return null;
            label = Clip(text.ToString(), 225);
        }
        var bounds = Rectangle.FromLTRB(rect.Left, rect.Top, rect.Right, rect.Bottom);
        if (bounds.Width <= 0 || bounds.Height <= 0) return null;
        return new Surface { Handle = hwnd, Pid = pid, Bounds = bounds, Label = label, Minimized = IsIconic(hwnd),
            Token = "view-window-" + pid + "-" + hwnd.ToInt64().ToString("x") };
    }

    private Surface Current(Surface target, bool allowMinimized = false)
    {
        if (target.IsDisplay)
            return Monitor(Screen.AllScreens.FirstOrDefault(screen => screen.DeviceName == target.Display));
        var actual = Window(target.Handle, false);
        if (actual == null || actual.Token != target.Token || (!allowMinimized && actual.Minimized))
            throw new Refusal("window_closed");
        actual.Label = target.Label;
        return actual;
    }

    private void Choice(List<object> rows, Surface surface, string token, string role, string label)
    {
        choices[token] = surface;
        rows.Add(new { element_token = token, role = role, label = label, actions = new[] { "AXPress" } });
    }

    private List<object> Catalog(bool human, bool realtime, bool closed = false)
    {
        var rows = new List<object>();
        choices.Clear();
        if (human) Choice(rows, selected, Handoff, "AXButton", "实时接管");
        if (!closed && !selected.IsDisplay && !selected.Minimized)
            Choice(rows, selected, "front-" + selected.Token, "AXButton", "切到前台（会切换焦点）");
        int index = 0;
        foreach (var screen in Screen.AllScreens)
        {
            var display = Monitor(screen);
            var label = "显示器 " + (++index) + " · " + screen.Bounds.Width + " × " + screen.Bounds.Height;
            Choice(rows, display, display.Token, "AXDisplay", (selected.Token == display.Token ? "✓ " : "") + label);
        }
        EnumWindows((hwnd, unused) =>
        {
            var surface = Window(hwnd, true);
            if (surface != null && surface.Bounds.Width >= 20 && surface.Bounds.Height >= 20)
            {
                if (surface.Minimized)
                {
                    if (human || realtime)
                        Choice(rows, surface, "restore-" + surface.Token, "AXWindow", "恢复并切到前台 · " + surface.Label);
                }
                else Choice(rows, surface, surface.Token, "AXWindow", (surface.Token == selected.Token ? "✓ " : "") + surface.Label);
            }
            return rows.Count < 192;
        }, IntPtr.Zero);
        return rows;
    }

    private object Choose(string token, Surface target, Json args)
    {
        if (token == Handoff)
        {
            Arm(args);
            return new { effect = "confirmed" };
        }
        bool restore = token.StartsWith("restore-", StringComparison.Ordinal);
        var next = Current(target, restore);
        if (restore || token.StartsWith("front-", StringComparison.Ordinal))
        {
            if (!RequireDesktop(args) && !Flag(args, "human")) throw new Refusal("foreground_required");
            if (next.Minimized)
            {
                ShowWindowAsync(next.Handle, 9);
                RequireDesktop(args);
            }
            if (!SetForegroundWindow(next.Handle) && GetForegroundWindow() != next.Handle)
                throw new Refusal("window_focus_changed");
        }
        selected = next;
        keyboard = null;
        previews.Clear();
        previousPreview = null;
        return new { effect = restore || token.StartsWith("front-", StringComparison.Ordinal) ? "possible" : "confirmed" };
    }

    private object Perform(string tool, Json args)
    {
        if (tool == "get_desktop_state") return Snapshot(args);
        idleUntil = DateTime.MinValue;
        try
        {
            var token = Text(args, "element_token");
            Surface target;
            if (Flag(args, "human")) Interrupt();
            if (tool == "click" && token != null && choices.TryGetValue(token, out target))
                return Choose(token, target, args);
            if (token != null) return Semantic(tool, token, args);
            if (tool == "click" || tool == "drag" || tool == "scroll") return Pointer(tool, args);
            if (tool == "type_text" || tool == "press_key" || tool == "hotkey") return Key(tool, args);
            throw new Refusal("unsupported_action");
        }
        finally
        {
            choices.Clear();
            elements.Clear();
            observation = null;
        }
    }

    private static object Request(ref Desktop desktop, int controller, Json message)
    {
        var tool = Text(message, "tool");
        var args = message["args"] as Json;
        if (args == null) throw new Refusal("invalid_request");
        var id = Text(args, "desktop_id");
        if (tool == "detach_desktop" && desktop != null && desktop.id == id)
        {
            desktop.Interrupt();
            desktop = null;
            return new { };
        }
        var ready = Available();
        if (!ready && desktop != null) desktop.Interrupt();
        if (tool == "check_permissions" || tool == "request_permissions")
            return new { accessibility = ready, screen_capture = ready, session_available = ready };
        if (tool == "cancel_desktop_control")
        {
            if (desktop == null || desktop.id != id) throw new Refusal("unknown_desktop");
            if (desktop.armed != null && Number(args, "fence") == desktop.armed.Fence) desktop.Interrupt();
            return new { };
        }
        if (tool == "get_control_state" || tool == "await_desktop_task")
        {
            if (desktop == null || desktop.id != id) throw new Refusal("unknown_desktop");
            if (tool == "await_desktop_task")
            {
                if (args.ContainsKey("desktop_mode") || Flag(args, "human") ||
                    desktop.armed == null || Number(args, "fence") != desktop.armed.Fence ||
                    !desktop.armed.AwaitTask(controller)) throw new Refusal("foreground_revoked");
                return new { state = "ready" };
            }
            return new { state = desktop.ControlState(args) };
        }
        if (desktop != null && desktop.id == id) desktop.Realtime(args);
        if (!ready) throw new Refusal("session_locked");
        if (tool == "list_apps") return new { apps = new object[0] };
        if (tool == "attach_desktop")
        {
            int session;
            if (desktop != null) throw new Refusal("computer_busy");
            if (String.IsNullOrEmpty(id) || controller <= 0 || !ProcessIdToSessionId(controller, out session) || session != Session)
                throw new Refusal("unknown_controller");
            desktop = new Desktop(controller, id);
            return new { };
        }
        if (desktop == null || desktop.id != id) throw new Refusal("unknown_desktop");
        return desktop.Perform(tool, args);
    }

    [MTAThread]
    private static int Main(string[] args)
    {
        int controller;
        if (args.Length != 1 || !Int32.TryParse(args[0], out controller) ||
            !SetProcessDpiAwarenessContext(new IntPtr(-4))) return 1;
        var serializer = new JavaScriptSerializer { MaxJsonLength = 4 * 1024 * 1024, RecursionLimit = 20 };
        Desktop desktop = null;
        using (var output = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)) { AutoFlush = true })
        using (var input = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false, true)))
        {
            string line;
            while ((line = input.ReadLine()) != null)
            {
                try
                {
                    if (line.Length > 256000) throw new Refusal("invalid_request");
                    var result = Request(ref desktop, controller, serializer.Deserialize<Json>(line));
                    output.WriteLine(serializer.Serialize(result));
                }
                catch (Refusal error) { output.WriteLine(serializer.Serialize(new { error = error.Message })); }
                catch (Exception) { output.WriteLine("{\"error\":\"native_operation_failed\"}"); }
            }
        }
        return 0;
    }
}
