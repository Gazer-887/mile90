using System;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Net;
using System.Runtime.InteropServices;
using System.Text;
using System.Web.Script.Serialization;
using System.Windows.Forms;

sealed class VaultPrompt {
    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] static extern bool IsWindow(IntPtr hwnd);

    sealed class Owner : IWin32Window { public IntPtr Handle { get; set; } }
    sealed class ThemePayload {
        public string mode { get; set; }
        public string canvas { get; set; }
        public string surface { get; set; }
        public string inputBg { get; set; }
        public string fg { get; set; }
        public string fgMuted { get; set; }
        public string border { get; set; }
        public string accent { get; set; }
        public string accentFg { get; set; }
        public string danger { get; set; }
    }
    sealed class Theme {
        public bool Dark;
        public Color Canvas, Surface, InputBg, Fg, FgMuted, Border, Accent, AccentFg, Danger;
    }
    static Color ParseHex(string raw, Color fallback) {
        if (raw == null || raw.Length != 7 ||
            !System.Text.RegularExpressions.Regex.IsMatch(raw, "^#[0-9a-fA-F]{6}$")) return fallback;
        return Color.FromArgb(0xff, Color.FromArgb(Int32.Parse(raw.Substring(1), NumberStyles.HexNumber, CultureInfo.InvariantCulture)));
    }
    static Theme ResolveTheme(ThemePayload p) {
        if (p == null || (p.mode != "dark" && p.mode != "light")) p = new ThemePayload();
        bool dark = p.mode == "dark";
        Func<string,int,int,Color> pick = (raw, lightRgb, darkRgb) =>
            ParseHex(raw, Color.FromArgb(255, Color.FromArgb(dark ? darkRgb : lightRgb)));
        return new Theme {
            Dark = dark,
            Canvas = pick(p.canvas, 0xf3efed, 0x111013), Surface = pick(p.surface, 0xfcfbfa, 0x19171c),
            InputBg = pick(p.inputBg, 0xf6f1ef, 0x201d24), Fg = pick(p.fg, 0x1f1c1e, 0xf2eeee),
            FgMuted = pick(p.fgMuted, 0x6b6167, 0x938b91), Border = pick(p.border, 0x82757e, 0x817683),
            Accent = pick(p.accent, 0x3f5359, 0xb09ba9), AccentFg = pick(p.accentFg, 0xf8f5f3, 0x141216),
            Danger = pick(p.danger, 0x8e3b38, 0xdf807d)
        };
    }
    [DllImport("dwmapi.dll")]
    static extern int DwmSetWindowAttribute(IntPtr hwnd, int attribute, ref int value, int size);
    static void ApplyFrame(IntPtr hwnd, Theme theme) {
        try {
            int dark = theme.Dark ? 1 : 0;
            if (DwmSetWindowAttribute(hwnd, 20, ref dark, 4) != 0)
                DwmSetWindowAttribute(hwnd, 19, ref dark, 4);
            int border = ColorTranslator.ToWin32(theme.Border);
            int caption = ColorTranslator.ToWin32(theme.Canvas);
            int text = ColorTranslator.ToWin32(theme.Fg);
            DwmSetWindowAttribute(hwnd, 34, ref border, 4);
            DwmSetWindowAttribute(hwnd, 35, ref caption, 4);
            DwmSetWindowAttribute(hwnd, 36, ref text, 4);
        } catch { /* 旧系统保留默认标题栏。 */ }
    }
    sealed class Request {
        public ThemePayload theme { get; set; }
        public string mode { get; set; }
        public string origin { get; set; }
        public string alias { get; set; }
        public string maskedAccount { get; set; }
        public string locale { get; set; }
        public string ownerHwnd { get; set; }
        public int timeoutMs { get; set; }
    }
    static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
    static string CanonicalIpv6(string text) {
        IPAddress address;
        if (String.IsNullOrEmpty(text) || !IPAddress.TryParse(text, out address)) return null;
        byte[] bytes = address.GetAddressBytes();
        if (bytes.Length != 16) return null;
        int[] groups = new int[8];
        for (int i = 0; i < 8; i++) groups[i] = (bytes[i * 2] << 8) | bytes[i * 2 + 1];
        int bestStart = -1, bestLength = 0;
        for (int i = 0; i < 8; ) {
            if (groups[i] != 0) { i++; continue; }
            int j = i;
            while (j < 8 && groups[j] == 0) j++;
            if (j - i > bestLength) { bestLength = j - i; bestStart = i; }
            i = j;
        }
        if (bestLength < 2) { bestStart = -1; bestLength = 0; }
        StringBuilder result = new StringBuilder();
        for (int i = 0; i < 8; i++) {
            if (i == bestStart) {
                result.Append("::");
                i += bestLength - 1;
                continue;
            }
            if (result.Length > 0 && result[result.Length - 1] != ':') result.Append(':');
            result.Append(groups[i].ToString("x", CultureInfo.InvariantCulture));
        }
        return result.ToString();
    }
    static string Origin(string value) {
        if (value != null && System.Text.RegularExpressions.Regex.IsMatch(value, @"\Aapp://[A-Za-z0-9][A-Za-z0-9._-]{0,131}\z")) {
            string token = value.Substring(6).ToLowerInvariant();
            if (token.EndsWith(".exe", StringComparison.Ordinal)) token = token.Substring(0, token.Length - 4);
            if (token.Length > 128 || token.Contains("..") || token.EndsWith(".exe", StringComparison.Ordinal) ||
                !System.Text.RegularExpressions.Regex.IsMatch(token, @"[a-z0-9]\z")) return null;
            return "app://" + token;
        }
        Uri uri;
        if (String.IsNullOrEmpty(value) || value.Length > 2048 ||
            !System.Text.RegularExpressions.Regex.IsMatch(value, @"\Ahttps://[^\s\\/?#@%]+\z", System.Text.RegularExpressions.RegexOptions.IgnoreCase) ||
            value.EndsWith(":") || !Uri.TryCreate(value, UriKind.Absolute, out uri) ||
            uri.Scheme != "https" || uri.HostNameType == UriHostNameType.Basic) return null;
        string host;
        if (uri.HostNameType == UriHostNameType.IPv6) {
            host = CanonicalIpv6(uri.IdnHost);
            if (host == null) return null;
            host = "[" + host + "]";
        } else {
            host = uri.IdnHost.ToLowerInvariant();
        }
        return "https://" + host + (uri.IsDefaultPort ? "" : ":" + uri.Port);
    }
    static IntPtr OwnerHandle(string raw) {
        ulong value;
        if (String.IsNullOrEmpty(raw) || !UInt64.TryParse(raw, NumberStyles.None, CultureInfo.InvariantCulture, out value) ||
            value == 0 || value > (ulong)Int64.MaxValue) return IntPtr.Zero;
        return new IntPtr(unchecked((long)value));
    }
    static int TimerInterval(int requested) {
        if (requested <= 0) return 120000;
        if (requested < 1000) return 1000;
        return requested > 120000 ? 120000 : requested;
    }
    static object Result(string origin, string alias, string username, string password, bool remember) {
        return new { status = "submitted", origin, alias, username, password, remember };
    }
    static string ReadRequest(TextReader input) {
        var text = new StringBuilder();
        for (;;) {
            int ch = input.Read();
            if (ch < 0 || ch == '\n' || ch == '\r') return text.ToString();
            if (text.Length >= 32768) return null;
            text.Append((char)ch);
        }
    }
    static object Show(Request req) {
        if (req == null || (req.origin ?? "").Length > 2048 || (req.alias ?? "").Length > 80 ||
            (req.maskedAccount ?? "").Length > 4096) return new { status = "failed" };
        bool add = req.mode == "add", temp = req.mode == "temporary";
        if (!add && ((req.mode != "replace" && !temp) || Origin(req.origin) == null || Origin(req.origin) != req.origin))
            return new { status = "failed" };
        Func<string,string,string> t = (zh,en) => req.locale == "en-US" ? en : zh;
        try { if (!SetProcessDpiAwarenessContext(new IntPtr(-4))) SetProcessDPIAware(); }
        catch (EntryPointNotFoundException) { SetProcessDPIAware(); }
        Application.EnableVisualStyles();
        Application.SetUnhandledExceptionMode(UnhandledExceptionMode.ThrowException);
        using (var form = new Form())
        using (var timer = new Timer())
        using (var watchOwner = new Timer { Interval = 250 }) {
            form.Text = add ? t("添加凭证","Add credential") : temp ? t("临时录入","Temporary credential") : t("重新录入","Replace credential");
            form.Font = new Font("Microsoft YaHei UI", 10);
            var theme = ResolveTheme(req.theme);
            form.BackColor = theme.Canvas;
            form.ForeColor = theme.Fg;
            form.HandleCreated += delegate { ApplyFrame(form.Handle, theme); };
            form.AutoScaleDimensions = new SizeF(96,96);
            form.AutoScaleMode = AutoScaleMode.Dpi;
            form.FormBorderStyle = FormBorderStyle.FixedDialog;
            form.MaximizeBox = form.MinimizeBox = false;
            int y = 16;
            Action<string> label = text => {
                form.Controls.Add(new Label { Text = text, Left = 24, Top = y, Width = 440, Height = 25, UseMnemonic = false });
                y += 26;
            };
            Func<string,string,int,TextBox> field = (title,value,max) => {
                label(title);
                var frame = new Panel { Left = 24, Top = y, Width = 440, Height = 34,
                    Padding = new Padding(1), BackColor = theme.Border };
                var inner = new Panel { Dock = DockStyle.Fill, BackColor = theme.InputBg };
                var box = new TextBox { Text = value ?? "", Left = 9, Top = 3, Width = 420, MaxLength = max,
                    BorderStyle = BorderStyle.None, BackColor = theme.InputBg, ForeColor = theme.Fg };
                box.Enter += delegate { frame.BackColor = theme.Accent; };
                box.Leave += delegate { frame.BackColor = theme.Border; };
                inner.Click += delegate { box.Focus(); };
                inner.Controls.Add(box);
                frame.Controls.Add(inner);
                form.Controls.Add(frame);
                y += 44;
                return box;
            };
            var site = field(t("绑定站点","Site"), req.origin ?? "", 2048);
            site.ReadOnly = !add;
            if (add) {
                form.Controls.Add(new Label { Text = "https://host[:port] | app://process", Left = 24, Top = y - 6,
                    Width = 440, Height = 22, ForeColor = theme.FgMuted, Font = new Font(form.Font.FontFamily, 9) });
                y += 20;
            }
            var alias = temp ? null : field(t("别名（可选）","Alias (optional)"), req.alias ?? "", 80);
            string masked = req.maskedAccount ?? "";
            var account = field(masked.Length == 0 ? t("账号","Account") : t("账号","Account") + "  " + masked, "", 4096);
            var password = field(req.mode == "replace" ? t("新密码","New password") : t("密码","Password"), "", 16384);
            password.UseSystemPasswordChar = true;
            var reveal = new CheckBox { Text = t("显示密码","Show password"), Left = 24, Top = y, AutoSize = true };
            reveal.CheckedChanged += delegate { password.UseSystemPasswordChar = !reveal.Checked; };
            form.Deactivate += delegate { reveal.Checked = false; };
            form.Controls.Add(reveal);
            y += 34;
            var remember = new CheckBox { Text = t("记住此账号和密码","Remember this account and password"), Left = 24, Top = y, AutoSize = true };
            if (temp) {
                form.Controls.Add(remember);
                y += 30;
                var hint = new Label { Left = 24, Top = y, Width = 440, Height = 54, ForeColor = theme.FgMuted };
                Action refresh = () => hint.Text = req.origin.StartsWith("app://", StringComparison.Ordinal)
                    ? (remember.Checked ? t("在本机加密保存。","Encrypted locally.")
                        : t("仅本次填入桌面应用，不保存到本机凭证库。","Filled once into the desktop app without saving locally."))
                    : remember.Checked
                    ? t("在本机加密保存，登录状态遵循浏览器设置。","Encrypted locally. Sign-in follows browser settings.")
                    : t("将在新临时页签填写，关闭后清除本次登录状态。","Filled in a temporary tab. Closing it clears this sign-in.");
                refresh();
                remember.CheckedChanged += delegate { refresh(); };
                form.Controls.Add(hint);
                y += 54;
            }
            var error = new Label { Left = 24, Top = y, Width = 440, Height = 58, ForeColor = theme.Danger };
            form.Controls.Add(error);
            y += 62;
            var ok = new Button { Text = temp ? t("填写","Fill") : t("保存","Save"), Left = 364, Top = y, Width = 100, Height = 36 };
            var cancel = new Button { Text = t("取消","Cancel"), Left = 250, Top = y, Width = 100, Height = 36, DialogResult = DialogResult.Cancel };
            ok.FlatStyle = cancel.FlatStyle = FlatStyle.Flat;
            ok.BackColor = theme.Accent;
            ok.ForeColor = theme.AccentFg;
            ok.FlatAppearance.BorderSize = 0;
            cancel.BackColor = theme.Surface;
            cancel.ForeColor = theme.Fg;
            cancel.FlatAppearance.BorderSize = 1;
            cancel.FlatAppearance.BorderColor = theme.Border;
            form.Controls.AddRange(new Control[] { cancel, ok });
            form.AcceptButton = ok;
            form.CancelButton = cancel;
            form.ClientSize = new Size(488, y + 56);
            object result = new { status = "cancelled" };
            var owner = new Owner { Handle = OwnerHandle(req.ownerHwnd) };
            bool owned = !owner.Handle.Equals(IntPtr.Zero) && IsWindow(owner.Handle);
            ok.Click += delegate {
                if (owned && !IsWindow(owner.Handle)) { form.Close(); return; }
                string origin = Origin(site.Text);
                if (origin == null || account.Text.Length == 0 || password.Text.Length == 0) {
                    error.Text = t("请填写精确 HTTPS 站点或 app:// 应用、账号和密码","Enter an exact HTTPS or app:// origin, account and password.");
                    return;
                }
                result = Result(origin, temp ? "" : alias.Text.Trim(), account.Text, password.Text, remember.Checked);
                form.DialogResult = DialogResult.OK;
            };
            timer.Interval = TimerInterval(req.timeoutMs);
            timer.Tick += delegate { result = new { status = "timeout" }; form.Close(); };
            watchOwner.Tick += delegate { if (!IsWindow(owner.Handle)) form.Close(); };
            form.Shown += delegate {
                if (owned) watchOwner.Start();
                else { form.Activate(); form.TopMost = false; }
                (add ? site : account).Focus();
                timer.Start();
            };
            if (owned) {
                form.StartPosition = FormStartPosition.CenterParent;
                form.ShowDialog(owner);
            } else {
                form.StartPosition = FormStartPosition.CenterScreen;
                // 只在初次显示时前置，允许用户切回其他应用。
                form.TopMost = true;
                form.ShowDialog();
            }
            return result;
        }
    }
    [STAThread] static int Main(string[] args) {
        using (var output = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false))) {
            try {
                if (args.Length == 1 && args[0] == "--self-check") {
                    string origin = Origin("https://EXAMPLE.invalid:443");
                    var data = Json.DeserializeObject(Json.Serialize(Result(origin,""," 名 "," abc ",false))) as System.Collections.Generic.Dictionary<string,object>;
                    bool preserved = (string)data["username"] == " 名 " && (string)data["password"] == " abc ";
                    Request parsed = Json.Deserialize<Request>("{\"mode\":\"bogus\",\"ownerHwnd\":\"18446744073709551615\"}");
                    bool ok = Origin("app://WeChat.exe") == "app://wechat" && Origin("app://notepad") == "app://notepad"
                        && Origin("app://a") == "app://a" && Origin("app://A") == "app://a" && Origin("app://foo.EXE") == "app://foo"
                        && Origin("app://" + new string('a', 128)) == "app://" + new string('a', 128)
                        && Origin("app://" + new string('a', 125) + ".exe") == "app://" + new string('a', 125)
                        && Origin("app://" + new string('a', 128) + ".exe") == "app://" + new string('a', 128)
                        && Origin("app://" + new string('a', 129) + ".exe") == null
                        && Origin("app://" + new string('a', 129)) == null
                        && Origin("app://") == null && Origin("app://.exe") == null && Origin("app://../evil") == null
                        && Origin("app://bad/path") == null && Origin("app://a\\b") == null && Origin("app://a..b") == null
                        && Origin("app://foo.") == null && Origin("app://a_") == null && Origin("app://a-") == null
                        && Origin("app://a.exe.exe") == null && Origin("app://a:1") == null && Origin("app://a%20b") == null
                        && preserved && origin == "https://example.invalid" && Origin("https://example.invalid/") == null && Origin("http://example.invalid") == null
                        && Origin("https://[0:0::1]:8443") == "https://[::1]:8443"
                        && Origin("https://例子.测试") == "https://xn--fsqu00a.xn--0zwm56d"
                        && parsed != null && parsed.ownerHwnd == "18446744073709551615"
                        && OwnerHandle(parsed.ownerHwnd).Equals(IntPtr.Zero)
                        && OwnerHandle("9001").Equals(new IntPtr(9001))
                        && OwnerHandle("0").Equals(IntPtr.Zero) && OwnerHandle("-1").Equals(IntPtr.Zero)
                        && OwnerHandle(null).Equals(IntPtr.Zero) && OwnerHandle("not-a-number").Equals(IntPtr.Zero);
                    var light = ResolveTheme(new ThemePayload { mode = "light" });
                    var dark = ResolveTheme(new ThemePayload { mode = "dark" });
                    var invalid = ResolveTheme(new ThemePayload { mode = "other", canvas = "#000000" });
                    bool themeSelfCheck = !light.Dark && dark.Dark && !invalid.Dark && invalid.Canvas == light.Canvas
                        && light.Canvas == Color.FromArgb(243,239,237) && dark.Canvas == Color.FromArgb(17,16,19)
                        && ParseHex("#3f5359", Color.Empty) == Color.FromArgb(63,83,89)
                        && ParseHex("#B09BA9", Color.Empty) == Color.FromArgb(176,155,169)
                        && ResolveTheme(Json.Deserialize<Request>("{\"theme\":{\"mode\":\"dark\",\"accent\":\"#123456\"}}").theme).Accent == Color.FromArgb(18,52,86);
                    foreach (string raw in new string[] { "#fff", "red", "#1234567", "#12345g", "", null, " #123456", "#123456\n", "#12345678", "javascript:", " " })
                        themeSelfCheck &= ParseHex(raw, light.Accent) == light.Accent;
                    ok &= themeSelfCheck;
                    output.WriteLine(Json.Serialize(new { ok, origin, preserved, themeSelfCheck }));
                    return ok ? 0 : 1;
                }
                using (var input = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false,true))) {
                    string line = ReadRequest(input);
                    if (String.IsNullOrEmpty(line)) {
                        output.WriteLine("{\"status\":\"failed\"}");
                        return 1;
                    }
                    output.WriteLine(Json.Serialize(Show(Json.Deserialize<Request>(line))));
                }
                return 0;
            } catch {
                output.WriteLine("{\"status\":\"failed\"}");
                return 1;
            }
        }
    }
}
