"""End-to-end 2025/2026 RTX 4090 asset builder & multi-batch baker.

Batches:
  - batch1: 21 botanical & landform models (63 GLBs) + 3 unbaked ground-cover plants (`fern`, `grass-tuft`, `grass-beach`)
  - batch2: 16 stage landmarks & architecture models (48 GLBs)
  - batch3: 27 rock & roadside furniture models (81 GLBs)
  - batch4: 7 character & vehicle models (`riders`, `flagman`, `car-*`)
  - batch5: 4K painted skies, 4K horizon backdrops, and 2K seamless ground/road PBR sets (`bake_4090_env.py`)

Reads `--batch <name>` or `bake_4090_batch.json`.
"""
import hashlib, json, os, shutil, struct, subprocess, sys, urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from workdir import WORK

ASSET_ORIGIN = "https://storage.googleapis.com/trash-362115-supertuxkart-assets"
MANIFEST_PATH = os.path.abspath(os.path.join(HERE, "..", "manifest.json"))
SEED_DIR = os.path.abspath(os.path.join(HERE, "..", "..", ".seed-assets"))

PLANT_PROC_MODELS = [
    "palm-a", "palm-b", "palm-c",
    "tree-broadleaf-a", "tree-broadleaf-b",
    "tree-fir-a", "tree-fir-b", "tree-pine-young",
    "shrub-b", "shrub-tropical", "shrub-desert",
    "fern", "grass-tuft", "grass-beach",
]
LANDFORM_PROC_MODELS = [
    "cliff-coast-a", "cliff-coast-b",
    "mesa-a", "mesa-b",
]
PROC_COPY_ONLY = {"fern", "grass-tuft", "grass-beach"}

BATCHES = {
    "batch1": [
        "palm-a", "palm-b", "palm-c",
        "tree-broadleaf-a", "tree-broadleaf-b",
        "tree-fir-a", "tree-fir-b", "tree-pine-young",
        "shrub-b", "shrub-tropical", "shrub-desert",
        "cypress", "tree-jacaranda", "tree-quiver", "cactus",
        "cliff-coast-a", "cliff-coast-b",
        "mesa-a", "mesa-b",
        "column", "broken-arch",
    ],
    "batch2": [
        "lighthouse", "windmill", "castle-tower", "colosseum", "hangar", "sailboat",
        "rock-arch", "sea-arch", "chapel-alpine", "chapel-tuscan", "clock-tower",
        "kasbah", "aqueduct", "tower-a", "tower-b", "tower-c",
    ],
    "batch3": [
        "rock-granite-a", "rock-granite-b", "rock-granite-c", "rock-granite-d", "rock-granite-e",
        "rock-lime-a", "rock-lime-b", "rock-lime-c", "rock-lime-d",
        "rock-sand-a", "rock-sand-b", "rock-sand-c", "rock-sand-d", "rock-sand-e", "rock-sand-f",
        "rock-desert-a", "rock-desert-b", "rock-desert-c",
        "boulder-granite", "barrier-concrete", "street-lamp", "power-pole",
        "hydrant", "trash-can", "utility-box", "stump", "deadwood-log", "deadwood-quiver",
    ],
    "batch4": [
        "riders", "flagman",
        "car-hero", "car-sedan", "car-convertible", "car-pickup", "car-boxtruck",
    ],
}


def sha256_file(path: str) -> str:
    return hashlib.sha256(open(path, "rb").read()).hexdigest()


