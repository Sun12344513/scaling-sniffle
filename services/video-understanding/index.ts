export interface VideoMetadata {
  durationSeconds: number | null;
  width: number | null;
  height: number | null;
  codec: string | null;
  hasAudio: boolean;
  frameCountExtracted: number;
  frames: Array<{ index: number; fileName: string; relativePath: string }>;
  frameAnalyses: Array<{ frame: string; description: string }>;
  visionAvailable: boolean;
  note: string;
}

export async function inspectAndExtractVideo(_options: {
  videoPath: string;
  videoId: string;
  maxFrames?: number;
  question?: string;
}): Promise<VideoMetadata> {
  throw new Error(
    'VIDEO_UNDERSTANDING_UNAVAILABLE: ffmpeg and ffprobe binaries are not available inside Cloudflare Workers runtime.'
  );
}
