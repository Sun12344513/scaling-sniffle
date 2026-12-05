export interface HardwareProfile {
  platform: string;
  arch: string;
  hostname: string;
  cpuModel: string;
  cpuCores: number;
  totalRamMb: number;
  freeRamMb: number;
  usedRamPercent: number;
  diskAvailableMb: number | null;
  gpu: {
    available: boolean;
    vendor: string | null;
    name: string | null;
    vramMb: number | null;
    details: string;
  };
  binaries: {
    ffmpeg: boolean;
    python3: boolean;
    tesseract: boolean;
    llamaServer: boolean;
    llamaCli: boolean;
    ollama: boolean;
    whisper: boolean;
    piper: boolean;
  };
  pythonPackages: {
    pandas: boolean;
    numpy: boolean;
    matplotlib: boolean;
    openpyxl: boolean;
  };
  detectedAt: string;
}

export async function detectHardware(_forceRefresh = false): Promise<HardwareProfile> {
  return {
    platform: 'cloudflare-workers',
    arch: 'wasm32',
    hostname: 'workers.edge',
    cpuModel: 'Cloudflare Workers V8 Isolate',
    cpuCores: 1,
    totalRamMb: 128,
    freeRamMb: 128,
    usedRamPercent: 0,
    diskAvailableMb: null,
    gpu: {
      available: false,
      vendor: null,
      name: null,
      vramMb: null,
      details: 'No local GPU accelerator in Cloudflare Workers V8 isolate',
    },
    binaries: {
      ffmpeg: false,
      python3: false,
      tesseract: false,
      llamaServer: false,
      llamaCli: false,
      ollama: false,
      whisper: false,
      piper: false,
    },
    pythonPackages: {
      pandas: false,
      numpy: false,
      matplotlib: false,
      openpyxl: false,
    },
    detectedAt: new Date().toISOString(),
  };
}
