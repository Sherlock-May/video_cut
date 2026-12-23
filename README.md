# AI 短剧全流程工作台（Huobao Drama + Colab Tela / MiniMax-H3）

本仓库整合了 **二开版火宝短剧（Huobao Drama）** 与 **Google Colab（L4 / G4）一键部署 Tela + MiniMax-H3 音画同步视频引擎**，支持在任意 Windows 机器上快速复现：

- **剧本 / 分镜拆解**：本地火宝短剧 + 免费文本模型（如 Google AI Studio `gemini-3.5-flash-lite`）
- **角色 / 分镜生图**：使用你自己的 Gemini / ChatGPT 客户端出图并上传（或配置生图 API）
- **音画同步生视频**：通过本地固定隧道 `http://127.0.0.1:8787` 直连 Colab L4 / G4 上的 **Tela + MiniMax-H3**（自动识别硬件切最高画质，换机子无需改任何配置）
- **后期合成**：火宝短剧内置 FFmpeg 一键拼接导出

---

## 目录结构

```text
.
├── README.md                              # 本说明文档
├── colab_deploy_tela.py                   # Colab 一键部署脚本（自动识别 L4/G4 拉取最优模型与 LoRA）
├── start_tela_tunnel.sh                   # WSL -> Colab 本地 8787 固定转发守护脚本（带心跳与断线重连）
├── colab_deploy_comfyui.py                # 备用：Colab 部署 ComfyUI 脚本
├── .agents/skills/colab-tela-deploy/      # Agent Skill 规范与接管会话脚本
│   ├── SKILL.md
│   └── scripts/attach_colab_session.py
└── huobao-drama/                          # 二开版火宝短剧（已集成 Tela 视频适配器）
    ├── backend/src/services/adapters/tela-video.ts
    └── backend/tests/tela-video-adapter.test.ts
```

---

## 核心二开特性（相比原版 Huobao Drama）

1. **新增 `tela` 视频适配器**（`huobao-drama/backend/src/services/adapters/tela-video.ts`）：
   - 自动根据分镜素材切换 `T2VA` / `FL2VA`（首尾帧）/ `Ref2VA`（参考图），并自动将本地参考图上传到 Colab Tela `/api/uploads`。
   - 自动按 `GET /api/models` 优选最高精度底模：首尾帧优先 `FL2VA INT8`，其余优先 `NVFP4 (G4) > Ref2VA INT8 (L4)`。
   - 自动挂载 `pika_h3_flex_ref2va_v1_bf16.safetensors`（强度 `0.9`）增强运动表现与镜头稳定度。
   - 默认极致画质参数：**720p（`1280×704` / `704×1280`）** + **`stepCache: "off"`** + **`facefix: true`** + **`crf: 15`** + 24fps `17k + 5` 帧数对齐 + 原生音画同步。
2. **本地直连放行**：在 `aiConfigs.ts` 中放行 `provider === "tela"` 对 `127.0.0.1` / `localhost` 的健康检查探测（无需 API Key）。
3. **固定本地地址，换机子无感**：火宝内视频服务地址永久固定为 `http://127.0.0.1:8787`，每次重开 Colab L4 或 G4 只需重跑隧道脚本即可。

---

## 新机器从零部署指南（Windows + WSL）

### 1. 基础环境准备
- **Windows**：安装 Node.js 20+（推荐 24+）、Git、代理软件（默认 `127.0.0.1:7890`，开启 Allow LAN 以便 WSL 访问）。
- **WSL（Debian 或 Ubuntu）**：安装 `uv`、`google-colab-cli`、`keyrings.alt`、`openssh-client`、`curl`：
  ```bash
  # 在 WSL 内执行
  sudo apt-get update && sudo apt-get install -y openssh-client curl
  curl -LsSf https://astral.sh/uv/install.sh | sh
  uv tool install google-colab-cli --with keyrings.alt

  # 配置 PlaintextKeyring 持久化登录态
  mkdir -p ~/.config/python_keyring
  printf "[backend]\ndefault-keyring=keyrings.alt.file.PlaintextKeyring\n" > ~/.config/python_keyring/keyringrc.cfg

  # 生成 SSH 密钥
  ssh-keygen -t ed25519 -N "" -f ~/.ssh/id_ed25519

  # 配置自动走 Windows 宿主机 7890 代理
  cat << 'EOF' >> ~/.bashrc
  HOST_PROXY_IP=$(ip route show default | awk '{print $3}')
  export http_proxy="http://${HOST_PROXY_IP}:7890"
  export https_proxy="http://${HOST_PROXY_IP}:7890"
  export HTTP_PROXY="http://${HOST_PROXY_IP}:7890"
  export HTTPS_PROXY="http://${HOST_PROXY_IP}:7890"
  EOF
  source ~/.bashrc

  # 首次 OAuth 登录验证
  colab usage
  ```

