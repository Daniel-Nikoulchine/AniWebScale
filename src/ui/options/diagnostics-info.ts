import type { Anime4KWebExtSettings } from '../../types';
import type { VideoDiagnostics } from '../../shared/video-diagnostics';
import type { NativeHostKind } from './diagnostics';

export interface DiagnosticsSnapshot {
  version: string;
  platform: string;
  userAgent: string;
  webgpu: 'available' | 'unavailable';
  native: 'available' | 'unavailable' | 'windows-only';
  theme: string;
  settings?: Anime4KWebExtSettings;
  nativeKind?: NativeHostKind;
  site?: string | null;
  videos?: VideoDiagnostics[];
}

export function buildDiagnosticsText(info: DiagnosticsSnapshot): string {
  const lines = [
    `AniWebScale ${info.version}`,
    `Platform: ${info.platform}`,
    `User agent: ${info.userAgent}`,
    `WebGPU: ${info.webgpu}`,
    `Native renderer: ${info.native}`,
    `Theme: ${info.theme}`,
  ];
  if (info.nativeKind) lines.push(`Native host type: ${info.nativeKind}`);
  if (info.settings) {
    lines.push(`Configured mode: ${info.settings.mode}`, `Quality: ${info.settings.quality}`,
      `Requested backend: ${info.settings.backend}`, `Frame generation: ${info.settings.frameGenerationEnabled}`);
  }
  if (info.site) lines.push(`Website: ${info.site}`);
  if (info.videos) {
    if (info.videos.length === 0) lines.push('Video runtime: no reachable managed video');
    for (const [index, video] of info.videos.entries()) {
      lines.push(`Video ${index + 1}: ${video.presentation}`,
        `  Inference: ${video.inference}`,
        `  Mode: ${video.mode ?? 'unknown'} / ${video.quality ?? 'unknown'}`,
        `  Source: ${video.source.width}x${video.source.height}`,
        `  Output: ${video.output ? `${video.output.width}x${video.output.height}` : 'unavailable'}`,
        `  Effective Real-ESRGAN cap: ${video.effectiveCap ?? 'not active'}`,
        `  FPS: ${video.fps ?? 'not sampled'}`,
        `  Last error: ${video.lastError ?? 'none'}`);
    }
  }
  return lines.join('\n');
}
