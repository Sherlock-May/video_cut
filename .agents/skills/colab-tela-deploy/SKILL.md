---
name: colab-tela-deploy
description: >-
  Use this skill whenever the user asks to connect to Google Colab, check Colab
  sessions/usage, switch to L4 or G4 GPU, deploy Los-TELA-WebUI + sfumato-ai/tela
  + MiniMax-H3, generate videos via Tela API, expose a public Cloudflare URL,
  tunnel Colab Tela to localhost:8787 for huobao-drama, or stop/manage Colab
  runtimes from a Windows workspace.
---

# Colab + Tela WebUI + MiniMax-H3 + 火宝短剧全自动部署与运维指南

## 核心协作原则
- **由 Agent 全自动执行到底**：用户只负责下达指令（以及在 Google 后端 503 时于网页点一次“连接”）。绝不把需要手动复制粘贴的代码脚本甩给用户。
- **严防死循环与费用泄漏**：遇 CLI 503 立即停止重试，避免触发风控；任务结束或用户要求停机时立即停机并用 `colab usage` 确认消耗归零。

## 1. 环境约定（Windows + WSL Debian/Ubuntu）
- `google-colab-cli` 安装在 WSL（默认 `Debian` 或 `Ubuntu`，先 `wsl -l -v` 确认发行版名），路径 `/home/<user>/.local/bin/colab`，已配置 `keyrings.alt`（`PlaintextKeyring`）持久化登录态，并安装 `openssh-client` + `curl` + `~/.ssh/id_ed25519`。
- **宿主机代理必配**：WSL NAT 模式下调用 `colab` 必须走 Windows 宿主机代理（默认网关 `:7890`，动态获取 `ip route show default | awk '{print $3}'`），已在 `~/.bashrc` 与 `~/.profile` 持久化；非交互式 `wsl -d <DISTRO> --` 调用时需显式加 `env HTTP_PROXY=... HTTPS_PROXY=...`。
- PowerShell 5.1 下调用 WSL 时，避免在单行引号中嵌套复杂 bash/python 与 `&&`，复杂命令统一通过临时 `.sh` / `.py` 文件执行（注意用 `sed -i 's/\r$//'` 去除 CRLF）。

## 2. 接管浏览器开启的 Colab GPU 会话
当 `colab new --gpu L4/G4` 触发官方后端 `503` 时，请用户在网页端点击连接，随后立即自动接管：
1. 运行辅助脚本将活跃 GPU 注册为本地会话（默认命名 `tela-gpu`）：
   ```bash
   wsl -d Debian -- env HTTP_PROXY=http://<HOST_IP>:7890 HTTPS_PROXY=http://<HOST_IP>:7890 \
     /home/may/.local/share/uv/tools/google-colab-cli/bin/python \
     /mnt/d/dj/.agents/skills/colab-tela-deploy/scripts/attach_colab_session.py
   ```
2. 全程使用 `colab upload -s tela-gpu` 和 `colab ssh -s tela-gpu -- "..."` 操作云端机器（**不要**用易断连的 `colab exec`）。Colab 单实例仅允许 1 条活跃 SSH，若提示 HTTP 429 冲突，先停掉本地隧道或加 `--force` 清理残留连接。

## 3. 硬件与极致画质匹配规则
- `sfumato-ai/tela` 官方 Linux 预编译包支持 **L4 (`sm_89`)** 与 **G4 (`sm_120`)**，**不支持 A100 (`sm_80`)**。
- **L4 (`24GB`, `defaultVramBudget: "24gb"`)**：
  - 底模：`Comfy-Org/MiniMax-H3` → `diffusion_models/minimax_h3_ref2va_pruned_int8_convrot.safetensors`（Ref2VA）+ `diffusion_models/minimax_h3_fl2va_pruned_int8_convrot.safetensors`（FL2VA 首尾帧）
  - 文本编码器：`sfumato-ai/MiniMax-H3-INT4` → `text_encoders/qwen3vl_32b_minimax_h3_int4.safetensors`（禁选 `nvfp4`）
  - LoRA：`Comfy-Org/MiniMax-H3` → `loras/pika_h3_flex_ref2va_v1_bf16.safetensors`
- **G4 (`96GB Blackwell`, `defaultVramBudget: "auto"`)**：
  - 底模：`sfumato-ai/MiniMax-H3-NVFP4` → `dit/minimax-h3-ref2va-nvfp4.safetensors` + `diffusion_models/minimax_h3_fl2va_pruned_int8_convrot.safetensors`
  - 文本编码器拉满：`Comfy-Org/MiniMax-H3` → `text_encoders/qwen3vl_32b_minimax_h3_int8_convrot.safetensors`
  - LoRA：`Comfy-Org/MiniMax-H3` → `loras/pika_h3_flex_ref2va_v1_bf16.safetensors`