### 2. 克隆本仓库并安装火宝短剧依赖
```powershell
git clone https://github.com/Sherlock-May/video_cut.git D:\dj
cd D:\dj\huobao-drama\backend
npm install --no-audit --no-fund

cd D:\dj\huobao-drama\frontend
npm install --no-audit --no-fund --registry=https://registry.npmmirror.com
```

---

## 日常使用流程（每次开新 Colab 机子）

### 第 1 步：在 Colab 连接 L4 或 G4 并一键部署 Tela
1. 在浏览器 Colab 切换运行时为 **L4** 或 **G4** 并点击连接（或直接用 `colab new --gpu L4`）。
2. 在 Windows PowerShell 中接管会话并后台部署：
   ```powershell
   # 1) 接管当前活跃 GPU 为本地会话 tela-gpu
   wsl -d Debian -- bash -lc "python3 /mnt/d/dj/.agents/skills/colab-tela-deploy/scripts/attach_colab_session.py"
   # 若需指定 uv 虚拟环境 python：
   # wsl -d Debian -- env HTTP_PROXY=http://<HOST_IP>:7890 HTTPS_PROXY=http://<HOST_IP>:7890 /home/<user>/.local/share/uv/tools/google-colab-cli/bin/python /mnt/d/dj/.agents/skills/colab-tela-deploy/scripts/attach_colab_session.py

   # 2) 上传并后台部署（L4 自动装 INT8 + Qwen3-VL INT4；G4 自动装 NVFP4 + Qwen3-VL INT8）
   wsl -d Debian -- bash -lc "colab upload -s tela-gpu /mnt/d/dj/colab_deploy_tela.py /content/colab_deploy_tela.py"
   wsl -d Debian -- bash -lc 'colab ssh -s tela-gpu -- "nohup python3 -u /content/colab_deploy_tela.py > /content/deploy.log 2>&1 < /dev/null &"'
   ```
3. 待 `/content/deploy.log` 出现 `Tela WebUI 已就绪` 后，启动本机 `8787` 守护隧道：
   ```powershell
   wsl -d Debian -- /mnt/d/dj/start_tela_tunnel.sh tela-gpu 8787
   ```
   验证本地打通：访问 `http://127.0.0.1:8787/api/health` 应返回 `"ok": true, "engineMode": "real"`。

### 第 2 步：启动本地火宝短剧
开两个 PowerShell 窗口分别启动后端与前端：

```powershell
# 窗口 1：后端（端口 5679，带本机代理供 Gemini 文本 API 使用，本地 Tela 直连）
cd D:\dj\huobao-drama\backend
$env:NODE_USE_ENV_PROXY='1'
$env:HTTP_PROXY='http://127.0.0.1:7890'
$env:HTTPS_PROXY='http://127.0.0.1:7890'
$env:NO_PROXY='127.0.0.1,localhost'
npm start
```

```powershell
# 窗口 2：前端（端口 3013）
cd D:\dj\huobao-drama\frontend
npm run dev
```

浏览器打开 **http://localhost:3013/** 即可开始制作！

### 第 3 步：首次进入设置页（`http://localhost:3013/settings`）
1. **视频服务**：新增 → 服务商选 `tela` → Base URL 填 `http://127.0.0.1:8787` → 模型 `MiniMax-H3-Tela` → 测试并保存。
   - **重要（批量生成防超时）**：务必在配置中将并发数 `max_concurrency` 设为 `1`（防止多镜同时排队触发 10 分钟轮询超时）。
2. **文本服务**：去 [Google AI Studio](https://aistudio.google.com/apikey) 领免费 Key → 服务商选 `gemini` → 模型新增 `gemini-3.5-flash-lite` 并置顶设为默认 → 测试并保存。
3. **图片服务**：若有生图 API Key 直接填入；若打算用 Gemini 客户端手动出图上传，随便保存一条 `gemini` 占位配置即可解锁“创建新集”。

---

## 硬件档位与避坑提示

| 显卡 | 自动加载底模 | 文本编码器 | 显存预算 | 单镜建议时长 |
| :--- | :--- | :--- | :--- | :--- |
| **Colab L4 (24GB)** | `Ref2VA INT8` + `FL2VA INT8` + `Pika LoRA` | `Qwen3-VL 32B INT4` | `24gb` | **5~10 秒**（超 12 秒易晃动或超时） |
| **Colab G4 (96GB)** | `MiniMax-H3 NVFP4` + `FL2VA INT8` + `Pika LoRA` | `Qwen3-VL 32B INT8` | `auto` | **5~15 秒**（可进一步在 Tela 独立页跑 SeedVR2 超分） |

- **停机省钱**：用完务必在 Colab 网页断开运行时或用 `colab rm` 停机，并用 `colab usage` 确认消耗速率归零。
- **单 SSH 限制**：Colab 同一实例仅允许 1 条 SSH；若 `start_tela_tunnel.sh` 正在运行，需要执行其他 `colab ssh` 命令时先暂停隧道，或结束后重新拉起隧道。
