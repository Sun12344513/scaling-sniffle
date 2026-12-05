import { dbAll, dbFirst } from '../database/db.ts';
import { getPublicAiVersionCatalog, type PublicAiVersionEntry } from './aiVersionRegistry.ts';
import { detectHardware, type HardwareProfile } from './hardwareService.ts';
import { getBootstrapStatus, type BootstrapStatusSnapshot } from './modelBootstrapService.ts';
import { listModels, type LocalModelRecord } from './modelManager.ts';

export type CapabilityStatus =
  | 'available'
  | 'available_with_limitations'
  | 'model_not_installed'
  | 'hardware_insufficient'
  | 'service_offline'
  | 'locked'
  | 'coming_soon'
  | 'disabled_by_admin';

export interface CapabilityEntry {
  id: string;
  name: string;
  category: string;
  requiredVersion: 'moonpro' | 'moonpro_plus' | 'moonpro_plusplus';
  status: CapabilityStatus;
  reason: string;
  remediation?: string;
}

export interface VersionEntitlement {
  versionId: 'moonpro' | 'moonpro_plus' | 'moonpro_plusplus';
  displayName: string;
  badgeLabel: string;
  status: 'available' | 'locked' | 'coming_soon' | 'disabled_by_admin';
  description: string;
  capabilities: string[];
}

export interface CapabilitySnapshot {
  versions: VersionEntitlement[];
  aiVersions: PublicAiVersionEntry[];
  capabilities: CapabilityEntry[];
  hardware: HardwareProfile;
  models: LocalModelRecord[];
  modelBootstrap: BootstrapStatusSnapshot;
  activeTextModelCount: number;
  activeVisionModelCount: number;
}

export async function getVersionEntitlements(): Promise<VersionEntitlement[]> {
  const rows = await dbAll<Record<string, unknown>>(
    "SELECT * FROM version_entitlements ORDER BY CASE version_id WHEN 'moonpro' THEN 1 WHEN 'moonpro_plus' THEN 2 ELSE 3 END"
  );

  return rows.map((r) => ({
    versionId: r.version_id as VersionEntitlement['versionId'],
    displayName: String(r.display_name),
    badgeLabel: String(r.badge_label),
    status: r.status as VersionEntitlement['status'],
    description: String(r.description),
    capabilities: JSON.parse(String(r.capabilities_json || '[]')) as string[],
  }));
}

export async function isVersionUnlocked(versionId: string): Promise<boolean> {
  const row = await dbFirst<{ status: string }>(
    'SELECT status FROM version_entitlements WHERE version_id = ?',
    [versionId]
  );
  return Boolean(row && row.status === 'available');
}

