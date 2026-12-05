using System;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Windows.Forms;

internal static class Program
{
    [STAThread]
    private static int Main()
    {
        try
        {
            string directory = AppDomain.CurrentDomain.BaseDirectory;
            string executable = Path.Combine(directory, "runtime", "electron", "electron.exe");
            if (!File.Exists(executable))
            {
                throw new FileNotFoundException(executable);
            }

#if VOICE_DEBUG
            const string mode = "--voice-debug";
#else
            const string mode = "--voice-assistant";
#endif
            var start = new ProcessStartInfo(executable, ". --no-sandbox " + mode);
            start.WorkingDirectory = directory;
            start.UseShellExecute = false;
            start.EnvironmentVariables.Remove("ELECTRON_RUN_AS_NODE");
            using (Process.Start(start)) { }
            return 0;
        }
        catch (Exception error)
        {
            bool chinese = CultureInfo.CurrentUICulture.TwoLetterISOLanguageName == "zh";
            string message = chinese ? "无法启动小唐。请完整解压离线包后重试。" :
                "Could not start Xiaotang. Extract the complete offline package and try again.";
            MessageBox.Show(message + Environment.NewLine + error.Message, "Xiaotang",
                MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
    }
}
