# 一键在 Google Colab (L4 / G4) 部署 Los-TELA-WebUI + MiniMax-H3
# 直接复制整段代码到 Colab 单元格点击运行即可，L4 自动用 INT4，G4 自动用 NVFP4。

import json
import os
import re
import shutil
import subprocess
import sys
import urllib.error
import time
import urllib.request
from pathlib import Path


def run(cmd, cwd=None, env=None):
    print(f"\n>>> {cmd}")
    merged_env = os.environ.copy()
    if env:
        merged_env.update(env)
    subprocess.run(cmd, shell=True, check=True, cwd=cwd, env=merged_env)


def extend_webui(src, modes):
    """只在固定版本 WebUI 上加入有限的 H3 参数，保持原有任务队列和显存释放流程。"""
    def replace(name, anchor, replacement):
        file = src / (name + ".ts")
        text = file.read_text(encoding="utf8")
        if text.count(anchor) != 1:
            raise RuntimeError(f"WebUI 版本不匹配: {name} {anchor}")
        file.write_text(text.replace(anchor, replacement), encoding="utf8")

    replace("types", "export type RenderMode = 'T2VA' | 'FL2VA' | 'Ref2VA' | 'H3-Image' | 'Upscale';",
            "export type RenderMode = 'T2VA' | 'FL2VA' | 'Ref2VA' | 'H3-Image' | 'Upscale' | 'Decode';")
    replace("types", "export interface RenderRequest {", """export interface RenderRequest {
  djMode?: string;
  djControl?: string;
  djExtend?: string;
  djPrefixNoiseAug?: number;
  djDecodeOff?: boolean;
  djDecodeSegments?: string[];""")
    replace("scanner", "  models.defaults = {", "  Object.assign(models, { djModes: " + json.dumps(sorted(modes | {"extend"})) + " });\n  models.defaults = {")
    replace("serve", "return request.mode !== 'H3-Image'",
            "return (!request.djMode || request.djMode === 'spectral') && request.mode !== 'H3-Image' && request.mode !== 'Decode' && !request.djExtend && !request.djDecodeOff")
    # spectral 与 RelayVSR 作为常驻引擎的默认参数，避免每镜冷加载 DiT 与文本编码器（L4 实测冷加载约 80 秒）
    replace("serve", "!request.upscaler && !request.swigluQuant", "(!request.upscaler || /relayvsr/i.test(request.upscaler.model)) && !request.swigluQuant")
    replace("serve", "import { buildLoraArgs, normalizeQuant, validateVaeVideoDecQuant } from './tela-args.js';",
            "import { buildLoraArgs, buildUpscalerArg, normalizeQuant, validateVaeVideoDecQuant } from './tela-args.js';")
    replace("serve", "spark: request.spark ?? null, stepCache: request.stepCache ?? null,",
            "spark: request.spark ?? null, stepCache: request.stepCache ?? null, spectral: request.djMode === 'spectral',\n    upscaler: request.upscaler ? buildUpscalerArg(request.upscaler) : null,")
    replace("serve", "  return [...args, ...buildLoraArgs(request.loras)];", """  if (request.djMode === 'spectral') args.push('--spectral', 'speed');
  if (request.upscaler) args.push('--upscaler', buildUpscalerArg(request.upscaler));
  return [...args, ...buildLoraArgs(request.loras)];""")
    # L4 冷加载 FastH3 可能超过两分钟。只放宽启动等待，保留取消和进程退出信号。
    replace("serve", "managed.exited, AbortSignal.timeout(120_000)", "managed.exited, AbortSignal.timeout(600_000)")
    replace("jobs", "const outputFilename = `${id}.${isImage ? 'png' : 'mp4'}`;",
            "const outputFilename = `${id}.${request.djDecodeOff ? 'safetensors' : isImage ? 'png' : 'mp4'}`;")
    replace("storage", "const safeExt = /^\\.[a-z0-9]{1,8}$/.test(extension) ? extension : '.bin';",
            "const safeExt = /^\\.[a-z0-9]{1,12}$/.test(extension) ? extension : '.bin';")
    replace("routes/index", "const outputName = /^[^<>:\"/\\\\|?*\\x00-\\x1f]+\\.(?:mp4|png)$/i;",
            "const outputName = /^[^<>:\"/\\\\|?*\\x00-\\x1f]+\\.(?:mp4|png|safetensors)$/i;")
    replace("routes/index", "const uploadName = /^[\\da-f]{8}(?:-[\\da-f]{4}){3}-[\\da-f]{12}\\.[a-z0-9]{1,8}$/;",
            "const uploadName = /^[\\da-f]{8}(?:-[\\da-f]{4}){3}-[\\da-f]{12}\\.[a-z0-9]{1,12}$/;")
    replace("routes/index", """    const kind = mediaKind(originalName);
    if (!kind) {
      upload.file.resume();
      throw new InputError('Unsupported upload media type');
    }""", """    const isLatent = originalName.toLowerCase().endsWith('.safetensors');
    const kind = isLatent ? 'latent' : mediaKind(originalName);
    if (!kind) {
      upload.file.resume();
      throw new InputError('Unsupported upload media type');
    }""")
    replace("tela-args", "const mode = choice(value.mode, 'mode', ['T2VA', 'FL2VA', 'Ref2VA', 'H3-Image', 'Upscale']);",
            "const mode = choice(value.mode, 'mode', ['T2VA', 'FL2VA', 'Ref2VA', 'H3-Image', 'Upscale', 'Decode']);")
    replace("tela-args", "const prompt = value.prompt === undefined && mode === 'Upscale' ? '' : string(value.prompt, 'prompt');",
            "const prompt = value.prompt === undefined && (mode === 'Upscale' || mode === 'Decode') ? '' : string(value.prompt, 'prompt');")
    replace("tela-args", "if (mode !== 'Upscale' && !prompt.trim() && !shots?.length) throw new InputError('Prompt is required');",
            """if (mode === 'Decode') {
    const segs = list(value.djDecodeSegments, 'djDecodeSegments', v => absolute(v, 'decode segment'));
    if (!segs?.length || !segs.every(s => s.toLowerCase().endsWith('.safetensors'))) throw new InputError('Decode requires .safetensors segments');
    const request: RenderRequest = { mode, prompt: '', width: 32, height: 32, frames: 5, djDecodeSegments: segs };
    if (value.crf !== undefined) request.crf = number(value.crf, 'crf', 0, 51);
    if (value.vramBudget !== undefined) request.vramBudget = choice(value.vramBudget, 'vramBudget', vramBudgets);
    return request;
  }
  if (mode !== 'Upscale' && !prompt.trim() && !shots?.length) throw new InputError('Prompt is required');""")
    replace("tela-args", "if (!request.firstFrame) throw new InputError('FL2VA requires firstFrame');",
            "if (!request.firstFrame && !value.djExtend) throw new InputError('FL2VA requires firstFrame or djExtend');")
    replace("tela-args", "  request.loras = list", """
  if (value.djMode !== undefined) {
    request.djMode = choice(value.djMode, 'djMode', ['pi2', 'pi4', 'spectral', 'fp16', 'control', 'tao']);
    if (request.djMode === 'control') request.djControl = visualPath(value.djControl, 'djControl', false);
  }
  if (value.djExtend !== undefined) {
    const ext = string(value.djExtend, 'djExtend').trim();
    if (!isAbsolute(ext)) throw new InputError('djExtend must be an absolute path');
    request.djExtend = ext;
  }
  if (value.djPrefixNoiseAug !== undefined) request.djPrefixNoiseAug = number(value.djPrefixNoiseAug, 'djPrefixNoiseAug', 0, 0.5, false);
  if (value.djDecodeOff !== undefined) {
    if (typeof value.djDecodeOff !== 'boolean') throw new InputError('Invalid djDecodeOff');
    request.djDecodeOff = value.djDecodeOff;
  }
  request.loras = list""")
    replace("tela-args", "  if (request.mode === 'Upscale') {", """  if (request.mode === 'Decode') {
    const segs = request.djDecodeSegments!;
    return [
      'decode', '--models', config.modelsDir,
      '--vram-budget', request.vramBudget ?? config.defaultVramBudget,
      '--crf', String(request.crf ?? 15),
      segs[0]!, ...segs.slice(1).map(s => `${s}:overlap=auto`),
      '-o', files.outputPath,
    ];
  }
  if (request.mode === 'Upscale') {""")
    replace("tela-args", "  args.push(...buildLoraArgs(request.loras));", """
  const h3 = '/content/tela-models/';
  if (request.djExtend) args.push('--extend', request.djExtend);
  if (request.djPrefixNoiseAug !== undefined) args.push('--prefix-noise-aug', String(request.djPrefixNoiseAug));
  if (request.djDecodeOff) args.push('--decode=off');
  switch (request.djMode) {
    case 'pi2': case 'pi4':
      args.push('--shift', '12/3', '--dwd-adapter', h3 + 'loras/pi_h3_1_5_' + request.djMode.slice(-1) + 'step_dwd_adapter_int8_convrot.safetensors');
      break;
    case 'spectral':
      if (!request.djExtend) args.push('--spectral', 'speed');
      break;
    case 'fp16': args.push('--quant', 'vae-video-dec=fp16'); break;
    case 'control':
      args.push('--controlnet', h3 + 'model_patches/minimax_h3_fun_controlnet_union_2.0_pruned_int8_convrot.safetensors', '--control', request.djControl!);
      break;
    case 'tao': args.push('--latent-upscaler', h3 + 'latent_upscale_models/upsampler.safetensors:x2'); break;
  }
  args.push(...buildLoraArgs(request.loras));""")


