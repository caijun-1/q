// Q v1.0.0 原生极简高清安装 & 卸载向导（Per-Monitor V2 DPI · 零 AI 味 · 秒开响应）
using System;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media;
using System.Windows.Media.Effects;
using System.Windows.Media.Imaging;
using System.Windows.Shapes;
using Microsoft.Win32;

namespace QSetupUI
{
    public static class Program
    {
        public const string AppName = "Q";
        public const string DisplayName = "Q";
        public const string Version = "1.0.0";
        public const string Publisher = "Q Team";
        public const string UninstallRegKey = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\Q";

        [STAThread]
        public static void Main(string[] args)
        {
            bool isUninstall = false;
            string payloadZip = "";
            string targetDirArg = "";

            for (int i = 0; i < args.Length; i++)
            {
                string a = args[i] ?? "";
                if (a.Equals("--uninstall", StringComparison.OrdinalIgnoreCase) ||
                    a.Equals("/uninstall", StringComparison.OrdinalIgnoreCase))
                {
                    isUninstall = true;
                }
                else if (a.Equals("--payload", StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length)
                {
                    payloadZip = args[++i];
                }
                else if (a.Equals("--dir", StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length)
                {
                    targetDirArg = args[++i];
                }
            }

            string exeDir = AppDomain.CurrentDomain.BaseDirectory;
            if (!isUninstall && string.IsNullOrEmpty(payloadZip))
            {
                string candidate = System.IO.Path.Combine(exeDir, "app.zip");
                if (File.Exists(candidate)) payloadZip = candidate;
            }
            if (!isUninstall && string.IsNullOrEmpty(payloadZip) &&
                System.IO.Path.GetFileName(Assembly.GetExecutingAssembly().Location)
                    .IndexOf("Uninstall", StringComparison.OrdinalIgnoreCase) >= 0)
            {
                isUninstall = true;
            }

            // 卸载时自动复制到临时目录运行，避免锁定安装目录
            if (isUninstall && string.IsNullOrEmpty(targetDirArg))
            {
                string selfExe = Assembly.GetExecutingAssembly().Location;
                string tempDir = System.IO.Path.Combine(System.IO.Path.GetTempPath(), "Q-Uninst-" + Guid.NewGuid().ToString("N").Substring(0, 6));
                try
                {
                    Directory.CreateDirectory(tempDir);
                    string tempExe = System.IO.Path.Combine(tempDir, "UninstallQ.exe");
                    File.Copy(selfExe, tempExe, true);
                    Process.Start(new ProcessStartInfo
                    {
                        FileName = tempExe,
                        Arguments = "--uninstall --dir \"" + exeDir.TrimEnd('\\') + "\"",
                        UseShellExecute = false
                    });
                    return;
                }
                catch
                {
                    targetDirArg = exeDir.TrimEnd('\\');
                }
            }

            var app = new Application();
            app.ShutdownMode = ShutdownMode.OnMainWindowClose;
            app.Run(new SetupWindow(isUninstall, payloadZip, targetDirArg));
        }
    }

    public class SetupWindow : Window
    {
        private readonly bool _isUninstall;
        private readonly string _payloadZip;
        private string _installDir;
        private bool _createDesktopShortcut = true;
        private bool _createStartMenuShortcut = true;
        private bool _purgeUserData = false;
        private bool _isBusy = false;

        private Grid _body;
        private Border _progressTrack;
        private Border _progressFill;
        private TextBlock _progressPctText;
        private TextBlock _progressStepText;
        private TextBox _pathBox;
        private TextBlock _spaceHint;
        private long _lastUiTick = 0;

        private static Color Hex(string hex) { return (Color)ColorConverter.ConvertFromString(hex); }
        private static SolidColorBrush BrushOf(string hex)
        {
            var b = new SolidColorBrush(Hex(hex));
            b.Freeze();
            return b;
        }

        // 清爽浅色暖米白 × 暖陶土（与 Q 浅色桌面端完全统一）
        private readonly Brush _bg = BrushOf("#FAF9F5");
        private readonly Brush _panel = BrushOf("#F2F0E9");
        private readonly Brush _panelHover = BrushOf("#E8E5DC");
        private readonly Brush _inputBg = BrushOf("#FFFFFF");
        private readonly Brush _border = BrushOf("#E3E0D6");
        private readonly Brush _borderStrong = BrushOf("#CFCBC0");
        private readonly Brush _text = BrushOf("#141413");
        private readonly Brush _text2 = BrushOf("#4A4843");
        private readonly Brush _text3 = BrushOf("#78756E");
        private readonly Brush _brand = BrushOf("#D97757");
        private readonly Brush _brandHover = BrushOf("#C96442");
        private readonly Brush _danger = BrushOf("#C94A45");
        private readonly Brush _dangerHover = BrushOf("#B23E39");
        private readonly Brush _ok = BrushOf("#2F7A52");

        public SetupWindow(bool isUninstall, string payloadZip, string targetDirArg)
        {
            _isUninstall = isUninstall;
            _payloadZip = payloadZip ?? "";
            _installDir = !string.IsNullOrEmpty(targetDirArg)
                ? targetDirArg
                : System.IO.Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs", "Q");

            Title = _isUninstall ? "卸载 Q" : "安装 Q";
            Width = 512;
            Height = 368;
            WindowStartupLocation = WindowStartupLocation.CenterScreen;
            WindowStyle = WindowStyle.None;
            AllowsTransparency = true;
            Background = Brushes.Transparent;
            ResizeMode = ResizeMode.NoResize;
            UseLayoutRounding = true;
            SnapsToDevicePixels = true;
            FontFamily = new FontFamily("Microsoft YaHei UI, Segoe UI");
            TextOptions.SetTextFormattingMode(this, TextFormattingMode.Ideal);
            TextOptions.SetTextRenderingMode(this, TextRenderingMode.ClearType);

            BuildShell();
            if (_isUninstall) ShowUninstallView();
            else ShowInstallView();
        }

        private BitmapImage LoadLogo()
        {
            try
            {
                using (var stream = Assembly.GetExecutingAssembly().GetManifestResourceStream("logo-512.png"))
                {
                    if (stream == null) return null;
                    var bmp = new BitmapImage();
                    bmp.BeginInit();
                    bmp.StreamSource = stream;
                    bmp.CacheOption = BitmapCacheOption.OnLoad;
                    bmp.DecodePixelWidth = 192;
                    bmp.EndInit();
                    bmp.Freeze();
                    return bmp;
                }
            }
            catch { return null; }
        }

        private static System.Windows.Shapes.Path MakeIcon(string data, Brush stroke, double size = 12, double thickness = 1.65)
        {
            return new System.Windows.Shapes.Path
            {
                Data = Geometry.Parse(data),
                Stroke = stroke,
                StrokeThickness = thickness,
                StrokeStartLineCap = PenLineCap.Round,
                StrokeEndLineCap = PenLineCap.Round,
                StrokeLineJoin = PenLineJoin.Round,
                Width = size,
                Height = size,
                Stretch = Stretch.Uniform,
                HorizontalAlignment = HorizontalAlignment.Center,
                VerticalAlignment = VerticalAlignment.Center
            };
        }

        private void BuildShell()
        {
            // 轻量外边距 + 轻量阴影（兼顾精致圆角与 60fps 极速渲染）
            var outer = new Grid { Margin = new Thickness(14) };

            var card = new Border
            {
                CornerRadius = new CornerRadius(14),
                Background = _bg,
                BorderBrush = _border,
                BorderThickness = new Thickness(1),
                Effect = new DropShadowEffect
                {
                    Color = Hex("#141413"),
                    BlurRadius = 16,
                    ShadowDepth = 4,
                    Opacity = 0.16
                }
            };

            var root = new Grid();
            root.RowDefinitions.Add(new RowDefinition { Height = new GridLength(42) });
            root.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });

            // 极简可拖拽标题栏
            var topBar = new Grid { Background = Brushes.Transparent };
            topBar.MouseLeftButtonDown += (s, e) =>
            {
                if (e.ButtonState == MouseButtonState.Pressed) DragMove();
            };

            var winBtns = new StackPanel
            {
                Orientation = Orientation.Horizontal,
                HorizontalAlignment = HorizontalAlignment.Right,
                VerticalAlignment = VerticalAlignment.Center,
                Margin = new Thickness(0, 0, 10, 0)
            };
            winBtns.Children.Add(MakeChromeBtn("M4 12 H20", false, () => WindowState = WindowState.Minimized));
            winBtns.Children.Add(MakeChromeBtn("M6 6 L18 18 M18 6 L6 18", true, () =>
            {
                if (!_isBusy) Close();
            }));
            topBar.Children.Add(winBtns);
            Grid.SetRow(topBar, 0);
            root.Children.Add(topBar);

            _body = new Grid { Margin = new Thickness(28, 0, 28, 24) };
            Grid.SetRow(_body, 1);
            root.Children.Add(_body);

            card.Child = root;
            outer.Children.Add(card);
            Content = outer;
        }

