using System;
using System.Collections.Generic;
using System.IO;
using System.Numerics;
using CodeWalker.GameFiles;
using SharpGLTF.Geometry;
using SharpGLTF.Geometry.VertexTypes;
using SharpGLTF.Materials;
using SharpGLTF.Scenes;
using SdxMatrix = SharpDX.Matrix;
using SdxVector3 = SharpDX.Vector3;

namespace Gta5Extractor;

using VERTEX = VertexBuilder<VertexPositionNormal, VertexColor1Texture1, VertexEmpty>;

public class GlbExporter
{
    private readonly TextureResolver _texResolver;
    private readonly Dictionary<string, MaterialBuilder> _materialCache = new();

    private static readonly string[] DiffuseParamNames =
    {
        "DiffuseSampler",
        "TextureSampler_layer0",
        "TextureSampler",
        "ColourSampler",
        "shader_cableDiffuse",
        "DiffuseSampler2",
        "DiffuseSampler3"
    };

    public GlbExporter(TextureResolver texResolver)
    {
        _texResolver = texResolver;
    }

    public (bool hasHigh, bool hasMed, bool hasLow) ExportDrawableTiers(
        DrawableBase drawable, Archetype? archetype, string archName, string archBaseDir, bool forceOverwrite = false)
    {
        var highModels = drawable.DrawableModels?.High;
        var medModels = drawable.DrawableModels?.Med;
        var lowModels = drawable.DrawableModels?.Low ?? drawable.DrawableModels?.VLow;

        bool hasHigh = false;
        bool hasMed = false;
        bool hasLow = false;

        var primaryModels = highModels ?? medModels ?? lowModels;
        if (primaryModels != null && primaryModels.Length > 0)
        {
            string highPath = Path.Combine(archBaseDir, "high", $"{archName}.glb");
            hasHigh = (!forceOverwrite && File.Exists(highPath)) || ExportModelArray(primaryModels, drawable, archetype, highPath);
        }

        if (medModels != null && medModels.Length > 0 && medModels != highModels)
        {
            string medPath = Path.Combine(archBaseDir, "med", $"{archName}.glb");
            hasMed = (!forceOverwrite && File.Exists(medPath)) || ExportModelArray(medModels, drawable, archetype, medPath);
        }

        if (lowModels != null && lowModels.Length > 0 && lowModels != highModels && lowModels != medModels)
        {
            string lowPath = Path.Combine(archBaseDir, "low", $"{archName}.glb");
            hasLow = (!forceOverwrite && File.Exists(lowPath)) || ExportModelArray(lowModels, drawable, archetype, lowPath);
        }

        return (hasHigh, hasMed, hasLow);
    }

    private static SdxMatrix[]? ComputeModelBoneTransforms(DrawableBase drawable, DrawableModel[] models)
    {
        var skeleton = drawable.Skeleton;
        if (skeleton == null) return null;

        SdxMatrix[]? modelTransforms = skeleton.Transformations;
        bool usePose = false;

        if (drawable is FragDrawable fd && fd.OwnerFragment?.BoneTransforms?.Items != null)
        {
            var poseItems = fd.OwnerFragment.BoneTransforms.Items;
            int n = Math.Min(poseItems.Length, modelTransforms?.Length ?? poseItems.Length);
            var poseMats = new SdxMatrix[n];
            for (int i = 0; i < n; i++)
            {
                var p = poseItems[i];
                var r1 = p.Row1;
                var r2 = p.Row2;
                var r3 = p.Row3;
                poseMats[i] = new SdxMatrix(
                    r1.X, r2.X, r3.X, 0f,
                    r1.Y, r2.Y, r3.Y, 0f,
                    r1.Z, r2.Z, r3.Z, 0f,
                    r1.W, r2.W, r3.W, 1f
                );
            }
            modelTransforms = poseMats;
            usePose = true;
        }

        if (modelTransforms == null || modelTransforms.Length == 0)
            return null;

        var result = new SdxMatrix[models.Length];
        short[]? pinds = skeleton.ParentIndices;

        for (int mi = 0; mi < models.Length; mi++)
        {
            var model = models[mi];
            if (model == null || model.HasSkin == 1)
            {
                result[mi] = SdxMatrix.Identity;
                continue;
            }

            int boneIdx = model.BoneIndex;
            SdxMatrix trans = (boneIdx >= 0 && boneIdx < modelTransforms.Length)
                ? modelTransforms[boneIdx]
                : SdxMatrix.Identity;

            if (!usePose && pinds != null)
            {
                trans.Column4 = SharpDX.Vector4.UnitW;
                short parentIdx = (boneIdx >= 0 && boneIdx < pinds.Length) ? pinds[boneIdx] : (short)-1;
                int guard = 0;
                while (parentIdx >= 0 && parentIdx < pinds.Length && guard++ < 64)
                {
                    SdxMatrix ptrans = (parentIdx < modelTransforms.Length) ? modelTransforms[parentIdx] : SdxMatrix.Identity;
                    ptrans.Column4 = SharpDX.Vector4.UnitW;
                    trans = SdxMatrix.Multiply(trans, ptrans);
                    parentIdx = pinds[parentIdx];
                }
            }

            result[mi] = trans;
        }

        return result;
    }

