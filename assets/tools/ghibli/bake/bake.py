"""Cinema-grade 12-view SDXL Depth + Refiner gouache baker for ApexRun GLBs.

Renders a model from 12 views (8 horizon + 4 elevated) in world space, repaints each view as Kazuo Oga gouache via
SDXL Base + ControlNet Depth + SDXL Refiner (no Canny wireframe), back-projects brushwork/tone departures onto a
single xatlas UV atlas per LOD, computes 256-ray hemisphere + ground-plane COLOR_0 AO, and synthesizes a 1024x1024
tangent-space impasto normalTexture. Multi-node transforms and skipped lacquer/glass/emissive/alpha-card materials
remain intact in their original node-local frames.

usage: bake.py <glb_dir> <files.json> <out_dir> <model> [model ...]
"""
import io, json, os, struct, sys
import cv2
import numpy as np
import pymeshlab
import torch
import xatlas
import pygltflib
from PIL import Image
from scipy import ndimage

HERE = os.path.dirname(os.path.abspath(__file__))
TOOLS = os.path.dirname(os.path.dirname(HERE))
sys.path.insert(0, TOOLS)
from device import device

MODEL = "stabilityai/stable-diffusion-xl-base-1.0"
REFINER_MODEL = "stabilityai/stable-diffusion-xl-refiner-1.0"
VAE = "madebyollin/sdxl-vae-fp16-fix"
CONTROLNETS = [
    ("diffusers/controlnet-depth-sdxl-1.0", "17bb97973f29801224cd66f192c5ffacf82648b4", 0.85),
]
STYLE = ("gouache painting by Kazuo Oga, Studio Ghibli background art, opaque layered paint, soft visible brushwork, "
         "warm afternoon light, soft cool shadow, isolated on a plain pale background")
NEG = ("text, watermark, logo, people, animals, photo, photorealistic, 3d render, plastic, flat vector illustration, "
       "cel shading, wireframe, grid lines, diamond lines, frame, border, ground, sky")
STRENGTH, STEPS, GUIDANCE, SEED = 0.72, 38, 7.0, 21
REFINER_STRENGTH, REFINER_STEPS = 0.22, 30
VIEW = 1024
# 12 views: 8 around the horizon (every 45 deg) + 4 elevated views (every 90 deg, offset 22.5 deg)
VIEWS = [
    (i * np.pi / 4, 0.16) for i in range(8)
] + [
    ((i * np.pi / 2) + np.pi / 8, 0.65) for i in range(4)
]
BACKGROUND = np.array([0.80, 0.82, 0.80], np.float32)

DEFAULT_SKIP_MATERIALS = {
    "window", "lamp", "taillight", "headlight", "indicator",
    "paint", "chrome", "rim", "glass",
}
SKIP_BY_MODEL = {
    "tree-jacaranda": {"tree-jacaranda_cards"},
    "tree-quiver": {"tree-quiver_cards"},
}

