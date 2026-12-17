using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Windows.Automation;
using Json = System.Collections.Generic.Dictionary<string, object>;

internal sealed partial class Desktop
{
    private sealed class Control
    {
        internal AutomationElement Node;
        internal string Token;
        internal Rectangle Bounds;
        internal ControlType Type;
        internal string Name;
    }
    private readonly Dictionary<string, Control> elements = new Dictionary<string, Control>();

    private static string Role(ControlType type)
    {
        if (type == ControlType.Edit) return "AXTextField";
        if (type == ControlType.Document) return "AXTextArea";
        if (type == ControlType.Button) return "AXButton";
        if (type == ControlType.CheckBox) return "AXCheckBox";
        if (type == ControlType.RadioButton) return "AXRadioButton";
        if (type == ControlType.ComboBox) return "AXComboBox";
        if (type == ControlType.ListItem) return "AXRow";
        if (type == ControlType.Hyperlink) return "AXLink";
        if (type == ControlType.MenuItem) return "AXMenuItem";
        if (type == ControlType.TabItem) return "AXTab";
        if (type == ControlType.Text) return "AXStaticText";
        return "AXGroup";
    }

    private static T Pattern<T>(AutomationElement node, AutomationPattern id) where T : class
    {
        object pattern;
        return node.TryGetCurrentPattern(id, out pattern) ? pattern as T : null;
    }

    private static Rectangle BoundsOf(AutomationElement node)
    {
        var bounds = node.Current.BoundingRectangle;
        if (bounds.IsEmpty) return Rectangle.Empty;
        return new Rectangle((int)bounds.X, (int)bounds.Y, (int)bounds.Width, (int)bounds.Height);
    }

    private void Describe(AutomationElement node, List<object> rows)
    {
        var info = node.Current;
        if (info.ProcessId != selected.Pid || info.IsPassword || info.IsOffscreen) return;
        var type = info.ControlType;
        var bounds = BoundsOf(node);
        if (!bounds.IntersectsWith(selected.Bounds)) return;
        var name = Clip(info.Name, 256);
        var actions = new List<string>();
        var value = Pattern<ValuePattern>(node, ValuePattern.Pattern);
        if (info.IsEnabled)
        {
            if (value != null && !value.Current.IsReadOnly) actions.Add("AXSetValue");
            if (Pattern<InvokePattern>(node, InvokePattern.Pattern) != null ||
                Pattern<TogglePattern>(node, TogglePattern.Pattern) != null ||
                Pattern<SelectionItemPattern>(node, SelectionItemPattern.Pattern) != null) actions.Add("AXPress");
            if (Pattern<ScrollPattern>(node, ScrollPattern.Pattern) != null) actions.Add("AXScroll");
        }
        if (actions.Count == 0 && name.Length == 0 && value == null) return;
        var token = "uia-" + (++sequence);
        var content = value == null ? null : Clip(value.Current.Value, 256);
        elements.Add(token, new Control { Node = node, Token = token, Bounds = bounds, Type = type, Name = name });
        rows.Add(new { element_token = token, role = Role(type), label = name, value = content,
            frame = Box(bounds), actions = actions });
    }

    private bool Inspect(List<object> rows, int limit)
    {
        var timer = Stopwatch.StartNew();
        var walker = TreeWalker.ControlViewWalker;
        var queue = new Queue<AutomationElement>();
        var visited = 0;
        try
        {
            queue.Enqueue(AutomationElement.FromHandle(selected.Handle));
            while (queue.Count != 0)
            {
                var parent = queue.Dequeue();
                for (var node = walker.GetFirstChild(parent); node != null; node = walker.GetNextSibling(node))
                {
                    if (++visited > 384 || rows.Count >= Math.Min(384, limit) || timer.ElapsedMilliseconds > 1200)
                        return true;
                    if (node.Current.ProcessId != selected.Pid || node.Current.IsPassword) continue;
                    Describe(node, rows);
                    queue.Enqueue(node);
                }
            }
            return false;
        }
        catch (ElementNotAvailableException) { return true; }
        catch (InvalidOperationException) { return true; }
        catch (COMException) { return true; }
        catch (UnauthorizedAccessException) { return true; }
    }

    private bool BelongsToWindow(AutomationElement node)
    {
        var root = AutomationElement.FromHandle(selected.Handle);
        for (var i = 0; i < 48 && node != null; i++)
        {
            if (Automation.Compare(node, root)) return true;
            if (node.Current.ProcessId != selected.Pid || node.Current.IsPassword) return false;
            node = TreeWalker.RawViewWalker.GetParent(node);
        }
        return false;
    }

    private object Semantic(string tool, string token, Json args)
    {
        Control control;
        if (selected.IsDisplay || !elements.TryGetValue(token, out control)) throw new Refusal("target_changed");
        var node = control.Node;
        var info = node.Current;
        if (info.ProcessId != selected.Pid || info.IsPassword || !info.IsEnabled || info.IsOffscreen ||
            info.ControlType != control.Type || Clip(info.Name, 256) != control.Name ||
            BoundsOf(node) != control.Bounds || !BelongsToWindow(node)) throw new Refusal("target_changed");

        if (tool == "set_value" || tool == "type_text")
        {
            var pattern = Pattern<ValuePattern>(node, ValuePattern.Pattern);
            if (pattern == null || pattern.Current.IsReadOnly) throw new Refusal("value_unavailable");
            var text = Text(args, tool == "set_value" ? "value" : "text");
            if (text == null) throw new Refusal("invalid_request");
            if (tool == "type_text") text = pattern.Current.Value + text;
            Guard(selected, args, false);
            pattern.SetValue(text);
            return new { effect = !node.Current.IsPassword && pattern.Current.Value == text ? "confirmed" : "possible" };
        }
        if (tool == "click")
        {
            var invoke = Pattern<InvokePattern>(node, InvokePattern.Pattern);
            var toggle = Pattern<TogglePattern>(node, TogglePattern.Pattern);
            var select = Pattern<SelectionItemPattern>(node, SelectionItemPattern.Pattern);
            Guard(selected, args, false);
            if (invoke != null) invoke.Invoke();
            else if (toggle != null) toggle.Toggle();
            else if (select != null) select.Select();
            else throw new Refusal("foreground_required");
            return new { effect = "possible" };
        }
        if (tool == "scroll")
        {
            var scroll = Pattern<ScrollPattern>(node, ScrollPattern.Pattern);
            if (scroll == null) throw new Refusal("foreground_required");
            var direction = Text(args, "direction");
            bool horizontal = direction == "left" || direction == "right";
            var by = direction == "up" || direction == "left" ? ScrollAmount.SmallDecrement : ScrollAmount.SmallIncrement;
            for (int i = 0; i < Math.Min(50, Number(args, "amount", 1)); i++)
            {
                Guard(selected, args, false);
                scroll.Scroll(horizontal ? by : ScrollAmount.NoAmount, horizontal ? ScrollAmount.NoAmount : by);
            }
            return new { effect = "possible" };
        }
        throw new Refusal("unsupported_action");
    }
}
