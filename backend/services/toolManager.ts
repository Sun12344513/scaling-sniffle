import { checkTesseractHealth } from '../../services/ocr/index.ts';
import { dbBatch } from '../database/db.ts';
import { getCapabilitySnapshot } from './capabilityService.ts';
import { detectHardware } from './hardwareService.ts';
import { writeLog } from './logger.ts';

export type ToolRuntimeStatus =
  | 'available'
  | 'not_installed'
  | 'installing'
  | 'initializing'
  | 'unavailable'
  | 'hardware_insufficient'
  | 'failed'
  | 'disabled';

export interface ToolDefinition {
  id: string;
  name: string;
  displayName: string;
  userDescription: string;
  adminDescription: string;
  capabilityId: string;
  permission: 'user' | 'admin';
  timeoutMs: number;
  inputSchema: Record<string, string>;
  outputSchema: Record<string, string>;
  installationSource: string;
  installMethod: 'builtin' | 'apt' | 'external_model';
  aptPackages?: string[];
  aliases?: string[];
}

export interface ToolStatusView extends ToolDefinition {
  installStatus: 'installed' | 'not_installed' | 'installing' | 'failed';
  runtimeStatus: ToolRuntimeStatus;
  status: string;
  reason: string;
  canAdminInstall: boolean;
  lastHealthCheck: string;
  errorMessage: string | null;
  progressPercent?: number;
}