SUBJECTS = {
    # Batch 1: botanicals & landforms
    "mesa": ("a tall red sandstone butte, deeply fluted vertical rock, warm red and orange faces, violet shade", (2048, 1024, 512)),
    "palm": ("a tall slender coconut palm tree, curved ringed trunk, crown of drooping green fronds", (2048, 1024, 512)),
    "tree-fir": ("a tall dark green fir tree in layered tiers of needles, warm lit edges, blue-green shade", (2048, 1024, 512)),
    "tree-pine": ("a young green pine tree, layered tiers of needles, warm lit edges", (2048, 1024, 512)),
    "cypress": ("a tall slender Italian cypress tree, dense dark green foliage with warm lit edges", (2048, 1024, 512)),
    "tree-broadleaf": ("a broadleaf tree with a rounded crown of clustered leaf masses, warm lit greens and cool shade", (2048, 1024, 512)),
    "tree-jacaranda": ("a flowering jacaranda tree with twisted grey-brown bark trunk and branches", (2048, 1024, 512)),
    "tree-quiver": ("a desert quiver tree with pale golden-ochre peeling fibrous bark trunk and forked branches", (2048, 1024, 512)),
    "shrub-tropical": ("a lush tropical green shrub with broad arching palmate leaves and clustered foliage masses, warm sunlit highlights and deep cool shade", (2048, 1024, 512)),
    "shrub-desert": ("a low sage-green desert scrub bush with clustered dry foliage tufts, warm ochre-green highlights and cool violet-grey shade", (2048, 1024, 512)),
    "shrub": ("a lush rounded green woodland shrub with overlapping painted leaf clusters, warm sunlit highlights and cool blue-green shade", (2048, 1024, 512)),
    "cactus": ("a tall fluted green saguaro desert cactus with two curving arms, sun-baked sage green ridges and cool vertical folds", (2048, 1024, 512)),
    "cliff-coast": ("a craggy grey coastal sea stack, fluted weathered rock under a grassy cap", (2048, 1024, 512)),
    "column": ("a weathered white marble roman column with fluted shaft and carved capital", (2048, 1024, 512)),
    "broken-arch": ("a weathered roman stone arch ruin, warm limestone blocks with mossy crevices", (2048, 1024, 512)),
    # Batch 2: landmarks & architecture
    "rock-arch": ("a great natural red sandstone rock arch between two fluted buttes, warm red and orange faces, violet shade", (2048, 1024, 512)),
    "sea-arch": ("a grey coastal sea arch of fluted weathered rock under a lush grassy cap", (2048, 1024, 512)),
    "chapel-alpine": ("a small white alpine chapel with a steep red roof and a slim bell tower under a green copper onion dome, on a grey rock knoll", (2048, 1024, 512)),
    "chapel-tuscan": ("a small ochre Tuscan hill chapel with a terracotta roof and a square bell tower, on a green grass knoll", (2048, 1024, 512)),
    "clock-tower": ("a white harbour clock tower with a green copper spire beside a small chapel, on a grey rock knoll", (2048, 1024, 512)),
    "kasbah": ("a mud-brick desert kasbah with crenellated walls and a watchtower, on a red rock knoll", (2048, 1024, 512)),
    "aqueduct": ("a ruined roman aqueduct of warm limestone, two tiers of round arches, moss on top", (2048, 1024, 512)),
    "lighthouse": ("a coastal red-and-white striped masonry lighthouse on a weathered grey stone plinth", (2048, 1024, 512)),
    "windmill": ("a traditional Dutch octagonal smock windmill with brick base, timber gallery, white painted boards, thatched cap and wooden lattice sails", (2048, 1024, 512)),
    "castle-tower": ("a medieval round stone castle keep with weathered ashlar masonry, corbelled battlements and arched oak portal", (2048, 1024, 512)),
    "colosseum": ("a monumental ancient Roman travertine stone amphitheatre with tiered arches and sandy arena", (2048, 1024, 512)),
    "hangar": ("a curved corrugated-metal aircraft hangar with weathered concrete end walls and steel sliding doors", (2048, 1024, 512)),
    "sailboat": ("a coastal wooden-trimmed sailing sloop with cream hull, navy boot stripe, teak deck and crisp canvas sails", (2048, 1024, 512)),
    "tower": ("a modern dusk city skyscraper facade with warm architectural stone cladding and metal mullions", (2048, 1024, 512)),
    # Batch 3: rocks & roadside furniture
    "rock-granite": ("a chiseled grey-blue coastal granite boulder with sunlit mineral facets and olive moss patches", (1024, 512, 256)),
    "rock-lime": ("a weathered Mediterranean cream limestone boulder with stratified crevices and warm ochre highlights", (1024, 512, 256)),
    "rock-sand": ("a desert red sandstone boulder with layered sedimentary strata and terracotta highlights", (1024, 512, 256)),
    "rock-desert": ("a desert red sandstone outcrop rock with sharp horizontal strata and warm dusty ochre edges", (1024, 512, 256)),
    "rock-": ("a weathered faceted wayside stone boulder with cool shadow crevices and warm sunlit planes", (1024, 512, 256)),
    "boulder-granite": ("a large sculpted grey-blue granite boulder with lichen and crisp bevelled facets", (1024, 512, 256)),
    "barrier-concrete": ("a weathered highway concrete Jersey barrier with subtle road grime and bevelled edges", (1024, 512, 256)),
    "street-lamp": ("a sleek dark painted steel highway street lamp post with curved overhang arm", (1024, 512, 256)),
    "power-pole": ("a weathered creosote timber utility pole with steel crossarms and ceramic insulators", (1024, 512, 256)),
    "hydrant": ("a weathered painted cast-iron roadside fire hydrant with chipped crimson enamel", (1024, 512, 256)),
    "trash-can": ("a weathered brushed-metal roadside park waste bin with subtle dents", (1024, 512, 256)),
    "utility-box": ("a painted metal roadside electrical utility cabinet with louvres and subtle weathering", (1024, 512, 256)),
    "stump": ("a weathered moss-dappled forest tree stump with textured bark and cut growth rings", (1024, 512, 256)),
    "deadwood-log": ("a fallen weathered timber log with peeling bark and lichen", (1024, 512, 256)),
    "deadwood-quiver": ("a dry desert fallen quiver tree trunk with pale sun-bleached fibrous bark", (1024, 512, 256)),
    # Batch 4: riders, flagman, vehicles (car lacquer/glass/lamps preserved; interior/trim/tires baked)
    "riders": ("two stylized Studio Ghibli road-trip riders, girl with auburn hair and yellow dress beside boy in blue jacket and red neckerchief", (2048, 1024, 512)),
    "flagman": ("a stylized Studio Ghibli racing flag marshal in crisp racing suit holding a checkered flag", (2048, 1024, 512)),
    "car-hero": ("detailed 1980s grand tourer convertible leather cockpit seats, stitched dashboard gauges, rubber tires and matte trim", (2048, 1024)),
    "car-sedan": ("1980s sedan matte bumper trim, window seals and grooved rubber tires", (1024, 512)),
    "car-convertible": ("1980s convertible matte interior trim, folded boot and grooved rubber tires", (1024, 512)),
    "car-pickup": ("1980s pickup truck matte bed liner, bumper trim and grooved rubber tires", (1024, 512)),
    "car-boxtruck": ("highway box truck matte chassis trim, mudflaps and grooved rubber tires", (1024, 512)),
}


def subject(model):
    for k, v in SUBJECTS.items():
        if model.startswith(k):
            return v
    raise KeyError(f"bake.py: no SUBJECTS entry for model {model!r}")


# ---------------------------------------------------------------- transforms & glTF in/out

def quat_to_mat4(q):
    x, y, z, w = q
    xx, yy, zz = x * x, y * y, z * z
    xy, xz, yz = x * y, x * z, y * z
    wx, wy, wz = w * x, w * y, w * z
    return np.array([
        [1 - 2 * (yy + zz), 2 * (xy - wz), 2 * (xz + wy), 0.0],
        [2 * (xy + wz), 1 - 2 * (xx + zz), 2 * (yz - wx), 0.0],
        [2 * (xz - wy), 2 * (yz + wx), 1 - 2 * (xx + yy), 0.0],
        [0.0, 0.0, 0.0, 1.0],
    ], dtype=np.float32)


def node_local_matrix(n):
    if n.matrix:
        return np.array(n.matrix, dtype=np.float32).reshape(4, 4).T
    M = np.eye(4, dtype=np.float32)
    if n.scale:
        M = M @ np.diag([n.scale[0], n.scale[1], n.scale[2], 1.0]).astype(np.float32)
    if n.rotation:
        M = quat_to_mat4(n.rotation) @ M
    if n.translation:
        T = np.eye(4, dtype=np.float32)
        T[:3, 3] = np.array(n.translation, dtype=np.float32)
        M = T @ M
    return M


