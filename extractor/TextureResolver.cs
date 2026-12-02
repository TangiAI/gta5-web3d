using System;
using System.Collections.Generic;
using System.IO;
using CodeWalker.GameFiles;
using CodeWalker.Utils;
using SixLabors.ImageSharp;
using SixLabors.ImageSharp.PixelFormats;
using SixLabors.ImageSharp.Processing;

namespace Gta5Extractor;

public class TextureResolver
{
    private readonly GameFileCache _gfc;
    private readonly string _texturesDir;
    private readonly int _maxTexSize;
    private readonly Dictionary<uint, string?> _resolvedCache = new();
    private readonly Dictionary<uint, YtdFile?> _ytdCache = new();
    private readonly Dictionary<uint, Texture> _globalTexCache = new();

    public int ExportedCount { get; private set; }

    public TextureResolver(GameFileCache gfc, string texturesDir, int maxTexSize = 512)
    {
        _gfc = gfc;
        _texturesDir = texturesDir;
        _maxTexSize = maxTexSize;
        Directory.CreateDirectory(_texturesDir);
        PreloadCommonSharedYtds();
    }

    private void PreloadCommonSharedYtds()
    {
        string[] commonNames = { "vehshare", "vehshare_truck", "map_shared", "graphics", "skydome" };
        foreach (var name in commonNames)
        {
            uint h = JenkHash.GenHash(name);
            LoadYtdSync(h);
        }
    }

    public string? ResolveAndExport(uint texHash, string? texNameHint, DrawableBase drawable, Archetype? archetype)
    {
        if (texHash == 0) return null;
        if (_resolvedCache.TryGetValue(texHash, out var cachedPath))
            return cachedPath;

        Texture? tex = FindTexture(texHash, drawable, archetype);
        if (tex == null)
        {
            _resolvedCache[texHash] = null;
            return null;
        }

        string safeName = SanitizeFileName(string.IsNullOrWhiteSpace(tex.Name) ? (texNameHint ?? $"tex_{texHash:x8}") : tex.Name);
        string outPath = Path.Combine(_texturesDir, $"{safeName}_{texHash:x8}.png");

        if (!File.Exists(outPath))
        {
            try
            {
                byte[]? bgra = DDSIO.GetPixels(tex, 0);
                if (bgra == null || bgra.Length < tex.Width * tex.Height * 4)
                {
                    _resolvedCache[texHash] = null;
                    return null;
                }

                using var img = Image.LoadPixelData<Bgra32>(bgra, tex.Width, tex.Height);
                if (_maxTexSize > 0 && (img.Width > _maxTexSize || img.Height > _maxTexSize))
                {
                    int newW = img.Width >= img.Height ? _maxTexSize : Math.Max(1, (int)Math.Round(img.Width * ((double)_maxTexSize / img.Height)));
                    int newH = img.Height >= img.Width ? _maxTexSize : Math.Max(1, (int)Math.Round(img.Height * ((double)_maxTexSize / img.Width)));
                    img.Mutate(x => x.Resize(newW, newH));
                }

                img.SaveAsPng(outPath);
                ExportedCount++;
            }
            catch
            {
                _resolvedCache[texHash] = null;
                return null;
            }
        }

        _resolvedCache[texHash] = outPath;
        return outPath;
    }

    private Texture? FindTexture(uint texHash, DrawableBase drawable, Archetype? archetype)
    {
        // 1. Embedded in Drawable ShaderGroup
        var emb = drawable.ShaderGroup?.TextureDictionary?.Lookup(texHash);
        if (emb != null) return emb;

        // 2. Archetype's TextureDictionary + gtxd.ymt parent chain (+ HD YTD variant)
        uint ytdHash = archetype?._BaseArchetypeDef.textureDictionary.Hash ?? 0;
        if (ytdHash != 0)
        {
            var visited = new HashSet<uint>();
            while (ytdHash != 0 && visited.Add(ytdHash))
            {
                var ytd = LoadYtdSync(ytdHash);
                if (ytd?.TextureDict != null)
                {
                    var t = ytd.TextureDict.Lookup(texHash);
                    if (t != null) return t;
                }
                uint hdHash = _gfc.TryGetHDTextureHash(ytdHash);
                if (hdHash != 0 && hdHash != ytdHash)
                {
                    var hdYtd = LoadYtdSync(hdHash);
                    var t = hdYtd?.TextureDict?.Lookup(texHash);
                    if (t != null) return t;
                }
                ytdHash = _gfc.TryGetParentYtdHash(ytdHash);
            }
        }

        // 3. Global cache of textures indexed from all previously loaded YTDs
        if (_globalTexCache.TryGetValue(texHash, out var globalTex))
            return globalTex;

        return null;
    }

    private YtdFile? LoadYtdSync(uint ytdHash)
    {
        if (_ytdCache.TryGetValue(ytdHash, out var cached)) return cached;
        var entry = _gfc.GetYtdEntry(ytdHash);
        YtdFile? ytd = null;
        if (entry != null)
        {
            ytd = _gfc.RpfMan.GetFile<YtdFile>(entry);
            if (ytd?.TextureDict?.Textures?.data_items != null)
            {
                foreach (var t in ytd.TextureDict.Textures.data_items)
                {
                    if (t != null && t.NameHash != 0 && !_globalTexCache.ContainsKey(t.NameHash))
                        _globalTexCache[t.NameHash] = t;
                }
            }
        }
        if (_ytdCache.Count > 1024) _ytdCache.Clear();
        _ytdCache[ytdHash] = ytd;
        return ytd;
    }

    private static string SanitizeFileName(string name)
    {
        foreach (char c in Path.GetInvalidFileNameChars())
            name = name.Replace(c, '_');
        return name.ToLowerInvariant();
    }
}