export const TOOL_REGISTRY: ToolDefinition[] = [
  {
    id: 'calculator',
    name: 'calculator',
    displayName: 'Calculator & Unit Converter',
    userDescription: 'Evaluate arithmetic, percentages, fractions, scientific math, and unit conversions.',
    adminDescription: 'Deterministic recursive-descent math parser (no eval).',
    capabilityId: 'calculator',
    permission: 'user',
    timeoutMs: 3000,
    inputSchema: { expression: 'string' },
    outputSchema: { result: 'number', formattedResult: 'string', method: 'string' },
    installationSource: 'Built-in MoonPro Math Parser',
    installMethod: 'builtin',
  },
  {
    id: 'web_search',
    name: 'web_search',
    displayName: 'Web Research & Citations',
    userDescription: 'Search public web pages, extract readable text, and provide source links.',
    adminDescription: 'SSRF-guarded public DuckDuckGo Lite/HTML + Wikipedia search & webpage extractor via Cheerio & DoH.',
    capabilityId: 'web_research',
    permission: 'user',
    timeoutMs: 20000,
    inputSchema: { queryOrUrl: 'string' },
    outputSchema: { sources: 'array' },
    installationSource: 'Built-in SSRF-Safe Web Research Client',
    installMethod: 'builtin',
    aliases: ['web_research'],
  },
  {
    id: 'document_reader',
    name: 'document_reader',
    displayName: 'Document Reader',
    userDescription: 'Read and extract text from PDF, DOCX, XLSX, CSV, JSON, Markdown, and source code files.',
    adminDescription: 'Workers-native document extraction using unpdf, mammoth, and SheetJS over D1 objects.',
    capabilityId: 'file_upload',
    permission: 'user',
    timeoutMs: 30000,
    inputSchema: { fileId: 'string' },
    outputSchema: { text: 'string', metadata: 'object' },
    installationSource: 'Built-in Document Parsers (unpdf, mammoth, xlsx)',
    installMethod: 'builtin',
    aliases: ['document_processing'],
  },
  {
    id: 'ocr',
    name: 'ocr',
    displayName: 'OCR Image Text Extractor',
    userDescription: 'Extract printed text and screenshot content from uploaded images.',
    adminDescription: 'Tesseract OCR binary (requires host CLI runtime; unavailable inside Cloudflare Workers).',
    capabilityId: 'ocr',
    permission: 'user',
    timeoutMs: 25000,
    inputSchema: { fileId: 'string', language: 'string?' },
    outputSchema: { text: 'string', charCount: 'number', lineCount: 'number' },
    installationSource: 'Host binary unavailable in Cloudflare Workers isolate',
    installMethod: 'apt',
    aptPackages: ['tesseract-ocr', 'tesseract-ocr-eng'],
  },
  {
    id: 'python_data_analysis',
    name: 'python_data_analysis',
    displayName: 'Data Analysis & Python Sandbox',
    userDescription: 'Profile CSV/Excel datasets, compute statistics, and chart distributions.',
    adminDescription: 'Built-in statistical CSV/XLSX/JSON profiler active; host python3 CLI unavailable in Workers isolate.',
    capabilityId: 'data_analysis',
    permission: 'user',
    timeoutMs: 15000,
    inputSchema: { fileId: 'string?', script: 'string?' },
    outputSchema: { summary: 'object', stdout: 'string?', chartSeries: 'array?' },
    installationSource: 'Built-in JS Dataset Analyzer (Python CLI unavailable in Workers)',
    installMethod: 'apt',
    aptPackages: ['python3-pandas', 'python3-numpy', 'python3-matplotlib', 'python3-openpyxl'],
    aliases: ['data_analysis'],
  },
  {
    id: 'file_generation',
    name: 'file_generation',
    displayName: 'File Generator & Project Packager',
    userDescription:
      'Generate validated PY, JS, TS, HTML, CSS, JAVA, KT, C, CPP, PHP, SQL, SH, CMD, BAT, JSON, XML, YAML, TXT, MD, PDF, DOCX, RTF, CSV, XLSX, and ZIP project bundles.',
    adminDescription: 'Workers-native file generator & multi-file ZIP packager stored in D1 (pdf-lib, docx, xlsx, jszip).',
    capabilityId: 'file_generation',
    permission: 'user',
    timeoutMs: 45000,
    inputSchema: { format: 'string', fileName: 'string', content: 'string|object' },
    outputSchema: { assetId: 'string', downloadUrl: 'string', previewUrl: 'string' },
    installationSource: 'Built-in File Generators (pdf-lib, docx, xlsx, jszip)',
    installMethod: 'builtin',
  },
  {
    id: 'date_calculator',
    name: 'date_calculator',
    displayName: 'Date & Time Calculator',
    userDescription: 'Compute date intervals, weekday lookups, and calendar arithmetic accurately.',
    adminDescription: 'Deterministic UTC calendar date arithmetic engine.',
    capabilityId: 'calculator',
    permission: 'user',
    timeoutMs: 3000,
    inputSchema: { expression: 'string' },
    outputSchema: { formattedResult: 'string', normalizedExpression: 'string' },
    installationSource: 'Built-in MoonPro Date Calculator',
    installMethod: 'builtin',
  },
  {
    id: 'code_assistant',
    name: 'code_assistant',
    displayName: 'Code Generator & Project Builder',
    userDescription: 'Generate multi-language source files, scripts, landing pages, explanations, reviews, and ZIP bundles.',
    adminDescription: 'Code synthesis with syntax validation and multi-file D1 bundler.',
    capabilityId: 'file_generation',
    permission: 'user',
    timeoutMs: 60000,
    inputSchema: { prompt: 'string', format: 'string?' },
    outputSchema: { files: 'array' },
    installationSource: 'Built-in Code Synthesis Engine',
    installMethod: 'builtin',
  },
  {
    id: 'research_comparison',
    name: 'research_comparison',
    displayName: 'Multi-Source Research & Citations',
    userDescription: 'Search public websites, open top sources, compare findings, and attach verified URLs.',
    adminDescription: 'Multi-source SSRF-guarded web fetcher with paywall/CAPTCHA detection and citation builder.',
    capabilityId: 'web_research',
    permission: 'user',
    timeoutMs: 30000,
    inputSchema: { query: 'string' },
    outputSchema: { hits: 'array', sources: 'array' },
    installationSource: 'Built-in Multi-Source Research Engine',
    installMethod: 'builtin',
  },
  {
    id: 'document_comparison',
    name: 'document_comparison',
    displayName: 'Document & Dataset Comparison',
    userDescription: 'Compare uploaded documents, tables, and structured reports side-by-side.',
    adminDescription: 'Built-in document & structured file diff comparator.',
    capabilityId: 'file_upload',
    permission: 'user',
    timeoutMs: 20000,
    inputSchema: { fileAId: 'string', fileBId: 'string' },
    outputSchema: { comparison: 'object' },
    installationSource: 'Built-in Document Comparator',
    installMethod: 'builtin',
  },
  {
    id: 'conversation_search',
    name: 'conversation_search',
    displayName: 'Conversation & Memory Search',
    userDescription: 'Search past workspace conversations and saved personal memories for context.',
    adminDescription: 'Cloudflare D1 user-scoped conversation and memory retrieval tool.',
    capabilityId: 'embeddings',
    permission: 'user',
    timeoutMs: 5000,
    inputSchema: { query: 'string' },
    outputSchema: { matches: 'array' },
    installationSource: 'Built-in D1 Workspace Search',
    installMethod: 'builtin',
  },
  {
    id: 'speech_recognition',
    name: 'speech_recognition',
    displayName: 'Speech Recognition (Whisper)',
    userDescription: 'Transcribe voice recordings when speech recognition is configured.',
    adminDescription: 'Requires remote Whisper endpoint or local Whisper CLI (not bundled in Workers isolate).',
    capabilityId: 'speech_recognition',
    permission: 'user',
    timeoutMs: 60000,
    inputSchema: { fileId: 'string', language: 'string?' },
    outputSchema: { transcript: 'string' },
    installationSource: 'External Whisper Endpoint',
    installMethod: 'external_model',
  },
  {
    id: 'text_to_speech',
    name: 'text_to_speech',
    displayName: 'Voice Synthesis (Piper)',
    userDescription: 'Convert responses into spoken audio when voice synthesis is configured.',
    adminDescription: 'Requires remote Piper TTS endpoint (not bundled in Workers isolate).',
    capabilityId: 'speech_synthesis',
    permission: 'user',
    timeoutMs: 45000,
    inputSchema: { text: 'string', voice: 'string?' },
    outputSchema: { assetId: 'string', downloadUrl: 'string' },
    installationSource: 'External Piper TTS Endpoint',
    installMethod: 'external_model',
    aliases: ['speech_synthesis'],
  },
  {
    id: 'image_understanding',
    name: 'image_understanding',
    displayName: 'Image Understanding',
    userDescription: 'Inspect images with vision reasoning when a multimodal model is configured.',
    adminDescription: 'Remote vision-language model adapter via HTTP/Ollama.',
    capabilityId: 'vision_understanding',
    permission: 'user',
    timeoutMs: 90000,
    inputSchema: { fileId: 'string', question: 'string' },
    outputSchema: { analysis: 'string' },
    installationSource: 'External Vision Endpoint',
    installMethod: 'external_model',
    aliases: ['vision_analysis'],
  },
  {
    id: 'image_generation',
    name: 'image_generation',
    displayName: 'Image Generation (MoonPro+)',
    userDescription: 'Create images when MoonPro+ and compatible inference engines are enabled.',
    adminDescription: 'Diffusion backend adapter (MoonPro+ tier).',
    capabilityId: 'image_generation',
    permission: 'user',
    timeoutMs: 180000,
    inputSchema: { prompt: 'string', width: 'number', height: 'number' },
    outputSchema: { jobId: 'string', assetId: 'string?' },
    installationSource: 'External Stable Diffusion / FLUX Backend',
    installMethod: 'external_model',
  },
  {
    id: 'video_understanding',
    name: 'video_understanding',
    displayName: 'Video Understanding',
    userDescription: 'Extract video metadata and key frames when media processing is available.',
    adminDescription: 'Requires host ffmpeg CLI binary (unavailable in Cloudflare Workers V8 isolate).',
    capabilityId: 'video_understanding',
    permission: 'user',
    timeoutMs: 120000,
    inputSchema: { fileId: 'string', maxFrames: 'number?' },
    outputSchema: { frames: 'array', metadata: 'object' },
    installationSource: 'Host binary unavailable in Cloudflare Workers isolate',
    installMethod: 'apt',
    aptPackages: ['ffmpeg'],
  },
  {
    id: 'video_generation',
    name: 'video_generation',
    displayName: 'Video Generation (MoonPro++)',
    userDescription: 'Generate short videos when MoonPro++ and GPU endpoints are available.',
    adminDescription: 'Video diffusion adapter (MoonPro++ tier).',
    capabilityId: 'video_generation',
    permission: 'user',
    timeoutMs: 300000,
    inputSchema: { prompt: 'string', durationSec: 'number' },
    outputSchema: { jobId: 'string' },
    installationSource: 'External Wan Video Backend',
    installMethod: 'external_model',
  },
  {
    id: 'local_embeddings',
    name: 'local_embeddings',
    displayName: 'Memory & Knowledge Retrieval',
    userDescription: 'Search relevant saved memories and uploaded project files automatically.',
    adminDescription: 'Lexical & vector embedding similarity engine over D1 memories and file excerpts.',
    capabilityId: 'embeddings',
    permission: 'user',
    timeoutMs: 5000,
    inputSchema: { query: 'string', projectId: 'string?' },
    outputSchema: { memories: 'array', excerpts: 'array' },
    installationSource: 'Built-in Embedding Engine + Optional Ollama Endpoint',
    installMethod: 'builtin',
    aliases: ['memory_retrieval', 'project_knowledge_retrieval'],
  },
];

