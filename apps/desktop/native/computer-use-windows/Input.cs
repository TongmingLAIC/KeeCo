using System;
using System.Collections;
using System.Collections.Generic;
using System.Drawing;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using Json = System.Collections.Generic.Dictionary<string, object>;

internal sealed partial class Desktop
{
    [StructLayout(LayoutKind.Sequential)]
    private struct LastInput { internal int Size; internal uint Time; }
    [StructLayout(LayoutKind.Sequential)]
    private struct ThreadState
    {
        internal int Size, Flags;
        internal IntPtr Active, Focus, Capture, Menu, Move, Caret;
        internal Rect Bounds;
    }
    [DllImport("user32.dll")] private static extern bool GetLastInputInfo(ref LastInput input);
    [DllImport("user32.dll")] private static extern bool GetCursorPos(out Point point);
    [DllImport("user32.dll")] private static extern bool GetGUIThreadInfo(uint thread, ref ThreadState info);
    [DllImport("user32.dll")] private static extern bool ScreenToClient(IntPtr hwnd, ref Point point);
    [DllImport("user32.dll")] private static extern bool GetClientRect(IntPtr hwnd, out Rect rect);
    [DllImport("user32.dll")] private static extern IntPtr ChildWindowFromPointEx(IntPtr parent, Point point, int flags);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetClassName(IntPtr hwnd, StringBuilder name, int size);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern bool PostMessage(IntPtr hwnd, int message, IntPtr wParam, IntPtr lParam);

    private const string Handoff = "handoff-desktop";

    private sealed class Grant
    {
        internal readonly int Fence;
        private uint input;
        private readonly System.Threading.Timer watcher;
        private readonly object gate = new object();
        private bool interrupted, used;
        private ForegroundMonitor waiting;

        internal Grant(int fence, uint input)
        {
            Fence = fence;
            this.input = input;
            // A lock and unlock between agent turns must not revive the grant.
            watcher = new System.Threading.Timer(_ =>
            {
                try { if (!Available() || State() == "interrupted") Interrupt(); }
                catch (Exception) { Interrupt(); }
            }, null, System.Threading.Timeout.Infinite, System.Threading.Timeout.Infinite);
            watcher.Change(1000, 1000);
        }

        private bool Active()
        {
            if (!interrupted && (waiting == null ? input != InputTime() : !waiting.Present())) Interrupt();
            return !interrupted;
        }

        internal string State()
        {
            lock (gate) return !Active() ? "interrupted" : waiting != null ? "ready" : "realtime";
        }

        internal bool AwaitTask(int controller)
        {
            lock (gate)
            {
                if (used || waiting != null || !Active()) return false;
                waiting = new ForegroundMonitor(controller);
                if (!waiting.Start() || !Available()) Interrupt();
                return Active();
            }
        }

        internal bool Use()
        {
            lock (gate)
            {
                if (!Active()) return false;
                used = true;
                if (waiting != null)
                {
                    var baseline = InputTime();
                    var stayed = waiting.Finish();
                    waiting = null;
                    if (!stayed || !baseline.HasValue || !Available()) Interrupt();
                    else input = baseline.Value;
                }
                return Active();
            }
        }

        internal void Interrupt()
        {
            lock (gate)
            {
                if (interrupted) return;
                interrupted = true;
                watcher.Dispose();
                if (waiting != null) waiting.Finish();
                waiting = null;
            }
        }
    }

    private Grant armed;
    private Grant keyboardGrant;
    private Surface keyboard;
    private IntPtr keyboardChild;

    private static uint? InputTime()
    {
        var last = new LastInput { Size = Marshal.SizeOf(typeof(LastInput)) };
        return GetLastInputInfo(ref last) ? (uint?)last.Time : null;
    }

    private void Arm(Json args)
    {
        var fence = Number(args, "fence");
        if (!Flag(args, "human") || fence < 0 || fence == Int32.MaxValue)
            throw new Refusal("foreground_required");
        var input = InputTime();
        if (!input.HasValue) throw new Refusal("user_active");
        keyboard = null;
        armed = new Grant(fence + 1, input.Value);
    }

    private void Interrupt()
    {
        if (armed != null) armed.Interrupt();
    }

