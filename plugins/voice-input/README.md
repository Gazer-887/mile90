# 语音输入插件

本地语音转写：说话自动按停顿分段，每段自带标点。

## 职责边界

**插件做安装通道与能力接口，不做模型本体。** 引擎依赖（sherpa-onnx-node）随插件安装，
模型（约 230MB）由用户在设置里点「安装」按流程下载，**不随安装包分发、不进仓库**。

## 技术选型（已实测验证）

| 环节 | 选型 | 为什么 |
| --- | --- | --- |
| 分段 | Silero VAD | 按语音起止切分，天然得到分段与时间戳 |
| 识别 | SenseVoice **2024-07-17** int8 | **自带标点**（`useInverseTextNormalization: 1`） |
| 引擎 | sherpa-onnx-node 1.13.8 | 纯 Node 原生绑定，无需 Python |

⚠️ **不要换成 SenseVoice 2025-09-09**：官方明确该版本不支持标点。
⚠️ VAD 必须按 `windowSize` 分块喂入；一次性灌整段只会切出末尾一段（已实测）。

## 安装

在「设置 → 插件」启用本插件，然后打开语音面板点「安装语音引擎与模型」。
所有资产按 SHA-256 校验，下载写 `.part`，校验通过才原子落地。

## 资产清单

见 `assets.mjs`（URL、精确字节数、SHA-256 均为 2026-11-17 实测核对）。

## 本地验证

```bash
cd plugins/voice-input && npm install
# 下载模型（约 230MB，17 秒）
node -e "import('./installer.mjs').then(async m=>{const os=require('node:os'),p=require('node:path');const i=new m.VoiceInstaller({voiceDir:p.join(os.tmpdir(),'jsll-voice-test')});i.start();for(let k=0;k<300;k++){await new Promise(r=>setTimeout(r,1000));const s=i.getStatus();if(!s.active){console.log(JSON.stringify(s));break}}})"
```