modules = set(filter(None, os.getenv("DJ_MODULES", "pi2,pi4,image").replace(" ", "").split(",")))
unknown = modules - {"image", "pi2", "pi4", "fast", "control", "tao", "fp16", "relayvsr-x2", "seedvr2-7b"}
if unknown:
    raise ValueError(f"未知 DJ_MODULES: {sorted(unknown)}")

# 1. 按硬件选择量化方案
gpu_name = subprocess.check_output(
    "nvidia-smi --query-gpu=name --format=csv,noheader", shell=True, text=True
).strip()
is_blackwell = any(k in gpu_name.upper() for k in ["6000", "5090", "5080", "5070", "5060", "BLACKWELL", "B200"])
vram_budget = "auto" if is_blackwell else "24gb"
profile_name = "G4-96GB-MAX (NVFP4 + Qwen3-VL INT8)" if is_blackwell else "L4-24GB-MAX (INT8 Pruned + Qwen3-VL INT4)"
print(f"[GPU] 检测到显卡: {gpu_name} | 画质档位: {profile_name} | 显存预算: {vram_budget}")

# 2. 安装 Node.js v26（Linux x64）
if shutil.which("node") is None or not subprocess.check_output("node -v", shell=True, text=True).startswith("v26"):
    sums = urllib.request.urlopen("https://nodejs.org/dist/latest-v26.x/SHASUMS256.txt").read().decode()
    m = re.search(r"(node-v26\.\d+\.\d+-linux-x64\.tar\.xz)", sums)
    assert m, "未找到 Node.js v26 Linux 安装包"
    tar_name = m.group(1)
    run(f"curl -fsSL https://nodejs.org/dist/latest-v26.x/{tar_name} -o /tmp/{tar_name}")
    run(f"tar -xJf /tmp/{tar_name} -C /usr/local --strip-components=1 && rm -f /tmp/{tar_name}")