export async function getCapabilitySnapshot(): Promise<CapabilitySnapshot> {
  const [hardware, models, versions, overridesRows] = await Promise.all([
    detectHardware(),
    listModels(),
    getVersionEntitlements(),
    dbAll<{
      capability_id: string;
      admin_disabled: number;
      reason: string | null;
    }>('SELECT * FROM capability_overrides'),
  ]);

  const versionMap = new Map(versions.map((v) => [v.versionId, v]));
  const overrides = new Map(overridesRows.map((o) => [o.capability_id, o]));

  const loadedTextModels = models.filter((m) => m.modality === 'text' && m.health === 'healthy');
  const installedTextModels = models.filter((m) => m.modality === 'text' && m.isInstalled);
  const loadedVisionModels = models.filter((m) => m.modality === 'vision' && m.health === 'healthy');
  const loadedImageGenModels = models.filter((m) => m.modality === 'image' && m.health === 'healthy');
  const loadedVideoGenModels = models.filter((m) => m.modality === 'video' && m.health === 'healthy');

  const resolve = (
    id: string,
    name: string,
    category: string,
    requiredVersion: CapabilityEntry['requiredVersion'],
    probeFn: () => { status: CapabilityStatus; reason: string; remediation?: string }
  ): CapabilityEntry => {
    const adminOverride = overrides.get(id);
    if (adminOverride?.admin_disabled) {
      return {
        id,
        name,
        category,
        requiredVersion,
        status: 'disabled_by_admin',
        reason: adminOverride.reason || 'Disabled by administrator.',
      };
    }

    const ver = versionMap.get(requiredVersion);
    if (!ver || ver.status !== 'available') {
      return {
        id,
        name,
        category,
        requiredVersion,
        status: ver?.status === 'coming_soon' ? 'coming_soon' : 'locked',
        reason: `${ver?.displayName || requiredVersion} is currently locked by Moon Studio.`,
      };
    }

    const probed = probeFn();
    return {
      id,
      name,
      category,
      requiredVersion,
      ...probed,
    };
  };

  const modelBootstrap = getBootstrapStatus();

  const capabilities: CapabilityEntry[] = [
    resolve('chat_inference', 'AI Chat & Reasoning', 'Core AI', 'moonpro', () => {
      if (loadedTextModels.length > 0) {
        return {
          status: 'available',
          reason: `${loadedTextModels.length} configured text model(s) online and verified.`,
        };
      }
      if (installedTextModels.length > 0) {
        return {
          status: 'service_offline',
          reason: 'Inference endpoints are configured, but the upstream model server is currently offline.',
          remediation: 'Verify MOONPRO_LLAMACPP_URL / MOONPRO_OLLAMA_URL reachability or enable Workers AI.',
        };
      }
      return {
        status: 'model_not_installed',
        reason: 'No remote inference model endpoint or Cloudflare Workers AI binding is configured yet.',
        remediation: 'Configure MOONPRO_LLAMACPP_URL, MOONPRO_OLLAMA_URL, or set ENABLE_WORKERS_AI="true".',
      };
    }),
    resolve('calculator', 'Calculator & Unit Converter', 'Productivity', 'moonpro', () => ({
      status: 'available',
      reason: 'Deterministic mathematical parser, percentages, scientific functions, and unit conversions ready.',
    })),
    resolve('ocr', 'OCR Text Extraction (Tesseract)', 'Knowledge', 'moonpro', () => ({
      status: 'model_not_installed',
      reason: 'Tesseract OCR CLI binary is not available inside Cloudflare Workers runtime.',
      remediation: 'OCR requires an external multimodal vision endpoint or host Tesseract service.',
    })),
    resolve('file_upload', 'File Upload & Document Processing', 'Knowledge', 'moonpro', () => ({
      status: 'available',
      reason: 'Cloudflare D1 storage & parsers active for PDF, DOCX, XLSX, CSV, JSON, Markdown, and source code.',
    })),
    resolve('data_analysis', 'Data Analysis & Charting', 'Knowledge', 'moonpro', () => ({
      status: 'available_with_limitations',
      reason: 'Built-in dataset analyzer active; Python CLI sandbox is unavailable in Cloudflare Workers isolate.',
    })),
    resolve('embeddings', 'Knowledge Embeddings & Search', 'Knowledge', 'moonpro', () => ({
      status: 'available',
      reason: 'Cloudflare D1 memory and project document retrieval engine active.',
    })),
    resolve('file_generation', 'Downloadable File Generation', 'Productivity', 'moonpro', () => ({
      status: 'available',
      reason: 'Generates TXT, MD, PDF, DOCX, XLSX, CSV, JSON, HTML, CSS, JS, and ZIP files in Cloudflare D1 storage.',
    })),
    resolve('projects', 'Projects & Isolated Context', 'Productivity', 'moonpro', () => ({
      status: 'available',
      reason: 'Project workspaces, instructions, and isolated file knowledge active.',
    })),
    resolve('memory', 'Persistent Memory', 'Productivity', 'moonpro', () => ({
      status: 'available',
      reason: 'Cloudflare D1-backed user memory with lexical/embedding retrieval active.',
    })),
    resolve('workspace', 'Code & Document Workspace', 'Productivity', 'moonpro', () => ({
      status: 'available',
      reason: 'Multi-file code & Markdown workspace active.',
    })),
    resolve('custom_assistants', 'Custom AI Assistants', 'Ecosystem', 'moonpro', () => ({
      status: 'available',
      reason: 'Custom assistant configuration and tool permission enforcement active.',
    })),
    resolve('web_research', 'Web Research & Citation Extractor', 'Knowledge', 'moonpro', () => ({
      status: 'available_with_limitations',
      reason:
        loadedTextModels.length > 0
          ? 'Public web search and webpage citation extraction ready.'
          : 'Public web search and citation extraction ready; summarization awaits active AI model.',
    })),
    resolve('developer_api', 'MoonPro Developer API (/api/v1)', 'Ecosystem', 'moonpro', () => ({
      status: 'available',
      reason: 'Authenticated REST & SSE endpoints with API key management active.',
    })),
    resolve('vision_understanding', 'Image Understanding (VLM)', 'Multimodal', 'moonpro', () => {
      if (loadedVisionModels.length > 0) {
        return {
          status: 'available',
          reason: `${loadedVisionModels.length} configured vision-language model(s) online.`,
        };
      }
      return {
        status: 'model_not_installed',
        reason: 'No vision-language model (e.g., LLaVA/Qwen-VL) is currently online.',
        remediation: 'Configure a multimodal Ollama or llama-server endpoint.',
      };
    }),
    resolve('video_understanding', 'Video Understanding & Frame Extraction', 'Multimodal', 'moonpro', () => ({
      status: 'service_offline',
      reason: 'ffmpeg CLI binary is not available inside Cloudflare Workers isolate.',
    })),
    resolve('speech_recognition', 'Speech-to-Text (Whisper)', 'Voice', 'moonpro', () => ({
      status: 'model_not_installed',
      reason: 'Whisper speech recognition service is not configured.',
    })),
    resolve('speech_synthesis', 'Text-to-Speech (Piper)', 'Voice', 'moonpro', () => ({
      status: 'model_not_installed',
      reason: 'Piper TTS service is not configured.',
    })),
    resolve('image_generation', 'Image Generation (SD / FLUX)', 'Multimodal', 'moonpro_plus', () => {
      if (loadedImageGenModels.length > 0) {
        return { status: 'available', reason: 'Image diffusion service online.' };
      }
      return {
        status: 'model_not_installed',
        reason: 'No Stable Diffusion / FLUX engine is configured or running.',
      };
    }),
    resolve('video_generation', 'Video Generation (Wan)', 'Multimodal', 'moonpro_plusplus', () => {
      if (loadedVideoGenModels.length > 0) {
        return { status: 'available', reason: 'Video generation engine online.' };
      }
      return {
        status: 'hardware_insufficient',
        reason: 'Video generation requires a dedicated GPU inference backend.',
      };
    }),
    resolve('realtime_voice', 'Real-Time Voice Mode', 'Voice', 'moonpro_plusplus', () => ({
      status: 'model_not_installed',
      reason: 'Requires configured Whisper STT and Piper TTS streaming engines.',
    })),
  ];

  return {
    versions,
    aiVersions: getPublicAiVersionCatalog(),
    capabilities,
    hardware,
    models,
    modelBootstrap,
    activeTextModelCount: loadedTextModels.length,
    activeVisionModelCount: loadedVisionModels.length,
  };
}