def node_world_matrices(g):
    n_count = len(g.nodes)
    world = [np.eye(4, dtype=np.float32) for _ in range(n_count)]
    has_parent = [False] * n_count
    for n in g.nodes:
        for ch in (n.children or []):
            has_parent[ch] = True

    def walk(idx, parent_m):
        m = parent_m @ node_local_matrix(g.nodes[idx])
        world[idx] = m
        for ch in (g.nodes[idx].children or []):
            walk(ch, m)

    for i in range(n_count):
        if not has_parent[i]:
            walk(i, np.eye(4, dtype=np.float32))
    return world


def xform_points(P, M):
    return (P @ M[:3, :3].T) + M[:3, 3][None, :]


def xform_normals(N, M):
    inv_t = np.linalg.inv(M[:3, :3]).T
    out = N @ inv_t.T
    return out / np.maximum(np.linalg.norm(out, axis=1, keepdims=True), 1e-9)


def read(g, blob, accessor):
    a = g.accessors[accessor]
    v = g.bufferViews[a.bufferView]
    n = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4}[a.type]
    dt = np.dtype({5126: np.float32, 5125: np.uint32, 5123: np.uint16, 5121: np.uint8}[a.componentType])
    stride = v.byteStride or n * dt.itemsize
    out = np.ndarray((a.count, n), dt, blob, (v.byteOffset or 0) + (a.byteOffset or 0), (stride, dt.itemsize))
    out = out.astype(np.float32 if dt == np.float32 else np.int64)
    return out / np.iinfo(dt).max if a.normalized and dt != np.float32 else out


def tex_image_index(g, tex_idx):
    t = g.textures[tex_idx]
    if t.source is not None:
        return t.source
    ext = (t.extensions or {}).get("EXT_texture_webp") or {}
    return ext.get("source")


def decode_image_linear(g, blob, img_idx):
    im_def = g.images[img_idx]
    bv = g.bufferViews[im_def.bufferView]
    off = bv.byteOffset or 0
    raw = blob[off:off + bv.byteLength]
    pil = Image.open(io.BytesIO(raw)).convert("RGB")
    arr = np.asarray(pil, dtype=np.float32) / 255.0
    return lin(arr)


def sample_tex_bilinear(tex_lin, uv, wrap_s=10497, wrap_t=10497):
    h, w, _ = tex_lin.shape
    u, v = uv[:, 0], uv[:, 1]
    u = np.mod(u, 1.0) if wrap_s != 33071 else np.clip(u, 0.0, 1.0)
    v = np.mod(v, 1.0) if wrap_t != 33071 else np.clip(v, 0.0, 1.0)
    fx = u * (w - 1)
    fy = v * (h - 1)
    x0 = np.floor(fx).astype(np.int32)
    y0 = np.floor(fy).astype(np.int32)
    x1 = (x0 + 1) % w if wrap_s != 33071 else np.minimum(x0 + 1, w - 1)
    y1 = (y0 + 1) % h if wrap_t != 33071 else np.minimum(y0 + 1, h - 1)
    tx = (fx - x0)[:, None]
    ty = (fy - y0)[:, None]
    c00 = tex_lin[y0, x0]
    c10 = tex_lin[y0, x1]
    c01 = tex_lin[y1, x0]
    c11 = tex_lin[y1, x1]
    return (c00 * (1 - tx) + c10 * tx) * (1 - ty) + (c01 * (1 - tx) + c11 * tx) * ty


def compute_ao(prims, rays=256, lo=0.68, gamma=0.72):
    """Ray-traced hemisphere + ground-plane ambient occlusion in world space across all primitives."""
    Vs, Fs, base = [], [], 0
    for p in prims:
        Vs.append(p["wpos"])
        Fs.append(p["idx"] + base)
        base += len(p["wpos"])
    allV = np.vstack(Vs)
    ext = np.abs(allV[:, [0, 2]]).max() * 4 + 5
    y_ground = max(float(allV[:, 1].min()), 0.0) - 0.002
    Vs.append(np.array([[-ext, y_ground, -ext], [ext, y_ground, -ext], [ext, y_ground, ext], [-ext, y_ground, ext]]))
    Fs.append(np.array([[0, 2, 1], [0, 3, 2]]) + base)
    ms = pymeshlab.MeshSet()
    ms.add_mesh(pymeshlab.Mesh(np.vstack(Vs).astype(np.float64), np.vstack(Fs).astype(np.int32)))
    ms.compute_scalar_ambient_occlusion(rays=rays)
    q = ms.current_mesh().vertex_scalar_array()
    ref = pymeshlab.MeshSet()
    ref.create_sphere(subdiv=3)
    ref.compute_scalar_ambient_occlusion(rays=rays)
    free = max(float(np.median(ref.current_mesh().vertex_scalar_array())), 1e-6)
    ao = np.clip(q / free, 0.0, 1.0)
    k = 0
    for p in prims:
        n = len(p["pos"])
        p_lo = p.get("ao_lo", lo)
        a = p_lo + (1.0 - p_lo) * (ao[k:k + n] ** gamma)
        k += n
        p["ao"] = np.repeat(a[:, None].astype(np.float32), 3, axis=1)


