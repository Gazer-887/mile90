import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

interface VoicePlugin {
  activate(context: { dataDir: string }): Promise<void>;
  deactivate(): void;
  status(): { installed: boolean; engineId: string | null; message: string };
  transcribePcm(input: { samples: Float32Array; sampleRate: number; language: string }): Promise<{ text: string }>;
}

export interface VoiceCapture {
  capture(finish: AbortSignal, cancel: AbortSignal): Promise<Float32Array>;
}

export class VoiceBridge {
  private loaded: Promise<VoicePlugin | null> | undefined;

  constructor(
    private readonly baseDataDir: string,
    private readonly captureSource?: VoiceCapture,
    private readonly repositoryRoot = fileURLToPath(new URL('../../../', import.meta.url)),
    private readonly english = false,
  ) {}

  private async load(): Promise<VoicePlugin | null> {
    const segments = ['plugins', 'voice-input', 'index.mjs'];
    const entry = [path.join(this.baseDataDir, ...segments), path.join(this.repositoryRoot, ...segments)]
      .find((candidate) => existsSync(candidate));
    if (!entry) return null;
    const plugin = await import(pathToFileURL(entry).href) as VoicePlugin;
    await plugin.activate({ dataDir: path.join(this.baseDataDir, 'plugin-data', 'voice-input') });
    return plugin;
  }

  async status(): Promise<{ ready: boolean; canCapture: boolean; message: string }> {
    const canCapture = this.captureSource !== undefined;
    try {
      const plugin = await (this.loaded ??= this.load());
      if (!plugin) return {
        ready: false, canCapture,
        message: this.english ? 'Install the voice input extension in the desktop app.' : '请在桌面端安装语音输入插件。',
      };
      const status = plugin.status();
      const message = this.english
        ? status.installed ? 'Offline speech recognition is ready.'
          : status.engineId ? 'The speech model is not installed.' : 'The speech engine is not installed.'
        : status.message;
      return { ready: status.installed, canCapture, message };
    } catch (error) {
      this.loaded = undefined;
      const description = error instanceof Error ? error.message : String(error);
      return {
        ready: false, canCapture,
        message: (this.english ? 'Voice input unavailable: ' : '语音输入不可用：') + description,
      };
    }
  }

  async transcribePcm(samples: Float32Array, language = this.english ? 'en' : 'zh'): Promise<string> {
    const status = await this.status();
    if (!status.ready) throw new Error(status.message);
    const plugin = await this.loaded;
    const result = await plugin!.transcribePcm({ samples, sampleRate: 16_000, language });
    return result.text;
  }

  async record(finish: AbortSignal, cancel: AbortSignal): Promise<string> {
    const status = await this.status();
    if (!status.ready) throw new Error(status.message);
    if (!this.captureSource) {
      throw new Error(this.english
        ? 'This terminal has no microphone capture. Use voice input in the desktop app.'
        : '此终端无法采集麦克风，请在桌面端使用语音输入。');
    }
    cancel.throwIfAborted();
    const samples = await this.captureSource.capture(finish, cancel);
    cancel.throwIfAborted();
    return this.transcribePcm(samples);
  }

  async dispose(): Promise<void> {
    const plugin = await this.loaded?.catch(() => null);
    plugin?.deactivate();
  }
}
