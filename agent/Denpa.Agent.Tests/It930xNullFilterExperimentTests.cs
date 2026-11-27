namespace Denpa.Agent.Tests;

public class It930xNullFilterExperimentTests
{
    private static readonly It930xModel Pe = It930x.Find(0x0511, 0x024E)!;

    [Test]
    public async Task 最後の利用者が返したあと入力と読み出しを止めてからバイパスする()
    {
        const string port = "experiment-bypass";
        var usb = new FakeIt930x();
        var clock = new FakeClock();
        It930xDevice Acquire() => It930xDevice.Acquire(port, () => (usb, Pe), clock.Sleep, () => clock.Now,
            () => It930xFirmware.Code, experimentalPort: port);
        var first = Acquire();
        var second = Acquire();
        first.Release();
        It930xDevice.CloseIfIdle(port, TimeSpan.Zero);
        await Assert.That(usb.Disposed).IsFalse();
        List<string> before;
        lock (usb.Log) before = [.. usb.Log];
        await Assert.That(before.Count(line => line == "W DA73=01")).IsEqualTo(1);
        second.Release();
        It930xDevice.CloseIfIdle(port, TimeSpan.Zero);
        List<string> log;
        lock (usb.Log) log = [.. usb.Log];
        var stopped = log.IndexOf("TS 閉じる");
        var verify = log.FindLastIndex(line => line == "R DA4C 5");
        var bypass = log.FindLastIndex(line => line == "W DA13=00");
        await Assert.That(stopped >= 0 && stopped < verify && verify < bypass).IsTrue();
        for (var i = 0; i < 5; i++)
            await Assert.That(log.FindLastIndex(line => line == $"W {0xDA4C + i:X4}=00") < verify).IsTrue();
        string[] expected = ["W DA13=00", "W DA73=01", "W DA25=00", "W DA74=01", "W DA29=00",
            "W DA75=01", "W DA2D=00", "W DA76=01", "W DA7F=00", "W DA77=01"];
        await Assert.That(log.Skip(bypass).Take(expected.Length).SequenceEqual(expected)).IsTrue();
        await Assert.That(usb.Disposed).IsTrue();
    }

    [Test]
    public async Task 入力を閉じられなければバイパスせず開き直しも断る()
    {
        const string port = "experiment-close-failure";
        var usb = new FakeIt930x();
        var clock = new FakeClock();
        var device = It930xDevice.Acquire(port, () => (usb, Pe), clock.Sleep, () => clock.Now,
            () => It930xFirmware.Code, experimentalPort: port);
        usb.OnNote = line =>
        {
            if (line == "W DA4C=00") throw new IOException("入力を閉じる書き込みの失敗");
        };
        device.Release();
        It930xDevice.CloseIfIdle(port, TimeSpan.Zero);
        usb.OnNote = null;
        await Assert.That(usb.Log.Count(line => line == "W DA73=01")).IsEqualTo(1);
        await Assert.That(usb.Disposed).IsTrue();
        Assert.Throws<IOException>(() => It930xDevice.Acquire(port, () => (new FakeIt930x(), Pe), clock.Sleep,
            () => clock.Now, () => It930xFirmware.Code));
    }

    [Test]
    public async Task バイパスの書き込みが失敗したら閉じて開き直しを断る()
    {
        const string port = "experiment-bypass-failure";
        var usb = new FakeIt930x();
        var clock = new FakeClock();
        var device = It930xDevice.Acquire(port, () => (usb, Pe), clock.Sleep, () => clock.Now,
            () => It930xFirmware.Code, experimentalPort: port);
        usb.OnNote = line =>
        {
            if (line == "W DA73=01") throw new IOException("バイパスの書き込みの失敗");
        };
        device.Release();
        It930xDevice.CloseIfIdle(port, TimeSpan.Zero);
        usb.OnNote = null;
        await Assert.That(usb.Disposed).IsTrue();
        await Assert.That(usb.Log.Count(line => line == "W DA74=01")).IsEqualTo(1);
        Assert.Throws<IOException>(() => It930xDevice.Acquire(port, () => (new FakeIt930x(), Pe), clock.Sleep,
            () => clock.Now, () => It930xFirmware.Code));
    }

    [Test]
    public async Task 入力の読み戻しが開いていればバイパスしない()
    {
        const string port = "experiment-readback";
        var usb = new FakeIt930x();
        var clock = new FakeClock();
        var device = It930xDevice.Acquire(port, () => (usb, Pe), clock.Sleep, () => clock.Now,
            () => It930xFirmware.Code, experimentalPort: port);
        usb.OnNote = line =>
        {
            if (line == "R DA4C 5") usb.Registers[It930xBridge.TsEnable] = 1;
        };
        device.Release();
        It930xDevice.CloseIfIdle(port, TimeSpan.Zero);
        usb.OnNote = null;
        await Assert.That(usb.Log.Count(line => line == "W DA73=01")).IsEqualTo(1);
        Assert.Throws<IOException>(() => It930xDevice.Acquire(port, () => (new FakeIt930x(), Pe), clock.Sleep,
            () => clock.Now, () => It930xFirmware.Code));
    }