    private string ControlState(Json args)
    {
        if (armed == null || Number(args, "fence") != armed.Fence) return "background";
        return armed.State();
    }

    private bool Realtime(Json args)
    {
        if (!args.ContainsKey("desktop_mode")) return false;
        // A stopped realtime request must never fall through to background execution.
        if (Text(args, "desktop_mode") != "realtime" || Flag(args, "human") ||
            Flag(args, "display_only") || Flag(args, "catalog_only") || armed == null ||
            Number(args, "fence") != armed.Fence || !armed.Use())
            throw new Refusal("foreground_revoked");
        return true;
    }

    private void Guard(Surface target, Json args, bool directed)
    {
        if (target.IsDisplay || Current(target).Bounds != target.Bounds || !IsWindowEnabled(target.Handle))
            throw new Refusal("target_changed");
        if (RequireDesktop(args) || Flag(args, "human")) return;
        if (directed) throw new Refusal("foreground_required");
        var foreground = GetForegroundWindow();
        var input = InputTime();
        int pid;
        Point cursor;
        // A modal owned by the same application can also redirect a background command.
        if (GetWindowThreadProcessId(foreground, out pid) == 0 || pid == target.Pid ||
            !input.HasValue || !GetCursorPos(out cursor) || (unchecked((uint)Environment.TickCount - input.Value) < 1500 &&
            GetAncestor(WindowFromPoint(cursor), 2) == target.Handle)) throw new Refusal("user_active");
    }

    private static bool Owns(Surface target, IntPtr child)
    {
        int pid;
        return child != IntPtr.Zero && GetWindowThreadProcessId(child, out pid) != 0 && pid == target.Pid &&
            GetAncestor(child, 2) == target.Handle && IsWindowEnabled(child) && IsWindowVisible(child);
    }

    private static Point Local(IntPtr hwnd, Point global)
    {
        Rect rect;
        if (!ScreenToClient(hwnd, ref global) || !GetClientRect(hwnd, out rect) ||
            global.X < 0 || global.Y < 0 || global.X >= rect.Right || global.Y >= rect.Bottom)
            throw new Refusal("px_frame_mismatch");
        return global;
    }

    private static IntPtr Child(Surface target, Point global)
    {
        var hwnd = target.Handle;
        for (var depth = 0; depth < 24; ++depth)
        {
            var child = ChildWindowFromPointEx(hwnd, Local(hwnd, global), 7);
            if (!Owns(target, child)) throw new Refusal("px_frame_mismatch");
            if (child == hwnd) return hwnd;
            hwnd = child;
        }
        throw new Refusal("px_frame_mismatch");
    }

    private static int Packed(Point point)
    {
        if (point.X < Int16.MinValue || point.X > Int16.MaxValue ||
            point.Y < Int16.MinValue || point.Y > Int16.MaxValue) throw new Refusal("px_frame_mismatch");
        return (point.Y << 16) | (point.X & 65535);
    }

    private static void Post(Surface target, IntPtr hwnd, int message, int data, int param)
    {
        if (!Owns(target, hwnd) || !PostMessage(hwnd, message, new IntPtr(data), new IntPtr(param)))
            throw new Refusal("directed_input_unavailable");
    }