    public bool ExportModelArray(DrawableModel[] models, DrawableBase drawable, Archetype? archetype, string outGlbPath)
    {
        var meshBuilder = new MeshBuilder<VertexPositionNormal, VertexColor1Texture1, VertexEmpty>(
            Path.GetFileNameWithoutExtension(outGlbPath));

        SdxMatrix[]? boneMats = ComputeModelBoneTransforms(drawable, models);
        int totalTris = 0;

        for (int mi = 0; mi < models.Length; mi++)
        {
            var model = models[mi];
            if (model?.Geometries == null) continue;

            SdxMatrix boneMat = (boneMats != null && mi < boneMats.Length) ? boneMats[mi] : SdxMatrix.Identity;
            bool hasBoneMat = boneMat != SdxMatrix.Identity;

            foreach (var geom in model.Geometries)
            {
                if (geom?.VertexData?.VertexBytes == null || geom.IndexBuffer?.Indices == null)
                    continue;

                var vd = geom.VertexData;
                var indices = geom.IndexBuffer.Indices;
                if (vd.VertexCount <= 0 || indices.Length < 3)
                    continue;

                string sFile = geom.Shader?.FileName.ToString().ToLowerInvariant() ?? "";
                string sName = geom.Shader?.Name.ToString().ToLowerInvariant() ?? "";
                if (sFile.Contains("mirror") || sFile.Contains("portal") || sFile.Contains("occlud") ||
                    sFile.StartsWith("water_") || sFile.Contains("amb_only") || sFile.Contains("normal_only") ||
                    sFile.Contains("spec_only") || sName.Contains("mirror") || sName.Contains("occlud"))
                    continue;

                var mat = BuildMaterial(geom.Shader, drawable, archetype);
                var prim = meshBuilder.UsePrimitive(mat);

                uint flags = vd.Info?.Flags ?? 0;
                bool hasPos = (flags & (1u << (int)VertexSemantics.Position)) != 0;
                if (!hasPos) continue;

                bool hasNorm = (flags & (1u << (int)VertexSemantics.Normal)) != 0;
                bool hasCol = (flags & (1u << (int)VertexSemantics.Colour0)) != 0;
                bool hasUv0 = (flags & (1u << (int)VertexSemantics.TexCoord0)) != 0;

                var verts = new VERTEX[vd.VertexCount];
                for (int v = 0; v < vd.VertexCount; v++)
                {
                    Vector3 p = ReadVec3(vd, v, (int)VertexSemantics.Position);
                    if (hasBoneMat)
                    {
                        var tp = SdxVector3.TransformCoordinate(new SdxVector3(p.X, p.Y, p.Z), boneMat);
                        p = new Vector3(tp.X, tp.Y, tp.Z);
                    }
                    Vector3 posWeb = new Vector3(p.X, p.Z, -p.Y);

                    Vector3 normWeb = Vector3.UnitY;
                    if (hasNorm)
                    {
                        Vector3 n = ReadVec3(vd, v, (int)VertexSemantics.Normal);
                        if (hasBoneMat)
                        {
                            var tn = SdxVector3.TransformNormal(new SdxVector3(n.X, n.Y, n.Z), boneMat);
                            n = new Vector3(tn.X, tn.Y, tn.Z);
                        }
                        normWeb = new Vector3(n.X, n.Z, -n.Y);
                        if (normWeb.LengthSquared() > 1e-6f)
                            normWeb = Vector3.Normalize(normWeb);
                        else
                            normWeb = Vector3.UnitY;
                    }

                    Vector4 col = Vector4.One;
                    if (hasCol)
                    {
                        var c = vd.GetColour(v, (int)VertexSemantics.Colour0);
                        float ao = Math.Clamp((c.G * 0.65f + c.R * 0.35f) / 255f, 0.42f, 1.0f);
                        col = new Vector4(ao, ao, ao, 1.0f);
                    }

                    Vector2 uv = Vector2.Zero;
                    if (hasUv0)
                    {
                        uv = ReadVec2(vd, v, (int)VertexSemantics.TexCoord0);
                    }

                    verts[v] = new VERTEX(
                        new VertexPositionNormal(posWeb, normWeb),
                        new VertexColor1Texture1(col, uv)
                    );
                }

                for (int i = 0; i + 2 < indices.Length; i += 3)
                {
                    ushort i0 = indices[i];
                    ushort i1 = indices[i + 1];
                    ushort i2 = indices[i + 2];
                    if (i0 < verts.Length && i1 < verts.Length && i2 < verts.Length)
                    {
                        prim.AddTriangle(verts[i0], verts[i1], verts[i2]);
                        totalTris++;
                    }
                }
            }
        }

        if (totalTris == 0)
            return false;

        var scene = new SceneBuilder();
        scene.AddRigidMesh(meshBuilder, Matrix4x4.Identity);
        var gltf = scene.ToGltf2();
        Directory.CreateDirectory(Path.GetDirectoryName(outGlbPath)!);
        gltf.SaveGLB(outGlbPath);
        return true;
    }

