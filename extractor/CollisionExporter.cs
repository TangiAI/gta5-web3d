using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using CodeWalker.GameFiles;
using CodeWalker.World;
using SharpDX;

namespace Gta5Extractor;

public class CollisionExporter
{
    private static readonly Vector3[] IcoVerts;
    private static readonly int[] IcoIndices;

    static CollisionExporter()
    {
        float t = (1f + MathF.Sqrt(5f)) * 0.5f;
        var raw = new[]
        {
            new Vector3(-1,  t,  0), new Vector3( 1,  t,  0), new Vector3(-1, -t,  0), new Vector3( 1, -t,  0),
            new Vector3( 0, -1,  t), new Vector3( 0,  1,  t), new Vector3( 0, -1, -t), new Vector3( 0,  1, -t),
            new Vector3( t,  0, -1), new Vector3( t,  0,  1), new Vector3(-t,  0, -1), new Vector3(-t,  0,  1),
        };
        IcoVerts = new Vector3[raw.Length];
        for (int i = 0; i < raw.Length; i++)
        {
            var v = raw[i];
            v.Normalize();
            // Inflate slightly (~1.06) so circumscribed low-poly sphere encloses radius cleanly
            IcoVerts[i] = v * 1.06f;
        }
        IcoIndices = new[]
        {
            0,11,5,  0,5,1,  0,1,7,  0,7,10,  0,10,11,
            1,5,9,  5,11,4, 11,10,2, 10,7,6,  7,1,8,
            3,9,4,  3,4,2,  3,2,6,  3,6,8,  3,8,9,
            4,9,5,  2,4,11, 6,2,10, 8,6,7,  9,8,1
        };
    }

    public int SkippedByChildFlags { get; private set; }
    public int SkippedByMaterial { get; private set; }
    public int StaticYbnCount { get; private set; }
    public int StaticTriangles { get; private set; }
    public int ArchetypeBoundsExported { get; private set; }

    private static bool IsNonBlockingMaterial(byte matIndex)
    {
        if (BoundsMaterialTypes.Materials == null || matIndex >= BoundsMaterialTypes.Materials.Count)
            return false;
        string? name = BoundsMaterialTypes.Materials[matIndex].Name;
        if (string.IsNullOrEmpty(name)) return false;

        // Skip water/puddles and purely penetrable foliage materials
        if (name.Contains("WATER", StringComparison.OrdinalIgnoreCase) ||
            name.Contains("PUDDLE", StringComparison.OrdinalIgnoreCase) ||
            name.Contains("FOLIAGE", StringComparison.OrdinalIgnoreCase) ||
            name.Contains("BUSH", StringComparison.OrdinalIgnoreCase) ||
            name.Contains("LEAVES", StringComparison.OrdinalIgnoreCase))
        {
            return true;
        }
        return false;
    }

    private static bool ShouldKeepChild(Bounds child)
    {
        var f1 = child.CompositeFlags1.Flags1;
        var f2 = child.CompositeFlags1.Flags2;

        // Flags2 specifies what collision types interact with this child; if non-zero and excludes PED, skip it
        if (f2 != EBoundCompositeFlags.NONE && (f2 & EBoundCompositeFlags.PED) == 0)
            return false;

        // River / water volumes
        if ((f1 & EBoundCompositeFlags.MAP_RIVER) != 0 &&
            (f1 & ~(EBoundCompositeFlags.MAP_RIVER | EBoundCompositeFlags.NONE)) == 0)
            return false;

        // Purely non-ped types (foliage/plant/projectile/smoke/test probes) without structural types
        var nonPedMask = EBoundCompositeFlags.FOLIAGE | EBoundCompositeFlags.PLANT |
                         EBoundCompositeFlags.PROJECTILE | EBoundCompositeFlags.EXPLOSION |
                         EBoundCompositeFlags.PICKUP | EBoundCompositeFlags.SMOKE |
                         EBoundCompositeFlags.TEST_WEAPON | EBoundCompositeFlags.TEST_CAMERA |
                         EBoundCompositeFlags.TEST_AI | EBoundCompositeFlags.TEST_SCRIPT |
                         EBoundCompositeFlags.MAP_RIVER;

        var structuralMask = EBoundCompositeFlags.PED | EBoundCompositeFlags.MAP_COVER |
                             EBoundCompositeFlags.MAP_DYNAMIC | EBoundCompositeFlags.MAP_VEHICLE |
                             EBoundCompositeFlags.OBJECT | EBoundCompositeFlags.MAP_STAIRS |
                             EBoundCompositeFlags.MAP_DEEP_SURFACE | EBoundCompositeFlags.MAP_ANIMAL;

        if ((f1 & nonPedMask) != 0 && (f1 & structuralMask) == 0)
            return false;

        return true;
    }

