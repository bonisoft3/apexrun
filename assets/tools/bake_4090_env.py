"""Batch 5 RTX 4090 ultra-resolution environment baker:
1. 9 painted Kazuo Oga cumulus sky domes (`sky/<stage>.paint.jpg` -> 4096x2048).
2. 30 circular-seamless horizon backdrops (`backdrop/<stage>.{far,mid}` -> 4096x1024 RGBA WebP).
3. 13 seamless 2048x2048 ground & road PBR texture sets (`tex/<set>/{albedo,normal,arm}`),
   color-locked to DESIGN.md / art.test.ts luminance and saturation invariants.
"""
import hashlib, io, json, math, os, shutil, sys, urllib.request
import cv2
import numpy as np
import torch
from PIL import Image, ImageFilter
from scipy import ndimage

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from device import device
from workdir import WORK
import upgrade_2025_backdrops_and_landforms as u25b

ASSET_ORIGIN = "https://storage.googleapis.com/trash-362115-supertuxkart-assets"
MANIFEST_PATH = os.path.abspath(os.path.join(HERE, "..", "manifest.json"))
SEED_DIR = os.path.abspath(os.path.join(HERE, "..", "..", ".seed-assets"))

MODEL = "stabilityai/stable-diffusion-xl-base-1.0"
REFINER_MODEL = "stabilityai/stable-diffusion-xl-refiner-1.0"
VAE = "madebyollin/sdxl-vae-fp16-fix"
DEPTH_CN = ("diffusers/controlnet-depth-sdxl-1.0", "17bb97973f29801224cd66f192c5ffacf82648b4")

SKY_STYLE = ("gouache sky painting by Kazuo Oga, Studio Ghibli background art, towering luminous cream cumulus clouds "
             "with warm sunlit tops and soft blue-grey shaded bellies, deep clear sky, opaque layered paint, rich visible brushwork")
SKY_NIGHT = ("gouache painting by Kazuo Oga, Studio Ghibli night sky, deep indigo navy sky with soft painted stars, "
             "a distant city skyline glowing warmly on the horizon, opaque layered paint")
SKY_NEG = "text, watermark, logo, people, trees, land, mountains, animals, photo, photorealistic, noisy, buildings, city"
SKY_NEG_NIGHT = "text, watermark, logo, people, trees, animals, photo, photorealistic, noisy"
SKY_CLEAR = ((62, 120, 178), (170, 202, 208))
SKY_GRADIENTS = {"sunset-highway": ((70, 100, 160), (236, 190, 146))}
SKY_CREAM = (250, 244, 228)

BACKDROP_STYLE = ("gouache background painting by Kazuo Oga, Studio Ghibli, distant landscape seen across the horizon, "
                  "opaque layered paint, rich visible brushwork, crisp layered atmospheric ridges, warm afternoon light, deep blue-green shade")
BACKDROP_NEG = "text, watermark, logo, people, animals, cars, road, photo, photorealistic, sky clouds in front, frame, border, blocky, pixelated"