function findToolByIdOrAlias(toolNameOrId: string): ToolDefinition | undefined {
  return TOOL_REGISTRY.find(
    (t) => t.id === toolNameOrId || t.name === toolNameOrId || t.aliases?.includes(toolNameOrId)
  );
}

function mapCapabilityToRuntimeStatus(capStatus: string): ToolRuntimeStatus {
  switch (capStatus) {
    case 'available':
    case 'available_with_limitations':
      return 'available';
    case 'model_not_installed':
      return 'not_installed';
    case 'hardware_insufficient':
      return 'hardware_insufficient';
    case 'disabled_by_admin':
      return 'disabled';
    case 'service_offline':
    case 'locked':
    case 'coming_soon':
    default:
      return 'unavailable';
  }
}

export async function listToolsWithAvailability(): Promise<ToolStatusView[]> {
  const [snapshot, hw, ocrHealth] = await Promise.all([
    getCapabilitySnapshot(),
    detectHardware(),
    checkTesseractHealth(),
  ]);
  const capMap = new Map(snapshot.capabilities.map((c) => [c.id, c]));
  const nowIso = new Date().toISOString();

  return TOOL_REGISTRY.map((tool) => {
    const cap = capMap.get(tool.capabilityId);

    let installStatus: ToolStatusView['installStatus'] = 'installed';
    let runtimeStatus: ToolRuntimeStatus = mapCapabilityToRuntimeStatus(cap?.status || 'service_offline');
    let reason = cap?.reason || 'Tool status unavailable.';

    if (tool.id === 'ocr') {
      if (!ocrHealth.available) {
        installStatus = 'not_installed';
        runtimeStatus = 'not_installed';
        reason = ocrHealth.error || 'Tesseract OCR is not available in Cloudflare Workers runtime.';
      }
    } else if (tool.id === 'python_data_analysis') {
      if (!hw.binaries.python3) {
        installStatus = 'not_installed';
        runtimeStatus = 'not_installed';
        reason = 'Host python3 sandbox is unavailable in Cloudflare Workers; built-in JS dataset analyzer remains active.';
      }
    } else if (tool.id === 'speech_recognition') {
      installStatus = hw.binaries.whisper ? 'installed' : 'not_installed';
    } else if (tool.id === 'text_to_speech') {
      installStatus = hw.binaries.piper ? 'installed' : 'not_installed';
    } else if (tool.id === 'video_understanding') {
      installStatus = hw.binaries.ffmpeg ? 'installed' : 'not_installed';
    } else if (tool.id === 'image_generation' || tool.id === 'video_generation') {
      installStatus = runtimeStatus === 'available' ? 'installed' : 'not_installed';
    }

    return {
      ...tool,
      installStatus,
      runtimeStatus,
      status: runtimeStatus,
      reason,
      canAdminInstall: false,
      lastHealthCheck: nowIso,
      errorMessage: null,
    };
  });
}

