using System;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;

internal sealed partial class Desktop
{
    // Foreground changes are events, not snapshots. Switching away and back
    // before the next command must still cancel a pending desktop handoff.
    private sealed class ForegroundMonitor
    {
        private const uint EventSystemForeground = 3;
        private delegate void ForegroundEvent(IntPtr hook, uint eventId, IntPtr hwnd, int objectId,
            int childId, uint threadId, uint time);
        [DllImport("user32.dll")] private static extern IntPtr SetWinEventHook(uint first, uint last,
            IntPtr library, ForegroundEvent callback, uint process, uint thread, uint flags);
        [DllImport("user32.dll")] private static extern bool UnhookWinEvent(IntPtr hook);
        [DllImport("user32.dll")] private static extern uint MsgWaitForMultipleObjectsEx(
            uint count, IntPtr[] handles, uint timeout, uint wakeMask, uint flags);

        private readonly int controller;
        private readonly Thread worker;
        private readonly TaskCompletionSource<bool> started = new TaskCompletionSource<bool>();
        private readonly ManualResetEvent stop = new ManualResetEvent(false);
        private volatile bool departed;

        internal ForegroundMonitor(int controller)
        {
            this.controller = controller;
            worker = new Thread(Watch) { IsBackground = true };
        }

        private bool Owns(IntPtr window)
        {
            int pid;
            return window != IntPtr.Zero && GetWindowThreadProcessId(window, out pid) != 0 && pid == controller;
        }

        internal bool Present() { return !departed && Owns(GetForegroundWindow()); }

        internal bool Start()
        {
            worker.Start();
            return started.Task.Wait(1500) && started.Task.Result && Present();
        }

        internal bool Finish()
        {
            stop.Set();
            if (!worker.Join(1500)) return false;
            stop.Dispose();
            return Present();
        }

        private void Watch()
        {
            ForegroundEvent changed = (hook, eventId, window, obj, child, thread, time) =>
            {
                if (!Owns(window)) departed = true;
            };
            var registration = IntPtr.Zero;
            try
            {
                registration = SetWinEventHook(EventSystemForeground, EventSystemForeground,
                    IntPtr.Zero, changed, 0, 0, 0);
                if (registration == IntPtr.Zero || !Present()) return;
                var handles = new[] { stop.SafeWaitHandle.DangerousGetHandle() };
                started.SetResult(true);
                while (!departed)
                {
                    var wake = MsgWaitForMultipleObjectsEx(1, handles, UInt32.MaxValue, 0x04FF, 4);
                    if (wake > 1) { departed = true; break; }
                    // Drain foreground events queued before the task-start signal.
                    Application.DoEvents();
                    if (wake == 0) break;
                }
            }
            catch (Exception) { departed = true; }
            finally
            {
                started.TrySetResult(false);
                if (registration != IntPtr.Zero && !UnhookWinEvent(registration)) departed = true;
                GC.KeepAlive(changed);
            }
        }
    }
}