run("node -v && npm -v")

# 3. 检查 ffmpeg
if shutil.which("ffmpeg") is None:
    run("apt-get update -qq && apt-get install -y -qq ffmpeg")

# 4. 安装 sfumato-ai/tela 官方 Linux 引擎（v0.6.3 起原生支持 --extend + --decode=off + tela decode）
tela_bin = shutil.which("tela") or "/root/.local/bin/tela"
need_tela_install = not Path(tela_bin).exists()
if not need_tela_install:
    cur_ver = subprocess.check_output(f"{tela_bin} --version", shell=True, text=True)
    need_tela_install = "0.6.3" not in cur_ver
if need_tela_install:
    run("curl -fsSL https://raw.githubusercontent.com/sfumato-ai/tela/main/install.sh | TELA_VERSION=v0.6.3 sh")
tela_bin = shutil.which("tela") or "/root/.local/bin/tela"
assert Path(tela_bin).exists(), f"未找到 tela 二进制: {tela_bin}"
run(f"{tela_bin} --version")

# 5. 拉取并构建 Los-TELA-WebUI
webui_dir = Path("/content/tela-webui")
revision = "d7843e0c872c9f7b483855a75a5ef48d09a550c1"
if not webui_dir.exists():
    remote = "https://github.com/los1749011771-arch/Los-TELA-WebUI.git"
    run(f"git clone --no-checkout --filter=blob:none {remote} {webui_dir}")
    run(f"git checkout --detach {revision}", cwd=webui_dir)
if subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=webui_dir, text=True).strip() != revision:
    raise RuntimeError("WebUI 版本不匹配")
src = webui_dir / "server/src"
for name in ("types", "scanner", "serve", "tela-args", "jobs", "storage", "routes/index"):
    (src / f"{name}.ts").write_bytes(subprocess.check_output(["git", "show", f"HEAD:server/src/{name}.ts"], cwd=webui_dir))
extend_webui(src, (modules - {"image"}) | {"spectral"})
server = webui_dir / "server"
if not (server / "node_modules/.bin/tsc").exists():
    run("npm ci --ignore-scripts", cwd=server)
run("npm run build", cwd=server)
if not (webui_dir / "web/dist/index.html").exists():
    run("npm ci && npm run build", cwd=str(webui_dir / "web"))

# 6. 高速下载 MiniMax-H3 模型权重到白名单目录
run("pip install -q huggingface_hub hf_transfer")
models_dir = Path("/content/tela-models")
downloads = [
    (
        ("sfumato-ai/MiniMax-H3-NVFP4", "dit/minimax-h3-ref2va-nvfp4.safetensors", models_dir / "diffusion_models" / "minimax_h3")
        if is_blackwell
        else ("Comfy-Org/MiniMax-H3", "diffusion_models/minimax_h3_ref2va_pruned_int8_convrot.safetensors", models_dir / "diffusion_models" / "minimax_h3")
    ),
    ("Comfy-Org/MiniMax-H3", "diffusion_models/minimax_h3_fl2va_pruned_int8_convrot.safetensors", models_dir / "diffusion_models" / "minimax_h3"),
    ("Comfy-Org/MiniMax-H3", "loras/pika_h3_flex_ref2va_v1_bf16.safetensors", models_dir / "loras" / "Pika_H3"),
    ("Comfy-Org/MiniMax-H3", "loras/pika_h3_flex_fl2va_v1_bf16.safetensors", models_dir / "loras" / "Pika_H3"),
    (
        ("Comfy-Org/MiniMax-H3", "text_encoders/qwen3vl_32b_minimax_h3_int8_convrot.safetensors", models_dir / "text_encoders")
        if is_blackwell
        else ("sfumato-ai/MiniMax-H3-INT4", "text_encoders/qwen3vl_32b_minimax_h3_int4.safetensors", models_dir / "text_encoders")
    ),
    ("Comfy-Org/MiniMax-H3", "vae/minimax_h3_video_vae_int8_convrot.safetensors", models_dir / "vae" / "minimax"),
    ("Comfy-Org/MiniMax-H3", "vae/minimax_h3_audio_vae_fp32.safetensors", models_dir / "vae" / "minimax"),
    # H3-Image 文生图/图生图模型与图像 VAE
    (
        ("Comfy-Org/MiniMax-H3-Image", "diffusion_models/minimax_h3_image_pruned_nvfp4.safetensors", models_dir / "diffusion_models" / "H3-IMAGE")
        if is_blackwell
        else ("Comfy-Org/MiniMax-H3-Image", "diffusion_models/minimax_h3_image_pruned_int8_convrot.safetensors", models_dir / "diffusion_models" / "H3-IMAGE")
    ),
    ("Comfy-Org/MiniMax-H3-Image", "vae/minimax_h3_image_vae_fp16.safetensors", models_dir / "vae" / "H3-IMAGE"),
]
if "image" not in modules:
    downloads = [item for item in downloads if item[2].name != "H3-IMAGE"]