def glb_info(path: str) -> tuple[int, list[str], list, list]:
    b = open(path, "rb").read()
    jl = struct.unpack_from("<I", b, 12)[0]
    g = json.loads(b[20:20 + jl])
    tris = sum(g["accessors"][pr["indices"]]["count"] // 3 for me in g["meshes"] for pr in me["primitives"])
    mats = [m.get("name") for m in g.get("materials", [])]
    nodes = [n.get("name") for n in g.get("nodes", [])]
    # Compute exact axis-aligned bounds across world-space node transforms if nodes have transforms, else raw bounds
    sys.path.insert(0, os.path.join(HERE, "ghibli", "bake"))
    import bake
    import pygltflib
    import numpy as np
    gg = pygltflib.GLTF2().load(path)
    blob = gg.binary_blob()
    wm = bake.node_world_matrices(gg)
    mesh_to_mat = {}
    for ni, n in enumerate(gg.nodes):
        if n.mesh is not None and n.mesh not in mesh_to_mat:
            mesh_to_mat[n.mesh] = wm[ni]
    pts = []
    for mi, me in enumerate(gg.meshes):
        m4 = mesh_to_mat.get(mi, np.eye(4, dtype=np.float32))
        for pr in me.primitives:
            pos = bake.read(gg, blob, pr.attributes.POSITION)
            pts.append(bake.xform_points(pos, m4))
    all_p = np.vstack(pts)
    bounds_m = [all_p.min(0).astype(float).tolist(), all_p.max(0).astype(float).tolist()]
    return int(tris), mats, nodes, bounds_m


def fetch_blob(fname: str, dst_dir: str, expected_sha: str | None = None) -> str:
    dst = os.path.join(dst_dir, fname)
    if os.path.exists(dst):
        if expected_sha is None or sha256_file(dst) == expected_sha:
            return dst
    local_seed = os.path.join(SEED_DIR, fname)
    if os.path.exists(local_seed):
        shutil.copyfile(local_seed, dst)
        if expected_sha is None or sha256_file(dst) == expected_sha:
            return dst
    url = f"{ASSET_ORIGIN}/{fname}"
    print(f"Fetching {url} ...", flush=True)
    with urllib.request.urlopen(url, timeout=60) as resp:
        data = resp.read()
    actual = hashlib.sha256(data).hexdigest()
    if expected_sha and actual != expected_sha:
        raise RuntimeError(f"SHA-256 mismatch for {fname}: expected {expected_sha}, got {actual}")
    with open(dst, "wb") as f:
        f.write(data)
    return dst


def resolve_batch() -> str:
    for i, arg in enumerate(sys.argv[1:]):
        if arg == "--batch" and i + 2 < len(sys.argv):
            return sys.argv[i + 2]
        if arg.startswith("batch"):
            return arg
    cfg_path = os.path.join(HERE, "bake_4090_batch.json")
    if os.path.exists(cfg_path):
        return json.load(open(cfg_path)).get("batch", "batch1")
    return "batch1"


def main():
    batch = resolve_batch()
    print(f"=== bake_4090_all.py: running {batch} ===", flush=True)
    if batch == "batch5":
        subprocess.run([sys.executable, os.path.join(HERE, "bake_4090_env.py")], check=True)
        return

    models_to_bake = BATCHES[batch]
    raw_dir = os.path.join(WORK, "gouache_2025", "raw")
    bake_dir = os.path.join(WORK, "gouache_2025", "baked")
    blobs_dir = os.path.join(WORK, "gouache_2025", "blobs")
    for d in (raw_dir, bake_dir, blobs_dir):
        os.makedirs(d, exist_ok=True)

    manifest = json.load(open(MANIFEST_PATH))
    files_map = {}
    meta_by_model = {}

    if batch == "batch1":
        subprocess.run([sys.executable, os.path.join(HERE, "cartoon", "plants", "plants.py")], check=True)
        subprocess.run([sys.executable, os.path.join(HERE, "props", "landforms.py")], check=True)
        plants_sha = sha256_file(os.path.join(HERE, "cartoon", "plants", "plants.py"))
        kit_sha = sha256_file(os.path.join(HERE, "cartoon", "plants", "kit.py"))
        landforms_sha = sha256_file(os.path.join(HERE, "props", "landforms.py"))

        for m in PLANT_PROC_MODELS:
            rec = json.load(open(os.path.join(HERE, "cartoon", "work", "build", f"{m}.json")))
            meta_by_model[m] = ("cartoon/plants/plants.py", plants_sha, kit_sha, rec)
            for lod_rec in rec["lods"]:
                lod = lod_rec["lod"]
                src = os.path.join(HERE, "cartoon", lod_rec["path"])
                h = sha256_file(src)
                dst_name = f"{h}.glb"
                shutil.copyfile(src, os.path.join(raw_dir, dst_name))
                files_map[f"model/{m}/lod{lod}"] = dst_name

        for m in LANDFORM_PROC_MODELS:
            rec = json.load(open(os.path.join(HERE, "work", "build", f"{m}.json")))
            meta_by_model[m] = ("props/landforms.py", landforms_sha, None, rec)
            for lod_rec in rec["lods"]:
                lod = lod_rec["lod"]
                src = os.path.join(HERE, lod_rec["path"])
                h = sha256_file(src)
                dst_name = f"{h}.glb"
                shutil.copyfile(src, os.path.join(raw_dir, dst_name))
                files_map[f"model/{m}/lod{lod}"] = dst_name

    # Fetch any model in this batch not freshly built above
    for m in models_to_bake:
        if f"model/{m}/lod0" in files_map:
            continue
        for lod in (0, 1, 2):
            key = f"model/{m}/lod{lod}"
            if key not in manifest:
                continue
            entry = manifest[key]
            baked_src = (entry.get("source") or {}).get("baked")
            if baked_src and baked_src.get("from"):
                fname = baked_src["from"]
                exp_sha = fname.split(".")[0]
            else:
                fname = entry["file"]
                exp_sha = entry.get("sha256")
            fetch_blob(fname, raw_dir, exp_sha)
            files_map[key] = fname

    files_json = os.path.join(raw_dir, f"files_{batch}.json")
    json.dump(files_map, open(files_json, "w"), indent=1, sort_keys=True)

    subprocess.run(
        [sys.executable, os.path.join(HERE, "ghibli", "bake", "bake.py"), raw_dir, files_json, bake_dir, *models_to_bake],
        check=True,
    )

    bake_recipes = json.load(open(os.path.join(bake_dir, "recipes.json")))
    bake_script_sha = sha256_file(os.path.join(HERE, "ghibli", "bake", "bake.py"))

    patch = {}
    all_models = list(models_to_bake)
    if batch == "batch1":
        all_models += sorted(PROC_COPY_ONLY)

    for m in all_models:
        is_baked = m in bake_recipes
        for lod in (0, 1, 2):
            key = f"model/{m}/lod{lod}"
            if key not in files_map:
                continue
            if is_baked:
                glb_path = os.path.join(bake_dir, f"{m}_lod{lod}.glb")
            else:
                glb_path = os.path.join(raw_dir, files_map[key])
            h = sha256_file(glb_path)
            fname = f"{h}.glb"
            shutil.copyfile(glb_path, os.path.join(blobs_dir, fname))
            tris, mats, nodes, bounds_m = glb_info(glb_path)

            old_entry = manifest.get(key, {})
            if m in meta_by_model:
                script_rel, script_sha, kit_sha, rec = meta_by_model[m]
                note = rec["note"]
                lod_bounds = next(r["bounds_m"] for r in rec["lods"] if r["lod"] == lod)
            else:
                script_rel, script_sha, kit_sha = None, None, None
                note = old_entry.get("note", "")
                lod_bounds = old_entry.get("bounds_m") or bounds_m

            if is_baked and "painted surface baked by projection" not in note:
                note = f"{note}; painted surface baked by projection: 12-view SDXL Depth + Refiner gouache atlas over xatlas UVs, 256-ray COLOR_0 AO and impasto normalTexture"

            entry = {
                "file": fname,
                "sha256": h,
                "bytes": os.path.getsize(glb_path),
                "tris": tris,
                "bounds_m": lod_bounds,
                "materials": mats if any(mats) else old_entry.get("materials"),
                "nodes": nodes if any(nodes) else old_entry.get("nodes"),
                "note": note,
            }
            if script_rel:
                entry["script"] = script_rel
                entry["script_sha256"] = script_sha
                if kit_sha:
                    entry["kit_sha256"] = kit_sha
            if is_baked:
                br = bake_recipes[m]
                entry["baked"] = {
                    "atlas_px": br["atlas_px"],
                    "controlnets": br.get("controlnets", []),
                    "from": br["from"][f"lod{lod}"],
                    "guidance": br["guidance"],
                    "model": br["model"],
                    "refiner": br.get("refiner"),
                    "negative": br["negative"],
                    "prompt": br["prompt"],
                    "script": "tools/ghibli/bake/bake.py",
                    "script_sha256": bake_script_sha,
                    "seed": br["seed"],
                    "steps": br["steps"],
                    "strength": br["strength"],
                    "unwrap": br["unwrap"],
                    "vae": br["vae"],
                    "view_px": br["view_px"],
                    "views": br["views"],
                }
            patch[key] = entry

    patch_path = os.path.join(blobs_dir, "manifest_patch.json")
    json.dump(patch, open(patch_path, "w"), indent=2, sort_keys=True)
    print(f"Wrote {len(patch)} entries to {patch_path}")


if __name__ == "__main__":
    main()