export async function runToolHealthCheck(toolId: string): Promise<ToolStatusView> {
  await detectHardware(true);
  const tools = await listToolsWithAvailability();
  const found = tools.find((t) => t.id === toolId || t.name === toolId);
  if (!found) {
    throw new Error(`Tool "${toolId}" not found.`);
  }
  return found;
}

export async function setToolEnabledByAdmin(
  toolId: string,
  enabled: boolean,
  adminUserId: string
): Promise<ToolStatusView> {
  const tool = findToolByIdOrAlias(toolId);
  if (!tool) throw new Error(`Unknown tool "${toolId}".`);

  await dbBatch([
    {
      sql: `INSERT INTO capability_overrides (capability_id, admin_disabled, reason, updated_at)
            VALUES (?, ?, ?, datetime('now'))
            ON CONFLICT(capability_id) DO UPDATE SET
              admin_disabled = excluded.admin_disabled,
              reason = excluded.reason,
              updated_at = datetime('now')`,
      params: [tool.capabilityId, enabled ? 0 : 1, enabled ? null : 'Disabled by administrator.'],
    },
    {
      sql: `INSERT INTO admin_logs (id, admin_user_id, action, target_type, target_id, details_json)
            VALUES (?, ?, ?, 'tool', ?, ?)`,
      params: [
        crypto.randomUUID(),
        adminUserId,
        enabled ? 'enable_tool' : 'disable_tool',
        tool.id,
        JSON.stringify({ capabilityId: tool.capabilityId }),
      ],
    },
  ]);

  return runToolHealthCheck(tool.id);
}

