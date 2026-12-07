// Clinical Workstation Companion Helper v4 (Win7 / Win10 / Win11, zero dependencies, single ~16KB .exe)
// Embedded directly inside ESP32-S3's built-in Read-Only USB Flash Drive (USBMSC) AND offline package.
// Receives UTF-8 medical records from ESP32-S3 USB-CDC Serial and injects directly via Win32
// CF_UNICODETEXT Clipboard + Ctrl+V OR SendInput(KEYEVENTF_UNICODE), 100% immune to Chinese IMEs.

using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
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
        public const ushort VK_SHIFT = 0x10;
        public const ushort VK_MENU = 0x12;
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
            public int dx;
            public int dy;
            public uint mouseData;
            public uint dwFlags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct KEYBDINPUT
        {
            public ushort wVk;
            public ushort wScan;
            public uint dwFlags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct HARDWAREINPUT
        {
            public uint uMsg;
            public ushort wParamL;
            public ushort wParamH;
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
            for (int i = 0; i < text.Length; i++)
            {
                char ch = text[i];
                if (ch == '\r') continue;
                if (ch == '\n')
                {
                    SendVkTap(VK_RETURN);
                    Thread.Sleep(22);
                    continue;
                }
                if (ch == '\t')
                {
                    SendVkTap(VK_TAB);
                    Thread.Sleep(10);
                    continue;
                }
                INPUT[] inputs = new INPUT[2];
                inputs[0].type = INPUT_KEYBOARD;
                inputs[0].u.ki.wScan = ch;
                inputs[0].u.ki.dwFlags = KEYEVENTF_UNICODE;
                inputs[1].type = INPUT_KEYBOARD;
                inputs[1].u.ki.wScan = ch;
                inputs[1].u.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
                SendInput(2, inputs, sz);
                if ((i & 7) == 7) Thread.Sleep(4);
            }
        }
    }

    // Hidden message-only STA dispatcher window that NEVER steals focus from HIS/EMR
    sealed class HiddenDispatcher : NativeWindow, IDisposable
    {
        private delegate void ActionDelegate();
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
        private readonly ToolStripMenuItem _modePasteItem;
        private readonly ToolStripMenuItem _modeUnicodeItem;
        private readonly ToolStripMenuItem _restoreClipItem;
        private readonly HiddenDispatcher _dispatcher;
        private IntPtr _currentIconHandle = IntPtr.Zero;

        private volatile bool _running = true;
        private volatile bool _useUnicodeTyping = false;
        private volatile bool _restoreClipboard = true;
        private readonly Thread _worker;

        private string _connectedPort = null;
        private SerialPort _activePort = null;
        private readonly object _portLock = new object();

        public HelperAppContext()
        {
            _dispatcher = new HiddenDispatcher();

            _statusItem = new ToolStripMenuItem("状态：正在自动查找 ESP32-S3 病历键盘…");
            _statusItem.Enabled = false;
            _lastItem = new ToolStripMenuItem("最近接收：暂无");
            _lastItem.Enabled = false;

            _modePasteItem = new ToolStripMenuItem("上屏方式：极速剪贴板粘贴（默认 · 0.1秒秒贴）");
            _modePasteItem.Checked = true;
            _modePasteItem.Click += (s, e) => SetInjectMode(false);

            _modeUnicodeItem = new ToolStripMenuItem("上屏方式：原生 Unicode 逐字注入（兼容禁粘贴 HIS）");
            _modeUnicodeItem.Checked = false;
            _modeUnicodeItem.Click += (s, e) => SetInjectMode(true);

            _restoreClipItem = new ToolStripMenuItem("粘贴后自动恢复原剪贴板文本");
            _restoreClipItem.Checked = true;
            _restoreClipItem.Click += (s, e) =>
            {
                _restoreClipboard = !_restoreClipboard;
                _restoreClipItem.Checked = _restoreClipboard;
            };

            var testItem = new ToolStripMenuItem("本机测试上屏（3秒后输出测试字）");
            testItem.Click += (s, e) =>
            {
                ShowBalloon("本机测试", "请在 3 秒内把光标点进记事本 / 微信 / Word / HIS 输入框…");
                ThreadPool.QueueUserWorkItem(_ =>
                {
                    Thread.Sleep(3000);
                    InjectTextOnSta("中文测试ABC123，。体温38.5℃，BP 126/78mmHg。");
                });
            };

            var exitItem = new ToolStripMenuItem("退出病历键盘助手");
            exitItem.Click += (s, e) => ExitCleanly();

            var menu = new ContextMenuStrip();
            menu.Items.Add(_statusItem);
            menu.Items.Add(_lastItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(_modePasteItem);
            menu.Items.Add(_modeUnicodeItem);
            menu.Items.Add(_restoreClipItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(testItem);
            menu.Items.Add(exitItem);

            _tray = new NotifyIcon();
            SetTrayIcon(false);
            _tray.Text = "临床工作站 · 病历键盘助手（等待连接）";
            _tray.ContextMenuStrip = menu;
            _tray.Visible = true;
            _tray.DoubleClick += (s, e) =>
            {
                string msg = _connectedPort != null
                    ? "已连接病历键盘（" + _connectedPort + "），当前模式：" + (_useUnicodeTyping ? "Unicode 逐字注入" : "极速剪贴板秒贴")
                    : "未检测到 ESP32-S3 病历键盘，请将开发板左侧 USB 口插入电脑。";
                ShowBalloon("病历键盘助手", msg);
            };

            ShowBalloon("病历键盘助手已启动", "正在后台自动识别 ESP32-S3 病历键盘，微软拼音/搜狗输入法无需切换。");

            _worker = new Thread(SerialLoop);
            _worker.IsBackground = true;
            _worker.Start();
        }

        private void SetInjectMode(bool unicodeTyping)
        {
            _useUnicodeTyping = unicodeTyping;
            _modePasteItem.Checked = !unicodeTyping;
            _modeUnicodeItem.Checked = unicodeTyping;
        }

        // Fix GDI HICON leak: properly destroy previous native icon handle on state change
        private void SetTrayIcon(bool connected)
        {
            using (var bmp = new Bitmap(32, 32))
            using (var g = Graphics.FromImage(bmp))
            {
                g.Clear(Color.Transparent);
                using (var bg = new SolidBrush(connected ? Color.FromArgb(69, 175, 42) : Color.FromArgb(120, 134, 146)))
                {
                    g.FillRectangle(bg, 2, 2, 28, 28);
                }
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

        private void ShowBalloon(string title, string text)
        {
            RunOnUi(() =>
            {
                try
                {
                    _tray.BalloonTipTitle = title;
                    _tray.BalloonTipText = text;
                    _tray.ShowBalloonTip(2200);
                }
                catch { }
            });
        }

        private void UpdateConnectionUi(string portName)
        {
            _connectedPort = portName;
            RunOnUi(() =>
            {
                bool ok = !string.IsNullOrEmpty(portName);
                _statusItem.Text = ok
                    ? "状态：已连接病历键盘（" + portName + "）"
                    : "状态：等待插入 ESP32-S3 病历键盘…";
                _tray.Text = ok
                    ? "病历键盘助手 · 已连接 " + portName
                    : "病历键盘助手 · 等待插入设备";
                SetTrayIcon(ok);
            });
        }

        private void UpdateLastTextUi(string text)
        {
            string snippet = text.Replace("\r", "").Replace("\n", " ");
            if (snippet.Length > 18) snippet = snippet.Substring(0, 18) + "…";
            RunOnUi(() =>
            {
                _lastItem.Text = "最近接收：" + snippet + "（" + text.Length + "字）";
            });
        }

        private void InjectTextOnSta(string text)
        {
            if (string.IsNullOrEmpty(text)) return;
            string normalized = text.Replace("\r\n", "\n").Replace("\r", "\n").Replace("\n", "\r\n");

            if (_useUnicodeTyping)
            {
                NativeMethods.SendUnicodeText(normalized);
                UpdateLastTextUi(text);
                return;
            }

            using (var done = new ManualResetEvent(false))
            {
                RunOnUi(() =>
                {
                    string prevText = null;
                    bool hadText = false;
                    try
                    {
                        if (_restoreClipboard && Clipboard.ContainsText())
                        {
                            prevText = Clipboard.GetText();
                            hadText = true;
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
                            if (_restoreClipboard && hadText && prevText != null)
                            {
                                string restoreVal = prevText;
                                var t = new System.Windows.Forms.Timer();
                                t.Interval = 450;
                                t.Tick += (s2, e2) =>
                                {
                                    t.Stop();
                                    t.Dispose();
                                    try { Clipboard.SetDataObject(restoreVal, true, 3, 20); } catch { }
                                };
                                t.Start();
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
                sp.ReadBufferSize = 131072; // 128KB RX buffer: prevents overflow on very long clinical records
                sp.WriteBufferSize = 16384;
                sp.DtrEnable = true;
                sp.RtsEnable = false;
                sp.ReadTimeout = 220;
                sp.WriteTimeout = 300;
                sp.Open();
                Thread.Sleep(40);
                sp.DiscardInBuffer();
                sp.Write("PING\n");

                int startTick = Environment.TickCount;
                while (unchecked(Environment.TickCount - startTick) < 380 && _running)
                {
                    try
                    {
                        string line = sp.ReadLine().Trim();
                        if (line.StartsWith("PONG:CLINICAL-HID"))
                        {
                            return sp;
                        }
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

                // Fast-path: probe last known port first, then higher-numbered USB COM ports first
                if (!string.IsNullOrEmpty(lastKnownPort))
                {
                    port = TryProbePort(lastKnownPort);
                }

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
                ShowBalloon("已连接病历键盘", "已自动识别 " + port.PortName + "，可在任意中文输入法下 0.1 秒秒贴病历。");

                try
                {
                    port.ReadTimeout = 250;
                    sb.Length = 0;
                    int lastPing = Environment.TickCount;

                    while (_running && port.IsOpen)
                    {
                        try
                        {
                            string chunk = port.ReadExisting();
                            if (!string.IsNullOrEmpty(chunk))
                            {
                                sb.Append(chunk);
                                string cur = sb.ToString();
                                int startIdx = 0;
                                int nl;
                                while ((nl = cur.IndexOf('\n', startIdx)) >= 0)
                                {
                                    string line = cur.Substring(startIdx, nl - startIdx).Trim('\r', '\n', ' ');
                                    startIdx = nl + 1;
                                    HandleBoardLine(port, line);
                                }
                                if (startIdx > 0)
                                {
                                    sb.Remove(0, startIdx);
                                }
                                else if (sb.Length > 262144)
                                {
                                    sb.Length = 0; // Guard against malformed unbounded stream
                                }
                            }
                            else
                            {
                                Thread.Sleep(12);
                            }

                            if (unchecked(Environment.TickCount - lastPing) > 4000)
                            {
                                lastPing = Environment.TickCount;
                                port.Write("PING\n");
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
            if (line.StartsWith("PASTE:"))
            {
                int c1 = line.IndexOf(':', 6);
                if (c1 <= 6) return;
                string msgId = line.Substring(6, c1 - 6);
                string b64 = line.Substring(c1 + 1);
                try
                {
                    byte[] raw = Convert.FromBase64String(b64);
                    string text = Encoding.UTF8.GetString(raw);
                    InjectTextOnSta(text);
                    port.Write("HELPER_OK:" + msgId + "\n");
                }
                catch
                {
                    try { port.Write("HELPER_ERR:" + msgId + "\n"); } catch { }
                }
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
            using (var mutex = new Mutex(true, "Local\\ClinicalWorkstationHidHelperV4", out createdNew))
            {
                if (!createdNew)
                {
                    MessageBox.Show("「病历键盘助手」已在电脑右下角托盘运行，无需重复打开。", "临床工作站", MessageBoxButtons.OK, MessageBoxIcon.Information);
                    return;
                }
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Application.Run(new HelperAppContext());
            }
        }
    }
}
