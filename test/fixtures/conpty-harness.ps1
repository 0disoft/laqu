param([string]$NodePath, [string]$ChildPath)

$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

public static class LaquConpty
{
    [StructLayout(LayoutKind.Sequential)]
    private struct Coord
    {
        public short Columns, Rows;
        public Coord(short columns, short rows) { Columns = columns; Rows = rows; }
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct StartupInfo
    {
        public int Size;
        public IntPtr Reserved, Desktop, Title;
        public int X, Y, XSize, YSize, XChars, YChars, Fill, Flags;
        public short Show, ReservedCount;
        public IntPtr ReservedBytes, Stdin, Stdout, Stderr;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct StartupInfoEx
    {
        public StartupInfo Info;
        public IntPtr Attributes;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInfo
    {
        public IntPtr Process, Thread;
        public int ProcessId, ThreadId;
    }

    private const int PseudoconsoleAttribute = 0x00020016;
    private const int ExtendedStartupInfoPresent = 0x00080000;
    private const uint WaitTimeout = 0x00000102;

    [DllImport("kernel32.dll")]
    private static extern int CreatePseudoConsole(Coord size, IntPtr input, IntPtr output, int flags, out IntPtr console);
    [DllImport("kernel32.dll")]
    private static extern int ResizePseudoConsole(IntPtr console, Coord size);
    [DllImport("kernel32.dll")]
    private static extern void ClosePseudoConsole(IntPtr console);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool InitializeProcThreadAttributeList(IntPtr attributes, int count, int flags, ref IntPtr size);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool UpdateProcThreadAttribute(IntPtr attributes, int flags, IntPtr kind, IntPtr value, IntPtr size, IntPtr previous, IntPtr returnedSize);
    [DllImport("kernel32.dll")]
    private static extern void DeleteProcThreadAttributeList(IntPtr attributes);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CreateProcess(string application, StringBuilder command, IntPtr processSecurity,
        IntPtr threadSecurity, bool inherit, int flags, IntPtr environment, string directory,
        ref StartupInfoEx startup, out ProcessInfo process);
    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr handle, int timeout);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetExitCodeProcess(IntPtr process, out uint code);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateProcess(IntPtr process, uint code);

    public static string Run(string node, string child, string phases)
    {
        using (var input = new AnonymousPipeServerStream(PipeDirection.Out))
        using (var output = new AnonymousPipeServerStream(PipeDirection.In))
        using (var reader = new StreamReader(output, Encoding.UTF8))
        {
            IntPtr console;
            Marshal.ThrowExceptionForHR(CreatePseudoConsole(new Coord(40, 4),
                input.ClientSafePipeHandle.DangerousGetHandle(), output.ClientSafePipeHandle.DangerousGetHandle(), 0, out console));
            input.DisposeLocalCopyOfClientHandle();
            output.DisposeLocalCopyOfClientHandle();
            // Keep draining the console while waiting for the child and closing the session.
            var capture = Task.Factory.StartNew(() => reader.ReadToEnd(), TaskCreationOptions.LongRunning);
            try
            {
                var process = Launch(console, node, child);
                try
                {
                    WaitForPhase(process, phases, "initial");
                    Marshal.ThrowExceptionForHR(ResizePseudoConsole(console, new Coord(12, 2)));
                    Send(input, "resize\r");
                    WaitForPhase(process, phases, "resized");
                    Send(input, "close\r");
                    WaitForPhase(process, phases, "closed");
                    if (!HasExited(process, 5000)) throw new TimeoutException("PTY child did not exit");
                    uint code;
                    if (!GetExitCodeProcess(process, out code)) throw new Win32Exception();
                    if (code != 0) throw new InvalidOperationException("PTY child exited with " + code);
                }
                finally
                {
                    if (WaitForSingleObject(process, 0) == WaitTimeout)
                    {
                        TerminateProcess(process, 1);
                        WaitForSingleObject(process, 5000);
                    }
                    CloseHandle(process);
                }
            }
            finally { ClosePseudoConsole(console); }
            if (!capture.Wait(5000)) throw new TimeoutException("PTY output did not close");
            return Convert.ToBase64String(Encoding.UTF8.GetBytes(capture.Result));
        }
    }

    private static IntPtr Launch(IntPtr console, string node, string child)
    {
        var size = IntPtr.Zero;
        InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
        var attributes = Marshal.AllocHGlobal(size);
        try
        {
            if (!InitializeProcThreadAttributeList(attributes, 1, 0, ref size)) throw new Win32Exception();
            try
            {
                if (!UpdateProcThreadAttribute(attributes, 0, (IntPtr)PseudoconsoleAttribute, console,
                    (IntPtr)IntPtr.Size, IntPtr.Zero, IntPtr.Zero)) throw new Win32Exception();
                var startup = new StartupInfoEx();
                startup.Info.Size = Marshal.SizeOf(typeof(StartupInfoEx));
                startup.Attributes = attributes;
                var command = new StringBuilder("\"" + node + "\" \"" + child + "\"");
                ProcessInfo process;
                if (!CreateProcess(node, command, IntPtr.Zero, IntPtr.Zero, false, ExtendedStartupInfoPresent,
                    IntPtr.Zero, null, ref startup, out process)) throw new Win32Exception();
                CloseHandle(process.Thread);
                return process.Process;
            }
            finally { DeleteProcThreadAttributeList(attributes); }
        }
        finally { Marshal.FreeHGlobal(attributes); }
    }

    private static bool HasExited(IntPtr process, int timeout)
    {
        uint result = WaitForSingleObject(process, timeout);
        if (result == 0) return true;
        if (result == WaitTimeout) return false;
        throw new Win32Exception();
    }

    private static void WaitForPhase(IntPtr process, string directory, string phase)
    {
        var timer = Stopwatch.StartNew();
        while (!File.Exists(Path.Combine(directory, phase)))
        {
            if (HasExited(process, 0)) throw new InvalidOperationException("PTY child exited before " + phase);
            if (timer.ElapsedMilliseconds >= 5000) throw new TimeoutException("PTY child did not reach " + phase);
            Thread.Sleep(10);
        }
    }

    private static void Send(Stream input, string command)
    {
        byte[] bytes = Encoding.UTF8.GetBytes(command);
        input.Write(bytes, 0, bytes.Length);
    }
}
'@

[LaquConpty]::Run($NodePath, $ChildPath, $env:LAQU_PHASE_DIRECTORY)
