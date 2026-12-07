// Clinical Workstation Companion Helper v5 (Win7 / Win10 / Win11, single ~14KB .exe)
// Ultra-minimal zero-config tray bridge: all input modes are controlled solely from the Web UI.
// Supports PASTE:<id>:<b64> (CF_UNICODETEXT + Ctrl+V + restore clipboard) and
// TYPE:<id>:<b64> (Win32 SendInput KEYEVENTF_UNICODE for EMRs blocking Ctrl+V).

using System;
using System.Drawing;
using System.IO.Ports;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

namespace ClinicalHidHelper
{
    static class NativeMethods
    {
        public const uint INPUT_KEYBOARD = 1;
        public const uint KEYEVENTF_KEYUP = 0x0002;
        public const uint KEYEVENTF_UNICODE = 0x0004;
        public const ushort VK_CONTROL = 0x11;
        public const ushort VK_V = 0x56;
        public const ushort VK_RETURN = 0x0D;
        public const ushort VK_TAB = 0x09;

        [StructLayout(LayoutKind.Sequential)]
        public struct INPUT
        {
            public uint type;
            public InputUnion u;
        }

        [StructLayout(LayoutKind.Explicit)]
        public struct InputUnion
        {
            [FieldOffset(0)] public MOUSEINPUT mi;
            [FieldOffset(0)] public KEYBDINPUT ki;
            [FieldOffset(0)] public HARDWAREINPUT hi;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct MOUSEINPUT
        {
            public int dx, dy;
            public uint mouseData, dwFlags, time;
            public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct KEYBDINPUT
        {
            public ushort wVk, wScan;
            public uint dwFlags, time;
            public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct HARDWAREINPUT
        {
            public uint uMsg;
            public ushort wParamL, wParamH;
        }

        [DllImport("user32.dll", SetLastError = true)]
        public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool DestroyIcon(IntPtr hIcon);

        public static void SendCtrlV()
        {
            int sz = Marshal.SizeOf(typeof(INPUT));
            INPUT[] downCtrl = new INPUT[1];
            downCtrl[0].type = INPUT_KEYBOARD;
            downCtrl[0].u.ki.wVk = VK_CONTROL;
            SendInput(1, downCtrl, sz);
            Thread.Sleep(12);

            INPUT[] tapV = new INPUT[2];
            tapV[0].type = INPUT_KEYBOARD;
            tapV[0].u.ki.wVk = VK_V;
            tapV[1].type = INPUT_KEYBOARD;
            tapV[1].u.ki.wVk = VK_V;
            tapV[1].u.ki.dwFlags = KEYEVENTF_KEYUP;
            SendInput(2, tapV, sz);
            Thread.Sleep(12);

            INPUT[] upCtrl = new INPUT[1];
            upCtrl[0].type = INPUT_KEYBOARD;
            upCtrl[0].u.ki.wVk = VK_CONTROL;
            upCtrl[0].u.ki.dwFlags = KEYEVENTF_KEYUP;
            SendInput(1, upCtrl, sz);
        }

        public static void SendVkTap(ushort vk)
        {
            INPUT[] inputs = new INPUT[2];
            inputs[0].type = INPUT_KEYBOARD;
            inputs[0].u.ki.wVk = vk;
            inputs[1].type = INPUT_KEYBOARD;
            inputs[1].u.ki.wVk = vk;
            inputs[1].u.ki.dwFlags = KEYEVENTF_KEYUP;
            SendInput(2, inputs, Marshal.SizeOf(typeof(INPUT)));
        }

        public static void SendUnicodeText(string text)
        {
            if (string.IsNullOrEmpty(text)) return;
            int sz = Marshal.SizeOf(typeof(INPUT));
            INPUT[] batch = new INPUT[16];
            int count = 0;

            for (int i = 0; i < text.Length; i++)
            {
                char ch = text[i];
                if (ch == '\r') continue;
                if (ch == '\n' || ch == '\t')
                {
                    if (count > 0)
                    {
                        SendInput((uint)count, batch, sz);
                        count = 0;
                        Thread.Sleep(4);
                    }
                    SendVkTap(ch == '\n' ? VK_RETURN : VK_TAB);
                    Thread.Sleep(ch == '\n' ? 22 : 10);
                    continue;
                }
                batch[count] = default(INPUT);
                batch[count].type = INPUT_KEYBOARD;
                batch[count].u.ki.wScan = ch;
                batch[count].u.ki.dwFlags = KEYEVENTF_UNICODE;
                count++;

                batch[count] = default(INPUT);
                batch[count].type = INPUT_KEYBOARD;
                batch[count].u.ki.wScan = ch;
                batch[count].u.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
                count++;

                if (count >= 16)
                {
                    SendInput((uint)count, batch, sz);
                    count = 0;
                    Thread.Sleep(4);
                }
            }
            if (count > 0) SendInput((uint)count, batch, sz);
        }
    }

    // Hidden non-activating STA dispatcher so incoming records never steal focus from HIS/EMR
    sealed class HiddenDispatcher : NativeWindow, IDisposable
    {
        public Control SyncControl;

        public HiddenDispatcher()
        {
            SyncControl = new Control();
            SyncControl.CreateControl();
            CreateParams cp = new CreateParams();
            cp.Caption = "ClinicalHidHelperSta";
            cp.ExStyle = 0x08000000 | 0x00000080; // WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW
            CreateHandle(cp);
        }

        public void Dispose()
        {
            try { if (Handle != IntPtr.Zero) DestroyHandle(); } catch { }
            try { if (SyncControl != null) SyncControl.Dispose(); } catch { }
        }
    }

    sealed class HelperAppContext : ApplicationContext
    {
        private readonly NotifyIcon _tray;
        private readonly ToolStripMenuItem _statusItem;
        private readonly ToolStripMenuItem _lastItem;
        private readonly HiddenDispatcher _dispatcher;
        private IntPtr _currentIconHandle = IntPtr.Zero;

        private volatile bool _running = true;
        private readonly Thread _worker;

        private SerialPort _activePort = null;
        private readonly object _portLock = new object();

        // Reusable clipboard-restore timer to prevent race overwrites on rapid back-to-back pastes
        private System.Windows.Forms.Timer _restoreTimer = null;
        private string _savedClipboard = null;
        private bool _hasSavedClipboard = false;

        public HelperAppContext()
        {
            _dispatcher = new HiddenDispatcher();

            _statusItem = new ToolStripMenuItem("状态：正在自动连接病历键盘…");
            _statusItem.Enabled = false;
            _lastItem = new ToolStripMenuItem("最近接收：暂无");
            _lastItem.Enabled = false;

            var exitItem = new ToolStripMenuItem("退出");
            exitItem.Click += (s, e) => ExitCleanly();

            var menu = new ContextMenuStrip();
            menu.Items.Add(_statusItem);
            menu.Items.Add(_lastItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(exitItem);

            _tray = new NotifyIcon();
            SetTrayIcon(false);
            _tray.Text = "病历键盘助手（等待连接）";
            _tray.ContextMenuStrip = menu;
            _tray.Visible = true;

            _worker = new Thread(SerialLoop);
            _worker.IsBackground = true;
            _worker.Start();
        }

        private void SetTrayIcon(bool connected)
        {
            using (var bmp = new Bitmap(32, 32))
            using (var g = Graphics.FromImage(bmp))
            {
                g.Clear(Color.Transparent);
                using (var bg = new SolidBrush(connected ? Color.FromArgb(69, 175, 42) : Color.FromArgb(120, 134, 146)))
                    g.FillRectangle(bg, 2, 2, 28, 28);
                using (var fg = new SolidBrush(Color.White))
                {
                    g.FillRectangle(fg, 13, 7, 6, 18);
                    g.FillRectangle(fg, 7, 13, 18, 6);
                }
                IntPtr newHIcon = bmp.GetHicon();
                Icon oldIcon = _tray.Icon;
                IntPtr oldHIcon = _currentIconHandle;
                _tray.Icon = Icon.FromHandle(newHIcon);
                _currentIconHandle = newHIcon;
                if (oldIcon != null) oldIcon.Dispose();
                if (oldHIcon != IntPtr.Zero) NativeMethods.DestroyIcon(oldHIcon);
            }
        }

        private void RunOnUi(Action action)
        {
            if (!_running || _dispatcher.SyncControl == null || _dispatcher.SyncControl.IsDisposed) return;
            try
            {
                if (_dispatcher.SyncControl.InvokeRequired) _dispatcher.SyncControl.BeginInvoke(action);
                else action();
            }
            catch { }
        }

        private void UpdateConnectionUi(string portName)
        {
            RunOnUi(() =>
            {
                bool ok = !string.IsNullOrEmpty(portName);
                _statusItem.Text = ok ? "状态：已连接（" + portName + "）" : "状态：等待插入病历键盘…";
                _tray.Text = ok ? "病历键盘助手 · 已连接 " + portName : "病历键盘助手 · 等待连接";
                SetTrayIcon(ok);
            });
        }

        private void UpdateLastTextUi(string text)
        {
            string snippet = text.Replace("\r", "").Replace("\n", " ");
            if (snippet.Length > 18) snippet = snippet.Substring(0, 18) + "…";
            RunOnUi(() => { _lastItem.Text = "最近接收：" + snippet + "（" + text.Length + "字）"; });
        }

        private void InjectText(string text, bool unicodeType)
        {
            if (string.IsNullOrEmpty(text)) return;
            string normalized = text.Replace("\r\n", "\n").Replace("\r", "\n").Replace("\n", "\r\n");

            if (unicodeType)
            {
                NativeMethods.SendUnicodeText(normalized);
                UpdateLastTextUi(text);
                return;
            }

            using (var done = new ManualResetEvent(false))
            {
                RunOnUi(() =>
                {
                    try
                    {
                        if (_restoreTimer != null) _restoreTimer.Stop();
                        if (!_hasSavedClipboard && Clipboard.ContainsText())
                        {
                            _savedClipboard = Clipboard.GetText();
                            _hasSavedClipboard = true;
                        }
                        bool setOk = false;
                        for (int tries = 0; tries < 5 && !setOk; tries++)
                        {
                            try
                            {
                                Clipboard.SetDataObject(normalized, true, 5, 25);
                                setOk = true;
                            }
                            catch { Thread.Sleep(25); }
                        }
                        if (setOk)
                        {
                            Thread.Sleep(25);
                            NativeMethods.SendCtrlV();
                            UpdateLastTextUi(text);
                            if (_hasSavedClipboard && _savedClipboard != null)
                            {
                                if (_restoreTimer == null)
                                {
                                    _restoreTimer = new System.Windows.Forms.Timer();
                                    _restoreTimer.Interval = 450;
                                    _restoreTimer.Tick += (s2, e2) =>
                                    {
                                        _restoreTimer.Stop();
                                        string val = _savedClipboard;
                                        _savedClipboard = null;
                                        _hasSavedClipboard = false;
                                        if (val != null)
                                        {
                                            try { Clipboard.SetDataObject(val, true, 3, 20); } catch { }
                                        }
                                    };
                                }
                                _restoreTimer.Start();
                            }
                        }
                        else
                        {
                            NativeMethods.SendUnicodeText(normalized);
                            UpdateLastTextUi(text);
                        }
                    }
                    catch
                    {
                        NativeMethods.SendUnicodeText(normalized);
                        UpdateLastTextUi(text);
                    }
                    finally
                    {
                        done.Set();
                    }
                });
                done.WaitOne(5000);
            }
        }

        private SerialPort TryProbePort(string portName)
        {
            SerialPort sp = null;
            try
            {
                sp = new SerialPort(portName, 115200, Parity.None, 8, StopBits.One);
                sp.Encoding = Encoding.UTF8;
                sp.NewLine = "\n";
                sp.ReadBufferSize = 131072;
                sp.WriteBufferSize = 16384;
                sp.DtrEnable = true;
                sp.RtsEnable = false;
                sp.ReadTimeout = 200;
                sp.WriteTimeout = 300;
                sp.Open();
                Thread.Sleep(35);
                sp.DiscardInBuffer();
                sp.Write("PING\n");

                int startTick = Environment.TickCount;
                while (unchecked(Environment.TickCount - startTick) < 350 && _running)
                {
                    try
                    {
                        string line = sp.ReadLine().Trim();
                        if (line.StartsWith("PONG:CLINICAL-HID")) return sp;
                    }
                    catch (TimeoutException) { }
                }
                sp.Close();
                sp.Dispose();
            }
            catch
            {
                if (sp != null)
                {
                    try { sp.Close(); } catch { }
                    try { sp.Dispose(); } catch { }
                }
            }
            return null;
        }

        private void SerialLoop()
        {
            var sb = new StringBuilder(4096);
            string lastKnownPort = null;

            while (_running)
            {
                SerialPort port = null;
                if (!string.IsNullOrEmpty(lastKnownPort)) port = TryProbePort(lastKnownPort);

                if (port == null)
                {
                    string[] names;
                    try { names = SerialPort.GetPortNames(); }
                    catch { names = new string[0]; }
                    Array.Sort(names);
                    for (int idx = names.Length - 1; idx >= 0 && _running; idx--)
                    {
                        if (names[idx] == lastKnownPort) continue;
                        port = TryProbePort(names[idx]);
                        if (port != null) break;
                    }
                }

                if (port == null)
                {
                    UpdateConnectionUi(null);
                    for (int i = 0; i < 12 && _running; i++) Thread.Sleep(100);
                    continue;
                }

                lastKnownPort = port.PortName;
                lock (_portLock) { _activePort = port; }
                UpdateConnectionUi(port.PortName);

                try
                {
                    port.ReadTimeout = 250;
                    sb.Length = 0;
                    int lastPing = Environment.TickCount;
                    int lastRx = Environment.TickCount;

                    while (_running && port.IsOpen)
                    {
                        try
                        {
                            string chunk = port.ReadExisting();
                            if (!string.IsNullOrEmpty(chunk))
                            {
                                lastRx = Environment.TickCount;
                                sb.Append(chunk);
                                string cur = sb.ToString();
                                int startIdx = 0, nl;
                                while ((nl = cur.IndexOf('\n', startIdx)) >= 0)
                                {
                                    string line = cur.Substring(startIdx, nl - startIdx).Trim('\r', '\n', ' ');
                                    startIdx = nl + 1;
                                    HandleBoardLine(port, line);
                                }
                                if (startIdx > 0) sb.Remove(0, startIdx);
                                else if (sb.Length > 262144) sb.Length = 0;
                            }
                            else
                            {
                                Thread.Sleep(12);
                            }

                            int nowTick = Environment.TickCount;
                            if (unchecked(nowTick - lastPing) > 4000)
                            {
                                lastPing = nowTick;
                                port.Write("PING\n");
                            }
                            if (unchecked(nowTick - lastRx) > 13000)
                            {
                                break; // Re-probe if board stalled after OS sleep/resume
                            }
                        }
                        catch (TimeoutException) { }
                    }
                }
                catch { }
                finally
                {
                    lock (_portLock) { _activePort = null; }
                    try { port.Close(); } catch { }
                    try { port.Dispose(); } catch { }
                    UpdateConnectionUi(null);
                }

                for (int i = 0; i < 8 && _running; i++) Thread.Sleep(100);
            }
        }

        private void HandleBoardLine(SerialPort port, string line)
        {
            if (string.IsNullOrEmpty(line)) return;
            bool isPaste = line.StartsWith("PASTE:");
            bool isType = !isPaste && line.StartsWith("TYPE:");
            if (!isPaste && !isType) return;

            int prefixLen = isPaste ? 6 : 5;
            int c1 = line.IndexOf(':', prefixLen);
            if (c1 <= prefixLen) return;
            string msgId = line.Substring(prefixLen, c1 - prefixLen);
            string b64 = line.Substring(c1 + 1);
            try
            {
                byte[] raw = Convert.FromBase64String(b64);
                string text = Encoding.UTF8.GetString(raw);
                InjectText(text, isType);
                port.Write("HELPER_OK:" + msgId + "\n");
            }
            catch
            {
                try { port.Write("HELPER_ERR:" + msgId + "\n"); } catch { }
            }
        }

        private void ExitCleanly()
        {
            _running = false;
            lock (_portLock)
            {
                if (_activePort != null)
                {
                    try { _activePort.Close(); } catch { }
                }
            }
            if (_restoreTimer != null)
            {
                try { _restoreTimer.Stop(); _restoreTimer.Dispose(); } catch { }
                _restoreTimer = null;
            }
            _tray.Visible = false;
            Icon oldIcon = _tray.Icon;
            _tray.Dispose();
            if (oldIcon != null) oldIcon.Dispose();
            if (_currentIconHandle != IntPtr.Zero)
            {
                NativeMethods.DestroyIcon(_currentIconHandle);
                _currentIconHandle = IntPtr.Zero;
            }
            _dispatcher.Dispose();
            ExitThread();
        }
    }

    static class Program
    {
        [STAThread]
        static void Main()
        {
            bool createdNew;
            using (var mutex = new Mutex(true, "Local\\ClinicalWorkstationHidHelperV5", out createdNew))
            {
                if (!createdNew) return;
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Application.Run(new HelperAppContext());
            }
        }
    }
}