    private static void WriteTriWeb(BinaryWriter bw, in Vector3 aGta, in Vector3 bGta, in Vector3 cGta)
    {
        // GTA Z-up (x, y, z) -> Web3D Y-up (x, z, -y)
        bw.Write(aGta.X); bw.Write(aGta.Z); bw.Write(-aGta.Y);
        bw.Write(bGta.X); bw.Write(bGta.Z); bw.Write(-bGta.Y);
        bw.Write(cGta.X); bw.Write(cGta.Z); bw.Write(-cGta.Y);
    }

    private static int EmitBoxFromBasis(
        BinaryWriter bw,
        in Vector3 corner,
        in Vector3 e1,
        in Vector3 e2,
        in Vector3 e3,
        in Matrix xform)
    {
        Vector3 v000 = Vector3.TransformCoordinate(corner, xform);
        Vector3 v100 = Vector3.TransformCoordinate(corner + e1, xform);
        Vector3 v010 = Vector3.TransformCoordinate(corner + e2, xform);
        Vector3 v110 = Vector3.TransformCoordinate(corner + e1 + e2, xform);
        Vector3 v001 = Vector3.TransformCoordinate(corner + e3, xform);
        Vector3 v101 = Vector3.TransformCoordinate(corner + e1 + e3, xform);
        Vector3 v011 = Vector3.TransformCoordinate(corner + e2 + e3, xform);
        Vector3 v111 = Vector3.TransformCoordinate(corner + e1 + e2 + e3, xform);

        // 6 faces * 2 tris = 12 tris
        WriteTriWeb(bw, v000, v010, v110); WriteTriWeb(bw, v000, v110, v100); // -e3
        WriteTriWeb(bw, v001, v101, v111); WriteTriWeb(bw, v001, v111, v011); // +e3
        WriteTriWeb(bw, v000, v100, v101); WriteTriWeb(bw, v000, v101, v001); // -e2
        WriteTriWeb(bw, v010, v011, v111); WriteTriWeb(bw, v010, v111, v110); // +e2
        WriteTriWeb(bw, v000, v001, v011); WriteTriWeb(bw, v000, v011, v010); // -e1
        WriteTriWeb(bw, v100, v110, v111); WriteTriWeb(bw, v100, v111, v101); // +e1
        return 12;
    }

    private static int EmitSphere(BinaryWriter bw, in Vector3 center, float radius, in Matrix xform)
    {
        if (radius <= 0.005f) return 0;
        var worldVerts = new Vector3[IcoVerts.Length];
        for (int i = 0; i < IcoVerts.Length; i++)
        {
            worldVerts[i] = Vector3.TransformCoordinate(center + IcoVerts[i] * radius, xform);
        }
        int tris = 0;
        for (int i = 0; i + 2 < IcoIndices.Length; i += 3)
        {
            WriteTriWeb(bw, worldVerts[IcoIndices[i]], worldVerts[IcoIndices[i + 1]], worldVerts[IcoIndices[i + 2]]);
            tris++;
        }
        return tris;
    }