        private Border MakeChromeBtn(string iconData, bool isClose, Action onClick)
        {
            var b = new Border
            {
                Width = 28,
                Height = 28,
                CornerRadius = new CornerRadius(7),
                Background = Brushes.Transparent,
                Cursor = Cursors.Hand,
                Margin = new Thickness(2, 0, 0, 0)
            };
            var icon = MakeIcon(iconData, _text3, 10.5, 1.7);
            b.Child = icon;
            b.MouseEnter += (s, e) =>
            {
                b.Background = isClose ? _danger : _panelHover;
                icon.Stroke = isClose ? Brushes.White : _text;
            };
            b.MouseLeave += (s, e) =>
            {
                b.Background = Brushes.Transparent;
                icon.Stroke = _text3;
            };
            b.MouseLeftButtonUp += (s, e) => onClick();
            return b;
        }

        private Border MakeSolidButton(string text, double width, double height, bool isDanger, Action onClick)
        {
            Brush normal = isDanger ? _danger : _brand;
            Brush hover = isDanger ? _dangerHover : _brandHover;
            var btn = new Border
            {
                Width = width,
                Height = height,
                CornerRadius = new CornerRadius(8),
                Background = normal,
                Cursor = Cursors.Hand
            };
            btn.Child = new TextBlock
            {
                Text = text,
                Foreground = Brushes.White,
                FontSize = 13,
                FontWeight = FontWeights.Medium,
                HorizontalAlignment = HorizontalAlignment.Center,
                VerticalAlignment = VerticalAlignment.Center
            };
            btn.MouseEnter += (s, e) => btn.Background = hover;
            btn.MouseLeave += (s, e) => btn.Background = normal;
            btn.MouseLeftButtonUp += (s, e) => onClick();
            return btn;
        }

