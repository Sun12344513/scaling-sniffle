export async function synthesizeSpeechLocally(
  text: string,
  _voice?: string,
  _userId?: string
): Promise<{ assetId: string; downloadUrl: string; sizeBytes: number; voiceModel: string }> {
  const cleanText = String(text || '').trim();
  if (!cleanText) {
    throw new Error('Text to synthesize cannot be empty.');
  }

  throw new Error(
    'SPEECH_SYNTHESIS_UNAVAILABLE: Local Piper TTS binary is not installed inside Cloudflare Workers runtime.'
  );
}