def load(path, model_name):
    """Load primitives with world transforms, optional embedded baseColorTexture, and skip flags."""
    g = pygltflib.GLTF2().load(path)
    blob = g.binary_blob()
    w_mats = node_world_matrices(g)
    mesh_to_mat = {}
    for ni, n in enumerate(g.nodes):
        if n.mesh is not None and n.mesh not in mesh_to_mat:
            mesh_to_mat[n.mesh] = w_mats[ni]

    skip_set = set(DEFAULT_SKIP_MATERIALS) | set(SKIP_BY_MODEL.get(model_name, ()))
    is_car = model_name.startswith("car-")
    decoded_tex = {}
    prims = []

    for mi, mesh in enumerate(g.meshes):
        wm = mesh_to_mat.get(mi, np.eye(4, dtype=np.float32))
        for pi, p in enumerate(mesh.primitives):
            mat = g.materials[p.material]
            mname = mat.name or ""
            skip = (mname in skip_set) or (mat.alphaMode in ("BLEND", "MASK"))
            base = np.array(mat.pbrMetallicRoughness.baseColorFactor or [1, 1, 1, 1], np.float32)
            pos = read(g, blob, p.attributes.POSITION)
            col = read(g, blob, p.attributes.COLOR_0)[:, :3] if p.attributes.COLOR_0 is not None else np.ones_like(pos)
            nrm = read(g, blob, p.attributes.NORMAL) if p.attributes.NORMAL is not None else vertex_normals(pos, read(g, blob, p.indices).reshape(-1, 3))
            orig_uv = read(g, blob, p.attributes.TEXCOORD_0) if p.attributes.TEXCOORD_0 is not None else None
            idx = read(g, blob, p.indices).reshape(-1, 3)

            orig_tex_lin = None
            wrap_s, wrap_t = 10497, 10497
            if mat.pbrMetallicRoughness.baseColorTexture is not None and orig_uv is not None:
                ti = mat.pbrMetallicRoughness.baseColorTexture.index
                ii = tex_image_index(g, ti)
                if ii is not None:
                    if ii not in decoded_tex:
                        decoded_tex[ii] = decode_image_linear(g, blob, ii)
                    orig_tex_lin = decoded_tex[ii]
                    samp = g.textures[ti].sampler
                    if samp is not None and samp < len(g.samplers):
                        wrap_s = g.samplers[samp].wrapS or 10497
                        wrap_t = g.samplers[samp].wrapT or 10497

            wpos = xform_points(pos, wm)
            wnrm = xform_normals(nrm, wm)
            prims.append(dict(
                mesh=mi, prim=pi, pos=pos, nrm=nrm, wpos=wpos, wnrm=wnrm, world_xform=wm,
                col=col * base[:3], orig_col=col.copy(), idx=idx, mat=mname, mat_idx=p.material,
                orig_uv=orig_uv, orig_tex=orig_tex_lin, wrap_s=wrap_s, wrap_t=wrap_t,
                skip=skip, ao_lo=0.78 if (is_car and skip) else 0.68,
            ))

    compute_ao(prims)
    return g, blob, prims


def bake_normal_atlas(atlas_rgb):
    """Tangent-space impasto brushwork & surface-relief normal map (up to 1024x1024)."""
    h, w, _ = atlas_rgb.shape
    nh, nw = min(1024, h), min(1024, w)
    small = cv2.resize(atlas_rgb, (nw, nh), interpolation=cv2.INTER_AREA).astype(np.float32) / 255.0
    luma = 0.2126 * small[..., 0] + 0.7152 * small[..., 1] + 0.0722 * small[..., 2]
    fine = luma - ndimage.gaussian_filter(luma, 1.2)
    med = luma - ndimage.gaussian_filter(luma, 4.5)
    broad = luma - ndimage.gaussian_filter(luma, 11.0)
    height = 1.9 * fine + 1.0 * med + 0.45 * broad
    gx = cv2.Sobel(height, cv2.CV_32F, 1, 0, ksize=3) * 2.5
    gy = cv2.Sobel(height, cv2.CV_32F, 0, 1, ksize=3) * 2.5
    nz = np.ones_like(gx)
    nrm = np.stack([-gx, -gy, nz], axis=-1)
    nrm /= np.maximum(np.linalg.norm(nrm, axis=-1, keepdims=True), 1e-8)
    rgb = np.clip((nrm * 0.5 + 0.5) * 255.0 + 0.5, 0, 255).astype(np.uint8)
    buf = io.BytesIO()
    Image.fromarray(rgb, mode="RGB").save(buf, "JPEG", quality=92)
    return buf.getvalue()


