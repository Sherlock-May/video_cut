# AI 短剧全流程工作台（Huobao Drama + Colab Tela / MiniMax-H3）

本仓库整合了 **二开版火宝短剧（Huobao Drama）** 与 **Google Colab（L4 / G4）一键部署 Tela + MiniMax-H3 音画同步视频引擎**，支持在任意 Windows 机器上快速复现：

- **剧本 / 分镜拆解**：本地火宝短剧 + 免费文本模型（如 Google AI Studio `gemini-3.5-flash-lite`）
- **角色 / 分镜生图**：使用你自己的 Gemini / ChatGPT 客户端出图并上传（或配置生图 API）
- **音画同步生视频**：通过本地固定隧道 `http://127.0.0.1:8787` 直连 Colab L4 / G4 上的 **Tela + MiniMax-H3**（自动识别硬件切最高画质，换机子无需改任何配置）
- **后期合成**：火宝短剧内置 FFmpeg 一键拼接导出

---

## H3 单镜头模式

在分镜的「H3 · 当前镜头」中选择模式。留空种子时随机，固定种子方便比较同一素材。切换分镜后恢复默认，批量生成沿用原来的自动模式。实验模式需要新版服务返回 `/api/models` 中的 `djModes`。

| 模式 | 用法 |
|---|---|
| 默认 | 有首帧时使用 FL2VA，并移除提示词中未提供的图片编号。多参考图使用 Ref2VA。两种模式分别匹配 Pika 权重 |
| pi2 / pi4 | π-H3 1.5 DWD 文生视频或单首帧，分别使用 2 步和 4 步 |
| spectral | 渐进推理，自动提供，无额外权重 |
| fast | FastH3 Omni 8 步，使用分镜参考图 |
| control | ControlNet Union 2.0，提供处理好的姿态、深度或边缘 MP4，最大 50 MB，同时使用分镜参考图 |
| tao | TaoMate 放大当前分镜本地 MP4，需参考图。先确认原片和分镜时长、画幅相符 |
| fp16 | 使用 FP16 视频 VAE 解码 |
| relayvsr-x2 / seedvr2-7b | 生成后在同一个任务中做两倍超分 |

在 Colab 运行脚本时用环境变量选择权重，默认 `pi2,pi4,image`。以下命令启用所有模块，需要额外的磁盘空间和下载时间。

```bash
DJ_MODULES=pi2,pi4,image,fast,control,tao,fp16,relayvsr-x2,seedvr2-7b python3 -u /content/colab_deploy_tela.py
```

脚本原地更新固定版本的 WebUI 服务端，复用已有模型、输出和任务记录。默认不新建公网链接，沿用 SSH 隧道。生成时只有明确选择的模式会生效。首次使用建议先试单个短镜头，尤其是 L4 上的超分和多人场景。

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
   - 自动挂载 `pika_h3_flex_ref2va_v1_bf16.safetensors` / `pika_h3_flex_fl2va_v1_bf16.safetensors`（强度 `0.9`）增强运动表现与镜头稳定度。
   - 默认极致画质参数：**720p（`1280×704` / `704×1280`）** + **`stepCache: "off"`** + **`crf: 15`** + 24fps `17k + 5` 帧数对齐 + 原生音画同步。
2. **AI 视觉导演一键跑全集（3 档位 + 同场连贯性升级）**（`tela-recommend.ts` / `tela-run.ts`）：
   - **3 个一键跑档位**：`480P · 极速`（`π-H3 2 步`）、`720P · 高质量`（原生 720P，自动启用 `Spectral` 常驻加速）、`480P+超分 · 约1080P`（480P 生成后同任务内 `RelayVSR 2×` 超分至约 `1664×960`）。
   - **同场空间站位锁 & 全员座位表（180° 轴线规则）**：进入新场景前自动聚合该场所有连续分镜涉及的全员角色名单（`sceneCast`）与左右站位（`blocking`），禁止同场从空底图 `draw` 重画，也禁止单/双人镜时把新开口角色顶替进他人座位；强制严禁模型私加原图没有的领带/墨镜/手机或提前画出后段道具。
   - **默认 `FL2VA` 硬锁首帧 + 防缺人安全门**：单镜头（4~6 秒）及首帧正面已画清场景默认走 `FL2VA` 硬锁第 0 帧；若检测到老分镜后半段切去拍首帧未出现的人物（`hasOffFrameCharacterCut`），代码自动强制升为 `Ref2VA` 附带全员原图，彻底杜绝换脸换装。
   - **视频提示词自动净化（`sanitizeTelaVideoPrompt`）**：自动剥离 `Korean`/`Japanese` 等国别触发词防止无台词镜头飙韩语；将「音效：滴滴滴」类中文拟声词转为客观声学描述防止人声念出；规范内心独白为闭口画外音；全局前置「禁自烧字幕条/铭牌 + 纯普通话环境 + 禁随机 BGM（`no background music`）」硬约束。