- **通用 VAE**：`Comfy-Org/MiniMax-H3` → `vae/minimax_h3_video_vae_int8_convrot.safetensors`、`vae/minimax_h3_audio_vae_fp32.safetensors`

## 4. 一键部署、固定隧道与必避红线
1. 上传并后台执行根目录 `colab_deploy_tela.py`（用 `nohup python3 -u /content/colab_deploy_tela.py > /content/deploy.log 2>&1 < /dev/null &` 后台运行并用 `schedule` 定时检查，切勿用 `sleep` 轮询）。
2. 部署就绪后，启动本机固定端口转发守护脚本 `start_tela_tunnel.sh`（自动将云端 `3001` 映射到本机固定地址 `http://127.0.0.1:8787`，内置 20s 心跳保活与断线自动 `--force` 重连）：
   ```powershell
   wsl -d Debian -- /mnt/d/dj/start_tela_tunnel.sh tela-gpu 8787
   ```
3. 脚本必须始终满足以下 4 条红线：
   - **构建服务端**：`server/` 必须用 `npm ci --ignore-scripts && npm run build`（跳过 `onnxruntime-node` 的 Windows 安装钩子）。
   - **模型链接**：放入 `/content/tela-models/...` 白名单目录时必须用**硬链接 `os.link`**（失败回退 `shutil.copy2`），**严禁软链接**（`scanner.ts` 的 `lstat().isFile()` 会忽略 symlink）。
   - **公网放行**：修补 `server/dist/src/index.js` 的 `localOrigin()`，允许 `url.hostname.endsWith('.trycloudflare.com')`。
   - **常驻引擎补丁**：`colab_deploy_tela.py` 的 `extend_webui()` 已修补锁定版 WebUI（`d7843e0c...`）的 `serve.ts`，使 `djMode === 'spectral'`（`--spectral speed`）和 `relayvsr-x2` 超分走常驻 `tela serve`（消除 ~80 秒/镜冷加载；L4 5 秒 720P 热态从 200s 降至 152.6s，6~8 秒热态约 171~240s）。
   - **全模块部署命令**：按需传入 `DJ_MODULES=pi2,pi4,image,fast,control,tao,fp16,relayvsr-x2,seedvr2-7b`（`spectral` 自动内置）；重部署时若存在 running/queued 任务脚本会主动拒绝重启保护队列。
   - **常驻进程**：启动 `node` 与 `cloudflared` 时必须 `start_new_session=True` 且 `stdin=subprocess.DEVNULL`；清理旧进程用 `pkill -f '[s]erver/dist/src/index.js'`。

## 5. 与本地火宝短剧（huobao-drama）联动
- 本仓库 `huobao-drama/` 已二开集成 `tela` 视频适配器（`backend/src/services/adapters/tela-video.ts`）与 AI 视觉导演一键跑（`tela-recommend.ts` / `tela-run.ts`）：
  - 视频服务地址固定为 `http://127.0.0.1:8787`，`max_concurrency` 务必设为 **`1`**。
  - 自动上传分镜参考图/首尾帧至 Tela `/api/uploads`，自动优选 `NVFP4 > INT8` 底模并挂载对应 `pika_h3_flex` LoRA，默认输出 **720p + `stepCache: "off"` + `crf: 15`**；`720P · 高质量` 一键跑在云端有 `spectral` 时自动升级为 `spectral` 常驻加速。
  - 一键跑内置 **同场空间站位锁（`blocking` + 同场禁空底图 `draw`）**、**默认 `FL2VA` 硬锁首帧**、**跑前缺图拦截**；场景跨时段自动垫同地点主图，已出图角色/场景/道具跨集锁定（`lockPrimary`）。
  - 停机时务必先停本地隧道再执行 `colab stop -s tela-gpu`，并用 `colab usage` 核验 `Usage rate: 0.00/hr`、`Active assignments: 0`。
- 启动 `huobao-drama` 后端时，如需直连 Google AI Studio（免费文本模型 `gemini-3.5-flash-lite`），需设置：
  `NODE_USE_ENV_PROXY=1 HTTP_PROXY=http://127.0.0.1:7890 HTTPS_PROXY=http://127.0.0.1:7890 NO_PROXY=127.0.0.1,localhost`。
- 若只用 Gemini 客户端手动出图、未买生图 API Key，需在数据库保留一条启用的 `image` 占位配置，否则创建新集会被前置校验拦截。

## 6. 交付前强制验证
- 从本机实测 `GET http://127.0.0.1:8787/api/health`（`ok: true`, `engineMode: "real"`, `telaAvailable: true`）和 `GET http://127.0.0.1:8787/api/models`（核心底模、文本编码器、VAE、LoRA 均已识别）。
- 实测 `POST http://127.0.0.1:5679/api/v1/ai-configs/test`（`provider: "tela"`, `base_url: "http://127.0.0.1:8787"`）返回 `200 OK`。
