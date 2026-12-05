import { STORAGE_PREFIXES } from '../../backend/config/env.ts';
import { dbRun } from '../../backend/database/db.ts';
import { getStorageBucket, tryGetEnv } from '../../backend/runtime/context.ts';
import { getCapabilitySnapshot } from '../../backend/services/capabilityService.ts';
import { detectHardware } from '../../backend/services/hardwareService.ts';
import { enqueueBackgroundJob, type JobRecord } from '../../backend/services/jobService.ts';
import { loadModelConfigFile } from '../../backend/services/modelManager.ts';

export interface ImageGenRequest {
  prompt: string;
  negativePrompt?: string;
  width?: number;
  height?: number;
  steps?: number;
  cfgScale?: number;
  count?: number;
}

export interface ImageCapabilityReport {
  available: boolean;
  status: string;
  reason: string;
  engineType: 'automatic1111' | 'comfyui' | 'none';
  endpointUrl: string | null;
  installedModelFiles: string[];
  gpuDetected: boolean;
  vramMb: number | null;
}

export interface GeneratedImageAsset {
  id: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  downloadUrl: string;
  createdAt: string;
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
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

async function scanD1DiffusionWeights(): Promise<string[]> {
  const env = tryGetEnv();
  if (!env?.DB) return [];
  try {
    const bucket = getStorageBucket(env.DB);
    const listed = await bucket.list({ prefix: STORAGE_PREFIXES.models, limit: 100 });
    return listed.objects
      .map((obj) => obj.key.slice(STORAGE_PREFIXES.models.length))
      .filter((name) => /\.(safetensors|ckpt)$/i.test(name) && /sd|flux|diffusion|xl|dreamshaper/i.test(name));
  } catch {
    return [];
  }
}

export async function getImageGenerationCapabilities(): Promise<ImageCapabilityReport> {
  const [snapshot, hw, installedModelFiles] = await Promise.all([
    getCapabilitySnapshot(),
    detectHardware(),
    scanD1DiffusionWeights(),
  ]);
  const cap = snapshot.capabilities.find((c) => c.id === 'image_generation');

  const cfg = loadModelConfigFile() as {
    imageEndpoint?: string;
    comfyuiEndpoint?: string;
  };
  const sdUrl = (cfg.imageEndpoint || '').trim();
  const comfyUrl = (cfg.comfyuiEndpoint || '').trim();

  const sdAlive = sdUrl ? await probeJsonOk(`${sdUrl.replace(/\/$/, '')}/sdapi/v1/sd-models`) : false;
  if (sdAlive && cap?.status === 'available') {
    return {
      available: true,
      status: 'available',
      reason: `Remote Automatic1111/Stable Diffusion WebUI connected at ${sdUrl}.`,
      engineType: 'automatic1111',
      endpointUrl: sdUrl,
      installedModelFiles,
      gpuDetected: hw.gpu.available,
      vramMb: hw.gpu.vramMb,
    };
  }

  const comfyAlive = comfyUrl ? await probeJsonOk(`${comfyUrl.replace(/\/$/, '')}/system_stats`) : false;
  if (comfyAlive && cap?.status === 'available') {
    return {
      available: true,
      status: 'available',
      reason: `Remote ComfyUI engine connected at ${comfyUrl}.`,
      engineType: 'comfyui',
      endpointUrl: comfyUrl,
      installedModelFiles,
      gpuDetected: hw.gpu.available,
      vramMb: hw.gpu.vramMb,
    };
  }

  return {
    available: false,
    status: cap?.status || 'model_not_installed',
    reason:
      cap?.reason ||
      'No compatible GPU accelerator or Stable Diffusion / FLUX model endpoint is available in this runtime.',
    engineType: 'none',
    endpointUrl: null,
    installedModelFiles,
    gpuDetected: hw.gpu.available,
    vramMb: hw.gpu.vramMb,
  };
}

export async function generateImageLocally(
  req: ImageGenRequest,
  userId?: string
): Promise<GeneratedImageAsset[]> {
  const report = await getImageGenerationCapabilities();
  if (!report.available || report.engineType !== 'automatic1111' || !report.endpointUrl) {
    throw new Error(`IMAGE_GENERATION_UNAVAILABLE (${report.status}): ${report.reason}`);
  }

  const prompt = String(req.prompt || '').trim();
  if (!prompt) {
    throw new Error('Image prompt is required.');
  }

  const res = await fetch(`${report.endpointUrl.replace(/\/$/, '')}/sdapi/v1/txt2img`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      prompt,
      negative_prompt: req.negativePrompt || '',
      width: Math.min(1024, Math.max(256, Number(req.width || 512))),
      height: Math.min(1024, Math.max(256, Number(req.height || 512))),
      steps: Math.min(50, Math.max(10, Number(req.steps || 20))),
      cfg_scale: Number(req.cfgScale || 7),
      batch_size: Math.min(4, Math.max(1, Number(req.count || 1))),
    }),
  });

  if (!res.ok) {
    throw new Error(`Image diffusion worker returned HTTP ${res.status}.`);
  }

  const data = (await res.json()) as { images?: string[] };
  if (!Array.isArray(data.images) || data.images.length === 0) {
    throw new Error('Image diffusion worker did not return any image bytes.');
  }

  const bucket = getStorageBucket();
  const created: GeneratedImageAsset[] = [];

  for (let i = 0; i < data.images.length; i++) {
    const rawB64 = data.images[i].replace(/^data:image\/\w+;base64,/, '');
    const bytes = base64ToBytes(rawB64);
    const id = crypto.randomUUID();
    const fileName = `moonpro-image-${i + 1}-${id.slice(0, 8)}.png`;
    const storageKey = `${STORAGE_PREFIXES.generatedImages}${id}_${fileName}`;

    await bucket.put(storageKey, bytes, {
      httpMetadata: { contentType: 'image/png' },
    });

    if (userId) {
      await dbRun(
        `INSERT INTO generated_assets (id, user_id, asset_type, file_name, format, storage_path, mime_type, size_bytes, metadata_json, created_at)
         VALUES (?, ?, 'image', ?, 'png', ?, 'image/png', ?, ?, datetime('now'))`,
        [id, userId, fileName, storageKey, bytes.byteLength, JSON.stringify({ prompt })]
      );
    }

    created.push({
      id,
      fileName,
      mimeType: 'image/png',
      sizeBytes: bytes.byteLength,
      downloadUrl: `/api/multimodal/assets/${id}/download`,
      createdAt: new Date().toISOString(),
    });
  }

  return created;
}

export async function enqueueImageGenerationJob(userId: string, req: ImageGenRequest): Promise<JobRecord> {
  return enqueueBackgroundJob(
    userId,
    'image_generation',
    { prompt: req.prompt, width: req.width || 512, height: req.height || 512 },
    async ({ setProgress }) => {
      await setProgress(15);
      const assets = await generateImageLocally(req, userId);
      await setProgress(100);
      return { assets };
    }
  );
}