    private static int EmitCylinderOrCapsule(
        BinaryWriter bw,
        in Vector3 p1,
        in Vector3 p2,
        float radius,
        bool isCapsule,
        in Matrix xform)
    {
        if (radius <= 0.005f) return 0;
        Vector3 axis = p2 - p1;
        float len = axis.Length();
        if (len < 1e-4f)
        {
            return EmitSphere(bw, p1, radius, xform);
        }

        Vector3 dir = axis / len;
        Vector3 perp1 = MathF.Abs(dir.Z) < 0.9f
            ? Vector3.Cross(dir, Vector3.UnitZ)
            : Vector3.Cross(dir, Vector3.UnitX);
        perp1.Normalize();
        Vector3 perp2 = Vector3.Cross(dir, perp1);
        perp2.Normalize();

        Vector3 q1 = isCapsule ? (p1 - dir * radius) : p1;
        Vector3 q2 = isCapsule ? (p2 + dir * radius) : p2;

        const int segs = 8;
        var ring1 = new Vector3[segs];
        var ring2 = new Vector3[segs];
        for (int s = 0; s < segs; s++)
        {
            float ang = (MathF.PI * 2f * s) / segs;
            Vector3 radial = (perp1 * MathF.Cos(ang) + perp2 * MathF.Sin(ang)) * (radius * 1.04f);
            ring1[s] = Vector3.TransformCoordinate(p1 + radial, xform);
            ring2[s] = Vector3.TransformCoordinate(p2 + radial, xform);
        }
        Vector3 cap1 = Vector3.TransformCoordinate(q1, xform);
        Vector3 cap2 = Vector3.TransformCoordinate(q2, xform);

        int tris = 0;
        for (int s = 0; s < segs; s++)
        {
            int next = (s + 1) % segs;
            WriteTriWeb(bw, ring1[s], ring2[s], ring2[next]);
            WriteTriWeb(bw, ring1[s], ring2[next], ring1[next]);
            WriteTriWeb(bw, cap1, ring1[next], ring1[s]);
            WriteTriWeb(bw, cap2, ring2[s], ring2[next]);
            tris += 4;
        }
        return tris;
    }