        private Border MakeSecondaryButton(string text, double width, double height, Action onClick)
        {
            var btn = new Border
            {
                Width = width,
                Height = height,
                CornerRadius = new CornerRadius(8),
                Background = _panel,
                BorderBrush = _borderStrong,
                BorderThickness = new Thickness(1),
                Cursor = Cursors.Hand
            };
            var lbl = new TextBlock
            {
                Text = text,
                Foreground = _text2,
                FontSize = 12.5,
                HorizontalAlignment = HorizontalAlignment.Center,
                VerticalAlignment = VerticalAlignment.Center
            };
            btn.Child = lbl;
            btn.MouseEnter += (s, e) => { btn.Background = _panelHover; lbl.Foreground = _text; };
            btn.MouseLeave += (s, e) => { btn.Background = _panel; lbl.Foreground = _text2; };
            btn.MouseLeftButtonUp += (s, e) => onClick();
            return btn;
        }

        private UIElement MakeCheckBox(string label, bool initialValue, Action<bool> onChanged)
        {
            bool state = initialValue;
            var row = new StackPanel
            {
                Orientation = Orientation.Horizontal,
                Cursor = Cursors.Hand,
                Margin = new Thickness(0, 0, 20, 0)
            };
            var box = new Border
            {
                Width = 16,
                Height = 16,
                CornerRadius = new CornerRadius(4),
                BorderThickness = new Thickness(1.2),
                VerticalAlignment = VerticalAlignment.Center,
                Margin = new Thickness(0, 0, 7, 0)
            };
            var tick = MakeIcon("M4 12 L9.5 17.5 L20 6.5", Brushes.White, 9.5, 2.4);
            box.Child = tick;

            Action sync = () =>
            {
                box.Background = state ? _brand : _inputBg;
                box.BorderBrush = state ? _brand : _borderStrong;
                tick.Visibility = state ? Visibility.Visible : Visibility.Hidden;
            };
            sync();

            row.Children.Add(box);
            row.Children.Add(new TextBlock
            {
                Text = label,
                Foreground = _text2,
                FontSize = 12.5,
                VerticalAlignment = VerticalAlignment.Center
            });
            row.MouseLeftButtonUp += (s, e) =>
            {
                state = !state;
                sync();
                onChanged(state);
            };
            return row;
        }