3. **跨集资产一致性保护**（`scenes.ts` / `extract-tools.ts` / `tela-run.ts`）：
   - **同地点不同时段场景自动垫图**：生成同 `location` 新时段场景图（如上午→下午/夜景）时，自动以本剧最早已出图主场景作为参考底图，锁定建筑、招牌与陈设，仅重绘时段光影。
   - **已出图资产跨集锁定（`lockPrimary`）**：角色、场景、道具一旦出图，后续新集复用只建关联，不再覆盖原描述或清空提示词。
   - **防重复近义造型卡 + 跑前缺图拦截**：同角色核心服装近名造型卡自动复用不重复建卡；一键跑启动前校验本集所有已绑定角色/造型卡/场景/道具是否均已出图，缺图即刻提示拦截。
4. **4~6 秒单一连续镜头 + 拆解稳定性增强 + FFmpeg 无损直拼**（`storyboard_breaker.md` / `routes/episodes.ts` / `routes/agent.ts` / `agents/voice-reference-instructions.ts` / `ffmpeg-merge.ts`）：
   - 分镜拆解收敛为 **4~6 秒单一连续机位（严禁单镜内硬切）** 并加入 180° 轴线约束。
   - **重拆前自动清空旧分镜**：新增 `DELETE /api/v1/episodes/:episode_id/storyboards`（若该集正在自动生成视频则拒绝误删），点击重新拆解前自动清空旧分镜，避免新旧镜头混杂。
   - **无音色项目禁写 `#角色名` + 工具自愈恢复**：项目未上传任何角色音色时，自动省略 `#音色` 示例并禁止模型输出无效 `#` 标签；Agent 流式调用遇到单次 `tool-error` 后若自愈重试成功，自动清除临时错误不再误报整轮失败。
   - 同规格 H3 分镜导出直接走 `-c copy` 无损直拼，需重编码时保留 24fps 并采用 `crf 17`。
5. **本地直连放行 & 固定隧道地址**：火宝视频服务地址永久固定为 `http://127.0.0.1:8787`，每次重开 Colab L4/G4 只需重跑隧道脚本即可无感切换。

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

## 硬件档位、L4 实测基准与实战经验总结

| 显卡 | 自动加载底模 | 文本编码器 | 显存预算 | 单镜建议时长 |
| :--- | :--- | :--- | :--- | :--- |
| **Colab L4 (24GB)** | `Ref2VA INT8` + `FL2VA INT8` + `Pika LoRA` | `Qwen3-VL 32B INT4` | `24gb` | **5~8 秒（1~2 子镜头）** |
| **Colab G4 (96GB)** | `MiniMax-H3 NVFP4` + `FL2VA INT8` + `Pika LoRA` | `Qwen3-VL 32B INT8` | `auto` | **5~12 秒**（可进一步跑 SeedVR2 超分） |

### Colab L4 实测基准（同一素材 / 同种子 / 16:9）

| 配置 | 帧数 / 时长 | 补丁前（冷 CLI） | 常驻热态耗时 | 实际分辨率 | 结论 |
| :--- | :--- |---:|---:| :--- | :--- |
| `480P 默认` | 124 帧 / 5s | — | **71.0s** | `832×480` | 草稿级 |
| `720P 默认` | 124 帧 / 5s | — | **200.0s** | `1280×704` | 原生基准 |
| **`720P + Spectral`** | 124 帧 / 5s | 242.0s | **152.6s（提速 24%）** | `1280×704` | **主力推荐：五官/文字清晰无伪影，比默认省 47s** |
| `480P + RelayVSR 2×` | 124 帧 / 5s | 170.0s | **150.6s** | `1664×960` | 输出近 1080P，但超分本身耗 ~80s，适合追高像素 |
| `720P + Spectral`（整集实跑） | 141~192 帧 / 6~8s | — | **171s ~ 240s（3~4 分钟/镜）** | `1280×704` | 相比旧 12s 长镜（605~642s）体感快 3 倍，21 镜零失败 |

### 关键踩坑与调优经验
1. **常驻引擎补丁必须保留**：原版 WebUI 在启用 `--spectral speed` 或 `RelayVSR` 超分时会绕开 `tela serve` 走单次 CLI，导致每镜额外冷加载 ~80 秒；`colab_deploy_tela.py` 已修补 `serve.ts` 将两者纳入常驻指纹。
2. **避免 6 步 Pika 开 `stepCache` / `W4A8 INT4`**：默认 Pika 本身是 6 步 LCM 蒸馏，`stepCache` 容易糊画面；24GB 卡上 `W4A8` 实测反慢，保持 `INT8 + Qwen3-VL INT4 + stepCache=off`。
3. **短分镜非线性提速 + 更稳**：帧数降一半，L4 耗时降 2/3，且后半段极少崩坏。
4. **连贯性三板斧**：`同场强制 fusion/tail 禁 draw` + `显式 180° 轴线 blocking 跨镜透传` + `默认 FL2VA 硬锁第 0 帧`，整集 21 镜 5 大场景（含茶餐厅连续 8 镜、海边连续 5 镜）实测零越轴换位。
5. **停机验零**：用完务必停止本地隧道并执行 `colab stop -s tela-gpu`，随后运行 `colab usage` 确认 `Usage rate: 0.00/hr`、`Active assignments: 0`。
6. **单 SSH 限制**：Colab 同一实例仅允许 1 条 SSH；若 `start_tela_tunnel.sh` 正在运行，需要执行其他 `colab ssh` 命令时先停隧道，或结束后重新拉起隧道。
