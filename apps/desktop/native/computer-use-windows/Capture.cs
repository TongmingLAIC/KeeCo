using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;

internal static class Capture
{
    private const uint PW_RENDERFULLCONTENT = 2;
    private static int printing;

    [StructLayout(LayoutKind.Sequential)]
    private struct Rect
    {
        public int Left, Top, Right, Bottom;
    }

    private delegate bool Visitor(IntPtr hwnd, IntPtr context);

    [DllImport("user32.dll")]
    private static extern bool EnumWindows(Visitor visit, IntPtr context);
    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")]
    private static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out int pid);
    [DllImport("user32.dll")]
    private static extern bool GetWindowRect(IntPtr hwnd, out Rect rect);
    [DllImport("user32.dll")]
    private static extern bool GetWindowDisplayAffinity(IntPtr hwnd, out uint affinity);
    [DllImport("user32.dll")]
    private static extern bool PrintWindow(IntPtr hwnd, IntPtr hdc, uint flags);

    private static Bitmap Draw(Rectangle bounds, Func<Graphics, bool> render)
    {
        if (bounds.Width <= 0 || bounds.Height <= 0 || bounds.Width > 16384 || bounds.Height > 16384 ||
            (long)bounds.Width * bounds.Height > 8192L * 4320) return null;
        Bitmap image = null;
        try
        {
            image = new Bitmap(bounds.Width, bounds.Height, PixelFormat.Format32bppRgb);
            using (var graphics = Graphics.FromImage(image))
                if (!render(graphics)) return null;
            var result = image;
            image = null;
            return result;
        }
        catch (ExternalException) { return null; }
        catch (ArgumentException) { return null; }
        catch (OutOfMemoryException) { return null; }
        finally { if (image != null) image.Dispose(); }
    }

    private static bool Matches(IntPtr hwnd, int owner, Rectangle bounds)
    {
        int pid;
        Rect rect;
        uint affinity;
        return GetWindowThreadProcessId(hwnd, out pid) != 0 && pid == owner &&
            IsWindowVisible(hwnd) && !IsIconic(hwnd) &&
            (!GetWindowDisplayAffinity(hwnd, out affinity) || affinity == 0) &&
            GetWindowRect(hwnd, out rect) && rect.Left == bounds.Left && rect.Top == bounds.Top &&
            rect.Right == bounds.Right && rect.Bottom == bounds.Bottom;
    }

    internal static Bitmap Window(IntPtr hwnd, Rectangle bounds)
    {
        int owner;
        if (hwnd == IntPtr.Zero || GetWindowThreadProcessId(hwnd, out owner) == 0 ||
            Interlocked.CompareExchange(ref printing, 1, 0) != 0) return null;

        // PrintWindow can block in the target application. Allow only one outstanding render.
        var capture = Task.Run(() =>
        {
            try
            {
                return Draw(bounds, graphics =>
                {
                    if (!Matches(hwnd, owner, bounds)) return false;
                    var dc = graphics.GetHdc();
                    try { return PrintWindow(hwnd, dc, PW_RENDERFULLCONTENT) && Matches(hwnd, owner, bounds); }
                    finally { graphics.ReleaseHdc(dc); }
                });
            }
            finally { Interlocked.Exchange(ref printing, 0); }
        });
        if (capture.Wait(500)) return capture.Result;
        capture.ContinueWith(late =>
        {
            if (late.Status == TaskStatus.RanToCompletion && late.Result != null) late.Result.Dispose();
        }, TaskScheduler.Default);
        return null;
    }

    private static bool ControllerRects(Rectangle bounds, int controllerPid, List<Rectangle> masks)
    {
        return EnumWindows((hwnd, context) =>
        {
            if (!IsWindowVisible(hwnd) || IsIconic(hwnd)) return true;
            int pid;
            if (GetWindowThreadProcessId(hwnd, out pid) == 0) return false;
            if (pid != controllerPid) return true;
            Rect rect;
            if (!GetWindowRect(hwnd, out rect)) return false;
            var area = Rectangle.Intersect(bounds, Rectangle.FromLTRB(rect.Left, rect.Top, rect.Right, rect.Bottom));
            if (area.Width > 0 && area.Height > 0)
            {
                area.Offset(-bounds.X, -bounds.Y);
                masks.Add(area);
            }
            return true;
        }, IntPtr.Zero);
    }

    internal static Bitmap Display(Rectangle bounds, int controllerPid)
    {
        if (controllerPid <= 0) return null;
        return Draw(bounds, graphics =>
        {
            // Cover both positions if a controller window moves during capture.
            var masks = new List<Rectangle>();
            if (!ControllerRects(bounds, controllerPid, masks)) return false;
            graphics.CopyFromScreen(bounds.Location, Point.Empty, bounds.Size);
            if (!ControllerRects(bounds, controllerPid, masks)) return false;
            foreach (var area in masks) graphics.FillRectangle(Brushes.Black, area);
            return true;
        });
    }
}