def write(g, orig_blob, prims, atlas_jpg, path, normal_jpg=None):
    """Write output GLB preserving node hierarchy, skipped materials, and baked gouache atlas + normalTexture."""
    out = pygltflib.GLTF2(
        asset=pygltflib.Asset(version="2.0", generator="ghibli/bake"),
        scene=g.scene if g.scene is not None else 0,
        scenes=g.scenes,
        nodes=g.nodes,
        meshes=[],
        materials=[pygltflib.Material(**vars(m)) for m in g.materials],
        accessors=[],
        bufferViews=[],
        buffers=[],
    )
    data = bytearray()

    def view(arr_bytes, target=None):
        while len(data) % 4:
            data.append(0)
        out.bufferViews.append(pygltflib.BufferView(buffer=0, byteOffset=len(data), byteLength=len(arr_bytes), target=target))
        data.extend(arr_bytes)
        return len(out.bufferViews) - 1

    def accessor(arr, kind, target):
        comp = 5125 if arr.dtype == np.uint32 else 5126
        out.accessors.append(pygltflib.Accessor(
            bufferView=view(arr.tobytes(), target),
            componentType=comp,
            count=len(arr),
            type=kind,
            min=arr.min(0).tolist() if kind == "VEC3" else None,
            max=arr.max(0).tolist() if kind == "VEC3" else None,
        ))
        return len(out.accessors) - 1

    # Preserve original textures referenced by skipped materials
    skip_mat_indices = {p["mat_idx"] for p in prims if p["skip"]}
    baked_mat_indices = {p["mat_idx"] for p in prims if not p["skip"]}

    orig_tex_remap = {}
    orig_img_remap = {}
    orig_samp_remap = {}

    def copy_orig_tex(ti):
        if ti is None or ti in orig_tex_remap:
            return orig_tex_remap.get(ti)
        t = g.textures[ti]
        ii = tex_image_index(g, ti)
        if ii is None:
            return None
        if ii not in orig_img_remap:
            im = g.images[ii]
            bv = g.bufferViews[im.bufferView]
            off = bv.byteOffset or 0
            raw = orig_blob[off:off + bv.byteLength]
            new_bv = view(raw)
            new_ii = len(out.images)
            out.images.append(pygltflib.Image(bufferView=new_bv, mimeType=im.mimeType, name=im.name))
            orig_img_remap[ii] = new_ii
        new_si = None
        if t.sampler is not None and t.sampler < len(g.samplers):
            if t.sampler not in orig_samp_remap:
                s = g.samplers[t.sampler]
                orig_samp_remap[t.sampler] = len(out.samplers)
                out.samplers.append(pygltflib.Sampler(magFilter=s.magFilter, minFilter=s.minFilter, wrapS=s.wrapS, wrapT=s.wrapT))
            new_si = orig_samp_remap[t.sampler]
        new_ti = len(out.textures)
        mime = out.images[orig_img_remap[ii]].mimeType or ""
        if "webp" in mime:
            out.textures.append(pygltflib.Texture(sampler=new_si, extensions={"EXT_texture_webp": {"source": orig_img_remap[ii]}}))
            if "EXT_texture_webp" not in out.extensionsUsed:
                out.extensionsUsed.append("EXT_texture_webp")
        else:
            out.textures.append(pygltflib.Texture(source=orig_img_remap[ii], sampler=new_si))
        orig_tex_remap[ti] = new_ti
        return new_ti

    for mi in skip_mat_indices:
        m = out.materials[mi]
        if m.pbrMetallicRoughness and m.pbrMetallicRoughness.baseColorTexture is not None:
            m.pbrMetallicRoughness.baseColorTexture.index = copy_orig_tex(m.pbrMetallicRoughness.baseColorTexture.index)
        if m.normalTexture is not None:
            m.normalTexture.index = copy_orig_tex(m.normalTexture.index)

    meshes = {}
    for p in prims:
        ao_rgb = p.get("ao")
        if ao_rgb is None:
            ao_rgb = np.ones((len(p["pos"]), 3), dtype=np.float32)
        if p["skip"]:
            rgb = np.clip(p["orig_col"] * ao_rgb, 0.0, 1.0)
        else:
            rgb = ao_rgb
        col4 = np.hstack([rgb.astype(np.float32), np.ones((len(p["pos"]), 1), dtype=np.float32)])
        attrs = pygltflib.Attributes(
            POSITION=accessor(p["pos"].astype(np.float32), "VEC3", 34962),
            NORMAL=accessor(p["nrm"].astype(np.float32), "VEC3", 34962),
            COLOR_0=accessor(col4, "VEC4", 34962),
        )
        uv_arr = p["uv"] if not p["skip"] else p["orig_uv"]
        if uv_arr is not None:
            attrs.TEXCOORD_0 = accessor(uv_arr.astype(np.float32), "VEC2", 34962)
        prim = pygltflib.Primitive(
            attributes=attrs,
            indices=accessor(p["idx"].astype(np.uint32).reshape(-1), "SCALAR", 34963),
            material=p["mat_idx"],
        )
        meshes.setdefault(p["mesh"], []).append(prim)

    out.meshes = [pygltflib.Mesh(name=g.meshes[i].name, primitives=meshes[i]) for i in range(len(g.meshes))]

    if baked_mat_indices:
        baked_samp = len(out.samplers)
        out.samplers.append(pygltflib.Sampler(magFilter=9729, minFilter=9987, wrapS=33071, wrapT=33071))
        img_alb = len(out.images)
        out.images.append(pygltflib.Image(bufferView=view(atlas_jpg), mimeType="image/jpeg"))
        tex_alb = len(out.textures)
        out.textures.append(pygltflib.Texture(source=img_alb, sampler=baked_samp))
        tex_nrm = None
        if normal_jpg is not None:
            img_nrm = len(out.images)
            out.images.append(pygltflib.Image(bufferView=view(normal_jpg), mimeType="image/jpeg"))
            tex_nrm = len(out.textures)
            out.textures.append(pygltflib.Texture(source=img_nrm, sampler=baked_samp))
        for mi in baked_mat_indices:
            m = out.materials[mi]
            m.pbrMetallicRoughness.baseColorTexture = pygltflib.TextureInfo(index=tex_alb)
            m.pbrMetallicRoughness.baseColorFactor = [1, 1, 1, 1]
            if tex_nrm is not None:
                m.normalTexture = pygltflib.NormalMaterialTexture(index=tex_nrm, scale=0.80)
            m.extras = {"painted": True}

    out.buffers = [pygltflib.Buffer(byteLength=len(data))]
    out.set_binary_blob(bytes(data))
    out.save_binary(path)


# ---------------------------------------------------------------- rasteriser