export async function installToolDependenciesByAdmin(
  toolId: string,
  adminUserId: string
): Promise<ToolStatusView> {
  const tool = findToolByIdOrAlias(toolId);
  if (!tool) throw new Error(`Unknown tool "${toolId}".`);

  if (tool.installMethod === 'builtin') {
    return runToolHealthCheck(tool.id);
  }

  writeLog('WARN', 'Attempted native package installation in Cloudflare Workers runtime', {
    toolId: tool.id,
    adminUserId,
  });

  throw new Error(
    `Tool "${tool.displayName}" depends on host OS binaries (${tool.aptPackages?.join(', ') || tool.installationSource}) which cannot be installed inside a Cloudflare Workers serverless isolate.`
  );
}

export async function validateToolInvocation(options: {
  toolName: string;
  userRole: 'user' | 'admin';
  allowedAssistantTools?: string[] | null;
}): Promise<{ allowed: boolean; reason?: string; tool?: ToolDefinition }> {
  if (options.toolName === 'chat_inference') {
    const snapshot = await getCapabilitySnapshot();
    const cap = snapshot.capabilities.find((c) => c.id === 'chat_inference');
    if (!cap || (cap.status !== 'available' && cap.status !== 'available_with_limitations')) {
      return { allowed: false, reason: cap?.reason || 'Chat model unavailable.' };
    }
    return { allowed: true };
  }

  const tool = findToolByIdOrAlias(options.toolName);
  if (!tool) {
    return { allowed: false, reason: `Unknown tool: ${options.toolName}` };
  }
  if (tool.permission === 'admin' && options.userRole !== 'admin') {
    return { allowed: false, reason: 'Administrator permission required for this tool.' };
  }
  if (options.allowedAssistantTools && options.allowedAssistantTools.length > 0) {
    const matchesAllowed =
      options.allowedAssistantTools.includes(tool.id) ||
      options.allowedAssistantTools.includes(tool.name) ||
      Boolean(tool.aliases?.some((a) => options.allowedAssistantTools!.includes(a)));
    if (!matchesAllowed) {
      return {
        allowed: false,
        reason: `Custom assistant is not authorized to use tool "${tool.displayName}".`,
      };
    }
  }

  const allTools = await listToolsWithAvailability();
  const status = allTools.find((t) => t.id === tool.id);
  if (!status || status.runtimeStatus !== 'available') {
    return {
      allowed: false,
      reason: status?.reason || `Tool "${tool.displayName}" is ${status?.runtimeStatus || 'unavailable'}.`,
    };
  }

  return { allowed: true, tool };
}