        private UIElement MakeHeaderRow(string title, string sub)
        {
            var row = new StackPanel { Orientation = Orientation.Horizontal, Margin = new Thickness(0, 0, 0, 22) };
            var logo = LoadLogo();
            if (logo != null)
            {
                var img = new Image
                {
                    Source = logo,
                    Width = 44,
                    Height = 44,
                    Stretch = Stretch.Uniform,
                    VerticalAlignment = VerticalAlignment.Center,
                    Margin = new Thickness(0, 0, 14, 0)
                };
                RenderOptions.SetBitmapScalingMode(img, BitmapScalingMode.HighQuality);
                row.Children.Add(img);
            }
            var txt = new StackPanel { VerticalAlignment = VerticalAlignment.Center };
            txt.Children.Add(new TextBlock
            {
                Text = title,
                Foreground = _text,
                FontSize = 19,
                FontWeight = FontWeights.SemiBold
            });
            txt.Children.Add(new TextBlock
            {
                Text = sub,
                Foreground = _text3,
                FontSize = 12,
                Margin = new Thickness(0, 3, 0, 0)
            });
            row.Children.Add(txt);
            return row;
        }

        private string FormatSpaceHint(string dir)
        {
            try
            {
                string root = System.IO.Path.GetPathRoot(System.IO.Path.GetFullPath(dir));
                double gb = new DriveInfo(root).AvailableFreeSpace / (1024.0 * 1024.0 * 1024.0);
                return string.Format("需要约 360 MB 空间 · 可用 {0:0.0} GB", gb);
            }
            catch { return "需要约 360 MB 空间"; }
        }

