using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Text.Json;
using CodeWalker.GameFiles;

namespace Gta5Extractor;

internal class Program
{
    private static string ResolveProjectRoot()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir != null)
        {
            if (File.Exists(Path.Combine(dir.FullName, "run_pipeline.py")) ||
                File.Exists(Path.Combine(dir.FullName, "extractor", "Gta5Extractor.csproj")))
            {
                return dir.FullName;
            }
            dir = dir.Parent;
        }
        return Directory.GetCurrentDirectory();
    }

    private static void PrintUsage()
    {
        Console.WriteLine("GTA5 Web3D Extractor (.NET 10 + CodeWalker.Core)");
        Console.WriteLine("Usage: Gta5Extractor --gtav <path-to-GTAV> [options]");
        Console.WriteLine();
        Console.WriteLine("Options:");
        Console.WriteLine("  --gtav <dir>          Path to legal GTA V installation (or set GTAV_DIR env var)");
        Console.WriteLine("  --out <dir>           Raw export output directory (default: <repo>/pipeline/raw_export)");
        Console.WriteLine("  --env-out <file>      Native env JSON path (default: <repo>/output/config/gta5_env_native.json)");
        Console.WriteLine("  --world-index <file>  world_index.json path (default: <repo>/output/world_index.json)");
        Console.WriteLine("  --all                 Extract 100% exterior San Andreas map (excluding interiors)");
        Console.WriteLine("  --bbox <x0,y0,x1,y1>  Extract specific GTA V world bounding box");
        Console.WriteLine("  --max-tex <px>        Max texture dimension during extraction (default: 512)");
        Console.WriteLine("  --with-col            Also export native Layer-0 .ybn + Drawable.Bound collisions");
        Console.WriteLine("  --col-only            Export native collision meshes only (requires entities.json)");
        Console.WriteLine("  --with-env            Also export native timecycle/weather/water JSON");
        Console.WriteLine("  --env-only            Export native timecycle/weather/water JSON only");
        Console.WriteLine("  --force               Overwrite already cached archetype GLBs / collision bins");
        Console.WriteLine("  -h, --help            Show this help message");
    }

    private static int Main(string[] args)
    {
        string projectRoot = ResolveProjectRoot();
        string gtavDir = Environment.GetEnvironmentVariable("GTAV_DIR") ?? "";
        string outDir = Path.Combine(projectRoot, "pipeline", "raw_export");
        string envOutPath = Path.Combine(projectRoot, "output", "config", "gta5_env_native.json");
        string worldIndexPath = Path.Combine(projectRoot, "output", "world_index.json");
        string? bboxArg = null;
        bool fullMap = false;
        bool forceOverwrite = false;
        bool colOnly = false;
        bool withCol = false;
        bool envOnly = false;
        bool withEnv = false;
        int maxTex = 512;

        for (int i = 0; i < args.Length; i++)
        {
            switch (args[i])
            {
                case "-h":
                case "--help":
                    PrintUsage();
                    return 0;
                case "--gtav" when i + 1 < args.Length:
                    gtavDir = args[++i];
                    break;
                case "--out" when i + 1 < args.Length:
                    outDir = args[++i];
                    break;
                case "--env-out" when i + 1 < args.Length:
                    envOutPath = args[++i];
                    break;
                case "--world-index" when i + 1 < args.Length:
                    worldIndexPath = args[++i];
                    break;
                case "--bbox" when i + 1 < args.Length:
                    bboxArg = args[++i];
                    break;
                case "--max-tex" when i + 1 < args.Length:
                    int.TryParse(args[++i], out maxTex);
                    break;
                case "--all":
                    fullMap = true;
                    break;
                case "--force":
                    forceOverwrite = true;
                    break;
                case "--col-only":
                    colOnly = true;
                    break;
                case "--with-col":
                    withCol = true;
                    break;
                case "--env-only":
                    envOnly = true;
                    break;
                case "--with-env":
                    withEnv = true;
                    break;
            }
        }

        if (string.IsNullOrWhiteSpace(gtavDir))
        {
            Console.Error.WriteLine("[Gta5Extractor] Missing GTA V directory. Pass --gtav <path> or set GTAV_DIR.");
            PrintUsage();
            return 1;
        }

        if (!fullMap && string.IsNullOrWhiteSpace(bboxArg))
        {
            bboxArg = "-2100,-1800,800,-300";
        }

        float minX = float.MinValue, minY = float.MinValue, maxX = float.MaxValue, maxY = float.MaxValue;
        if (!fullMap && bboxArg != null)
        {
            var parts = bboxArg.Split(',');
            if (parts.Length != 4)
            {
                Console.Error.WriteLine("Invalid --bbox format. Expected: minX,minY,maxX,maxY");
                return 1;
            }
            minX = float.Parse(parts[0], CultureInfo.InvariantCulture);
            minY = float.Parse(parts[1], CultureInfo.InvariantCulture);
            maxX = float.Parse(parts[2], CultureInfo.InvariantCulture);
            maxY = float.Parse(parts[3], CultureInfo.InvariantCulture);
        }

        var sw = Stopwatch.StartNew();
        Console.WriteLine($"[Gta5Extractor] GTA5 Path: {gtavDir}");
        Console.WriteLine($"[Gta5Extractor] Output:    {outDir}");
        Console.WriteLine(fullMap
            ? "[Gta5Extractor] Scope:     FULL MAP"
            : $"[Gta5Extractor] Scope:     BBox ({minX}, {minY}) -> ({maxX}, {maxY})");

        if (!Directory.Exists(gtavDir))
        {
            Console.Error.WriteLine($"GTA5 directory not found: {gtavDir}");
            return 1;
        }

        GTA5Keys.LoadFromPath(gtavDir, false);
        Console.WriteLine("[Gta5Extractor] Keys loaded. Scanning RPF archives & building GameFileCache...");

        var gfc = new GameFileCache(2147483648L, 10.0, gtavDir, false, "", false, "");
        gfc.Init(
            msg => { /* quiet status */ },
            err => Console.Error.WriteLine($"[GFC Err] {err}")
        );
        Console.WriteLine($"[Gta5Extractor] GameFileCache ready in {sw.Elapsed.TotalSeconds:F1}s. YMAPs: {gfc.YmapDict.Count}");

        if (envOnly)
        {
            return EnvExporter.Export(gfc, envOutPath, worldIndexPath, minX, minY, maxX, maxY, fullMap);
        }

        Directory.CreateDirectory(outDir);
        string entitiesPath = Path.Combine(outDir, "entities.json");

        if (colOnly)
        {
            return RunCollisionOnly(gfc, entitiesPath, outDir, minX, minY, maxX, maxY, fullMap, forceOverwrite, sw);
        }

        string archDir = Path.Combine(outDir, "archetypes");
        string texDir = Path.Combine(outDir, "textures");
        Directory.CreateDirectory(Path.Combine(archDir, "high"));
        Directory.CreateDirectory(Path.Combine(archDir, "med"));
        Directory.CreateDirectory(Path.Combine(archDir, "low"));

        var texResolver = new TextureResolver(gfc, texDir, maxTex);
        var glbExporter = new GlbExporter(texResolver);

        var exportedArchs = new Dictionary<uint, (bool hasHigh, bool hasMed, bool hasLow)>();
        var archTiers = new Dictionary<string, object>();
        var entitiesOut = new List<object>();
        var ydrCache = new Dictionary<uint, YdrFile?>();
        var yddCache = new Dictionary<uint, YddFile?>();
        var yftCache = new Dictionary<uint, YftFile?>();

        int ymapsScanned = 0;
        int ymapsMatched = 0;
        int missingArch = 0;
        int missingDrawable = 0;
        int totalYmaps = gfc.YmapDict.Count;

        foreach (var kv in gfc.YmapDict)
        {
            ymapsScanned++;
            if (ymapsScanned % 150 == 0 || ymapsScanned == totalYmaps)
            {
                double pct = (100.0 * ymapsScanned) / Math.Max(1, totalYmaps);
                Console.WriteLine($"  [Stage 1 Visuals] {ymapsScanned}/{totalYmaps} YMAPs ({pct:F1}%) | matched={ymapsMatched} | entities={entitiesOut.Count:N0} | archetypes={exportedArchs.Count:N0} | elapsed={sw.Elapsed.TotalSeconds:F1}s");
            }

            var entry = kv.Value;
            if (entry.Path != null && entry.Path.Contains("_prologue", StringComparison.OrdinalIgnoreCase))
                continue;
            var ymap = gfc.RpfMan.GetFile<YmapFile>(entry);
            if (ymap == null || ymap.IsScripted)
                continue;
            var ymapEnts = ymap.RootEntities ?? ymap.AllEntities;
            if (ymapEnts == null || ymapEnts.Length == 0)
                continue;

            if (!fullMap)
            {
                var emin = ymap._CMapData.entitiesExtentsMin;
                var emax = ymap._CMapData.entitiesExtentsMax;
                if (emax.X < minX || emin.X > maxX || emax.Y < minY || emin.Y > maxY)
                    continue;
            }

            ymapsMatched++;
            string ymapName = Path.GetFileNameWithoutExtension(entry.Name).ToLowerInvariant();

            for (int idx = 0; idx < ymapEnts.Length; idx++)
            {
                var ent = ymapEnts[idx];
                if (ent.MloInstance != null)
                    continue; // Skip MLO interior shell proxies; exterior shells are already separate entities
                var pos = ent.Position;
                if (!fullMap && (pos.X < minX || pos.X > maxX || pos.Y < minY || pos.Y > maxY))
                    continue;

                uint archHash = ent.CEntityDef.archetypeName.Hash;
                var arch = gfc.GetArchetype(archHash);
                if (arch == null)
                {
                    missingArch++;
                    continue;
                }

                string archName = SanitizeName(arch.Name);
                if (string.IsNullOrEmpty(archName)) archName = $"arch_{archHash:x8}";

                if (!exportedArchs.TryGetValue(archHash, out var tiers))
                {
                    var drawable = LoadDrawableSync(gfc, arch, ydrCache, yddCache, yftCache);
                    if (drawable != null)
                    {
                        tiers = glbExporter.ExportDrawableTiers(drawable, arch, archName, archDir, forceOverwrite);
                    }
                    else
                    {
                        tiers = (false, false, false);
                        missingDrawable++;
                    }
                    exportedArchs[archHash] = tiers;
                    if (tiers.hasHigh)
                    {
                        archTiers[archName] = new { high = tiers.hasHigh, med = tiers.hasMed, low = tiers.hasLow };
                    }
                }

                if (!tiers.hasHigh) continue;

                // Use CodeWalker's corrected Orientation (which inverts _CEntityDef.rotation for non-MLO entities)
                var rot = ent.Orientation;
                float sxy = ent.CEntityDef.scaleXY <= 0 ? 1.0f : ent.CEntityDef.scaleXY;
                float sz = ent.CEntityDef.scaleZ <= 0 ? 1.0f : ent.CEntityDef.scaleZ;

                entitiesOut.Add(new
                {
                    id = entitiesOut.Count,
                    archetype = archName,
                    archHash = $"{archHash:x8}",
                    ymap = ymapName,
                    lodLevel = ent.CEntityDef.lodLevel.ToString(),
                    lodDist = Math.Round(ent.CEntityDef.lodDist, 2),
                    parentIndex = ent.CEntityDef.parentIndex,
                    flags = ent.CEntityDef.flags,
                    posGta = new[] { Math.Round(pos.X, 4), Math.Round(pos.Y, 4), Math.Round(pos.Z, 4) },
                    posWeb = new[] { Math.Round(pos.X, 4), Math.Round(pos.Z, 4), Math.Round(-pos.Y, 4) },
                    rotWeb = new[] { Math.Round(rot.X, 5), Math.Round(rot.Z, 5), Math.Round(-rot.Y, 5), Math.Round(rot.W, 5) },
                    scaleWeb = new[] { Math.Round(sxy, 4), Math.Round(sz, 4), Math.Round(sxy, 4) }
                });
            }
        }

        var jsonOpts = new JsonSerializerOptions { WriteIndented = false };
        File.WriteAllText(entitiesPath, JsonSerializer.Serialize(new
        {
            gtavDir,
            bbox = fullMap ? "ALL" : bboxArg,
            entityCount = entitiesOut.Count,
            archetypeCount = exportedArchs.Count,
            textureCount = texResolver.ExportedCount,
            archTiers,
            entities = entitiesOut
        }, jsonOpts));

        Console.WriteLine($"[Gta5Extractor] Visual extraction done in {sw.Elapsed.TotalSeconds:F1}s!");
        Console.WriteLine($"  YMAPs scanned: {ymapsScanned}, matched: {ymapsMatched}");
        Console.WriteLine($"  Entities exported: {entitiesOut.Count}");
        Console.WriteLine($"  Archetypes processed: {exportedArchs.Count} (missingArch={missingArch}, missingDrawable={missingDrawable})");
        Console.WriteLine($"  New textures exported: {texResolver.ExportedCount}");
        Console.WriteLine($"  Manifest: {entitiesPath}");

        if (withEnv)
        {
            int envRc = EnvExporter.Export(gfc, envOutPath, worldIndexPath, minX, minY, maxX, maxY, fullMap);
            if (envRc != 0) return envRc;
        }

        if (withCol)
        {
            return RunCollisionOnly(gfc, entitiesPath, outDir, minX, minY, maxX, maxY, fullMap, forceOverwrite, sw);
        }
        return 0;
    }

    private static int RunCollisionOnly(
        GameFileCache gfc,
        string entitiesPath,
        string outDir,
        float minX, float minY, float maxX, float maxY,
        bool fullMap,
        bool forceOverwrite,
        Stopwatch sw)
    {
        if (!File.Exists(entitiesPath))
        {
            Console.Error.WriteLine($"Cannot run --col-only: missing {entitiesPath}");
            return 1;
        }

        Console.WriteLine("[Gta5Extractor] Exporting native collision meshes (YBN + Drawable.Bound)...");
        var colExporter = new CollisionExporter();

        string colStaticPath = Path.Combine(outDir, "col_static.bin");
        int staticTris = colExporter.ExportStaticYbns(gfc, minX, minY, maxX, maxY, fullMap, colStaticPath);

        string colArchDir = Path.Combine(outDir, "col_archetypes");
        Directory.CreateDirectory(colArchDir);

        var neededArchs = new Dictionary<uint, string>();
        using (var doc = JsonDocument.Parse(File.ReadAllText(entitiesPath)))
        {
            if (doc.RootElement.TryGetProperty("entities", out var entsArr))
            {
                foreach (var el in entsArr.EnumerateArray())
                {
                    string lod = el.GetProperty("lodLevel").GetString() ?? "";
                    if (!lod.Contains("HD", StringComparison.Ordinal)) continue;
                    uint flags = el.GetProperty("flags").GetUInt32();
                    if ((flags & 4u) != 0) continue; // Embedded collisions disabled by entity flags

                    string archName = el.GetProperty("archetype").GetString() ?? "";
                    string archHex = el.GetProperty("archHash").GetString() ?? "";
                    if (string.IsNullOrEmpty(archName) || !uint.TryParse(archHex, NumberStyles.HexNumber, CultureInfo.InvariantCulture, out uint archHash))
                        continue;

                    neededArchs.TryAdd(archHash, archName);
                }
            }
        }

        var ydrCache = new Dictionary<uint, YdrFile?>();
        var yddCache = new Dictionary<uint, YddFile?>();
        var yftCache = new Dictionary<uint, YftFile?>();
        var colArchTris = new Dictionary<string, int>();
        int colIdx = 0;
        int totalColArchs = neededArchs.Count;

        foreach (var kv in neededArchs)
        {
            colIdx++;
            if (colIdx % 500 == 0 || colIdx == totalColArchs)
            {
                double pct = (100.0 * colIdx) / Math.Max(1, totalColArchs);
                Console.WriteLine($"  [Stage 1 Collisions] {colIdx}/{totalColArchs} HD bounds ({pct:F1}%) | boundsFound={colArchTris.Count:N0} | elapsed={sw.Elapsed.TotalSeconds:F1}s");
            }

            uint archHash = kv.Key;
            string archName = kv.Value;
            string outBin = Path.Combine(colArchDir, $"{archName}.bin");

            if (!forceOverwrite && File.Exists(outBin))
            {
                long bytes = new FileInfo(outBin).Length;
                int existingTris = (int)(bytes / 36);
                if (existingTris > 0)
                {
                    colArchTris[archName] = existingTris;
                    continue;
                }
            }

            var arch = gfc.GetArchetype(archHash);
            if (arch == null) continue;
            var drawable = LoadDrawableSync(gfc, arch, ydrCache, yddCache, yftCache);
            if (drawable == null) continue;

            int tris = colExporter.ExportDrawableBound(drawable, outBin);
            if (tris > 0)
            {
                colArchTris[archName] = tris;
            }
        }

        string colManifestPath = Path.Combine(outDir, "col_manifest.json");
        File.WriteAllText(colManifestPath, JsonSerializer.Serialize(new
        {
            scope = fullMap ? "ALL" : $"{minX},{minY},{maxX},{maxY}",
            staticFile = "col_static.bin",
            staticYbnCount = colExporter.StaticYbnCount,
            staticTriangles = staticTris,
            skippedByChildFlags = colExporter.SkippedByChildFlags,
            skippedByMaterial = colExporter.SkippedByMaterial,
            archetypeBoundCount = colArchTris.Count,
            archetypes = colArchTris
        }, new JsonSerializerOptions { WriteIndented = false }));

        Console.WriteLine($"[Gta5Extractor] Collision export DONE in {sw.Elapsed.TotalSeconds:F1}s!");
        Console.WriteLine($"  Static YBNs: {colExporter.StaticYbnCount} ({staticTris:N0} tris) -> {colStaticPath}");
        Console.WriteLine($"  Entity Drawable Bounds: {colArchTris.Count} / {neededArchs.Count} HD archetypes -> {colArchDir}");
        Console.WriteLine($"  Manifest: {colManifestPath}");
        return 0;
    }

    private static DrawableBase? LoadDrawableSync(
        GameFileCache gfc,
        Archetype arch,
        Dictionary<uint, YdrFile?> ydrCache,
        Dictionary<uint, YddFile?> yddCache,
        Dictionary<uint, YftFile?> yftCache)
    {
        uint dHash = arch.Hash;

        if (arch.DrawableDict.Hash != 0)
        {
            if (!yddCache.TryGetValue(arch.DrawableDict.Hash, out var ydd))
            {
                var e = gfc.GetYddEntry(arch.DrawableDict.Hash);
                ydd = e != null ? gfc.RpfMan.GetFile<YddFile>(e) : null;
                if (yddCache.Count > 256) yddCache.Clear();
                yddCache[arch.DrawableDict.Hash] = ydd;
            }
            Drawable? d = null;
            ydd?.Dict?.TryGetValue(dHash, out d);
            if (d != null) return d;
        }

        if (!ydrCache.TryGetValue(dHash, out var ydr))
        {
            var e = gfc.GetYdrEntry(dHash);
            ydr = e != null ? gfc.RpfMan.GetFile<YdrFile>(e) : null;
            if (ydrCache.Count > 512) ydrCache.Clear();
            ydrCache[dHash] = ydr;
        }
        if (ydr?.Drawable != null) return ydr.Drawable;

        if (!yftCache.TryGetValue(dHash, out var yft))
        {
            var e = gfc.GetYftEntry(dHash);
            yft = e != null ? gfc.RpfMan.GetFile<YftFile>(e) : null;
            if (yftCache.Count > 256) yftCache.Clear();
            yftCache[dHash] = yft;
        }
        if (yft?.Fragment?.Drawable != null) return yft.Fragment.Drawable;

        return null;
    }

    private static string SanitizeName(string? name)
    {
        if (string.IsNullOrWhiteSpace(name)) return string.Empty;
        name = name.Trim().ToLowerInvariant();
        foreach (char c in Path.GetInvalidFileNameChars())
            name = name.Replace(c, '_');
        return name;
    }
}
