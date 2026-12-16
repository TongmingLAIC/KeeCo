using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using Json = System.Collections.Generic.Dictionary<string, object>;

internal sealed partial class Desktop
{
    [DllImport("user32.dll")] private static extern IntPtr WindowFromPoint(Point point);
    [DllImport("user32.dll")] private static extern IntPtr GetAncestor(IntPtr child, int flags);

    private sealed class Frame
    {
        internal string Token;
        internal Surface Target;
        internal int Width, Height;
        internal List<Surface> Layout;

        internal Point Pixel(Json args, string prefix = "")
        {
            var x = Number(args, prefix + "x");
            var y = Number(args, prefix + "y");
            if (x < 0 || x >= Width || y < 0 || y >= Height) throw new Refusal("px_frame_mismatch");
            var bounds = Target.Bounds;
            return new Point(bounds.Left + x * bounds.Width / Width, bounds.Top + y * bounds.Height / Height);
        }
    }

    private Frame observation;
    private readonly List<Frame> previews = new List<Frame>();
    private byte[] previousPreview;
    private DateTime idleUntil, publishedAt;

    private static List<Surface> Layout(Rectangle display)
    {
        var windows = new List<Surface>();
        // Keep occluders (including KeeCo) in z order. They must block input to windows behind them.
        if (!EnumWindows((hwnd, unused) =>
        {
            int pid, cloaked;
            Rect rect;
            if (!IsWindowVisible(hwnd) || IsIconic(hwnd) ||
                (DwmGetWindowAttribute(hwnd, 14, out cloaked, 4) == 0 && cloaked != 0)) return true;
            if (!GetWindowRect(hwnd, out rect) || GetWindowThreadProcessId(hwnd, out pid) == 0) return false;
            var bounds = Rectangle.FromLTRB(rect.Left, rect.Top, rect.Right, rect.Bottom);
            if (bounds.IntersectsWith(display))
                windows.Add(new Surface { Handle = hwnd, Pid = pid, Bounds = bounds });
            return windows.Count < 2048;
        }, IntPtr.Zero)) throw new Refusal("px_capture_unavailable");
        return windows;
    }

    private static bool SameLayout(Frame left, Frame right)
    {
        if (left == null || left.Target.Token != right.Target.Token || left.Target.Bounds != right.Target.Bounds)
            return false;
        if (!right.Target.IsDisplay) return true;
        if (left.Layout.Count != right.Layout.Count) return false;
        for (var i = 0; i < left.Layout.Count; ++i)
        {
            var a = left.Layout[i];
            var b = right.Layout[i];
            if (a.Handle != b.Handle || a.Pid != b.Pid || a.Bounds != b.Bounds) return false;
        }
        return true;
    }

    private Surface Hit(Frame frame, Point point)
    {
        if (frame.Target.Token != selected.Token || Current(selected).Bounds != frame.Target.Bounds)
            throw new Refusal("px_frame_mismatch");
        if (!frame.Target.IsDisplay) return frame.Target;
        var hit = frame.Layout.FirstOrDefault(window => window.Bounds.Contains(point));
        var actual = Window(GetAncestor(WindowFromPoint(point), 2), false);
        if (hit == null || actual == null || actual.Minimized || actual.Handle != hit.Handle ||
            actual.Pid != hit.Pid || actual.Bounds != hit.Bounds) throw new Refusal("px_frame_mismatch");
        return actual;
    }

    private static byte[] Encode(Bitmap image, Frame frame, bool preview, int maxSide)
    {
        var largest = Math.Max(image.Width, image.Height);
        var edge = Math.Min(largest, Math.Min(1600, Math.Max(1, maxSide)));
        while (edge > 0)
        {
            frame.Width = Math.Max(1, image.Width * edge / largest);
            frame.Height = Math.Max(1, image.Height * edge / largest);
            using (var resized = new Bitmap(frame.Width, frame.Height, PixelFormat.Format24bppRgb))
            using (var stream = new MemoryStream())
            {
                using (var graphics = Graphics.FromImage(resized))
                    graphics.DrawImage(image, new Rectangle(0, 0, frame.Width, frame.Height));
                resized.Save(stream, preview ? ImageFormat.Jpeg : ImageFormat.Png);
                if (stream.Length <= 768 * 1024) return stream.ToArray();
            }
            edge = edge * 3 / 4;
        }
        throw new Refusal("px_capture_unavailable");
    }

    private object Snapshot(Json args)
    {
        var preview = Flag(args, "display_only");
        var catalog = Flag(args, "catalog_only");
        var realtime = Realtime(args);
        var image = !catalog && Flag(args, "include_screenshot", true);
        var expected = Text(args, "expected_surface_id");
        if (expected != null && expected != selected.Token) throw new Refusal("px_frame_mismatch");
        if (preview && expected == null && DateTime.UtcNow < idleUntil) return new { unchanged = true };
        if (!preview)
        {
            elements.Clear();
            choices.Clear();
            observation = null;
        }
        try { selected = Current(selected); }
        catch (Refusal)
        {
            if (preview || expected != null) throw;
            // A closed window must never silently turn into an image of the user's desktop.
            keyboard = null;
            previews.Clear();
            previousPreview = null;
            var rows = Catalog(catalog, realtime, true);
            RequireDesktop(args);
            return new { elements = rows, surface_closed = true };
        }

        var result = new Json { { "surface_id", selected.Token }, { "window_bounds", Box(selected.Bounds) } };
        if (!preview && Flag(args, "include_accessibility_tree", true))
        {
            var rows = Catalog(catalog, realtime);
            if (!catalog && !selected.IsDisplay) result["truncated"] = Inspect(rows, Number(args, "max_elements", 256));
            result["elements"] = rows;
        }
        if (image)
        {
            var frame = new Frame { Token = "desk-" + (++sequence), Target = selected };
            if (selected.IsDisplay) frame.Layout = Layout(selected.Bounds);
            RequireDesktop(args);
            byte[] encoded;
            using (var bitmap = selected.IsDisplay
                ? Capture.Display(selected.Bounds, controller) : Capture.Window(selected.Handle, selected.Bounds))
            {
                if (bitmap == null || Current(selected).Bounds != selected.Bounds) throw new Refusal("px_capture_unavailable");
                if (selected.IsDisplay && !SameLayout(frame, new Frame { Target = selected, Layout = Layout(selected.Bounds) }))
                    throw new Refusal("px_frame_mismatch");
                encoded = Encode(bitmap, frame, preview, Number(args, "max_image_dimension", 1280));
            }
            RequireDesktop(args);
            if (preview)
            {
                // Back off when a window is still. Periodic key frames also cover a reconnected viewer.
                var now = DateTime.UtcNow;
                if (SameLayout(previews.LastOrDefault(), frame) && previousPreview.SequenceEqual(encoded))
                {
                    idleUntil = now.AddMilliseconds(350);
                    if ((now - publishedAt).TotalSeconds < 2) return new { unchanged = true };
                }
                publishedAt = now;
                if (previews.Count >= 16) previews.RemoveAt(0);
                previews.Add(frame);
                previousPreview = encoded;
            }
            else observation = frame;
            result["capture_id"] = frame.Token;
            result[preview ? "jpeg" : "png"] = Convert.ToBase64String(encoded);
        }
        RequireDesktop(args);
        return result;
    }
}