    private int EmitBound(Bounds? bound, in Matrix parentTransform, BinaryWriter bw, bool checkChildFlags)
    {
        if (bound == null) return 0;
        if (checkChildFlags && !ShouldKeepChild(bound))
        {
            SkippedByChildFlags++;
            return 0;
        }

        if (bound is BoundComposite comp)
        {
            int count = 0;
            var children = comp.Children?.data_items;
            if (children == null) return 0;
            Matrix compXform = parentTransform;
            for (int i = 0; i < children.Length; i++)
            {
                var child = children[i];
                if (child == null) continue;
                count += EmitBound(child, compXform, bw, checkChildFlags: true);
            }
            return count;
        }

        // Combined transform: bound.Transform (child local transform in Composite) followed by parentTransform
        Matrix worldXform = Matrix.Multiply(bound.Transform, parentTransform);

        if (bound is BoundGeometry bgeom)
        {
            if (bgeom.Polygons == null || bgeom.Vertices == null) return 0;
            int tris = 0;
            Vector3 centerGeom = bgeom.CenterGeom;

            for (int i = 0; i < bgeom.Polygons.Length; i++)
            {
                var poly = bgeom.Polygons[i];
                if (poly == null) continue;

                if (IsNonBlockingMaterial((byte)poly.Material.Type))
                {
                    SkippedByMaterial++;
                    continue;
                }

                switch (poly.Type)
                {
                    case BoundPolygonType.Triangle:
                    {
                        var pt = (BoundPolygonTriangle)poly;
                        Vector3 p1 = Vector3.TransformCoordinate(bgeom.GetVertex(pt.vertIndex1) + centerGeom, worldXform);
                        Vector3 p2 = Vector3.TransformCoordinate(bgeom.GetVertex(pt.vertIndex2) + centerGeom, worldXform);
                        Vector3 p3 = Vector3.TransformCoordinate(bgeom.GetVertex(pt.vertIndex3) + centerGeom, worldXform);
                        WriteTriWeb(bw, p1, p2, p3);
                        tris++;
                        break;
                    }
                    case BoundPolygonType.Box:
                    {
                        var pb = (BoundPolygonBox)poly;
                        Vector3 p1 = bgeom.GetVertex(pb.boxIndex1) + centerGeom;
                        Vector3 p2 = bgeom.GetVertex(pb.boxIndex2) + centerGeom;
                        Vector3 p3 = bgeom.GetVertex(pb.boxIndex3) + centerGeom;
                        Vector3 p4 = bgeom.GetVertex(pb.boxIndex4) + centerGeom;
                        Vector3 a1 = ((p3 + p4) - (p1 + p2)) * 0.5f;
                        Vector3 e1 = a1;
                        Vector3 e2 = (p3 - a1) - p1;
                        Vector3 e3 = (p4 - a1) - p1;
                        tris += EmitBoxFromBasis(bw, p1, e1, e2, e3, worldXform);
                        break;
                    }
                    case BoundPolygonType.Sphere:
                    {
                        var ps = (BoundPolygonSphere)poly;
                        Vector3 c = bgeom.GetVertex(ps.sphereIndex) + centerGeom;
                        tris += EmitSphere(bw, c, ps.sphereRadius, worldXform);
                        break;
                    }
                    case BoundPolygonType.Capsule:
                    {
                        var pc = (BoundPolygonCapsule)poly;
                        Vector3 p1 = bgeom.GetVertex(pc.capsuleIndex1) + centerGeom;
                        Vector3 p2 = bgeom.GetVertex(pc.capsuleIndex2) + centerGeom;
                        tris += EmitCylinderOrCapsule(bw, p1, p2, pc.capsuleRadius, isCapsule: true, worldXform);
                        break;
                    }
                    case BoundPolygonType.Cylinder:
                    {
                        var py = (BoundPolygonCylinder)poly;
                        Vector3 p1 = bgeom.GetVertex(py.cylinderIndex1) + centerGeom;
                        Vector3 p2 = bgeom.GetVertex(py.cylinderIndex2) + centerGeom;
                        tris += EmitCylinderOrCapsule(bw, p1, p2, py.cylinderRadius, isCapsule: false, worldXform);
                        break;
                    }
                }
            }
            return tris;
        }

        if (IsNonBlockingMaterial(bound.MaterialIndex))
        {
            SkippedByMaterial++;
            return 0;
        }

        if (bound is BoundBox bbox)
        {
            Vector3 extent = bbox.BoxMax - bbox.BoxMin;
            return EmitBoxFromBasis(
                bw,
                bbox.BoxMin,
                new Vector3(extent.X, 0, 0),
                new Vector3(0, extent.Y, 0),
                new Vector3(0, 0, extent.Z),
                worldXform
            );
        }
        if (bound is BoundSphere bsph)
        {
            return EmitSphere(bw, bsph.SphereCenter, bsph.SphereRadius, worldXform);
        }
        if (bound is BoundCapsule bcap)
        {
            float extent = MathF.Max(0f, bcap.SphereRadius - bcap.Margin);
            Vector3 p1 = bcap.SphereCenter - new Vector3(0, extent, 0);
            Vector3 p2 = bcap.SphereCenter + new Vector3(0, extent, 0);
            return EmitCylinderOrCapsule(bw, p1, p2, bcap.Margin, isCapsule: true, worldXform);
        }
        if (bound is BoundCylinder bcyl)
        {
            Vector3 extent = bcyl.BoxMax - bcyl.BoxMin;
            float halfLen = MathF.Abs(extent.Y) * 0.5f;
            float rad = MathF.Abs(extent.X) * 0.5f;
            Vector3 p1 = bcyl.SphereCenter - new Vector3(0, halfLen, 0);
            Vector3 p2 = bcyl.SphereCenter + new Vector3(0, halfLen, 0);
            return EmitCylinderOrCapsule(bw, p1, p2, rad, isCapsule: false, worldXform);
        }
        if (bound is BoundDisc bdisc)
        {
            Vector3 p1 = bdisc.SphereCenter - new Vector3(bdisc.Margin, 0, 0);
            Vector3 p2 = bdisc.SphereCenter + new Vector3(bdisc.Margin, 0, 0);
            return EmitCylinderOrCapsule(bw, p1, p2, bdisc.SphereRadius, isCapsule: false, worldXform);
        }

        return 0;
    }