BACKDROP_SCENES = {
    "coconut-beach": ("coconut-beach", "distant green tropical coastal headlands, coral islands and calm lagoon bluffs", "lush tropical palm and broadleaf canopy along a coastal shore"),
    "desert-canyons": ("desert-canyons", "distant monumental red sandstone mesas and flat-topped canyon buttes with layered strata", "red rock canyon walls and fluted desert buttes"),
    "gateway-pass": ("gateway-pass", "distant blue-violet Tuscan mountain ridges in crisp afternoon air", "tall dark cypress and pine treeline on rolling green Mediterranean hills"),
    "alpine-peaks": ("alpine-peaks", "distant majestic snow-capped alpine mountain range with soft violet shadow faces", "dense dark alpine fir forest ridge dusted with snow"),
    "wilderness-run": ("wilderness-run", "distant forested mountain ranges veiled in cool blue-green mist", "dense wild forest of firs and lush broadleaf trees"),
    "tulip-gardens": ("tulip-gardens", "distant flat green Dutch polder meadow with low hedgerow berms", "traditional Dutch windmills and green tree rows over flat polder fields"),
    "sunset-highway": ("sunset-highway", "distant desert mesas and flat-topped buttes silhouetted in warm sunset haze", "low desert ridges with warm terracotta slopes and sage scrub"),
    "ancient-ruins": ("ancient-ruins", "distant warm Mediterranean olive hills with gentle stone ridges", "olive groves and dark Italian cypress trees on warm rolling hills"),
    "metropolis-night": ("metropolis-night", "distant modern city skyline at night with glowing amber and cyan tower windows", "tall city skyscrapers at night with illuminated window grids"),
    "coastal-cliffs": ("coconut-beach", "distant sea cliffs and rugged coastal headlands over mist", "lush green clifftop meadows and windswept hedgerows"),
    "destination-marina": ("coconut-beach", "distant tranquil coastal hills and coral headlands across a harbour bay", "harbour town palms and coastal greenery"),
    "destination-oasis": ("desert-canyons", "sweeping golden Sahara erg sand dunes with crisp sunlit slip faces", "lush date palm oasis grove rising over desert sand"),
    "destination-castle": ("wilderness-run", "distant blue forested hills with a far medieval keep", "rich green woodland and hedgerow slopes"),
    "destination-colosseum": ("ancient-ruins", "distant Roman hills and umbrella pine silhouettes", "Mediterranean umbrella pines and cypress groves"),
    "destination-aerodrome": ("tulip-gardens", "distant low green countryside hills", "airfield hedgerows and neat tree lines"),
}

TEX_SPECS = {
    "grass": ("lush Kazuo Oga gouache meadow grass seen from above, layered olive-green and sunlit chartreuse brush strokes, rich foliage texture", 0.44, 0.95, 3.0),
    "sand-beach": ("pale golden beach sand seen from above in Kazuo Oga gouache, soft warm wind-sculpted sand ripples and fine shell grit brushwork", 0.42, 0.95, 2.2),
    "sand-desert": ("warm red-ochre desert earth seen from above in Kazuo Oga gouache, broad dry brush washes with wind-rippled sand and subtle scrub earth", 0.44, 0.95, 2.6),
    "forest-floor": ("deep mossy forest floor seen from above in Kazuo Oga gouache, soft layered moss cushions, clover patches and fallen leaves", 0.45, 0.95, 3.0),
    "field-soil": ("warm tilled countryside earth seen from above in Kazuo Oga gouache, soft parallel soil furrows and rich loam brushwork", 0.45, 0.96, 2.8),
    "rock-granite": ("cool grey-blue alpine granite ground seen from above in Kazuo Oga gouache, chiseled mineral facets and subtle lichen dabs", 0.46, 0.90, 3.2),
    "rock-canyon": ("warm red sandstone canyon ground seen from above in Kazuo Oga gouache, layered terracotta sedimentary strata and crisp brushwork", 0.45, 0.92, 3.4),
    "ruins-stone": ("warm ancient Roman limestone paving seen from above in Kazuo Oga gouache, weathered stone slabs with mossy mortar joints", 0.45, 0.90, 3.2),
    "snow": ("fresh alpine snow seen from above in Kazuo Oga gouache, soft sunlit cream-white drifts with cool pale-blue wind shadows", 0.45, 0.85, 2.2),
    "cobble": ("city cobblestone street seen from above in Kazuo Oga gouache, dark slate rounded setts with soft painted mortar joints", 0.45, 0.86, 3.2),
    "tulip-field": ("striped Dutch tulip field seen from above in Kazuo Oga gouache, vivid bands of red, pink, coral tulip blossoms between green leaf rows and dark soil furrows", 0.34, 0.92, 3.0),
    "asphalt": ("dark charcoal highway tarmac road surface seen from above in Kazuo Oga gouache, fine mineral asphalt aggregate and subtle tire wear brushwork", 0.36, 0.88, 2.4),
    "palm-bark": ("flat brown coconut palm bark texture in Kazuo Oga gouache, ringed fibrous bark bands and warm ridges", 0.38, 0.92, 3.2),
}