    private object Pointer(string tool, Json args)
    {
        var id = Text(args, "capture_id");
        var human = Flag(args, "human");
        var frame = human ? previews.Find(item => item.Token == id) : observation;
        if (frame == null || frame.Token != id) throw new Refusal("px_frame_mismatch");
        var drag = tool == "drag";
        var point = frame.Pixel(args, drag ? "from_" : "");
        var target = Hit(frame, point);
        if (!human && !Realtime(args))
        {
            if (frame.Target.IsDisplay || drag || Number(args, "count", 1) != 1)
                throw new Refusal("foreground_required");
            var control = elements.Values.Where(item => item.Bounds.Contains(point))
                .OrderBy(item => (long)item.Bounds.Width * item.Bounds.Height).FirstOrDefault();
            if (control == null) throw new Refusal("foreground_required");
            return Semantic(tool, control.Token, args);
        }
        var child = Child(target, point);
        var start = Packed(Local(child, point));
        var end = start;
        if (drag)
        {
            var destination = frame.Pixel(args, "to_");
            if (Hit(frame, destination).Token != target.Token || Child(target, destination) != child)
                throw new Refusal("px_frame_mismatch");
            end = Packed(Local(child, destination));
        }
        Guard(target, args, true);
        if (tool == "scroll")
        {
            var direction = Text(args, "direction");
            bool horizontal = direction == "left" || direction == "right";
            int amount = Math.Max(1, Math.Min(50, Number(args, "amount", 1)));
            int delta = (direction == "up" || direction == "right" ? 120 : -120) * amount;
            Post(target, child, horizontal ? 0x20E : 0x20A, delta << 16, Packed(point));
        }
        else
        {
            keyboard = null;
            var release = start;
            Post(target, child, 0x201, 1, start);
            try
            {
                if (drag)
                {
                    Guard(target, args, true);
                    Post(target, child, 0x200, 1, end);
                    release = end;
                }
            }
            finally { Post(target, child, 0x202, 0, release); }
            if (!drag && Number(args, "count", 1) == 2)
            {
                Guard(target, args, true);
                Post(target, child, 0x203, 1, start);
                Post(target, child, 0x202, 0, start);
            }
            keyboardChild = child;
            keyboardGrant = human ? null : armed;
            keyboard = target;
        }
        return new { effect = "possible" };
    }

    private static readonly Dictionary<string, int> Keys = new Dictionary<string, int> {
        { "up", 38 }, { "down", 40 }, { "left", 37 }, { "right", 39 }, { "return", 13 },
        { "tab", 9 }, { "escape", 27 }, { "delete", 8 }, { "fn+delete", 46 },
        { "home", 36 }, { "end", 35 }, { "space", 32 }, { "pageup", 33 }, { "pagedown", 34 }
    };

    private static void RequireFocus(Surface target, IntPtr child)
    {
        int pid;
        var thread = GetWindowThreadProcessId(child, out pid);
        var state = new ThreadState { Size = Marshal.SizeOf(typeof(ThreadState)) };
        if (thread == 0 || pid != target.Pid || !GetGUIThreadInfo(thread, ref state) ||
            state.Focus != child || !Owns(target, child)) throw new Refusal("window_focus_changed");
    }

    private object Key(string tool, Json args)
    {
        var realtime = Realtime(args);
        if (!realtime && !Flag(args, "human")) throw new Refusal("foreground_required");
        if (keyboard == null || keyboardGrant != (realtime ? armed : null))
            throw new Refusal("window_focus_changed");
        var target = keyboard;
        var child = keyboardChild;
        RequireFocus(target, child);
        Guard(target, args, true);
        var key = Text(args, "key");
        object keys;
        if (tool == "hotkey" && args.TryGetValue("keys", out keys) && keys is IEnumerable)
            key = String.Join("+", ((IEnumerable)keys).Cast<string>());
        if (tool == "type_text" || (key != null && key.Length == 1))
        {
            var text = tool == "type_text" ? Text(args, "text") : key;
            if (text == null || text.Length > 4096) throw new Refusal("unsupported_key");
            for (var i = 0; i < text.Length; ++i)
            {
                if (i % 16 == 0)
                {
                    RequireFocus(target, child);
                    Guard(target, args, true);
                }
                else if (realtime) Realtime(args);
                Post(target, child, 0x102, text[i], 1);
            }
        }
        else if (key == "ctrl+a" || key == "ctrl+z")
        {
            var name = new StringBuilder(128);
            if (GetClassName(child, name, name.Capacity) == 0 ||
                !String.Equals(name.ToString(), "Edit", StringComparison.OrdinalIgnoreCase))
                throw new Refusal("unsupported_key");
            if (key == "ctrl+a") Post(target, child, 0xB1, 0, -1);
            else Post(target, child, 0x304, 0, 0);
        }
        else
        {
            int vk;
            if (key == null || !Keys.TryGetValue(key, out vk)) throw new Refusal("unsupported_key");
            Post(target, child, 0x100, vk, 1);
            Post(target, child, 0x101, vk, unchecked((int)0xC0000001));
        }
        return new { effect = "possible" };
    }
}
