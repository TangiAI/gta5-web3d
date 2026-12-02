using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text.Json;
using CodeWalker.GameFiles;
using CodeWalker.World;

namespace Gta5Extractor;

public static class EnvExporter
{
    private static readonly string[] KeyPrefixes =
    {
        "sky_",
        "light_dir",
        "light_natural",
        "fog_",
        "water_",
        "cloud_"
    };

    private static bool IsWantedKey(string key)
    {
        foreach (var prefix in KeyPrefixes)
        {
            if (key.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
                return true;
        }
        return key.Equals("postfx_exposure", StringComparison.OrdinalIgnoreCase) ||
               key.Equals("postfx_exposure_min", StringComparison.OrdinalIgnoreCase) ||
               key.Equals("postfx_exposure_max", StringComparison.OrdinalIgnoreCase);
    }

    private static double Round4(float v) => Math.Round(v, 4);

    public static int Export(
        GameFileCache gfc,
        string envOutPath,
        string? worldIndexPath,
        float fallbackMinX,
        float fallbackMinY,
        float fallbackMaxX,
        float fallbackMaxY,
        bool fullMap)
    {
        Console.WriteLine("[EnvExporter] Loading Timecycle, Weather, Clouds, and Water from GTA5...");

        var timecycle = new Timecycle();
        timecycle.Init(gfc, _ => { });

        var weather = new Weather();
        weather.Init(gfc, _ => { }, timecycle);

        var clouds = new Clouds();
        clouds.Init(gfc, _ => { }, weather);

        var water = new Water();
        water.Init(gfc, _ => { });

        // Resolve originWeb and Web3D world bounds from world_index.json if available
        double ox = 0.0, oy = 0.0, oz = 0.0;
        double webMinX = double.NegativeInfinity, webMaxX = double.PositiveInfinity;
        double webMinZ = double.NegativeInfinity, webMaxZ = double.PositiveInfinity;
        bool hasWorldBounds = false;

        if (!string.IsNullOrWhiteSpace(worldIndexPath) && File.Exists(worldIndexPath))
        {
            try
            {
                using var doc = JsonDocument.Parse(File.ReadAllText(worldIndexPath));
                var root = doc.RootElement;
                if (root.TryGetProperty("originWeb", out var origArr) && origArr.GetArrayLength() >= 3)
                {
                    ox = origArr[0].GetDouble();
                    oy = origArr[1].GetDouble();
                    oz = origArr[2].GetDouble();
                }
                if (root.TryGetProperty("bounds", out var bEl) && root.TryGetProperty("chunkSize", out var csEl))
                {
                    double cs = csEl.GetDouble();
                    int minGx = bEl.GetProperty("minGx").GetInt32();
                    int maxGx = bEl.GetProperty("maxGx").GetInt32();
                    int minGz = bEl.GetProperty("minGz").GetInt32();
                    int maxGz = bEl.GetProperty("maxGz").GetInt32();
                    webMinX = minGx * cs - 250.0;
                    webMaxX = (maxGx + 1) * cs + 250.0;
                    webMinZ = minGz * cs - 250.0;
                    webMaxZ = (maxGz + 1) * cs + 250.0;
                    hasWorldBounds = true;
                }
                Console.WriteLine($"[EnvExporter] Using world_index.json originWeb=({ox:F3}, {oy:F3}, {oz:F3})");
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine($"[EnvExporter] Warning: failed to parse {worldIndexPath}: {ex.Message}");
            }
        }
        else if (!fullMap)
        {
            webMinX = fallbackMinX - ox - 250.0;
            webMaxX = fallbackMaxX - ox + 250.0;
            webMinZ = -fallbackMaxY - oz - 250.0;
            webMaxZ = -fallbackMinY - oz + 250.0;
            hasWorldBounds = true;
        }

        // Build timecycle samples
        var samplesOut = timecycle.Samples.Select(s => new
        {
            name = s.name ?? "",
            hour = Round4(s.hour),
            duration = Round4(s.duration)
        }).ToList();

        // Build weather presets
        var weathersOut = new Dictionary<string, object>(StringComparer.OrdinalIgnoreCase);
        foreach (var kv in weather.WeatherTypes)
        {
            var wt = kv.Value;
            var region = wt.GetRegion("GLOBAL") ?? wt.GetRegion("URBAN");
            var curves = new Dictionary<string, double[]>();

            if (region?.Data != null)
            {
                foreach (var entryKv in region.Data)
                {
                    if (!IsWantedKey(entryKv.Key)) continue;
                    var vals = entryKv.Value.Values;
                    if (vals == null || vals.Length == 0) continue;
                    var rounded = new double[vals.Length];
                    for (int i = 0; i < vals.Length; i++)
                        rounded[i] = Round4(vals[i]);
                    curves[entryKv.Key] = rounded;
                }
            }

            weathersOut[wt.Name] = new
            {
                name = wt.Name,
                sun = Round4(wt.Sun),
                cloud = Round4(wt.Cloud),
                windMin = Round4(wt.WindMin),
                windMax = Round4(wt.WindMax),
                rain = Round4(wt.Rain),
                snow = Round4(wt.Snow),
                snowMist = Round4(wt.SnowMist),
                fog = Round4(wt.Fog),
                lightning = Round4(wt.Lightning),
                sandstorm = Round4(wt.Sandstorm),
                rippleBumpiness = Round4(wt.RippleBumpiness),
                rippleScale = Round4(wt.RippleScale),
                rippleSpeed = Round4(wt.RippleSpeed),
                oceanBumpiness = Round4(wt.OceanBumpiness),
                oceanWaveAmplitude = Round4(wt.OceanWaveAmplitude),
                oceanWaveMaxAmplitude = Round4(wt.OceanWaveMaxAmplitude),
                oceanFoamIntensity = Round4(wt.OceanFoamIntensity),
                oceanFoamScale = Round4(wt.OceanFoamScale),
                cloudSettingsName = wt.CloudSettingsName ?? "",
                curves
            };
        }

        // Build weather cycles
        var weatherCyclesOut = weather.WeatherCycles.Select(c => new
        {
            cycleName = c.CycleName ?? "",
            timeMult = Round4(c.TimeMult)
        }).ToList();

        // Build inland/local water quads converted to Web3D centered coordinates
        var waterQuadsOut = new List<object>();
        foreach (var q in water.WaterQuads)
        {
            if (q.IsInvisible) continue;

            double qMinXWeb = q.minX - ox;
            double qMaxXWeb = q.maxX - ox;
            double qMinZWeb = -q.maxY - oz;
            double qMaxZWeb = -q.minY - oz;
            double qYWeb = (q.z ?? 0.0f) - oy;

            if (hasWorldBounds && !fullMap)
            {
                if (qMaxXWeb < webMinX || qMinXWeb > webMaxX || qMaxZWeb < webMinZ || qMinZWeb > webMaxZ)
                    continue;
            }

            double width = Math.Max(0.1, qMaxXWeb - qMinXWeb);
            double depth = Math.Max(0.1, qMaxZWeb - qMinZWeb);

            waterQuadsOut.Add(new
            {
                index = q.xmlNodeIndex,
                type = q.Type,
                hasLimitedDepth = q.HasLimitedDepth,
                noStencil = q.NoStencil,
                y = Math.Round(qYWeb, 3),
                centerX = Math.Round((qMinXWeb + qMaxXWeb) * 0.5, 3),
                centerZ = Math.Round((qMinZWeb + qMaxZWeb) * 0.5, 3),
                width = Math.Round(width, 3),
                depth = Math.Round(depth, 3),
                minX = Math.Round(qMinXWeb, 3),
                maxX = Math.Round(qMaxXWeb, 3),
                minZ = Math.Round(qMinZWeb, 3),
                maxZ = Math.Round(qMaxZWeb, 3)
            });
        }

        var waveQuadsOut = new List<object>();
        foreach (var wq in water.WaveQuads)
        {
            double wMinXWeb = wq.minX - ox;
            double wMaxXWeb = wq.maxX - ox;
            double wMinZWeb = -wq.maxY - oz;
            double wMaxZWeb = -wq.minY - oz;
            if (hasWorldBounds && !fullMap)
            {
                if (wMaxXWeb < webMinX || wMinXWeb > webMaxX || wMaxZWeb < webMinZ || wMinZWeb > webMaxZ)
                    continue;
            }
            waveQuadsOut.Add(new
            {
                amplitude = Round4(wq.Amplitude),
                dirX = Round4(wq.XDirection),
                dirZ = Round4(-wq.YDirection),
                centerX = Math.Round((wMinXWeb + wMaxXWeb) * 0.5, 3),
                centerZ = Math.Round((wMinZWeb + wMaxZWeb) * 0.5, 3),
                width = Math.Round(wMaxXWeb - wMinXWeb, 3),
                depth = Math.Round(wMaxZWeb - wMinZWeb, 3)
            });
        }

        // Summarize cloud settings names
        var cloudSettingsOut = new Dictionary<string, object>();
        if (clouds.SettingsMap?.SettingsMap != null)
        {
            foreach (var ckv in clouds.SettingsMap.SettingsMap)
            {
                cloudSettingsOut[ckv.Key] = new
                {
                    name = ckv.Value.Name,
                    keyCount = ckv.Value.CloudColor?.numKeyEntries ?? 0
                };
            }
        }

        var payload = new
        {
            version = 1,
            source = "GTA5 native (time.xml, weather.xml, weather/*.xml, water.xml, clouds.xml)",
            originWeb = new[] { Math.Round(ox, 4), Math.Round(oy, 4), Math.Round(oz, 4) },
            timecycle = new
            {
                sunRoll = Round4(timecycle.sun_roll),
                sunYaw = Round4(timecycle.sun_yaw),
                moonRoll = Round4(timecycle.moon_roll),
                moonWobbleFreq = Round4(timecycle.moon_wobble_freq),
                moonWobbleAmp = Round4(timecycle.moon_wobble_amp),
                moonWobbleOffset = Round4(timecycle.moon_wobble_offset),
                samples = samplesOut
            },
            weatherCycles = weatherCyclesOut,
            weathers = weathersOut,
            clouds = new
            {
                fragCount = clouds.HatManager?.CloudHatFrags?.Length ?? 0,
                settings = cloudSettingsOut
            },
            water = new
            {
                totalNativeQuads = water.WaterQuads.Count,
                exportedQuads = waterQuadsOut.Count,
                quads = waterQuadsOut,
                waveQuads = waveQuadsOut
            }
        };

        string? outDir = Path.GetDirectoryName(envOutPath);
        if (!string.IsNullOrEmpty(outDir))
            Directory.CreateDirectory(outDir);

        File.WriteAllText(envOutPath, JsonSerializer.Serialize(payload, new JsonSerializerOptions { WriteIndented = false }));

        Console.WriteLine($"[EnvExporter] Exported native GTA5 environment data -> {envOutPath}");
        Console.WriteLine($"  Timecycle samples: {samplesOut.Count}, sunRoll={timecycle.sun_roll}, sunYaw={timecycle.sun_yaw}, moonRoll={timecycle.moon_roll}");
        Console.WriteLine($"  Weathers: {weathersOut.Count} ({string.Join(", ", weathersOut.Keys)})");
        Console.WriteLine($"  Water quads inside bbox: {waterQuadsOut.Count} / {water.WaterQuads.Count} total, waveQuads: {waveQuadsOut.Count}");
        return 0;
    }
}