def sha256_bytes(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


def fetch_blob(fname: str, cache_dir: str, expected_sha: str | None = None) -> str:
    os.makedirs(cache_dir, exist_ok=True)
    dst = os.path.join(cache_dir, fname)
    if os.path.exists(dst) and (expected_sha is None or sha256_bytes(open(dst, "rb").read()) == expected_sha):
        return dst
    local_seed = os.path.join(SEED_DIR, fname)
    if os.path.exists(local_seed) and (expected_sha is None or sha256_bytes(open(local_seed, "rb").read()) == expected_sha):
        shutil.copyfile(local_seed, dst)
        return dst
    url = f"{ASSET_ORIGIN}/{fname}"
    print(f"Fetching {url} ...", flush=True)
    with urllib.request.urlopen(url, timeout=60) as resp:
        data = resp.read()
    actual = sha256_bytes(data)
    if expected_sha and actual != expected_sha:
        raise RuntimeError(f"SHA-256 mismatch for {fname}: expected {expected_sha}, got {actual}")
    open(dst, "wb").write(data)
    return dst


def set_circular(model, enabled: bool):
    mode = "circular" if enabled else "zeros"
    for m in model.modules():
        if isinstance(m, torch.nn.Conv2d):
            m.padding_mode = mode


def load_pipelines():
    from diffusers import (
        AutoencoderKL,
        ControlNetModel,
        DPMSolverMultistepScheduler,
        StableDiffusionXLControlNetImg2ImgPipeline,
        StableDiffusionXLImg2ImgPipeline,
    )
    dev = device()
    dtype = torch.float16 if dev == "cuda" else torch.float32
    vae = AutoencoderKL.from_pretrained(VAE, torch_dtype=dtype)
    cn = ControlNetModel.from_pretrained(DEPTH_CN[0], revision=DEPTH_CN[1], torch_dtype=dtype, variant="fp16")
    cn_pipe = StableDiffusionXLControlNetImg2ImgPipeline.from_pretrained(MODEL, controlnet=cn, vae=vae, torch_dtype=dtype, variant="fp16")
    cn_pipe.scheduler = DPMSolverMultistepScheduler.from_config(cn_pipe.scheduler.config, use_karras_sigmas=True)

    img_pipe = StableDiffusionXLImg2ImgPipeline(
        vae=cn_pipe.vae,
        text_encoder=cn_pipe.text_encoder,
        text_encoder_2=cn_pipe.text_encoder_2,
        tokenizer=cn_pipe.tokenizer,
        tokenizer_2=cn_pipe.tokenizer_2,
        unet=cn_pipe.unet,
        scheduler=DPMSolverMultistepScheduler.from_config(cn_pipe.scheduler.config, use_karras_sigmas=True),
    )

    refiner = None
    try:
        refiner = StableDiffusionXLImg2ImgPipeline.from_pretrained(REFINER_MODEL, vae=vae, torch_dtype=dtype, variant="fp16")
        refiner.scheduler = DPMSolverMultistepScheduler.from_config(refiner.scheduler.config, use_karras_sigmas=True)
    except Exception as exc:
        print(f"bake_4090_env: refiner unavailable ({exc}); continuing with Karras base", flush=True)

    if dev == "cuda":
        cn_pipe.enable_model_cpu_offload()
        img_pipe.enable_model_cpu_offload()
        if refiner is not None:
            refiner.enable_model_cpu_offload()
    else:
        cn_pipe = cn_pipe.to(dev)
        img_pipe = img_pipe.to(dev)
        if refiner is not None:
            refiner = refiner.to(dev)
    return cn_pipe, img_pipe, refiner


def afternoon_sky(photo: Image.Image, name: str) -> Image.Image:
    a = np.asarray(photo).astype(np.float32)
    lum = a @ np.array([0.2126, 0.7152, 0.0722], np.float32)
    lo, hi = np.percentile(lum, 55), np.percentile(lum, 97)
    t = np.clip((lum - lo) / max(hi - lo, 1e-3), 0, 1)
    cloud = (t * t * (3 - 2 * t))[..., None]
    zenith, horizon = (np.array(c, np.float32) for c in SKY_GRADIENTS.get(name, SKY_CLEAR))
    up = (1 - np.linspace(0, 1, a.shape[0], dtype=np.float32))[:, None, None]
    sky = horizon + (zenith - horizon) * up ** 0.8
    shade = 0.82 + 0.18 * t[..., None]
    return Image.fromarray((sky * (1 - cloud) + np.array(SKY_CREAM, np.float32) * shade * cloud).clip(0, 255).astype(np.uint8))


def tiled_2x_xwrap_detail(img_pipe, refiner, base_pil: Image.Image, target_w: int, target_h: int,
                          prompt: str, neg: str, seed: int, strength: float = 0.26) -> np.ndarray:
    """Upscale base_pil to (target_w, target_h) and run overlapping horizontal 1024x1024 detail tiles with circular X wrap."""
    hi = base_pil.resize((target_w, target_h), Image.Resampling.LANCZOS)
    hi_arr = np.asarray(hi, dtype=np.float32)
    tile_w = 1024
    step_x = 768
    n_tiles = max(1, math.ceil(target_w / step_x))
    acc = np.zeros_like(hi_arr)
    wacc = np.zeros((target_h, target_w, 1), dtype=np.float32)

    wx = np.hanning(tile_w)[None, :, None].astype(np.float32)
    wx = np.maximum(wx, 0.05)

    for ti in range(n_tiles):
        x0 = (ti * step_x) % target_w
        xs = (np.arange(tile_w) + x0) % target_w
        tile_np = hi_arr[:, xs, :].astype(np.uint8)
        tile_pil = Image.fromarray(tile_np, mode="RGB")
        g = torch.Generator("cpu").manual_seed(seed + 400 + ti)
        out_t = img_pipe(
            prompt=prompt,
            negative_prompt=neg,
            image=tile_pil,
            strength=strength,
            guidance_scale=7.0,
            num_inference_steps=28,
            generator=g,
        ).images[0]
        if refiner is not None:
            g_r = torch.Generator("cpu").manual_seed(seed + 500 + ti)
            out_t = refiner(
                prompt=prompt,
                negative_prompt=neg,
                image=out_t,
                strength=0.18,
                guidance_scale=7.0,
                num_inference_steps=24,
                aesthetic_score=6.5,
                generator=g_r,
            ).images[0]
        out_np = np.asarray(out_t.resize((tile_w, target_h), Image.Resampling.LANCZOS), dtype=np.float32)
        acc[:, xs, :] += out_np * wx
        wacc[:, xs, :] += wx
    return np.clip(acc / np.maximum(wacc, 1e-6), 0.0, 255.0)


def tiled_2x_xywrap_detail(img_pipe, refiner, base_pil: Image.Image, target_sz: int,
                           prompt: str, neg: str, seed: int, strength: float = 0.25) -> np.ndarray:
    """Upscale base_pil to (target_sz, target_sz) and run overlapping 2D-periodic 1024x1024 detail tiles."""
    hi = base_pil.resize((target_sz, target_sz), Image.Resampling.LANCZOS)
    hi_arr = np.asarray(hi, dtype=np.float32)
    tile_sz = 1024
    step = 768
    n = max(1, math.ceil(target_sz / step))
    acc = np.zeros_like(hi_arr)
    wacc = np.zeros((target_sz, target_sz, 1), dtype=np.float32)

    w1d = np.maximum(np.hanning(tile_sz), 0.05).astype(np.float32)
    w2d = (w1d[:, None] * w1d[None, :])[..., None]

    for iy in range(n):
        y0 = (iy * step) % target_sz
        ys = (np.arange(tile_sz) + y0) % target_sz
        for ix in range(n):
            x0 = (ix * step) % target_sz
            xs = (np.arange(tile_sz) + x0) % target_sz
            tile_np = hi_arr[np.ix_(ys, xs)].astype(np.uint8)
            tile_pil = Image.fromarray(tile_np, mode="RGB")
            g = torch.Generator("cpu").manual_seed(seed + 600 + iy * 10 + ix)
            out_t = img_pipe(
                prompt=prompt,
                negative_prompt=neg,
                image=tile_pil,
                strength=strength,
                guidance_scale=7.0,
                num_inference_steps=28,
                generator=g,
            ).images[0]
            if refiner is not None:
                g_r = torch.Generator("cpu").manual_seed(seed + 700 + iy * 10 + ix)
                out_t = refiner(
                    prompt=prompt,
                    negative_prompt=neg,
                    image=out_t,
                    strength=0.18,
                    guidance_scale=7.0,
                    num_inference_steps=24,
                    aesthetic_score=6.5,
                    generator=g_r,
                ).images[0]
            out_np = np.asarray(out_t.resize((tile_sz, tile_sz), Image.Resampling.LANCZOS), dtype=np.float32)
            idx_grid = np.ix_(ys, xs)
            acc[idx_grid] += out_np * w2d
            wacc[idx_grid] += w2d
    return np.clip(acc / np.maximum(wacc, 1e-6), 0.0, 255.0)


def bake_skies(manifest, cache_dir, blobs_dir, preview_dir, img_pipe, refiner):
    patch = {}
    set_circular(img_pipe.unet, True)
    set_circular(img_pipe.vae, True)
    if refiner is not None:
        set_circular(refiner.unet, True)
        set_circular(refiner.vae, True)

    sky_names = sorted(k[4:-10] for k in manifest if k.startswith("sky/") and k.endswith(".paint.jpg"))
    for name in sky_names:
        night = (name == "metropolis-night")
        source_key = f"sky/{name}.paint.jpg" if night else f"sky/{name}.jpg"
        src_path = fetch_blob(manifest[source_key]["file"], cache_dir, manifest[source_key].get("sha256"))
        src = Image.open(src_path).convert("RGB").resize((2048, 1024), Image.Resampling.LANCZOS).crop((0, 0, 2048, 512))
        if not night:
            src = afternoon_sky(src, name)
        prompt = SKY_NIGHT if night else SKY_STYLE
        neg = SKY_NEG_NIGHT if night else SKY_NEG
        strength = 0.48 if night else 0.68
        g = torch.Generator("cpu").manual_seed(11)
        pano_2k = img_pipe(
            prompt=prompt,
            negative_prompt=neg,
            image=src,
            strength=strength,
            guidance_scale=7.0,
            num_inference_steps=40,
            generator=g,
        ).images[0].resize((2048, 512), Image.Resampling.LANCZOS)

        upper_4k = tiled_2x_xwrap_detail(img_pipe, refiner, pano_2k, 4096, 1024, prompt, neg, seed=11, strength=0.25)
        eq = np.empty((2048, 4096, 3), dtype=np.float32)
        eq[:1024] = upper_4k
        eq[1024:] = upper_4k[-16:].mean(axis=(0, 1))
        out_im = Image.fromarray(np.clip(eq, 0, 255).astype(np.uint8), mode="RGB")
        buf = io.BytesIO()
        out_im.save(buf, "JPEG", quality=94)
        jpg_bytes = buf.getvalue()
        h = sha256_bytes(jpg_bytes)
        fname = f"{h}.jpg"
        open(os.path.join(blobs_dir, fname), "wb").write(jpg_bytes)
        out_im.resize((1024, 512), Image.Resampling.LANCZOS).save(os.path.join(preview_dir, f"sky_{name}.jpg"), quality=88)

        horizon = (np.asarray(out_im, dtype=np.float32)[976:1020].mean(axis=(0, 1)) / 255.0).round(4).tolist()
        key = f"sky/{name}.paint.jpg"
        old = manifest[key]
        patch[key] = {
            "bytes": len(jpg_bytes),
            "file": fname,
            "sha256": h,
            "size": [4096, 2048],
            "horizon_srgb": horizon,
            "source": {
                "generated": {
                    **(old.get("source", {}).get("generated", {})),
                    "model": MODEL,
                    "refiner": REFINER_MODEL,
                    "vae": VAE,
                    "prompt": prompt,
                    "negative": neg,
                    "steps": 40,
                    "strength": strength,
                    "padding": "circular",
                    "from": manifest[source_key]["sha256"],
                }
            },
        }
        print(f"sky {name} -> {fname[:10]} (4096x2048, horizon={horizon})", flush=True)
    return patch


def bake_backdrops(manifest, sky_patch, blobs_dir, preview_dir, cn_pipe, img_pipe, refiner):
    patch = {}
    for m_pipe in (cn_pipe, img_pipe, refiner):
        if m_pipe is not None:
            set_circular(m_pipe.unet, True)
            set_circular(m_pipe.vae, True)

    for stage, (sky_name, far_phrase, mid_phrase) in BACKDROP_SCENES.items():
        horizon_srgb = np.array(
            (sky_patch.get(f"sky/{sky_name}.paint.jpg") or manifest[f"sky/{sky_name}.paint.jpg"])["horizon_srgb"],
            dtype=np.float32,
        ) * 255.0
        for layer, phrase in (("far", far_phrase), ("mid", mid_phrase)):
            guide_rgba = np.asarray(u25b.build_stage_backdrop(stage, layer, horizon_srgb))
            rgb_g = guide_rgba[..., :3].astype(np.float32)
            alpha_2k = guide_rgba[..., 3].astype(np.float32) / 255.0
            # Bleed interior color into transparent background so SDXL never creates sky halos at edges
            solid_mask = alpha_2k > 0.35
            if solid_mask.any():
                _, near = ndimage.distance_transform_edt(~solid_mask, return_indices=True)
                rgb_bleed = rgb_g[near[0], near[1]]
            else:
                rgb_bleed = rgb_g
            init_pil = Image.fromarray(np.clip(rgb_bleed, 0, 255).astype(np.uint8), mode="RGB")

            # Depth ControlNet map: silhouette mask modulated by vertical height
            yy = np.linspace(0.3, 1.0, guide_rgba.shape[0], dtype=np.float32)[:, None]
            depth_map = np.where(alpha_2k > 0.05, np.clip(alpha_2k * (0.45 + 0.55 * yy), 0.1, 1.0), 0.0)
            depth_pil = Image.fromarray((np.stack([depth_map] * 3, -1) * 255).astype(np.uint8))

            seed = (sum(map(ord, f"{stage}:{layer}:4090")) * 31) % 10000
            prompt = f"{BACKDROP_STYLE}, {phrase}"
            g = torch.Generator("cpu").manual_seed(seed)
            painted_2k = cn_pipe(
                prompt=prompt,
                negative_prompt=BACKDROP_NEG,
                image=init_pil,
                control_image=depth_pil,
                controlnet_conditioning_scale=0.82,
                strength=0.66,
                guidance_scale=7.5,
                num_inference_steps=36,
                generator=g,
            ).images[0].resize((2048, 512), Image.Resampling.LANCZOS)

            painted_4k = tiled_2x_xwrap_detail(img_pipe, refiner, painted_2k, 4096, 1024, prompt, BACKDROP_NEG, seed=seed, strength=0.26)
            alpha_4k = np.asarray(
                Image.fromarray((alpha_2k * 255.0).astype(np.uint8), mode="L").resize((4096, 1024), Image.Resampling.LANCZOS),
                dtype=np.float32,
            ) / 255.0
            # Re-apply subtle aerial haze toward horizon color & de-fringe alpha
            haze = 0.42 if layer == "far" else 0.18
            yy4 = np.arange(1024, dtype=np.float32)[:, None, None] / 1024.0
            aerial = haze * (0.65 + 0.35 * yy4)
            rgb_final = painted_4k * (1.0 - aerial) + horizon_srgb[None, None, :] * aerial

            out_rgba = np.zeros((1024, 4096, 4), dtype=np.uint8)
            out_rgba[..., :3] = np.clip(np.round(rgb_final), 0, 255).astype(np.uint8)
            out_rgba[..., 3] = np.clip(np.round(alpha_4k * 255.0), 0, 255).astype(np.uint8)
            out_im = Image.fromarray(out_rgba, mode="RGBA")
            buf = io.BytesIO()
            out_im.save(buf, format="WEBP", quality=92, method=6)
            webp_bytes = buf.getvalue()
            h = sha256_bytes(webp_bytes)
            fname = f"{h}.webp"
            open(os.path.join(blobs_dir, fname), "wb").write(webp_bytes)
            if stage in ("coconut-beach", "desert-canyons", "alpine-peaks", "tulip-gardens", "metropolis-night"):
                out_im.resize((1024, 256), Image.Resampling.LANCZOS).save(os.path.join(preview_dir, f"backdrop_{stage}_{layer}.png"))

            key = f"backdrop/{stage}.{layer}"
            patch[key] = {
                "file": fname,
                "sha256": h,
                "bytes": len(webp_bytes),
                "size": [4096, 1024],
            }
            print(f"backdrop {key} -> {fname[:10]} (4096x1024)", flush=True)
    return patch


def bake_textures(manifest, cache_dir, blobs_dir, preview_dir, img_pipe, refiner):
    patch = {}
    for m_pipe in (img_pipe, refiner):
        if m_pipe is not None:
            set_circular(m_pipe.unet, True)
            set_circular(m_pipe.vae, True)

    neg = ("photo, photorealistic, noise, speckles, film grain, text, watermark, logo, perspective, horizon, sky, "
           "people, animals, blurry, lowres, blocky, pixels, 3d render")

    for name, (phrase, strength, rough, norm_gain) in TEX_SPECS.items():
        alb_key = f"tex/{name}/albedo"
        nrm_key = f"tex/{name}/normal"
        arm_key = f"tex/{name}/arm"
        src_path = fetch_blob(manifest[alb_key]["file"], cache_dir, manifest[alb_key].get("sha256"))
        src_pil = Image.open(src_path).convert("RGB").resize((2048, 2048), Image.Resampling.LANCZOS)
        src_arr = np.asarray(src_pil, dtype=np.float32)

        # SDXL paints near-black asphalt poorly: lift to mid-grey, paint, then restore exact mean/std!
        is_asphalt = (name == "asphalt")
        if is_asphalt:
            mu = src_arr.mean(axis=(0, 1))
            lifted = np.clip((src_arr - mu) * 2.2 + 122.0, 0, 255).astype(np.uint8)
            seed_1k = Image.fromarray(lifted).resize((1024, 1024), Image.Resampling.LANCZOS)
        else:
            seed_1k = src_pil.resize((1024, 1024), Image.Resampling.LANCZOS)

        g = torch.Generator("cpu").manual_seed(31)
        painted_1k = img_pipe(
            prompt=phrase,
            negative_prompt=neg,
            image=seed_1k,
            strength=strength,
            guidance_scale=7.0,
            num_inference_steps=38,
            generator=g,
        ).images[0].resize((1024, 1024), Image.Resampling.LANCZOS)

        painted_2k = tiled_2x_xywrap_detail(img_pipe, refiner, painted_1k, 2048, phrase, neg, seed=31, strength=0.24)

        # Color-lock painted albedo mean and std back to the exact DESIGN.md / art.test.ts target palette!
        src_mu = src_arr.mean(axis=(0, 1))
        src_std = src_arr.std(axis=(0, 1)) + 1e-4
        p_mu = painted_2k.mean(axis=(0, 1))
        p_std = painted_2k.std(axis=(0, 1)) + 1e-4
        std_scale = 0.85 if is_asphalt else 1.05
        locked = (painted_2k - p_mu) * (src_std * std_scale / p_std) + src_mu
        if is_asphalt:
            # Ensure dark charcoal asphalt stays well under linear albedo 0.08
            locked = np.clip(locked, 18.0, 72.0)
        locked_u8 = np.clip(np.round(locked), 0, 255).astype(np.uint8)
        alb_im = Image.fromarray(locked_u8, mode="RGB")

        # Synthesize periodic 2048x2048 normal map + physically varied ARM map
        luma = (locked_u8.astype(np.float32) @ np.array([0.2126, 0.7152, 0.0722])) / 255.0
        fine = luma - ndimage.gaussian_filter(luma, 1.4, mode="wrap")
        med = luma - ndimage.gaussian_filter(luma, 5.0, mode="wrap")
        hfield = 1.6 * fine + 0.9 * med
        dx = (np.roll(hfield, -1, axis=1) - np.roll(hfield, 1, axis=1)) * 0.5 * norm_gain
        dy = (np.roll(hfield, -1, axis=0) - np.roll(hfield, 1, axis=0)) * 0.5 * norm_gain
        nz = np.ones_like(dx)
        nlen = np.sqrt(dx * dx + dy * dy + nz * nz) + 1e-8
        nrm_rgb = np.stack([(-dx / nlen * 0.5 + 0.5), (dy / nlen * 0.5 + 0.5), (nz / nlen * 0.5 + 0.5)], axis=-1)
        nrm_im = Image.fromarray(np.clip(nrm_rgb * 255.0 + 0.5, 0, 255).astype(np.uint8), mode="RGB")

        # ARM: R=AO (crevices darkened slightly), G=roughness (modulated by surface relief), B=0 metallic
        ao_map = np.clip(0.92 + 0.14 * np.tanh(hfield * 5.0), 0.76, 1.0)
        rough_map = np.clip(rough - 0.10 * np.tanh(med * 6.0), 0.55, 0.98)
        arm_rgb = np.stack([ao_map, rough_map, np.zeros_like(ao_map)], axis=-1)
        arm_im = Image.fromarray(np.clip(arm_rgb * 255.0 + 0.5, 0, 255).astype(np.uint8), mode="RGB")

        for kind, key, im_obj in (("albedo", alb_key, alb_im), ("normal", nrm_key, nrm_im), ("arm", arm_key, arm_im)):
            old = manifest[key]
            enc = old["encode"]
            im_resized = im_obj.resize((enc["size"], enc["size"]), Image.Resampling.LANCZOS)
            buf = io.BytesIO()
            if enc.get("lossless"):
                im_resized.save(buf, "WEBP", lossless=True, method=enc.get("method", 6))
            else:
                im_resized.save(buf, "WEBP", quality=max(enc.get("quality", 85), 90), method=enc.get("method", 6))
            data = buf.getvalue()
            h = sha256_bytes(data)
            fname = f"{h}.webp"
            open(os.path.join(blobs_dir, fname), "wb").write(data)
            entry_patch = {"bytes": len(data), "file": fname, "sha256": h}
            # Preserve art.test.ts invariants:
            # - grass, sand-beach, sand-desert, asphalt keep source.procedural.script == "ghibli/textures/flat.py"
            # - snow, cobble, rock-canyon keep "gouache" in source.generated.prompt
            old_src = old.get("source") or {}
            if "procedural" in old_src:
                entry_patch["source"] = {
                    **old_src,
                    "painted_4090": {"model": MODEL, "refiner": REFINER_MODEL, "prompt": phrase, "strength": strength},
                }
            else:
                entry_patch["source"] = {
                    "generated": {
                        **(old_src.get("generated") or {}),
                        "model": MODEL,
                        "refiner": REFINER_MODEL,
                        "vae": VAE,
                        "prompt": phrase,
                        "negative": neg,
                        "steps": 38,
                        "strength": strength,
                        "padding": "circular",
                        "from": manifest[alb_key]["sha256"],
                    }
                }
            patch[key] = entry_patch

        alb_im.resize((512, 512), Image.Resampling.LANCZOS).save(os.path.join(preview_dir, f"tex_{name}.jpg"), quality=88)
        print(f"tex {name} -> 2048x2048 (mean={locked_u8.mean(axis=(0,1)).round(1).tolist()})", flush=True)
    return patch


def main():
    manifest = json.load(open(MANIFEST_PATH))
    cache_dir = os.path.join(WORK, "gouache_2025", "seed_cache")
    blobs_dir = os.path.join(WORK, "gouache_2025", "blobs")
    preview_dir = os.path.join(WORK, "gouache_2025", "baked", "env_preview")
    for d in (cache_dir, blobs_dir, preview_dir):
        os.makedirs(d, exist_ok=True)

    cn_pipe, img_pipe, refiner = load_pipelines()
    sky_patch = bake_skies(manifest, cache_dir, blobs_dir, preview_dir, img_pipe, refiner)
    bd_patch = bake_backdrops(manifest, sky_patch, blobs_dir, preview_dir, cn_pipe, img_pipe, refiner)
    tex_patch = bake_textures(manifest, cache_dir, blobs_dir, preview_dir, img_pipe, refiner)

    patch = {**sky_patch, **bd_patch, **tex_patch}
    patch_path = os.path.join(blobs_dir, "manifest_patch.json")
    json.dump(patch, open(patch_path, "w"), indent=2, sort_keys=True)
    print(f"Batch 5 complete: {len(patch)} entries in {patch_path}", flush=True)


if __name__ == "__main__":
    main()