    public int ExportStaticYbns(
        GameFileCache gfc,
        float minX, float minY, float maxX, float maxY,
        bool fullMap,
        string outStaticBinPath)
    {
        BoundsMaterialTypes.Init(gfc);

        var space = new Space();
        space.Init(gfc, _ => { });

        var gtaMin = fullMap ? new Vector3(-16000f, -16000f, -2000f) : new Vector3(minX - 64f, minY - 64f, -2000f);
        var gtaMax = fullMap ? new Vector3(16000f, 16000f, 4000f) : new Vector3(maxX + 64f, maxY + 64f, 4000f);

        // Note: BoundsStore.GetItems returns a shared internal VisibleItems list, so materialize each query via ToList()
        var layer0Items = space.BoundsStore?.GetItems(ref gtaMin, ref gtaMax, new[] { true, false, false }).ToList() ?? new List<BoundsStoreItem>();
        var layer1Items = space.BoundsStore?.GetItems(ref gtaMin, ref gtaMax, new[] { false, true, false }).ToList() ?? new List<BoundsStoreItem>();
        var layer2Items = space.BoundsStore?.GetItems(ref gtaMin, ref gtaMax, new[] { false, false, true }).ToList() ?? new List<BoundsStoreItem>();

        Console.WriteLine($"[CollisionExporter] YBN BoundsStore matches -> Layer0={layer0Items.Count}, Layer1={layer1Items.Count}, Layer2={layer2Items.Count}");

        var seenHashes = new HashSet<uint>();
        int totalTris = 0;

        using (var fs = new FileStream(outStaticBinPath, FileMode.Create, FileAccess.Write, FileShare.None, 1 << 20))
        using (var bw = new BinaryWriter(fs))
        {
            int ybnIdx = 0;
            int totalItems = layer0Items.Count;
            foreach (var item in layer0Items)
            {
                ybnIdx++;
                if (ybnIdx % 400 == 0 || ybnIdx == totalItems)
                {
                    Console.WriteLine($"  [Stage 1 Static YBN] {ybnIdx}/{totalItems} ({(100.0 * ybnIdx / Math.Max(1, totalItems)):F1}%) | exported={StaticYbnCount} | tris={totalTris:N0}");
                }
                if (!seenHashes.Add(item.Name.Hash)) continue;
                var entry = gfc.GetYbnEntry(item.Name.Hash);
                if (entry == null) continue;
                if (entry.Path != null && entry.Path.Contains("_prologue", StringComparison.OrdinalIgnoreCase))
                    continue;
                var ybn = gfc.RpfMan.GetFile<YbnFile>(entry);
                if (ybn?.Bounds == null) continue;

                StaticYbnCount++;
                totalTris += EmitBound(ybn.Bounds, Matrix.Identity, bw, checkChildFlags: false);
            }
        }

        StaticTriangles = totalTris;
        Console.WriteLine($"[CollisionExporter] Static Layer0 YBNs exported: {StaticYbnCount}, triangles: {totalTris:N0}, " +
                          $"skippedChildFlags={SkippedByChildFlags}, skippedMat={SkippedByMaterial}");
        return totalTris;
    }

    public int ExportDrawableBound(DrawableBase drawable, string outBinPath)
    {
        var boundsList = new List<Bounds>();

        if (drawable is Drawable sd && sd.Bound != null)
        {
            boundsList.Add(sd.Bound);
        }
        else if (drawable is FragDrawable fd)
        {
            if (fd.Bound != null)
                boundsList.Add(fd.Bound);
            var phyBound = fd.OwnerFragment?.PhysicsLODGroup?.PhysicsLOD1?.Bound;
            if (phyBound != null && !ReferenceEquals(phyBound, fd.Bound))
                boundsList.Add(phyBound);
        }

        if (boundsList.Count == 0) return 0;

        using var ms = new MemoryStream();
        using var bw = new BinaryWriter(ms);
        int tris = 0;
        foreach (var b in boundsList)
        {
            tris += EmitBound(b, Matrix.Identity, bw, checkChildFlags: false);
        }

        if (tris == 0) return 0;

        File.WriteAllBytes(outBinPath, ms.ToArray());
        ArchetypeBoundsExported++;
        return tris;
    }
}