    [Test]
    public async Task 実験は入力を閉じたあとに各ポートを順に設定する()
    {
        var usb = new FakeIt930x();
        var clock = new FakeClock();
        var device = It930xDevice.Acquire("experiment-1", () => (usb, Pe), clock.Sleep, () => clock.Now,
            () => It930xFirmware.Code, experimentalPort: "experiment-1");
        try
        {
            List<string> log;
            lock (usb.Log) log = [.. usb.Log];
            var first = log.IndexOf("W DA16=FF1F");
            string[] slots = ["DA15", "DA26", "DA2A", "DA2E", "DA80"];
            string[] modes = ["DA13", "DA25", "DA29", "DA2D", "DA7F"];
            var expected = new List<string>();
            for (var i = 0; i < 5; i++)
            {
                expected.AddRange(["W DA16=FF1F", "W DA14=01", $"W {slots[i]}=00", $"W {modes[i]}=00",
                    $"W {0xDA73 + i:X4}=03", $"W {0xDA81 + 2 * i:X4}=0000"]);
                await Assert.That(log.IndexOf($"W {0xDA4C + i:X4}=00") < first).IsTrue();
            }
            await Assert.That(first >= 0).IsTrue();
            await Assert.That(log.Skip(first).Take(expected.Count).SequenceEqual(expected)).IsTrue();
            await Assert.That(log.FindIndex(line => line.StartsWith("TS ", StringComparison.Ordinal)) > first + expected.Count - 1).IsTrue();
        }
        finally
        {
            device.Release();
            It930xDevice.CloseIfIdle("experiment-1", TimeSpan.Zero);
        }
    }

    [Test]
    public async Task 実験の書き込みに失敗したら閉じて開き直さない()
    {
        var usb = new FakeIt930x();
        var clock = new FakeClock();
        usb.OnNote = line =>
        {
            if (line == "W DA14=01") throw new IOException("実験の書き込みの失敗");
        };
        Assert.Throws<IOException>(() => It930xDevice.Acquire("experiment-failure", () => (usb, Pe), clock.Sleep,
            () => clock.Now, () => It930xFirmware.Code, experimentalPort: "experiment-failure"));
        await Assert.That(usb.Disposed).IsTrue();
        await Assert.That(usb.Log.Any(line => line.StartsWith("TS ", StringComparison.Ordinal))).IsFalse();
        Assert.Throws<IOException>(() => It930xDevice.Acquire("experiment-failure", () => (new FakeIt930x(), Pe), clock.Sleep,
            () => clock.Now, () => It930xFirmware.Code));
    }

    [Test]
    public async Task ケーブルは実験中に断る()
    {
        var isdbc = new ChannelTable.Tuning("CATV", ChannelTable.SysIsdbc, 0, 0);
        var j83b = new ChannelTable.Tuning("SKY", ChannelTable.SysDvbcAnnexB, 0, 0);
        Assert.Throws<IOException>(() => It930xTuner.CheckExperiment(isdbc, true));
        Assert.Throws<IOException>(() => It930xTuner.CheckExperiment(j83b, true));
        Assert.Throws<IOException>(() => It930xTuner.CheckExperiment(isdbc with { Type = "GR" }, true));
        It930xTuner.CheckExperiment(isdbc, false);
        It930xTuner.CheckExperiment(new("GR", ChannelTable.SysIsdbt, 0, 0), true);
        await Assert.That(true).IsTrue();
    }

    [Test]
    public async Task 指定しなければ実験の書き込みをしない()
    {
        var usb = new FakeIt930x();
        var clock = new FakeClock();
        var device = It930xDevice.Acquire("experiment-default", () => (usb, Pe), clock.Sleep, () => clock.Now, () => It930xFirmware.Code);
        try
        {
            await Assert.That(device.ExperimentalNullFilter).IsFalse();
            bool wrote;
            lock (usb.Log) wrote = usb.Log.Any(line => line.StartsWith("W DA16=", StringComparison.Ordinal));
            await Assert.That(wrote).IsFalse();
        }
        finally
        {
            device.Release();
            It930xDevice.CloseIfIdle("experiment-default", TimeSpan.Zero);
        }
    }

    [Test]
    public async Task 実験機の別の受信機からのケーブル選局はチップに触れる前に断る()
    {
        var usb = new FakeIt930x();
        var clock = new FakeClock();
        It930xDevice Acquire() => It930xDevice.Acquire("experiment-cable", () => (usb, Pe), clock.Sleep, () => clock.Now,
            () => It930xFirmware.Code, experimentalPort: "experiment-cable");
        var first = Acquire();
        using var tuner = new It930xTuner("other", 1, Acquire);
        try
        {
            Assert.Throws<IOException>(() => tuner.Tune(new("CATV", ChannelTable.SysIsdbc, 0, 0)));
            Assert.Throws<IOException>(() => tuner.Tune(new("SKY", ChannelTable.SysDvbcAnnexB, 0, 0)));
            List<string> log;
            lock (usb.Log) log = [.. usb.Log];
            await Assert.That(log.Any(line => line.StartsWith("I2C", StringComparison.Ordinal))).IsFalse();
            await Assert.That(log.Count(line => line == "W DA16=FF1F")).IsEqualTo(5);
        }
        finally
        {
            tuner.Dispose();
            first.Release();
            It930xDevice.CloseIfIdle("experiment-cable", TimeSpan.Zero);
        }
    }

    [Test]
    public async Task 対象外の機種は実験を始める前に閉じる()
    {
        var usb = new FakeIt930x();
        var clock = new FakeClock();
        var other = It930x.Find(0x0511, 0x084E)!;
        Assert.Throws<IOException>(() => It930xDevice.Acquire("experiment-other", () => (usb, other), clock.Sleep,
            () => clock.Now, () => It930xFirmware.Code, experimentalPort: "experiment-other"));
        await Assert.That(usb.Disposed).IsTrue();
        await Assert.That(usb.Log.Any()).IsFalse();
    }
}
