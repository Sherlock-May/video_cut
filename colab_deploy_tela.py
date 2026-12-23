# 一键在 Google Colab (L4 / G4) 部署 Los-TELA-WebUI + MiniMax-H3
# 直接复制整段代码到 Colab 单元格点击运行即可，L4 自动用 INT4，G4 自动用 NVFP4。

import json
import os
import re
import shutil
import subprocess
import time
import urllib.request
from pathlib import Path


def run(cmd, cwd=None, env=None):
    print(f"\n>>> {cmd}")
    merged_env = os.environ.copy()
    if env:
        merged_env.update(env)
    subprocess.run(cmd, shell=True, check=True, cwd=cwd, env=merged_env)


# 1. 检测显卡型号，自动按硬件压榨到各自最高画质（G4 96GB 用 NVFP4 + Qwen3-VL INT8，L4 24GB 用 Ref2VA/FL2VA INT8 + Qwen3-VL INT4）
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

# 4. 安装 sfumato-ai/tela 官方 Linux 引擎
if not Path("/root/.local/bin/tela").exists() and shutil.which("tela") is None:
    run("curl -fsSL https://raw.githubusercontent.com/sfumato-ai/tela/main/install.sh | sh")
tela_bin = shutil.which("tela") or "/root/.local/bin/tela"
assert Path(tela_bin).exists(), f"未找到 tela 二进制: {tela_bin}"
run(f"{tela_bin} --version")

# 5. 拉取并构建 Los-TELA-WebUI
webui_dir = Path("/content/tela-webui")
if not webui_dir.exists():
    run(f"git clone --depth 1 https://github.com/los1749011771-arch/Los-TELA-WebUI.git {webui_dir}")
if not (webui_dir / "server/dist/src/index.js").exists():
    run("npm ci --ignore-scripts && npm run build", cwd=str(webui_dir / "server"))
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
os.environ["HF_HUB_ENABLE_HF_TRANSFER"] = "1"
from huggingface_hub import hf_hub_download

for repo_id, filename, target_dir in downloads:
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
    raise RuntimeError("Tela WebUI 启动超时，请查看 /content/tela-webui/data/webui.log")

# 9. 启动 Cloudflare Tunnel 生成公网访问链接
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