        /* ==================== 1. 安装页 ==================== */
        private void ShowInstallView()
        {
            _body.Children.Clear();
            var grid = new Grid();
            grid.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });
            grid.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });

            var main = new StackPanel { VerticalAlignment = VerticalAlignment.Center };
            main.Children.Add(MakeHeaderRow("安装 Q", "版本 " + Program.Version + " · Windows x64"));

            main.Children.Add(new TextBlock
            {
                Text = "安装位置",
                Foreground = _text2,
                FontSize = 12,
                Margin = new Thickness(0, 0, 0, 7)
            });

            var pathRow = new Grid();
            pathRow.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            pathRow.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });

            var inputBox = new Border
            {
                Background = _inputBg,
                BorderBrush = _border,
                BorderThickness = new Thickness(1),
                CornerRadius = new CornerRadius(8),
                Height = 36,
                Padding = new Thickness(10, 0, 10, 0)
            };
            _pathBox = new TextBox
            {
                Text = _installDir,
                Background = Brushes.Transparent,
                Foreground = _text,
                CaretBrush = _brand,
                BorderThickness = new Thickness(0),
                FontSize = 12.5,
                VerticalContentAlignment = VerticalAlignment.Center
            };
            _pathBox.TextChanged += (s, e) =>
            {
                _installDir = _pathBox.Text.Trim();
                if (_spaceHint != null) _spaceHint.Text = FormatSpaceHint(_installDir);
            };
            inputBox.Child = _pathBox;
            Grid.SetColumn(inputBox, 0);
            pathRow.Children.Add(inputBox);

            var browseBtn = MakeSecondaryButton("更改", 68, 36, () => PickInstallFolder());
            browseBtn.Margin = new Thickness(8, 0, 0, 0);
            Grid.SetColumn(browseBtn, 1);
            pathRow.Children.Add(browseBtn);
            main.Children.Add(pathRow);

            _spaceHint = new TextBlock
            {
                Text = FormatSpaceHint(_installDir),
                Foreground = _text3,
                FontSize = 11.5,
                Margin = new Thickness(2, 7, 0, 18)
            };
            main.Children.Add(_spaceHint);

            var opts = new StackPanel { Orientation = Orientation.Horizontal };
            opts.Children.Add(MakeCheckBox("桌面快捷方式", _createDesktopShortcut, v => _createDesktopShortcut = v));
            opts.Children.Add(MakeCheckBox("开始菜单快捷方式", _createStartMenuShortcut, v => _createStartMenuShortcut = v));
            main.Children.Add(opts);

            Grid.SetRow(main, 0);
            grid.Children.Add(main);

            var foot = new StackPanel
            {
                Orientation = Orientation.Horizontal,
                HorizontalAlignment = HorizontalAlignment.Right,
                Margin = new Thickness(0, 18, 0, 0)
            };
            foot.Children.Add(MakeSecondaryButton("取消", 84, 36, () => Close()));
            var installBtn = MakeSolidButton("安装", 116, 36, false, () => BeginInstall());
            installBtn.Margin = new Thickness(8, 0, 0, 0);
            foot.Children.Add(installBtn);

            Grid.SetRow(foot, 1);
            grid.Children.Add(foot);
            _body.Children.Add(grid);
        }

        private void PickInstallFolder()
        {
            try
            {
                var dlg = new SaveFileDialog
                {
                    Title = "选择安装目录",
                    FileName = "选择此目录",
                    InitialDirectory = Directory.Exists(_installDir)
                        ? _installDir
                        : Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData)
                };
                if (dlg.ShowDialog(this) == true)
                {
                    string picked = System.IO.Path.GetDirectoryName(dlg.FileName);
                    if (!string.IsNullOrEmpty(picked))
                    {
                        if (!picked.EndsWith("\\Q", StringComparison.OrdinalIgnoreCase))
                            picked = System.IO.Path.Combine(picked, "Q");
                        _installDir = picked;
                        _pathBox.Text = _installDir;
                    }
                }
            }
            catch { }
        }

        /* ==================== 2. 极简进度页 ==================== */
        private void ShowProgressView(string title, string initialStep, bool isDanger)
        {
            _body.Children.Clear();
            var stack = new StackPanel { VerticalAlignment = VerticalAlignment.Center };
            stack.Children.Add(MakeHeaderRow(title, initialStep));

            var meta = new Grid { Margin = new Thickness(0, 8, 0, 8) };
            meta.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            meta.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });

            _progressStepText = new TextBlock
            {
                Text = initialStep,
                Foreground = _text2,
                FontSize = 12.5,
                VerticalAlignment = VerticalAlignment.Center
            };
            Grid.SetColumn(_progressStepText, 0);
            meta.Children.Add(_progressStepText);

            _progressPctText = new TextBlock
            {
                Text = "0%",
                Foreground = _text,
                FontSize = 13,
                FontWeight = FontWeights.SemiBold,
                VerticalAlignment = VerticalAlignment.Center
            };
            Grid.SetColumn(_progressPctText, 1);
            meta.Children.Add(_progressPctText);
            stack.Children.Add(meta);

            _progressTrack = new Border
            {
                Height = 6,
                CornerRadius = new CornerRadius(3),
                Background = _panel,
                ClipToBounds = true
            };
            _progressFill = new Border
            {
                Height = 6,
                Width = 8,
                HorizontalAlignment = HorizontalAlignment.Left,
                CornerRadius = new CornerRadius(3),
                Background = isDanger ? _danger : _brand
            };
            _progressTrack.Child = _progressFill;
            stack.Children.Add(_progressTrack);

            _body.Children.Add(stack);
        }

        private void PostProgress(int pct, string step, bool force = false)
        {
            long now = Environment.TickCount;
            if (!force && now - _lastUiTick < 40) return;
            _lastUiTick = now;
            int safe = Math.Max(0, Math.Min(100, pct));
            Dispatcher.BeginInvoke(new Action(() =>
            {
                if (_progressStepText != null) _progressStepText.Text = step;
                if (_progressPctText != null) _progressPctText.Text = safe + "%";
                if (_progressFill != null && _progressTrack != null)
                {
                    double w = _progressTrack.ActualWidth > 0 ? _progressTrack.ActualWidth : 428;
                    _progressFill.Width = Math.Max(8, w * safe / 100.0);
                }
            }));
        }

        /* ==================== 3. 极速安装逻辑 ==================== */
        private async void BeginInstall()
        {
            if (_isBusy) return;
            if (string.IsNullOrEmpty(_payloadZip) || !File.Exists(_payloadZip))
            {
                MessageBox.Show(this, "未找到安装文件 app.zip，请重新获取完整安装包。", "安装失败", MessageBoxButton.OK, MessageBoxImage.Error);
                return;
            }
            _isBusy = true;
            ShowProgressView("正在安装 Q", "准备中…", false);

            try
            {
                await Task.Run(() =>
                {
                    PostProgress(4, "检查运行中的进程…", true);
                    KillRunningQ();
                    Directory.CreateDirectory(_installDir);

                    using (var archive = ZipFile.OpenRead(_payloadZip))
                    {
                        int total = Math.Max(1, archive.Entries.Count);
                        int done = 0;
                        string fullDestRoot = System.IO.Path.GetFullPath(_installDir);
                        if (!fullDestRoot.EndsWith(System.IO.Path.DirectorySeparatorChar.ToString()))
                            fullDestRoot += System.IO.Path.DirectorySeparatorChar;

                        foreach (var entry in archive.Entries)
                        {
                            string destPath = System.IO.Path.GetFullPath(System.IO.Path.Combine(_installDir, entry.FullName));
                            if (!destPath.StartsWith(fullDestRoot, StringComparison.OrdinalIgnoreCase)) continue;

                            if (string.IsNullOrEmpty(entry.Name))
                            {
                                Directory.CreateDirectory(destPath);
                            }
                            else
                            {
                                Directory.CreateDirectory(System.IO.Path.GetDirectoryName(destPath));
                                entry.ExtractToFile(destPath, true);
                            }
                            done++;
                            int pct = 8 + (int)(done * 80.0 / total);
                            PostProgress(pct, "正在复制文件 (" + done + "/" + total + ")…", done == total);
                        }
                    }

                    PostProgress(91, "正在配置卸载程序…", true);
                    string selfExe = Assembly.GetExecutingAssembly().Location;
                    string uninstallerPath = System.IO.Path.Combine(_installDir, "Uninstall Q.exe");
                    File.Copy(selfExe, uninstallerPath, true);

                    PostProgress(95, "正在创建快捷方式…", true);
                    string qExe = System.IO.Path.Combine(_installDir, "Q.exe");
                    if (_createStartMenuShortcut)
                    {
                        string startMenuDir = System.IO.Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), "Q");
                        Directory.CreateDirectory(startMenuDir);
                        CreateShortcut(System.IO.Path.Combine(startMenuDir, "Q.lnk"), qExe, _installDir, "Q");
                        CreateShortcut(System.IO.Path.Combine(startMenuDir, "卸载 Q.lnk"), uninstallerPath, _installDir, "卸载 Q", "--uninstall");
                    }
                    if (_createDesktopShortcut)
                    {
                        string desk = Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory);
                        CreateShortcut(System.IO.Path.Combine(desk, "Q.lnk"), qExe, _installDir, "Q");
                    }

                    RegisterUninstallInfo(qExe, uninstallerPath);
                    PostProgress(100, "安装完成", true);
                });

                _isBusy = false;
                ShowInstallDoneView();
            }
            catch (Exception ex)
            {
                _isBusy = false;
                MessageBox.Show(this, "安装失败：\n" + ex.Message, "安装失败", MessageBoxButton.OK, MessageBoxImage.Error);
                ShowInstallView();
            }
        }

        private void ShowInstallDoneView()
        {
            _body.Children.Clear();
            var grid = new Grid();
            grid.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });
            grid.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });

            var main = new StackPanel { VerticalAlignment = VerticalAlignment.Center };
            main.Children.Add(MakeHeaderRow("已安装 Q", "版本 " + Program.Version + " 已就绪"));

            var pathBox = new Border
            {
                Background = _panel,
                BorderBrush = _border,
                BorderThickness = new Thickness(1),
                CornerRadius = new CornerRadius(8),
                Padding = new Thickness(12, 10, 12, 10)
            };
            var pStack = new StackPanel();
            pStack.Children.Add(new TextBlock { Text = "安装目录", Foreground = _text3, FontSize = 11 });
            pStack.Children.Add(new TextBlock
            {
                Text = _installDir,
                Foreground = _text2,
                FontSize = 12,
                TextTrimming = TextTrimming.CharacterEllipsis,
                Margin = new Thickness(0, 3, 0, 0)
            });
            pathBox.Child = pStack;
            main.Children.Add(pathBox);

            Grid.SetRow(main, 0);
            grid.Children.Add(main);

            var foot = new StackPanel
            {
                Orientation = Orientation.Horizontal,
                HorizontalAlignment = HorizontalAlignment.Right,
                Margin = new Thickness(0, 18, 0, 0)
            };
            foot.Children.Add(MakeSecondaryButton("关闭", 84, 36, () => Close()));
            var launchBtn = MakeSolidButton("打开 Q", 116, 36, false, () =>
            {
                try
                {
                    string qExe = System.IO.Path.Combine(_installDir, "Q.exe");
                    if (File.Exists(qExe))
                    {
                        Process.Start(new ProcessStartInfo { FileName = qExe, WorkingDirectory = _installDir, UseShellExecute = true });
                    }
                }
                catch { }
                Close();
            });
            launchBtn.Margin = new Thickness(8, 0, 0, 0);
            foot.Children.Add(launchBtn);
            Grid.SetRow(foot, 1);
            grid.Children.Add(foot);
            _body.Children.Add(grid);
        }

        /* ==================== 4. 极简卸载页 ==================== */
        private void ShowUninstallView()
        {
            _body.Children.Clear();
            var grid = new Grid();
            grid.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });
            grid.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });

            var main = new StackPanel { VerticalAlignment = VerticalAlignment.Center };
            main.Children.Add(MakeHeaderRow("卸载 Q", "将从当前电脑移除 Q 应用程序"));

            var optCard = new Border
            {
                Background = _panel,
                BorderBrush = _border,
                BorderThickness = new Thickness(1),
                CornerRadius = new CornerRadius(10),
                Padding = new Thickness(14, 12, 14, 12)
            };
            var optStack = new StackPanel();
            optStack.Children.Add(MakeCheckBox("同时删除本地对话与配置（%APPDATA%\\Q）", _purgeUserData, v => _purgeUserData = v));
            optStack.Children.Add(new TextBlock
            {
                Text = "默认不勾选。保留后，重新安装 Q 可自动恢复历史对话与模型配置。",
                Foreground = _text3,
                FontSize = 11.5,
                TextWrapping = TextWrapping.Wrap,
                Margin = new Thickness(23, 6, 0, 0)
            });
            optCard.Child = optStack;
            main.Children.Add(optCard);

            Grid.SetRow(main, 0);
            grid.Children.Add(main);

            var foot = new StackPanel
            {
                Orientation = Orientation.Horizontal,
                HorizontalAlignment = HorizontalAlignment.Right,
                Margin = new Thickness(0, 18, 0, 0)
            };
            foot.Children.Add(MakeSecondaryButton("取消", 84, 36, () => Close()));
            var uninstBtn = MakeSolidButton("卸载", 116, 36, true, () => BeginUninstall());
            uninstBtn.Margin = new Thickness(8, 0, 0, 0);
            foot.Children.Add(uninstBtn);
            Grid.SetRow(foot, 1);
            grid.Children.Add(foot);
            _body.Children.Add(grid);
        }

        private async void BeginUninstall()
        {
            if (_isBusy) return;
            _isBusy = true;
            ShowProgressView("正在卸载 Q", "准备移除文件…", true);

            try
            {
                await Task.Run(() =>
                {
                    PostProgress(15, "正在关闭运行中的 Q…", true);
                    KillRunningQ();

                    PostProgress(35, "正在移除快捷方式与注册项…", true);
                    RemoveShortcuts();
                    try { Registry.CurrentUser.DeleteSubKeyTree(Program.UninstallRegKey, false); } catch { }

                    PostProgress(65, "正在清理程序文件…", true);
                    if (Directory.Exists(_installDir))
                    {
                        try { Directory.Delete(_installDir, true); }
                        catch
                        {
                            foreach (var f in Directory.GetFiles(_installDir, "*", SearchOption.AllDirectories))
                            {
                                try { File.Delete(f); } catch { }
                            }
                        }
                    }

                    if (_purgeUserData)
                    {
                        PostProgress(88, "正在删除本地数据…", true);
                        string appDataQ = System.IO.Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "Q");
                        if (Directory.Exists(appDataQ))
                        {
                            try { Directory.Delete(appDataQ, true); } catch { }
                        }
                    }
                    PostProgress(100, "卸载完成", true);
                });

                _isBusy = false;
                ShowUninstallDoneView();
            }
            catch (Exception ex)
            {
                _isBusy = false;
                MessageBox.Show(this, "卸载失败：\n" + ex.Message, "卸载失败", MessageBoxButton.OK, MessageBoxImage.Error);
                ShowUninstallView();
            }
        }

        private void ShowUninstallDoneView()
        {
            _body.Children.Clear();
            var grid = new Grid();
            grid.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });
            grid.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });

            var main = new StackPanel { VerticalAlignment = VerticalAlignment.Center };
            main.Children.Add(MakeHeaderRow("已卸载 Q", _purgeUserData ? "程序与本地数据均已清除" : "程序已移除，本地数据已保留"));

            Grid.SetRow(main, 0);
            grid.Children.Add(main);

            var foot = new StackPanel
            {
                Orientation = Orientation.Horizontal,
                HorizontalAlignment = HorizontalAlignment.Right,
                Margin = new Thickness(0, 18, 0, 0)
            };
            foot.Children.Add(MakeSolidButton("完成", 104, 36, false, () => Close()));
            Grid.SetRow(foot, 1);
            grid.Children.Add(foot);
            _body.Children.Add(grid);
        }

        /* ==================== 系统辅助 ==================== */
        private static void KillRunningQ()
        {
            try
            {
                foreach (var p in Process.GetProcessesByName("Q"))
                {
                    try { p.Kill(); p.WaitForExit(1200); } catch { }
                }
            }
            catch { }
        }

        private static void CreateShortcut(string lnkPath, string targetPath, string workDir, string desc, string args = "")
        {
            try
            {
                Type shellType = Type.GetTypeFromProgID("WScript.Shell");
                if (shellType == null) return;
                dynamic shell = Activator.CreateInstance(shellType);
                dynamic sc = shell.CreateShortcut(lnkPath);
                sc.TargetPath = targetPath;
                sc.WorkingDirectory = workDir;
                sc.Description = desc;
                if (!string.IsNullOrEmpty(args)) sc.Arguments = args;
                sc.IconLocation = targetPath + ",0";
                sc.Save();
                Marshal.FinalReleaseComObject(sc);
                Marshal.FinalReleaseComObject(shell);
            }
            catch { }
        }

        private static void RemoveShortcuts()
        {
            try
            {
                string deskLnk = System.IO.Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), "Q.lnk");
                if (File.Exists(deskLnk)) File.Delete(deskLnk);
            }
            catch { }
            try
            {
                string startMenuDir = System.IO.Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), "Q");
                if (Directory.Exists(startMenuDir)) Directory.Delete(startMenuDir, true);
            }
            catch { }
        }

        private void RegisterUninstallInfo(string qExe, string uninstallerPath)
        {
            using (var key = Registry.CurrentUser.CreateSubKey(Program.UninstallRegKey))
            {
                if (key == null) return;
                key.SetValue("DisplayName", Program.DisplayName);
                key.SetValue("DisplayVersion", Program.Version);
                key.SetValue("Publisher", Program.Publisher);
                key.SetValue("DisplayIcon", qExe + ",0");
                key.SetValue("InstallLocation", _installDir);
                key.SetValue("UninstallString", "\"" + uninstallerPath + "\" --uninstall");
                key.SetValue("QuietUninstallString", "\"" + uninstallerPath + "\" --uninstall");
                key.SetValue("NoModify", 1, RegistryValueKind.DWord);
                key.SetValue("NoRepair", 1, RegistryValueKind.DWord);
                key.SetValue("EstimatedSize", 280000, RegistryValueKind.DWord);
            }
        }
    }
}