if is_blackwell and modules & {"control", "tao"}:
    downloads.append(("Comfy-Org/MiniMax-H3", "diffusion_models/minimax_h3_ref2va_pruned_int8_convrot.safetensors", models_dir / "diffusion_models/minimax_h3"))
for steps in (2, 4):
    if f"pi{steps}" in modules:
        downloads.append(("Lakonik/pi-H3", f"pi_h3_1_5_{steps}step_dwd_adapter_int8_convrot.safetensors", models_dir / "loras"))
if "fast" in modules:
    downloads.append(("FastVideo/FastH3-Omni-Comfy", "diffusion_models/fasth3_omniref_8step_pruned_int8_convrot.safetensors", models_dir / "diffusion_models/minimax_h3"))
if "fp16" in modules:
    downloads.append(("Comfy-Org/MiniMax-H3", "vae/minimax_h3_video_vae_fp16.safetensors", models_dir / "vae/minimax"))
if "control" in modules:
    downloads.append(("Comfy-Org/MiniMax-H3", "model_patches/minimax_h3_fun_controlnet_union_2.0_pruned_int8_convrot.safetensors", models_dir / "model_patches"))
if "tao" in modules:
    downloads.extend([
        ("TaoLiveAIGC/TaoMate-RefVSR", "adapter.safetensors", models_dir / "loras/MiniMaxH3"),
        ("TaoLiveAIGC/TaoMate-RefVSR", "upsampler.safetensors", models_dir / "latent_upscale_models"),
    ])
for key, repo, model, vae in [
    ("relayvsr-x2", "RelayVSR", "relayvsr_x2_lightx2v_int8_convrot", "relayvsr_flash_vae_x2_fp32"),
    ("seedvr2-7b", "SeedVR2", "seedvr2_7b_sharp_int8_convrot", "seedvr2_ema_vae_fp16"),
]:
    if key in modules:
        for folder, name in [("diffusion_models", model), ("vae", vae)]:
            downloads.append((f"Comfy-Org/{repo}", f"{folder}/{name}.safetensors", models_dir / folder))
os.environ["HF_HUB_ENABLE_HF_TRANSFER"] = "1"
from huggingface_hub import hf_hub_download

def download_model(item):
    repo_id, filename, target_dir = item
    target_dir.mkdir(parents=True, exist_ok=True)
    target_path = target_dir / Path(filename).name
    if not target_path.exists():
        print(f"\n>>> 下载 {repo_id} :: {filename}")
        cached = hf_hub_download(repo_id=repo_id, filename=filename)
        real_src = os.path.realpath(cached)
        try:
            os.link(real_src, target_path)
        except OSError:
            shutil.copy2(real_src, target_path)
    else:
        print(f"[跳过已存在] {target_path}")

from concurrent.futures import ThreadPoolExecutor
with ThreadPoolExecutor(max_workers=3) as pool:
    list(pool.map(download_model, downloads))

