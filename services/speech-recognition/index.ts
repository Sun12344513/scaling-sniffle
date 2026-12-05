export async function transcribeAudioLocally(
  _audioPath: string,
  _language = 'en'
): Promise<{ transcript: string; modelPath: string }> {
  throw new Error(
    'SPEECH_RECOGNITION_UNAVAILABLE: Local Whisper binary (whisper.cpp) is not installed inside Cloudflare Workers runtime.'
  );
}