    private MaterialBuilder BuildMaterial(ShaderFX? shader, DrawableBase drawable, Archetype? archetype)
    {
        string shaderFile = shader?.FileName.ToString().ToLowerInvariant() ?? "";
        string shaderName = shader?.Name.ToString().ToLowerInvariant() ?? "default";

        uint texHash = 0;
        string? texNameHint = null;

        if (shader?.ParametersList?.Parameters != null && shader.ParametersList.Hashes != null)
        {
            var hashes = shader.ParametersList.Hashes;
            var parms = shader.ParametersList.Parameters;

            foreach (var targetParam in DiffuseParamNames)
            {
                for (int i = 0; i < hashes.Length && i < parms.Length; i++)
                {
                    if (string.Equals(hashes[i].ToString(), targetParam, StringComparison.OrdinalIgnoreCase))
                    {
                        if (parms[i]?.Data is TextureBase tb)
                        {
                            texHash = tb.NameHash;
                            texNameHint = tb.Name;
                            break;
                        }
                    }
                }
                if (texHash != 0) break;
            }

            if (texHash == 0)
            {
                for (int i = 0; i < hashes.Length && i < parms.Length; i++)
                {
                    string hName = hashes[i].ToString().ToLowerInvariant();
                    if ((hName.Contains("diffuse") || hName.Contains("texturesampler") || hName.Contains("colour")) &&
                        parms[i]?.Data is TextureBase tb)
                    {
                        texHash = tb.NameHash;
                        texNameHint = tb.Name;
                        break;
                    }
                }
            }
        }

        string? texPath = texHash != 0 ? _texResolver.ResolveAndExport(texHash, texNameHint, drawable, archetype) : null;

        // Classify AlphaMode strictly by ShaderFile (.sps) / ShaderName (never by RenderBucket alone,
        // because GTA5 opaque concrete/bridges store specular in alpha and would get holes if masked!)
        AlphaMode alphaMode = AlphaMode.OPAQUE;
        bool doubleSided = false;

        if (shaderFile.Contains("cutout") || shaderFile.Contains("trees") ||
            shaderName.Contains("cutout") || shaderName.Contains("trees"))
        {
            alphaMode = AlphaMode.MASK;
            doubleSided = true;
        }
        else if (shaderFile.Contains("alpha") || shaderFile.Contains("glass") || shaderFile.Contains("decal") ||
                 shaderName.Contains("alpha") || shaderName.Contains("glass") || shaderName.Contains("decal"))
        {
            alphaMode = AlphaMode.BLEND;
        }

        string matKey = $"{texPath ?? "none"}|{alphaMode}|{doubleSided}";
        if (_materialCache.TryGetValue(matKey, out var cachedMat))
            return cachedMat;

        var mb = new MaterialBuilder($"mat_{_materialCache.Count}")
            .WithDoubleSide(doubleSided)
            .WithMetallicRoughnessShader()
            .WithMetallicRoughness(0.05f, 0.90f)
            .WithAlpha(alphaMode, 0.45f);

        if (texPath != null && File.Exists(texPath))
        {
            mb.WithChannelImage(KnownChannel.BaseColor, texPath);
        }
        else
        {
            mb.WithBaseColor(new Vector4(0.75f, 0.75f, 0.78f, 1.0f));
        }

        _materialCache[matKey] = mb;
        return mb;
    }

    private static Vector3 ReadVec3(VertexData vd, int v, int compIndex)
    {
        var ct = vd.Info.GetComponentType(compIndex);
        switch (ct)
        {
            case VertexComponentType.Float3:
                {
                    var s = vd.GetVector3(v, compIndex);
                    return new Vector3(s.X, s.Y, s.Z);
                }
            case VertexComponentType.Float4:
                {
                    var s = vd.GetVector4(v, compIndex);
                    return new Vector3(s.X, s.Y, s.Z);
                }
            case VertexComponentType.RGBA8SNorm:
                {
                    var s = vd.GetRGBA8SNorm(v, compIndex);
                    return new Vector3(s.X, s.Y, s.Z);
                }
            case VertexComponentType.Half4:
                {
                    var s = vd.GetHalf4(v, compIndex);
                    return new Vector3((float)s.X, (float)s.Y, (float)s.Z);
                }
            default:
                return Vector3.Zero;
        }
    }

    private static Vector2 ReadVec2(VertexData vd, int v, int compIndex)
    {
        var ct = vd.Info.GetComponentType(compIndex);
        switch (ct)
        {
            case VertexComponentType.Float2:
                {
                    var s = vd.GetVector2(v, compIndex);
                    return new Vector2(s.X, s.Y);
                }
            case VertexComponentType.Half2:
                {
                    var s = vd.GetHalf2(v, compIndex);
                    return new Vector2((float)s.X, (float)s.Y);
                }
            case VertexComponentType.Float4:
                {
                    var s = vd.GetVector4(v, compIndex);
                    return new Vector2(s.X, s.Y);
                }
            default:
                return Vector2.Zero;
        }
    }
}
