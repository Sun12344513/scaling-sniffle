import { STORAGE_PREFIXES } from '../../backend/config/env.ts';
import { getStorageBucket, tryGetEnv } from '../../backend/runtime/context.ts';
import { getCapabilitySnapshot } from '../../backend/services/capabilityService.ts';
import { detectHardware } from '../../backend/services/hardwareService.ts';
import { enqueueBackgroundJob, type JobRecord } from '../../backend/services/jobService.ts';
import { loadModelConfigFile } from '../../backend/services/modelManager.ts';

export interface VideoGenRequest {
  prompt: string;
  durationSeconds?: number;
  sourceImageFileId?: string;
}

export interface VideoCapabilityReport {
  available: boolean;
  status: string;
  reason: string;
  endpointUrl: string | null;
  installedModelFiles: string[];
  gpuDetected: boolean;
  vramMb: number | null;
}

async function probeJsonOk(url: string): Promise<boolean> {
  if (!url) return false;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 900);
  try {
    const res = await fetch(url, { signal: controller.signal });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function scanD1VideoWeights(): Promise<string[]> {
  const env = tryGetEnv();
  if (!env?.DB) return [];
  try {
    const bucket = getStorageBucket(env.DB);
    const listed = await bucket.list({ prefix: STORAGE_PREFIXES.models, limit: 100 });
    return listed.objects
      .map((obj) => obj.key.slice(STORAGE_PREFIXES.models.length))
      .filter((name) => /\.(safetensors|bin|pt)$/i.test(name) && /wan|svd|animate|cogvideo|ltx/i.test(name));
  } catch {
    return [];
  }
}

export async function getVideoGenerationCapabilities(): Promise<VideoCapabilityReport> {
  const [snapshot, hw, installedModelFiles] = await Promise.all([
    getCapabilitySnapshot(),
    detectHardware(),
    scanD1VideoWeights(),
  ]);
  const cap = snapshot.capabilities.find((c) => c.id === 'video_generation');
  const cfg = loadModelConfigFile() as { videoEndpoint?: string };
  const wanUrl = (cfg.videoEndpoint || '').trim();
  const alive = wanUrl ? await probeJsonOk(`${wanUrl.replace(/\/$/, '')}/health`) : false;

  if (alive && cap?.status === 'available' && hw.gpu.available) {
    return {
      available: true,
      status: 'available',
      reason: `Video worker active at ${wanUrl}.`,
      endpointUrl: wanUrl,
      installedModelFiles,
      gpuDetected: hw.gpu.available,
      vramMb: hw.gpu.vramMb,
    };
  }

  return {
    available: false,
    status: cap?.status || 'hardware_insufficient',
    reason:
      cap?.reason ||
      (!hw.gpu.available
        ? 'Hardware GPU with sufficient VRAM (>= 12 GB) is not detected in this runtime for video generation.'
        : 'No compatible video generation model or worker endpoint is configured.'),
    endpointUrl: null,
    installedModelFiles,
    gpuDetected: hw.gpu.available,
    vramMb: hw.gpu.vramMb,
  };
}

export async function generateVideoLocally(_req: VideoGenRequest): Promise<never> {
  const report = await getVideoGenerationCapabilities();
  throw new Error(`VIDEO_GENERATION_UNAVAILABLE (${report.status}): ${report.reason}`);
}

export async function enqueueVideoGenerationJob(userId: string, req: VideoGenRequest): Promise<JobRecord> {
  return enqueueBackgroundJob(
    userId,
    'video_generation',
    { prompt: req.prompt, durationSeconds: req.durationSeconds || 4 },
    async () => {
      return generateVideoLocally(req);
    }
  );
}