def raster(xy, z, w, h):
    """Triangles (T,3,2) in pixels with depths (T,3) -> per-pixel triangle (-1 where none), barycentrics, depth."""
    xy = torch.from_numpy(np.ascontiguousarray(xy, dtype=np.float32))
    z = torch.from_numpy(np.ascontiguousarray(z, dtype=np.float32))
    lo = torch.floor(xy.min(1).values).long()
    span = (torch.ceil(xy.max(1).values).long() - lo + 1).max(1).values
    best = torch.full((h * w,), float("inf"))
    cands = []
    size = 1
    while True:
        sel = torch.nonzero((span <= size) & (span > size // 2) if size > 1 else span <= 1).flatten()
        if len(sel):
            oy, ox = torch.meshgrid(torch.arange(size), torch.arange(size), indexing="ij")
            off = torch.stack([ox.flatten(), oy.flatten()], -1)
            for chunk in torch.split(sel, max(1, 4_000_000 // (size * size))):
                p = lo[chunk][:, None, :] + off[None]
                c = p.float() + 0.5
                a, b, d = xy[chunk, 0][:, None], xy[chunk, 1][:, None], xy[chunk, 2][:, None]
                area = ((b[..., 0] - a[..., 0]) * (d[..., 1] - a[..., 1]) - (b[..., 1] - a[..., 1]) * (d[..., 0] - a[..., 0]))
                w0 = ((b[..., 0] - c[..., 0]) * (d[..., 1] - c[..., 1]) - (b[..., 1] - c[..., 1]) * (d[..., 0] - c[..., 0])) / area
                w1 = ((d[..., 0] - c[..., 0]) * (a[..., 1] - c[..., 1]) - (d[..., 1] - c[..., 1]) * (a[..., 0] - c[..., 0])) / area
                w2 = 1 - w0 - w1
                inside = (w0 >= -1e-4) & (w1 >= -1e-4) & (w2 >= -1e-4) & (area.abs() > 1e-9) \
                    & (p[..., 0] >= 0) & (p[..., 0] < w) & (p[..., 1] >= 0) & (p[..., 1] < h)
                k = torch.nonzero(inside)
                tri = chunk[k[:, 0]]
                bary = torch.stack([w0[inside], w1[inside], w2[inside]], -1)
                depth = (bary * z[tri]).sum(-1)
                pix = p[inside][:, 1] * w + p[inside][:, 0]
                best.scatter_reduce_(0, pix, depth, "amin")
                cands.append((pix, tri, bary, depth))
        if size >= max(w, h) * 2 or (span <= size).all():
            break
        size *= 2
    tri_id = torch.full((h * w,), -1, dtype=torch.long)
    bary_out = torch.zeros((h * w, 3))
    for pix, tri, bary, depth in cands:
        win = depth <= best[pix] + 1e-6
        tri_id[pix[win]] = tri[win]
        bary_out[pix[win]] = bary[win]
    return tri_id.view(h, w).numpy(), bary_out.view(h, w, 3).numpy(), best.view(h, w).numpy()


# ---------------------------------------------------------------- views

def camera(az, el):
    d = np.array([np.cos(el) * np.sin(az), np.sin(el), np.cos(el) * np.cos(az)])
    right = np.cross([0, 1, 0], d)
    right /= np.linalg.norm(right)
    up = np.cross(d, right)
    return d, right, up


def project(P, cam, centre, scale):
    d, right, up = cam
    q = P - centre
    return np.stack([VIEW / 2 + (q @ right) * scale, VIEW / 2 - (q @ up) * scale], -1), -(q @ d)


def render(prims, cam, centre, scale):
    """Render all primitives in world space (sampling original baseColorTexture where present)."""
    V = np.concatenate([p["wpos"] for p in prims])
    N = np.concatenate([p["wnrm"] for p in prims])
    C = np.concatenate([p["col"] for p in prims])
    off = np.cumsum([0] + [len(p["wpos"]) for p in prims[:-1]])
    F = np.concatenate([p["idx"] + o for p, o in zip(prims, off)])
    tri_prim = np.concatenate([np.full(len(p["idx"]), pi, dtype=np.int32) for pi, p in enumerate(prims)])

    xy, z = project(V, cam, centre, scale)
    tri, bary, depth = raster(xy[F], z[F], VIEW, VIEW)
    hit = tri >= 0
    col = np.tile(BACKGROUND, (VIEW, VIEW, 1))
    t = tri[hit]
    b = bary[hit][..., None]
    c = (C[F[t]] * b).sum(1)

    tp = tri_prim[t]
    for pi, p in enumerate(prims):
        if p["orig_tex"] is not None and p["orig_uv"] is not None:
            mask = tp == pi
            if mask.any():
                local_t = t[mask]
                local_b = b[mask]
                uv = (p["orig_uv"][F[local_t] - off[pi]] * local_b).sum(1)
                c[mask] *= sample_tex_bilinear(p["orig_tex"], uv, p["wrap_s"], p["wrap_t"])

    n = (N[F[t]] * b).sum(1)
    n /= np.linalg.norm(n, axis=1, keepdims=True) + 1e-9
    key = np.array([-0.4, 0.75, 0.5]) + 0.6 * cam[0]
    key /= np.linalg.norm(key)
    lit = 0.62 + 0.38 * np.clip(n @ key, 0, 1)
    col[hit] = np.clip(c * lit[:, None], 0, 1)
    return col, hit, depth


def srgb(c):
    return np.clip(c, 0, 1) ** (1 / 2.2)


def lin(c):
    return np.clip(c, 0, 1) ** 2.2


# ---------------------------------------------------------------- atlas

def unwrap(prims):
    """Unwrap all non-skipped primitives together into one shared xatlas UV sheet; leave skipped primitives untouched."""
    bake_idx = [i for i, p in enumerate(prims) if not p["skip"]]
    if not bake_idx:
        return prims
    bake_prims = [prims[i] for i in bake_idx]
    V = np.concatenate([p["pos"] for p in bake_prims])
    F = np.concatenate([p["idx"] + o for p, o in zip(bake_prims, np.cumsum([0] + [len(p["pos"]) for p in bake_prims[:-1]]))])
    vmap, idx, uv = xatlas.parametrize(V.astype(np.float32), F.astype(np.uint32))
    starts = np.cumsum([0] + [len(p["idx"]) for p in bake_prims])
    owner = np.searchsorted(np.cumsum([len(p["pos"]) for p in bake_prims]), vmap, side="right")
    base = np.concatenate([[0], np.cumsum([len(p["pos"]) for p in bake_prims])])
    out = list(prims)
    for k, bi in enumerate(bake_idx):
        p = prims[bi]
        faces = idx[starts[k]:starts[k + 1]]
        used = np.unique(faces)
        if (owner[used] != k).any():
            raise SystemExit("xatlas joined vertices across primitives")
        remap = np.full(len(vmap), -1)
        remap[used] = np.arange(len(used))
        local = vmap[used] - base[k]
        new_pos = p["pos"][local]
        new_nrm = p["nrm"][local]
        wm = p["world_xform"]
        out[bi] = {
            **p,
            "pos": new_pos,
            "nrm": new_nrm,
            "wpos": xform_points(new_pos, wm),
            "wnrm": xform_normals(new_nrm, wm),
            "col": p["col"][local],
            "orig_col": p["orig_col"][local],
            "ao": p["ao"][local] if p.get("ao") is not None else None,
            "orig_uv": p["orig_uv"][local] if p["orig_uv"] is not None else None,
            "uv": uv[used],
            "idx": remap[faces],
        }
    return out


def vertex_normals(V, F):
    n = np.cross(V[F[:, 1]] - V[F[:, 0]], V[F[:, 2]] - V[F[:, 0]])
    out = np.zeros_like(V)
    for k in range(3):
        np.add.at(out, F[:, k], n)
    return out / (np.linalg.norm(out, axis=1, keepdims=True) + 1e-9)


DETAIL_SIGMA, DETAIL_GAIN, SHIFT_GAIN = 10, 2.2, 0.85


def departure(painting, render_lin, hit):
    m = hit.astype(np.float32)
    w = ndimage.gaussian_filter(m, DETAIL_SIGMA) + 1e-4
    broad = lambda img: np.stack([ndimage.gaussian_filter(img[..., c] * m, DETAIL_SIGMA) / w for c in range(3)], -1)
    pl, rl = lin(painting), render_lin
    detail = np.clip(pl / (broad(pl) + 1e-3), 0.55, 1.65) ** DETAIL_GAIN
    shift = np.clip(broad(pl) / (broad(rl) + 1e-3), 0.55, 1.65) ** SHIFT_GAIN
    factor = detail * shift
    inside = ndimage.binary_erosion(hit, iterations=6)
    if not inside.any():
        inside = hit
    return factor / np.exp(np.log(factor[inside]).mean(0))


def bake_atlas(prims, size, views, centre, scale, radius):
    """Back-project 12 view paintings onto the baked primitives' shared UV atlas in world space."""
    bake_prims = [p for p in prims if not p["skip"]]
    if not bake_prims:
        return np.zeros((size, size, 3), dtype=np.uint8)
    V = np.concatenate([p["wpos"] for p in bake_prims])
    N = np.concatenate([p["wnrm"] for p in bake_prims])
    C = np.concatenate([p["col"] for p in bake_prims])
    UV = np.concatenate([p["uv"] for p in bake_prims])
    off = np.cumsum([0] + [len(p["wpos"]) for p in bake_prims[:-1]])
    F = np.concatenate([p["idx"] + o for p, o in zip(bake_prims, off)])
    tri_prim = np.concatenate([np.full(len(p["idx"]), pi, dtype=np.int32) for pi, p in enumerate(bake_prims)])

    uvxy = np.stack([UV[:, 0] * size, UV[:, 1] * size], -1)
    tri, bary, _ = raster(uvxy[F], np.zeros((len(F), 3)), size, size)
    hit = tri >= 0
    t, b = tri[hit], bary[hit][..., None]
    P = (V[F[t]] * b).sum(1)
    Nt = (N[F[t]] * b).sum(1)
    Nt /= np.linalg.norm(Nt, axis=1, keepdims=True) + 1e-9

    acc = np.zeros((len(P), 3))
    wsum = np.zeros(len(P))
    for cam, painting, depth, inner in views:
        xy, z = project(P, cam, centre, scale)
        px = np.clip(np.round(xy).astype(int), 0, VIEW - 1)
        seen = (z <= depth[px[:, 1], px[:, 0]] + radius * 0.01) & inner[px[:, 1], px[:, 0]]
        w = np.clip(Nt @ cam[0], 0, 1) ** 2 * seen
        acc += np.log(painting[px[:, 1], px[:, 0]]) * w[:, None]
        wsum += w

    flat = (C[F[t]] * b).sum(1)
    tp = tri_prim[t]
    for pi, p in enumerate(bake_prims):
        if p["orig_tex"] is not None and p["orig_uv"] is not None:
            mask = tp == pi
            if mask.any():
                local_t = t[mask]
                local_b = b[mask]
                ouv = (p["orig_uv"][F[local_t] - off[pi]] * local_b).sum(1)
                flat[mask] *= sample_tex_bilinear(p["orig_tex"], ouv, p["wrap_s"], p["wrap_t"])

    factor = np.exp(np.where(wsum[:, None] > 1e-4, acc / np.maximum(wsum, 1e-4)[:, None], 0))
    col = flat * factor
    img = np.zeros((size, size, 3))
    img[hit] = col
    _, near = ndimage.distance_transform_edt(~hit, return_indices=True)
    img = img[near[0], near[1]]
    return (srgb(img) * 255 + 0.5).astype(np.uint8)


# ---------------------------------------------------------------- SDXL + Depth ControlNet + Refiner

def depth_control(hit, depth):
    d = np.where(hit, depth, np.nan)
    lo, hi = np.nanmin(d), np.nanmax(d)
    near = np.where(hit, 1.0 - (depth - lo) / max(hi - lo, 1e-6) * 0.8, 0.0)
    return [Image.fromarray((np.stack([near] * 3, -1) * 255).astype(np.uint8))]


def painter():
    from diffusers import (
        AutoencoderKL,
        ControlNetModel,
        DPMSolverMultistepScheduler,
        StableDiffusionXLControlNetImg2ImgPipeline,
        StableDiffusionXLImg2ImgPipeline,
    )
    dev = device()
    dtype = torch.float16 if dev == "cuda" else torch.float32
    nets = [ControlNetModel.from_pretrained(name, revision=rev, torch_dtype=dtype, variant="fp16") for name, rev, _ in CONTROLNETS]
    vae = AutoencoderKL.from_pretrained(VAE, torch_dtype=dtype)
    base = StableDiffusionXLControlNetImg2ImgPipeline.from_pretrained(
        MODEL, controlnet=nets, vae=vae, torch_dtype=dtype, variant="fp16"
    )
    base.scheduler = DPMSolverMultistepScheduler.from_config(base.scheduler.config, use_karras_sigmas=True)

    refiner = None
    try:
        refiner = StableDiffusionXLImg2ImgPipeline.from_pretrained(
            REFINER_MODEL, vae=vae, torch_dtype=dtype, variant="fp16"
        )
        refiner.scheduler = DPMSolverMultistepScheduler.from_config(refiner.scheduler.config, use_karras_sigmas=True)
    except Exception as exc:
        print(f"bake.py: refiner {REFINER_MODEL} unavailable ({exc}); continuing with 48-step Base Karras", flush=True)
        refiner = None

    if dev == "cuda" and refiner is not None:
        base.enable_model_cpu_offload()
        refiner.enable_model_cpu_offload()
    else:
        base = base.to(dev)
        if refiner is not None:
            refiner = refiner.to(dev)
    return base, refiner


def main(glb_dir, files, out, models):
    files = json.load(open(files))
    os.makedirs(out, exist_ok=True)
    rpath = f"{out}/recipes.json"
    recipes = json.load(open(rpath)) if os.path.exists(rpath) else {}
    loaded = []

    def get_pipe():
        if not loaded:
            loaded.append(painter())
        return loaded[0]

    for model in models:
        what, sizes = subject(model)
        _, _, prims0 = load(f"{glb_dir}/{files[f'model/{model}/lod0']}", model)
        V = np.concatenate([p["wpos"] for p in prims0])
        centre = (V.min(0) + V.max(0)) / 2
        radius = np.linalg.norm(V - centre, axis=1).max()
        scale = VIEW / 2 * 0.92 / max(radius, 1e-4)
        views, sheet = [], []

        for k, (az, el) in enumerate(VIEWS):
            cam = camera(az, el)
            flat, hit, depth = render(prims0, cam, centre, scale)
            init = Image.fromarray((srgb(flat) * 255).astype(np.uint8))
            cached = f"{out}/paintings/{model}.v{k}.s{STRENGTH}.png"
            if os.path.exists(cached):
                painted = Image.open(cached).convert("RGB")
            else:
                base_pipe, refiner_pipe = get_pipe()
                g = torch.Generator("cpu").manual_seed(SEED + k)
                steps_base = STEPS if refiner_pipe is not None else 48
                painted = base_pipe(
                    prompt=f"{STYLE}, {what}",
                    negative_prompt=NEG,
                    image=init,
                    control_image=depth_control(hit, depth),
                    controlnet_conditioning_scale=[s for _, _, s in CONTROLNETS],
                    strength=STRENGTH,
                    guidance_scale=GUIDANCE,
                    num_inference_steps=steps_base,
                    generator=g,
                ).images[0].resize((VIEW, VIEW), Image.LANCZOS)
                if refiner_pipe is not None:
                    g_ref = torch.Generator("cpu").manual_seed(SEED + 100 + k)
                    painted = refiner_pipe(
                        prompt=f"{STYLE}, {what}",
                        negative_prompt=NEG,
                        image=painted,
                        strength=REFINER_STRENGTH,
                        guidance_scale=GUIDANCE,
                        num_inference_steps=REFINER_STEPS,
                        aesthetic_score=6.5,
                        generator=g_ref,
                    ).images[0].resize((VIEW, VIEW), Image.LANCZOS)
                os.makedirs(os.path.dirname(cached), exist_ok=True)
                painted.save(cached)
            pa = np.asarray(painted).astype(np.float32) / 255
            inner = ndimage.binary_erosion(hit, iterations=5)
            if not inner.any():
                inner = hit
            views.append((cam, departure(pa, flat, hit), depth, inner))
            sheet.append(np.concatenate([np.asarray(init), np.asarray(painted)], 1))
            print(model, "view", k, flush=True)

        Image.fromarray(np.concatenate(sheet, 0)).resize((1024, 512 * len(VIEWS))).save(f"{out}/{model}.views.png")
        for lod, size in enumerate(sizes):
            key = f"model/{model}/lod{lod}"
            if key not in files:
                continue
            g, orig_blob, prims = load(f"{glb_dir}/{files[key]}", model)
            prims = unwrap(prims)
            atlas = bake_atlas(prims, size, views, centre, scale, radius)
            normal_jpg = bake_normal_atlas(atlas)
            buf = io.BytesIO()
            Image.fromarray(atlas).save(buf, "JPEG", quality=92)
            write(g, orig_blob, prims, buf.getvalue(), f"{out}/{model}_lod{lod}.glb", normal_jpg=normal_jpg)
            Image.fromarray(atlas).save(f"{out}/{model}_lod{lod}.atlas.jpg", quality=92)
            print(model, "lod", lod, size, flush=True)

        recipes[model] = {
            "from": {f"lod{l}": files[f"model/{model}/lod{l}"] for l in range(len(sizes)) if f"model/{model}/lod{l}" in files},
            "views": [[round(float(a), 4), round(float(e), 4)] for a, e in VIEWS],
            "view_px": VIEW,
            "prompt": f"{STYLE}, {what}",
            "negative": NEG,
            "strength": STRENGTH,
            "steps": STEPS,
            "guidance": GUIDANCE,
            "seed": SEED,
            "model": MODEL,
            "refiner": REFINER_MODEL,
            "vae": VAE,
            "controlnets": [{"model": n, "revision": r, "scale": s} for n, r, s in CONTROLNETS],
            "atlas_px": list(sizes),
            "unwrap": "xatlas 0.0.10",
        }
        json.dump(recipes, open(rpath, "w"), indent=1)


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4:])
