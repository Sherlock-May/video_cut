# 一键在 Colab L4/G4 上部署 ComfyUI + los-tela-nodes + 常用配套节点，并生成公网链接
import os
import re
import shutil
import subprocess
import time
import urllib.request
from pathlib import Path


def run(cmd, cwd=None):
    print(f"\n>>> {cmd}")
    subprocess.run(cmd, shell=True, check=True, cwd=cwd)


comfy_dir = Path("/content/ComfyUI")
if not comfy_dir.exists():
    run(f"git clone --depth 1 https://github.com/comfyanonymous/ComfyUI.git {comfy_dir}")
    run("pip install -q -r requirements.txt", cwd=str(comfy_dir))

custom_nodes = comfy_dir / "custom_nodes"
custom_nodes.mkdir(parents=True, exist_ok=True)

# 1. 挂载 los-tela-nodes（直接对接本机 3001 端口的 Los-TELA-WebUI）
tela_nodes_src = Path("/content/tela-webui/los-tela-nodes")
tela_nodes_dst = custom_nodes / "los-tela-nodes"
if tela_nodes_src.exists() and not tela_nodes_dst.exists():
    os.symlink(tela_nodes_src, tela_nodes_dst)
    print(f"[已挂载] {tela_nodes_dst} -> {tela_nodes_src}")

# 2. 安装常用轻量配套节点（视频合成 VHS、rgthree、KJNodes、Manager）
repos = [
    ("ComfyUI-VideoHelperSuite", "https://github.com/Kosinkadink/ComfyUI-VideoHelperSuite.git"),
    ("rgthree-comfy", "https://github.com/rgthree/rgthree-comfy.git"),
    ("ComfyUI-KJNodes", "https://github.com/kijai/ComfyUI-KJNodes.git"),
    ("ComfyUI-Manager", "https://github.com/ltdrdata/ComfyUI-Manager.git"),
]
for name, url in repos:
    dst = custom_nodes / name
    if not dst.exists():
        run(f"git clone --depth 1 {url} {dst}")
        req = dst / "requirements.txt"
        if req.exists():
            run(f"pip install -q -r {req} || true")

# 3. 放入一条龙工作流 JSON（如果已上传到 /content/MiniMaxH3-Tela.json）
wf_dir = comfy_dir / "user" / "default" / "workflows"
wf_dir.mkdir(parents=True, exist_ok=True)
wf_src = Path("/content/MiniMaxH3-Tela.json")
if wf_src.exists():
    shutil.copy2(wf_src, wf_dir / "MiniMaxH3-Tela.json")
    print(f"[已预置工作流] {wf_dir / 'MiniMaxH3-Tela.json'}")

# 4. 启动 ComfyUI (端口 8188)
run("pkill -f '[m]ain.py --listen 127.0.0.1 --port 8188' || true")
comfy_log = Path("/tmp/comfyui.log")
env = os.environ.copy()
env["TELA_WEBUI_URL"] = "http://127.0.0.1:3001"
subprocess.Popen(
    ["python3", "main.py", "--listen", "127.0.0.1", "--port", "8188", "--enable-cors-header", "*"],
    cwd=str(comfy_dir),
    env=env,
    stdin=subprocess.DEVNULL,
    stdout=open(comfy_log, "w"),
    stderr=subprocess.STDOUT,
    start_new_session=True,
)

for _ in range(90):
    try:
        res = urllib.request.urlopen("http://127.0.0.1:8188/object_info/TelaWebUIRender", timeout=2).read().decode()
        if "TelaWebUIRender" in res:
            print("\n[ComfyUI 已就绪，los-tela-nodes 节点加载成功！]")
            break
    except Exception:
        time.sleep(2)
else:
    print(comfy_log.read_text(errors="ignore")[-2000:])
    raise RuntimeError("ComfyUI 启动超时，请查看 /tmp/comfyui.log")

# 5. 启动独立的 Cloudflare Tunnel 指向 8188（不影响 3001 端口的 Tela 隧道）
run("pkill -f '[c]loudflared tunnel --url http://127.0.0.1:8188' || true")
cf_log = Path("/tmp/cloudflared_comfyui.log")
subprocess.Popen(
    ["cloudflared", "tunnel", "--url", "http://127.0.0.1:8188", "--no-autoupdate"],
    stdin=subprocess.DEVNULL,
    stdout=open(cf_log, "w"),
    stderr=subprocess.STDOUT,
    start_new_session=True,
)

public_url = None
for _ in range(30):
    if cf_log.exists():
        m = re.search(r"https://[a-zA-Z0-9-]+\.trycloudflare\.com", cf_log.read_text(errors="ignore"))
        if m:
            public_url = m.group(0)
            break
    time.sleep(1)

print("\n" + "=" * 60)
if public_url:
    print(f"🎉 ComfyUI 公网访问地址:\n\n   {public_url}\n")
else:
    print("未获取到 ComfyUI Cloudflare 链接，请查看 /tmp/cloudflared_comfyui.log")
print("=" * 60)