# 7. 写入 Tela WebUI 配置
data_dir = webui_dir / "data"
data_dir.mkdir(parents=True, exist_ok=True)
(webui_dir / "outputs").mkdir(parents=True, exist_ok=True)
(webui_dir / "uploads").mkdir(parents=True, exist_ok=True)
config = {
    "modelsDir": str(models_dir),
    "outputsDir": str(webui_dir / "outputs"),
    "uploadsDir": str(webui_dir / "uploads"),
    "telaPath": str(Path(tela_bin).resolve()),
    "engineMode": "auto",
    "servePort": 8765,
    "residentEngine": True,
    "defaultVramBudget": vram_budget,
}
(data_dir / "config.json").write_text(json.dumps(config, indent=2), encoding="utf-8")

# 允许 Cloudflare 临时隧道域名访问
index_js = webui_dir / "server" / "dist" / "src" / "index.js"
index_src = index_js.read_text(encoding="utf-8")
if ".trycloudflare.com" not in index_src:
    index_js.write_text(
        index_src.replace(
            "loopback.has(url.hostname)",
            "(loopback.has(url.hostname) || url.hostname.endsWith('.trycloudflare.com'))",
        ),
        encoding="utf-8",
    )

# 8. 后台启动 Tela WebUI (端口 3001)
try:
    with urllib.request.urlopen("http://127.0.0.1:3001/api/jobs", timeout=4) as response:
        if any(job["status"] in ("running", "queued") for job in json.load(response)["jobs"]):
            raise RuntimeError("仍有任务，暂不切换服务")
except urllib.error.URLError as error:
    if not isinstance(error.reason, ConnectionRefusedError):
        raise
run("pkill -f '[s]erver/dist/src/index.js' || true")
log_out = open(data_dir / "webui.log", "w")
env = os.environ.copy()
env["PORT"] = "3001"
subprocess.Popen(
    ["node", "server/dist/src/index.js"],
    cwd=str(webui_dir),
    env=env,
    stdin=subprocess.DEVNULL,
    stdout=log_out,
    stderr=subprocess.STDOUT,
    start_new_session=True,
)

for _ in range(30):
    try:
        res = urllib.request.urlopen("http://127.0.0.1:3001/api/health", timeout=2).read().decode()
        print(f"\n[Tela WebUI 已就绪] {res}")
        break
    except Exception:
        time.sleep(1)
else:
    raise RuntimeError(f"Tela WebUI 启动超时，请查看 {data_dir}/webui.log")

# 9. 启动 Cloudflare Tunnel 生成公网访问链接
if os.getenv("DJ_PUBLIC_TUNNEL", "0") != "1":
    print("已启用本地 SSH 转发模式，不新建公网链接。")
    sys.exit(0)
if not Path("/usr/local/bin/cloudflared").exists():
    run("curl -fsSL https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64 -o /usr/local/bin/cloudflared && chmod +x /usr/local/bin/cloudflared")
run("pkill -f '[c]loudflared tunnel' || true")
cf_log = Path("/tmp/cloudflared.log")
subprocess.Popen(
    ["cloudflared", "tunnel", "--url", "http://127.0.0.1:3001", "--no-autoupdate"],
    stdin=subprocess.DEVNULL,
    stdout=open(cf_log, "w"),
    stderr=subprocess.STDOUT,
    start_new_session=True,
)

public_url = None
for _ in range(30):
    if cf_log.exists():
        text = cf_log.read_text(errors="ignore")
        m = re.search(r"https://[a-zA-Z0-9-]+\.trycloudflare\.com", text)
        if m:
            public_url = m.group(0)
            break
    time.sleep(1)

print("\n" + "=" * 60)
if public_url:
    print(f"🎉 Tela 中文工作台公网访问地址:\n\n   {public_url}\n")
else:
    print("未获取到 Cloudflare 链接，请查看 /tmp/cloudflared.log")
print("=" * 60)
