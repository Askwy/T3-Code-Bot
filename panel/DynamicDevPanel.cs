using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

internal sealed class DynamicDevPanel : Form
{
    private readonly WebView2 view = new WebView2();
    private readonly string directory = AppDomain.CurrentDomain.BaseDirectory;
    private static readonly string home = Path.GetFullPath(Environment.GetEnvironmentVariable("DYNAMIC_DEV_HOME") ??
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".t3", "dynamic-dev"));
    private static readonly string focus = Environment.GetEnvironmentVariable("DYNAMIC_DEV_FOCUS") ??
        "{\"type\":\"focus\",\"demo\":false}";
    private NamedPipeServerStream activations;
    private string pendingFocus = focus;
    private bool ready;
    private Process feed;
    private bool closing;

    [DllImport("user32.dll")]
    private static extern bool SetProcessDpiAwarenessContext(IntPtr context);

    [STAThread]
    public static void Main()
    {
        SetProcessDpiAwarenessContext(new IntPtr(-4));
        string scope = WindowsIdentity.GetCurrent().User.Value + "|" + Process.GetCurrentProcess().SessionId +
            "|" + home.TrimEnd(Path.DirectorySeparatorChar).ToUpperInvariant();
        // Never forward an activation between an unrestricted legacy window
        // and a project/identity-scoped bot window (or two different scopes).
        string viewer = Environment.GetEnvironmentVariable("DYNAMIC_DEV_PANEL_USER");
        string tag = Environment.GetEnvironmentVariable("DYNAMIC_DEV_PANEL_TAG");
        if (!String.IsNullOrEmpty(viewer) || !String.IsNullOrEmpty(tag)) {
            string root = Environment.GetEnvironmentVariable("DYNAMIC_DEV_ROOT");
            if (String.IsNullOrEmpty(viewer) || String.IsNullOrEmpty(tag) || String.IsNullOrEmpty(root)) return;
            scope += "|bot|" + viewer + "|" + tag + "|" + Path.GetFullPath(root).ToUpperInvariant() +
                "|" + Environment.GetEnvironmentVariable("DYNAMIC_DEV_PANEL_HOST");
        }
        string name;
        using (var hash = SHA256.Create()) {
            name = "DynamicDev-" + BitConverter.ToString(hash.ComputeHash(Encoding.UTF8.GetBytes(scope))).Replace("-", "");
        }
        using (var instance = new Mutex(false, @"Local\" + name)) {
            if (!TryOwn(instance)) {
                // A simultaneous first launch can own the mutex before its pipe is ready.
                if (Forward(name) || !TryOwn(instance)) return;
            }
            try {
                RunWindow(name);
            } finally {
                instance.ReleaseMutex();
            }
        }
    }

    private static bool TryOwn(Mutex instance)
    {
        try { return instance.WaitOne(0); }
        catch (AbandonedMutexException) { return true; }
    }

    private static bool Forward(string name)
    {
        try {
            using (var client = new NamedPipeClientStream(".", name, PipeDirection.Out)) {
                client.Connect(3500);
                var bytes = Encoding.UTF8.GetBytes(focus + "\n");
                client.Write(bytes, 0, bytes.Length);
                return true;
            }
        } catch (TimeoutException) { return false; }
          catch (IOException) { return false; }
    }

    private static void RunWindow(string name)
    {
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        using (var window = new DynamicDevPanel()) {
            window.Shown += delegate { window.Listen(name); };
            Application.Run(window);
        }
    }

    private async void Listen(string name)
    {
        while (!closing) {
            try {
                using (activations = new NamedPipeServerStream(name, PipeDirection.In, 1,
                    PipeTransmissionMode.Byte, PipeOptions.Asynchronous)) {
                    await activations.WaitForConnectionAsync();
                    using (var reader = new StreamReader(activations, Encoding.UTF8)) {
                        var message = await reader.ReadLineAsync();
                        if (closing || String.IsNullOrEmpty(message)) continue;
                        pendingFocus = message;
                    }
                }
                if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
                Activate();
                SendFocus();
            } catch (ObjectDisposedException) { return; }
              catch (IOException) { if (closing) return; }
        }
    }

    private void SendFocus()
    {
        if (!ready || closing || pendingFocus == null) return;
        view.CoreWebView2.PostWebMessageAsString(pendingFocus);
        pendingFocus = null;
    }

    public DynamicDevPanel()
    {
        Text = "bot · 开发协作面板";
        StartPosition = FormStartPosition.CenterScreen;
        AutoScaleMode = AutoScaleMode.Dpi;
        AutoScaleDimensions = new SizeF(96F, 96F);
        ClientSize = new Size(1000, 716);
        MinimumSize = new Size(390, 460);
        view.Dock = DockStyle.Fill;
        view.AllowExternalDrop = false;
        Controls.Add(view);
        Shown += Initialize;
        FormClosing += delegate {
            closing = true;
            if (activations != null) activations.Dispose();
            StopFeed();
        };
    }

    private async void Initialize(object sender, EventArgs eventArgs)
    {
        try {
            var environment = await CoreWebView2Environment.CreateAsync(null, Path.Combine(home, "webview"));
            if (closing) return;
            await view.EnsureCoreWebView2Async(environment);
            if (closing) return;
            var browser = view.CoreWebView2;
            browser.Settings.AreDefaultContextMenusEnabled = false;
            browser.Settings.AreDevToolsEnabled = false;
            browser.Settings.IsStatusBarEnabled = false;
            browser.Settings.AreBrowserAcceleratorKeysEnabled = false;
            browser.NewWindowRequested += (s, args) => args.Handled = true;
            browser.NavigationStarting += (s, args) => {
                if (args.Uri != "about:blank" && !args.Uri.StartsWith("data:text/html", StringComparison.OrdinalIgnoreCase))
                    args.Cancel = true;
            };
            browser.WebMessageReceived += Receive;
            string document = File.ReadAllText(Path.Combine(directory, "view.html"), Encoding.UTF8);
            browser.NavigateToString(document.Replace("<!--INITIAL-->", "{\"live\":true}"));
        } catch (Exception error) {
            if (!closing) MessageBox.Show(this, error.Message, "无法打开协作面板", MessageBoxButtons.OK, MessageBoxIcon.Error);
            Close();
        }
    }

    private void StartFeed()
    {
        var info = new ProcessStartInfo();
        info.FileName = Environment.GetEnvironmentVariable("DYNAMIC_DEV_NODE") ?? "node.exe";
        info.WorkingDirectory = Path.GetFullPath(Path.Combine(directory, ".."));
        info.Arguments = "--disable-warning=ExperimentalWarning src/panel-feed.mjs";
        info.CreateNoWindow = true;
        info.UseShellExecute = false;
        info.RedirectStandardInput = true;
        info.RedirectStandardOutput = true;
        info.RedirectStandardError = true;
        info.StandardOutputEncoding = Encoding.UTF8;
        var child = new Process { StartInfo = info };
        child.OutputDataReceived += (s, e) => {
            if (e.Data == null || closing || !IsHandleCreated) return;
            try {
                BeginInvoke(new Action(() => {
                    if (!closing && child == feed) view.CoreWebView2.PostWebMessageAsJson(e.Data);
                }));
            } catch (InvalidOperationException) { /* Window closed while data was in transit. */ }
        };
        child.Start();
        feed = child;
        child.BeginOutputReadLine();
        child.BeginErrorReadLine();
    }

    private void Receive(object sender, CoreWebView2WebMessageReceivedEventArgs args)
    {
        if (closing) return;
        string message = args.TryGetWebMessageAsString();
        if (message == "ready") {
            ready = true;
            SendFocus();
            return;
        }
        if (message == "pin" || message == "unpin") {
            TopMost = message == "pin";
            return;
        }
        if (message.Length > 65536 || message.Contains("\n") || message.Contains("\r")) return;
        try {
            if (feed == null || feed.HasExited) {
                StopFeed();
                StartFeed();
            }
            var input = Encoding.UTF8.GetBytes(message + "\n");
            feed.StandardInput.BaseStream.Write(input, 0, input.Length);
            feed.StandardInput.BaseStream.Flush();
        } catch (Exception) {
            StopFeed();
            view.CoreWebView2.PostWebMessageAsJson("{\"error\":\"无法读取本机数据，正在重试\"}");
        }
    }

    private void StopFeed()
    {
        var previous = feed;
        feed = null;
        if (previous == null) return;
        try {
            if (!previous.HasExited) {
                previous.StandardInput.Close();
                if (!previous.WaitForExit(750)) previous.Kill();
            }
        } catch (InvalidOperationException) { }
          catch (IOException) { }
        finally { previous.Dispose(); }
    }
}
