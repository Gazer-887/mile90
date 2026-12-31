# Voice Input Plugin — Third-Party Native & Model Notices

This directory accompanies the optional `voice-input` plugin (`plugins/voice-input`) and documents both bundled native binaries and user-triggered runtime model downloads.

## 1. Bundled Native Components (Distributed with Plugin Package)

| Component | Version | Upstream | License | Accompanying Notice |
| --- | --- | --- | --- | --- |
| `sherpa-onnx-node` / `sherpa-onnx-win-x64` (`sherpa-onnx.node`, `sherpa-onnx-c-api.dll`, `sherpa-onnx-cxx-api.dll`) | `1.13.8` | <https://github.com/k2-fsa/sherpa-onnx> | Apache-2.0 | `sherpa-onnx-LICENSE.txt` |
| Microsoft ONNX Runtime (`onnxruntime.dll`, `onnxruntime_providers_shared.dll`, bundled inside `sherpa-onnx-win-x64`) | `1.28.2` | <https://github.com/microsoft/onnxruntime> (precompiled via `csukuangfj/onnxruntime-libs` v1.28.2) | MIT (`Copyright (c) Microsoft Corporation`) | `onnxruntime-LICENSE.txt`, `onnxruntime-ThirdPartyNotices.txt` |

## 2. Optional User-Triggered Model Downloads (NOT Bundled in Repository or Installer)

Model weights and token files are **not** stored in this repository or shipped in desktop installers. They are downloaded directly to the user's local data directory only when the user explicitly triggers model installation in the Voice Input panel:

| Asset | Upstream | License & Attribution Obligation |
| --- | --- | --- |
| `SenseVoiceSmall` (`2024-07-17` int8 ONNX weights & `tokens.txt`) | Model project: <https://github.com/FunAudioLLM/SenseVoice>; ONNX files downloaded from <https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17> (mirror `https://hf-mirror.com`, SHA-256 pinned in `plugins/voice-input/assets.mjs`) | FunASR Model Open Source License v1.1 (commercial use permitted; retain attribution: *SenseVoiceSmall by FunAudioLLM / FunASR*); upstream code MIT |
| `Silero VAD` (`silero_vad.onnx`) | Model project: <https://github.com/snakers4/silero-vad>; ONNX file downloaded from <https://huggingface.co/csukuangfj/vad> (mirror `https://hf-mirror.com`, SHA-256 pinned in `plugins/voice-input/assets.mjs`) | MIT (`Copyright (c) 2020-present Silero Team`) |

`SenseVoiceSmall` and `Silero VAD` are downloaded directly by the user's desktop app only after an explicit click in the Voice panel; they are never bundled in this repository or the installer. The `cua-driver-rs` zip is filtered on install to exclude `perception`, `omniparser` and `agpl` entries (`src/main/cua-driver-manager.ts`).
