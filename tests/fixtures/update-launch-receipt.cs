using System;
using System.IO;
using System.Diagnostics;
using System.Security.Cryptography;
using System.Text;

// 每次启动独立留证，重复启动不能被同名覆盖掩盖。
class LaunchReceipt {
    static void Main() {
        var current = Process.GetCurrentProcess();
        string hash;
        using (var file = File.OpenRead(current.MainModule.FileName))
        using (var sha = SHA256.Create())
            hash = BitConverter.ToString(sha.ComputeHash(file)).Replace("-", "").ToLowerInvariant();
        var receipt = String.Join("|", Environment.GetEnvironmentVariable("JSL_ACCEPTANCE_PACKET"),
            Environment.GetEnvironmentVariable("JSL_PHASE"), current.Id.ToString(), hash);
        var dir = Environment.GetEnvironmentVariable("JSL_RECEIPTS");
        var id = Guid.NewGuid().ToString();
        var tmp = Path.Combine(dir, id + ".tmp");
        using (var file = new FileStream(tmp, FileMode.CreateNew))
        using (var writer = new StreamWriter(file, new UTF8Encoding(false))) writer.Write(receipt);
        File.Move(tmp, Path.Combine(dir, id + ".receipt"));
    }
}
